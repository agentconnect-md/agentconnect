// The meeting service's events to owner sessions (google-meeting-service.md §8.3, §9.3): routed by the ticket alone, stored nowhere.
import {
  MEETING_SERVICE_FEATURE,
  type MeetingRouteTicketClaims,
  type MeetingServiceEventsBody,
  type MeetingServiceEventsResult,
  type SessionMeetingEvent,
  type SessionMeetingEventResult
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import { AgentId, SessionId } from '../domain/ids.js'
import { servesSessionContent } from '../domain/session-content.js'
import type { AgentRepo, MemberSetRepo, SessionRepo } from '../persistence/ports.js'
import type { PlacementResolver } from '../orchestrator/placementResolver.js'

/** How long one event waits for the daemon's answer before it is left to the service to resend. */
export const MEETING_EVENT_WAIT_MS = 10_000

type ServiceEvent = MeetingServiceEventsBody['events'][number]
export type MeetingEventOutcome = MeetingServiceEventsResult['results'][number]

export interface MeetingEventRelayDeps {
  readTicket: (route: string) => MeetingRouteTicketClaims | null
  sessions: Pick<SessionRepo, 'getUnscoped'>
  agents: Pick<AgentRepo, 'getUnscoped'>
  placement: Pick<PlacementResolver, 'dispatchDaemon'>
  memberSets: Pick<MemberSetRepo, 'sharedStoreMemberIdsOf'>
  daemon: (daemonId: string) => { state: string; capabilities?: { features?: readonly string[] } } | undefined
  send: (daemonId: string, orgId: string, event: SessionMeetingEvent) => Promise<SessionMeetingEventResult>
  clock: Clock
  waitMs?: number
  log: { debug(obj: unknown, msg?: string): void; warn(obj: unknown, msg?: string): void }
}

// `synced` is false while the CP has no row for the session, so only the agent's holder can tell whether it exists.
type Target =
  { daemonId: string; claims: MeetingRouteTicketClaims; synced: boolean } | 'bad_route' | 'session_gone' | 'retry'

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
    const target = await this.target(route).catch((err: unknown) => {
      this.deps.log.warn({ err }, 'meeting event relay: could not resolve the session')
      return 'retry' as const
    })
    if (target === 'bad_route' || target === 'session_gone')
      return ordered.map((event) => ({ id: event.id, status: 'rejected', code: target }))
    if (target === 'retry') return ordered.map((event) => ({ id: event.id, status: 'retry' }))
    const outcomes: MeetingEventOutcome[] = []
    let rest: MeetingEventOutcome | undefined
    for (const event of ordered) {
      if (rest) {
        outcomes.push({ ...rest, id: event.id })
        continue
      }
      const outcome = await this.deliver(target, event)
      outcomes.push(outcome)
      if (outcome.status !== 'delivered') rest = outcome
    }
    return outcomes
  }

  private async target(route: string): Promise<Target> {
    const claims = this.deps.readTicket(route)
    if (!claims) return 'bad_route'
    const session = await this.deps.sessions.getUnscoped(SessionId(claims.ses))
    if (session && (session.orgId !== claims.org || session.agentId !== claims.agt || session.contentPurgedAt))
      return 'session_gone'
    const agent = await this.deps.agents.getUnscoped(AgentId(claims.agt))
    if (!agent || agent.orgId !== claims.org) return 'session_gone'
    const daemonId = await this.deps.placement.dispatchDaemon(agent)
    if (!daemonId) return 'retry'
    // With no row yet (not synced, or an invite's id minted for its join) the agent's holder is asked as is.
    if (session) {
      const sharedStoreMembers = await this.deps.memberSets.sharedStoreMemberIdsOf(session)
      if (!servesSessionContent({ recordedDaemonId: session.daemonId, sharedStoreMembers }, daemonId)) return 'retry'
    }
    const daemon = this.deps.daemon(daemonId)
    if (daemon?.state !== 'READY' || !daemon.capabilities?.features?.includes(MEETING_SERVICE_FEATURE)) return 'retry'
    return { daemonId, claims, synced: session !== null }
  }

  // Ticket, session, agent and requester come from the ticket, never from the service's own fields.
  private async deliver(
    { daemonId, claims, synced }: Exclude<Target, string>,
    event: ServiceEvent
  ): Promise<MeetingEventOutcome> {
    const frame: SessionMeetingEvent = {
      eventId: event.id,
      ticketId: claims.tid,
      sessionId: claims.ses,
      agentId: claims.agt,
      meetingId: event.meetingId,
      seq: event.seq,
      kind: event.kind,
      requesterUserId: claims.usr,
      at: event.at
    }
    const detail = { meetingId: event.meetingId, seq: event.seq, kind: event.kind, daemonId }
    try {
      const result = await this.within(this.deps.send(daemonId, claims.org, frame))
      if (result === 'timeout') {
        this.deps.log.debug(detail, 'meeting event relay: the daemon did not answer in time')
        return { id: event.id, status: 'retry' }
      }
      if (result.ok) return { id: event.id, status: 'delivered' }
      // Without a row the holder may simply not have the session yet, so its `session_gone` is retried until the service gives up.
      if (result.code === 'session_gone' && synced) return { id: event.id, status: 'rejected', code: 'session_gone' }
      return { id: event.id, status: 'retry' }
    } catch (err) {
      this.deps.log.debug({ ...detail, err }, 'meeting event relay: delivery failed')
      return { id: event.id, status: 'retry' }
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
