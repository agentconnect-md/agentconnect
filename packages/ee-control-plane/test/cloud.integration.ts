import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { SignJWT } from 'jose'
import { it, expect } from 'vitest'
import { buildApp } from '../../control-plane/src/app.js'
import { loadConfig } from '../../control-plane/src/config/env.js'
import { prisma } from '../../control-plane/test/setup.db.js'
import { DEFAULT_ORG_ID } from '../../control-plane/prisma/seed.js'
import { cloud } from '../src/cloud.js'

it('verifies the organization and the whole grant on delivery and on every use', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const keys = { current: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
  const token = randomUUID()
  const config = loadConfig({
    DATABASE_URL: process.env.DATABASE_URL,
    API_KEY_PEPPER: randomUUID(),
    SESSION_POLICY_TOKEN: token
  })
  let now = Date.UTC(2027, 0, 1)
  const app = buildApp({
    prisma,
    config,
    extension: (ctx) => cloud({ ...ctx, clock: { ...ctx.clock, now: () => now } }, keys)
  })
  try {
    const orgId = DEFAULT_ORG_ID
    const grant = {
      sourceId: randomUUID(),
      startsAt: new Date(now).toISOString(),
      endsAt: '2027-03-01T00:00:00.000Z',
      features: ['scim']
    }
    const terms = { revision: 7, features: ['scim', 'email'], historyRetentionDays: 30 }
    const policy = { ...terms, enforce: false, monthlySessionLimit: null }
    const sign = (
      claims: Record<string, unknown> = {},
      kid = 'current',
      typ = 'agentconnect-cloud-grant+jwt',
      key = privateKey
    ) =>
      new SignJWT({
        ...terms,
        entitlement: grant,
        iss: 'agentconnect-license',
        aud: 'agentconnect-cloud',
        sub: orgId,
        iat: now / 1000,
        exp: now / 1000 + 3600,
        ...claims
      })
        .setProtectedHeader({ alg: 'EdDSA', typ, kid })
        .sign(key)
    const put = (payload: object) =>
      app.http.inject({
        method: 'PUT',
        url: '/api/v1/internal/orgs/' + orgId + '/session-policy',
        headers: { authorization: 'Bearer ' + token },
        payload
      })
    const read = async () => (await app.http.inject('/api/v1/orgs/' + orgId + '/capabilities')).json().capabilities
    const entitlement = { ...grant, certificate: await sign() }
    const signed = { ...policy, entitlement }
    expect((await put({ ...policy, entitlement: grant })).statusCode).toBe(400)
    for (const certificate of [
      await sign({}, 'current', 'agentconnect-cloud-grant+jwt', generateKeyPairSync('ed25519').privateKey),
      await sign({ sub: randomUUID() }),
      await sign({ aud: 'agentconnect-ee' }),
      await sign({}, 'unknown'),
      await sign({}, 'current', 'agentconnect-license+jwt'),
      await sign({ exp: now / 1000 + 49 * 3600 })
    ]) {
      expect((await put({ ...policy, entitlement: { ...grant, certificate } })).statusCode).toBe(400)
    }
    const features = ['scim', 'scim']
    expect(
      (await put({ ...policy, features, entitlement: { ...grant, certificate: await sign({ features }) } })).statusCode
    ).toBe(400)
    expect((await put({ ...signed, revision: 8 })).statusCode).toBe(400)
    expect((await put({ ...policy, entitlement: { ...entitlement, sourceId: randomUUID() } })).statusCode).toBe(400)
    expect((await put(signed)).json()).toEqual({ appliedRevision: 7 })
    expect(await read()).toEqual({ scim: 'active' })
    const store = (value: object) => prisma.orgSessionPolicy.update({ where: { orgId }, data: { entitlement: value } })
    await store({ ...entitlement, features: ['scim', 'email'] })
    expect(await read()).toEqual({})
    await store(grant)
    expect(await read()).toEqual({})
    await store(entitlement)
    expect(await read()).toEqual({ scim: 'active' })
    now += 3600000
    expect(await read()).toEqual({})
    expect((await put(signed)).statusCode).toBe(400)
    const renewed = { ...policy, revision: 8, entitlement: { ...grant, certificate: await sign({ revision: 8 }) } }
    expect((await put(renewed)).json()).toEqual({ appliedRevision: 8 })
    expect(await read()).toEqual({ scim: 'active' })
    expect((await put({ ...policy, revision: 9, monthlySessionLimit: 10 })).json()).toEqual({ appliedRevision: 9 })
    expect((await put(renewed)).json()).toEqual({ appliedRevision: 9 })
    expect(await read()).toEqual({})
  } finally {
    await app.http.close()
    await app.shutdown()
  }
})
