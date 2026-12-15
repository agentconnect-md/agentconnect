// Notes (notes.md §5, §6, §7.2): the agent's setting, the notes publisher, and the notes list, against real Postgres.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { agentAndSession, harness, makeUser, manifestOf, newSession, publish } from '../fixtures/artifacts.js'
import { ArtifactRefusal } from '../../src/artifacts/service.js'
import { PgArtifactRepo } from '../../src/persistence/index.js'
import { PgSessionRepo } from '../../src/persistence/repositories/session.repo.js'
import { classifySession } from '../../src/domain/session-visibility.js'
import { AgentId, SessionId } from '../../src/domain/ids.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { DEFAULT_DAEMON_CAPABILITIES } from '../fixtures/seed.js'
import { NoConnection, type ControlSender } from '../../src/orchestrator/outbound.js'
import { PgOrgRepo } from '../../src/persistence/repositories/org.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import {
  NOTES_SOURCE_MEDIA_FEATURE,
  NOTES_SOURCE_READS_FEATURE,
  type NotesSourceMediaReq,
  type NotesSourceMediaSlice,
  type NotesSourceMessagesPage,
  type NotesSourceMessagesReq
} from '@agentconnect.md/protocol'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

const INTEGRATION = 'b1b1b1b1-1111-4111-8111-111111111111'
const source = (conversationId = 'chat-example-group', kind: 'group' | 'direct' = 'group') => ({
  integrationId: INTEGRATION,
  conversationId,
  kind
})

/** A notes-run session of `agentId`, as ingest records one: organization owners only, with its source. */
async function notesRun(agentId: string, notesSource = source()) {
  const sessionId = await newSession(agentId)
  await prisma.sessionMeta.update({ where: { id: sessionId }, data: { visibility: 'schedule', notesSource } })
  return sessionId
}

/** The one Markdown file a notes run publishes. */
const notesDoc = (body = '# Notes') => manifestOf(['notes.md', body, 'text/markdown'])

const refusal = async (p: Promise<unknown>) => {
  const err = await p.catch((e: unknown) => e)
  expect(err).toBeInstanceOf(ArtifactRefusal)
  return err as ArtifactRefusal
}

function appAs(userId: string, service?: ReturnType<typeof harness>['service']): HttpApp {
  const app = buildHttpApp(
    prisma,
    { DEFAULT_OWNER_ID: userId },
    undefined,
    undefined,
    service ? { artifacts: service } : {}
  )
  opened.push(app)
  return app
}

describe('the notes publisher (notes.md §5)', () => {
  it('creates ownerless owners-only notes with their source, and replaces them from the same source', async () => {
    const h = harness()
    const { agent, agentId } = await agentAndSession()
    const run = await notesRun(agentId)
    const first = await publish(h, agent, run, {
      initiator: { kind: 'console', userId: DEFAULT_OWNER_ID },
      manifest: notesDoc()
    })
    expect(first.audience).toEqual({ visibility: 'private', owned: false })
    const row = await new PgArtifactRepo(prisma).get(DEFAULT_ORG_ID, first.artifactId)
    expect(row?.ownerIdentity).toBeNull()
    expect(row?.notesSource).toEqual({ agentId, ...source() })
    expect((await new PgArtifactRepo(prisma).getRevision(DEFAULT_ORG_ID, first.artifactId, 1))?.initiatedBy).toBeNull()

    // A later run of the same source, naming the artifact or not, adds a revision; no creator check, no fork.
    const later = await notesRun(agentId)
    expect(
      (await publish(h, agent, later, { artifactId: first.artifactId, manifest: notesDoc('# Two') })).revision
    ).toBe(2)
    const unnamed = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc('# Three') })
    expect(unnamed).toMatchObject({ artifactId: first.artifactId, revision: 3 })
    expect(await prisma.artifact.count({ where: { notesAgentId: agentId } })).toBe(1)
  })

  it('files every new notes into the organization’s one restricted Notes folder, and leaves notes a person moved', async () => {
    const h = harness()
    const { agent, agentId } = await agentAndSession()
    const first = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc() })
    const folder = await prisma.artifactFolder.findFirstOrThrow({ where: { orgId: DEFAULT_ORG_ID, kind: 'notes' } })
    expect(folder).toMatchObject({ name: 'Notes', ownerIdentity: null, parentId: null, generalAccess: 'restricted' })
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: first.artifactId } })).folderId).toBe(folder.id)

    const other = await publish(h, agent, await notesRun(agentId, source('chat-example-direct', 'direct')), {
      manifest: notesDoc()
    })
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: other.artifactId } })).folderId).toBe(folder.id)
    expect(await prisma.artifactFolder.count({ where: { orgId: DEFAULT_ORG_ID } })).toBe(1)

    // A later revision of notes moved out keeps them where the person put them.
    await prisma.artifact.update({ where: { id: first.artifactId }, data: { folderId: null } })
    await publish(h, agent, await notesRun(agentId), { manifest: notesDoc('# Two') })
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: first.artifactId } })).folderId).toBeNull()
  })

  it('lets a notes run reach only its own notes, and nothing else revise them', async () => {
    const h = harness()
    const { agent, agentId, sessionId } = await agentAndSession()
    const ordinary = await publish(h, agent, sessionId)
    const notes = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc() })
    const begin = (session: string, artifactId: string) =>
      h.service.begin(DEFAULT_ORG_ID, agent, {
        agentId,
        sessionId: session,
        artifactId,
        manifest: notesDoc('# Other'),
        idempotencyKey: `notes-${randomUUID()}`,
        network: 'cluster',
        initiator: { kind: 'console', userId: DEFAULT_OWNER_ID }
      })
    // Another conversation's run, and an org artifact, read as absent to a notes run.
    expect((await refusal(begin(await notesRun(agentId, source('other')), notes.artifactId))).reason).toBe('not-found')
    expect((await refusal(begin(await notesRun(agentId), ordinary.artifactId))).reason).toBe('not-found')
    // Notes are one Markdown file: a page, or a second file, is refused before anything uploads.
    const formatOf = async (manifest: ReturnType<typeof manifestOf>) =>
      (
        await refusal(
          h.service.begin(DEFAULT_ORG_ID, agent, {
            agentId,
            sessionId: await notesRun(agentId, source('chat-example-format')),
            title: 'Notes',
            manifest,
            idempotencyKey: `notes-${randomUUID()}`,
            network: 'cluster'
          })
        )
      ).reason
    expect(await formatOf(manifestOf(['index.html', '<p>hi</p>']))).toBe('notes-format')
    expect(await formatOf(manifestOf(['notes.md', '# Notes', 'text/html']))).toBe('notes-format')
    expect(
      await formatOf(manifestOf(['notes.md', '# Notes', 'text/markdown'], ['extra.md', 'more', 'text/markdown']))
    ).toBe('notes-format')
    // An owner's own session reaches the notes but may not revise them.
    const ownersSession = await newSession(agentId, {
      visibility: 'private',
      ownerIdentity: `user:${DEFAULT_OWNER_ID}`
    })
    expect((await refusal(begin(ownersSession, notes.artifactId))).reason).toBe('not-producer')
  })
})

describe('the notes list (notes.md §7.2)', () => {
  it('lists notes with their source for organization owners, filtered by kind, and keeps them off the artifacts list', async () => {
    const h = harness()
    const { agent, agentId, sessionId } = await agentAndSession()
    const ordinary = await publish(h, agent, sessionId)
    const group = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc() })
    const direct = await publish(h, agent, await notesRun(agentId, source('user-alice', 'direct')), {
      manifest: notesDoc('# Direct')
    })
    // Notes whose first revision is still uploading do not open, so they are not listed.
    await h.service.begin(DEFAULT_ORG_ID, agent, {
      agentId,
      sessionId: await notesRun(agentId, source('chat-example-pending')),
      title: 'Pending notes',
      manifest: notesDoc('# Pending'),
      idempotencyKey: `notes-${randomUUID()}`,
      network: 'cluster'
    })

    const owner = appAs(DEFAULT_OWNER_ID, h.service).app
    const list = async (query = '') => (await owner.inject({ method: 'GET', url: `${ORG}/notes${query}` })).json()
    const all = (await list()) as { notes: Array<Record<string, unknown>>; nextCursor: string | null }
    expect(all.notes.map((n) => n.artifactId)).toEqual([direct.artifactId, group.artifactId])
    expect(all.notes[1]).toMatchObject({
      title: 'Weekly report',
      agentId,
      integrationId: INTEGRATION,
      conversationId: 'chat-example-group',
      kind: 'group',
      latestRevision: 1
    })
    expect(((await list('?kind=direct')) as typeof all).notes.map((n) => n.artifactId)).toEqual([direct.artifactId])
    const paged = (await list('?limit=1')) as typeof all
    expect(paged.notes.map((n) => n.artifactId)).toEqual([direct.artifactId])
    expect(((await list(`?limit=1&cursor=${paged.nextCursor}`)) as typeof all).notes.map((n) => n.artifactId)).toEqual([
      group.artifactId
    ])

    const artifacts = (await owner.inject({ method: 'GET', url: `${ORG}/artifacts` })).json() as {
      artifacts: Array<{ id: string }>
    }
    expect(artifacts.artifacts.map((a) => a.id)).toContain(ordinary.artifactId)
    expect(artifacts.artifacts.map((a) => a.id)).not.toContain(group.artifactId)
    // The Notes folder sits at an owner's My artifacts top level, and browsing it shows the notes, not movable (D12).
    const folder = await prisma.artifactFolder.findFirstOrThrow({ where: { orgId: DEFAULT_ORG_ID, kind: 'notes' } })
    const mine = (
      await owner.inject({ method: 'GET', url: `${ORG}/artifact-folders?place=mine&parentId=root` })
    ).json() as { folders: Array<{ id: string; name: string }> }
    expect(mine.folders).toContainEqual(expect.objectContaining({ id: folder.id, name: 'Notes' }))
    const inFolder = (await owner.inject({ method: 'GET', url: `${ORG}/artifacts?folderId=${folder.id}` })).json() as {
      artifacts: Array<{ id: string; permissions: { move: boolean } }>
    }
    const listed = inFolder.artifacts.find((a) => a.id === group.artifactId)
    expect(listed).toMatchObject({ permissions: { move: false } })
    expect(inFolder.artifacts.find((a) => a.id === ordinary.artifactId)).toBeUndefined()

    // The product keeps the Notes folder: an organization owner views it, and changes nothing about it (D12).
    const at = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
      owner.inject({ method, url: `${ORG}${url}`, ...(payload ? { payload } : {}) })
    expect((await at('GET', `/artifact-folders/${folder.id}`)).json()).toMatchObject({
      kind: 'notes',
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
    expect((await at('DELETE', `/artifact-folders/${folder.id}`)).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_DELETE_FORBIDDEN'
    })
    expect((await at('PATCH', `/artifact-folders/${folder.id}`, { name: 'Renamed' })).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_UPDATE_FORBIDDEN'
    })
    expect(
      (await at('PUT', `/artifact-folders/${folder.id}/general-access`, { tier: 'organization' })).statusCode
    ).toBe(403)
    expect((await at('POST', '/artifact-folders', { name: 'Inside', parentId: folder.id })).json()).toMatchObject({
      code: 'ARTIFACT_FOLDER_ADD_FORBIDDEN'
    })
    expect((await at('POST', `/artifacts/${ordinary.artifactId}/move`, { folderId: folder.id })).statusCode).toBe(403)
    expect(await prisma.artifactFolder.findUniqueOrThrow({ where: { id: folder.id } })).toMatchObject({
      name: 'Notes',
      generalAccess: 'restricted'
    })
    // An ordinary folder's own listing still reports kind null.
    expect(mine.folders.every((f) => f.id === folder.id || (f as { kind?: string | null }).kind === null)).toBe(true)

    // Notes are organization owners' only.
    const dana = await makeUser(`notes-dana-${randomUUID()}`, 'collaborator')
    const asDana = (
      await appAs(dana, h.service).app.inject({ method: 'GET', url: `${ORG}/notes` })
    ).json() as typeof all
    expect(asDana.notes).toEqual([])
  })
})

describe('a notes run’s session (notes.md §4.5)', () => {
  it('records its source on its first report only and is seen by organization owners only', async () => {
    const { agentId } = await agentAndSession()
    const sessionId = `s-notes-${randomUUID()}`
    const record = (notesSource: ReturnType<typeof source> | undefined, id = sessionId) =>
      new PgSessionRepo(prisma).recordMilestone({
        sessionId: SessionId(id),
        agentId: AgentId(agentId),
        phase: 'start',
        at: new Date(),
        ...(notesSource ? { notesSource } : {}),
        classification: classifySession({ platform: 'webchat', notesRun: notesSource !== undefined })
      })
    await record(source())
    await record(source('other'))
    const row = await prisma.sessionMeta.findUniqueOrThrow({ where: { id: sessionId } })
    expect(row).toMatchObject({ visibility: 'schedule', cronId: null, ownerIdentity: null, notesSource: source() })

    // A session first reported as an ordinary one never becomes a notes run: its audience was already decided.
    const late = `s-late-${randomUUID()}`
    await record(undefined, late)
    await record(source(), late)
    expect((await prisma.sessionMeta.findUniqueOrThrow({ where: { id: late } })).notesSource).toBeNull()

    const dana = await makeUser(`notes-run-${randomUUID()}`, 'collaborator')
    const read = async (userId: string) =>
      (await appAs(userId).app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })).statusCode
    expect(await read(DEFAULT_OWNER_ID)).toBe(200)
    expect(await read(dana)).toBe(404)
  })
})

describe('the notes’ source conversation (notes.md §7.3)', () => {
  const PAGE: NotesSourceMessagesPage = {
    messages: [
      {
        id: 'm2',
        ts: '2026-12-01T09:00:00.000Z',
        senderId: 'user-alice',
        senderName: '示例成员',
        senderKind: 'member',
        kind: 'text',
        text: 'see you monday'
      },
      { id: 'm1', ts: '2026-12-01T08:00:00.000Z', senderId: 'contact-bob', senderKind: 'outside', kind: 'image' }
    ],
    nextCursor: 'c-2',
    gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-22T00:00:00.000Z' }
  }

  class SpyControl {
    calls: Array<{ daemonId: string; orgId: string; req: NotesSourceMessagesReq }> = []
    mediaCalls: NotesSourceMediaReq[] = []
    media: Record<string, Buffer | NotesSourceMediaSlice> = {}
    constructor(private readonly answer: NotesSourceMessagesPage | 'offline' = PAGE) {}
    async notesSourceMedia(daemonId: string, _orgId: string, req: NotesSourceMediaReq): Promise<NotesSourceMediaSlice> {
      this.mediaCalls.push(req)
      if (this.answer === 'offline') throw new NoConnection(daemonId)
      // The daemon reads only the conversation it is given, which is the notes' own.
      const held = req.conversationId === 'chat-example-group' ? this.media[req.messageId] : undefined
      if (!held) return { refused: 'not_found' }
      if (!Buffer.isBuffer(held)) return held
      const end = Math.min(held.length, req.offset + 4)
      return {
        size: held.length,
        contentType: 'image/png',
        offset: req.offset,
        content: held.subarray(req.offset, end).toString('base64'),
        ...(end < held.length ? { nextOffset: end } : {})
      }
    }
    async notesSourceMessages(daemonId: string, orgId: string, req: NotesSourceMessagesReq) {
      this.calls.push({ daemonId, orgId, req })
      if (this.answer === 'offline') throw new NoConnection(daemonId)
      return this.answer
    }
  }

  const appWith = (userId: string, spy: SpyControl, service: ReturnType<typeof harness>['service']) => {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, spy as unknown as ControlSender, {
      artifacts: service
    })
    opened.push(app)
    return app.app
  }

  /** Notes of a group conversation and an ordinary artifact, from an agent on a daemon advertising `features`. */
  async function seedNotes(features: string[] = [NOTES_SOURCE_READS_FEATURE]) {
    const h = harness()
    const { agent, agentId, sessionId, daemonId } = await agentAndSession()
    await prisma.daemon.update({
      where: { id: daemonId },
      data: { capabilities: { ...DEFAULT_DAEMON_CAPABILITIES, features } }
    })
    // The bot whose archive the notes read, seeded once per test; its platform keys the senders' remarks.
    const botId = randomUUID()
    await prisma.bot.create({ data: { id: botId, orgId: DEFAULT_ORG_ID, platform: 'wecom', name: 'example-bot' } })
    await prisma.integration.createMany({
      data: [{ id: INTEGRATION, orgId: DEFAULT_ORG_ID, agentId, botId, platform: 'wecom', name: 'example-bot' }],
      skipDuplicates: true
    })
    const notes = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc() })
    const ordinary = await publish(h, agent, sessionId)
    return { h, daemonId, notes, ordinary }
  }

  const url = (artifactId: string, query = '', org = DEFAULT_ORG_ID) =>
    `/api/v1/orgs/${org}/notes/${artifactId}/source/messages${query}`

  it('marks notes as notes in the artifact read and offers no edit or fork on them, unlike any other artifact', async () => {
    const { h, notes, ordinary } = await seedNotes()
    const owner = appWith(DEFAULT_OWNER_ID, new SpyControl(), h.service)
    const read = async (id: string) =>
      (await owner.inject({ method: 'GET', url: `/api/v1/orgs/${DEFAULT_ORG_ID}/artifacts/${id}` })).json()
    // An owner may update any artifact, but notes are kept by their notes run alone.
    expect(await read(notes.artifactId)).toMatchObject({ notes: true, edit: { action: 'none', reason: null } })
    expect(await read(ordinary.artifactId)).toMatchObject({ notes: false, edit: { action: 'edit' } })
  })

  it('gives an owner a page of the conversation the artifact records, through the daemon serving its agent', async () => {
    const { h, daemonId, notes } = await seedNotes()
    const spy = new SpyControl()
    const res = await appWith(DEFAULT_OWNER_ID, spy, h.service).inject({
      method: 'GET',
      url: url(notes.artifactId, '?limit=20&cursor=c-1&conversationId=chat-other')
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ...PAGE, platform: 'wecom', canEditRemarks: true })
    expect(spy.calls).toEqual([
      {
        daemonId,
        orgId: DEFAULT_ORG_ID,
        req: { integrationId: INTEGRATION, conversationId: 'chat-example-group', limit: 20, cursor: 'c-1' }
      }
    ])
    await appWith(DEFAULT_OWNER_ID, spy, h.service).inject({ method: 'GET', url: url(notes.artifactId) })
    expect(spy.calls[1]?.req).toEqual({ integrationId: INTEGRATION, conversationId: 'chat-example-group', limit: 50 })
    const tooMany = await appWith(DEFAULT_OWNER_ID, spy, h.service).inject({
      method: 'GET',
      url: url(notes.artifactId, '?limit=101')
    })
    expect(tooMany.statusCode).toBe(400)
  })

  it('names a human sender by the organization’s remark for the bot’s platform and keeps the platform’s name beside it', async () => {
    const { h, notes } = await seedNotes()
    const remark = (platform: string, personId: string, name: string) =>
      prisma.personRemark.create({ data: { orgId: DEFAULT_ORG_ID, platform, personId, name } })
    await remark('wecom', 'user-alice', 'Alice (design)')
    await remark('wecom', 'contact-bob', 'Bob at the supplier')
    await remark('slack', 'user-alice', 'another platform’s remark')
    const res = await appWith(DEFAULT_OWNER_ID, new SpyControl(), h.service).inject({
      method: 'GET',
      url: url(notes.artifactId)
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().messages).toEqual([
      { ...PAGE.messages[0], remark: 'Alice (design)' },
      { ...PAGE.messages[1], remark: 'Bob at the supplier' }
    ])
  })

  it('gives a member the notes are shared with the conversation, and only once they are', async () => {
    const { h, notes } = await seedNotes()
    const spy = new SpyControl()
    const member = await makeUser(`notes-shared-${randomUUID()}`, 'collaborator')
    const read = () => appWith(member, spy, h.service).inject({ method: 'GET', url: url(notes.artifactId) })
    expect((await read()).statusCode).toBe(404)
    const shared = await appWith(DEFAULT_OWNER_ID, spy, h.service).inject({
      method: 'PATCH',
      url: `/api/v1/orgs/${DEFAULT_ORG_ID}/artifacts/${notes.artifactId}`,
      payload: { audience: 'org' }
    })
    expect(shared.statusCode, shared.body).toBe(200)
    const res = await read()
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ...PAGE, platform: 'wecom', canEditRemarks: false })
    expect(spy.calls.map((c) => c.req.conversationId)).toEqual(['chat-example-group'])
  })

  it('shows a public link the notes only, never the conversation', async () => {
    const { h, notes } = await seedNotes()
    const spy = new SpyControl()
    const owner = appWith(DEFAULT_OWNER_ID, spy, h.service)
    const created = await owner.inject({
      method: 'POST',
      url: `/api/v1/orgs/${DEFAULT_ORG_ID}/artifacts/${notes.artifactId}/shares`,
      payload: { audience: 'public' }
    })
    expect(created.statusCode, created.body).toBe(201)
    const shared = await owner.inject({
      method: 'POST',
      url: '/api/v1/artifact-shares/read',
      payload: { token: created.json().token }
    })
    expect(shared.statusCode).toBe(200)
    expect(JSON.stringify(shared.json())).not.toContain('chat-example-group')
    // The viewer is told they are notes, so it drops remote images.
    expect(shared.json().notes).toBe(true)
    expect(spy.calls).toEqual([])
  })

  it('reads as not found to a member the notes are not shared with, another organization’s owner, and for an artifact that is not notes', async () => {
    const { h, notes, ordinary } = await seedNotes()
    const spy = new SpyControl()
    const member = await makeUser(`notes-source-${randomUUID()}`, 'collaborator')
    expect(
      (await appWith(member, spy, h.service).inject({ method: 'GET', url: url(notes.artifactId) })).statusCode
    ).toBe(404)

    const { userId: stranger } = await new PgUserRepo(prisma).provisionOidcUser({
      oidcSubject: `notes-stranger-${randomUUID()}`,
      email: `notes-stranger-${randomUUID()}@example.test`,
      emailVerified: true
    })
    const other = await new PgOrgRepo(prisma).create({
      name: null,
      slug: `notes-other-${randomUUID().slice(0, 8)}`,
      ownerUserId: stranger
    })
    const foreign = await appWith(stranger, spy, h.service).inject({
      method: 'GET',
      url: url(notes.artifactId, '', other.id)
    })
    expect(foreign.statusCode).toBe(404)

    const owner = appWith(DEFAULT_OWNER_ID, spy, h.service)
    expect((await owner.inject({ method: 'GET', url: url(ordinary.artifactId) })).statusCode).toBe(404)
    expect((await owner.inject({ method: 'GET', url: url(randomUUID()) })).statusCode).toBe(404)
    expect(spy.calls).toEqual([])
  })

  it('answers unavailable for an offline daemon, one without the feature, and a refusal, never asking an older daemon', async () => {
    const unavailable = async (res: { statusCode: number; json: () => unknown }, reason: string) => {
      expect(res.statusCode).toBe(503)
      expect(res.json()).toMatchObject({ code: 'NOTES_SOURCE_UNAVAILABLE', details: { reason } })
    }
    const older = await seedNotes([])
    const spy = new SpyControl()
    await unavailable(
      await appWith(DEFAULT_OWNER_ID, spy, older.h.service).inject({ method: 'GET', url: url(older.notes.artifactId) }),
      'daemon_outdated'
    )
    expect(spy.calls).toEqual([])

    const current = await seedNotes()
    const read = (answer: ConstructorParameters<typeof SpyControl>[0]) =>
      appWith(DEFAULT_OWNER_ID, new SpyControl(answer), current.h.service).inject({
        method: 'GET',
        url: url(current.notes.artifactId)
      })
    await unavailable(await read('offline'), 'daemon_offline')
    await unavailable(await read({ refused: 'no_archive' }), 'no_archive')
    await unavailable(await read({ refused: 'unreachable' }), 'unreachable')
  })

  describe('a source message’s media', () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>')
    const BOTH = [NOTES_SOURCE_READS_FEATURE, NOTES_SOURCE_MEDIA_FEATURE]
    const mediaUrl = (artifactId: string, messageId: string, org = DEFAULT_ORG_ID) =>
      `/api/v1/orgs/${org}/notes/${artifactId}/source/messages/${encodeURIComponent(messageId)}/media`
    const spyWith = () => {
      const spy = new SpyControl()
      spy.media = { img: PNG, svg: SVG, big: { refused: 'too_large' } }
      return spy
    }

    it('gives a viewer an image inline by its sniffed type, from the notes’ own conversation', async () => {
      const { h, daemonId, notes } = await seedNotes(BOTH)
      const spy = spyWith()
      const res = await appWith(DEFAULT_OWNER_ID, spy, h.service).inject({
        method: 'GET',
        url: `${mediaUrl(notes.artifactId, 'img')}?conversationId=chat-other`
      })
      expect(res.statusCode).toBe(200)
      expect(res.rawPayload.equals(PNG)).toBe(true)
      expect(res.headers['content-type']).toBe('image/png')
      expect(res.headers['x-content-type-options']).toBe('nosniff')
      expect(res.headers['cache-control']).toBe('private, no-store')
      expect(spy.mediaCalls.map((c) => [c.conversationId, c.offset])).toEqual([
        ['chat-example-group', 0],
        ['chat-example-group', 4],
        ['chat-example-group', 8]
      ])
      expect(spy.mediaCalls[0]).toMatchObject({ integrationId: INTEGRATION, messageId: 'img' })
      expect(daemonId).toBeTruthy()
    })

    it('serves declared images that do not sniff as one as opaque attachments', async () => {
      const { h, notes } = await seedNotes(BOTH)
      const res = await appWith(DEFAULT_OWNER_ID, spyWith(), h.service).inject({
        method: 'GET',
        url: mediaUrl(notes.artifactId, 'svg')
      })
      expect(res.statusCode).toBe(200)
      expect(res.headers['content-type']).toBe('application/octet-stream')
      expect(res.headers['content-disposition']).toMatch(/^attachment; filename="svg"/)
      expect(res.headers['x-content-type-options']).toBe('nosniff')
    })

    it('reads as not found for a message with no media, too large, or outside the notes’ conversation', async () => {
      const { h, notes } = await seedNotes(BOTH)
      const owner = appWith(DEFAULT_OWNER_ID, spyWith(), h.service)
      for (const id of ['none', 'big']) {
        const res = await owner.inject({ method: 'GET', url: mediaUrl(notes.artifactId, id) })
        expect(res.statusCode).toBe(404)
        expect(res.json()).toMatchObject({ code: 'NOTES_SOURCE_MEDIA_NOT_FOUND' })
      }
    })

    it('reads as not found to a non-viewer and for an artifact that is not notes, never asking the daemon', async () => {
      const { h, notes, ordinary } = await seedNotes(BOTH)
      const spy = spyWith()
      const member = await makeUser(`notes-media-${randomUUID()}`, 'collaborator')
      expect(
        (await appWith(member, spy, h.service).inject({ method: 'GET', url: mediaUrl(notes.artifactId, 'img') }))
          .statusCode
      ).toBe(404)
      const owner = appWith(DEFAULT_OWNER_ID, spy, h.service)
      expect((await owner.inject({ method: 'GET', url: mediaUrl(ordinary.artifactId, 'img') })).statusCode).toBe(404)
      expect(spy.mediaCalls).toEqual([])
    })

    it('answers unavailable for a daemon without the media feature, never asking it', async () => {
      const { h, notes } = await seedNotes()
      const spy = spyWith()
      const res = await appWith(DEFAULT_OWNER_ID, spy, h.service).inject({
        method: 'GET',
        url: mediaUrl(notes.artifactId, 'img')
      })
      expect(res.statusCode).toBe(503)
      expect(res.json()).toMatchObject({ code: 'NOTES_SOURCE_UNAVAILABLE', details: { reason: 'daemon_outdated' } })
      expect(spy.mediaCalls).toEqual([])
    })
  })
})
