// `meeting/grant` decisions and token minting (google-meeting-service.md §9.1): checked once at join, nothing polled after.
import { randomUUID } from 'node:crypto'
import {
  MEETING_CHAT_REQUESTER_PREFIX,
  MEETING_AGENT_MEETINGS_PATH,
  MEETING_IN_CALL_FEATURE,
  MEETING_ROUTE_TICKET_MAX_TTL_MS,
  MEETING_SESSION_FEATURE,
  MEETING_SESSION_AUDIO_PATH,
  MEETING_SESSION_SCREEN_PATH,
  MEETING_SESSION_STATUS_PATH,
  MEETING_STATUS_SCOPE,
  MEETING_SESSION_TOKEN_MAX_TTL_MS,
  MeetingAgentMeetings,
  MeetingDirectJoinResult,
  MeetingLeaveResult,
  MeetingRecordingRead,
  MeetingScreenResult,
  meetingLeavePath,
  meetingRecordingPath,
  meetingTranscriptPath,
  MeetingSessionStatus,
  MeetingTranscriptRead,
  meetingRouteTicket,
  meetingSessionToken,
  parseOrgRefusal,
  type MeetingGrantRefusal,
  type MeetingGrantRequest,
  type MeetingGrantResult,
  type MeetingHost,
  type MeetingJoinMode,
  type MeetingRecord,
  type MeetingRouteTicketClaims,
  type MeetingServiceState,
  type MeetingToolErrorCode
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import type { AgentRecord } from '../persistence/ports.js'
import type { OrgStanding, OrgStandingVerdict } from '../key-server/org-standing.js'
import { MEETINGS_NOT_INCLUDED, meetingDisplayNameOf } from '../agents/meetings.js'
import type { MeetingServiceKeys } from './keys.js'

export type MeetingGrantAgent = Pick<AgentRecord, 'id' | 'name' | 'displayName' | 'runtime'>

export interface MeetingGrantsDeps {
  /** The service's public origin, handed to the daemon with each token. */
  serviceUrl: string
  keys: Pick<MeetingServiceKeys, 'sessionKey' | 'routeKey'>
  clock: Clock
  /** The key server's org standing (key-server.md §2.3); absent, no organization is refused for standing. */
  standing?: OrgStanding
  /** The agent's Google Meeting integration (§10.2, §14); null when the agent does not have it. */
  integration: (agentId: string) => Promise<boolean>
  /** Whether this deployment lets meetings record shared screens (§7.6). */
  screenRecording?: boolean
  /** Whether this deployment stores artifacts, so that a meeting has a notes page where a member can approve (§9.1). */
  notesPage?: boolean
  /** Whether the organization's plan includes meetings (org-session-policy.md, Features); absent, every plan does. */
  included?: (orgId: string) => Promise<boolean>
  /** Whether a console user is a member of the organization now (§3.2). */
  isMember: (orgId: string, userId: string) => Promise<boolean>
  log?: { warn(obj: unknown, msg?: string): void }
  /** Reads the service for the console's quick join (§14); defaults to the global fetch. */
  fetch?: typeof fetch
}

/** How long the console's status read may take before it answers unavailable. */
export const MEETING_STATUS_TIMEOUT_MS = 5_000
/** How long the console's join may take before its outcome is unknown. */
export const MEETING_JOIN_TIMEOUT_MS = 10_000
/** How long a switch used in the console may take: the service waits up to 10 seconds for the bot to post its line. */
export const MEETING_SWITCH_TIMEOUT_MS = 15_000
/** How long the console's list waits for the key server before it says nothing about credits. */
export const MEETING_CREDITS_TIMEOUT_MS = 1_000

/** A join the console asked for: the meeting, or the refusal that sent no bot. */
export type MeetingJoinAnswer =
  | { ok: true; meetingId: string; state: MeetingServiceState; record: MeetingRecord }
  | { ok: false; code: MeetingGrantRefusal | MeetingToolErrorCode; message: string }
/** A status token is the CP's own read, on behalf of no daemon. */
const NO_DAEMON = '00000000-0000-0000-0000-000000000000'

export function meetingGrantRefusal(code: MeetingGrantRefusal, message: string): MeetingGrantResult {
  return { ok: false, code, message }
}

export class MeetingGrants {
  constructor(private readonly deps: MeetingGrantsDeps) {}

  /** A token for one session's calls to the service; the caller has already checked the daemon serves the agent, and says what that daemon can do. */
  async grant(
    orgId: OrgId,
    agent: MeetingGrantAgent,
    daemonId: string,
    req: MeetingGrantRequest,
    features: readonly string[] = [],
    ask: { allowLookups?: boolean; joinMode?: MeetingJoinMode; hosted?: MeetingHost } = {}
  ): Promise<MeetingGrantResult> {
    let join:
      { usr: string; agn: string; spn?: string; cht?: true; rte: string; jm: MeetingJoinMode; scr?: true } | undefined
    if (req.scope === 'join') {
      if (!(await this.deps.integration(agent.id)))
        return meetingGrantRefusal('not_enabled', 'this agent does not have the Google Meeting integration')
      // `not_enabled`, since a deployed daemon parses a closed set of refusals; the message says why. The spec is not gated: it may not change without a new config revision.
      if (this.deps.included && !(await this.deps.included(orgId)))
        return meetingGrantRefusal('not_enabled', MEETINGS_NOT_INCLUDED.message)
      if (!req.requesterUserId)
        return meetingGrantRefusal('no_requester', 'a turn with no person may not join a meeting')
      // A chat identity was judged by the daemon, which alone can ask the platform; a console user is asked again here.
      const chat = req.requesterUserId.startsWith(MEETING_CHAT_REQUESTER_PREFIX)
      if (!chat && !(await this.deps.isMember(orgId, req.requesterUserId)))
        return meetingGrantRefusal('no_requester', 'only a member of the organization can send the notetaker')
      const standing = await this.deps.standing?.check(orgId)
      if (standing && !standing.allowed) {
        if (standing.reason === 'suspended') return meetingGrantRefusal('org_suspended', standing.message)
        // Unlike every other Cloud start: a short outage must not keep the notetaker out of a meeting about to begin (§9.1).
        this.deps.log?.warn({ orgId, reason: standing.message }, 'org standing unknown; letting a meeting join through')
      }
      const agn = meetingDisplayNameOf(agent.displayName ?? agent.name)
      // Its name to listen for, only where a question can be answered: the joining line then says how to ask (§8.5).
      const session = features.includes(MEETING_SESSION_FEATURE)
      const answers = session ? !!this.deps.notesPage : features.includes(MEETING_IN_CALL_FEATURE)
      join = {
        usr: req.requesterUserId,
        agn,
        ...(answers ? { spn: agn, ...(session ? { cht: true as const } : {}) } : {}),
        rte: this.ticket({
          org: orgId,
          agt: agent.id,
          ses: req.sessionId,
          usr: req.requesterUserId,
          ...(ask.allowLookups ? { lk: true as const } : {}),
          ...(ask.hosted ? { hst: ask.hosted } : {})
        }),
        jm: ask.joinMode ?? 'account',
        ...(this.deps.screenRecording ? { scr: true as const } : {})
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

  /** Whether a join would be refused now for want of credits (§14); false while the key server cannot say, as the join then goes through. */
  async outOfCredits(orgId: OrgId): Promise<boolean> {
    if (!this.deps.standing) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<undefined>(
      (resolve) => (timer = setTimeout(() => resolve(undefined), MEETING_CREDITS_TIMEOUT_MS))
    )
    const verdict: OrgStandingVerdict | undefined = await Promise.race([this.deps.standing.check(orgId), late]).finally(
      () => clearTimeout(timer)
    )
    if (!verdict || verdict.allowed || verdict.reason !== 'suspended') return false
    const known = parseOrgRefusal(verdict.message)?.known
    return known === 'out_of_credits' || known === 'never_funded'
  }

  /** Sends the bot to a meeting for a session whose id is fixed but which need not exist yet (§14); throws when the outcome is unknown. The link is passed on, never kept; `features` is empty while the daemon is away. */
  async join(
    orgId: OrgId,
    agent: MeetingGrantAgent,
    sessionId: string,
    requesterUserId: string,
    ask: {
      url: string
      record?: MeetingRecord
      joinMode?: MeetingJoinMode
      allowLookups?: boolean
      hosted?: MeetingHost
      /** The same session may be sent again after a lost answer: it is then the key by which the service knows the join. */
      repeatable?: boolean
    },
    features: readonly string[] = []
  ): Promise<MeetingJoinAnswer> {
    const granted = await this.grant(
      orgId,
      agent,
      NO_DAEMON,
      { agentId: agent.id, sessionId, scope: 'join', requesterUserId },
      features,
      ask
    )
    if (!granted.ok) return granted
    const noAudio = ask.record === 'none'
    const body = JSON.stringify({
      url: ask.url,
      ...(ask.record && ask.record !== 'audio' ? { record: ask.record } : {}),
      ...(noAudio || ask.repeatable ? { idempotencyKey: sessionId } : {})
    })
    const post = () => this.postJoin(granted.token, body)
    // Whether audio is recorded must not stay unknown, so a lost answer is asked for once more under the same key (§7.5).
    const answer = noAudio ? await post().catch(post) : await post()
    if (!answer.ok) return answer
    const record = answer.record ?? 'audio'
    if (noAudio && record !== 'none' && answer.created) {
      // A service from before the option would record; throws when the leave is not known to have arrived.
      await this.meetingLeave(orgId, agent.id, null, sessionId, answer.meetingId)
      return { ok: false, code: 'unavailable', message: 'the meeting service cannot join without recording audio' }
    }
    return { ok: true, meetingId: answer.meetingId, state: answer.state, record }
  }

  private async postJoin(token: string, body: string): Promise<MeetingDirectJoinResult> {
    const res = await (this.deps.fetch ?? fetch)(
      `${this.deps.serviceUrl.replace(/\/$/, '')}${MEETING_AGENT_MEETINGS_PATH}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(MEETING_JOIN_TIMEOUT_MS)
      }
    )
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      // A 4xx joined nothing: a service from before this route answers 404.
      if (res.status < 500)
        return { ok: false, code: 'unavailable', message: `the meeting service answered ${res.status}` }
      throw new Error(`meeting service answered ${res.status}`)
    }
    return MeetingDirectJoinResult.parse(await res.json())
  }

  /** The session's newest meeting as the service reports it, read with that session's own `use` token; nothing is kept. */
  async sessionStatus(
    orgId: OrgId,
    agentId: string,
    daemonId: string | null,
    sessionId: string
  ): Promise<MeetingSessionStatus> {
    const token = await this.sessionToken(orgId, agentId, daemonId ?? NO_DAEMON, sessionId)
    const res = await (this.deps.fetch ?? fetch)(
      `${this.deps.serviceUrl.replace(/\/$/, '')}${MEETING_SESSION_STATUS_PATH}`,
      {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(MEETING_STATUS_TIMEOUT_MS)
      }
    )
    if (!res.ok) throw new Error(`meeting service answered ${res.status}`)
    return MeetingSessionStatus.parse(await res.json())
  }

  /** Makes the bot of a meeting this session started leave, or stop joining, as its `leaveMeeting` would (§14); null when the session did not start it, `not_live` once it is over. */
  async meetingLeave(
    orgId: OrgId,
    agentId: string,
    daemonId: string | null,
    sessionId: string,
    meetingId: string
  ): Promise<MeetingLeaveResult | 'not_live' | null> {
    const token = await this.sessionToken(orgId, agentId, daemonId ?? NO_DAEMON, sessionId)
    const res = await (this.deps.fetch ?? fetch)(
      `${this.deps.serviceUrl.replace(/\/$/, '')}${meetingLeavePath(meetingId)}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(MEETING_STATUS_TIMEOUT_MS)
      }
    )
    if (res.status === 404 || res.status === 409) {
      await res.body?.cancel().catch(() => undefined)
      return res.status === 404 ? null : 'not_live'
    }
    if (!res.ok) throw new Error(`meeting service answered ${res.status}`)
    return MeetingLeaveResult.parse(await res.json())
  }

  /** Turns the recording of audio or of shared screens on or off in a meeting this session has live (§14); the answer is the switch as it then stands, or `not_in_call`. */
  async meetingSwitch(
    what: 'audio' | 'screen',
    orgId: OrgId,
    agentId: string,
    daemonId: string | null,
    sessionId: string,
    meetingId: string,
    on: boolean
  ): Promise<MeetingScreenResult | 'not_in_call'> {
    const token = await this.sessionToken(orgId, agentId, daemonId ?? NO_DAEMON, sessionId)
    const res = await (this.deps.fetch ?? fetch)(
      `${this.deps.serviceUrl.replace(/\/$/, '')}${what === 'audio' ? MEETING_SESSION_AUDIO_PATH : MEETING_SESSION_SCREEN_PATH}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ on, meetingId }),
        signal: AbortSignal.timeout(MEETING_SWITCH_TIMEOUT_MS)
      }
    )
    if (res.status === 409) {
      await res.body?.cancel().catch(() => undefined)
      return 'not_in_call'
    }
    if (!res.ok) throw new Error(`meeting service answered ${res.status}`)
    return MeetingScreenResult.parse(await res.json())
  }

  // A short-lived `use` token of one session, the CP acting as that session for one console request.
  private async sessionToken(orgId: OrgId, agentId: string, daemonId: string, sessionId: string): Promise<string> {
    const { kid, key } = await this.deps.keys.sessionKey()
    const iat = this.deps.clock.now()
    return meetingSessionToken.sign(
      {
        aud: 'meeting',
        kid,
        iat,
        exp: iat + MEETING_STATUS_TIMEOUT_MS * 2,
        scp: 'use',
        org: orgId,
        agt: agentId,
        ses: sessionId,
        dmn: daemonId
      },
      key
    )
  }

  /** The agent's newest meetings across its sessions, read with a `status` token that names no session or daemon; nothing is kept. */
  async agentMeetings(orgId: OrgId, agentId: string): Promise<MeetingAgentMeetings> {
    const res = await this.statusRead(orgId, agentId, MEETING_AGENT_MEETINGS_PATH)
    if (!res.ok) throw new Error(`meeting service answered ${res.status}`)
    return MeetingAgentMeetings.parse(await res.json())
  }

  /** A meeting's audio with fresh download URLs (§8.4), or null for none in this organization. Nothing is kept. */
  async meetingRecording(orgId: OrgId, meetingId: string): Promise<MeetingRecordingRead | null> {
    const res = await this.statusRead(orgId, NO_DAEMON, meetingRecordingPath(meetingId))
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    if (!res.ok) throw new Error(`meeting service answered ${res.status}`)
    return MeetingRecordingRead.parse(await res.json())
  }

  /** Where a meeting's transcript can be downloaded (§8.4), or null for none in this organization; the text never passes here. */
  async meetingTranscript(orgId: OrgId, meetingId: string): Promise<MeetingTranscriptRead | null> {
    const res = await this.statusRead(orgId, NO_DAEMON, meetingTranscriptPath(meetingId))
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    if (!res.ok) throw new Error(`meeting service answered ${res.status}`)
    return MeetingTranscriptRead.parse(await res.json())
  }

  // A `status` token admits no tool; `agentId` is the nil uuid where the read names no agent.
  private async statusRead(orgId: OrgId, agentId: string, path: string): Promise<Response> {
    const { kid, key } = await this.deps.keys.sessionKey()
    const iat = this.deps.clock.now()
    const token = meetingSessionToken.sign(
      {
        aud: 'meeting',
        kid,
        iat,
        exp: iat + MEETING_STATUS_TIMEOUT_MS * 2,
        scp: MEETING_STATUS_SCOPE,
        org: orgId,
        agt: agentId,
        ses: '*',
        dmn: NO_DAEMON
      },
      key
    )
    return (this.deps.fetch ?? fetch)(`${this.deps.serviceUrl.replace(/\/$/, '')}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(MEETING_STATUS_TIMEOUT_MS)
    })
  }

  /** The claims of a routing ticket this CP signed and that has not expired, or null. */
  readTicket(route: string): MeetingRouteTicketClaims | null {
    return meetingRouteTicket.verify(route, () => this.deps.keys.routeKey, this.deps.clock.now())
  }

  private ticket(who: Pick<MeetingRouteTicketClaims, 'org' | 'agt' | 'ses' | 'usr' | 'lk' | 'hst'>): string {
    const iat = this.deps.clock.now()
    return meetingRouteTicket.sign(
      { tid: randomUUID(), ...who, iat, exp: iat + MEETING_ROUTE_TICKET_MAX_TTL_MS },
      this.deps.keys.routeKey
    )
  }
}
