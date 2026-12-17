// The join's status types: the protocol's meeting contract (meeting-notetaker.md §4.1) minus the caller's meetingId, plus sign-in failures.
import {
  MEETING_DETAIL_MAX,
  type MeetingFailureReason,
  type MeetingState,
  type MeetingStatus
} from '@agentconnect.md/protocol/meetings'

export type { MeetingFailureReason, MeetingState } from '@agentconnect.md/protocol/meetings'

/** Only a signed-in join reports these (google-meeting-service.md §6, §15): a failed sign-in, or an IdP the browser cannot reach. */
export type SignInFailureReason = 'sign_in_failed' | 'idp_unreachable'

export type JoinFailureReason = MeetingFailureReason | SignInFailureReason

/** The contract's `MeetingStatus` without `meetingId`, which the caller owns, and with the sign-in reasons. */
export type JoinStatus = Omit<MeetingStatus, 'meetingId' | 'reason'> & { reason?: JoinFailureReason }

/** The longest `detail` the contract carries. */
export const DETAIL_MAX = MEETING_DETAIL_MAX

export const isFinal = (state: MeetingState): boolean => state === 'ended' || state === 'failed'

/** A status in the old contract's terms: a guest join never signs in, so a sign-in reason reads as `internal` there. */
export function contractStatus(status: JoinStatus): Omit<MeetingStatus, 'meetingId'> {
  const { reason, ...rest } = status
  if (reason === undefined) return rest
  return { ...rest, reason: reason === 'sign_in_failed' || reason === 'idp_unreachable' ? 'internal' : reason }
}
