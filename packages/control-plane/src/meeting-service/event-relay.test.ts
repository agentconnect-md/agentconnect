import { describe, expect, it } from 'vitest'
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_IN_CALL_FEATURE,
  MEETING_SESSION_FEATURE,
  MEETING_SERVICE_FEATURE,
  type MeetingRouteTicketClaims,
  type SessionMeetingEvent,
  type SessionMeetingEventResult
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { AgentRecord, SessionMetaRecord, WebchatSessionReservation } from '../persistence/ports.js'
import { MeetingEventRelay, type MeetingEventRelayDeps } from './event-relay.js'

const ORG = 'org-1'
const AGENT = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const DAEMON = '4c1a7e2b-9d3f-4a6b-8e5c-7f2d1b0a9c33'
const MEETING = '7d3e1f2a-4b5c-4d6e-8f70-1a2b3c4d5e6f'
const TICKET = '11111111-2222-4333-8444-555555555555'

const claims: MeetingRouteTicketClaims = {
  tid: TICKET,
  org: ORG,
  agt: AGENT,
  ses: 'session-1',
  usr: 'user-1',
  iat: 0,
  exp: 1
}

const event = (n: number, route = 'good', kind: 'admitted' | 'ended' | 'ready' | 'speech' = 'admitted') => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  route,
  meetingId: MEETING,
  seq: n,
  kind,
  at: '2026-12-17T10:00:00.000Z'
})

// A clock whose timers fire only when the test says so.
function manualClock() {
  const timers = new Map<number, () => void>()
  let next = 1
  const clock: Clock = {
    now: () => 0,
    setTimeout: (fn) => {
      const id = next++
      timers.set(id, fn)
      return id as never
    },
    clearTimeout: (id) => void timers.delete(id as unknown as number)
  }
  return { clock, fire: () => [...timers.values()].forEach((fn) => fn()) }
}

function build(overrides: Partial<MeetingEventRelayDeps> = {}) {
  const sent: SessionMeetingEvent[] = []
  let answer: (req: SessionMeetingEvent) => Promise<SessionMeetingEventResult> = async (req) => ({
    eventId: req.eventId,
    ok: true
  })
  const session = {
    id: 'session-1',
    orgId: ORG,
    agentId: AGENT,
    daemonId: DAEMON,
    contentPurgedAt: null
  } as unknown as SessionMetaRecord
  const deps: MeetingEventRelayDeps = {
    readTicket: (route) => (route === 'good' ? claims : null),
    sessions: { getUnscoped: async (id) => (id === 'session-1' ? session : null) },
    reservations: { reservations: async () => [] },
    agents: { getUnscoped: async () => ({ id: AGENT, orgId: ORG }) as unknown as AgentRecord },
    placement: { dispatchDaemon: async () => DAEMON as never },
    memberSets: { sharedStoreMemberIdsOf: async () => [] },
    daemon: () => ({ state: 'READY', capabilities: { features: [MEETING_SERVICE_FEATURE] } }),
    send: async (_daemonId, _orgId, req) => {
      sent.push(req)
      return answer(req)
    },
    clock: manualClock().clock,
    log: { info: () => undefined, warn: () => undefined },
    ...overrides
  }
  return {
    relay: new MeetingEventRelay(deps),
    sent,
    answer: (fn: typeof answer) => void (answer = fn)
  }
}

describe('meeting event relay', () => {
  it('delivers in seq order with the ticket’s session, agent and requester, never the service’s', async () => {
    const { relay, sent } = build()
    const results = await relay.relay([event(2, 'good', 'ended'), event(1)])
    expect(results).toEqual([
      { id: event(2).id, status: 'delivered' },
      { id: event(1).id, status: 'delivered' }
    ])
    expect(sent.map((frame) => frame.seq)).toEqual([1, 2])
    expect(sent[0]).toEqual({
      eventId: event(1).id,
      ticketId: TICKET,
      sessionId: 'session-1',
      agentId: AGENT,
      meetingId: MEETING,
      seq: 1,
      kind: 'admitted',
      requesterUserId: 'user-1',
      at: '2026-12-17T10:00:00.000Z'
    })
  })

  it('relays speech only to a daemon that follows the call, and is done with it otherwise (§8.5)', async () => {
    const old = build()
    expect(await old.relay.relay([event(1, 'good', 'speech')])).toEqual([{ id: event(1).id, status: 'delivered' }])
    expect(old.sent).toEqual([])
    for (const feature of [MEETING_IN_CALL_FEATURE, MEETING_SESSION_FEATURE]) {
      const able = build({
        daemon: () => ({ state: 'READY', capabilities: { features: [MEETING_SERVICE_FEATURE, feature] } })
      })
      await able.relay.relay([event(1, 'good', 'speech')])
      expect(able.sent.map((frame) => frame.kind)).toEqual(['speech'])
    }
    const away = build({ daemon: () => undefined })
    expect(await away.relay.relay([event(1, 'good', 'speech')])).toEqual([{ id: event(1).id, status: 'retry' }])
  })

  it('rejects a bad ticket and a purged session, and sends nothing for them', async () => {
    const purged = {
      id: 'session-1',
      orgId: ORG,
      agentId: AGENT,
      daemonId: DAEMON,
      contentPurgedAt: new Date()
    } as unknown as SessionMetaRecord
    const { relay, sent } = build({ sessions: { getUnscoped: async () => purged } })
    expect(await relay.relay([event(1, 'forged'), event(2)])).toEqual([
      { id: event(1).id, status: 'rejected', code: 'bad_route' },
      { id: event(2).id, status: 'rejected', code: 'session_gone' }
    ])
    expect(sent).toEqual([])
  })

  it('asks the agent’s holder about a session with no row yet, and retries what it cannot confirm', async () => {
    // An invite's session id is minted for its join, so its first wake arrives before any row (§13).
    const unsynced = build({ readTicket: (route) => (route === 'good' ? { ...claims, ses: 'minted' } : null) })
    expect(await unsynced.relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'delivered' }])
    expect(unsynced.sent.map((frame) => frame.sessionId)).toEqual(['minted'])
    unsynced.answer(async (req) => ({ eventId: req.eventId, ok: false, code: 'session_gone' }))
    expect(await unsynced.relay.relay([event(2)])).toEqual([{ id: event(2).id, status: 'retry' }])
  })

  it('retries while no daemon that reads the frame holds the session', async () => {
    for (const daemon of [
      () => undefined,
      () => ({ state: 'READY', capabilities: { features: [] } }),
      () => ({ state: 'REGISTERING', capabilities: { features: [MEETING_SERVICE_FEATURE] } })
    ]) {
      const { relay, sent } = build({ daemon })
      expect(await relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'retry' }])
      expect(sent).toEqual([])
    }
    const unplaced = build({ placement: { dispatchDaemon: async () => null } })
    expect(await unplaced.relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'retry' }])
    // A daemon that never recorded the session and shares no store with its recorder cannot wake it.
    const moved = build({ placement: { dispatchDaemon: async () => 'other-daemon' as never } })
    expect(await moved.relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'retry' }])
  })

  it('holds the rest of a ticket back after one is not delivered, so the daemon never skips past it', async () => {
    const { relay, sent, answer } = build()
    answer(async (req) =>
      req.seq === 1 ? { eventId: req.eventId, ok: false, code: 'unavailable' } : { eventId: req.eventId, ok: true }
    )
    expect(await relay.relay([event(1), event(2)])).toEqual([
      { id: event(1).id, status: 'retry' },
      { id: event(2).id, status: 'retry' }
    ])
    expect(sent.map((frame) => frame.seq)).toEqual([1])
    answer(async (req) => ({ eventId: req.eventId, ok: false, code: 'session_gone' }))
    expect(await relay.relay([event(1), event(2)])).toEqual([
      { id: event(1).id, status: 'rejected', code: 'session_gone' },
      { id: event(2).id, status: 'rejected', code: 'session_gone' }
    ])
  })

  it('answers retry when the daemon is silent past the wait or the send fails', async () => {
    const timers = manualClock()
    const silent = build({ clock: timers.clock })
    silent.answer(() => new Promise(() => undefined))
    const pending = silent.relay.relay([event(1)])
    await new Promise((resolve) => setImmediate(resolve))
    timers.fire()
    expect(await pending).toEqual([{ id: event(1).id, status: 'retry' }])
    const failing = build()
    failing.answer(async () => {
      throw new Error('no live connection')
    })
    expect(await failing.relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'retry' }])
  })

  it('logs every outcome at info with the reason one was not delivered', async () => {
    const logged: Array<{ obj: Record<string, unknown>; msg?: string }> = []
    const log = {
      info: (obj: unknown, msg?: string) => void logged.push({ obj: obj as never, msg }),
      warn: () => undefined
    }
    const { relay, answer } = build({ log })
    await relay.relay([event(1)])
    answer(async (req) => ({ eventId: req.eventId, ok: false, code: 'unavailable' }))
    await relay.relay([event(2), event(3)])
    await build({ log, daemon: () => ({ state: 'READY', capabilities: { features: [] } }) }).relay.relay([event(4)])
    await build({ log }).relay.relay([event(5, 'forged')])
    expect(
      logged.map(({ obj, msg }) => ({ msg, seq: obj.seq, status: obj.status, reason: obj.reason, code: obj.code }))
    ).toEqual([
      { msg: 'meeting event relay: delivered', seq: 1, status: 'delivered', reason: undefined, code: undefined },
      {
        msg: 'meeting event relay: retry',
        seq: 2,
        status: 'retry',
        reason: 'daemon_refused:unavailable',
        code: undefined
      },
      {
        msg: 'meeting event relay: retry',
        seq: 3,
        status: 'retry',
        reason: 'waiting_on_seq:2',
        code: undefined
      },
      { msg: 'meeting event relay: retry', seq: 4, status: 'retry', reason: 'no_meeting_feature', code: undefined },
      { msg: 'meeting event relay: rejected', seq: 5, status: 'rejected', reason: undefined, code: 'bad_route' }
    ])
    expect(logged[0]!.obj).toMatchObject({ meetingId: MEETING, kind: 'admitted', daemonId: DAEMON })
  })
})

describe('a console join, whose session does not exist yet (§14)', () => {
  const CONVERSATION = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
  const reserved = (over: Partial<WebchatSessionReservation> = {}) => ({
    reservations: async () => [
      {
        conversationId: CONVERSATION,
        orgId: ORG,
        agentId: AGENT,
        userId: 'user-1',
        sessionId: 'session-1',
        pending: true,
        ...over
      } as WebchatSessionReservation
    ]
  })
  const none = { getUnscoped: async () => null }
  const current = () => ({
    state: 'READY',
    capabilities: { features: [MEETING_SERVICE_FEATURE, MEETING_DIRECT_JOIN_FEATURE] }
  })

  it('names its conversation to a daemon that can open it', async () => {
    const { relay, sent } = build({ sessions: none, reservations: reserved(), daemon: current })
    expect(await relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'delivered' }])
    expect(sent[0]).toMatchObject({ sessionId: 'session-1', conversationId: CONVERSATION })
    expect(sent[0]).not.toHaveProperty('lookups')
  })

  it('says that its sender allowed internal lookups, from the ticket alone (§8.5)', async () => {
    const readTicket = () => ({ ...claims, lk: true as const })
    const { relay, sent } = build({ sessions: none, reservations: reserved(), daemon: current, readTicket })
    await relay.relay([event(1)])
    expect(sent[0]).toMatchObject({ conversationId: CONVERSATION, lookups: true })
    // Once the session is there its own switch decides.
    const later = build({ readTicket })
    await later.relay.relay([event(1)])
    expect(later.sent[0]).not.toHaveProperty('lookups')
  })

  it('says who hosts beside the conversation, from the ticket alone (§8.5)', async () => {
    const readTicket = () => ({ ...claims, hst: 'ours' as const })
    const { relay, sent } = build({ sessions: none, reservations: reserved(), daemon: current, readTicket })
    await relay.relay([event(1)])
    expect(sent[0]).toMatchObject({ conversationId: CONVERSATION, hosted: 'ours' })
    // The daemon keeps it from then on.
    const later = build({ readTicket })
    await later.relay.relay([event(1)])
    expect(later.sent[0]).not.toHaveProperty('hosted')
  })

  it('waits for a daemon that came back too old, or is draining, and delivers in order once it can', async () => {
    let features: string[] = [MEETING_SERVICE_FEATURE]
    let draining = true
    const reasons: unknown[] = []
    const { relay, sent, answer } = build({
      sessions: none,
      reservations: reserved(),
      daemon: () => ({ state: 'READY', capabilities: { features } }),
      log: { info: (o) => void reasons.push((o as { reason?: string }).reason), warn: () => undefined }
    })
    expect(await relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'retry' }])
    expect(sent).toEqual([])
    features = [...features, MEETING_DIRECT_JOIN_FEATURE]
    answer(async (req) => ({ eventId: req.eventId, ...(draining ? { ok: false, code: 'unavailable' } : { ok: true }) }))
    expect((await relay.relay([event(1), event(2, 'good', 'ended')])).map((r) => r.status)).toEqual(['retry', 'retry'])
    draining = false
    expect((await relay.relay([event(1), event(2, 'good', 'ended')])).map((r) => r.status)).toEqual([
      'delivered',
      'delivered'
    ])
    expect(sent.map((f) => f.seq)).toEqual([1, 1, 2])
    expect(reasons.slice(0, 3)).toEqual(['no_direct_join_feature', 'daemon_refused:unavailable', 'waiting_on_seq:1'])
  })

  it('never reopens a conversation whose session was deleted, or one of another agent', async () => {
    for (const over of [{ pending: false }, { agentId: DAEMON as never }, { orgId: 'org-2' as never }]) {
      const { relay, sent } = build({ sessions: none, reservations: reserved(over), daemon: current })
      expect(await relay.relay([event(1)])).toEqual([{ id: event(1).id, status: 'rejected', code: 'session_gone' }])
      expect(sent).toEqual([])
    }
  })

  it('delivers when the session started between its read and the reservation’s, by the session’s own rules', async () => {
    const started = (over: object = {}) => {
      let reads = 0
      const row = { id: 'session-1', orgId: ORG, agentId: AGENT, daemonId: DAEMON, contentPurgedAt: null, ...over }
      return { getUnscoped: async () => (reads++ === 0 ? null : (row as unknown as SessionMetaRecord)) }
    }
    const reservations = reserved({ pending: false })
    const open = build({ sessions: started(), reservations, daemon: current })
    expect(await open.relay.relay([event(3, 'good', 'ready')])).toEqual([{ id: event(3).id, status: 'delivered' }])
    expect(open.sent[0]).not.toHaveProperty('conversationId')
    const elsewhere = build({ sessions: started({ daemonId: 'daemon-2' }), reservations, daemon: current })
    expect((await elsewhere.relay.relay([event(3, 'good', 'ready')]))[0]!.status).toBe('retry')
    const purged = build({ sessions: started({ contentPurgedAt: new Date() }), reservations, daemon: current })
    expect((await purged.relay.relay([event(3, 'good', 'ready')]))[0]).toMatchObject({ code: 'session_gone' })
  })

  it('names no conversation once the session has a row, and none for a chat or calendar join', async () => {
    const withRow = build({ reservations: reserved(), daemon: current })
    await withRow.relay.relay([event(1)])
    expect(withRow.sent[0]).not.toHaveProperty('conversationId')
    const invite = build({
      sessions: none,
      daemon: () => ({ ...current(), capabilities: { features: [MEETING_SERVICE_FEATURE] } })
    })
    await invite.relay.relay([event(1)])
    expect(invite.sent[0]).not.toHaveProperty('conversationId')
  })
})
