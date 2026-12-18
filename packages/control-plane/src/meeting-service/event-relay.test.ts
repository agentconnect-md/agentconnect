import { describe, expect, it } from 'vitest'
import {
  MEETING_SERVICE_FEATURE,
  type MeetingRouteTicketClaims,
  type SessionMeetingEvent,
  type SessionMeetingEventResult
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { AgentRecord, SessionMetaRecord } from '../persistence/ports.js'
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

const event = (n: number, route = 'good', kind: 'admitted' | 'ended' | 'ready' = 'admitted') => ({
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
        reason: 'daemon_refused:unavailable',
        code: undefined
      },
      { msg: 'meeting event relay: retry', seq: 4, status: 'retry', reason: 'no_meeting_feature', code: undefined },
      { msg: 'meeting event relay: rejected', seq: 5, status: 'rejected', reason: undefined, code: 'bad_route' }
    ])
    expect(logged[0]!.obj).toMatchObject({ meetingId: MEETING, kind: 'admitted', daemonId: DAEMON })
  })
})
