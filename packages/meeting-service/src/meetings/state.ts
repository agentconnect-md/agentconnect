// The meeting state machine of google-meeting-service.md §11, as a pure function of what the current attempt reports.
import type {
  AttemptReason,
  AttemptState,
  AttemptStep,
  MeetingEndReason,
  MeetingEventKind,
  MeetingServiceState
} from '@agentconnect.md/protocol'

export interface MeetingFacts {
  state: MeetingServiceState
  admitted: boolean
  restarts: number
}

export interface AttemptReport {
  state: AttemptState
  step?: AttemptStep
  reason?: AttemptReason
  /** When the runner saw it, epoch ms; a replayed frame arrives later than it happened. */
  at?: number
}

/** What a report does to the meeting; `retry` asks for another account, `restart` for a new attempt of the same meeting. */
export type MeetingStep =
  | { kind: 'none' }
  | {
      kind: 'move'
      to: MeetingServiceState
      reason?: MeetingEndReason
      event?: MeetingEventKind
      firstAdmission?: boolean
    }
  | { kind: 'retry'; markAccount: boolean }
  | { kind: 'restart' }

const LIVE: readonly MeetingServiceState[] = ['joining', 'waiting', 'in_call', 'rejoining']
export const isLive = (state: MeetingServiceState): boolean => LIVE.includes(state)

/** Reasons an attempt may end the call with; anything else from an admitted meeting is a fault. */
const ORDINARY_END: readonly AttemptReason[] = ['meeting_ended', 'removed', 'alone', 'silent', 'max_duration']

/** Someone asked the bot to leave: the meeting ends wherever the bot was, before admission too (§11). */
const ASKED_TO_LEAVE: readonly AttemptReason[] = ['left', 'operator_ended']

/** Reasons a join can fail with before admission (§11). */
const JOIN_FAILURE: readonly AttemptReason[] = [
  'refused',
  'meeting_not_found',
  'join_timeout',
  'network_error',
  'signed_out',
  'denied',
  'waiting_timeout',
  'pod_lost',
  'no_account'
]

export function step(meeting: MeetingFacts, report: AttemptReport, opts: { rejoinMax: number }): MeetingStep {
  if (!isLive(meeting.state)) return { kind: 'none' }
  const { state, reason } = report
  switch (state) {
    case 'assigned':
    case 'signing_in':
      return { kind: 'none' }
    // A knock that Google turned into a sign-in leaves the waiting room until a real one shows again.
    case 'joining':
      return meeting.state === 'waiting' ? { kind: 'move', to: 'joining' } : { kind: 'none' }
    case 'waiting':
      return meeting.state === 'joining' ? { kind: 'move', to: 'waiting' } : { kind: 'none' }
    case 'in_call':
      if (meeting.state === 'in_call') return { kind: 'none' }
      if (meeting.state === 'rejoining') return { kind: 'move', to: 'in_call' }
      return { kind: 'move', to: 'in_call', event: 'admitted', firstAdmission: true }
    case 'ended':
    case 'failed':
      return ended(meeting, reason, opts)
  }
}

function ended(meeting: MeetingFacts, reason: AttemptReason | undefined, opts: { rejoinMax: number }): MeetingStep {
  // A sign-in that failed, or an IdP that could not be reached, tries the next account; only the first marks the account (§6, §15).
  if (reason === 'sign_in_failed' || reason === 'idp_unreachable') {
    if (!meeting.admitted) return { kind: 'retry', markAccount: reason === 'sign_in_failed' }
    return meeting.restarts < opts.rejoinMax ? { kind: 'restart' } : fail('browser_crashed')
  }
  if (reason && ASKED_TO_LEAVE.includes(reason))
    return { kind: 'move', to: 'ended', reason: reason as MeetingEndReason, event: 'ended' }
  if (meeting.state === 'in_call') {
    if (reason && ORDINARY_END.includes(reason))
      return { kind: 'move', to: 'ended', reason: reason as MeetingEndReason, event: 'ended' }
    // A browser that dies in the call is restarted while restarts are left (§5.5).
    if (reason === 'pod_lost' || reason === 'browser_crashed' || reason === undefined || reason === 'stale')
      return meeting.restarts < opts.rejoinMax
        ? { kind: 'restart' }
        : fail(reason === 'pod_lost' ? 'pod_lost' : 'browser_crashed')
    return { kind: 'move', to: 'ended', reason: 'meeting_ended', event: 'ended' }
  }
  if (meeting.state === 'rejoining') {
    if (reason === 'meeting_ended' || reason === 'removed')
      return { kind: 'move', to: 'ended', reason: 'meeting_ended', event: 'ended' }
    return meeting.restarts < opts.rejoinMax
      ? { kind: 'restart' }
      : fail(reason === 'pod_lost' ? 'pod_lost' : 'browser_crashed')
  }
  // joining or waiting: the join failed.
  const why: MeetingEndReason = reason && JOIN_FAILURE.includes(reason) ? (reason as MeetingEndReason) : 'join_timeout'
  return fail(why)
}

const fail = (reason: MeetingEndReason): MeetingStep => ({ kind: 'move', to: 'failed', reason, event: 'failed' })
