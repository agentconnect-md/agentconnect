import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { SignJWT } from 'jose'
import { expect, it } from 'vitest'
import { LicenseClient } from '../src/client.js'
import { authority } from '../src/license.js'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const service = authority({
  endpoint: 'https://licenses.example.test',
  keys: { current: publicKey.export({ type: 'spki', format: 'pem' }) }
})
const binding = { deploymentId: randomUUID(), contractId: randomUUID(), sourceId: randomUUID(), generation: 2 }
const now = Date.UTC(2027, 2, 1)
const sign = (changes: Record<string, unknown> = {}, kid = 'current') =>
  new SignJWT({
    iss: 'agentconnect-license',
    aud: 'agentconnect-ee',
    sub: binding.sourceId,
    deploymentId: binding.deploymentId,
    contractId: binding.contractId,
    generation: binding.generation,
    features: ['reports'],
    contractEndsAt: '2027-04-01',
    revision: 3,
    iat: now / 1000,
    exp: now / 1000 + 3600,
    ...changes
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'agentconnect-license+jwt', kid })
    .sign(privateKey)

it('uses the persisted grant offline, refusing a rollback or a different generation', async () => {
  const row = { ...binding, certificate: await sign(), revision: 3, issuedAt: new Date(now), state: 'active' }
  let time = now
  const client = new LicenseClient(
    {
      prisma: { deploymentLicense: { findUnique: async () => row } } as never,
      clock: { now: () => time, setTimeout: () => 0, clearTimeout: () => undefined }
    },
    { ...binding, requestId: randomUUID(), credential: 'unused' },
    service,
    () => {
      throw new Error('Unexpected activation')
    }
  )
  expect(await client.capabilities()).toEqual({ reports: 'active' })
  time += 3600_000
  expect(await client.capabilities()).toEqual({ reports: 'read_only' })
  time = now
  row.state = 'revoked'
  expect(await client.capabilities()).toEqual({ reports: 'read_only' })
  row.state = 'active'
  row.revision++
  expect(await client.capabilities()).toEqual({})
  row.revision--
  row.generation++
  expect(await client.capabilities()).toEqual({})
})

it('checks the signature, trusted key, scope and lifetime before exposing even an expired grant', async () => {
  const jwt = await sign()
  expect((await service.verify(jwt, binding, now)).expired).toBe(false)
  expect((await service.verify(jwt, binding, now + 3600_000)).expired).toBe(true)
  await expect(service.verify(await sign({}, 'other'), binding, now)).rejects.toThrow()
  const [header, payload, signature] = jwt.split('.')
  const damaged = signature!.startsWith('a') ? 'b' : 'a'
  await expect(
    service.verify([header, payload, damaged + signature!.slice(1)].join('.'), binding, now)
  ).rejects.toThrow()
  for (const claims of [
    { aud: 'other' },
    { iss: 'other' },
    { sub: randomUUID() },
    { deploymentId: randomUUID() },
    { generation: 1 },
    { contractId: randomUUID() },
    { contractEndsAt: '2027-03-01' },
    { iat: now / 1000 + 600 },
    { exp: now / 1000 + 31 * 86400 }
  ]) {
    await expect(service.verify(await sign(claims), binding, now)).rejects.toThrow()
  }
})
