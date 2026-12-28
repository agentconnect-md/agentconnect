import type {
  AnyFrame,
  ChildSessionStatus,
  ChildSessionStatusProbe,
  MeetingApprovalDecision,
  MeetingApprovalDecisionResult,
  MeetingApprovalsRequest,
  MeetingUpcomingEvent,
  MeetingUpcomingRequest,
  MeetingApprovalsResult,
  SessionHistoryReq,
  SessionListReq,
  SessionThreadReq,
  SessionMeetingEvent,
  SessionMeetingEventResult,
  SessionPullRequestFeedback,
  SessionPullRequestFeedbackResult,
  SharedImageResolveOk,
  SharedImageResolveReq,
  SessionToolBodyReq,
  SessionVisibilityPush
} from '@agentconnect.md/protocol'
import type { SessionReader } from '../session-reader.js'
import { SharedImageNotFoundError } from '../../webchat/shared-image.js'
import type { ConfigApplyDeps } from './config.js'
import type { ControlHandler } from './context.js'

export interface SessionControlDeps extends ConfigApplyDeps {
  /** Read-only session list/history seam over the local store (§1/§12). */
  sessionRead: SessionReader
  /** Answer a CP-forwarded child-session status probe for a child THIS daemon owns
   *  (session-concept §5.4). The daemon re-checks the lineage itself — the CP proves only that the
   *  asking daemon owns the claimed parent session, never that the child belongs to it. */
  childSessionStatusProbe?: (probe: ChildSessionStatusProbe) => ChildSessionStatus | Promise<ChildSessionStatus>
  /** Continue the exact local session named by body-free GitHub feedback metadata. */
  pullRequestFeedback?: (req: SessionPullRequestFeedback) => Promise<SessionPullRequestFeedbackResult>
  /** Wake the session that started a meeting with one body-free sentence (google-meeting-service.md §8.3). */
  meetingEvent?: (req: SessionMeetingEvent) => Promise<SessionMeetingEventResult>
  /** What waits for a member's approval in a meeting, and a member's decision (google-meeting-service.md §8.5). */
  meetingApprovals?: (req: MeetingApprovalsRequest) => Promise<MeetingApprovalsResult>
  meetingApprovalDecision?: (req: MeetingApprovalDecision) => Promise<MeetingApprovalDecisionResult>
  /** The calendar events an agent's notetaker is to join (google-meeting-service.md §14.1); undefined for an agent that is not here. */
  meetingUpcoming?: (agentId: string) => Promise<MeetingUpcomingEvent[] | undefined>
  /** Resolve a shared image's original for an authorized console viewer (webchat-generated-images.md §5). */
  sharedImageResolve?: (req: SharedImageResolveReq, orgId?: string) => Promise<SharedImageResolveOk>
}

export const sharedImageResolve: ControlHandler<SessionControlDeps> = (frame: AnyFrame, deps, wire) => {
  if (!deps.sharedImageResolve) {
    wire.sendError(frame.id, 'INTERNAL', 'image/original/resolve is not supported by this daemon', false)
    return
  }
  Promise.resolve()
    .then(() => deps.sharedImageResolve!(frame.payload as SharedImageResolveReq, frame.orgId))
    .then((answer) => wire.reply(frame, 'image/original/resolve/ok', answer))
    .catch((err) =>
      err instanceof SharedImageNotFoundError
        ? wire.sendError(frame.id, 'NO_SESSION', err.message, false)
        : wire.sendError(frame.id, 'INTERNAL', `image/original/resolve failed: ${(err as Error).message}`, true)
    )
}

export const sessionVisibility: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  // session-visibility.md §5.1. ALWAYS reply: a stale revision is answered
  // `superseded`, never an error frame — an error would reject the CP's
  // promise and drive its retransmit budget to exhaustion.
  const p = frame.payload as SessionVisibilityPush
  const status = await deps.configApply.applySessionVisibility(p)
  wire.reply(frame, 'session/visibility/ok', {
    sessionId: p.sessionId,
    visibilityRev: p.visibilityRev,
    status
  })
}

export const sessionVisibilitySnapshot: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  // Register-time convergence: the full gate set, applied entry by entry
  // under the same revision rule. One ack for the whole chunk.
  const { entries } = frame.payload as { entries: SessionVisibilityPush[] }
  for (const entry of entries) await deps.configApply.applySessionVisibility(entry)
  wire.reply(frame, 'ack', { ok: true })
}

export const sessionList: ControlHandler<SessionControlDeps> = (frame: AnyFrame, deps, wire) => {
  // Read-only — legal in READY/DRAINING (no epoch mutation). Body-locality §12.
  // The frame's org is the read's partition on a shared pool store: this member may hold
  // none of the agents whose sessions it serves, so it cannot resolve one locally.
  Promise.resolve()
    .then(() => deps.sessionRead.list(frame.payload as SessionListReq, { orgId: frame.orgId }))
    .then((page) => wire.reply(frame, 'session/list/page', page))
    .catch((err) => wire.sendError(frame.id, 'INTERNAL', `session/list failed: ${(err as Error).message}`, false))
}

export const sessionHistory: ControlHandler<SessionControlDeps> = (frame: AnyFrame, deps, wire) => {
  const req = frame.payload as SessionHistoryReq
  if (!req.agentId) wire.log.warn('cp: legacy session/history request omitted agentId; owner binding is unavailable')
  Promise.resolve()
    .then(() => deps.sessionRead.history(req, { orgId: frame.orgId }))
    .then((page) => wire.reply(frame, 'session/history/page', page))
    .catch((err) => wire.sendError(frame.id, 'INTERNAL', `session/history failed: ${(err as Error).message}`, false))
}

export const sessionThread: ControlHandler<SessionControlDeps> = (frame: AnyFrame, deps, wire) => {
  Promise.resolve()
    .then(() => deps.sessionRead.thread(frame.payload as SessionThreadReq, { orgId: frame.orgId }))
    .then((page) => wire.reply(frame, 'session/thread/page', page))
    .catch((err) => wire.sendError(frame.id, 'INTERNAL', `session/thread failed: ${(err as Error).message}`, false))
}

export const sessionToolBody: ControlHandler<SessionControlDeps> = (frame: AnyFrame, deps, wire) => {
  const req = frame.payload as SessionToolBodyReq
  if (!req.agentId) wire.log.warn('cp: legacy session/tool-body request omitted agentId; owner binding is unavailable')
  Promise.resolve()
    .then(() => deps.sessionRead.toolBody(req, { orgId: frame.orgId }))
    .then((chunk) => wire.reply(frame, 'session/tool-body/chunk', chunk))
    .catch((err) => wire.sendError(frame.id, 'INTERNAL', `session/tool-body failed: ${(err as Error).message}`, false))
}

export const sessionChildStatusProbe: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  try {
    const probe = frame.payload as ChildSessionStatusProbe
    // No handler wired (older/embedded daemon) ⇒ answer `found:false`, which the asking side
    // renders as "not your child" rather than a hard failure.
    const answer = (await deps.childSessionStatusProbe?.(probe)) ?? { found: false }
    wire.reply(frame, 'session/child-status/probe/ok', answer)
  } catch (err) {
    wire.sendError(frame.id, 'INTERNAL', `session/child-status/probe failed: ${(err as Error).message}`, false)
  }
}

export const sessionPullRequestFeedback: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  const req = frame.payload as SessionPullRequestFeedback
  try {
    const result = (await deps.pullRequestFeedback?.(req)) ?? {
      deliveryKey: req.deliveryKey,
      accepted: false,
      reason: 'not_ready' as const
    }
    wire.reply(frame, 'session/pull-request-feedback/result', result)
  } catch (err) {
    wire.sendError(frame.id, 'INTERNAL', `session/pull-request-feedback failed: ${(err as Error).message}`, true)
  }
}

export const sessionMeetingEvent: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  const req = frame.payload as SessionMeetingEvent
  try {
    if (!deps.meetingEvent) wire.log.warn(`cp: session/meeting-event ${req.eventId} has no handler here`)
    const result = (await deps.meetingEvent?.(req)) ?? { eventId: req.eventId, ok: false, code: 'unavailable' as const }
    if (!result.ok)
      wire.log.info(
        `cp: meeting event ${req.kind} ${req.seq} of meeting ${req.meetingId} not delivered: ${result.code}`
      )
    wire.reply(frame, 'session/meeting-event/result', result)
  } catch (err) {
    wire.log.warn(`cp: session/meeting-event ${req.eventId} failed: ${(err as Error).message}`)
    wire.sendError(frame.id, 'INTERNAL', `session/meeting-event failed: ${(err as Error).message}`, true)
  }
}

const NO_APPROVALS = { ok: false, code: 'unavailable', message: 'This daemon holds no approvals.' } as const

export const meetingApprovals: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  try {
    const result = (await deps.meetingApprovals?.(frame.payload as MeetingApprovalsRequest)) ?? NO_APPROVALS
    wire.reply(frame, 'meeting/approvals/result', result)
  } catch (err) {
    wire.sendError(frame.id, 'INTERNAL', `meeting/approvals failed: ${(err as Error).message}`, true)
  }
}

export const meetingUpcoming: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  try {
    const events = await deps.meetingUpcoming?.((frame.payload as MeetingUpcomingRequest).agentId)
    if (events) wire.reply(frame, 'meeting/upcoming/ok', { events })
    else wire.sendError(frame.id, 'SCOPE_DENIED', 'the agent is not on this daemon', false)
  } catch (err) {
    wire.sendError(frame.id, 'INTERNAL', `meeting/upcoming failed: ${(err as Error).message}`, false)
  }
}

export const meetingApprovalDecision: ControlHandler<SessionControlDeps> = async (frame: AnyFrame, deps, wire) => {
  try {
    const result = (await deps.meetingApprovalDecision?.(frame.payload as MeetingApprovalDecision)) ?? NO_APPROVALS
    wire.reply(frame, 'meeting/approval-decision/result', result)
  } catch (err) {
    wire.sendError(frame.id, 'INTERNAL', `meeting/approval-decision failed: ${(err as Error).message}`, true)
  }
}
