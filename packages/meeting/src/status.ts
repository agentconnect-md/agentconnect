// The join's status types: the protocol's meeting contract (meeting-notetaker.md §4.1) minus the caller's meetingId, plus sign-in failures.
import {
  MEETING_DETAIL_MAX,
  type MeetingFailureReason,
  type MeetingState,
  type MeetingStatus
} from '@agentconnect.md/protocol/meetings'

export type { MeetingFailureReason, MeetingState } from '@agentconnect.md/protocol/meetings'

/** Only a signed-in join reports these (google-meeting-service.md §6, §15): a failed sign-in, an IdP the browser cannot reach, or Google asking the account for a password, code, phone or second factor. */
export type SignInFailureReason = 'sign_in_failed' | 'idp_unreachable' | 'account_challenged'

/** A page that would not load after a few tries, or a sign-in Google asked for again and the bot could not give. */
export type LoadFailureReason = 'network_error' | 'signed_out'

export type JoinFailureReason = MeetingFailureReason | SignInFailureReason | LoadFailureReason

/** The contract's `MeetingStatus` without `meetingId`, which the caller owns, and with the sign-in reasons. */
export type JoinStatus = Omit<MeetingStatus, 'meetingId' | 'reason'> & { reason?: JoinFailureReason }

/** The longest `detail` the contract carries. */
export const DETAIL_MAX = MEETING_DETAIL_MAX

export const isFinal = (state: MeetingState): boolean => state === 'ended' || state === 'failed'

const RUNNER_ONLY: readonly JoinFailureReason[] = [
  'sign_in_failed',
  'idp_unreachable',
  'account_challenged',
  'network_error',
  'signed_out'
]

/** A status in the old contract's terms, which has no sign-in or load reasons: those read as `internal` there. */
export function contractStatus(status: JoinStatus): Omit<MeetingStatus, 'meetingId'> {
  const { reason, ...rest } = status
  if (reason === undefined) return rest
  return { ...rest, reason: RUNNER_ONLY.includes(reason) ? 'internal' : (reason as MeetingFailureReason) }
}
