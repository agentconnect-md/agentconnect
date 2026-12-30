// What a join reports: its state, why it failed, and when it knocked, joined and ended.

/** Why a join as a guest or as an account failed. */
export type MeetingFailureReason =
  'refused' | 'denied' | 'admit_timeout' | 'no_guests' | 'invalid_meeting' | 'browser_lost' | 'unsupported' | 'internal'

export type MeetingState = 'joining' | 'waiting' | 'in_call' | 'ended' | 'failed'

/** Only a signed-in join reports these (google-meeting-service.md §6, §15): a failed sign-in, an IdP the browser cannot reach, or Google asking the account for a password, code, phone or second factor. */
export type SignInFailureReason = 'sign_in_failed' | 'idp_unreachable' | 'account_challenged'

/** A page that would not load after a few tries, or a sign-in Google asked for again and the bot could not give. */
export type LoadFailureReason = 'network_error' | 'signed_out'

/** Meet's tab left a running call for Google's sign-in page: the bot was neither removed nor did the meeting end (google-meeting-service.md §5.5). */
export type CallFailureReason = 'call_lost'

export type JoinFailureReason = MeetingFailureReason | SignInFailureReason | LoadFailureReason | CallFailureReason

export interface JoinStatus {
  state: MeetingState
  reason?: JoinFailureReason
  detail?: string
  // Join attempts so far, each with a fresh browser profile.
  attempts: number
  // ISO times.
  knockedAt?: string
  joinedAt?: string
  endedAt?: string
}

/** The longest `detail` a status carries. */
export const DETAIL_MAX = 500

export const isFinal = (state: MeetingState): boolean => state === 'ended' || state === 'failed'
