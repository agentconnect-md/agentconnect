// The Google Meet join module (meeting-notetaker.md §3, §4), and the meeting service runner's library (google-meeting-service.md §19).
export {
  ALONE_LEAVE_MS,
  JOIN_DEFAULTS,
  MeetingChatError,
  SILENCE_LEAVE_MS,
  UnsupportedError,
  chromeLauncher,
  desktopSession,
  joinMeeting,
  meetingDisplay,
  type BrowserLauncher,
  type BrowserSession,
  type ChatErrorCode,
  type JoinMeetingOptions,
  type MeetingJoin
} from './join.js'
export {
  DETAIL_MAX,
  contractStatus,
  isFinal,
  type JoinFailureReason,
  type JoinStatus,
  type MeetingFailureReason,
  type MeetingState,
  type SignInFailureReason
} from './status.js'
export {
  GOOGLE_SIGN_IN_URL,
  SIGN_IN_TICKET_COOKIE,
  SIGN_IN_TIMEOUT_MS,
  checkSignIn,
  hasGoogleSession,
  type SignInOptions
} from './sign-in.js'
export { PEOPLE_SCRIPT, UNKNOWN_PARTICIPANTS, participantRead, type ParticipantRead } from './people.js'
export { LEAVE_DEFAULTS, LeaveRules, type LeaveLimits, type LeaveReason } from './leave.js'
export { meetJoinUrl, meetUrl, parseMeetCode } from './meet-code.js'
export {
  chromeArgs,
  chromeCandidates,
  pulseGiven,
  findChrome,
  launchChrome,
  snapNameOf,
  snapProfileRoot,
  spkiList,
  type DevtoolsChannel,
  type SnapProbe,
  type ChromeProcess,
  type LaunchChromeOptions
} from './chrome.js'
export {
  DEFAULT_SCREEN,
  findXvfb,
  startXvfb,
  xvfbArgs,
  type ScreenSize,
  type XvfbHandle,
  type XvfbOptions
} from './xvfb.js'
export {
  HumanInput,
  aimPoint,
  moveDurationMs,
  pointerPath,
  systemClock,
  type Clock,
  type InputSink,
  type KeyInput,
  type MouseInput,
  type Point,
  type Rect,
  type Rng
} from './input.js'
export { CdpConnection, CdpError } from './cdp.js'
export {
  CAPTION_SETTLE_MS,
  CAPTIONS_OFF,
  CAPTIONS_ON,
  CAPTIONS_SCRIPT,
  CaptionWatch,
  captionsTake,
  readTaken,
  type Caption,
  type CaptionBatch
} from './captions.js'
export {
  CdpMeetPage,
  type Control,
  type ControlHit,
  type CookieSeen,
  type CookieToSet,
  type MeetPage,
  type PageLocation,
  type PageSnapshot
} from './page.js'
export {
  AUDIO_COMMANDS,
  CHUNK_MS,
  ChunkStore,
  HeldCaptions,
  MAX_HELD_CHUNKS,
  MeetingAudioCapture,
  PulseServer,
  Recorder,
  SAMPLE_RATE,
  meetingAudioReply,
  missingAudioCommands,
  opusenc,
  pulseDir,
  systemTools,
  type AudioChunk,
  type AudioRead,
  type AudioTools,
  type MeetingAudioSession,
  type RunningProcess
} from './audio.js'
export {
  PAGE_AUDIO_MIME,
  PAGE_AUDIO_FUNCTION,
  PAGE_AUDIO_PEERS_MS,
  PageAudioSession,
  PageAudioWatch,
  readAudioTaken,
  type PageAudioChunk
} from './page-audio.js'
