import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { it, expect } from 'vitest'
import { DEFAULT_ORG_ID as orgId, DEFAULT_OWNER_ID as ownerId } from '../../control-plane/prisma/seed.js'
import { buildApp } from '../../control-plane/src/app.js'
import { loadConfig } from '../../control-plane/src/config/env.js'
import { prisma } from '../../control-plane/test/setup.db.js'
import { enterpriseRoutes } from '../src/routes.js'
import { checkpoint, exportBatch } from '../src/audit.js'

it('authorizes each page and exposes only the filtered organization metadata', async () => {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA')
  const key = await exportJWK(publicKey)
  const idp = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url === '/keys' ? { keys: [key] } : { issuer, jwks_uri: issuer + '/keys' }))
  })
  await new Promise<void>((resolve) => idp.listen(0, 'localhost', resolve))
  const issuer = 'http://localhost:' + (idp.address() as AddressInfo).port
  const config = loadConfig({
    DATABASE_URL: process.env.DATABASE_URL,
    API_KEY_PEPPER: randomUUID(),
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: 'audit'
  })
  let entitlement: 'active' | 'read_only' | undefined
  const app = buildApp({
    prisma,
    config,
    extension: (ctx) =>
      enterpriseRoutes({
        ...ctx,
        source: 'organization',
        capabilities: async (): Promise<Record<string, 'active' | 'read_only'>> =>
          entitlement ? { auditLog: entitlement } : {}
      })
  })
  try {
    await prisma.user.update({ where: { id: ownerId }, data: { oidcSubject: ownerId, displayName: 'Example owner' } })
    const member = await prisma.user.create({ data: { oidcSubject: randomUUID(), email: 'reader@example.test' } })
    await prisma.membership.create({ data: { orgId, userId: member.id, role: 'viewer' } })
    const read = async (subject: string, query = '') => {
      const token = await new SignJWT({})
        .setProtectedHeader({ alg: 'EdDSA' })
        .setIssuer(issuer)
        .setAudience('audit')
        .setSubject(subject)
        .setExpirationTime('2m')
        .sign(privateKey)
      return app.http.inject({
        url: '/api/v1/orgs/' + orgId + '/audit-logs' + query,
        headers: { authorization: 'Bearer ' + token }
      })
    }
    const at = new Date('2027-01-01T00:00:00Z')
    const meta = { action: 'member_added', userId: member.id }
    const created = await prisma.auditEvent.create({
      data: {
        orgId,
        actorUserId: ownerId,
        kind: 'member_change',
        createdAt: at,
        message: 'hidden body',
        details: { ...meta, token: 'hidden secret', args: { body: 'hidden body' } }
      }
    })
    await prisma.auditEvent.createMany({
      data: [
        { orgId, kind: 'api_key_create', createdAt: at },
        { orgId: randomUUID(), kind: 'directory_change', createdAt: at },
        { orgId: null, kind: 'daemon_register', createdAt: at }
      ]
    })
    expect((await read(ownerId)).statusCode).toBe(403)
    entitlement = 'active'
    expect((await read(member.oidcSubject!)).statusCode).toBe(403)
    const first = await read(ownerId, '?limit=1')
    expect(first.headers['cache-control']).toBe('no-store')
    expect(first.json().items[0].kind).toBe('api_key_create')
    const second = await read(ownerId, '?limit=1&before=' + first.json().next)
    expect(second.json().items).toMatchObject([{ id: String(created.id), actorName: 'Example owner', metadata: meta }])
    expect(second.json().next).toBeNull()
    expect(second.body).not.toContain('hidden')
    expect((await read(ownerId, '?q=hidden')).json().items).toEqual([])
    expect(
      (await read(ownerId, '?kind=member_change&from=2027-01-01&to=2027-01-01&q=OWNER&actor=' + ownerId)).json().items
    ).toHaveLength(1)
    expect((await read(ownerId, '?from=2027-02-01&to=2027-01-01')).statusCode).toBe(400)
    // A member named as the target of an edit is not the actor.
    expect((await read(ownerId, '?actor=' + member.id)).json().items).toEqual([])
    await prisma.auditEvent.createMany({
      data: [
        { orgId, actorUserId: member.id, kind: 'member_change', createdAt: at },
        { orgId: randomUUID(), actorUserId: member.id, kind: 'member_change', createdAt: at },
        { orgId, actorUserId: member.id, kind: 'agent_update', createdAt: at }
      ]
    })
    const people = '?actor=' + ownerId + '&actor=' + member.id + '&kind=member_change&limit=1'
    const byActor = (await read(ownerId, people)).json()
    expect(byActor.items).toMatchObject([{ actorUserId: member.id }])
    const older = (await read(ownerId, people + '&before=' + byActor.next)).json()
    expect(older.items).toMatchObject([{ actorUserId: ownerId }])
    expect(older.next).toBeNull()
    expect((await read(ownerId, '?actor=' + ownerId + '&actor=')).statusCode).toBe(400)
    const target = { repoFullName: 'example-org/example-repo', pullNumber: 42, provider: 'github' }
    const grant = { repoFullName: 'example-org/Example Project/demo', provider: 'azure-devops', previousAccess: 'read' }
    await prisma.auditEvent.createMany({
      data: [
        { orgId, kind: 'pull_request_merge', details: { ...target, credential: 'hidden' } },
        { orgId, kind: 'agent_repo_change', details: grant },
        { orgId, kind: 'agent_repo_change', details: { repoFullName: 'https://example.test/hidden' } }
      ]
    })
    const matches = (await read(ownerId, '?q=example-repo')).json().items
    expect(matches.map((item: { metadata: unknown }) => item.metadata)).toEqual([target])
    const changes = (await read(ownerId, '?kind=agent_repo_change')).json().items
    expect(changes.map((item: { metadata: unknown }) => item.metadata)).toEqual([{}, grant])
    const change = {
      permissionMode: { before: 'auto', after: 'default' },
      sharedWith: { before: [], after: [member.id] }
    }
    await prisma.auditEvent.create({
      data: {
        orgId,
        kind: 'agent_permission_change',
        actorUserId: ownerId,
        changes: change,
        details: { agentName: 'demo', env: 'hidden' }
      }
    })
    await prisma.auditEvent.create({
      data: {
        orgId,
        kind: 'session_start',
        details: { sessionId: 'child/42', parentSessionId: 'parent:7', title: 'hidden' }
      }
    })
    const child = await read(ownerId, '?kind=session_start&q=parent%3A7')
    expect(child.json().items).toMatchObject([{ sessionId: 'child/42', metadata: { parentSessionId: 'parent:7' } }])
    const multi = '?kind=session_start&kind=agent_permission_change&limit=1'
    const initial = (await read(ownerId, multi)).json()
    expect(initial.items).toMatchObject([{ kind: 'session_start' }])
    expect((await read(ownerId, multi + '&before=' + initial.next)).json().items).toMatchObject([
      { kind: 'agent_permission_change' }
    ])
    const hidden = (await read(ownerId, '?excludeKind=session_start&excludeKind=session_end&q=parent%3A7')).json()
    expect(hidden.items).toEqual([])
    expect(hidden.kinds).toContain('session_start')
    const none = new URLSearchParams()
    for (const kind of hidden.kinds) none.append('excludeKind', kind)
    expect((await read(ownerId, '?' + none)).json().items).toEqual([])
    expect((await read(ownerId, '?kind=agent_create&kind=unknown')).statusCode).toBe(400)
    const filtered = await read(ownerId, '?kind=agent_permission_change&q=' + member.id)
    expect(filtered.json().items).toMatchObject([{ changes: change, metadata: { agentName: 'demo' } }])
    expect(filtered.body).not.toContain('hidden')
    const signIn = { ipAddress: '2001:db8::7', actorUserId: ownerId }
    await prisma.auditEvent.create({
      data: {
        ...signIn,
        orgId,
        kind: 'web_sign_in',
        signInKey: 'hidden',
        details: { method: 'sso', authenticatedAt: at.toISOString() }
      }
    })
    const byIp = await read(ownerId, '?kind=web_sign_in&q=2001%3Adb8%3A%3A7')
    expect(byIp.json().items).toMatchObject([
      { ...signIn, metadata: { method: 'sso', authenticatedAt: at.toISOString() } }
    ])
    expect(byIp.body).not.toContain('hidden')
    const exported = await exportBatch(prisma, { orgId, tx: 0n, id: 0n })
    expect(exported.items.find((row) => row.kind === 'web_sign_in')).toMatchObject(signIn)
    expect(exported.items.find((row) => row.kind === 'agent_permission_change')?.changes).toEqual(change)
    expect(JSON.stringify(exported.items)).not.toContain('hidden')
    const artifact = { objectType: 'artifact', artifactId: randomUUID(), name: '第三季度 plan (final).pdf', bytes: 5 }
    const shared = { action: 'share_added', targetId: 'identity:slack:T1:U1', role: 'viewer' }
    await prisma.auditEvent.createMany({
      data: [
        { orgId, kind: 'artifact_upload', details: { ...artifact, mediaType: 'application/pdf', token: 'hidden' } },
        { orgId, kind: 'artifact_access_change', details: { ...artifact, ...shared } },
        { orgId, kind: 'artifact_delete', details: { ...artifact, name: 'hidden\nname', mediaType: 'hidden' } },
        // Free text named like an artifact's name stays hidden everywhere else.
        { orgId, kind: 'cron_change', details: { name: 'hidden name' } }
      ]
    })
    const { name: _name, ...unnamed } = artifact
    const artifacts = (
      await read(ownerId, '?kind=artifact_upload&kind=artifact_access_change&kind=artifact_delete&kind=cron_change')
    ).json()
    expect(artifacts.items.map((item: { metadata: unknown }) => item.metadata)).toEqual([
      {},
      unnamed,
      { ...artifact, ...shared },
      { ...artifact, mediaType: 'application/pdf' }
    ])
    entitlement = 'read_only'
    expect((await read(ownerId)).statusCode).toBe(200)
    entitlement = undefined
    expect((await read(ownerId, '?before=' + first.json().next)).statusCode).toBe(403)
  } finally {
    await app.http.close()
    await app.shutdown()
    idp.close()
  }
})

it('does not checkpoint past an older open write when the later event commits first', async () => {
  const start = { orgId, id: 0n, tx: 0n }
  const row = { orgId, kind: 'directory_change' as const }
  await prisma.$transaction(async (tx) => {
    await tx.auditEvent.create({ data: row })
    await prisma.auditEvent.create({ data: row })
    expect((await exportBatch(prisma, start)).items).toEqual([])
  })
  const batch = await exportBatch(prisma, start)
  expect(batch.items).toHaveLength(2)
  expect((await exportBatch(prisma, checkpoint.parse(batch.next))).items).toEqual([])
})
