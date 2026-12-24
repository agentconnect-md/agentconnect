// The meeting service's events to owner sessions (google-meeting-service.md §8.3, §9.3): routed by the ticket alone, stored nowhere.
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_IN_CALL_FEATURE,
  MEETING_SERVICE_FEATURE,
  MEETING_SESSION_FEATURE,
  type MeetingRouteTicketClaims,
  type MeetingServiceEventsBody,
  type MeetingServiceEventsResult,
  type SessionMeetingEvent,
  type SessionMeetingEventResult
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import { AgentId, SessionId } from '../domain/ids.js'
import { servesSessionContent } from '../domain/session-content.js'
import type { AgentRepo, MemberSetRepo, SessionRepo, WebchatConversationRepo } from '../persistence/ports.js'
import type { PlacementResolver } from '../orchestrator/placementResolver.js'

/** How long one event waits for the daemon's answer before it is left to the service to resend. */
export const MEETING_EVENT_WAIT_MS = 10_000

type ServiceEvent = MeetingServiceEventsBody['events'][number]
export type MeetingEventOutcome = MeetingServiceEventsResult['results'][number]

export interface MeetingEventRelayDeps {
  readTicket: (route: string) => MeetingRouteTicketClaims | null
  sessions: Pick<SessionRepo, 'getUnscoped'>
  /** The conversation a console join fixed the session id for (§14). */
  reservations: Pick<WebchatConversationRepo, 'reservations'>
  agents: Pick<AgentRepo, 'getUnscoped'>
  placement: Pick<PlacementResolver, 'dispatchDaemon'>
  memberSets: Pick<MemberSetRepo, 'sharedStoreMemberIdsOf'>
  daemon: (daemonId: string) => { state: string; capabilities?: { features?: readonly string[] } } | undefined
  send: (daemonId: string, orgId: string, event: SessionMeetingEvent) => Promise<SessionMeetingEventResult>
  clock: Clock
  waitMs?: number
  log: { info(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void }
}

/** Why an event was not delivered this time; the service resends it. */
type RetryReason =
  | 'unresolved'
  | 'no_daemon'
  | 'not_session_holder'
  | 'daemon_offline'
  | 'no_meeting_feature'
  | 'no_direct_join_feature'
  | 'timeout'
  | 'send_failed'
  | `daemon_refused:${string}`
  | `waiting_on_seq:${number}`

// `synced` is false while the CP has no row for the session, so only the agent's holder can tell whether it exists.
type Target =
  | { daemonId: string; claims: MeetingRouteTicketClaims; synced: boolean; hears: boolean; conversationId?: string }
  | 'bad_route'
  | 'session_gone'
  | { retry: RetryReason }

type Settled = { outcome: MeetingEventOutcome; reason?: RetryReason; dropped?: true }

export class MeetingEventRelay {
  constructor(private readonly deps: MeetingEventRelayDeps) {}

  /** One answer per event, in the request's order; a ticket's events go one at a time by `seq`, tickets at once. */
  async relay(events: readonly ServiceEvent[]): Promise<MeetingEventOutcome[]> {
    const byRoute = new Map<string, ServiceEvent[]>()
    for (const event of events) byRoute.set(event.route, [...(byRoute.get(event.route) ?? []), event])
    const outcomes = new Map<string, MeetingEventOutcome>()
    await Promise.all(
      [...byRoute].map(async ([route, group]) => {
        for (const outcome of await this.relayRoute(route, group)) outcomes.set(outcome.id, outcome)
      })
    )
    return events.map((event) => outcomes.get(event.id) ?? { id: event.id, status: 'retry' })
  }

  // After one event is not delivered the later ones wait too, so the daemon never sees a gap it would skip past.
  private async relayRoute(route: string, group: ServiceEvent[]): Promise<MeetingEventOutcome[]> {
    const ordered = [...group].sort((a, b) => a.seq - b.seq)
    const target = await this.target(route).catch((err: unknown): Target => {
      this.deps.log.warn({ err }, 'meeting event relay: could not resolve the session')
      return { retry: 'unresolved' }
    })
    const daemonId = typeof target === 'object' && 'daemonId' in target ? target.daemonId : undefined
    const settled: Settled[] = []
    let rest: { settled: Settled; seq: number } | undefined
    for (const event of ordered) {
      // A later event held behind an undelivered one was never sent, so its reason names the event it waits on.
      const next: Settled = rest
        ? rest.settled.outcome.status === 'retry'
          ? { outcome: { id: event.id, status: 'retry' }, reason: `waiting_on_seq:${rest.seq}` }
          : { outcome: { ...rest.settled.outcome, id: event.id } }
        : target === 'bad_route' || target === 'session_gone'
          ? { outcome: { id: event.id, status: 'rejected', code: target } }
          : 'retry' in target
            ? { outcome: { id: event.id, status: 'retry' }, reason: target.retry }
            : event.kind === 'speech' && !target.hears
              ? // An older daemon only records: the event is done with, so the service does not send it again (§8.5).
                { outcome: { id: event.id, status: 'delivered' }, dropped: true }
              : await this.deliver(target, event)
      if (daemonId && !rest && next.outcome.status !== 'delivered') rest = { settled: next, seq: event.seq }
      settled.push(next)
      // Info on purpose: a meeting that never tells its session anything is otherwise invisible (#5038).
      this.deps.log.info(
        {
          meetingId: event.meetingId,
          seq: event.seq,
          kind: event.kind,
          ...(daemonId ? { daemonId } : {}),
          status: next.outcome.status,
          ...(next.outcome.code ? { code: next.outcome.code } : {}),
          ...(next.reason ? { reason: next.reason } : {}),
          ...(next.dropped ? { dropped: true } : {})
        },
        `meeting event relay: ${next.outcome.status}`
      )
    }
    return settled.map((s) => s.outcome)
  }

  private async target(route: string): Promise<Target> {
    const claims = this.deps.readTicket(route)
    if (!claims) return 'bad_route'
    const readSession = () => this.deps.sessions.getUnscoped(SessionId(claims.ses))
    const first = await readSession()
    const reservation = first ? undefined : (await this.deps.reservations.reservations([claims.ses]))[0]
    // The session may have started between the two reads, so only a second miss means it was deleted.
    const session = reservation && !reservation.pending ? await readSession() : first
    if (session && (session.orgId !== claims.org || session.agentId !== claims.agt || session.contentPurgedAt))
      return 'session_gone'
    // A console join's session starts with its first event; one that existed and has no row any more was deleted.
    const reserved = session ? undefined : reservation
    if (reserved && (!reserved.pending || reserved.orgId !== claims.org || reserved.agentId !== claims.agt))
      return 'session_gone'
    const agent = await this.deps.agents.getUnscoped(AgentId(claims.agt))
    if (!agent || agent.orgId !== claims.org) return 'session_gone'
    const daemonId = await this.deps.placement.dispatchDaemon(agent)
    if (!daemonId) return { retry: 'no_daemon' }
    // With no row yet (not synced, or an invite's id minted for its join) the agent's holder is asked as is.
    if (session) {
      const sharedStoreMembers = await this.deps.memberSets.sharedStoreMemberIdsOf(session)
      if (!servesSessionContent({ recordedDaemonId: session.daemonId, sharedStoreMembers }, daemonId))
        return { retry: 'not_session_holder' }
    }
    const daemon = this.deps.daemon(daemonId)
    if (daemon?.state !== 'READY') return { retry: 'daemon_offline' }
    if (!daemon.capabilities?.features?.includes(MEETING_SERVICE_FEATURE)) return { retry: 'no_meeting_feature' }
    // The daemon was away at the click and came back too old: the event waits for its update.
    if (reserved && !daemon.capabilities.features.includes(MEETING_DIRECT_JOIN_FEATURE))
      return { retry: 'no_direct_join_feature' }
    return {
      daemonId,
      claims,
      synced: session !== null,
      hears: [MEETING_IN_CALL_FEATURE, MEETING_SESSION_FEATURE].some((f) => daemon.capabilities!.features!.includes(f)),
      ...(reserved ? { conversationId: reserved.conversationId } : {})
    }
  }

  // Ticket, session, agent and requester come from the ticket, never from the service's own fields.
  private async deliver(
    { daemonId, claims, synced, conversationId }: Extract<Target, { daemonId: string }>,
    event: ServiceEvent
  ): Promise<Settled> {
    const frame: SessionMeetingEvent = {
      eventId: event.id,
      ticketId: claims.tid,
      sessionId: claims.ses,
      agentId: claims.agt,
      meetingId: event.meetingId,
      seq: event.seq,
      kind: event.kind,
      requesterUserId: claims.usr,
      at: event.at,
      ...(conversationId
        ? {
            conversationId,
            ...(claims.lk ? { lookups: true } : {}),
            ...(claims.hst ? { hosted: claims.hst } : {})
          }
        : {})
    }
    try {
      const result = await this.within(this.deps.send(daemonId, claims.org, frame))
      if (result === 'timeout') return { outcome: { id: event.id, status: 'retry' }, reason: 'timeout' }
      if (result.ok) return { outcome: { id: event.id, status: 'delivered' } }
      // Without a row the holder may simply not have the session yet, so its `session_gone` is retried until the service gives up.
      if (result.code === 'session_gone' && synced)
        return { outcome: { id: event.id, status: 'rejected', code: 'session_gone' } }
      return { outcome: { id: event.id, status: 'retry' }, reason: `daemon_refused:${result.code}` }
    } catch (err) {
      this.deps.log.warn(
        { meetingId: event.meetingId, seq: event.seq, kind: event.kind, daemonId, err },
        'meeting event relay: delivery failed'
      )
      return { outcome: { id: event.id, status: 'retry' }, reason: 'send_failed' }
    }
  }

  private within<T>(work: Promise<T>): Promise<T | 'timeout'> {
    return new Promise((resolve, reject) => {
      const timer = this.deps.clock.setTimeout(() => resolve('timeout'), this.deps.waitMs ?? MEETING_EVENT_WAIT_MS)
      work.then(
        (value) => {
          this.deps.clock.clearTimeout(timer)
          resolve(value)
        },
        (err: unknown) => {
          this.deps.clock.clearTimeout(timer)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      )
    })
  }
}
