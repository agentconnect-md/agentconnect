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
  /** The current attempt's account; null for a guest. */
  account: string | null
  /** Whether any of the meeting's attempts was seen in the waiting room. */
  knocked: boolean
  /** The browser last in the call lost it to Google's sign-in page, rather than dying (§5.5). */
  lost?: boolean
  /** It had come back from such a loss shortly before, while its account is in another meeting too: the two may be putting each other out. */
  lostAgain?: boolean
  /** The meeting's earlier attempts before admission, oldest first: whose account, and why each ended. */
  earlier: readonly { accountId: string | null; reason: string | null }[]
}

/** Browsers a guest join may use in all, each after the last one failed (§12.8). */
export const GUEST_TRIES = 3
/** Browsers one account may use for one join, each signing in from the start with a fresh ticket (§12.8). */
export const ACCOUNT_TRIES = 2
/** The pause between a failed try and the next one with the same account, or as a guest again. */
export const JOIN_RETRY_WAIT_MS = 30_000
/** The least time between the starts of two browsers that sign in to one account: 2 s apart both lost their first try, 14 s apart none did (§12.3). */
export const SIGN_IN_GAP_MS = 15_000
/** A call lost again this soon after the bot came back, with its account in another meeting too, is given up (§5.5). */
export const LOST_AGAIN_MS = 10 * 60_000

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
      markAccount?: boolean
    }
  | { kind: 'retry'; markAccount: boolean }
  | { kind: 'again' }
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
  'account_challenged',
  'browser_crashed',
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

/** A guest's Google refusal is tried again up to GUEST_TRIES, but these only once in the whole join. */
const ONCE: readonly string[] = ['network_error', 'browser_crashed']
/** What one account's join tries again, once, in a fresh browser. */
const ACCOUNT_AGAIN: readonly string[] = ['sign_in_failed', 'signed_out', 'network_error', 'browser_crashed']

function ended(meeting: MeetingFacts, reason: AttemptReason | undefined, opts: { rejoinMax: number }): MeetingStep {
  // Google asked the account for more than its sign-in: stop at once, wherever the bot was, and mark it (§6).
  if (reason === 'account_challenged') return { ...fail('account_challenged'), markAccount: true }
  if (reason && ASKED_TO_LEAVE.includes(reason))
    return { kind: 'move', to: 'ended', reason: reason as MeetingEndReason, event: 'ended' }
  if (!meeting.admitted && (meeting.state === 'joining' || meeting.state === 'waiting'))
    return joinFailed(meeting, reason)
  // A restart that cannot sign in is restarted again while restarts are left (§5.5).
  const gone = reason === 'pod_lost' ? 'pod_lost' : meeting.lost ? 'call_lost' : 'browser_crashed'
  if (reason === 'sign_in_failed' || reason === 'idp_unreachable')
    return meeting.restarts < opts.rejoinMax ? { kind: 'restart' } : fail(gone)
  if (meeting.state === 'in_call') {
    if (reason && ORDINARY_END.includes(reason))
      return { kind: 'move', to: 'ended', reason: reason as MeetingEndReason, event: 'ended' }
    if (reason === 'call_lost' && meeting.lostAgain) return fail('call_lost')
    // A browser that dies in the call, or loses it, is restarted while restarts are left (§5.5).
    if (
      reason === 'pod_lost' ||
      reason === 'browser_crashed' ||
      reason === 'call_lost' ||
      reason === undefined ||
      reason === 'stale'
    )
      return meeting.restarts < opts.rejoinMax ? { kind: 'restart' } : fail(gone)
    return { kind: 'move', to: 'ended', reason: 'meeting_ended', event: 'ended' }
  }
  if (meeting.state === 'rejoining') {
    if (reason === 'meeting_ended') return { kind: 'move', to: 'ended', reason, event: 'ended' }
    // Somebody in the call who turns the bot away at the door means the same as one who removes it (§7.4).
    if (reason === 'removed' || reason === 'denied')
      return { kind: 'move', to: 'ended', reason: 'removed', event: 'ended' }
    return meeting.restarts < opts.rejoinMax ? { kind: 'restart' } : fail(gone)
  }
  return fail(joinFailureReason(reason, meeting.knocked))
}

// Before admission: a fresh browser for what may pass, a failed sign-in marked only at its account's last try, then the next account (§6, §12.8).
function joinFailed(meeting: MeetingFacts, reason: AttemptReason | undefined): MeetingStep {
  if (meeting.account === null) {
    const tries = meeting.earlier.length + 1
    const onceUsed = meeting.earlier.some((t) => t.reason !== null && ONCE.includes(t.reason))
    const again = reason === 'refused' || (!!reason && ONCE.includes(reason) && !onceUsed)
    if (again && tries < GUEST_TRIES) return { kind: 'again' }
  } else {
    const tries = meeting.earlier.filter((t) => t.accountId === meeting.account).length + 1
    if (reason && ACCOUNT_AGAIN.includes(reason) && tries < ACCOUNT_TRIES) return { kind: 'again' }
    if (reason === 'sign_in_failed' || reason === 'idp_unreachable')
      return { kind: 'retry', markAccount: reason === 'sign_in_failed' }
  }
  return fail(joinFailureReason(reason, meeting.knocked))
}

/** What a join that will not be tried again fails as: its own reason, a sign-in with no account left to try as `no_account`, else `join_timeout`. */
export function joinFailureReason(reason: AttemptReason | undefined, knocked: boolean): MeetingEndReason {
  // Google ends a long wait in the lobby on its account page: the account is fine, and nobody let the bot in (§12.3).
  if (reason === 'signed_out' && knocked) return 'waiting_timeout'
  if (reason && JOIN_FAILURE.includes(reason)) return reason as MeetingEndReason
  return reason === 'sign_in_failed' || reason === 'idp_unreachable' ? 'no_account' : 'join_timeout'
}

const fail = (reason: MeetingEndReason): Extract<MeetingStep, { kind: 'move' }> => ({
  kind: 'move',
  to: 'failed',
  reason,
  event: 'failed'
})
