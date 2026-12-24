// One effective conversation scope across HTTP, SQL lists and the agent's signed downloads.
import { randomUUID } from 'node:crypto'
import { afterEach, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, channelSession, harness, makeUser, newSession, publish } from '../fixtures/artifacts.js'
import { PgArtifactRepo, PgArtifactFolderRepo } from '../../src/persistence/index.js'
import { generalAccessFollowsLatestLink } from '../../src/artifacts/shares.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((app) => app.close()))
})

it('uses the granting folder scope, replaces it on moves, and agrees on HTTP, SQL lists and agent downloads', async () => {
  const [owner, aMember, bMember] = await Promise.all([
    makeUser(`ga-${randomUUID()}`, 'collaborator'),
    makeUser(`ga-${randomUUID()}`, 'collaborator'),
    makeUser(`ga-${randomUUID()}`, 'collaborator')
  ])
  const own = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${owner}` })
  const a = await channelSession(own.agent.id, { ownerIdentity: `user:${owner}` })
  const b = await channelSession(own.agent.id, { ownerIdentity: `user:${owner}` })
  await prisma.sessionMeta.update({ where: { id: a.sessionId }, data: { platform: 'slack', channelName: 'marketing' } })
  await prisma.sessionMeta.update({
    where: { id: b.sessionId },
    data: { platform: 'slack', channelName: 'engineering' }
  })
  await prisma.sessionExternalAccessPolicy.upsert({
    where: { orgId_provider: { orgId: DEFAULT_ORG_ID, provider: 'slack' } },
    create: { orgId: DEFAULT_ORG_ID, provider: 'slack', state: 'enabled' },
    update: { state: 'enabled' }
  })
  const scopesOf = (userId: string) => (userId === aMember ? [a.scopeId] : userId === bMember ? [b.scopeId] : [])
  const h = harness([], undefined, {
    memberAccess: async (_orgId, principal, subjects) => ({
      identitySet: new Set([`user:${principal.userId}`]),
      externalAccess: {
        policies: [{ provider: 'slack', readFenceRev: null }],
        allowedScopes: subjects.flatMap((s) =>
          s.visibility === 'external' && scopesOf(principal.userId).includes(s.externalScopeId)
            ? [{ id: s.externalScopeId, aclRevision: 0n }]
            : []
        ),
        decisionAt: new Date()
      }
    })
  })
  const apps = new Map<string, HttpApp['app']>()
  const call = (userId: string, method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) => {
    if (!apps.has(userId)) {
      const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
        artifacts: h.service,
        sessionAccessPlugins: [
          {
            provider: 'slack',
            available: true,
            resolve: async (scopes, viewer) => ({
              allowedScopes: scopes
                .filter((s) => scopesOf(viewer.userId).includes(s.id))
                .map((s) => ({ id: s.id, aclRevision: s.aclRevision })),
              degraded: false
            })
          }
        ]
      })
      opened.push(app)
      apps.set(userId, app.app)
    }
    return apps.get(userId)!.inject({ method, url: `${ORG}${path}`, ...(payload ? { payload } : {}) })
  }
  const folder = async (sessionId: string, name: string) =>
    (
      await h.service.createFolder(DEFAULT_ORG_ID, {
        agentId: own.agent.id,
        sessionId,
        name,
        initiator: { kind: 'console', userId: owner }
      })
    ).folderId
  const fa = await folder(a.sessionId, 'Channel A')
  const fb = await folder(b.sessionId, 'Channel B')
  const { artifactId: id } = await publish(h, own.agent, a.sessionId)
  const move = (folderId: string | null) => call(owner, 'POST', `/artifacts/${id}/move`, { folderId })
  const check = async (allowed: string, denied: string, role: 'viewer' | 'editor') => {
    const read = await call(allowed, 'GET', `/artifacts/${id}`)
    expect(read.statusCode).toBe(200)
    expect(read.json()).toMatchObject({ role, permissions: { share: false, restore: role === 'editor' } })
    expect((await call(denied, 'GET', `/artifacts/${id}`)).statusCode).toBe(404)
    for (const userId of [allowed, denied]) {
      const list = (await call(userId, 'GET', '/artifacts')).json()
      expect(JSON.stringify(list).includes(id)).toBe(userId === allowed)
      expect((await call(userId, 'GET', `/artifacts/${id}/revisions/1/file?path=index.html`)).statusCode).toBe(
        userId === allowed ? 200 : 404
      )
      const req = { agentId: own.agent.id, sessionId: own.sessionId, initiator: { kind: 'console' as const, userId } }
      const agentList = await h.service.list(DEFAULT_ORG_ID, req)
      expect(agentList.artifacts.some((entry) => entry.artifactId === id)).toBe(userId === allowed)
      const download = h.service.fetch(DEFAULT_ORG_ID, { ...req, artifactId: id, network: 'cluster' })
      if (userId === allowed) expect((await download).downloads).toHaveLength(1)
      else await expect(download).rejects.toMatchObject({ reason: 'not-found' })
    }
  }
  await move(fb)
  expect(await new PgArtifactRepo(prisma).get(DEFAULT_ORG_ID, id)).toMatchObject({
    externalScopeId: a.scopeId,
    generalAccessScopeId: b.scopeId
  })
  expect((await call(owner, 'GET', `/artifacts/${id}`)).json().sharing.conversation).toMatchObject({
    provider: 'slack',
    scopeId: b.scopeId,
    displayName: null
  })
  expect((await call(bMember, 'GET', `/artifacts/${id}`)).json().sharing.conversation.displayName).toBe('engineering')
  await check(bMember, aMember, 'viewer')
  await call(owner, 'PUT', `/artifact-folders/${fb}/general-access`, { tier: 'conversation', role: 'editor' })
  await check(bMember, aMember, 'editor')
  // The owner explicitly keeps B at Viewer; subsequent folder changes cannot change it.
  await call(owner, 'PUT', `/artifacts/${id}/general-access`, { tier: 'conversation', role: 'viewer' })
  await call(owner, 'PUT', `/artifact-folders/${fb}/general-access`, { tier: 'restricted' })
  await check(bMember, aMember, 'viewer')
  expect((await call(bMember, 'GET', `/artifacts/${id}`)).json().sharing.conversation.displayName).toBe('engineering')
  await move(fa)
  await check(aMember, bMember, 'viewer')
  expect((await call(aMember, 'GET', `/artifacts/${id}`)).json().sharing.conversation.displayName).toBe('marketing')
  await prisma.sessionMeta.update({ where: { id: a.sessionId }, data: { channelName: null } })
  expect((await call(aMember, 'GET', `/artifacts/${id}`)).json().sharing.conversation.displayName).toBeNull()
  await move(null)
  for (const member of [aMember, bMember]) expect((await call(member, 'GET', `/artifacts/${id}`)).statusCode).toBe(404)
})

it('ignores a delayed old-link callback after a move, including when the destination is public', async () => {
  const h = harness()
  const own = await agentAndSession()
  const { artifactId } = await publish(h, own.agent, own.sessionId)
  const repo = new PgArtifactRepo(prisma)
  await repo.changeSharing(DEFAULT_ORG_ID, artifactId, (state) => ({ ...state, generalAccess: 'link' }))
  // A real move to a folder then back to root clears the setting; a root no-op must not.
  const folder = await h.service.createFolder(DEFAULT_ORG_ID, {
    agentId: own.agent.id,
    sessionId: own.sessionId,
    name: 'Public'
  })
  await new PgArtifactFolderRepo(prisma).changeSharing(DEFAULT_ORG_ID, folder.folderId, (state) => ({
    ...state,
    generalAccess: 'link'
  }))
  await repo.moveToFolder(DEFAULT_ORG_ID, artifactId, folder.folderId)
  await generalAccessFollowsLatestLink(repo)(DEFAULT_ORG_ID, artifactId)
  expect(await repo.get(DEFAULT_ORG_ID, artifactId)).toMatchObject({
    generalAccessOverride: false,
    generalAccess: 'link',
    generalAccessSourceId: folder.folderId
  })
  await repo.moveToFolder(DEFAULT_ORG_ID, artifactId, null)
  await generalAccessFollowsLatestLink(repo)(DEFAULT_ORG_ID, artifactId)
  expect(await repo.get(DEFAULT_ORG_ID, artifactId)).toMatchObject({
    generalAccessOverride: false,
    generalAccess: 'restricted'
  })
})

it('resolves names by exact organization/provider/scope across platforms, with no fabricated fallback', async () => {
  const { agent } = await agentAndSession()
  const { PgSessionRepo } = await import('../../src/persistence/index.js')
  const { OrgId } = await import('../../src/domain/ids.js')
  const repo = new PgSessionRepo(prisma)
  for (const provider of ['slack', 'telegram', 'discord', 'feishu']) {
    const first = await channelSession(agent.id)
    const second = await channelSession(agent.id)
    for (const [record, name] of [
      [first, 'Marketing'],
      [second, 'Engineering']
    ] as const) {
      // The real platform ingestion uses conversation scopes, while older fixtures use channel.
      await prisma.sessionMeta.update({
        where: { id: record.sessionId },
        data: { externalScopeId: null, externalResolution: 'pending' }
      })
      await prisma.externalScope.update({
        where: { id: record.scopeId },
        data: { provider, resourceKind: 'conversation' }
      })
      await prisma.sessionMeta.update({
        where: { id: record.sessionId },
        data: {
          platform: provider,
          externalProvider: provider,
          externalScopeId: record.scopeId,
          externalResolution: 'settled',
          channelName: name
        }
      })
    }
    expect(await repo.externalScopeName(OrgId(DEFAULT_ORG_ID), provider, first.scopeId)).toBe('Marketing')
    expect(await repo.externalScopeName(OrgId(DEFAULT_ORG_ID), provider, second.scopeId)).toBe('Engineering')
    expect(await repo.externalScopeName(OrgId(DEFAULT_ORG_ID), 'unknown', first.scopeId)).toBeNull()
    expect(await repo.externalScopeName(OrgId('another-org'), provider, first.scopeId)).toBeNull()
    await prisma.externalScope.update({ where: { id: first.scopeId }, data: { revokedAt: new Date() } })
    expect(await repo.externalScopeName(OrgId(DEFAULT_ORG_ID), provider, first.scopeId)).toBeNull()
  }
})

it('reads as the organization only what is open to all of it, whoever started the turn', async () => {
  const h = harness()
  const own = await agentAndSession()
  const repo = new PgArtifactRepo(prisma)
  const make = async (state: Partial<Parameters<Parameters<PgArtifactRepo['changeSharing']>[2]>[0]>) => {
    const { artifactId } = await publish(h, own.agent, own.sessionId)
    await repo.changeSharing(DEFAULT_ORG_ID, artifactId, (before) => ({ ...before, entries: [], ...state }))
    return artifactId
  }
  const organization = await make({ generalAccess: 'organization' })
  const link = await make({ generalAccess: 'link' })
  const restricted = await make({ generalAccess: 'restricted' })
  const named = await make({
    generalAccess: 'restricted',
    entries: [{ principal: { kind: 'organization' }, role: 'viewer' }]
  })
  const channel = await channelSession(own.agent.id)
  const conversation = await make({
    generalAccess: 'conversation',
    externalProvider: 'slack',
    externalScopeId: channel.scopeId
  })
  const inherited = await make({ generalAccess: 'restricted' })
  const folder = await h.service.createFolder(DEFAULT_ORG_ID, {
    agentId: own.agent.id,
    sessionId: own.sessionId,
    name: 'Handbook'
  })
  await new PgArtifactFolderRepo(prisma).changeSharing(DEFAULT_ORG_ID, folder.folderId, (state) => ({
    ...state,
    generalAccess: 'organization'
  }))
  await repo.moveToFolder(DEFAULT_ORG_ID, inherited, folder.folderId)

  // The owner started the turn, and could read every one of them.
  const read = { agentId: own.agent.id, sessionId: own.sessionId, as: 'organization' as const }
  const initiator = { kind: 'console' as const, userId: DEFAULT_OWNER_ID }
  const open = [organization, link, inherited]
  const page = await h.service.list(DEFAULT_ORG_ID, { ...read, initiator })
  expect(page.artifacts.map((a) => a.artifactId).sort()).toEqual([...open].sort())
  expect(page.artifacts.every((a) => a.role === undefined)).toBe(true)
  for (const artifactId of open) {
    const got = await h.service.fetch(DEFAULT_ORG_ID, { ...read, initiator, artifactId, network: 'cluster' })
    expect(got.downloads).toHaveLength(1)
  }
  for (const artifactId of [restricted, named, conversation, randomUUID()])
    await expect(
      h.service.fetch(DEFAULT_ORG_ID, { ...read, initiator, artifactId, network: 'cluster' })
    ).rejects.toMatchObject({ reason: 'not-found' })

  // A session no person started reads the same.
  const nobody = await newSession(own.agent.id, { ownerIdentity: null })
  const alone = await h.service.list(DEFAULT_ORG_ID, { ...read, sessionId: nobody })
  expect(alone.artifacts).toHaveLength(open.length)
})
