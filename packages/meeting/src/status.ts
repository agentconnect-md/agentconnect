// Local mirrors of the protocol's meeting types (meeting-notetaker.md §4.1); switch to the protocol import once it ships them.

/** Where a join stands. */
export type MeetingState = 'joining' | 'waiting' | 'in_call' | 'ended' | 'failed'

/** Why a join failed; the join module itself produces a subset of these. */
export type MeetingFailureReason =
  | 'refused'
  | 'denied'
  | 'admit_timeout'
  | 'no_guests'
  | 'invalid_meeting'
  | 'browser_lost'
  | 'unsupported'
  | 'computer_unavailable'
  | 'computer_stopped'
  | 'daemon_stopped'
  | 'no_credential'
  | 'internal'

/** The contract's `MeetingStatus` without `meetingId`, which the caller owns. */
export interface JoinStatus {
  state: MeetingState
  reason?: MeetingFailureReason
  // At most 500 characters.
  detail?: string
  attempts: number
  knockedAt?: string
  joinedAt?: string
  endedAt?: string
}

/** The longest `detail` the contract carries. */
export const DETAIL_MAX = 500

export const isFinal = (state: MeetingState): boolean => state === 'ended' || state === 'failed'
