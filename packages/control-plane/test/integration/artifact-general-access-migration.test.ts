// Run the exact migration on populated pre-change tables, then exercise the resulting sharing through HTTP.
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp } from '../fakes/build-http.js'
import { agentAndSession, channelSession, harness, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`

it('migrates nested defaults to exact ancestor scope and role while preserving roots, fixed notes, named grants and live independent links', async () => {
  const h = harness()
  const built = buildHttpApp(prisma, {}, undefined, undefined, { artifacts: h.service })
  const call = (method: 'GET' | 'POST' | 'PUT', path: string, payload?: object) =>
    built.app.inject({ method, url: `${ORG}${path}`, ...(payload ? { payload } : {}) })
  const publicRead = (route: string, payload: object) =>
    built.app.inject({
      method: 'POST',
      url: `/api/v1/artifact-folder-shares/${route}`,
      payload,
      headers: { authorization: '' }
    })
  const folder = async (name: string, parentId?: string) => {
    const result = await call('POST', '/artifact-folders', { name, ...(parentId ? { parentId } : {}) })
    expect(result.statusCode).toBe(201)
    return result.json().id as string
  }
  const setFolder = (id: string, tier: string, role = 'viewer') =>
    call('PUT', `/artifact-folders/${id}/general-access`, { tier, role })
  const setArtifact = (id: string, tier: string) => call('PUT', `/artifacts/${id}/general-access`, { tier })
  const address = async (kind: 'artifacts' | 'artifact-folders', id: string) =>
    (await call('GET', `/${kind}/${id}/shares`)).json().shares[0] as { id: string; token: string }
  const artifact = async (parentId: string | null, sessionId: string) => {
    const result = await publish(h, own.agent, sessionId)
    if (parentId)
      expect((await call('POST', `/artifacts/${result.artifactId}/move`, { folderId: parentId })).statusCode).toBe(200)
    return result.artifactId
  }
  const own = await agentAndSession({ visibility: 'private', ownerIdentity: `user:${DEFAULT_OWNER_ID}` })
  const scopeA = await channelSession(own.agent.id)
  const scopeB = await channelSession(own.agent.id)
  try {
    const rootA = await folder('Channel A')
    const rootB = await folder('Channel B')
    const middle = await folder('Old channel B choice', rootA)
    const deep = await folder('Old Private choice', middle)
    const publicRoot = await folder('Public root')
    const publicChild = await folder('Independent public folder', publicRoot)
    const publicDeep = await folder('Old Private folder', publicChild)
    const revokedFolder = await folder('Old revoked public folder', publicRoot)
    const scoped = await artifact(deep, scopeB.sessionId)
    const directPublic = await artifact(publicRoot, own.sessionId)
    const inheritedPublic = await artifact(publicDeep, own.sessionId)
    const revoked = await artifact(publicRoot, own.sessionId)
    const mismatched = await artifact(publicRoot, own.sessionId)
    const members = await artifact(publicRoot, own.sessionId)
    const fixedNotes = await artifact(publicRoot, own.sessionId)
    const rootPrivate = await artifact(null, own.sessionId)
    const rootScoped = await artifact(null, scopeB.sessionId)
    const rootPublic = await artifact(null, own.sessionId)
    await setFolder(publicRoot, 'link')
    await setFolder(publicChild, 'link')
    await setFolder(revokedFolder, 'link')
    for (const id of [directPublic, revoked, mismatched, members, rootPublic]) await setArtifact(id, 'link')
    const rootLink = await address('artifact-folders', publicRoot)
    const childLink = await address('artifact-folders', publicChild)
    const directLink = await address('artifacts', directPublic)
    const revokedLink = await address('artifacts', revoked)
    const mismatchedLink = await address('artifacts', mismatched)
    const memberLink = await address('artifacts', members)
    const revokedFolderLink = await address('artifact-folders', revokedFolder)
    await prisma.artifactShare.updateMany({
      where: { id: { in: [revokedLink.id, revokedFolderLink.id] } },
      data: { revokedAt: new Date() }
    })
    await prisma.artifactShare.update({ where: { id: memberLink.id }, data: { audience: 'org' } })
    // These are stored pre-change choices; new fields will be dropped before running the migration.
    for (const [id, scopeId, role] of [
      [rootA, scopeA.scopeId, 'editor'],
      [rootB, scopeB.scopeId, 'viewer'],
      [middle, scopeB.scopeId, 'viewer']
    ] as const) {
      await prisma.artifactFolder.update({
        where: { id },
        data: {
          generalAccess: 'conversation',
          generalAccessRole: role,
          externalProvider: 'slack',
          externalScopeId: scopeId
        }
      })
    }
    await prisma.artifactFolder.updateMany({
      where: { id: { in: [deep, publicDeep] } },
      data: { generalAccess: 'restricted', generalAccessRole: 'viewer' }
    })
    await prisma.artifact.update({
      where: { id: scoped },
      data: { generalAccess: 'conversation', generalAccessRole: 'viewer' }
    })
    await prisma.artifact.update({
      where: { id: members },
      data: { generalAccess: 'organization', generalAccessRole: 'editor', listed: true }
    })
    await prisma.artifact.updateMany({
      where: { id: { in: [inheritedPublic, mismatched, fixedNotes] } },
      data: { generalAccess: 'restricted', generalAccessRole: 'viewer' }
    })
    await prisma.artifact.update({
      where: { id: fixedNotes },
      data: {
        notesAgentId: own.agent.id,
        notesIntegrationId: randomUUID(),
        notesConversationId: 'channel-example',
        notesKind: 'group'
      }
    })
    await prisma.artifactAccess.create({
      data: {
        id: randomUUID(),
        orgId: DEFAULT_ORG_ID,
        artifactId: scoped,
        principal: 'identity',
        identity: 'user:named-reader',
        principalKey: 'identity:user:named-reader',
        role: 'viewer',
        createdByIdentity: `user:${DEFAULT_OWNER_ID}`
      }
    })
    await prisma.artifactAccess.create({
      data: {
        id: randomUUID(),
        orgId: DEFAULT_ORG_ID,
        folderId: middle,
        principal: 'identity',
        identity: 'user:named-editor',
        principalKey: 'identity:user:named-editor',
        role: 'editor'
      }
    })
    const entriesBefore = await prisma.artifactAccess.findMany({ orderBy: { id: 'asc' } })
    const ownersBefore = await prisma.artifact.findMany({
      select: { id: true, ownerIdentity: true, updatedAt: true },
      orderBy: { id: 'asc' }
    })
    const foldersBefore = await prisma.artifactFolder.findMany({
      select: { id: true, ownerIdentity: true, updatedAt: true },
      orderBy: { id: 'asc' }
    })
    const rootChoices = await prisma.artifact.findMany({
      where: { id: { in: [rootPrivate, rootScoped, rootPublic] } },
      select: { id: true, generalAccess: true, generalAccessRole: true, externalProvider: true, externalScopeId: true },
      orderBy: { id: 'asc' }
    })
    const preservedLinks = await prisma.artifactShare.findMany({
      where: { id: { in: [rootLink.id, childLink.id, directLink.id, memberLink.id] } },
      orderBy: { id: 'asc' }
    })
    const sql = await readFile(
      new URL('../../prisma/migrations/20270314000000_artifact_general_access_override/migration.sql', import.meta.url),
      'utf8'
    )
    // The transaction restores the real old shape locally; failures roll back DDL as well as data.
    await prisma.$transaction(
      async (tx) => {
        for (const table of ['artifact', 'artifact_folder']) {
          await tx.$executeRawUnsafe(
            `ALTER TABLE "${table}" DROP COLUMN "generalAccessOverride", DROP COLUMN "generalAccessProvider", DROP COLUMN "generalAccessScopeId", DROP COLUMN "generalAccessSourceId"`
          )
        }
        for (const statement of sql.split(/;\s*\n/).filter((part) => part.replace(/--.*$/gm, '').trim()))
          await tx.$executeRawUnsafe(statement)
      },
      { timeout: 30_000 }
    )
    const inheritedA = {
      generalAccessOverride: false,
      generalAccess: 'conversation',
      generalAccessRole: 'editor',
      generalAccessProvider: 'slack',
      generalAccessScopeId: scopeA.scopeId,
      generalAccessSourceId: rootA
    }
    for (const id of [middle, deep])
      expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id } })).toMatchObject(inheritedA)
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: scoped } })).toMatchObject({
      ...inheritedA,
      externalScopeId: scopeB.scopeId
    })
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: publicDeep } })).toMatchObject({
      generalAccessOverride: false,
      generalAccess: 'link',
      generalAccessSourceId: publicChild
    })
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: revokedFolder } })).toMatchObject({
      generalAccessOverride: false,
      generalAccess: 'link',
      generalAccessSourceId: publicRoot
    })
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: inheritedPublic } })).toMatchObject({
      generalAccessOverride: false,
      generalAccess: 'link',
      generalAccessRole: 'viewer',
      generalAccessSourceId: publicChild
    })
    for (const id of [revoked, mismatched])
      expect(await prisma.artifact.findUniqueOrThrow({ where: { id } })).toMatchObject({
        generalAccessOverride: false,
        generalAccess: 'link',
        generalAccessSourceId: publicRoot
      })
    expect(
      (await prisma.artifactShare.findUniqueOrThrow({ where: { id: mismatchedLink.id } })).revokedAt
    ).not.toBeNull()
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: members } })).toMatchObject({
      generalAccessOverride: true,
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      generalAccessSourceId: null
    })
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: fixedNotes } })).toMatchObject({
      generalAccessOverride: true,
      generalAccess: 'restricted'
    })
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: publicChild } })).toMatchObject({
      generalAccessOverride: true,
      generalAccess: 'link',
      generalAccessSourceId: null
    })
    for (const id of [rootPrivate, rootScoped, rootPublic, directPublic]) {
      expect(await prisma.artifact.findUniqueOrThrow({ where: { id } })).toMatchObject({
        generalAccessOverride: true,
        generalAccessSourceId: null
      })
    }
    expect(
      await prisma.artifact.findMany({
        where: { id: { in: [rootPrivate, rootScoped, rootPublic] } },
        select: {
          id: true,
          generalAccess: true,
          generalAccessRole: true,
          externalProvider: true,
          externalScopeId: true
        },
        orderBy: { id: 'asc' }
      })
    ).toEqual(rootChoices)
    expect(await prisma.artifactAccess.findMany({ orderBy: { id: 'asc' } })).toEqual(entriesBefore)
    expect(
      await prisma.artifact.findMany({
        select: { id: true, ownerIdentity: true, updatedAt: true },
        orderBy: { id: 'asc' }
      })
    ).toEqual(ownersBefore)
    expect(
      await prisma.artifactFolder.findMany({
        select: { id: true, ownerIdentity: true, updatedAt: true },
        orderBy: { id: 'asc' }
      })
    ).toEqual(foldersBefore)
    expect(
      await prisma.artifactShare.findMany({
        where: { id: { in: preservedLinks.map((link) => link.id) } },
        orderBy: { id: 'asc' }
      })
    ).toEqual(preservedLinks)
    expect(
      (await publicRead('read', { token: rootLink.token })).json().artifacts.map((a: { id: string }) => a.id)
    ).toEqual(expect.arrayContaining([directPublic, revoked, mismatched]))
    expect(
      (await publicRead('file', { token: rootLink.token, artifactId: inheritedPublic, path: 'index.html' })).statusCode
    ).toBe(200)
    expect(
      (await publicRead('file', { token: rootLink.token, artifactId: members, path: 'index.html' })).statusCode
    ).toBe(404)
    expect(
      (await publicRead('file', { token: rootLink.token, artifactId: fixedNotes, path: 'index.html' })).statusCode
    ).toBe(404)
    // Future folder changes propagate until a new owner override; no-op moves preserve that override.
    await setFolder(rootA, 'conversation', 'viewer')
    expect((await call('GET', `/artifacts/${scoped}`)).json().sharing.generalAccess).toMatchObject({
      inherited: true,
      tier: 'conversation',
      role: 'viewer'
    })
    await setArtifact(scoped, 'restricted')
    await setFolder(rootA, 'organization', 'editor')
    expect((await call('GET', `/artifacts/${scoped}`)).json().sharing.generalAccess).toMatchObject({
      inherited: false,
      tier: 'restricted'
    })
    await call('POST', `/artifacts/${scoped}/move`, { folderId: deep })
    expect((await call('GET', `/artifacts/${scoped}`)).json().sharing.generalAccess.inherited).toBe(false)
    await call('POST', `/artifacts/${scoped}/move`, { folderId: rootB })
    expect((await call('GET', `/artifacts/${scoped}`)).json().sharing).toMatchObject({
      generalAccess: { inherited: true, tier: 'conversation', role: 'viewer' },
      conversation: { scopeId: scopeB.scopeId }
    })
    await call('POST', `/artifacts/${directPublic}/move`, { folderId: null })
    expect((await call('GET', `/artifacts/${directPublic}`)).json().sharing.generalAccess.tier).toBe('restricted')
    expect((await prisma.artifactShare.findUniqueOrThrow({ where: { id: directLink.id } })).revokedAt).not.toBeNull()
    expect(
      (await publicRead('file', { token: rootLink.token, artifactId: directPublic, path: 'index.html' })).statusCode
    ).toBe(404)
    await call('POST', `/artifacts/${directPublic}/move`, { folderId: publicDeep })
    expect(
      (await publicRead('file', { token: rootLink.token, artifactId: directPublic, path: 'index.html' })).statusCode
    ).toBe(200)
  } finally {
    await built.close()
  }
})
