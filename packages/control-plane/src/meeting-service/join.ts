// Sends the notetaker for a member from the console (google-meeting-service.md §14): one path for the Join button and for a scheduled join.
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_TRANSCRIBE_ONLY_FEATURE,
  parseOrgRefusal,
  type MeetingHost,
  type MeetingJoinMode,
  type MeetingRecord,
  type MeetingServiceState
} from '@agentconnect.md/protocol'
import { parseMeetCode } from '@agentconnect.md/protocol/meetings'
import { MEETINGS_NOT_INCLUDED } from '../agents/meetings.js'
import type { OrgId, SessionId } from '../domain/ids.js'
import { isPlaced } from '../domain/placement.js'
import { standingRefusalBody } from '../http/org-standing.js'
import type { PlacementResolver } from '../orchestrator/placementResolver.js'
import type { AgentRecord, WebchatConversationRepo } from '../persistence/ports.js'
import { OrgFeature, type OrgFeatures } from '../registry/orgFeatures.js'
import type { MeetingGrants, MeetingJoinAnswer } from './grants.js'

/** Why the console could not send the bot, as its card words it. */
export const MEETING_JOIN_REFUSALS = {
  invalidLink: 'MEETING_LINK_INVALID',
  notEnabled: 'MEETING_INTEGRATION_MISSING',
  alreadyJoined: 'MEETING_ALREADY_JOINED',
  busy: 'MEETING_BUSY',
  noAccount: 'MEETING_NO_ACCOUNT',
  paused: 'AGENT_PAUSED',
  notPlaced: 'NO_DAEMON',
  outdated: 'DAEMON_FEATURE_MISSING',
  transcribeOnly: 'MEETING_TRANSCRIBE_ONLY_UNAVAILABLE',
  screens: 'MEETING_SCREENS_UNAVAILABLE'
} as const

/** What a member asks for with a join; the settings of a scheduled one hold for each occurrence. */
export interface MeetingJoinAsk {
  url: string
  record?: MeetingRecord
  joinMode?: MeetingJoinMode
  allowLookups?: boolean
  hosted?: MeetingHost
}

export interface MeetingJoinRefusalBody {
  error: string
  statusCode: 400 | 402 | 403 | 409 | 503
  message: string
  code?: string
  details?: Record<string, unknown>
}

export type MeetingJoinOutcome =
  | { kind: 'joined'; meetingId: string; state: MeetingServiceState; record: MeetingRecord }
  /** `passing`: the reason may be gone in a moment, as with a daemon that restarts. */
  | { kind: 'refused'; body: MeetingJoinRefusalBody; passing?: true }
  /** The bot may have been sent. */
  | { kind: 'unanswered'; err: unknown }

export interface MeetingJoinerDeps {
  grants: Pick<MeetingGrants, 'join'>
  conversations: Pick<WebchatConversationRepo, 'reserve' | 'reservations' | 'discardReservation'>
  placementResolver: Pick<PlacementResolver, 'dispatchDaemon'>
  daemon: (
    daemonId: string
  ) => { state: string; capabilities?: { features?: readonly string[] } | undefined } | undefined
  orgFeatures?: Pick<OrgFeatures, 'has'>
  /** Whether this deployment records shared screens (§7.6). */
  screens?: boolean
}

export const MEETING_SERVICE_UNAVAILABLE = {
  error: 'Service Unavailable',
  statusCode: 503,
  message: 'the meeting service did not answer'
} as const

const conflict = (code: string, message: string): MeetingJoinRefusalBody => ({
  error: 'Conflict',
  statusCode: 409,
  message,
  code
})

export const MEETING_LINK_REFUSED: MeetingJoinRefusalBody = {
  error: 'Bad Request',
  statusCode: 400,
  message: 'not a Google Meet link',
  code: MEETING_JOIN_REFUSALS.invalidLink
}

/** A refused join as an answer; null when the service could not say, which reads as unavailable. */
function joinRefusal(refused: Extract<MeetingJoinAnswer, { ok: false }>): MeetingJoinRefusalBody | null {
  switch (refused.code) {
    case 'org_suspended':
      return standingRefusalBody({ code: refused.code, message: refused.message })
    case 'invalid_url':
      return { ...MEETING_LINK_REFUSED, message: refused.message }
    case 'not_enabled':
      return conflict(MEETING_JOIN_REFUSALS.notEnabled, refused.message)
    case 'already_joined':
      return conflict(MEETING_JOIN_REFUSALS.alreadyJoined, refused.message)
    case 'busy':
      return conflict(MEETING_JOIN_REFUSALS.busy, refused.message)
    case 'no_account':
      return conflict(MEETING_JOIN_REFUSALS.noAccount, refused.message)
    default:
      return null
  }
}

/** Whether a refusal is for want of credits, which the console words by itself. */
export function outOfCreditsRefusal(body: MeetingJoinRefusalBody): boolean {
  const known = body.statusCode === 402 ? parseOrgRefusal(body.message)?.known : undefined
  return known === 'out_of_credits' || known === 'never_funded'
}

export class MeetingJoiner {
  constructor(private readonly deps: MeetingJoinerDeps) {}

  /** What the agent's daemon can do, or undefined while it is away. */
  async daemonFeatures(agent: AgentRecord): Promise<readonly string[] | undefined> {
    const daemonId = await this.deps.placementResolver.dispatchDaemon(agent)
    const daemon = daemonId ? this.deps.daemon(daemonId) : undefined
    return daemon?.state === 'READY' ? (daemon.capabilities?.features ?? []) : undefined
  }

  /** Why this agent would refuse the join before the service is asked, or null. */
  private async check(
    orgId: OrgId,
    agent: AgentRecord,
    ask: MeetingJoinAsk,
    features: readonly string[] | undefined
  ): Promise<{ body: MeetingJoinRefusalBody; passing?: true } | null> {
    if (this.deps.orgFeatures && !(await this.deps.orgFeatures.has(orgId, OrgFeature.Meetings)))
      return { body: { ...MEETINGS_NOT_INCLUDED, statusCode: 403 } }
    if (!parseMeetCode(ask.url)) return { body: MEETING_LINK_REFUSED }
    if (agent.pause === true) return { body: conflict(MEETING_JOIN_REFUSALS.paused, 'this agent is paused') }
    if (!isPlaced(agent))
      return { body: conflict(MEETING_JOIN_REFUSALS.notPlaced, 'this agent has no daemon to run on') }
    // A daemon that is away takes the events when it is back; one that is here must know how.
    if (features && !features.includes(MEETING_DIRECT_JOIN_FEATURE))
      return {
        body: conflict(MEETING_JOIN_REFUSALS.outdated, "this agent's daemon must be updated before it can do this")
      }
    // An older daemon would tell the member that this meeting is recorded, so one that is away counts as older (§7.5).
    if (ask.record === 'none' && !features?.includes(MEETING_TRANSCRIBE_ONLY_FEATURE))
      return { body: this.cannotTranscribeOnly, ...(features ? {} : { passing: true as const }) }
    if (ask.record === 'screen' && !this.deps.screens)
      return { body: conflict(MEETING_JOIN_REFUSALS.screens, 'this deployment does not record shared screens') }
    return null
  }

  private readonly cannotTranscribeOnly = conflict(
    MEETING_JOIN_REFUSALS.transcribeOnly,
    'this agent cannot join without recording audio right now'
  )

  /** Fixes the member's conversation and its session, and sends the bot for it; with `repeatable` the same ids may be sent again. */
  async send(
    orgId: OrgId,
    agent: AgentRecord,
    userId: string,
    ask: MeetingJoinAsk,
    at: { conversationId: string; sessionId: SessionId; repeatable?: boolean }
  ): Promise<MeetingJoinOutcome> {
    const features = await this.daemonFeatures(agent)
    const refused = await this.check(orgId, agent, ask, features)
    if (refused) return { kind: 'refused', ...refused }
    const { conversationId, sessionId, repeatable } = at
    const { conversations } = this.deps
    if (!repeatable || (await conversations.reservations([sessionId])).length === 0)
      await conversations.reserve({ conversationId, orgId, agentId: agent.id, userId }, sessionId)
    let answer: MeetingJoinAnswer
    try {
      answer = await this.deps.grants.join(
        orgId,
        agent,
        sessionId,
        userId,
        { ...ask, ...(repeatable ? { repeatable } : {}) },
        features
      )
    } catch (err) {
      // The bot may be on its way, so the conversation stays and the meeting shows in the list if it is.
      return { kind: 'unanswered', err }
    }
    if (answer.ok) return { kind: 'joined', meetingId: answer.meetingId, state: answer.state, record: answer.record }
    // A repeated try may follow one that did send the bot, so its caller decides about the conversation.
    if (!repeatable) await conversations.discardReservation(conversationId)
    const body = joinRefusal(answer)
    if (body) return { kind: 'refused', body }
    return ask.record === 'none'
      ? { kind: 'refused', body: this.cannotTranscribeOnly }
      : { kind: 'refused', body: MEETING_SERVICE_UNAVAILABLE, passing: true }
  }
}
