import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { buildApp } from '../../control-plane/src/app.js'
import { loadConfig } from '../../control-plane/src/config/env.js'
import { PgUserRepo } from '../../control-plane/src/persistence/repositories/user.repo.js'
import { prisma } from '../../control-plane/test/setup.db.js'
import { manage, type DirectoryContext } from '../src/directory.js'
import { enterpriseRoutes } from '../src/routes.js'

it('keeps the same directory member through SSO claim, group sync, suspension and token rotation', async () => {
  let ctx!: DirectoryContext
  const config = loadConfig({ DATABASE_URL: process.env.DATABASE_URL, API_KEY_PEPPER: randomUUID() })
  const app = buildApp({
    prisma,
    config,
    extension: (deps) => {
      ctx = { ...deps, source: 'organization', capabilities: async () => ({ scim: 'active' }) }
      return enterpriseRoutes(ctx)
    }
  })
  try {
    const directory = async (domain: string) => {
      const orgId = randomUUID(),
        connectorId = randomUUID()
      await prisma.org.create({ data: { id: orgId, slug: orgId } })
      await prisma.orgSsoConnection.create({
        data: {
          orgId,
          logtoConnectorId: connectorId,
          protocol: 'oidc',
          activatedAt: new Date(),
          configChangedAt: new Date()
        }
      })
      await prisma.orgDomain.create({
        data: { orgId, domain, challenge: randomUUID(), challengeExpiresAt: new Date(), verifiedAt: new Date() }
      })
      const { token, tokens } = await manage(ctx, orgId, { action: 'issue' })
      const send = async (
        method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
        path: string,
        payload?: object,
        status = 200
      ) => {
        const res = await app.http.inject({
          method,
          url: '/v1/scim/v2/' + path,
          headers: {
            authorization: 'Bearer ' + token,
            ...(payload ? { 'content-type': 'application/scim+json' } : {})
          },
          payload
        })
        expect(res.statusCode, method + ' ' + path).toBe(status)
        if (status !== 204) expect(res.headers['content-type']).toContain('application/scim+json')
        return res.body ? res.json() : undefined
      }
      return { send, orgId, connectorId, tokenId: tokens[0]!.id }
    }
    const { send, orgId, connectorId, tokenId } = await directory('example.test')
    const other = await directory('other.test')
    const userName = 'casey@example.test'
    const users = new PgUserRepo(prisma)
    const oidcSubject = randomUUID()
    const { userId } = await users.provisionOidcUser({ oidcSubject })
    const query = 'Users?filter=' + encodeURIComponent('userName eq "Casey@example.test"') + '&startIndex=1&count=2'
    expect((await send('GET', query)).totalResults).toBe(0)
    const manual = 'manual@example.test'
    await users.addMemberByEmail(orgId, manual, 'viewer')
    await send('POST', 'Users', { userName: manual }, 409)
    await manage(ctx, orgId, { action: 'adopt', email: manual })
    expect((await send('GET', 'Users?count=0')).itemsPerPage).toBe(0)
    const profile = { userName, externalId: randomUUID(), active: true }
    const { id } = await send('POST', 'Users', profile, 201)
    expect((await send('GET', query)).Resources[0].id).toBe(id)
    await other.send('GET', 'Users/' + id, undefined, 404)
    await other.send('POST', 'Groups', { displayName: 'Other', members: [{ value: id }] }, 400)
    const group = await send('POST', 'Groups', { displayName: 'Team' }, 201)
    const patch = (path: string, ...Operations: object[]) => send('PATCH', path, { Operations })
    await patch('Groups/' + group.id, { op: 'add', path: 'members', value: [{ value: id }] })
    const path = 'Users/' + id
    const rename = (id: string) => ({ op: 'replace', value: { id, displayName: 'Engineering' } })
    await send('PATCH', 'Groups/' + group.id, { Operations: [rename(randomUUID())] }, 400)
    expect(await patch('Groups/' + group.id, rename(group.id))).toMatchObject({
      id: group.id,
      displayName: 'Engineering',
      members: [{ value: id }]
    })
    const active = (value: string) => ({ op: 'replace', path: 'active', value })
    await send('PATCH', path, { Operations: [active('invalid')] }, 400)
    const core = 'urn:ietf:params:scim:schemas:core:2.0:User'
    const enterprise = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'
    // A malformed path to a supported attribute must fail, or a lost suspension would look applied.
    for (const malformed of ['active.value', 'active[value eq "true"]', core + ':active'])
      await send('PATCH', path, { Operations: [{ op: 'replace', path: malformed, value: false }] }, 400)
    await send('PATCH', path, { Operations: [{ op: 'replace', value: { [core]: { active: false } } }] }, 400)
    expect(await send('GET', path)).toMatchObject({ active: true })
    // Attributes the service does not store arrive beside a suspension, by path and as a value object.
    expect(
      await patch(
        path,
        { op: 'replace', path: 'emails[type eq "work"].value', value: 'alias@example.test' },
        { op: 'Add', path: 'title', value: 'Engineer' },
        { op: 'Add', path: core + ':title', value: 'Engineer' },
        { op: 'Add', path: 'name.formatted', value: 'Casey Example' },
        { op: 'Add', path: 'phoneNumbers[type eq "mobile"].value', value: '555-0100' },
        { op: 'Add', path: enterprise + ':department', value: 'Operations' },
        active('False')
      )
    ).toMatchObject({ id, userName, emails: [{ value: userName }], active: false })
    expect(await patch(path, active('True'))).toMatchObject({ active: true })
    const value = { active: false, title: 'Lead', [enterprise]: { department: 'Sales' } }
    expect(await patch(path, { op: 'replace', value })).toMatchObject({ active: false })
    const claim = (ssoConnectorId: string) =>
      users.provisionOidcUser({ oidcSubject, email: userName, emailVerified: true, ssoConnectorId })
    await claim(other.connectorId)
    const member = () => prisma.membership.findUniqueOrThrow({ where: { id } })
    expect((await member()).userId).not.toBe(userId)
    await claim(connectorId)
    expect(await member()).toMatchObject({ userId, directoryExternalId: profile.externalId, suspendedBy: 'directory' })
    expect(await send('PUT', path, profile)).toMatchObject({ id, active: true, groups: [{ value: group.id }] })
    await patch('Groups/' + group.id, { op: 'remove', path: 'members[value eq "' + id + '"]' })
    expect((await send('GET', path)).groups).toEqual([])
    await send('DELETE', path, undefined, 204)
    expect((await member()).suspendedBy).toBe('directory')
    expect((await send('GET', query)).totalResults).toBe(0)
    await manage(ctx, orgId, { action: 'issue' })
    await expect(manage(ctx, orgId, { action: 'issue' })).rejects.toMatchObject({ status: 409 })
    await manage(ctx, orgId, { action: 'revoke', tokenId })
    await send('GET', 'Users', undefined, 401)
  } finally {
    await app.http.close()
    await app.shutdown()
  }
})
