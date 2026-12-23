// The meeting service's grant and event relay over real Postgres and a daemon connection (google-meeting-service.md §9.1, §9.3).
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  MEETING_SERVICE_EVENTS_PATH,
  MEETING_IN_CALL_FEATURE,
  MEETING_NOTICE_VERSION,
  MEETING_SERVICE_FEATURE,
  isFrame,
  meetingSessionToken,
  meetingTokenKeyId,
  type MeetingGrantResult,
  type MeetingServiceEventsResult,
  type RegisterOk
} from '@agentconnect.md/protocol'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID } from '../../prisma/seed.js'
import { buildWsHarness, type WsHarness } from '../fakes/build-ws.js'
import type { InMemoryDaemonStub } from '../fakes/daemon-stub.js'
import { buildHttpApp } from '../fakes/build-http.js'
import { FakeOrgStanding, SUSPENDED, SUSPENDED_MESSAGE, UNAVAILABLE } from '../fakes/org-standing.js'
import { seedAgent, seedSessionMeta } from '../fixtures/seed.js'
import { systemClock } from '../../src/domain/clock.js'
import { PgAgentRepo, PgLaunchRepo, PgAgentMeetingIntegrationRepo, PgSessionRepo } from '../../src/persistence/index.js'
import { PgMemberSetRepo } from '../../src/persistence/repositories/member-set.repo.js'
import { PgWebchatConversationRepo } from '../../src/persistence/repositories/webchat-conversation.repo.js'
import { ControlSender } from '../../src/orchestrator/outbound.js'
import { MeetingGrants } from '../../src/meeting-service/grants.js'
import { MeetingServiceKeys } from '../../src/meeting-service/keys.js'
import { MeetingEventRelay } from '../../src/meeting-service/event-relay.js'

const DAEMON = 'dddddddd-dddd-4ddd-8ddd-00000000e001'
const OTHER_DAEMON = 'dddddddd-dddd-4ddd-8ddd-00000000e002'
const AGENT = 'a1a1a1a1-a1a1-4a1a-8a1a-00000000e001'
const OFF_AGENT = 'a1a1a1a1-a1a1-4a1a-8a1a-00000000e002'
const OTHER_AGENT = 'a1a1a1a1-a1a1-4a1a-8a1a-00000000e003'
const SESSION = 'acp-session-e001'
const MEETING = '7d3e1f2a-4b5c-4d6e-8f70-1a2b3c4d5e6f'
const TOKEN_KEY = 'meeting-token-key-0123456789abcdefghijklmn'
const SECRET = 'meeting-service-secret-0123456789abcdef'
const SERVICE_URL = 'https://meetings.example.test'
// The path the service posts to, so a route moved under another prefix fails here.
const EVENTS = MEETING_SERVICE_EVENTS_PATH
const PROJECTED = 'eyJhbGciOiJSUzI1NiJ9.scheduler.sig'
const MEETING_API_SA = 'example-meeting-api'
const integrations = () => new PgAgentMeetingIntegrationRepo(prisma)

function harness(standing?: FakeOrgStanding): WsHarness & { grants: MeetingGrants } {
  const h = buildWsHarness(prisma)
  const grants = new MeetingGrants({
    serviceUrl: SERVICE_URL,
    keys: new MeetingServiceKeys({
      tokenKeyFile: '/var/run/meeting-service/token-key',
      signingRoot: 'meeting-signing-root-0123456789abcdef',
      clock: h.clock,
      read: async () => `${TOKEN_KEY}\n`
    }),
    clock: h.clock,
    ...(standing ? { standing } : {}),
    isMember: async (_orgId, userId) => userId === 'user-1',
    integration: (agentId) => integrations().get(agentId)
  })
  h.deps.meetingGrants = grants
  return Object.assign(h, { grants })
}

async function connect(h: WsHarness, daemonId: string, features: string[]) {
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
  const ok = await stub.expectFrame('register/ok')
  if (!isFrame('register/ok')(ok)) throw new Error('expected register/ok')
  return { stub, ok: ok.payload as RegisterOk }
}

async function grant(stub: InMemoryDaemonStub, payload: Record<string, unknown>): Promise<MeetingGrantResult> {
  const id = stub.inject('meeting/grant', payload, { orgId: DEFAULT_ORG_ID })
  await stub.settled()
  const reply = stub.sent.find((frame) => frame.corr === id)
  if (!reply || !isFrame('meeting/grant/result')(reply)) throw new Error(`no grant result: ${reply?.type}`)
  return reply.payload
}

async function seed(): Promise<void> {
  await prisma.daemon.createMany({
    data: [DAEMON, OTHER_DAEMON].map((id) => ({
      id,
      orgId: DEFAULT_ORG_ID,
      sessionEpoch: 1n,
      routingEpoch: 1n,
      maxAgents: 4,
      status: 'ready' as const,
      approvalStatus: 'approved' as const
    }))
  })
  await seedAgent(prisma, AGENT, { daemonId: DAEMON, name: 'notes-helper' })
  await seedAgent(prisma, OFF_AGENT, { daemonId: DAEMON })
  await seedAgent(prisma, OTHER_AGENT, { daemonId: OTHER_DAEMON })
  for (const agentId of [AGENT, OTHER_AGENT])
    await integrations().put(DEFAULT_ORG_ID, agentId, {
      noticeVersion: MEETING_NOTICE_VERSION,
      userId: null,
      now: new Date()
    })
}

const join = { agentId: AGENT, sessionId: SESSION, scope: 'join', requesterUserId: 'user-1' }

describe('meeting/grant', () => {
  it('advertises meeting-service-v1 only when the service is configured', async () => {
    await seed()
    expect((await connect(harness(), DAEMON, [MEETING_SERVICE_FEATURE])).ok.serverFeatures).toContain(
      MEETING_SERVICE_FEATURE
    )
    expect((await connect(buildWsHarness(prisma), DAEMON, [])).ok.serverFeatures).not.toContain(MEETING_SERVICE_FEATURE)
  })

  it('signs a join token for a daemon serving the agent, with a ticket routing back to its session', async () => {
    await seed()
    const h = harness()
    const { stub } = await connect(h, DAEMON, [MEETING_SERVICE_FEATURE])
    const result = await grant(stub, join)
    if (!result.ok) throw new Error(result.message)
    expect(result.serviceUrl).toBe(SERVICE_URL)
    const key = Buffer.from(TOKEN_KEY)
    const claims = meetingSessionToken.verify(
      result.token,
      (kid) => (kid === meetingTokenKeyId(key) ? key : undefined),
      h.clock.now()
    )
    expect(claims).toMatchObject({
      scp: 'join',
      org: DEFAULT_ORG_ID,
      agt: AGENT,
      ses: SESSION,
      dmn: DAEMON,
      usr: 'user-1',
      agn: 'notes-helper'
    })
    expect(h.grants.readTicket(claims!.rte!)).toMatchObject({ ses: SESSION, usr: 'user-1', agt: AGENT })
    expect(claims).not.toHaveProperty('spn')
    const use = await grant(stub, { agentId: AGENT, sessionId: SESSION, scope: 'use' })
    expect(use.ok && meetingSessionToken.read(use.token)).toMatchObject({ scp: 'use', ses: SESSION })
  })

  it('says what to listen for only toward a daemon that answers in the call (§8.5)', async () => {
    await seed()
    const { stub } = await connect(harness(), DAEMON, [MEETING_SERVICE_FEATURE, MEETING_IN_CALL_FEATURE])
    const result = await grant(stub, join)
    expect(result.ok && meetingSessionToken.read(result.token)).toMatchObject({ spn: 'notes-helper' })
  })

  it('refuses another daemon’s agent, a deleted agent, the integration off and a turn with no person', async () => {
    await seed()
    const { stub } = await connect(harness(), DAEMON, [MEETING_SERVICE_FEATURE])
    expect(await grant(stub, { ...join, agentId: OTHER_AGENT })).toMatchObject({ ok: false, code: 'unavailable' })
    expect(await grant(stub, { ...join, agentId: randomUUID() })).toMatchObject({ ok: false, code: 'not_enabled' })
    expect(await grant(stub, { ...join, agentId: OFF_AGENT })).toMatchObject({ ok: false, code: 'not_enabled' })
    // A use grant asks only that the daemon serves the agent, so a session keeps its meetings after a switch-off.
    expect(await grant(stub, { agentId: OFF_AGENT, sessionId: SESSION, scope: 'use' })).toMatchObject({ ok: true })
    const { requesterUserId: _person, ...nobody } = join
    expect(await grant(stub, nobody)).toMatchObject({ ok: false, code: 'no_requester' })
  })

  it('refuses a suspended organization in the key server’s words and fails closed without an answer', async () => {
    await seed()
    const standing = new FakeOrgStanding(SUSPENDED)
    const { stub } = await connect(harness(standing), DAEMON, [MEETING_SERVICE_FEATURE])
    expect(await grant(stub, join)).toEqual({ ok: false, code: 'org_suspended', message: SUSPENDED_MESSAGE })
    standing.verdict = UNAVAILABLE
    expect(await grant(stub, join)).toMatchObject({ ok: false, code: 'standing_unavailable' })
    standing.verdict = { allowed: true }
    expect(await grant(stub, join)).toMatchObject({ ok: true })
    expect(standing.asked).toEqual([DEFAULT_ORG_ID, DEFAULT_ORG_ID, DEFAULT_ORG_ID])
  })

  it("refuses a join once the agent's integration is removed, keeps use grants, and carries the join mode", async () => {
    await seed()
    const { stub } = await connect(harness(), DAEMON, [MEETING_SERVICE_FEATURE])
    await integrations().put(DEFAULT_ORG_ID, AGENT, {
      joinMode: 'anonymous',
      userId: null,
      now: new Date()
    })
    const granted = await grant(stub, join)
    if (!granted.ok) throw new Error(granted.message)
    expect(meetingSessionToken.read(granted.token)).toMatchObject({ jm: 'anonymous' })
    await integrations().remove(DEFAULT_ORG_ID, AGENT)
    expect(await grant(stub, join)).toMatchObject({ ok: false, code: 'not_enabled' })
    expect(await grant(stub, { agentId: AGENT, sessionId: SESSION, scope: 'use' })).toMatchObject({ ok: true })
  })

  it('answers not_enabled on a deployment without the service', async () => {
    await seed()
    const { stub } = await connect(buildWsHarness(prisma), DAEMON, [MEETING_SERVICE_FEATURE])
    expect(await grant(stub, join)).toMatchObject({ ok: false, code: 'not_enabled' })
  })
})

describe('POST /internal/meeting-service/events', () => {
  async function relayApp(
    h: ReturnType<typeof harness>,
    config: { secret?: boolean; cluster?: boolean } = { secret: true }
  ) {
    const relay = new MeetingEventRelay({
      readTicket: (route) => h.grants.readTicket(route),
      sessions: new PgSessionRepo(prisma),
      reservations: new PgWebchatConversationRepo(prisma),
      agents: new PgAgentRepo(prisma),
      placement: h.placement,
      memberSets: new PgMemberSetRepo(prisma),
      daemon: (daemonId) => h.deps.connReg.get(daemonId),
      send: (daemonId, orgId, event) =>
        new ControlSender(h.deps.connReg, new PgLaunchRepo(prisma)).sessionMeetingEvent(daemonId, orgId, event, 1_000),
      clock: systemClock,
      waitMs: 300,
      log: { info: () => undefined, warn: () => undefined }
    })
    // A stand-in for the in-cluster review: accepts one token as the scheduler's pod, and only for its account.
    const cluster = {
      verify: async (token: string, serviceAccount: string) =>
        token === PROJECTED && serviceAccount === MEETING_API_SA ? { podUid: randomUUID() } : null
    }
    return buildHttpApp(
      prisma,
      config.cluster ? { MEETING_SERVICE_SERVICE_ACCOUNT: MEETING_API_SA } : {},
      undefined,
      undefined,
      {
        meetingEventRelay: relay,
        clusterWorkloadIdentity: cluster,
        ...(config.secret ? { meetingServiceSecret: async () => SECRET } : {})
      }
    )
  }

  async function ticket(h: ReturnType<typeof harness>, stub: InMemoryDaemonStub): Promise<string> {
    const result = await grant(stub, join)
    if (!result.ok) throw new Error(result.message)
    return meetingSessionToken.read(result.token)!.rte!
  }

  const event = (route: string, seq: number, kind = 'admitted') => ({
    id: randomUUID(),
    route,
    meetingId: MEETING,
    seq,
    kind,
    at: new Date().toISOString()
  })

  it('is not registered without a credential, and admits only the secret or the scheduler’s projected token', async () => {
    await seed()
    const h = harness()
    const none = await relayApp(h, {})
    try {
      expect((await none.app.inject({ method: 'POST', url: EVENTS, payload: { events: [] } })).statusCode).toBe(404)
    } finally {
      await none.close()
    }
    const { app, close } = await relayApp(h)
    try {
      const wrong = await app.inject({
        method: 'POST',
        url: EVENTS,
        headers: { authorization: `Bearer ${SECRET}x` },
        payload: { events: [event('amrt1.x.y', 1)] }
      })
      expect(wrong.statusCode).toBe(401)
      const projected = await app.inject({
        method: 'POST',
        url: EVENTS,
        headers: { authorization: `Bearer ${PROJECTED}` },
        payload: { events: [event('amrt1.x.y', 1)] }
      })
      expect(projected.statusCode).toBe(401)
    } finally {
      await close()
    }
    const reviewed = await relayApp(h, { cluster: true })
    try {
      const res = await reviewed.app.inject({
        method: 'POST',
        url: EVENTS,
        headers: { authorization: `Bearer ${PROJECTED}` },
        payload: { events: [event('amrt1.x.y', 1)] }
      })
      expect(res.statusCode).toBe(200)
      expect((res.json() as MeetingServiceEventsResult).results).toEqual([
        expect.objectContaining({ status: 'rejected', code: 'bad_route' })
      ])
    } finally {
      await reviewed.close()
    }
  })

  it('relays to the daemon holding the session from the ticket alone, and answers per event', async () => {
    await seed()
    await seedSessionMeta(prisma, SESSION, AGENT, { daemonId: DAEMON })
    const h = harness()
    const { stub } = await connect(h, DAEMON, [MEETING_SERVICE_FEATURE])
    stub.respondTo('session/meeting-event', (req) => {
      const payload = req.payload as { eventId: string; seq: number }
      return {
        type: 'session/meeting-event/result',
        payload:
          payload.seq === 3
            ? { eventId: payload.eventId, ok: false, code: 'session_gone' }
            : { eventId: payload.eventId, ok: true },
        ...(req.orgId ? { orgId: req.orgId } : {})
      }
    })
    const route = await ticket(h, stub)
    const { app, close } = await relayApp(h)
    try {
      const admitted = event(route, 1)
      const ended = event(route, 2, 'ended')
      const forged = event(`${route.slice(0, -4)}AAAA`, 1)
      const res = await app.inject({
        method: 'POST',
        url: EVENTS,
        headers: { authorization: `Bearer ${SECRET}` },
        payload: { events: [ended, forged, admitted] }
      })
      expect(res.statusCode).toBe(200)
      expect((res.json() as MeetingServiceEventsResult).results).toEqual([
        { id: ended.id, status: 'delivered' },
        { id: forged.id, status: 'rejected', code: 'bad_route' },
        { id: admitted.id, status: 'delivered' }
      ])
      const frames = stub.sent.filter((frame) => frame.type === 'session/meeting-event')
      expect(frames.map((frame) => frame.payload)).toEqual([
        expect.objectContaining({
          eventId: admitted.id,
          seq: 1,
          sessionId: SESSION,
          agentId: AGENT,
          requesterUserId: 'user-1'
        }),
        expect.objectContaining({ eventId: ended.id, seq: 2, kind: 'ended' })
      ])
      const gone = event(route, 3, 'ready')
      const again = await app.inject({
        method: 'POST',
        url: EVENTS,
        headers: { authorization: `Bearer ${SECRET}` },
        payload: { events: [gone] }
      })
      expect((again.json() as MeetingServiceEventsResult).results).toEqual([
        { id: gone.id, status: 'rejected', code: 'session_gone' }
      ])
    } finally {
      await close()
    }
  })

  it('answers retry while the holder is silent or does not read the frame, and session_gone for a purged session', async () => {
    await seed()
    await seedSessionMeta(prisma, SESSION, AGENT, { daemonId: DAEMON })
    const h = harness()
    const { stub } = await connect(h, DAEMON, [MEETING_SERVICE_FEATURE])
    const route = await ticket(h, stub)
    const { app, close } = await relayApp(h)
    const post = async (events: unknown[]) =>
      (
        (
          await app.inject({
            method: 'POST',
            url: EVENTS,
            headers: { authorization: `Bearer ${SECRET}` },
            payload: { events }
          })
        ).json() as MeetingServiceEventsResult
      ).results
    try {
      const silent = event(route, 1)
      expect(await post([silent])).toEqual([{ id: silent.id, status: 'retry' }])
      const older = await connect(h, DAEMON, [])
      const unread = event(route, 1)
      expect(await post([unread])).toEqual([{ id: unread.id, status: 'retry' }])
      expect(older.stub.sent.some((frame) => frame.type === 'session/meeting-event')).toBe(false)
      await prisma.sessionMeta.update({ where: { id: SESSION }, data: { contentPurgedAt: new Date() } })
      const gone = event(route, 2)
      expect(await post([gone])).toEqual([{ id: gone.id, status: 'rejected', code: 'session_gone' }])
      // With no row the holder is asked, and its session_gone is retried rather than trusted.
      await prisma.sessionMeta.delete({ where: { id: SESSION } })
      const reader = await connect(h, DAEMON, [MEETING_SERVICE_FEATURE])
      reader.stub.respondTo('session/meeting-event', (req) => ({
        type: 'session/meeting-event/result',
        payload: { eventId: (req.payload as { eventId: string }).eventId, ok: false, code: 'session_gone' },
        ...(req.orgId ? { orgId: req.orgId } : {})
      }))
      const early = event(route, 2)
      expect(await post([early])).toEqual([{ id: early.id, status: 'retry' }])
      expect(reader.stub.sent.some((frame) => frame.type === 'session/meeting-event')).toBe(true)
    } finally {
      await close()
    }
  })
})
