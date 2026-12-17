// `meeting/grant` decisions and token minting (google-meeting-service.md §9.1): checked once at join, nothing polled after.
import { randomUUID } from 'node:crypto'
import {
  MEETING_ROUTE_TICKET_MAX_TTL_MS,
  MEETING_SESSION_TOKEN_MAX_TTL_MS,
  meetingRouteTicket,
  meetingSessionToken,
  type MeetingGrantRefusal,
  type MeetingGrantRequest,
  type MeetingGrantResult,
  type MeetingRouteTicketClaims
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import type { AgentRecord } from '../persistence/ports.js'
import { standingRefusal, type OrgStanding } from '../key-server/org-standing.js'
import { meetingDisplayNameOf } from '../agents/meetings.js'
import type { MeetingServiceKeys } from './keys.js'

export type MeetingGrantAgent = Pick<AgentRecord, 'id' | 'name' | 'displayName' | 'meetings'>

export interface MeetingGrantsDeps {
  /** The service's public origin, handed to the daemon with each token. */
  serviceUrl: string
  keys: Pick<MeetingServiceKeys, 'sessionKey' | 'routeKey'>
  clock: Clock
  /** The key server's org standing (key-server.md §2.3); absent, no organization is refused for standing. */
  standing?: OrgStanding
  /** The organization's `meeting_integration` switch (§10.2); absent only in test graphs, where every organization has it on. */
  orgEnabled?: (orgId: OrgId) => Promise<boolean>
  log?: { warn(obj: unknown, msg?: string): void }
}

export function meetingGrantRefusal(code: MeetingGrantRefusal, message: string): MeetingGrantResult {
  return { ok: false, code, message }
}

export class MeetingGrants {
  constructor(private readonly deps: MeetingGrantsDeps) {}

  /** A token for one session's calls to the service; the caller has already checked the daemon serves the agent. */
  async grant(
    orgId: OrgId,
    agent: MeetingGrantAgent,
    daemonId: string,
    req: MeetingGrantRequest
  ): Promise<MeetingGrantResult> {
    let join: { usr: string; agn: string; rte: string } | undefined
    if (req.scope === 'join') {
      if (this.deps.orgEnabled && !(await this.deps.orgEnabled(orgId)))
        return meetingGrantRefusal('not_enabled', 'this organization has Google Meeting turned off')
      if (agent.meetings?.enabled !== true)
        return meetingGrantRefusal('not_enabled', 'this agent has Google Meeting turned off')
      if (!req.requesterUserId)
        return meetingGrantRefusal('no_requester', 'a turn with no person may not join a meeting')
      const standing = await standingRefusal(this.deps.standing, orgId, this.deps.log)
      if (standing) return meetingGrantRefusal(standing.code, standing.message)
      join = {
        usr: req.requesterUserId,
        agn: meetingDisplayNameOf(agent.displayName ?? agent.name),
        rte: this.ticket({ org: orgId, agt: agent.id, ses: req.sessionId, usr: req.requesterUserId })
      }
    }
    const { kid, key } = await this.deps.keys.sessionKey()
    const iat = this.deps.clock.now()
    const exp = iat + MEETING_SESSION_TOKEN_MAX_TTL_MS
    const token = meetingSessionToken.sign(
      {
        aud: 'meeting',
        kid,
        iat,
        exp,
        scp: req.scope,
        org: orgId,
        agt: agent.id,
        ses: req.sessionId,
        dmn: daemonId,
        ...join
      },
      key
    )
    return { ok: true, token, expiresAt: new Date(exp).toISOString(), serviceUrl: this.deps.serviceUrl }
  }

  /** The claims of a routing ticket this CP signed and that has not expired, or null. */
  readTicket(route: string): MeetingRouteTicketClaims | null {
    return meetingRouteTicket.verify(route, () => this.deps.keys.routeKey, this.deps.clock.now())
  }

  private ticket(who: Pick<MeetingRouteTicketClaims, 'org' | 'agt' | 'ses' | 'usr'>): string {
    const iat = this.deps.clock.now()
    return meetingRouteTicket.sign(
      { tid: randomUUID(), ...who, iat, exp: iat + MEETING_ROUTE_TICKET_MAX_TTL_MS },
      this.deps.keys.routeKey
    )
  }
}
