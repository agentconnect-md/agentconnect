/**
 * A person's rename of a session (session-concept.md §1.2): who may rename it, that the
 * daemon's later reports never overwrite it, and that clearing it restores the automatic title.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { seedAgent, seedDaemon, seedSessionMeta } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { PgAgentRepo, PgHookRepo, PgSessionRepo, PgWebchatConversationRepo } from '../../src/persistence/index.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { handleEventSession } from '../../src/ws/handlers/index.js'
import type { DaemonConnection } from '../../src/ws/connection.js'
import type { DaemonWsDeps } from '../../src/ws/deps.js'
import type { AnyFrame } from '@agentconnect.md/protocol'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { InMemorySessionEventSink } from '../../src/events/sink.js'
import { AgentMutationGate } from '../../src/orchestrator/agentMutationGate.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const users = () => new PgUserRepo(prisma)
const opened: HttpApp[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function makeUser(prefix: string, role: OrgMemberRole): Promise<string> {
  const sub = `${prefix}-${randomUUID()}`
  const email = `${sub}@example.test`
  const { userId } = await users().provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await users().addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

function appAs(userId: string): HttpApp {
  const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId })
  opened.push(app)
  return app
}

async function report(daemonId: string, payload: Record<string, unknown>): Promise<void> {
  const frame = { v: 1, id: randomUUID(), ts: new Date().toISOString(), type: 'event/session', payload } as AnyFrame
  const deps = {
    agent: new PgAgentRepo(prisma),
    agentMutations: new AgentMutationGate(),
    hook: new PgHookRepo(prisma),
    session: new PgSessionRepo(prisma),
    webchatConversation: new PgWebchatConversationRepo(prisma),
    events: new InMemorySessionEventSink()
  } as unknown as DaemonWsDeps
  await handleEventSession(frame, { daemonId, orgId: DEFAULT_ORG_ID } as DaemonConnection, deps)
}

/** A Slack thread session the daemon titled, as its `event/session` reports it. */
async function reportedSession(title: string) {
  const daemonId = await seedDaemon(prisma, randomUUID())
  const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
  const sessionId = `s-title-${randomUUID()}`
  const thread = `T-${randomUUID()}`
  const milestone = (t: string) => {
    const at = new Date().toISOString()
    return report(daemonId, {
      sessionId,
      agentId,
      phase: 'start',
      platform: 'slack',
      channel: 'C-TITLE',
      thread,
      transportScope: 'TEAM-1',
      title: t,
      lastActivityAt: at,
      ts: at
    })
  }
  await milestone(title)
  return { sessionId, milestone }
}

async function rename(as: string, sessionId: string, title: string) {
  return appAs(as).app.inject({ method: 'PUT', url: `${ORG}/sessions/${sessionId}/title`, payload: { title } })
}

/** The title each console read presents: detail, flat list and grouped conversations. */
async function presented(as: string, sessionId: string) {
  const { app } = appAs(as)
  const detail = (await app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })).json() as {
    title: string | null
  }
  const flat = (await app.inject({ method: 'GET', url: `${ORG}/sessions?view=flat` })).json() as {
    sessions: Array<{ sessionId: string; title: string | null }>
  }
  const grouped = (await app.inject({ method: 'GET', url: `${ORG}/sessions` })).json() as {
    conversations: Array<{ sessions: Array<{ sessionId: string; title: string | null }> }>
  }
  return {
    detail: detail.title,
    flat: flat.sessions.find((s) => s.sessionId === sessionId)?.title,
    grouped: grouped.conversations.flatMap((c) => c.sessions).find((s) => s.sessionId === sessionId)?.title
  }
}

describe('PUT /sessions/:id/title', () => {
  it('keeps a rename over later daemon titles, and clearing it restores the automatic title', async () => {
    const member = await makeUser('title-member', 'collaborator')
    const { sessionId, milestone } = await reportedSession('Automatic title')

    const detail = (await appAs(member).app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })).json()
    expect(detail).toMatchObject({ title: 'Automatic title', canRename: true })

    const renamed = await rename(member, sessionId, '  Release checklist  ')
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json()).toEqual({ id: sessionId, title: 'Release checklist', manual: true })
    expect(await presented(member, sessionId)).toEqual({
      detail: 'Release checklist',
      flat: 'Release checklist',
      grouped: 'Release checklist'
    })

    // The daemon keeps reporting its own title; the stored one moves, the presented one does not.
    await milestone('A newer automatic title')
    expect(await presented(member, sessionId)).toEqual({
      detail: 'Release checklist',
      flat: 'Release checklist',
      grouped: 'Release checklist'
    })
    expect(
      await prisma.sessionMeta.findUniqueOrThrow({
        where: { id: sessionId },
        select: { title: true, manualTitle: true }
      })
    ).toEqual({ title: 'A newer automatic title', manualTitle: 'Release checklist' })

    const cleared = await rename(member, sessionId, '   ')
    expect(cleared.statusCode).toBe(200)
    expect(cleared.json()).toEqual({ id: sessionId, title: 'A newer automatic title', manual: false })
    expect(await presented(member, sessionId)).toEqual({
      detail: 'A newer automatic title',
      flat: 'A newer automatic title',
      grouped: 'A newer automatic title'
    })
  })

  it('refuses a viewer with 403 and a caller who cannot see the session with 404', async () => {
    const reader = await makeUser('title-reader', 'viewer')
    const { sessionId } = await reportedSession('Automatic title')

    const detail = (await appAs(reader).app.inject({ method: 'GET', url: `${ORG}/sessions/${sessionId}` })).json()
    expect(detail).toMatchObject({ canRename: false })
    expect((await rename(reader, sessionId, 'Mine now')).statusCode).toBe(403)

    const owner = await makeUser('title-owner', 'collaborator')
    const listed = await makeUser('title-listed', 'collaborator')
    const outsider = await makeUser('title-outsider', 'collaborator')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const privateId = await seedSessionMeta(prisma, `s-title-private-${randomUUID()}`, agentId, {
      visibility: 'private',
      ownerIdentity: `user:${owner}`,
      sharedWith: [listed]
    })
    expect((await rename(outsider, privateId, 'Not yours')).statusCode).toBe(404)
    expect((await rename(listed, privateId, 'Shared notes')).statusCode).toBe(200)
    expect((await rename(owner, privateId, 'Owner notes')).json()).toMatchObject({ title: 'Owner notes' })
    expect(
      await prisma.sessionMeta.findUniqueOrThrow({ where: { id: sessionId }, select: { manualTitle: true } })
    ).toEqual({ manualTitle: null })
  })

  it('refuses a title over 200 characters', async () => {
    const member = await makeUser('title-long', 'collaborator')
    const { sessionId } = await reportedSession('Automatic title')
    expect((await rename(member, sessionId, 'x'.repeat(201))).statusCode).toBe(400)
    expect((await rename(member, sessionId, 'x'.repeat(200))).statusCode).toBe(200)
  })
})
