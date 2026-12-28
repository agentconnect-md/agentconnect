// Joins scheduled in the console (google-meeting-service.md §14.1): the routes, and the sender over real rows.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_SERVICE_FEATURE,
  MEETING_TRANSCRIBE_ONLY_FEATURE,
  MEETING_UPCOMING_FEATURE,
  meetingSessionToken,
  type MeetingUpcomingEvent
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeClock } from '../fakes/fake-clock.js'
import { FakeOrgStanding, SUSPENDED } from '../fakes/org-standing.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import type { HttpDeps } from '../../src/http/deps.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'
import {
  PgAgentMeetingIntegrationRepo,
  PgAgentRepo,
  PgMeetingScheduleRepo,
  PgOrgRepo,
  PgUserRepo
} from '../../src/persistence/index.js'
import { PgOrgSessionPolicyRepo } from '../../src/persistence/repositories/org-session-policy.repo.js'
import { PgWebchatConversationRepo } from '../../src/persistence/repositories/webchat-conversation.repo.js'
import { MeetingGrants } from '../../src/meeting-service/grants.js'
import { MeetingJoiner } from '../../src/meeting-service/join.js'
import { MeetingServiceKeys } from '../../src/meeting-service/keys.js'
import { NoConnection, type ControlSender } from '../../src/orchestrator/outbound.js'
import { MeetingScheduleSender } from '../../src/meeting-service/schedule-sender.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const LINK = 'https://meet.google.com/abc-defg-hij'
// A Tuesday, 09:00 in Singapore.
const NOW = Date.parse('2027-01-05T01:00:00Z')
const START = Date.parse('2027-01-05T02:00:00Z')
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const ASK = { url: LINK, timezone: 'Asia/Singapore', date: '2027-01-05', time: '10:00', repeat: 'none' }

const opened: HttpApp[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.close()))
})

async function makeUser(name: string, role: OrgMemberRole = 'collaborator'): Promise<string> {
  const email = `${name}-${randomUUID()}@example.test`
  const users = new PgUserRepo(prisma)
  const { userId } = await users.provisionOidcUser({ oidcSubject: email, email, emailVerified: true })
  await users.addMemberByEmail(DEFAULT_ORG_ID, email, role)
  return userId
}

interface Bot {
  meetingId: string
  sessionId: string
  requesterUserId: string
  body: Record<string, unknown>
}

/** A meeting service that knows a repeated join by its session and key, as the real one does. */
function meetingService() {
  const service = {
    bots: [] as Bot[],
    asked: 0,
    statusDown: false,
    /** What a join does instead of answering; `after` runs it once the bot was placed. */
    fault: undefined as undefined | { after: boolean; answer: () => Response },
    fetch: (async (input: URL | string, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const claims = meetingSessionToken.read(new Headers(init?.headers).get('authorization')!.slice(7))!
      const item = (b: Bot) => ({ meetingId: b.meetingId, state: 'joining', createdAt: new Date(NOW).toISOString() })
      if (init?.method === 'POST') {
        service.asked++
        if (service.fault && !service.fault.after) return service.fault.answer()
        const body = JSON.parse(String(init.body)) as Record<string, unknown>
        expect(body.idempotencyKey).toBe(claims.ses)
        let bot = service.bots.find((b) => b.sessionId === claims.ses)
        const created = !bot
        if (!bot) {
          bot = { meetingId: randomUUID(), sessionId: claims.ses, requesterUserId: claims.usr!, body }
          service.bots.push(bot)
        }
        if (service.fault) return service.fault.answer()
        return Response.json({ ok: true, ...item(bot), created, record: body.record ?? 'audio' })
      }
      if (path === '/v1/agent/meetings')
        return Response.json({
          meetings: service.bots.map((b) => ({
            ...item(b),
            sessionId: b.sessionId,
            requesterUserId: b.requesterUserId
          }))
        })
      if (service.statusDown) return down()
      const own = service.bots.find((b) => b.sessionId === claims.ses)
      return Response.json({ meeting: own ? item(own) : null })
    }) as typeof fetch
  }
  return service
}

async function setup(
  opts: { agent?: Parameters<typeof seedAgent>[2]; standing?: FakeOrgStanding; features?: string[] } = {}
) {
  const clock = new FakeClock(NOW)
  const daemonId = await seedDaemon(prisma, randomUUID(), {
    capabilities: { platforms: ['email'], runtimes: ['claude'], acp: true, features: opts.features ?? [] }
  })
  /** The daemon's calendar invites, and what the Control Plane asked of it. */
  const calendar = { events: [] as MeetingUpcomingEvent[], asked: [] as unknown[], failure: null as Error | null }
  const control = {
    meetingUpcoming: async (...asked: unknown[]) => {
      calendar.asked.push(asked)
      if (calendar.failure) throw calendar.failure
      return { events: calendar.events }
    }
  } as unknown as ControlSender
  const agentId = await seedAgent(prisma, randomUUID(), { daemonId, ...opts.agent })
  const integrations = new PgAgentMeetingIntegrationRepo(prisma)
  await integrations.put(DEFAULT_ORG_ID, agentId, { acceptNotice: true, userId: null, now: new Date(NOW) })
  const service = meetingService()
  const grants = new MeetingGrants({
    serviceUrl: 'https://meetings.example.test',
    keys: new MeetingServiceKeys({
      tokenKeyFile: '/var/run/meeting-service/token-key',
      signingRoot: 'meeting-signing-root-0123456789abcdef',
      clock,
      read: async () => 'meeting-token-key-0123456789abcdefghijklmn\n'
    }),
    clock,
    ...(opts.standing ? { standing: opts.standing } : {}),
    integration: async (id) => (await integrations.get(id)) !== null,
    isMember: async (orgId, userId) => (await new PgOrgRepo(prisma).roleOf(orgId, userId)) !== null,
    fetch: service.fetch
  })
  const daemon: { features: string[] | undefined } = {
    features: [MEETING_SERVICE_FEATURE, MEETING_DIRECT_JOIN_FEATURE]
  }
  const schedules = new PgMeetingScheduleRepo(prisma)
  const conversations = new PgWebchatConversationRepo(prisma)
  // One per replica of the Control Plane.
  const sender = () =>
    new MeetingScheduleSender({
      schedules,
      joiner: new MeetingJoiner({
        grants,
        conversations,
        placementResolver: { dispatchDaemon: async () => daemonId as never },
        daemon: () => (daemon.features ? { state: 'READY', capabilities: { features: daemon.features } } : undefined)
      }),
      grants,
      conversations,
      agents: new PgAgentRepo(prisma),
      users: new PgUserRepo(prisma),
      clock,
      log: { info: () => undefined, warn: () => undefined }
    })
  const as = (userId: string) => {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, undefined, control, {
      clock,
      meetingSchedules: schedules,
      agentMeetingIntegration: integrations,
      meetingJoin: grants.join.bind(grants),
      meetingAgentMeetings: grants.agentMeetings.bind(grants)
    } as Partial<HttpDeps>)
    opened.push(app)
    return app.app
  }
  const url = `${ORG}/agents/${agentId}/meeting-schedules`
  const call = (userId: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path = '', payload?: object) =>
    as(userId).inject({ method, url: `${url}${path}`, ...(payload ? { payload } : {}) })
  const schedule = async (userId: string, over: object = {}) => {
    const res = await call(userId, 'POST', '', { ...ASK, ...over })
    expect(res.statusCode).toBe(201)
    return res.json() as { id: string; nextAt: string }
  }
  const upcoming = async (userId: string) => (await call(userId, 'GET')).json().schedules as Record<string, unknown>[]
  const recent = async (userId: string) =>
    (await as(userId).inject({ method: 'GET', url: `${ORG}/agents/${agentId}/meetings` })).json() as {
      meetings: unknown[]
      unsent?: Record<string, unknown>[]
    }
  const to = (at: number) => clock.advance(at - clock.now())
  return {
    clock,
    agentId,
    daemonId,
    calendar,
    service,
    daemon,
    schedules,
    integrations,
    sender,
    as,
    url,
    call,
    schedule,
    upcoming,
    recent,
    to
  }
}

const runs = () => prisma.meetingScheduleRun.findMany({ orderBy: { startsAt: 'asc' } })
const reserved = () => prisma.webchatConversation.count({ where: { reservedSessionId: { not: null } } })
const down = () => new Response('', { status: 503 })

describe('the routes of scheduled joins', () => {
  it('schedules, lists for everybody who can see the agent, changes and deletes', async () => {
    const s = await setup()
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin', 'viewer')]
    const res = await s.call(dana, 'POST', '', { ...ASK, repeat: 'weekly', record: 'none', hosted: 'ours' })
    expect(res.statusCode).toBe(201)
    const row = {
      id: res.json().id,
      code: 'abc-defg-hij',
      record: 'none',
      joinMode: 'account',
      hosted: 'ours',
      timezone: 'Asia/Singapore',
      date: '2027-01-05',
      time: '10:00',
      repeat: 'weekly',
      nextAt: '2027-01-05T02:00:00.000Z',
      scheduledBy: expect.stringContaining('dana')
    }
    expect(res.json()).toEqual({ ...row, canEdit: true })
    expect(await s.upcoming(erin)).toEqual([row])

    const edit = { ...ASK, repeat: 'daily', time: '11:30', nextAt: row.nextAt }
    const changed = await s.call(dana, 'PUT', `/${row.id}`, edit)
    expect(changed.json()).toMatchObject({ time: '11:30', repeat: 'daily', record: 'audio' })
    expect(changed.json()).not.toHaveProperty('hosted')
    // A page read before that change does not write over it.
    const stale = await s.call(dana, 'PUT', `/${row.id}`, edit)
    expect([stale.statusCode, stale.json().code]).toEqual([409, 'MEETING_OCCURRENCE_PASSED'])

    expect((await s.call(dana, 'DELETE', `/${row.id}`)).statusCode).toBe(204)
    expect((await s.call(dana, 'DELETE', `/${row.id}`)).statusCode).toBe(404)
    expect(await s.upcoming(dana)).toEqual([])
  })

  it('lets the agent’s editors and the member who scheduled change it, and nobody else', async () => {
    const s = await setup()
    const [viewer, other, editor] = [
      await makeUser('viewer', 'viewer'),
      await makeUser('other', 'viewer'),
      await makeUser('editor')
    ]
    const { id, nextAt } = await s.schedule(viewer, { repeat: 'daily' })
    for (const [method, path, body] of [
      ['PUT', '', { ...ASK, nextAt }],
      ['POST', '/skip', { nextAt }],
      ['DELETE', '', undefined]
    ] as const)
      expect((await s.call(other, method, `/${id}${path}`, body)).statusCode).toBe(403)
    expect((await s.upcoming(other))[0]).not.toHaveProperty('canEdit')
    expect((await s.upcoming(editor))[0]).toHaveProperty('canEdit', true)
    expect((await s.call(viewer, 'POST', `/${id}/skip`, { nextAt })).statusCode).toBe(200)
    // Changed by somebody else, it stays the first person's.
    const next = (await s.upcoming(editor))[0]!.nextAt
    expect((await s.call(editor, 'PUT', `/${id}`, { ...ASK, time: '12:00', nextAt: next })).statusCode).toBe(200)
    expect((await s.schedules.get(s.agentId, id))?.userId).toBe(viewer)
  })

  it('is out of reach for a member who cannot see the agent', async () => {
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin')]
    const s = await setup({ agent: { visibility: 'restricted', sharedWith: [erin] } })
    expect((await s.call(dana, 'GET')).statusCode).toBe(404)
    expect((await s.call(dana, 'POST', '', ASK)).statusCode).toBe(404)
  })

  it('skips the occurrence that was meant, once', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const { id, nextAt } = await s.schedule(dana, { repeat: 'biweekly' })
    expect((await s.call(dana, 'POST', `/${id}/skip`, { nextAt })).json()).toMatchObject({ date: '2027-01-19' })
    const again = await s.call(dana, 'POST', `/${id}/skip`, { nextAt })
    expect([again.statusCode, again.json().code]).toEqual([409, 'MEETING_OCCURRENCE_PASSED'])
    const once = await s.schedule(dana)
    expect((await s.call(dana, 'POST', `/${once.id}/skip`, { nextAt: once.nextAt })).statusCode).toBe(409)
  })

  it('refuses what cannot be scheduled', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const refused = async (over: object) => {
      const res = await s.call(dana, 'POST', '', { ...ASK, ...over })
      return [res.statusCode, res.json().code]
    }
    expect(await refused({ url: 'https://example.test/abc-defg-hij' })).toEqual([400, 'MEETING_LINK_INVALID'])
    expect(await refused({ time: '09:00' })).toEqual([400, 'MEETING_TIME_PAST'])
    expect(await refused({ date: '2027-01-02', repeat: 'weekdays' })).toEqual([400, 'MEETING_TIME_PAST'])
    expect((await refused({ timezone: 'Mars/Olympus' }))[0]).toBe(400)
    expect((await refused({ date: '2027-02-30' }))[0]).toBe(400)
    const row = await s.schedule(dana)
    const { id: _id, ...copy } = (await s.schedules.get(s.agentId, row.id))!
    await prisma.meetingSchedule.createMany({ data: Array.from({ length: 48 }, () => copy) })
    // Four at once for the last place.
    const last = await Promise.all(Array.from({ length: 4 }, () => s.call(dana, 'POST', '', ASK)))
    expect(last.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409])
    expect(last.find((r) => r.statusCode === 409)!.json().code).toBe('MEETING_SCHEDULES_FULL')
    await s.integrations.remove(DEFAULT_ORG_ID, s.agentId)
    expect(await refused({})).toEqual([409, 'MEETING_INTEGRATION_MISSING'])
    await new PgOrgSessionPolicyRepo(prisma).apply(DEFAULT_ORG_ID, {
      revision: 1,
      monthlySessionLimit: null,
      historyRetentionDays: null,
      enforce: false,
      features: ['email']
    })
    expect(await refused({})).toEqual([403, 'FEATURE_NOT_INCLUDED'])
  })
})

describe('sending scheduled joins', () => {
  it('joins one minute before the start, as the member who scheduled it, and moves on', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.schedule(dana, { repeat: 'weekly', record: 'screen', joinMode: 'anonymous' })
    s.to(START - MINUTE - 1_000)
    await s.sender().tick()
    expect(s.service.asked).toBe(0)
    s.to(START - MINUTE)
    // It asks for the shared screens, which this deployment does not record.
    await s.sender().tick()
    expect((await s.recent(dana)).unsent).toMatchObject([{ state: 'refused', reason: 'MEETING_SCREENS_UNAVAILABLE' }])

    const [row] = await s.upcoming(dana)
    expect(row).toMatchObject({ date: '2027-01-12', nextAt: '2027-01-12T02:00:00.000Z' })
    await s.call(dana, 'PUT', `/${String(row!.id)}`, {
      ...ASK,
      date: row!.date,
      repeat: 'weekly',
      nextAt: row!.nextAt
    })
    s.to(START + 7 * DAY - MINUTE)
    await s.sender().tick()
    expect(s.service.bots).toMatchObject([{ requesterUserId: dana, body: { url: LINK } }])
    expect(await runs()).toHaveLength(1)
    // The meeting's conversation is the member's, fixed as after Join.
    const conversation = await prisma.webchatConversation.findFirst({
      where: { reservedSessionId: s.service.bots[0]!.sessionId }
    })
    expect(conversation).toMatchObject({ userId: dana, agentId: s.agentId, currentSessionRev: 0 })
    expect((await s.upcoming(dana))[0]).toMatchObject({ date: '2027-01-19' })
  })

  it('sends each occurrence once with several senders, and a single one leaves nothing behind', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    for (let i = 0; i < 12; i++) await s.schedule(dana)
    s.to(START - MINUTE)
    await Promise.all(Array.from({ length: 4 }, () => s.sender().tick()))
    expect(s.service.bots).toHaveLength(12)
    expect(s.service.asked).toBe(12)
    expect(await runs()).toEqual([])
    expect(await s.upcoming(dana)).toEqual([])
    await s.sender().tick()
    expect(s.service.asked).toBe(12)
  })

  it('asks again under the same key after a lost answer or a replica that stopped, and sends one bot', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.schedule(dana)
    s.to(START - MINUTE)
    s.service.fault = { after: true, answer: down }
    await s.sender().tick()
    expect((await s.recent(dana)).unsent).toBeUndefined()
    expect(await runs()).toMatchObject([{ state: 'sending', tries: 1 }])
    // A replica takes the run and stops before it settles it.
    s.clock.advance(15_000)
    const held = await s.schedules.claimRun(new Date(s.clock.now()), new Date(s.clock.now() + MINUTE))
    expect(held?.tries).toBe(2)
    s.service.fault = undefined
    await s.sender().tick()
    expect(s.service.asked).toBe(1)
    s.clock.advance(MINUTE)
    await s.sender().tick()
    expect(s.service.asked).toBe(2)
    expect(s.service.bots).toHaveLength(1)
    expect(await runs()).toEqual([])
    // The first replica comes back late and changes nothing.
    await s.schedules.settleRun(held!, 'missed', null)
    expect(await runs()).toEqual([])
    expect(await reserved()).toBe(1)
  })

  it('tries until five minutes after the start, then says that it was missed, to its member alone', async () => {
    const s = await setup()
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin', 'owner')]
    await s.schedule(dana, { repeat: 'daily' })
    s.service.fault = { after: false, answer: down }
    for (let at = START - MINUTE; at <= START + 5 * MINUTE; at += 15_000) {
      s.to(at)
      await s.sender().tick()
    }
    expect((await s.recent(dana)).unsent).toMatchObject([{ state: 'sending' }])
    s.to(START + 5 * MINUTE + 15_000)
    await s.sender().tick()
    const { unsent } = await s.recent(dana)
    expect(unsent).toEqual([
      { id: expect.any(String), code: 'abc-defg-hij', startsAt: new Date(START).toISOString(), state: 'missed' }
    ])
    expect((await s.recent(erin)).unsent).toBeUndefined()
    expect(await reserved()).toBe(0)
    // The next one goes as ever, and the row goes after 30 days.
    s.service.fault = undefined
    s.to(START + DAY - MINUTE)
    await s.sender().tick()
    expect(s.service.bots).toHaveLength(1)
    await prisma.meetingSchedule.deleteMany()
    s.to(START + 31 * DAY)
    await s.sender().tick()
    expect(await runs()).toEqual([])
  })

  it('takes an occurrence for joined when an earlier try had sent the bot', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.schedule(dana)
    s.to(START - MINUTE)
    s.service.fault = { after: true, answer: down }
    await s.sender().tick()
    s.to(START + 6 * MINUTE)
    await s.sender().tick()
    expect(await runs()).toEqual([])
    expect(await reserved()).toBe(1)
  })

  it('keeps the conversation while nobody can say whether an earlier try sent the bot', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.schedule(dana)
    s.to(START - MINUTE)
    s.service.fault = { after: true, answer: down }
    await s.sender().tick()
    s.service.statusDown = true
    s.to(START + 6 * MINUTE)
    await s.sender().tick()
    expect(await runs()).toMatchObject([{ state: 'missed', tries: 2 }])
    expect(await reserved()).toBe(1)
    // The service is back: the meeting shows, and the row that said missed does not.
    s.service.statusDown = false
    const { meetings, unsent } = await s.recent(dana)
    expect(meetings).toHaveLength(1)
    expect(unsent).toBeUndefined()
  })

  it('writes what an outage made it miss, and joins what is not five minutes past', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.schedule(dana, { repeat: 'daily' })
    s.to(START + 2 * DAY + 4 * MINUTE)
    await s.sender().tick()
    expect((await runs()).map((r) => [r.startsAt.getTime(), r.state])).toEqual([
      [START, 'missed'],
      [START + DAY, 'missed']
    ])
    expect(s.service.bots).toHaveLength(1)
  })

  it('refuses for good what Join refuses, with its reason, and tries the next one', async () => {
    const standing = new FakeOrgStanding()
    const s = await setup({ standing })
    const dana = await makeUser('dana')
    await s.schedule(dana, { repeat: 'daily' })
    const at = async (day: number) => {
      s.to(START + day * DAY - MINUTE)
      await s.sender().tick()
      return (await s.recent(dana)).unsent?.[0]
    }
    await prisma.agent.update({ where: { id: s.agentId }, data: { runtimeOverrides: { pause: true } } })
    expect(await at(0)).toMatchObject({ state: 'refused', reason: 'AGENT_PAUSED' })
    await prisma.agent.update({ where: { id: s.agentId }, data: { runtimeOverrides: {} } })
    standing.verdict = { ...SUSPENDED, message: '[ERR:out_of_credits] Add credits to continue.' } as typeof SUSPENDED
    expect(await at(1)).toMatchObject({ state: 'refused', reason: 'OUT_OF_CREDITS' })
    standing.verdict = { allowed: true }
    s.service.fault = { after: false, answer: () => Response.json({ ok: false, code: 'busy', message: 'busy' }) }
    expect(await at(2)).toMatchObject({ state: 'refused', reason: 'MEETING_BUSY' })
    const erin = await makeUser('erin')
    await prisma.agent.update({
      where: { id: s.agentId },
      data: { visibility: 'restricted', sharedWith: [erin] }
    })
    await at(3)
    expect((await runs()).at(-1)).toMatchObject({ state: 'refused', reason: 'AGENT_NOT_ACCESSIBLE' })
    expect(await reserved()).toBe(0)
  })

  it('waits for a daemon that is away before it gives up a join without audio', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.schedule(dana, { record: 'none' })
    s.daemon.features = undefined
    s.to(START - MINUTE)
    await s.sender().tick()
    expect(await runs()).toMatchObject([{ state: 'sending' }])
    s.daemon.features = [MEETING_DIRECT_JOIN_FEATURE, MEETING_TRANSCRIBE_ONLY_FEATURE]
    s.clock.advance(15_000)
    await s.sender().tick()
    expect(s.service.bots).toMatchObject([{ body: { record: 'none' } }])
  })

  it('does not go for a member who is suspended, and forgets one who left', async () => {
    const s = await setup()
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin')]
    await s.schedule(dana, { repeat: 'daily' })
    const who = { orgId_userId: { orgId: DEFAULT_ORG_ID, userId: dana } }
    await prisma.membership.update({ where: who, data: { suspendedAt: new Date(NOW) } })
    expect(await s.upcoming(erin)).toEqual([])
    s.to(START - MINUTE)
    await s.sender().tick()
    expect([s.service.asked, await runs()]).toEqual([0, []])
    await prisma.membership.update({ where: who, data: { suspendedAt: null } })
    expect(await s.upcoming(erin)).toMatchObject([{ date: '2027-01-06' }])
    await prisma.membership.delete({ where: who })
    expect(await prisma.meetingSchedule.count()).toBe(0)
  })

  it('an edit from a page read before the opening does not bring the occurrence back', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const { id, nextAt } = await s.schedule(dana, { repeat: 'weekly' })
    s.to(START - MINUTE)
    await s.sender().tick()
    const res = await s.call(dana, 'PUT', `/${id}`, { ...ASK, repeat: 'weekly', record: 'none', nextAt })
    expect(res.statusCode).toBe(409)
    await s.sender().tick()
    expect(s.service.bots).toHaveLength(1)
  })

  it('goes with the integration', async () => {
    const s = await setup()
    await s.schedule(await makeUser('dana'), { repeat: 'daily' })
    await s.integrations.remove(DEFAULT_ORG_ID, s.agentId)
    expect(await prisma.meetingSchedule.count()).toBe(0)
  })

  it('wakes by itself for the next start', async () => {
    const s = await setup()
    await s.schedule(await makeUser('dana'))
    const sender = s.sender()
    sender.start()
    try {
      // Up to a second before it is due, then only its own timers may bring it there.
      s.to(START - MINUTE - 1_000)
      for (let i = 0; i < 40 && s.service.bots.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        s.clock.advance(1_000)
      }
      expect(s.service.bots).toHaveLength(1)
      expect(s.clock.now()).toBeLessThan(START)
    } finally {
      sender.stop()
    }
  })
})

describe('the invited meetings beside them', () => {
  const event = (over: Partial<MeetingUpcomingEvent> & { inviterUserId: string }): MeetingUpcomingEvent => ({
    id: 'ab12',
    startsAt: '2027-01-06T10:00:00.000Z',
    title: 'Weekly planning',
    repeats: true,
    ...over
  })
  const withAddress = async (agentId: string) => {
    const bot = { id: randomUUID(), orgId: DEFAULT_ORG_ID, platform: 'email', name: 'atlas' }
    await prisma.bot.create({ data: bot })
    await prisma.integration.create({ data: { ...bot, id: randomUUID(), agentId, botId: bot.id } })
  }

  it('are read from the daemon for whoever can see the agent, named by their inviter, and kept nowhere', async () => {
    const s = await setup({ features: [MEETING_UPCOMING_FEATURE] })
    const [dana, erin, gone] = [await makeUser('dana'), await makeUser('erin', 'viewer'), await makeUser('gone')]
    await prisma.membership.deleteMany({ where: { userId: gone } })
    await s.schedule(dana)
    const own = event({ inviterUserId: dana })
    s.calendar.events = [own, event({ id: 'cd34', inviterUserId: gone })]
    const answer = (await s.call(erin, 'GET')).json()
    expect(answer.schedules).toHaveLength(1)
    const { inviterUserId: _inviter, ...shown } = own
    expect(answer.invited).toEqual([{ ...shown, invitedBy: expect.stringContaining('dana') }])
    expect(answer).not.toHaveProperty('invitedUnread')
    expect(s.calendar.asked).toEqual([[s.daemonId, DEFAULT_ORG_ID, { agentId: s.agentId }]])
  })

  it('are not asked of a daemon from before them, nor shown to somebody who cannot see the agent', async () => {
    const old = await setup()
    const dana = await makeUser('dana')
    await withAddress(old.agentId)
    expect((await old.call(dana, 'GET')).json()).toEqual({ schedules: [], invited: [] })
    expect(old.calendar.asked).toEqual([])
    const s = await setup({
      agent: { visibility: 'restricted', sharedWith: [await makeUser('other')] },
      features: [MEETING_UPCOMING_FEATURE]
    })
    expect((await s.call(dana, 'GET')).statusCode).toBe(404)
    expect(s.calendar.asked).toEqual([])
  })

  it('are said to be unread while the daemon is away, for an agent with an address', async () => {
    const s = await setup({ features: [MEETING_UPCOMING_FEATURE] })
    const dana = await makeUser('dana')
    await s.schedule(dana)
    s.calendar.failure = new NoConnection(s.daemonId)
    const without = (await s.call(dana, 'GET')).json()
    expect(without).toMatchObject({ schedules: [{ code: 'abc-defg-hij' }], invited: [] })
    expect(without).not.toHaveProperty('invitedUnread')
    await withAddress(s.agentId)
    expect((await s.call(dana, 'GET')).json()).toMatchObject({
      schedules: [{ code: 'abc-defg-hij' }],
      invited: [],
      invitedUnread: true
    })
  })
})
