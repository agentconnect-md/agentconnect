// The console's join (google-meeting-service.md §14): the bot is sent at the click for a conversation the daemon opens later.
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_IN_CALL_FEATURE,
  MEETING_LOOKUPS_FEATURE,
  MEETING_SESSION_FEATURE,
  MEETING_TRANSCRIBE_ONLY_FEATURE,
  MEETING_SERVICE_EVENTS_PATH,
  MEETING_SERVICE_FEATURE,
  isFrame,
  meetingSessionToken,
  type MeetingAgentMeetings,
  type MeetingServiceEventsResult,
  type SessionMeetingEvent
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { buildWsHarness } from '../fakes/build-ws.js'
import type { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { FakeOrgStanding, SUSPENDED, SUSPENDED_MESSAGE, UNAVAILABLE } from '../fakes/org-standing.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { systemClock } from '../../src/domain/clock.js'
import type { HttpDeps } from '../../src/http/deps.js'
import type { OrgMemberRole } from '../../src/persistence/ports.js'
import { PgAgentMeetingIntegrationRepo, PgAgentRepo, PgLaunchRepo, PgSessionRepo } from '../../src/persistence/index.js'
import { PgMemberSetRepo } from '../../src/persistence/repositories/member-set.repo.js'
import { PgOrgRepo } from '../../src/persistence/repositories/org.repo.js'
import { PgOrgSessionPolicyRepo } from '../../src/persistence/repositories/org-session-policy.repo.js'
import { PgUserRepo } from '../../src/persistence/repositories/user.repo.js'
import { PgWebchatConversationRepo } from '../../src/persistence/repositories/webchat-conversation.repo.js'
import { ControlSender } from '../../src/orchestrator/outbound.js'
import { MeetingGrants } from '../../src/meeting-service/grants.js'
import { MeetingServiceKeys } from '../../src/meeting-service/keys.js'
import { MeetingEventRelay } from '../../src/meeting-service/event-relay.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const LINK = 'https://meet.google.com/abc-defg-hij'
const SECRET = 'meeting-service-secret-0123456789abcdef'
const CURRENT = [MEETING_SERVICE_FEATURE, MEETING_DIRECT_JOIN_FEATURE]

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
  agentId: string
  route: string
  spokenName?: string
  joinMode?: string
  record: 'audio' | 'screen' | 'none'
  code: string
  state: 'joining' | 'in_call' | 'ended'
}

/** A meeting service that keeps one live bot per organization and code, as the real one does. */
function meetingService() {
  const bots: Bot[] = []
  const service = {
    bots,
    /** What the join answers instead: an old build's 404, a 502, or a refusal. */
    joinAnswer: undefined as (() => Response) | undefined,
    fetch: (async (input: URL | string, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      const bearer = new Headers(init?.headers).get('authorization')!.slice('Bearer '.length)
      const claims = meetingSessionToken.read(bearer)!
      if (path === '/v1/agent/meetings' && init?.method === 'POST') {
        if (service.joinAnswer) return service.joinAnswer()
        expect(claims.scp).toBe('join')
        const asked = JSON.parse(String(init.body)) as { url: string; record?: Bot['record'] }
        const code = new URL(asked.url).pathname.slice(1)
        if (bots.some((b) => b.code === code && b.state !== 'ended'))
          return Response.json({ ok: false, code: 'already_joined', message: 'already in this meeting' })
        const bot: Bot = {
          meetingId: randomUUID(),
          sessionId: claims.ses,
          requesterUserId: claims.usr!,
          agentId: claims.agt,
          route: claims.rte!,
          ...(claims.spn ? { spokenName: claims.spn } : {}),
          joinMode: claims.jm,
          code,
          record: asked.record ?? 'audio',
          state: 'joining'
        }
        bots.push(bot)
        return Response.json({
          ok: true,
          meetingId: bot.meetingId,
          state: 'joining',
          created: true,
          record: bot.record
        })
      }
      const item = (b: Bot) => ({
        meetingId: b.meetingId,
        state: b.state,
        code: b.code,
        createdAt: '2026-12-22T02:00:00.000Z'
      })
      if (path === '/v1/agent/meetings')
        return Response.json({
          meetings: bots
            .filter((b) => b.agentId === claims.agt)
            .map((b) => ({ ...item(b), sessionId: b.sessionId, requesterUserId: b.requesterUserId }))
        } satisfies MeetingAgentMeetings)
      const own = bots.filter((b) => b.sessionId === claims.ses && b.agentId === claims.agt)
      if (path.endsWith('/leave')) {
        const bot = own.find((b) => path.includes(b.meetingId))
        if (!bot) return new Response('', { status: 404 })
        if (bot.state === 'ended') return new Response('', { status: 409 })
        bot.state = 'ended'
        return Response.json({ state: 'ended', reached: true })
      }
      return Response.json({ meeting: own[0] ? item(own[0]) : null })
    }) as typeof fetch
  }
  return service
}

/** One control plane over real rows: the console's routes, the event relay and the daemon socket share its registry. */
async function setup(
  opts: { standing?: FakeOrgStanding; screenRecording?: boolean; agent?: Parameters<typeof seedAgent>[2] } = {}
) {
  const daemonId = await seedDaemon(prisma, randomUUID())
  const agentId = await seedAgent(prisma, randomUUID(), { daemonId, ...opts.agent })
  await new PgAgentMeetingIntegrationRepo(prisma).put(DEFAULT_ORG_ID, agentId, {
    acceptNotice: true,
    userId: null,
    now: new Date()
  })
  const h = buildWsHarness(prisma)
  h.deps.webchatConversation = new PgWebchatConversationRepo(prisma)
  const service = meetingService()
  const grants = new MeetingGrants({
    serviceUrl: 'https://meetings.example.test',
    keys: new MeetingServiceKeys({
      tokenKeyFile: '/var/run/meeting-service/token-key',
      signingRoot: 'meeting-signing-root-0123456789abcdef',
      clock: systemClock,
      read: async () => 'meeting-token-key-0123456789abcdefghijklmn\n'
    }),
    clock: systemClock,
    ...(opts.standing ? { standing: opts.standing } : {}),
    ...(opts.screenRecording ? { screenRecording: true } : {}),
    integration: async (id) => (await new PgAgentMeetingIntegrationRepo(prisma).get(id)) !== null,
    isMember: async (orgId, userId) => (await new PgOrgRepo(prisma).roleOf(orgId, userId)) !== null,
    fetch: service.fetch
  })
  const relay = new MeetingEventRelay({
    readTicket: (route) => grants.readTicket(route),
    sessions: new PgSessionRepo(prisma),
    reservations: new PgWebchatConversationRepo(prisma),
    agents: new PgAgentRepo(prisma),
    placement: h.placement,
    memberSets: new PgMemberSetRepo(prisma),
    daemon: (id) => h.deps.connReg.get(id),
    send: (id, orgId, event) =>
      new ControlSender(h.deps.connReg, new PgLaunchRepo(prisma)).sessionMeetingEvent(id, orgId, event, 1_000),
    clock: systemClock,
    waitMs: 300,
    log: { info: () => undefined, warn: () => undefined }
  })
  const as = (userId: string) => {
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: userId }, h.deps.connReg as never, undefined, {
      meetingJoin: grants.join.bind(grants),
      meetingOutOfCredits: grants.outOfCredits.bind(grants),
      meetingAgentMeetings: grants.agentMeetings.bind(grants),
      meetingScreens: opts.screenRecording === true,
      meetingSessionStatus: grants.sessionStatus.bind(grants),
      meetingLeave: grants.meetingLeave.bind(grants),
      meetingRecording: async (_org: string, meetingId: string) => {
        const bot = service.bots.find((b) => b.meetingId === meetingId)
        return bot
          ? {
              meetingId,
              sessionId: bot.sessionId,
              agentId: bot.agentId,
              state: bot.state,
              requesterUserId: bot.requesterUserId,
              kept: false,
              partial: false,
              files: []
            }
          : null
      },
      meetingEventRelay: relay,
      meetingServiceSecret: async () => SECRET
    } as Partial<HttpDeps>)
    opened.push(app)
    return app.app
  }
  const connect = async (features: string[]) => {
    const token = await h.mintToken(daemonId, { approved: true })
    const { stub } = h.connect()
    stub.inject('auth', { apiKey: token, daemonId, agentVersion: '1.4.0' })
    await stub.expectFrame('auth/ok')
    stub.inject('register', {
      host: 'host-1',
      capabilities: { platforms: ['slack'], runtimes: ['claude'], acp: true, features },
      maxAgents: 4,
      localState: { assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }
    })
    await stub.expectFrame('register/ok')
    return stub
  }
  const join = (userId: string, url = LINK, record?: 'screen' | 'none', allowLookups?: boolean) =>
    as(userId).inject({
      method: 'POST',
      url: `${ORG}/agents/${agentId}/meetings`,
      payload: { url, ...(record ? { record } : {}), ...(allowLookups === undefined ? {} : { allowLookups }) }
    })
  const list = async (userId: string) =>
    (await as(userId).inject({ method: 'GET', url: `${ORG}/agents/${agentId}/meetings` })).json().meetings as Record<
      string,
      unknown
    >[]
  const post = async (bot: Bot, seq: number, kind = 'admitted') => {
    const res = await as(bot.requesterUserId).inject({
      method: 'POST',
      url: MEETING_SERVICE_EVENTS_PATH,
      headers: { authorization: `Bearer ${SECRET}` },
      payload: {
        events: [
          { id: randomUUID(), route: bot.route, meetingId: bot.meetingId, seq, kind, at: '2026-12-22T02:00:10.000Z' }
        ]
      }
    })
    return (res.json() as MeetingServiceEventsResult).results[0]!
  }
  return { h, agentId, daemonId, service, as, connect, join, list, post }
}

/** Answers meeting events as a daemon does; `accept` false is one that is draining. */
function answering(stub: InMemoryDaemonStub, accept: () => boolean = () => true): SessionMeetingEvent[] {
  const seen: SessionMeetingEvent[] = []
  stub.respondTo('session/meeting-event', (req) => {
    const event = req.payload as SessionMeetingEvent
    seen.push(event)
    return {
      type: 'session/meeting-event/result',
      payload: accept()
        ? { eventId: event.eventId, ok: true }
        : { eventId: event.eventId, ok: false, code: 'unavailable' },
      ...(req.orgId ? { orgId: req.orgId } : {})
    }
  })
  return seen
}

const conversations = () => prisma.webchatConversation.findMany({ where: { reservedSessionId: { not: null } } })

describe('POST /agents/:agentId/meetings', () => {
  it('sends no bot while the plan leaves meetings out', async () => {
    const s = await setup()
    await s.connect(CURRENT)
    await new PgOrgSessionPolicyRepo(prisma).apply(DEFAULT_ORG_ID, {
      revision: 1,
      monthlySessionLimit: null,
      historyRetentionDays: null,
      enforce: false,
      features: ['email']
    })
    const res = await s.join(await makeUser('dana'))
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ code: 'FEATURE_NOT_INCLUDED', details: { feature: 'meetings' } })
    expect(s.service.bots).toEqual([])
    expect(await conversations()).toEqual([])
  })

  it('sends the bot at the click, and only its sender sees the meeting until the conversation exists', async () => {
    const s = await setup()
    await s.connect(CURRENT)
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin')]
    const res = await s.join(dana)
    expect(res.statusCode).toBe(201)
    const bot = s.service.bots[0]!
    expect(res.json()).toEqual({
      meetingId: bot.meetingId,
      sessionId: bot.sessionId,
      state: 'joining',
      record: 'audio'
    })
    expect(bot.requesterUserId).toBe(dana)
    // The conversation is the sender's, fixed with the session id; the link is nowhere in it.
    const [row] = await conversations()
    expect(row).toMatchObject({
      agentId: s.agentId,
      userId: dana,
      reservedSessionId: bot.sessionId,
      currentSessionRev: 0
    })
    expect(JSON.stringify(row)).not.toContain('meet.google')

    expect(await s.list(dana)).toEqual([
      expect.objectContaining({ meetingId: bot.meetingId, sessionPending: true, canLeave: true })
    ])
    expect(await s.list(erin)).toEqual([])
    const status = `${ORG}/sessions/${bot.sessionId}/meeting`
    expect((await s.as(dana).inject({ method: 'GET', url: status })).json().meeting.state).toBe('joining')
    expect((await s.as(erin).inject({ method: 'GET', url: status })).statusCode).toBe(404)
    // The recording still asks for a session the caller can view.
    const recording = `${ORG}/meetings/${bot.meetingId}/recording`
    expect((await s.as(dana).inject({ method: 'GET', url: recording })).statusCode).toBe(404)
  })

  it('names what the agent is asked by only while a daemon that can answer is here (§8.5)', async () => {
    const s = await setup({ agent: { name: 'test-cloud-4' } })
    const dana = await makeUser('dana')
    await s.join(dana)
    await s.connect([...CURRENT, MEETING_IN_CALL_FEATURE])
    await s.join(dana, 'https://meet.google.com/xyz-abcd-efg')
    expect(s.service.bots.map((b) => b.spokenName)).toEqual([undefined, 'test-cloud-4'])
  })

  it('ends the call before the conversation exists, for its sender alone', async () => {
    const s = await setup()
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin')]
    await s.join(dana)
    const bot = s.service.bots[0]!
    const url = `${ORG}/sessions/${bot.sessionId}/meetings/${bot.meetingId}/leave`
    expect((await s.as(erin).inject({ method: 'POST', url })).statusCode).toBe(404)
    expect(bot.state).toBe('joining')
    const left = await s.as(dana).inject({ method: 'POST', url })
    expect(left.statusCode).toBe(200)
    expect(left.json()).toEqual({ state: 'ended', reached: true })
    expect((await s.list(dana))[0]).toMatchObject({ state: 'ended', sessionPending: true })
    expect((await s.list(dana))[0]).not.toHaveProperty('canLeave')
    expect((await s.as(dana).inject({ method: 'POST', url })).statusCode).toBe(409)
  })

  it('sends one bot for two clicks and for two people, and keeps no conversation for the refused ones', async () => {
    const s = await setup()
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin')]
    const both = await Promise.all([s.join(dana), s.join(dana)])
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409])
    const other = await s.join(erin)
    expect(other.statusCode).toBe(409)
    expect(other.json()).toMatchObject({ code: 'MEETING_ALREADY_JOINED' })
    expect(s.service.bots).toHaveLength(1)
    expect((await conversations()).map((c) => [c.userId, c.reservedSessionId])).toEqual([
      [dana, s.service.bots[0]!.sessionId]
    ])
  })

  it('refuses a person who may not use the agent, a link that is not Meet, and a paused or unplaced agent', async () => {
    const dana = await makeUser('dana')
    const owner = await makeUser('owner')
    const hidden = await setup({ agent: { visibility: 'restricted', createdByUserId: owner, sharedWith: [owner] } })
    expect((await hidden.join(dana)).statusCode).toBe(404)
    const s = await setup()
    const bad = await s.join(dana, 'https://example.test/abc-defg-hij')
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toMatchObject({ code: 'MEETING_LINK_INVALID' })
    expect(bad.body).not.toContain('example.test')
    await prisma.agent.update({ where: { id: s.agentId }, data: { runtimeOverrides: { pause: true } } })
    expect((await s.join(dana)).json()).toMatchObject({ statusCode: 409, code: 'AGENT_PAUSED' })
    const nowhere = await setup({ agent: { daemonId: undefined } })
    await prisma.agent.update({ where: { id: nowhere.agentId }, data: { daemonId: null, setId: null } })
    expect((await nowhere.join(dana)).json()).toMatchObject({ statusCode: 409, code: 'NO_DAEMON' })
    await new PgAgentMeetingIntegrationRepo(prisma).remove(DEFAULT_ORG_ID, s.agentId)
    await prisma.agent.update({ where: { id: s.agentId }, data: { runtimeOverrides: {} } })
    expect((await s.join(dana)).json()).toMatchObject({ statusCode: 409, code: 'MEETING_INTEGRATION_MISSING' })
    expect([...hidden.service.bots, ...s.service.bots, ...nowhere.service.bots]).toEqual([])
    expect(await conversations()).toEqual([])
  })

  it('refuses someone signed in who is not a member of the organization, and sends no bot (§3.2)', async () => {
    const s = await setup()
    const email = `visitor-${randomUUID()}@example.test`
    const { userId } = await new PgUserRepo(prisma).provisionOidcUser({
      oidcSubject: email,
      email,
      emailVerified: true
    })
    await prisma.membership.deleteMany({ where: { orgId: DEFAULT_ORG_ID, userId } })
    expect((await s.join(userId)).statusCode).toBeGreaterThanOrEqual(400)
    expect(s.service.bots).toEqual([])
    expect(await conversations()).toEqual([])
  })

  it('refuses a suspended organization in the key server’s words, and lets the join through without an answer (§9.1)', async () => {
    const standing = new FakeOrgStanding(SUSPENDED)
    const s = await setup({ standing })
    const dana = await makeUser('dana')
    const poor = await s.join(dana)
    expect(poor.statusCode).toBe(402)
    expect(poor.json()).toMatchObject({ code: 'ORG_SUSPENDED', message: SUSPENDED_MESSAGE })
    expect(s.service.bots).toEqual([])
    expect(await conversations()).toEqual([])
    standing.verdict = UNAVAILABLE
    expect((await s.join(dana)).statusCode).toBe(201)
    expect(s.service.bots).toHaveLength(1)
  })

  it('says beside the list that joins are refused for want of credits, and only then (§14)', async () => {
    const standing = new FakeOrgStanding({
      allowed: false,
      reason: 'suspended',
      status: 402,
      message: '[ERR:out_of_credits] Add credits to continue.'
    })
    const s = await setup({ standing })
    const dana = await makeUser('dana')
    const read = async () =>
      (await s.as(dana).inject({ method: 'GET', url: `${ORG}/agents/${s.agentId}/meetings` })).json()
    expect(await read()).toEqual({ meetings: [], outOfCredits: true })
    standing.verdict = UNAVAILABLE
    expect(await read()).toEqual({ meetings: [] })
  })

  it('transcribes only for an agent whose daemon knows it and is here, and says what is kept (§7.5)', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const read = async () =>
      (await s.as(dana).inject({ method: 'GET', url: `${ORG}/agents/${s.agentId}/meetings` })).json()
    const refused = { statusCode: 409, code: 'MEETING_TRANSCRIBE_ONLY_UNAVAILABLE' }
    expect((await s.join(dana, LINK, 'none')).json()).toMatchObject(refused)
    expect(await read()).not.toHaveProperty('transcribeOnly')
    expect(s.service.bots).toEqual([])
    expect(await conversations()).toEqual([])
    await s.connect([...CURRENT, MEETING_TRANSCRIBE_ONLY_FEATURE])
    expect(await read()).toMatchObject({ transcribeOnly: true })
    const res = await s.join(dana, LINK, 'none')
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ record: 'none' })
    expect(s.service.bots[0]).toMatchObject({ record: 'none' })
  })

  it('offers internal lookups while a daemon that can do them is here, and tells it what the sender chose (§8.5)', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const read = async () =>
      (await s.as(dana).inject({ method: 'GET', url: `${ORG}/agents/${s.agentId}/meetings` })).json()
    expect(await read()).not.toHaveProperty('lookups')
    const seen = answering(await s.connect([...CURRENT, MEETING_LOOKUPS_FEATURE]))
    expect(await read()).toMatchObject({ lookups: true })
    await s.join(dana, LINK, undefined, true)
    await s.join(dana, 'https://meet.google.com/xyz-abcd-efg')
    for (const bot of s.service.bots) expect((await s.post(bot, 1)).status).toBe('delivered')
    expect(seen.map((event) => event.lookups)).toEqual([true, undefined])
  })

  it('asks who hosts while a daemon that goes by it is here, and tells it what the sender said (§8.5)', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const read = async () =>
      (await s.as(dana).inject({ method: 'GET', url: `${ORG}/agents/${s.agentId}/meetings` })).json()
    expect(await read()).not.toHaveProperty('hosted')
    const seen = answering(await s.connect([...CURRENT, MEETING_SESSION_FEATURE]))
    expect(await read()).toMatchObject({ hosted: true })
    const post = (payload: object) =>
      s.as(dana).inject({ method: 'POST', url: `${ORG}/agents/${s.agentId}/meetings`, payload })
    expect((await post({ url: LINK, hosted: 'ours' })).statusCode).toBe(201)
    expect((await post({ url: 'https://meet.google.com/xyz-abcd-efg' })).statusCode).toBe(201)
    expect((await post({ url: 'https://meet.google.com/xyz-abcd-efh', hosted: 'unknown' })).statusCode).toBe(400)
    for (const bot of s.service.bots) expect((await s.post(bot, 1)).status).toBe('delivered')
    expect(seen.map((event) => event.hosted)).toEqual(['ours', undefined])
  })

  it('joins as a guest only for the meeting that asked for it', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const post = (payload: object) =>
      s.as(dana).inject({ method: 'POST', url: `${ORG}/agents/${s.agentId}/meetings`, payload })
    expect((await post({ url: LINK, joinMode: 'anonymous' })).statusCode).toBe(201)
    expect((await post({ url: 'https://meet.google.com/xyz-abcd-efg' })).statusCode).toBe(201)
    expect(s.service.bots.map((bot) => bot.joinMode)).toEqual(['anonymous', 'account'])
    expect((await post({ url: LINK, joinMode: 'someone' })).statusCode).toBe(400)
  })

  it('records shared screens only where a join may ask for them, and says so in the list (§7.6)', async () => {
    const off = await setup()
    const dana = await makeUser('dana')
    const read = async (s: Awaited<ReturnType<typeof setup>>) =>
      (await s.as(dana).inject({ method: 'GET', url: `${ORG}/agents/${s.agentId}/meetings` })).json()
    expect(await read(off)).not.toHaveProperty('screens')
    expect((await off.join(dana, LINK, 'screen')).json()).toMatchObject({
      statusCode: 409,
      code: 'MEETING_SCREENS_UNAVAILABLE'
    })
    expect(off.service.bots).toEqual([])
    expect(await conversations()).toEqual([])
    const on = await setup({ screenRecording: true })
    expect(await read(on)).toMatchObject({ screens: true })
    const res = await on.join(dana, LINK, 'screen')
    expect([res.statusCode, res.json().record]).toEqual([201, 'screen'])
    expect(on.service.bots[0]).toMatchObject({ record: 'screen' })
  })

  it('passes each refusal of the service on, and keeps the conversation only while the outcome is unknown', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    const refuse = (code: string) => () => Response.json({ ok: false, code, message: code })
    for (const [answer, status, code] of [
      [refuse('busy'), 409, 'MEETING_BUSY'],
      [refuse('no_account'), 409, 'MEETING_NO_ACCOUNT'],
      // A meeting service from before this route.
      [() => new Response('', { status: 404 }), 503, undefined]
    ] as const) {
      s.service.joinAnswer = answer
      const res = await s.join(dana)
      expect([res.statusCode, res.json().code]).toEqual([status, code])
      expect(await conversations()).toEqual([])
    }
    s.service.joinAnswer = () => new Response('', { status: 502 })
    expect((await s.join(dana)).statusCode).toBe(503)
    expect(await conversations()).toHaveLength(1)
  })

  it('refuses while a daemon too old for it is here, and joins while the daemon is away', async () => {
    const s = await setup()
    const dana = await makeUser('dana')
    await s.connect([MEETING_SERVICE_FEATURE])
    expect((await s.join(dana)).json()).toMatchObject({ statusCode: 409, code: 'DAEMON_FEATURE_MISSING' })
    expect(s.service.bots).toEqual([])
    const away = await setup()
    expect((await away.join(dana)).statusCode).toBe(201)
  })

  it('is absent on a deployment without the meeting service', async () => {
    const s = await setup()
    const app = buildHttpApp(prisma, { DEFAULT_OWNER_ID: await makeUser('dana') })
    opened.push(app)
    const res = await app.app.inject({
      method: 'POST',
      url: `${ORG}/agents/${s.agentId}/meetings`,
      payload: { url: LINK }
    })
    expect(res.json()).toMatchObject({ statusCode: 404, code: 'MEETINGS_NOT_ENABLED' })
  })
})

describe("a console join's conversation", () => {
  it('opens from the first event once the daemon is back, under the id fixed at the click', async () => {
    const s = await setup()
    const [dana, erin] = [await makeUser('dana'), await makeUser('erin')]
    await s.join(dana)
    const bot = s.service.bots[0]!
    const [reserved] = await conversations()
    // Offline at the click, then back too old, then draining, then able.
    expect(await s.post(bot, 1)).toMatchObject({ status: 'retry' })
    const old = await s.connect([MEETING_SERVICE_FEATURE])
    expect(await s.post(bot, 1)).toMatchObject({ status: 'retry' })
    expect(old.sent.some((f) => f.type === 'session/meeting-event')).toBe(false)
    let draining = true
    const stub = await s.connect(CURRENT)
    const seen = answering(stub, () => !draining)
    expect(await s.post(bot, 1)).toMatchObject({ status: 'retry' })
    draining = false
    expect(await s.post(bot, 1)).toMatchObject({ status: 'delivered' })
    expect(seen.at(-1)).toMatchObject({
      sessionId: bot.sessionId,
      conversationId: reserved!.id,
      requesterUserId: dana,
      kind: 'admitted'
    })

    // The daemon reports the session it opened, and what it spent.
    stub.inject('event/session', {
      sessionId: bot.sessionId,
      agentId: s.agentId,
      phase: 'start',
      platform: 'webchat',
      channel: reserved!.id,
      thread: `webchat:${reserved!.id}`,
      ts: new Date().toISOString()
    })
    stub.inject('usage/report', {
      sessionId: bot.sessionId,
      agentId: s.agentId,
      platform: 'webchat',
      lastActivityAt: new Date().toISOString(),
      usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200, costAmount: 0.02 }
    })
    await vi.waitFor(async () => {
      expect(await prisma.sessionMeta.findUnique({ where: { id: bot.sessionId } })).toMatchObject({
        agentId: s.agentId,
        ownerIdentity: `user:${dana}`,
        visibility: 'private'
      })
      expect(
        await prisma.sessionUsage.findUnique({
          where: { agentId_sessionId: { agentId: s.agentId, sessionId: bot.sessionId } }
        })
      ).toMatchObject({ totalTokens: 1200 })
      expect((await conversations())[0]).toMatchObject({ currentSessionId: bot.sessionId, currentSessionRev: 1 })
    })
    expect(stub.sent.filter((f) => isFrame('error')(f))).toEqual([])

    // From here the session's own rules decide who sees the meeting and its recording.
    const [row] = await s.list(dana)
    expect(row).toMatchObject({ meetingId: bot.meetingId, canLeave: true })
    expect(row).not.toHaveProperty('sessionPending')
    expect(await s.list(erin)).toEqual([])
    const recording = `${ORG}/meetings/${bot.meetingId}/recording`
    const read = await s.as(dana).inject({ method: 'GET', url: recording })
    expect([read.statusCode, read.json().sessionId]).toEqual([200, bot.sessionId])
    expect((await s.as(erin).inject({ method: 'GET', url: recording })).statusCode).toBe(404)
    // A later event finds the session by its row and names no conversation.
    expect(await s.post(bot, 2, 'ended')).toMatchObject({ status: 'delivered' })
    expect(seen.at(-1)).not.toHaveProperty('conversationId')

    // Deleting the conversation ends it for good: nothing is shown and no event opens it again.
    await prisma.sessionMeta.delete({ where: { id: bot.sessionId } })
    expect(await s.list(dana)).toEqual([])
    expect(await s.post(bot, 3, 'ready')).toMatchObject({ status: 'rejected', code: 'session_gone' })
  })
})
