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
  NOTES_SOURCE_READS_FEATURE,
  type NotesSourceMessagesPage,
  type NotesSourceMessagesReq
} from '@agentconnect.md/protocol'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

const INTEGRATION = 'b1b1b1b1-1111-4111-8111-111111111111'
const WEEK = '2026-11-30'
const source = (conversationId = 'chat-example-group', kind: 'group' | 'direct' = 'group', week = WEEK) => ({
  integrationId: INTEGRATION,
  conversationId,
  kind,
  week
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
    // Another conversation's or week's run, and an org artifact, read as absent to a notes run.
    expect((await refusal(begin(await notesRun(agentId, source('other')), notes.artifactId))).reason).toBe('not-found')
    expect(
      (await refusal(begin(await notesRun(agentId, source(undefined, 'group', '2026-12-07')), notes.artifactId))).reason
    ).toBe('not-found')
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
  it('lists notes with their source for organization owners, filtered by kind and week, and keeps them off the artifacts list', async () => {
    const h = harness()
    const { agent, agentId, sessionId } = await agentAndSession()
    const ordinary = await publish(h, agent, sessionId)
    const group = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc() })
    const direct = await publish(h, agent, await notesRun(agentId, source('user-alice', 'direct', '2026-12-07')), {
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
      week: WEEK,
      latestRevision: 1
    })
    expect(((await list('?kind=direct')) as typeof all).notes.map((n) => n.artifactId)).toEqual([direct.artifactId])
    expect(((await list(`?week=${WEEK}`)) as typeof all).notes.map((n) => n.artifactId)).toEqual([group.artifactId])
    const paged = (await list('?limit=1')) as typeof all
    expect(paged.notes.map((n) => n.artifactId)).toEqual([direct.artifactId])
    expect(((await list(`?limit=1&cursor=${paged.nextCursor}`)) as typeof all).notes.map((n) => n.artifactId)).toEqual([
      group.artifactId
    ])
    expect((await owner.inject({ method: 'GET', url: `${ORG}/notes?week=2026-12-01` })).statusCode).toBe(400)

    const artifacts = (await owner.inject({ method: 'GET', url: `${ORG}/artifacts` })).json() as {
      artifacts: Array<{ id: string }>
    }
    expect(artifacts.artifacts.map((a) => a.id)).toContain(ordinary.artifactId)
    expect(artifacts.artifacts.map((a) => a.id)).not.toContain(group.artifactId)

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

describe('the Notes setting (notes.md §6)', () => {
  it('defaults to on after thirty minutes and changes part by part', async () => {
    const app = appAs(DEFAULT_OWNER_ID).app
    const created = await app.inject({
      method: 'POST',
      url: `${ORG}/agents`,
      payload: { name: `notes-${randomUUID().slice(0, 8)}`, runtime: 'claude' }
    })
    expect(created.statusCode).toBe(201)
    const { id, notes } = created.json() as { id: string; notes: unknown }
    expect(notes).toEqual({ enabled: true, quietMinutes: 30 })
    const patch = (payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `${ORG}/agents/${id}`, payload })
    expect((await patch({ notes: { quietMinutes: 240 } })).json()).toMatchObject({
      notes: { enabled: true, quietMinutes: 240 }
    })
    expect((await patch({ notes: { enabled: false } })).json()).toMatchObject({
      notes: { enabled: false, quietMinutes: 240 }
    })
    expect((await patch({ notes: { quietMinutes: 45 } })).statusCode).toBe(400)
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
    constructor(private readonly answer: NotesSourceMessagesPage | 'offline' = PAGE) {}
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
    const notes = await publish(h, agent, await notesRun(agentId), { manifest: notesDoc() })
    const ordinary = await publish(h, agent, sessionId)
    return { h, daemonId, notes, ordinary }
  }

  const url = (artifactId: string, query = '', org = DEFAULT_ORG_ID) =>
    `/api/v1/orgs/${org}/notes/${artifactId}/source/messages${query}`

  it('marks notes as notes in the artifact read and offers an owner Fork on them, and no other artifact', async () => {
    const { h, notes, ordinary } = await seedNotes()
    const owner = appWith(DEFAULT_OWNER_ID, new SpyControl(), h.service)
    const read = async (id: string) =>
      (await owner.inject({ method: 'GET', url: `/api/v1/orgs/${DEFAULT_ORG_ID}/artifacts/${id}` })).json()
    // An owner may update any artifact, but only a notes run replaces notes.
    expect(await read(notes.artifactId)).toMatchObject({ notes: true, edit: { action: 'fork', reason: null } })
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
    expect(res.json()).toEqual(PAGE)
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

  it('reads as not found to a member who is not an owner, another organization’s owner, and for an artifact that is not notes', async () => {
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
})
