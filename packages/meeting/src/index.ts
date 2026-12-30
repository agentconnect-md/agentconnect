// The Google Meet join, for a caller outside the runner such as scripts/try-join.ts (google-meeting-service.md §19).
export {
  MeetingChatError,
  joinMeeting,
  type ChatErrorCode,
  type JoinMeetingOptions,
  type JoinStep,
  type MeetingJoin
} from './join.js'
export type { JoinFailureReason, JoinStatus } from './status.js'
export type { SignInOptions } from './sign-in.js'
export type { ParticipantRead } from './people.js'
