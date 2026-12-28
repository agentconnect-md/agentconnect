// The standalone meeting service's wire contract (google-meeting-service.md §9): tokens, agent tools, runner frames and the event relay.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { AGENT_PERMISSION_MAX_OPTIONS, AGENT_PERMISSION_OPTION_ID_MAX, AgentPermissionOption } from './frames/agent.js'

/** The CP signs meeting-service tokens and relays its events (§9.1, §9.3); a daemon advertises it too, and gets the event frame only then. */
export const MEETING_SERVICE_FEATURE = 'meeting-service-v1'
/** The daemon opens a quick join's conversation from its first event, under the session id the CP fixed at the click (§14). */
export const MEETING_DIRECT_JOIN_FEATURE = 'meeting-direct-join-v1'
/** The daemon follows the call and answers in it on any runtime (§8.5), where v2 refused some; the CP sets `spn`, and relays `speech`, only toward one. */
export const MEETING_IN_CALL_FEATURE = 'meeting-in-call-v3'
/** The daemon knows a meeting that keeps no audio (§7.5); the CP joins with `record: 'none'` from the console only for one. */
export const MEETING_TRANSCRIBE_ONLY_FEATURE = 'meeting-transcribe-only-v1'
/** A daemon whose agents may look things up for a question in a call, where the meeting's requester allowed it (§8.5). */
export const MEETING_LOOKUPS_FEATURE = 'meeting-lookups-v1'
/** The daemon gives a meeting one session that hears the call, answers, keeps the notes and asks a member for approval (§8.5); the CP sets `spn` and `cht` for it. */
export const MEETING_SESSION_FEATURE = 'meeting-session-v1'
/** A daemon that answers `meeting/upcoming` (§14.1); the CP asks only one that says so. */
export const MEETING_UPCOMING_FEATURE = 'meeting-upcoming-v1'
/** The CP lets meetings record shared screens (§7.6); a daemon offers `record: 'screen'` only toward one. */
export const MEETING_SCREENS_FEATURE = 'meeting-screens-v1'

// ---------------------------------------------------------------- tokens (§9.1)

/** No session token outlives this. */
export const MEETING_SESSION_TOKEN_MAX_TTL_MS = 5 * 60_000
/** No routing ticket outlives this: the 4-hour cap, the final transcript and the outbox's day, with room. */
export const MEETING_ROUTE_TICKET_MAX_TTL_MS = 48 * 3_600_000

export const MEETING_SESSION_TOKEN_PREFIX = 'amtk1'
export const MEETING_ROUTE_TICKET_PREFIX = 'amrt1'

export const MEETING_TOKEN_SCOPES = ['join', 'use'] as const
export type MeetingTokenScope = (typeof MEETING_TOKEN_SCOPES)[number]
/** Only the CP signs this scope, for the console's read of an agent's recent meetings; it names no session (`ses: '*'`) and admits no tool. */
export const MEETING_STATUS_SCOPE = 'status'

const Id = z.string().min(1).max(256)
/** The longest meeting name the service keeps, as Meet's tab showed it. */
export const MEETING_TITLE_MAX = 200

/** How an agent's bot joins (google-meeting-service.md §14): signed in with a pool account, or as a guest. */
export const MEETING_JOIN_MODES = ['account', 'anonymous'] as const
export const MeetingJoinMode = z.enum(MEETING_JOIN_MODES)
export type MeetingJoinMode = z.infer<typeof MeetingJoinMode>

/** Who hosts a meeting, as set when the bot was sent; `unknown` is stored by the daemon alone and never sent (§8.5). */
export const MEETING_HOSTS = ['ours', 'other'] as const
export const MeetingHost = z.enum(MEETING_HOSTS)
export type MeetingHost = z.infer<typeof MeetingHost>

export const MeetingSessionTokenClaims = z
  .object({
    aud: z.literal('meeting'),
    kid: z.string().min(1).max(64),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
    scp: z.enum([...MEETING_TOKEN_SCOPES, MEETING_STATUS_SCOPE]),
    org: Id,
    agt: z.string().uuid(),
    ses: Id,
    dmn: z.string().uuid(),
    // `join` only: the requester, the agent's display name and the routing ticket.
    usr: Id.optional(),
    agn: z.string().min(1).max(128).optional(),
    // `join` only: the name that asks the agent a question in the call, set only where one can be answered (§8.5).
    spn: z.string().min(1).max(128).optional(),
    // `join` only, never without `spn`: what others type in the chat is kept (§8.2).
    cht: z.literal(true).optional(),
    rte: z.string().min(1).max(4096).optional(),
    // `join` only: how the bot joins; absent reads as `account`.
    jm: MeetingJoinMode.optional(),
    // `join` only: shared screens may be recorded (§7.6).
    scr: z.boolean().optional()
  })
  .strip()
  .refine((c) => c.scp !== 'join' || (c.usr !== undefined && c.agn !== undefined && c.rte !== undefined), {
    message: 'a join token names its requester, agent name and routing ticket'
  })
  .refine((c) => c.cht === undefined || c.spn !== undefined, {
    message: 'a chat is kept only where questions are answered'
  })
  .refine((c) => (c.scp === MEETING_STATUS_SCOPE) === (c.ses === '*'), {
    message: 'a status token, and only a status token, names no session'
  })
  .refine((c) => c.exp > c.iat && c.exp - c.iat <= MEETING_SESSION_TOKEN_MAX_TTL_MS, {
    message: 'token lifetime out of range'
  })
export type MeetingSessionTokenClaims = z.infer<typeof MeetingSessionTokenClaims>

export const MeetingRouteTicketClaims = z
  .object({
    tid: z.string().uuid(),
    org: Id,
    agt: z.string().uuid(),
    ses: Id,
    usr: Id,
    // The console's join allowed internal lookups (§8.5).
    lk: z.literal(true).optional(),
    // Who hosts, as the console's join said (§8.5).
    hst: MeetingHost.optional(),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive()
  })
  .strip()
  .refine((c) => c.exp > c.iat && c.exp - c.iat <= MEETING_ROUTE_TICKET_MAX_TTL_MS, {
    message: 'ticket lifetime out of range'
  })
export type MeetingRouteTicketClaims = z.infer<typeof MeetingRouteTicketClaims>

const MAX_TOKEN_CHARS = 8192

interface TokenCodec<T> {
  sign(claims: T, key: Buffer): string
  read(token: string): T | null
  verify(token: string, key: (kid: string | undefined) => Buffer | undefined, now: number): T | null
}

function hmacCodec<T extends { exp: number; kid?: string }>(
  prefix: string,
  domain: string,
  schema: z.ZodType<T>
): TokenCodec<T> {
  const mac = (key: Buffer, signed: string): Buffer =>
    createHmac('sha256', key)
      .update(domain + signed)
      .digest()
  const read = (token: string): T | null => {
    if (token.length > MAX_TOKEN_CHARS) return null
    const parts = token.split('.')
    if (parts.length !== 3 || parts[0] !== prefix) return null
    try {
      const parsed = schema.safeParse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }
  return {
    sign(claims, key) {
      const signed = `${prefix}.${Buffer.from(JSON.stringify(schema.parse(claims))).toString('base64url')}`
      return `${signed}.${mac(key, signed).toString('base64url')}`
    },
    read,
    verify(token, key, now) {
      const claims = read(token)
      if (!claims || !(claims.exp > now)) return null
      const secret = key(claims.kid)
      if (!secret) return null
      const at = token.lastIndexOf('.')
      const presented = Buffer.from(token.slice(at + 1), 'base64url')
      const expected = mac(secret, token.slice(0, at))
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null
      return claims
    }
  }
}

/** The shortest session-token key either side accepts. */
export const MEETING_TOKEN_KEY_MIN_BYTES = 32

export interface MeetingTokenKey {
  kid: string
  key: Buffer
}

/** A key's `kid` is a digest of the key, so the CP and the service agree on it with no second setting. */
export const meetingTokenKeyId = (key: Buffer): string =>
  createHash('sha256').update('agentconnect/meeting-token-key-id/v1\n').update(key).digest('base64url').slice(0, 16)

/** The shared key file: one key per line, the first signs and every one verifies, so a rotation can overlap; short lines are skipped. */
export function parseMeetingTokenKeys(text: string): MeetingTokenKey[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => Buffer.byteLength(line) >= MEETING_TOKEN_KEY_MIN_BYTES)
    .map((line) => {
      const key = Buffer.from(line, 'utf8')
      return { kid: meetingTokenKeyId(key), key }
    })
}

/** The session token the CP signs and the service verifies; a bearer credential, never logged. */
export const meetingSessionToken = hmacCodec(
  MEETING_SESSION_TOKEN_PREFIX,
  'agentconnect/meeting-session-token/v1\n',
  MeetingSessionTokenClaims
)

/** The routing ticket only the CP can sign or read back; the service stores and returns it opaque. */
export const meetingRouteTicket = hmacCodec(
  MEETING_ROUTE_TICKET_PREFIX,
  'agentconnect/meeting-route-ticket/v1\n',
  MeetingRouteTicketClaims
)

// ---------------------------------------------------------------- agent tools (§9.2)

export const MEETING_SERVICE_STATES = ['joining', 'waiting', 'in_call', 'rejoining', 'ended', 'failed'] as const
export const MeetingServiceState = z.enum(MEETING_SERVICE_STATES)
export type MeetingServiceState = z.infer<typeof MeetingServiceState>

/** Live states: a meeting in one of them holds its organization's code (§10.1). */
export const MEETING_LIVE_STATES = ['joining', 'waiting', 'in_call', 'rejoining'] as const

/** Why a meeting ended or failed (§11). */
export const MEETING_END_REASONS = [
  'no_account',
  'refused',
  'meeting_not_found',
  'join_timeout',
  // A page that would not load after a few tries, or Google asking again for a sign-in the bot could not give.
  'network_error',
  'signed_out',
  // Google asked the bot's account for a password, code, phone or second factor: never retried, the account is marked.
  'account_challenged',
  'pod_lost',
  'denied',
  'waiting_timeout',
  'left',
  'operator_ended',
  'browser_crashed',
  'meeting_ended',
  'removed',
  'alone',
  'silent',
  'max_duration'
] as const
export const MeetingEndReason = z.enum(MEETING_END_REASONS)
export type MeetingEndReason = z.infer<typeof MeetingEndReason>

/** The six tools an agent is listed (§8.2). */
export const MEETING_AGENT_TOOL_NAMES = [
  'joinMeeting',
  'getMeeting',
  'leaveMeeting',
  'readTranscript',
  'getRecording',
  'sendChat'
] as const

/** Every tool the service serves: the six, and the daemon's own calls: keepRecording for saveMeetingNotes (§8.4), and turnScreen and turnAudio for the session that answers in the call (§8.5). */
export const MEETING_TOOL_NAMES = [...MEETING_AGENT_TOOL_NAMES, 'keepRecording', 'turnScreen', 'turnAudio'] as const
export type MeetingToolName = (typeof MEETING_TOOL_NAMES)[number]

export const MEETING_TOOL_ERROR_CODES = [
  'forbidden',
  'not_found',
  'invalid_url',
  'already_joined',
  'busy',
  'no_account',
  'not_in_call',
  'too_long',
  'rate_limited',
  'chat_disabled',
  'not_ready',
  'expired',
  'unavailable'
] as const
export const MeetingToolErrorCode = z.enum(MEETING_TOOL_ERROR_CODES)
export type MeetingToolErrorCode = z.infer<typeof MeetingToolErrorCode>

export const MeetingToolError = z.object({ code: MeetingToolErrorCode, message: z.string() })
export type MeetingToolError = z.infer<typeof MeetingToolError>

/** What a join asked to keep at first (§7.5): the audio and the transcript, with `screen` also what is shared on screen (§7.6), with `none` the transcript alone. */
export const MeetingRecord = z.enum(['audio', 'screen', 'none'])
export type MeetingRecord = z.infer<typeof MeetingRecord>

const MeetingId = z.string().uuid()
const Iso = z.string().datetime()

export const JoinMeetingInput = z.object({
  url: z.string().min(1).max(2048),
  // Absent keeps the audio.
  record: MeetingRecord.optional(),
  idempotencyKey: z.string().min(1).max(128).optional()
})
export type JoinMeetingInput = z.infer<typeof JoinMeetingInput>
export const JoinMeetingOutput = z.object({
  meetingId: MeetingId,
  state: MeetingServiceState,
  created: z.boolean(),
  // What the meeting returned keeps, which is not always what was asked; absent from a service that always records.
  record: MeetingRecord.optional()
})

export const MeetingRef = z.object({ meetingId: MeetingId })

/** Whether somebody in the call carries a mark of a non-member; `unknown` while the marks cannot be read (§8.5). */
export const MeetingOutsiders = z.enum(['none', 'some', 'unknown'])
export type MeetingOutsiders = z.infer<typeof MeetingOutsiders>

/** Who is in the call now by Meet's own list, the bot left out, who shares a screen and who is speaking: names as the call shows them, null for one Meet has not named; a list is null while it is not known (§8.5). */
export const MeetingCallNow = z.object({
  people: z.array(z.string().max(256)).max(500).nullable(),
  sharing: z.array(z.string().max(256).nullable()).max(500).nullable(),
  speaking: z.array(z.string().max(256).nullable()).max(500).nullable(),
  // Absent reads as `unknown`.
  outsiders: MeetingOutsiders.optional()
})
export type MeetingCallNow = z.infer<typeof MeetingCallNow>

export const GetMeetingOutput = z.object({
  meetingId: MeetingId,
  // The Google Meet code; absent from an older service.
  code: z.string().max(64).optional(),
  // Meet's name for the meeting, once a browser has read it.
  title: z.string().max(MEETING_TITLE_MAX).optional(),
  state: MeetingServiceState,
  reason: z.string().optional(),
  createdAt: Iso,
  admittedAt: Iso.optional(),
  endedAt: Iso.optional(),
  readyAt: Iso.optional(),
  // Browsers tried to get in, while it was never admitted; a join tried again after a failure reads 2 or more.
  tries: z.number().int().positive().optional(),
  restarts: z.number().int().nonnegative(),
  transcript: z.enum(['none', 'live', 'final']),
  record: MeetingRecord.optional(),
  recording: z.enum(['none', 'recording', 'ready', 'partial']),
  // Whether audio is recorded now; absent from a service without its switch (§7.5).
  audio: z.object({ on: z.boolean() }).optional(),
  // Shared screens: whether they are recorded now, the finished videos, and whether one was lost; absent where they may not be recorded (§7.6).
  screens: z.object({ on: z.boolean(), files: z.number().int().nonnegative(), partial: z.boolean() }).optional(),
  // Absent while the bot is not in the call, or its browser cannot be reached.
  call: MeetingCallNow.optional()
})
export type GetMeetingOutput = z.infer<typeof GetMeetingOutput>

export const LeaveMeetingOutput = z.object({ state: MeetingServiceState })

export const TRANSCRIPT_GAP_REASONS = ['browser_restarted', 'pod_lost', 'transcription_failed'] as const

export const ReadTranscriptInput = z.object({
  meetingId: MeetingId,
  after: z.number().int().optional(),
  limit: z.number().int().min(1).max(500).optional()
})
export const TranscriptSegmentOut = z.union([
  // Typed in the meeting's chat; first, since the speech form would drop `chat`.
  z.object({
    seq: z.number().int(),
    startMs: z.number().int(),
    endMs: z.number().int(),
    speaker: z.string().optional(),
    text: z.string(),
    chat: z.literal(true),
    // Posted by the agent.
    own: z.literal(true).optional(),
    mentioned: z.literal(true).optional(),
    liveSeq: z.number().int().optional()
  }),
  z.object({
    seq: z.number().int(),
    startMs: z.number().int(),
    endMs: z.number().int(),
    speaker: z.string().optional(),
    text: z.string(),
    // The agent's name was said in it (§8.5).
    mentioned: z.literal(true).optional(),
    // In the final version, its `seq` during the call; absent on what was understood only afterwards.
    liveSeq: z.number().int().optional()
  }),
  z.object({
    seq: z.number().int(),
    startMs: z.number().int(),
    endMs: z.number().int(),
    gap: z.enum(TRANSCRIPT_GAP_REASONS)
  })
])
export const ReadTranscriptOutput = z.object({
  version: z.enum(['live', 'final']),
  segments: z.array(TranscriptSegmentOut),
  next: z.number().int().optional(),
  participants: z.array(z.string())
})
export type ReadTranscriptOutput = z.infer<typeof ReadTranscriptOutput>

/** Stretches of an audio file that have sound, on the meeting's clock; absent when all of it has (§7.5). */
export const MeetingSound = z.array(z.object({ startMs: z.number().int(), endMs: z.number().int() }))
export type MeetingSound = z.infer<typeof MeetingSound>

export const GetRecordingOutput = z.object({
  partial: z.boolean(),
  files: z.array(
    z.object({
      kind: z.enum(['audio', 'transcript', 'video']),
      part: z.number().int().positive(),
      // A video's: which share of the browser's part it shows, and whose (§7.6).
      share: z.number().int().positive().optional(),
      presenter: z.string().optional(),
      startMs: z.number().int().optional(),
      endMs: z.number().int().optional(),
      sound: MeetingSound.optional(),
      url: z.string().url(),
      contentType: z.string(),
      bytes: z.number().int().nonnegative(),
      expiresAt: Iso
    })
  )
})
export type GetRecordingOutput = z.infer<typeof GetRecordingOutput>

export const SendChatInput = z.object({ meetingId: MeetingId, text: z.string().min(1) })
export const SendChatOutput = z.object({ sent: z.literal(true), at: Iso })

/** The switch for shared screens, used for somebody in the call; `askedAtMs` is when they asked, on the transcript's clock, so that it never undoes a later use (§7.6). */
export const TurnScreenInput = z.object({
  meetingId: MeetingId,
  on: z.boolean(),
  askedAtMs: z.number().int().nonnegative()
})
export type TurnScreenInput = z.infer<typeof TurnScreenInput>
/** How the switch then stands, and whether this changed it. */
export const TurnScreenOutput = z.object({ on: z.boolean(), changed: z.boolean() })
export type TurnScreenOutput = z.infer<typeof TurnScreenOutput>
/** The switch for audio, used in the same way (§7.5). */
export const TurnAudioInput = TurnScreenInput
export type TurnAudioInput = TurnScreenInput
export const TurnAudioOutput = TurnScreenOutput
export type TurnAudioOutput = TurnScreenOutput

/** `kept: false` only after the owner and readiness checks passed, on a deployment that cannot keep files; `files` counts the audio parts. */
export const KeepRecordingOutput = z.object({ kept: z.boolean(), files: z.number().int().nonnegative() })
export type KeepRecordingOutput = z.infer<typeof KeepRecordingOutput>

// ---------------------------------------------------------------- runner (§9.4)

/** A runner whose token fails review is closed with this and exits. */
export const RUNNER_CLOSE_UNAUTHORIZED = 4401
/** A warm pod's runner, before its pod is recorded as claimed, is closed with this and dials again. */
export const RUNNER_CLOSE_NOT_CLAIMED = 4409
/** A frame could not be stored: the runner reconnects and resends from the last acknowledgement. */
export const RUNNER_CLOSE_REPLAY = 4422
/** The most browser containers one meeting pod may run, and so the most slot audiences a review asks about. */
export const RUNNER_SLOTS_MAX = 32
/** Each browser container's projected token names its own slot, so a container cannot speak for a sibling (§9.1). */
export const runnerTokenAudience = (slot: number): string => `ac-meeting-service:slot-${slot}`

export const ATTEMPT_STATES = ['assigned', 'signing_in', 'joining', 'waiting', 'in_call', 'ended', 'failed'] as const
export const AttemptState = z.enum(ATTEMPT_STATES)
export type AttemptState = z.infer<typeof AttemptState>
/** Where the browser is within its state: starting, at Google's sign-in, opening the meeting, or on Meet's join screen. */
export const ATTEMPT_STEPS = ['browser', 'sign_in', 'opening', 'prejoin'] as const
export const AttemptStep = z.enum(ATTEMPT_STEPS)
export type AttemptStep = z.infer<typeof AttemptStep>

/** Why an attempt ended or failed, as the runner reports it; `sign_in_failed` and `idp_unreachable` are kept apart (§15). */
export const ATTEMPT_REASONS = [...MEETING_END_REASONS, 'sign_in_failed', 'idp_unreachable', 'stale'] as const
export const AttemptReason = z.enum(ATTEMPT_REASONS)
export type AttemptReason = z.infer<typeof AttemptReason>

/** The leave thresholds the runner applies without the service (§7.4). */
export const RunnerLimits = z.object({
  joinTimeoutMs: z.number().int().positive(),
  waitingTimeoutMs: z.number().int().positive(),
  signInTimeoutMs: z.number().int().positive(),
  aloneLeaveMs: z.number().int().positive(),
  silenceLeaveMs: z.number().int().positive(),
  silenceThresholdDb: z.number(),
  maxDurationMs: z.number().int().positive(),
  // The fixed chunk length runners of older images cut to; a runner given the two below cuts at pauses instead.
  chunkMs: z.number().int().positive(),
  // Silence that ends an utterance, and its longest length (§7.2).
  utteranceSilenceMs: z.number().int().positive().optional(),
  utteranceMaxMs: z.number().int().positive().optional(),
  // Whether the runner takes each speaker's audio from the page, falling back to the mixed audio (§7.2).
  speakerAudio: z.boolean().optional(),
  display: z.object({ width: z.number().int().positive(), height: z.number().int().positive() })
})
export type RunnerLimits = z.infer<typeof RunnerLimits>

const N = z.number().int().nonnegative()
const AttemptId = z.string().uuid()
const At = z.number().int().nonnegative()

export const RunnerHello = z.object({
  type: z.literal('runner/hello'),
  podName: z.string().min(1).max(253),
  podIp: z.string().min(1).max(64),
  nodeName: z.string().max(253),
  slot: z.number().int().nonnegative(),
  // The browser containers of the pod, as the runner's template says.
  slots: z.number().int().positive().max(RUNNER_SLOTS_MAX).optional(),
  version: z.string().max(64),
  attempt: z.object({ attemptId: AttemptId, state: AttemptState }).optional()
})
export const RunnerHeartbeat = z.object({
  type: z.literal('runner/heartbeat'),
  attemptId: AttemptId.optional(),
  state: z.union([AttemptState, z.literal('idle')])
})
export const SlotState = z.object({
  type: z.literal('slot/state'),
  n: N,
  attemptId: AttemptId,
  state: AttemptState,
  // Within the state; a report without one clears the last.
  step: AttemptStep.optional(),
  reason: AttemptReason.optional(),
  at: At,
  egressIp: z.string().max(64).optional()
})
export const SlotObservation = z.object({
  type: z.literal('slot/observation'),
  n: N,
  attemptId: AttemptId,
  at: At,
  count: z.number().int().nonnegative().nullable(),
  participants: z.array(z.string().max(256)).max(500).nullable(),
  levelDb: z.number(),
  // The meeting's name as Meet's tab shows it in the call, when it is not just the code.
  title: z.string().min(1).max(MEETING_TITLE_MAX).optional()
})
/** One speaker's utterance, or a chunk of the mixed audio after a fallback (google-meeting-service.md §7.2). */
export const AUDIO_SOURCES = ['speaker', 'mixed'] as const
export const AudioSource = z.enum(AUDIO_SOURCES)
export type AudioSource = z.infer<typeof AudioSource>
/** Where a speaker's name came from: Meet's participant list, or the captions' speaker. */
export const SpeakerNamedBy = z.enum(['meet', 'captions'])
export const AudioSpeaker = z.object({ name: z.string().min(1).max(256), by: SpeakerNamedBy })
export type AudioSpeaker = z.infer<typeof AudioSpeaker>
/** Header of an utterance or chunk; the Ogg Opus bytes follow as one binary frame. A header without `source` reads as `mixed`. */
export const SlotAudio = z.object({
  type: z.literal('slot/audio'),
  n: N,
  attemptId: AttemptId,
  seq: N,
  startMs: N,
  durationMs: N,
  bytes: z
    .number()
    .int()
    .positive()
    .max(4 * 1024 * 1024),
  source: AudioSource.optional(),
  speaker: AudioSpeaker.optional()
})
/** Audio the runner dropped while the service was away: its times and speaker only, retried from the recording (§5.4). */
export const SlotMissed = z.object({
  type: z.literal('slot/missed'),
  n: N,
  attemptId: AttemptId,
  seq: N,
  startMs: N,
  durationMs: N,
  source: AudioSource,
  speaker: AudioSpeaker.optional()
})
export const SlotCrashed = z.object({
  type: z.literal('slot/crashed'),
  n: N,
  attemptId: AttemptId,
  what: z.enum(['browser', 'recorder']),
  at: At
})
/** Google asked the bot to sign in again after it opened the meeting: one more ticket for the same attempt (google-meeting-service.md §12.3). */
export const SlotReauth = z.object({
  type: z.literal('slot/reauth'),
  n: N,
  attemptId: AttemptId,
  at: At
})
/** Who used the switch for audio or for shared screens: the join itself, a typed or a spoken command, the agent for somebody in the call, the console, or the runner after a fault (§7.6). */
export const RecordingSwitchBy = z.enum(['join', 'chat', 'voice', 'agent', 'console', 'fault'])
export type RecordingSwitchBy = z.infer<typeof RecordingSwitchBy>
/** The runner's switch for shared screens, as it stands after somebody used it. */
export const SlotScreen = z.object({
  type: z.literal('slot/screen'),
  n: N,
  attemptId: AttemptId,
  on: z.boolean(),
  by: RecordingSwitchBy,
  reason: z.string().max(64).optional()
})
/** The runner's switch for audio after somebody used it: from `at` on, on the attempt's clock, the file has sound or silence (§7.5). */
export const SlotAudioSwitch = z.object({
  type: z.literal('slot/audio/switch'),
  n: N,
  attemptId: AttemptId,
  on: z.boolean(),
  by: RecordingSwitchBy,
  at: N
})
/** The bot asked in the chat whether to record shared screens, which it does once per meeting. */
export const SlotScreenAsked = z.object({ type: z.literal('slot/screen/asked'), n: N, attemptId: AttemptId })
/** Who is in the call, shares and speaks, sent when it changed. */
export const SlotCall = MeetingCallNow.extend({ type: z.literal('slot/call'), n: N, attemptId: AttemptId })
/** The longest text the runner reports of a message somebody else typed. */
export const CHAT_MESSAGE_MAX = 4000
/** Something somebody else typed in the call's chat, once each; only where `slot/start` has `keepChat` (§8.2). */
export const SlotChatMessage = z.object({
  type: z.literal('slot/chat/message'),
  n: N,
  attemptId: AttemptId,
  // Meet's own id of the message.
  messageId: z.string().min(1).max(256),
  sender: z.string().min(1).max(256).optional(),
  text: z.string().min(1).max(CHAT_MESSAGE_MAX),
  // Milliseconds on the attempt's clock, as an utterance's `startMs`.
  at: N
})
export const SlotChatResult = z.object({
  type: z.literal('slot/chat/result'),
  n: N,
  attemptId: AttemptId,
  chatId: z.string().uuid(),
  ok: z.boolean(),
  code: z.enum(['chat_disabled', 'not_in_call', 'failed']).optional()
})

export const RunnerToService = z.discriminatedUnion('type', [
  RunnerHello,
  RunnerHeartbeat,
  SlotState,
  SlotObservation,
  SlotAudio,
  SlotMissed,
  SlotCrashed,
  SlotChatMessage,
  SlotChatResult,
  SlotReauth,
  SlotScreen,
  SlotAudioSwitch,
  SlotScreenAsked,
  SlotCall
])
export type RunnerToService = z.infer<typeof RunnerToService>

export const RunnerAck = z.object({ type: z.literal('runner/ack'), n: N })
const Notice = z.string().min(1).max(2000)
export const SlotStart = z
  .object({
    type: z.literal('slot/start'),
    attemptId: AttemptId,
    meetingUrl: z.string().url(),
    // The sign-in fields are all absent for an anonymous join, which joins as a guest (§9.4).
    account: z.object({ email: z.string().email() }).optional(),
    ticket: z.string().min(1).max(256).optional(),
    idpUrl: z.string().url().optional(),
    // SPKI hashes (base64 SHA-256) of the IdP's serving certificates, pinned by the browser.
    idpSpki: z.array(z.string().min(1).max(128)).max(16).optional(),
    // The joining line for each state of the two switches; the runner posts the one that is true at that moment (§7.6).
    notices: z.object({ audio: Notice, both: Notice, screen: Notice, none: Notice }),
    // What others type is reported as `slot/chat/message` (§8.2).
    keepChat: z.literal(true).optional(),
    // How the meeting starts: `screen` turns the switch for shared screens on once the bot is in (§7.6).
    record: MeetingRecord,
    // Whether audio is recorded from the admission on, and how often it was turned on. After a restart `after` is the meeting's attempt before this one: the runner that had it goes by its own memory, and any other, with `tell`, records only once its line is seen (§7.5).
    audio: z.object({ on: z.boolean(), ons: N, tell: z.literal(true).optional(), after: AttemptId.optional() }),
    // Given, shared screens may be recorded (§7.6); `asked` once the bot asked whether to, `ons` how often the switch was turned on.
    // `stopped`: an earlier browser was lost while it recorded them.
    screen: z
      .object({
        asked: z.boolean(),
        ons: N.optional(),
        stopped: z.boolean().optional()
      })
      .optional(),
    limits: RunnerLimits,
    part: z.number().int().positive(),
    clockOffsetMs: N,
    // A join tried again after a failure waits this long before its browser starts; a leave ends the wait (§12.8).
    waitMs: N.optional()
  })
  .refine(
    (s) =>
      [s.account, s.ticket, s.idpUrl, s.idpSpki].every((v) => v === undefined) ||
      [s.account, s.ticket, s.idpUrl, s.idpSpki].every((v) => v !== undefined),
    { message: 'a signed-in start carries the account, ticket and IdP; an anonymous one carries none' }
  )
export type SlotStart = z.infer<typeof SlotStart>
export const SlotChat = z.object({
  type: z.literal('slot/chat'),
  attemptId: AttemptId,
  chatId: z.string().uuid(),
  text: z.string().min(1).max(2000)
})
export const SlotLeave = z.object({ type: z.literal('slot/leave'), attemptId: AttemptId, reason: AttemptReason })
/** The commands of the two switches, typed or spoken (§7.6). */
export const RECORDING_COMMANDS = {
  start_video: ['start video', '开始录像', '开始录屏', '打开录屏'],
  stop_video: ['stop video', '停止录像', '停止录屏', '关闭录屏'],
  start_audio: ['start audio', '开始录音', '打开录音'],
  stop_audio: ['stop audio', '停止录音', '关闭录音'],
  // Both at once.
  stop_all: ['stop recording']
} as const satisfies Record<string, readonly string[]>
export type RecordingCommand = keyof typeof RECORDING_COMMANDS
/** Asks the runner to use the switch for shared screens; `spokenAt` counts from the start of the browser's recording, as an utterance's times do (§7.6). */
export const SlotScreenTurn = z.object({
  type: z.literal('slot/screen'),
  attemptId: AttemptId,
  on: z.boolean(),
  by: z.enum(['voice', 'agent', 'console']),
  spokenAt: N.optional()
})
export type SlotScreenTurn = z.infer<typeof SlotScreenTurn>
/** The same for audio; with `screens` a stop also stops the shared screens, in one line. */
export const SlotAudioTurn = SlotScreenTurn.extend({
  type: z.literal('slot/audio/switch'),
  screens: z.literal(true).optional()
})
export type SlotAudioTurn = z.infer<typeof SlotAudioTurn>
/** The answer to a reauth: a fresh single-use ticket, or none when the attempt may not sign in again. */
export const SlotTicket = z.object({
  type: z.literal('slot/ticket'),
  attemptId: AttemptId,
  ticket: z.string().min(1).max(256).optional()
})
export const RunnerDrain = z.object({ type: z.literal('runner/drain') })

export const ServiceToRunner = z.discriminatedUnion('type', [
  RunnerAck,
  SlotStart,
  SlotChat,
  SlotLeave,
  SlotTicket,
  SlotScreenTurn,
  SlotAudioTurn,
  RunnerDrain
])
export type ServiceToRunner = z.infer<typeof ServiceToRunner>

// ---------------------------------------------------------------- the console's quick join (§14)

/** Why a meeting's speech is not being, or was not, transcribed: the organization has no credits, or the calls failed (§7.2). */
export const MeetingTranscriptIssue = z.enum(['out_of_credits', 'failed'])
export type MeetingTranscriptIssue = z.infer<typeof MeetingTranscriptIssue>

/** One meeting as the console shows it: states, times, its code and the name Meet showed; no transcript or chat. */
export const MeetingStatusItem = z.object({
  meetingId: z.string().uuid(),
  state: MeetingServiceState,
  reason: MeetingEndReason.optional(),
  // What the current browser is doing: assigned before its browser starts, then signing in, joining, waiting.
  attempt: AttemptState.optional(),
  step: AttemptStep.optional(),
  // Browsers tried to get in, while it was never admitted; 2 or more means the join is being, or was, tried again.
  tries: z.number().int().positive().optional(),
  code: z.string().max(64).optional(),
  title: z.string().max(MEETING_TITLE_MAX).optional(),
  // Set while the last transcription call failed; absent once one succeeds.
  transcriptIssue: MeetingTranscriptIssue.optional(),
  // Absent from a service that always records.
  record: MeetingRecord.optional(),
  // Whether shared screens are recorded now; absent where they may not be (§7.6).
  screenOn: z.boolean().optional(),
  // Whether audio is recorded now, and whether any was; absent from a service without its switch (§7.5).
  audioOn: z.boolean().optional(),
  audioKept: z.boolean().optional(),
  // Whether any shared screen was recorded.
  screensKept: z.boolean().optional(),
  createdAt: z.string(),
  admittedAt: z.string().optional(),
  endedAt: z.string().optional(),
  // When the final transcript was ready, and when the session took the `ready` event, after which its notes are written there.
  readyAt: z.string().optional(),
  readyDeliveredAt: z.string().optional()
})
export type MeetingStatusItem = z.infer<typeof MeetingStatusItem>

/** The session's newest meeting and its current attempt, read with that session's token; it carries no content. */
export const MEETING_SESSION_STATUS_PATH = '/v1/session/meeting'
export const MeetingSessionStatus = z.object({ meeting: MeetingStatusItem.nullable() })
export type MeetingSessionStatus = z.infer<typeof MeetingSessionStatus>

/** The switch for shared screens of a meeting the session has live, used with its `use` token; the answer is the switch as it then stands (§14). */
export const MEETING_SESSION_SCREEN_PATH = '/v1/session/meeting/screen'
export const MeetingScreenBody = z.object({ on: z.boolean(), meetingId: z.string().uuid().optional() })
export const MeetingScreenResult = z.object({ on: z.boolean() })
export type MeetingScreenResult = z.infer<typeof MeetingScreenResult>
/** The same for audio (§7.5). */
export const MEETING_SESSION_AUDIO_PATH = '/v1/session/meeting/audio'
export const MeetingAudioBody = MeetingScreenBody
export const MeetingAudioResult = MeetingScreenResult
export type MeetingAudioResult = MeetingScreenResult

/** An agent's newest meetings across its sessions, read with a `status` token; the CP keeps those its caller may view. */
export const MEETING_AGENT_MEETINGS_PATH = '/v1/agent/meetings'
export const MEETING_AGENT_MEETINGS_MAX = 20
export const MeetingAgentMeetings = z.object({
  // `requesterUserId` is who sent the bot in; the CP resolves it to a name and never passes it on.
  meetings: z
    .array(MeetingStatusItem.extend({ sessionId: Id, requesterUserId: z.string().max(512).optional() }))
    .max(MEETING_AGENT_MEETINGS_MAX)
})
export type MeetingAgentMeetings = z.infer<typeof MeetingAgentMeetings>

/** A quick join: the CP posts the link to `MEETING_AGENT_MEETINGS_PATH` with a `join` token it signed for itself (§9.1, §14). */
export const MeetingDirectJoinBody = JoinMeetingInput
export const MeetingDirectJoinResult = z.discriminatedUnion('ok', [
  JoinMeetingOutput.extend({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), code: MeetingToolErrorCode, message: z.string() })
])
export type MeetingDirectJoinResult = z.infer<typeof MeetingDirectJoinResult>

// ---------------------------------------------------------------- meeting notes and the recording link (§8.4)

/** The title of a meeting's notes until the meeting has a name; a list names such a meeting by its code. */
export const MEETING_NOTES_UNNAMED = 'Meeting'

/** The CP files a publish's `meetingNotes` in Meeting Notes and serves the recording page; a daemon offers saveMeetingNotes only toward it. */
export const MEETING_SERVICE_NOTES_FEATURE = 'meeting-service-notes-v1'

/** This CP's notes page plays the meeting's recording and shows its transcript beside the notes, so a daemon asks for notes without the recording's link (§8.4). */
export const MEETING_NOTES_PANEL_FEATURE = 'meeting-notes-panel-v1'

/** The console page a meeting's recording plays at; it re-signs on every visit, so the link never expires. */
export const meetingRecordingPagePath = (orgSlug: string, meetingId: string): string =>
  `/${encodeURIComponent(orgSlug)}/meetings/${encodeURIComponent(meetingId)}/recording`

/** A meeting's audio with fresh download URLs, read with a `status` token for its organization. */
export const meetingRecordingPath = (meetingId: string): string =>
  `${MEETING_AGENT_MEETINGS_PATH}/${encodeURIComponent(meetingId)}/recording`
export const MeetingRecordingFile = z.object({
  part: z.number().int().positive(),
  startMs: z.number().int().optional(),
  endMs: z.number().int().optional(),
  // Of an audio file; empty where nothing in it was recorded.
  sound: MeetingSound.optional(),
  contentType: z.string(),
  bytes: z.number().int().nonnegative(),
  url: z.string().url(),
  expiresAt: Iso
})
export type MeetingRecordingFile = z.infer<typeof MeetingRecordingFile>
/** One part of a shared screen, with the call's sound of the same time (§7.6). */
export const MeetingScreenFile = MeetingRecordingFile.extend({
  // Which share of the browser's part, so a share that paused keeps its number.
  share: z.number().int().positive(),
  presenter: z.string().max(256).optional(),
  startMs: z.number().int(),
  endMs: z.number().int()
})
export type MeetingScreenFile = z.infer<typeof MeetingScreenFile>
/** Videos one read lists at most. */
export const MEETING_SCREEN_FILES_MAX = 1000
export const MeetingRecordingRead = z.object({
  meetingId: MeetingId,
  agentId: z.string().uuid(),
  sessionId: Id,
  state: MeetingServiceState,
  code: z.string().max(64).optional(),
  title: z.string().max(MEETING_TITLE_MAX).optional(),
  endedAt: Iso.optional(),
  requesterUserId: z.string().max(512).optional(),
  kept: z.boolean(),
  partial: z.boolean(),
  // No audio: purged, released or never made; `files` is then empty, so the CP checks access before saying so.
  gone: z.boolean(),
  // How the join asked to start (§7.5).
  record: MeetingRecord.optional(),
  // Whether any audio, and any shared screen, was recorded, also when it is deleted now; absent from a service without the switch.
  audioKept: z.boolean().optional(),
  screensKept: z.boolean().optional(),
  // No part is ready yet, and one is still expected; `files` is empty.
  preparing: z.boolean().optional(),
  files: z.array(MeetingRecordingFile).max(64),
  // Shared screens in time order, and whether one was lost; absent where none was recorded.
  screens: z
    .object({ partial: z.boolean(), files: z.array(MeetingScreenFile).max(MEETING_SCREEN_FILES_MAX) })
    .optional()
})
export type MeetingRecordingRead = z.infer<typeof MeetingRecordingRead>

/** `transcript.json`: the final transcript in time order, on the meeting's clock, which starts when the bot was first admitted. */
export const MeetingTranscriptFile = z.object({
  meetingId: MeetingId,
  version: z.enum(['live', 'final']),
  segments: z.array(
    z.object({
      startMs: z.number().int(),
      endMs: z.number().int(),
      speaker: z.string().optional(),
      text: z.string().nullish(),
      gap: z.string().nullish(),
      chat: z.literal(true).optional(),
      own: z.literal(true).optional()
    })
  ),
  participants: z.array(z.string())
})
export type MeetingTranscriptFile = z.infer<typeof MeetingTranscriptFile>

/** Where a meeting's final transcript can be downloaded, read with a `status` token for its organization; it carries no transcript text. */
export const meetingTranscriptPath = (meetingId: string): string =>
  `${MEETING_AGENT_MEETINGS_PATH}/${encodeURIComponent(meetingId)}/transcript`
export const MeetingTranscriptRead = z.object({
  meetingId: MeetingId,
  agentId: z.string().uuid(),
  sessionId: Id,
  // Deleted, by retention or with the meeting's notes; `file` is then absent, so the CP checks access before saying so.
  gone: z.boolean(),
  // When the meeting's clock, which the segments' times count on, started.
  startedAt: Iso.optional(),
  // The transcript as it grows, a `MeetingLiveRead`; from the admission until `file` is there, never beside it.
  live: z.object({ url: z.string().url(), expiresAt: Iso }).optional(),
  // A `MeetingTranscriptFile` as JSON; absent until the transcript is final.
  file: z.object({ url: z.string().url(), expiresAt: Iso }).optional()
})
export type MeetingTranscriptRead = z.infer<typeof MeetingTranscriptRead>

/** The transcript during the call, read by the browser with a signed URL: `/v1/live/:meetingId?exp=&sig=&after=` (§9.6). */
export const MEETING_LIVE_PATH = '/v1/live'
export const MEETING_LIVE_PAGE_MAX = 500
const LIVE_SPAN = { seq: z.number().int().positive(), startMs: z.number().int(), endMs: z.number().int() }
export const MeetingLiveSegment = z.union([
  z.object({
    ...LIVE_SPAN,
    speaker: z.string().optional(),
    text: z.string(),
    chat: z.literal(true),
    own: z.literal(true).optional()
  }),
  z.object({ ...LIVE_SPAN, speaker: z.string().optional(), text: z.string() }),
  z.object({ ...LIVE_SPAN, gap: z.enum(TRANSCRIPT_GAP_REASONS) })
])
export type MeetingLiveSegment = z.infer<typeof MeetingLiveSegment>
export const MeetingLiveRead = z.object({
  startedAt: Iso,
  // The bot has left the call.
  over: z.boolean(),
  segments: z.array(MeetingLiveSegment).max(MEETING_LIVE_PAGE_MAX),
  // The next `after`: the last segment's `seq`, or the one asked with.
  next: z.number().int().nonnegative()
})
export type MeetingLiveRead = z.infer<typeof MeetingLiveRead>

/** The CP makes a meeting's bot leave, or stop joining, with the owner session's `use` token (§14). */
export const meetingLeavePath = (meetingId: string): string => `${MEETING_AGENT_MEETINGS_PATH}/${meetingId}/leave`
/** `reached` is false while the browser is out of reach: the leave is stored and goes out when it is back. */
export const MeetingLeaveResult = z.object({ state: MeetingServiceState, reached: z.boolean() })
export type MeetingLeaveResult = z.infer<typeof MeetingLeaveResult>

/** Where the service asks which kept meetings still have notes; the CP mounts the route under `/api/v1`. */
export const MEETING_SERVICE_NOTES_PATH = '/api/v1/internal/meeting-service/notes'
export const MEETING_NOTES_CHECK_MAX = 100
export const MeetingNotesCheckBody = z.object({
  meetings: z
    .array(z.object({ orgId: Id, agentId: z.string().uuid(), meetingId: MeetingId }))
    .min(1)
    .max(MEETING_NOTES_CHECK_MAX)
})
export type MeetingNotesCheckBody = z.infer<typeof MeetingNotesCheckBody>
export const MeetingNotesCheckResult = z.object({ present: z.array(MeetingId).max(MEETING_NOTES_CHECK_MAX) })
export type MeetingNotesCheckResult = z.infer<typeof MeetingNotesCheckResult>

/** Video files one browser may upload. */
export const RUNNER_VIDEOS_MAX = 1000
/** What a runner's upload is: the call's audio (0), or the browser's n-th video (§7.6); undefined for anything else. */
export function runnerFileSeq(kind: string): number | undefined {
  if (kind === 'audio') return 0
  const n = /^video-([1-9]\d{0,3})$/.exec(kind)?.[1]
  return n && Number(n) <= RUNNER_VIDEOS_MAX ? Number(n) : undefined
}
/** What `complete` says of a video: its share, whose it is, and its times on the browser's recording clock. */
export const RunnerVideoPart = z.object({
  share: z.number().int().positive(),
  presenter: z.string().min(1).max(256).optional(),
  startMs: N,
  endMs: N
})
export type RunnerVideoPart = z.infer<typeof RunnerVideoPart>

// ---------------------------------------------------------------- events (§8.3, §9.3)

export const MEETING_EVENT_KINDS = ['admitted', 'failed', 'ended', 'ready', 'mentioned', 'speech'] as const
export const MeetingEventKind = z.enum(MEETING_EVENT_KINDS)
export type MeetingEventKind = z.infer<typeof MeetingEventKind>

export const MeetingServiceEvent = z.object({
  id: z.string().uuid(),
  route: z.string().min(1).max(4096),
  meetingId: MeetingId,
  seq: z.number().int().positive(),
  kind: MeetingEventKind,
  at: Iso
})
/** Where the service posts events on the Control Plane's internal origin; the CP mounts the route under `/api/v1`. */
export const MEETING_SERVICE_EVENTS_PATH = '/api/v1/internal/meeting-service/events'

export const MeetingServiceEventsBody = z.object({ events: z.array(MeetingServiceEvent).min(1).max(100) })
export type MeetingServiceEventsBody = z.infer<typeof MeetingServiceEventsBody>

export const MeetingServiceEventsResult = z.object({
  results: z.array(
    z.object({
      id: z.string().uuid(),
      status: z.enum(['delivered', 'retry', 'rejected']),
      code: z.enum(['bad_route', 'session_gone']).optional()
    })
  )
})
export type MeetingServiceEventsResult = z.infer<typeof MeetingServiceEventsResult>

// ---------------------------------------------------------------- daemon wire (§9.1, §9.3)

/** Why the CP refused a grant; only `unavailable` is worth asking again soon. */
export const MEETING_GRANT_REFUSALS = [
  'not_enabled',
  'org_suspended',
  'standing_unavailable',
  'no_requester',
  'unavailable'
] as const
export type MeetingGrantRefusal = (typeof MEETING_GRANT_REFUSALS)[number]

/** Starts a `requesterUserId` that is a chat identity the daemon judged, not a console user. */
export const MEETING_CHAT_REQUESTER_PREFIX = 'member:'

// D→C REQ behind `meeting-service-v1`: a session token for one session's calls to the service.
export const MeetingGrantRequest = z.object({
  agentId: z.string().uuid(),
  sessionId: Id,
  scope: z.enum(MEETING_TOKEN_SCOPES),
  // `join` only: the active turn's person; a turn with no person is refused `no_requester`.
  requesterUserId: Id.optional()
})
export type MeetingGrantRequest = z.infer<typeof MeetingGrantRequest>

// C→D REP: the token is a bearer credential for the service's `/mcp`, never logged.
export const MeetingGrantResult = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    token: z.string().min(1).max(4096),
    expiresAt: Iso,
    serviceUrl: z.string().url().max(2048)
  }),
  z.object({ ok: z.literal(false), code: z.enum(MEETING_GRANT_REFUSALS), message: z.string().max(500) })
])
export type MeetingGrantResult = z.infer<typeof MeetingGrantResult>

/** Why a daemon did not deliver an event: `session_gone` drops it, `unavailable` is retried. */
export const MEETING_EVENT_REFUSALS = ['session_gone', 'unavailable'] as const
export type MeetingEventRefusal = (typeof MEETING_EVENT_REFUSALS)[number]

// C→D REQ to a daemon advertising `meeting-service-v1`: a body-free wake; ticket, session, agent and requester come from the ticket.
export const SessionMeetingEvent = z.object({
  eventId: z.string().uuid(),
  ticketId: z.string().uuid(),
  sessionId: Id,
  agentId: z.string().uuid(),
  meetingId: MeetingId,
  seq: z.number().int().positive(),
  kind: MeetingEventKind,
  requesterUserId: Id,
  at: Iso,
  // A quick join's conversation, which `sessionId` was fixed for before its session existed (§14).
  conversationId: z.string().uuid().optional(),
  // Beside `conversationId`: whoever sent the bot allowed internal lookups (§8.5).
  lookups: z.boolean().optional(),
  // Beside `conversationId`: who hosts, as the console's join said (§8.5).
  hosted: MeetingHost.optional()
})
export type SessionMeetingEvent = z.infer<typeof SessionMeetingEvent>

export const SessionMeetingEventResult = z.discriminatedUnion('ok', [
  z.object({ eventId: z.string().uuid(), ok: z.literal(true) }),
  z.object({ eventId: z.string().uuid(), ok: z.literal(false), code: z.enum(MEETING_EVENT_REFUSALS) })
])
export type SessionMeetingEventResult = z.infer<typeof SessionMeetingEventResult>

// ---------------------------------------------------------------- approvals (§8.5, §9.3)

/** Arguments longer than this as JSON are refused to the agent, not offered for approval, since nobody could check them. */
export const MEETING_APPROVAL_ARGS_MAX = 20_000

export const MeetingApprovalState = z.enum(['pending', 'approved', 'declined', 'expired', 'dropped', 'done', 'failed'])
export type MeetingApprovalState = z.infer<typeof MeetingApprovalState>

const APPROVAL_BASE = {
  // Of kind `runtime`, the id of the conversation's pending request.
  id: z.string().uuid(),
  state: MeetingApprovalState,
  createdAt: Iso,
  expiresAt: Iso,
  // The names the call shows, not verified.
  askedBy: z.array(z.string().max(256)).max(50),
  // What was said or typed; empty when no line can be named.
  question: z.string().max(4000),
  decidedByUserId: Id.optional(),
  decidedAt: Iso.optional(),
  error: z.string().max(1000).optional()
}
/** What waits for a member: an answer or a tool because of who is in the call, or a request the agent is set to ask. */
export const MeetingApproval = z.discriminatedUnion('kind', [
  z.object({ ...APPROVAL_BASE, kind: z.literal('answer'), answer: z.string().max(2000) }),
  z.object({
    ...APPROVAL_BASE,
    kind: z.literal('tool'),
    tool: z.object({
      name: z.string().min(1).max(256),
      server: z.string().min(1).max(256).optional(),
      args: z.unknown()
    })
  }),
  z.object({
    ...APPROVAL_BASE,
    kind: z.literal('runtime'),
    runtime: z.object({
      command: z.string().max(240),
      options: z.array(AgentPermissionOption).max(AGENT_PERMISSION_MAX_OPTIONS).optional()
    })
  })
])
export type MeetingApproval = z.infer<typeof MeetingApproval>

export const MEETING_APPROVAL_REFUSALS = ['not_found', 'not_allowed', 'settled', 'unavailable'] as const
export type MeetingApprovalRefusal = (typeof MEETING_APPROVAL_REFUSALS)[number]
const ApprovalRefused = {
  ok: z.literal(false),
  code: z.enum(MEETING_APPROVAL_REFUSALS),
  message: z.string().max(1000)
}

// C→D REQ to a daemon advertising `meeting-session-v1`: what waits for a member in this meeting, and what was settled in the last minute.
export const MeetingApprovalsRequest = z.object({ agentId: z.string().uuid(), meetingId: MeetingId })
export type MeetingApprovalsRequest = z.infer<typeof MeetingApprovalsRequest>
export const MeetingApprovalsResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), approvals: z.array(MeetingApproval).max(200) }),
  z.object(ApprovalRefused)
])
export type MeetingApprovalsResult = z.infer<typeof MeetingApprovalsResult>

// C→D REQ: a member's decision; the CP stamps who, and whether that member may answer what the agent is set to ask.
export const MeetingApprovalDecision = z.object({
  agentId: z.string().uuid(),
  meetingId: MeetingId,
  approvalId: z.string().uuid(),
  decision: z.enum(['approve', 'decline']),
  // Of kind `runtime` only: one of its options, which must agree with `decision`.
  optionId: z.string().min(1).max(AGENT_PERMISSION_OPTION_ID_MAX).optional(),
  userId: Id,
  userName: z.string().min(1).optional(),
  agentRule: z.boolean()
})
export type MeetingApprovalDecision = z.infer<typeof MeetingApprovalDecision>
export const MeetingApprovalDecisionResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), state: MeetingApprovalState }),
  // `settled` always has the state.
  z.object({ ...ApprovalRefused, state: MeetingApprovalState.optional() })
])
export type MeetingApprovalDecisionResult = z.infer<typeof MeetingApprovalDecisionResult>

// ---------------------------------------------------------------- invited meetings to come (§14.1)

/** The most invited events one answer lists, the next ones first. */
export const MEETING_UPCOMING_MAX = 50

// C→D REQ to a daemon advertising `meeting-upcoming-v1`: the calendar events the agent's notetaker is to join. The CP keeps nothing of the answer.
export const MeetingUpcomingRequest = z.object({ agentId: z.string().uuid() })
export type MeetingUpcomingRequest = z.infer<typeof MeetingUpcomingRequest>
/** One event by its next start; nothing else of the mail is sent. */
export const MeetingUpcomingEvent = z.object({
  // A hash of the event's uid, which names the calendar it came from.
  id: z.string().min(1).max(64),
  startsAt: z.string().datetime(),
  title: z.string().min(1).max(MEETING_TITLE_MAX).optional(),
  repeats: z.boolean(),
  inviterUserId: Id
})
export type MeetingUpcomingEvent = z.infer<typeof MeetingUpcomingEvent>
export const MeetingUpcomingOk = z.object({ events: z.array(MeetingUpcomingEvent).max(MEETING_UPCOMING_MAX) })
export type MeetingUpcomingOk = z.infer<typeof MeetingUpcomingOk>
