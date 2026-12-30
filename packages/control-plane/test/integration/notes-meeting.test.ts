// Meeting notes (meeting-notetaker.md §6, §8.1): the source migration, the member audience and the list, against real Postgres.
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, makeUser, manifestOf, newSession, publish } from '../fixtures/artifacts.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { PgArtifactRepo } from '../../src/persistence/index.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { type ArtifactManifest, type ArtifactManifestFile } from '@agentconnect.md/protocol'

const MIGRATION = fileURLToPath(
  new URL('../../prisma/migrations/20270317000000_notes_meeting_source/migration.sql', import.meta.url)
)
const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const INTEGRATION = 'b1b1b1b1-1111-4111-8111-111111111111'
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

const notesDoc = (body = '# Notes') => manifestOf(['notes.md', body, 'text/markdown'])

/** A meeting notes run of `agentId`, as ingest records one: owners only, with the members its requester resolved to. */
async function meetingRun(agentId: string, meetingId: string, memberUserIds: string[] = []) {
  const sessionId = await newSession(agentId)
  await prisma.sessionMeta.update({
    where: { id: sessionId },
    data: { visibility: 'schedule', notesSource: { kind: 'meeting', meetingId, memberUserIds } }
  })
  return sessionId
}

async function archiveRun(agentId: string) {
  const sessionId = await newSession(agentId)
  const notesSource = { integrationId: INTEGRATION, conversationId: 'chat-example-group', kind: 'group' }
  await prisma.sessionMeta.update({ where: { id: sessionId }, data: { visibility: 'schedule', notesSource } })
  return sessionId
}

function appAs(userId: string, h: ReturnType<typeof harness>, meetings = true) {
  const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId, MEETINGS_ENABLED: meetings }, undefined, undefined, {
    artifacts: h.service
  })
  opened.push(app)
  return app.app
}

/** An agent with one meeting's notes listing `members`, and an archive's notes. */
async function seed(members: string[]) {
  const h = harness()
  const { agent, agentId } = await agentAndSession()
  const meetingId = randomUUID()
  const meeting = await publish(h, agent, await meetingRun(agentId, meetingId, members), { manifest: notesDoc() })
  const archive = await publish(h, agent, await archiveRun(agentId), { manifest: notesDoc('# Archive') })
  return { h, agent, agentId, meetingId, meeting, archive }
}

describe('the meeting source migration', () => {
  it('leaves archive notes untouched, admits meeting notes with no integration, and keeps one per agent and meeting', async () => {
    const agentId = randomUUID()
    const row = (patch: Record<string, unknown>) => ({
      id: randomUUID(),
      orgId: DEFAULT_ORG_ID,
      title: 'Notes',
      visibility: 'private' as const,
      notesAgentId: agentId,
      ...patch
    })
    const group = row({
      notesIntegrationId: INTEGRATION,
      notesConversationId: 'chat-example-group',
      notesKind: 'group'
    })
    const direct = row({ notesIntegrationId: INTEGRATION, notesConversationId: 'user-alice', notesKind: 'direct' })
    const plain = { id: randomUUID(), orgId: DEFAULT_ORG_ID, title: 'Report', visibility: 'org' as const }
    await prisma.artifact.createMany({ data: [group, direct, plain] })
    const ids = [group.id, direct.id, plain.id]
    const before = await prisma.artifact.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })

    // The migrated database already holds the new constraint, index and table, so only the constraint rewrite runs again.
    const sql = await readFile(MIGRATION, 'utf8')
    await prisma.$executeRawUnsafe(sql.slice(0, sql.indexOf('CREATE UNIQUE INDEX')))
    expect(await prisma.artifact.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } })).toEqual(before)

    const meetingId = randomUUID()
    const meeting = row({ notesConversationId: meetingId, notesKind: 'meeting' })
    await prisma.artifact.create({ data: meeting })
    // The CHECK refuses a meeting with an integration, an archive without one, and a kind it does not know.
    const refused = async (patch: Record<string, unknown>) =>
      expect(prisma.artifact.create({ data: row(patch) })).rejects.toThrow()
    await refused({ notesIntegrationId: INTEGRATION, notesConversationId: randomUUID(), notesKind: 'meeting' })
    await refused({ notesConversationId: 'chat-example-other', notesKind: 'group' })
    await refused({ notesIntegrationId: INTEGRATION, notesConversationId: 'c', notesKind: 'channel' })
    // A NULL kind must not slip past the meeting clause as an unknown.
    await refused({ notesConversationId: randomUUID() })
    // One agent's notes of one meeting are one row; another agent's of the same meeting are their own.
    await refused({ notesConversationId: meetingId, notesKind: 'meeting' })
    await prisma.artifact.create({
      data: row({ notesAgentId: randomUUID(), notesConversationId: meetingId, notesKind: 'meeting' })
    })
  })
})

describe('the meeting notes publisher', () => {
  it('records the meeting and its members, and keeps one notes per meeting across runs', async () => {
    const alice = await makeUser(`meeting-alice-${randomUUID()}`, 'collaborator')
    const { h, agent, agentId, meetingId, meeting } = await seed([alice])
    const repo = new PgArtifactRepo(prisma)
    const row = await repo.get(DEFAULT_ORG_ID, meeting.artifactId)
    expect(row).toMatchObject({
      ownerIdentity: null,
      visibility: 'private',
      notesSource: { agentId, kind: 'meeting', meetingId },
      notesMembers: [alice]
    })
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: meeting.artifactId } })).toMatchObject({
      notesIntegrationId: null,
      notesConversationId: meetingId,
      notesKind: 'meeting'
    })

    // A later run of the same meeting replaces the notes; another meeting gets its own.
    const again = await publish(h, agent, await meetingRun(agentId, meetingId, [alice]), {
      manifest: notesDoc('# Two')
    })
    expect(again).toMatchObject({ artifactId: meeting.artifactId, revision: 2 })
    const other = await publish(h, agent, await meetingRun(agentId, randomUUID()), { manifest: notesDoc() })
    expect(other.artifactId).not.toBe(meeting.artifactId)
    expect((await repo.get(DEFAULT_ORG_ID, other.artifactId))?.notesMembers).toBeUndefined()

    // Deleting the notes takes their member list with them.
    await prisma.artifact.delete({ where: { id: meeting.artifactId } })
    expect(await prisma.artifactNotesMember.count({ where: { artifactId: meeting.artifactId } })).toBe(0)
  })
})

describe('files beside meeting notes', () => {
  it('are refused, and a recording beside any other artifact too', async () => {
    const h = harness()
    const { agent, agentId, sessionId } = await agentAndSession()
    const doc = notesDoc().files[0]!
    const beside = async (file: ArtifactManifestFile, session: string) => {
      const manifest: ArtifactManifest = { entry: 'notes.md', files: [doc, file] }
      return h.service
        .begin(DEFAULT_ORG_ID, agent, {
          agentId,
          sessionId: session,
          title: 'Meeting',
          manifest,
          idempotencyKey: `notes-${randomUUID()}`,
          network: 'cluster',
          initiator: { kind: 'console', userId: DEFAULT_OWNER_ID }
        })
        .catch((e: unknown) => e)
    }
    const audio = { path: 'recording.webm', sha256: 'a'.repeat(64), bytes: 10, mediaType: 'audio/webm' }
    const marked = { ...audio, role: 'recording' as const }
    const meeting = await meetingRun(agentId, randomUUID())
    for (const refused of [
      await beside(audio, meeting),
      await beside(marked, meeting),
      await beside(marked, sessionId)
    ]) {
      expect(refused).toBeInstanceOf(ArtifactRefusal)
      expect(refused).toMatchObject({ reason: 'notes-format' })
    }
  })

  it('stay in a revision filed before, and the notes still open with them', async () => {
    const alice = await makeUser(`meeting-old-recording-${randomUUID()}`, 'collaborator')
    const { h, meeting } = await seed([alice])
    const revision = await prisma.artifactRevision.findFirstOrThrow({ where: { artifactId: meeting.artifactId } })
    const files = [
      ...(revision.manifest as unknown as ArtifactManifest).files,
      { path: 'recording.webm', sha256: 'a'.repeat(64), bytes: 10, mediaType: 'audio/webm', role: 'recording' }
    ]
    await prisma.artifactRevision.update({
      where: { id: revision.id },
      data: { manifest: { entry: 'notes.md', files }, fileCount: 2 }
    })
    const read = await appAs(alice, h).inject({
      method: 'GET',
      url: `${ORG}/artifacts/${meeting.artifactId}/revisions/1`
    })
    expect(read.statusCode, read.body).toBe(200)
  })
})

describe('meeting notes in the Notes list and on the notes page', () => {
  type Page = { notes: Array<Record<string, unknown>>; nextCursor: string | null }
  const list = async (app: ReturnType<typeof appAs>, query = '') =>
    (await app.inject({ method: 'GET', url: `${ORG}/notes${query}` })).json() as Page

  it('lists them to organization owners and the listed member, filtered by kind, and to no other member', async () => {
    const alice = await makeUser(`meeting-list-alice-${randomUUID()}`, 'collaborator')
    const bob = await makeUser(`meeting-list-bob-${randomUUID()}`, 'collaborator')
    const { h, agentId, meetingId, meeting, archive } = await seed([alice])

    const owner = await list(appAs(DEFAULT_OWNER_ID, h))
    expect(owner.notes.map((n) => n.artifactId)).toEqual([archive.artifactId, meeting.artifactId])
    expect(owner.notes[1]).toEqual(
      expect.objectContaining({
        agentId,
        kind: 'meeting',
        integrationId: null,
        conversationId: meetingId,
        meetingId,
        latestRevision: 1
      })
    )
    expect((await list(appAs(DEFAULT_OWNER_ID, h), '?kind=meeting')).notes.map((n) => n.artifactId)).toEqual([
      meeting.artifactId
    ])
    expect((await list(appAs(DEFAULT_OWNER_ID, h), '?kind=group')).notes.map((n) => n.artifactId)).toEqual([
      archive.artifactId
    ])

    // The requester reads the meeting's notes and not the archive's; another member reads neither.
    expect((await list(appAs(alice, h))).notes.map((n) => n.artifactId)).toEqual([meeting.artifactId])
    expect((await list(appAs(bob, h))).notes).toEqual([])
  })

  it('hides them entirely with meetings off, from owners and members alike', async () => {
    const alice = await makeUser(`meeting-off-${randomUUID()}`, 'collaborator')
    const { h, archive } = await seed([alice])
    expect((await list(appAs(DEFAULT_OWNER_ID, h, false))).notes.map((n) => n.artifactId)).toEqual([archive.artifactId])
    expect((await list(appAs(DEFAULT_OWNER_ID, h, false), '?kind=meeting')).notes).toEqual([])
    expect((await list(appAs(alice, h, false))).notes).toEqual([])
  })

  it('lets the listed member read the notes and nothing else', async () => {
    const alice = await makeUser(`meeting-read-${randomUUID()}`, 'collaborator')
    const bob = await makeUser(`meeting-other-${randomUUID()}`, 'collaborator')
    const { h, agentId, meetingId, meeting } = await seed([alice])
    const asAlice = appAs(alice, h)
    const read = await asAlice.inject({ method: 'GET', url: `${ORG}/artifacts/${meeting.artifactId}` })
    expect(read.statusCode, read.body).toBe(200)
    expect(read.json()).toMatchObject({
      notes: true,
      notesSource: { agentId, kind: 'meeting', integrationId: null, meetingId },
      edit: { action: 'none' },
      permissions: {
        rename: false,
        changeAudience: false,
        sharePublic: false,
        revokeShares: false,
        share: false,
        transferOwnership: false,
        delete: false
      }
    })
    const refused = async (method: 'PATCH' | 'DELETE' | 'POST', url: string, payload?: object) => {
      const res = await asAlice.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
      expect([403, 404], `${method} ${url}`).toContain(res.statusCode)
    }
    await refused('PATCH', `/artifacts/${meeting.artifactId}`, { title: 'Renamed' })
    await refused('PATCH', `/artifacts/${meeting.artifactId}`, { audience: 'org' })
    await refused('POST', `/artifacts/${meeting.artifactId}/shares`, { audience: 'public' })
    await refused('DELETE', `/artifacts/${meeting.artifactId}`)
    expect(await prisma.artifact.findUniqueOrThrow({ where: { id: meeting.artifactId } })).toMatchObject({
      title: 'Weekly report',
      visibility: 'private',
      generalAccess: 'restricted'
    })
    expect(await prisma.artifactShare.count({ where: { artifactId: meeting.artifactId } })).toBe(0)

    expect(
      (await appAs(bob, h).inject({ method: 'GET', url: `${ORG}/artifacts/${meeting.artifactId}` })).statusCode
    ).toBe(404)
    // The organization owner keeps an owner's rights.
    const owner = await appAs(DEFAULT_OWNER_ID, h).inject({
      method: 'GET',
      url: `${ORG}/artifacts/${meeting.artifactId}`
    })
    expect(owner.json()).toMatchObject({ permissions: { share: true, delete: true } })
  })
})

describe('the Meeting Notes folder', () => {
  const folderOf = async (kind: string) => prisma.artifactFolder.findFirst({ where: { orgId: DEFAULT_ORG_ID, kind } })
  const folderIdOf = async (artifactId: string) =>
    (await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).folderId

  it('is made with the first meeting notes only, and holds every meeting’s notes while archive notes stay in Notes', async () => {
    const h = harness()
    const { agent, agentId } = await agentAndSession()
    const archive = await publish(h, agent, await archiveRun(agentId), { manifest: notesDoc('# Archive') })
    // A meeting run that files nothing, and archive notes, make no Meeting Notes folder.
    await meetingRun(agentId, randomUUID())
    expect(await folderOf('meeting-notes')).toBeNull()

    const meeting = await publish(h, agent, await meetingRun(agentId, randomUUID()), { manifest: notesDoc() })
    const folder = await folderOf('meeting-notes')
    expect(folder).toMatchObject({
      name: 'Meeting Notes',
      ownerIdentity: null,
      parentId: null,
      generalAccess: 'restricted'
    })
    expect(await folderIdOf(meeting.artifactId)).toBe(folder!.id)
    expect(await folderIdOf(archive.artifactId)).toBe((await folderOf('notes'))!.id)

    const other = await publish(h, agent, await meetingRun(agentId, randomUUID()), { manifest: notesDoc() })
    expect(await folderIdOf(other.artifactId)).toBe(folder!.id)
    expect(await prisma.artifactFolder.count({ where: { orgId: DEFAULT_ORG_ID } })).toBe(2)
  })

  it('is kept by the product like Notes: owners view it, nobody changes it, and the notes in it stay', async () => {
    const alice = await makeUser(`meeting-folder-${randomUUID()}`, 'collaborator')
    const { h, meeting } = await seed([alice])
    const { agent, sessionId } = await agentAndSession()
    const ordinary = await publish(h, agent, sessionId)
    const folder = (await folderOf('meeting-notes'))!
    const owner = appAs(DEFAULT_OWNER_ID, h)
    const at = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      owner.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })

    const mine = (await at('GET', '/artifact-folders?place=mine&parentId=root')).json() as {
      folders: Array<{ id: string; name: string; kind: string | null }>
    }
    expect(mine.folders).toContainEqual(expect.objectContaining({ id: folder.id, name: 'Meeting Notes' }))
    expect((await at('GET', `/artifact-folders/${folder.id}`)).json()).toMatchObject({
      kind: 'meeting-notes',
      permissions: {
        addTo: false,
        rename: false,
        share: false,
        move: false,
        transferOwnership: false,
        setEditorsCanShare: false,
        delete: false
      }
    })
    const listed = (await at('GET', `/artifacts?folderId=${folder.id}`)).json() as {
      artifacts: Array<{ id: string; permissions: { move: boolean } }>
    }
    expect(listed.artifacts).toEqual([
      expect.objectContaining({ id: meeting.artifactId, permissions: expect.objectContaining({ move: false }) })
    ])

    expect((await at('DELETE', `/artifact-folders/${folder.id}`)).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_DELETE_FORBIDDEN'
    })
    expect((await at('PATCH', `/artifact-folders/${folder.id}`, { name: 'Renamed' })).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_UPDATE_FORBIDDEN'
    })
    expect(
      (await at('PUT', `/artifact-folders/${folder.id}/general-access`, { tier: 'organization' })).statusCode
    ).toBe(403)
    expect(
      (
        await at('PUT', `/artifact-folders/${folder.id}/access`, {
          principal: { kind: 'identity', identity: `user:${alice}` },
          role: 'viewer'
        })
      ).statusCode
    ).toBe(403)
    const elsewhere = (await at('POST', '/artifact-folders', { name: 'Elsewhere' })).json() as { id: string }
    expect((await at('POST', `/artifact-folders/${folder.id}/move`, { parentId: elsewhere.id })).statusCode).toBe(403)
    expect((await at('POST', '/artifact-folders', { name: 'Inside', parentId: folder.id })).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_ADD_FORBIDDEN'
    })
    expect((await at('POST', `/artifacts/${ordinary.artifactId}/move`, { folderId: folder.id })).statusCode).toBe(403)
    expect((await at('POST', `/artifacts/${meeting.artifactId}/move`, { folderId: null })).json()).toMatchObject({
      code: 'ARTIFACT_NOTES_NOT_MOVABLE'
    })
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: folder.id } })).toMatchObject({
      name: 'Meeting Notes',
      parentId: null,
      generalAccess: 'restricted'
    })
    expect(await prisma.artifactAccess.count({ where: { folderId: folder.id } })).toBe(0)
    expect(await folderIdOf(meeting.artifactId)).toBe(folder.id)

    // The listed member reads the notes and not the folder above them.
    const asAlice = appAs(alice, h)
    expect((await asAlice.inject({ method: 'GET', url: `${ORG}/artifact-folders/${folder.id}` })).statusCode).toBe(404)
    const read = (await asAlice.inject({ method: 'GET', url: `${ORG}/artifacts/${meeting.artifactId}` })).json()
    expect(read).toMatchObject({ folder: null })
  })
})

describe('the Meeting Notes folder migration', () => {
  it('moves meeting notes out of each organization’s Notes folder into a Meeting Notes folder made for it', async () => {
    const otherOrg = `org-${randomUUID()}`
    await prisma.org.create({ data: { id: otherOrg, slug: `other-${otherOrg.slice(4, 12)}` } })
    const notesFolder = async (orgId: string) => {
      const id = randomUUID()
      await prisma.artifactFolder.create({ data: { id, orgId, name: 'Notes', kind: 'notes' } })
      await prisma.artifactFolderPath.create({ data: { ancestorId: id, descendantId: id, depth: 0 } })
      return id
    }
    const notes = async (orgId: string, notesKind: string, folderId: string | null) => {
      const id = randomUUID()
      await prisma.artifact.create({
        data: {
          id,
          orgId,
          title: 'Notes',
          visibility: 'private',
          folderId,
          notesAgentId: randomUUID(),
          notesIntegrationId: notesKind === 'meeting' ? null : INTEGRATION,
          notesConversationId: randomUUID(),
          notesKind
        }
      })
      return id
    }
    const notesHere = await notesFolder(DEFAULT_ORG_ID)
    const meeting = await notes(DEFAULT_ORG_ID, 'meeting', notesHere)
    const archive = await notes(DEFAULT_ORG_ID, 'group', notesHere)
    const movedOut = await notes(DEFAULT_ORG_ID, 'meeting', null)
    const notesThere = await notesFolder(otherOrg)
    const archiveThere = await notes(otherOrg, 'direct', notesThere)

    await prisma.$executeRawUnsafe(
      await readFile(
        fileURLToPath(
          new URL('../../prisma/migrations/20270320000000_artifact_meeting_notes_folder/migration.sql', import.meta.url)
        ),
        'utf8'
      )
    )

    const made = await prisma.artifactFolder.findMany({ where: { kind: 'meeting-notes' } })
    expect(made).toEqual([
      expect.objectContaining({ orgId: DEFAULT_ORG_ID, name: 'Meeting Notes', ownerIdentity: null, parentId: null })
    ])
    expect(await prisma.artifactFolderPath.findMany({ where: { descendantId: made[0]!.id } })).toEqual([
      { ancestorId: made[0]!.id, descendantId: made[0]!.id, depth: 0 }
    ])
    const folderIdOf = async (id: string) => (await prisma.artifact.findUniqueOrThrow({ where: { id } })).folderId
    expect(await folderIdOf(meeting)).toBe(made[0]!.id)
    expect(await folderIdOf(archive)).toBe(notesHere)
    expect(await folderIdOf(movedOut)).toBeNull()
    expect(await folderIdOf(archiveThere)).toBe(notesThere)
  })
})
