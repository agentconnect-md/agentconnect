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

  it('names who invited the bot and offers End call only on a live meeting the caller may continue', async () => {
    const dana = await makeUser(`meeting-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`meeting-erin-${randomUUID()}`, 'viewer')
    const daemonId = await seedDaemon(prisma, randomUUID())
    const agentId = await seedAgent(prisma, randomUUID(), { daemonId })
    const open = await seedSessionMeta(prisma, randomUUID(), agentId, {
      visibility: 'org',
      ownerIdentity: `user:${dana}`,
      daemonId
    })
    const live = { ...item(open, 59), state: 'in_call' as const, requesterUserId: dana }
    const chatUser = { ...item(open, 58), state: 'waiting' as const, requesterUserId: 'member:slack:T1:U1' }
    const ended = { ...item(open, 57), requesterUserId: dana }
    const read: List = async () => ({ meetings: [live, chatUser, ended] })
    const url = `${ORG}/agents/${agentId}/meetings`
    const withLeave = (userId: string) => {
      const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, undefined, {
        meetingAgentMeetings: read,
        meetingLeave: async () => null
      })
      opened.push(app)
      return app
    }
    const forDana = (await withLeave(dana).app.inject({ method: 'GET', url })).json().meetings
    expect(forDana.map((m: Record<string, unknown>) => [m.invitedBy, m.canLeave, 'requesterUserId' in m])).toEqual([
      [expect.stringContaining('meeting-dana-'), true, false],
      [undefined, true, false],
      [expect.stringContaining('meeting-dana-'), undefined, false]
    ])
    const forErin = (await withLeave(erin).app.inject({ method: 'GET', url })).json().meetings
    expect(forErin.map((m: Record<string, unknown>) => m.canLeave)).toEqual([undefined, undefined, undefined])
    const noLeave = (await listAs(dana, read).app.inject({ method: 'GET', url })).json().meetings
    expect(noLeave.map((m: Record<string, unknown>) => m.canLeave)).toEqual([undefined, undefined, undefined])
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

describe('POST /sessions/:sessionId/meetings/:meetingId/leave', () => {
  type Leave = NonNullable<HttpDeps['meetingLeave']>
  function leaveAs(userId: string, leave?: Leave): HttpApp {
    const app = buildHttpApp(
      prisma,
      { DEFAULT_OWNER_ID: userId },
      undefined,
      undefined,
      leave ? { meetingLeave: leave } : {}
    )
    opened.push(app)
    return app
  }
  const meetingId = randomUUID()

  it("asks the service to make the owner session's bot leave, for whoever may continue the session", async () => {
    const dana = await makeUser(`meeting-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`meeting-erin-${randomUUID()}`, 'viewer')
    const s = await session({ visibility: 'org', ownerIdentity: `user:${dana}` })
    const url = `${ORG}/sessions/${s.sessionId}/meetings/${meetingId}/leave`
    const asked: unknown[][] = []
    const leave: Leave = async (...args) => (asked.push(args), { state: 'in_call', reached: true })
    const res = await leaveAs(dana, leave).app.inject({ method: 'POST', url })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ state: 'in_call', reached: true })
    expect(asked).toEqual([[DEFAULT_ORG_ID, s.agentId, s.daemonId, s.sessionId, meetingId]])
    expect((await leaveAs(erin, leave).app.inject({ method: 'POST', url })).statusCode).toBe(404)
    expect(asked).toHaveLength(1)
  })

  it('answers 404 when off, unknown or not this session’s, 409 once over, and 503 when the service fails', async () => {
    const s = await session()
    const url = `${ORG}/sessions/${s.sessionId}/meetings/${meetingId}/leave`
    const off = await leaveAs(DEFAULT_OWNER_ID).app.inject({ method: 'POST', url })
    expect(off.statusCode).toBe(404)
    expect(off.json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    const unknown = await leaveAs(DEFAULT_OWNER_ID, async () => ({ state: 'in_call', reached: true })).app.inject({
      method: 'POST',
      url: `${ORG}/sessions/${randomUUID()}/meetings/${meetingId}/leave`
    })
    expect(unknown.statusCode).toBe(404)
    expect((await leaveAs(DEFAULT_OWNER_ID, async () => null).app.inject({ method: 'POST', url })).statusCode).toBe(404)
    expect(
      (await leaveAs(DEFAULT_OWNER_ID, async () => 'not_live').app.inject({ method: 'POST', url })).statusCode
    ).toBe(409)
    const failing = await leaveAs(DEFAULT_OWNER_ID, async () => {
      throw new Error('down')
    }).app.inject({ method: 'POST', url })
    expect(failing.statusCode).toBe(503)
  })
})

describe.each(['audio', 'screen'] as const)('POST /sessions/:sessionId/meetings/:meetingId/%s', (what) => {
  type Turn = NonNullable<HttpDeps['meetingSwitch']>
  const meetingId = randomUUID()
  function ask(userId: string, sessionId: string, turn?: Turn, payload: unknown = { on: true }) {
    const app = buildHttpApp(
      prisma,
      { DEFAULT_OWNER_ID: userId },
      undefined,
      undefined,
      turn ? { meetingSwitch: turn } : {}
    )
    opened.push(app)
    const url = `${ORG}/sessions/${sessionId}/meetings/${meetingId}/${what}`
    return app.app.inject({ method: 'POST', url, payload: payload as Record<string, unknown> })
  }

  it('turns the switch for whoever may continue the session, and answers how it then stands', async () => {
    const dana = await makeUser(`meeting-dana-${randomUUID()}`, 'collaborator')
    const erin = await makeUser(`meeting-erin-${randomUUID()}`, 'viewer')
    const s = await session({ visibility: 'org', ownerIdentity: `user:${dana}` })
    const asked: unknown[][] = []
    const turn: Turn = async (...args) => (asked.push(args), { on: false })
    const res = await ask(dana, s.sessionId, turn)
    expect([res.statusCode, res.json()]).toEqual([200, { on: false }])
    expect(asked).toEqual([[what, DEFAULT_ORG_ID, s.agentId, s.daemonId, s.sessionId, meetingId, true]])
    expect((await ask(erin, s.sessionId, turn)).statusCode).toBe(404)
    expect((await ask(dana, randomUUID(), turn)).statusCode).toBe(404)
    expect((await ask(dana, s.sessionId, turn, {})).statusCode).toBe(400)
    expect(asked).toHaveLength(1)
  })

  it('answers 404 when off, 409 while the bot is not in the call, and 503 when the service fails', async () => {
    const s = await session()
    expect((await ask(DEFAULT_OWNER_ID, s.sessionId)).json()).toMatchObject({ code: 'MEETINGS_NOT_ENABLED' })
    expect((await ask(DEFAULT_OWNER_ID, s.sessionId, async () => 'not_in_call')).statusCode).toBe(409)
    const failing = await ask(DEFAULT_OWNER_ID, s.sessionId, async () => {
      throw new Error('down')
    })
    expect(failing.statusCode).toBe(503)
  })
})
