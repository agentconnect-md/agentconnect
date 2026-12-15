// The join's status types: the protocol's meeting contract (meeting-notetaker.md §4.1) minus the caller's meetingId.
import { MEETING_DETAIL_MAX, type MeetingState, type MeetingStatus } from '@agentconnect.md/protocol/meetings'

export type { MeetingFailureReason, MeetingState } from '@agentconnect.md/protocol/meetings'

/** The contract's `MeetingStatus` without `meetingId`, which the caller owns. */
export type JoinStatus = Omit<MeetingStatus, 'meetingId'>

/** The longest `detail` the contract carries. */
export const DETAIL_MAX = MEETING_DETAIL_MAX

export const isFinal = (state: MeetingState): boolean => state === 'ended' || state === 'failed'
