// A session's Google Meeting status (google-meeting-service.md §14): read through to the service by who can see the session, never stored.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { MeetingSessionStatus } from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { seedAgent, seedDaemon, seedSessionMeta } from '../fixtures/seed.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import type { HttpDeps } from '../../src/http/deps.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const WAITING: MeetingSessionStatus = {
  meeting: {
    meetingId: randomUUID(),
    state: 'waiting',
    attempt: 'waiting',
    createdAt: '2026-12-21T02:00:00.000Z'
  }
}

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

type Read = NonNullable<HttpDeps['meetingSessionStatus']>
function appAs(userId: string, read?: Read): HttpApp {
  const app = buildHttpApp(
    prisma,
    { DEFAULT_OWNER_ID: userId },
    undefined,
    undefined,
    read ? { meetingSessionStatus: read } : {}
  )
  opened.push(app)
  return app
}

async function makeUser(sub: string, role: OrgMemberRole): Promise<string> {
  const email = `${sub}@example.test`
  const { userId } = await new PgUserRepo(prisma).provisionOidcUser({ oidcSubject: sub, email, emailVerified: true })
  await new PgUserRepo(prisma).addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

async function session(opts: { visibility?: 'org' | 'private'; ownerIdentity?: string; daemon?: boolean } = {}) {
  const daemonId = await seedDaemon(prisma, randomUUID())
  const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
  const sessionId = await seedSessionMeta(prisma, randomUUID(), agentId, {
    visibility: opts.visibility ?? 'org',
    ...(opts.ownerIdentity ? { ownerIdentity: opts.ownerIdentity } : {}),
    ...(opts.daemon === false ? {} : { daemonId })
  })
  return { agentId, sessionId, daemonId }
}

describe('GET /sessions/:sessionId/meeting', () => {
  it("reads the session's meeting from the service for its own agent and daemon", async () => {
    const asked: unknown[][] = []
    const s = await session()
    const res = await appAs(DEFAULT_OWNER_ID, async (...args) => (asked.push(args), WAITING)).app.inject({
      method: 'GET',
      url: `${ORG}/sessions/${s.sessionId}/meeting`
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual(WAITING)
    expect(asked).toEqual([[DEFAULT_ORG_ID, s.agentId, s.daemonId, s.sessionId]])
  })

  it('answers null without asking for a session no daemon held, and 503 when the service fails', async () => {
    let asked = 0
    const none = await session({ daemon: false })
    const res = await appAs(DEFAULT_OWNER_ID, async () => (asked++, WAITING)).app.inject({
      method: 'GET',
      url: `${ORG}/sessions/${none.sessionId}/meeting`
    })
    expect(res.json()).toEqual({ meeting: null })
    expect(asked).toBe(0)
    const s = await session()
    const failing = await appAs(DEFAULT_OWNER_ID, async () => {
      throw new Error('down')
    }).app.inject({ method: 'GET', url: `${ORG}/sessions/${s.sessionId}/meeting` })
    expect(failing.statusCode).toBe(503)
  })

  it("hides a private session's meeting from a member who cannot see it, and is absent with no meeting service", async () => {
    const dana = await makeUser(`meeting-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`meeting-erin-${randomUUID()}`, 'collaborator')
    const s = await session({ visibility: 'private', ownerIdentity: `user:${dana}` })
    const url = `${ORG}/sessions/${s.sessionId}/meeting`
    const read: Read = async () => WAITING
    expect((await appAs(dana, read).app.inject({ method: 'GET', url })).statusCode).toBe(200)
    expect((await appAs(erin, read).app.inject({ method: 'GET', url })).statusCode).toBe(404)
    const off = await appAs(dana).app.inject({ method: 'GET', url })
    expect(off.statusCode).toBe(404)
    expect(off.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
  })
})

describe('GET /agents/:agentId/meetings', () => {
  type List = NonNullable<HttpDeps['meetingAgentMeetings']>
  function listAs(userId: string, read?: List): HttpApp {
    const app = buildHttpApp(
      prisma,
      { DEFAULT_OWNER_ID: userId },
      undefined,
      undefined,
      read ? { meetingAgentMeetings: read } : {}
    )
    opened.push(app)
    return app
  }
  const item = (sessionId: string, minute: number) => ({
    meetingId: randomUUID(),
    sessionId,
    state: 'ended' as const,
    code: 'abc-defg-hij',
    createdAt: `2026-12-21T02:${String(minute).padStart(2, '0')}:00.000Z`
  })

  it("keeps the newest five meetings of the agent's sessions the caller can view", async () => {
    const dana = await makeUser(`meeting-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`meeting-erin-${randomUUID()}`, 'collaborator')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const mine = await seedSessionMeta(prisma, randomUUID(), agentId, {
      visibility: 'private',
      ownerIdentity: `user:${dana}`,
      daemonId
    })
    const open: string[] = []
    for (let i = 0; i < 6; i++)
      open.push(await seedSessionMeta(prisma, randomUUID(), agentId, { visibility: 'org', daemonId }))
    const elsewhere = await session()
    const listed = [item(mine, 59), item(elsewhere.sessionId, 58), ...open.map((id, i) => item(id, 50 - i))]
    const asked: unknown[][] = []
    const read: List = async (...args) => (asked.push(args), { meetings: listed })
    const url = `${ORG}/agents/${agentId}/meetings`
    const forErin = await listAs(erin, read).app.inject({ method: 'GET', url })
    expect(forErin.statusCode).toBe(200)
    expect(forErin.json().meetings.map((m: { sessionId: string }) => m.sessionId)).toEqual(open.slice(0, 5))
    const forDana = await listAs(dana, read).app.inject({ method: 'GET', url })
    expect(forDana.json().meetings.map((m: { sessionId: string }) => m.sessionId)).toEqual([mine, ...open.slice(0, 4)])
    expect(asked[0]).toEqual([DEFAULT_ORG_ID, agentId])
  })

  it('is absent with no meeting service or for an unknown agent, and 503 when the service fails', async () => {
    const s = await session()
    const url = `${ORG}/agents/${s.agentId}/meetings`
    const off = await listAs(DEFAULT_OWNER_ID).app.inject({ method: 'GET', url })
    expect(off.statusCode).toBe(404)
    expect(off.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    const read: List = async () => ({ meetings: [] })
    const unknown = await listAs(DEFAULT_OWNER_ID, read).app.inject({
      method: 'GET',
      url: `${ORG}/agents/${randomUUID()}/meetings`
    })
    expect(unknown.statusCode).toBe(404)
    const failing = await listAs(DEFAULT_OWNER_ID, async () => {
      throw new Error('down')
    }).app.inject({ method: 'GET', url })
    expect(failing.statusCode).toBe(503)
  })
})
