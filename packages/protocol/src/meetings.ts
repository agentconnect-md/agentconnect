// Meeting notetaker (meeting-notetaker.md): the switch's features, Meet codes, the agent setting and spec, and the Computer contract.
import { z } from 'zod'

/** The CP serves meetings (§8.1): advertised in `register/ok` only while `MEETINGS_ENABLED` is on. */
export const MEETINGS_FEATURE = 'meetings-v1'
/** A daemon that can join a meeting itself (§4.2). */
export const MEETING_JOIN_FEATURE = 'meeting-join-v1'
/** A Computer's meeting tools on its `/mcp` (§4.1), reachable only with a token that names the meeting. */
export const COMPUTER_MEETING_FEATURE = 'computer-meeting-v1'
/** The CP files meeting notes (§6): advertised only while `MEETINGS_ENABLED` is on and artifacts exist; a daemon starts no meeting notes run without it. */
export const NOTES_MEETING_FEATURE = 'notes-meeting-v1'
/** The CP resolves a meeting source's `attendees` (§6), advertised with `notes-meeting-v1`; a daemon sends none without it. */
export const NOTES_MEETING_ATTENDEES_FEATURE = 'notes-meeting-attendees-v1'
/** The CP takes a meeting's call recording as a `recording` file of its notes revision (§6), advertised with `notes-meeting-v1`; a daemon attaches none without it. */
export const NOTES_MEETING_RECORDING_FEATURE = 'notes-meeting-recording-v1'
/** A daemon that answers `notes/source/meeting`; the CP proxies a transcript read only to one reporting it. */
export const MEETING_TRANSCRIPT_READS_FEATURE = 'meeting-transcript-reads-v1'

/** The only host a meeting link may name; the browser opens the URL rebuilt from the code, never the one given. */
export const MEET_HOST = 'meet.google.com'
const MEET_CODE_PATTERN = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/

/** A Google Meet code in its canonical lower-case form, e.g. `abc-defg-hij`. */
export const MeetCode = z.string().regex(MEET_CODE_PATTERN, 'expected a Google Meet code like abc-defg-hij')
export type MeetCode = z.infer<typeof MeetCode>

/** The lower-case code of a `https://meet.google.com/<code>` link or a bare code, or null for anything else. */
export function parseMeetCode(input: string): string | null {
  const text = input.trim()
  const bare = text.toLowerCase()
  if (MEET_CODE_PATTERN.test(bare)) return bare
  const url = URL.parse(text)
  if (!url || url.protocol !== 'https:' || url.hostname !== MEET_HOST || url.port !== '') return null
  if (url.username !== '' || url.password !== '') return null
  const code = /^\/([A-Za-z-]+)\/?$/.exec(url.pathname)?.[1]?.toLowerCase()
  return code && MEET_CODE_PATTERN.test(code) ? code : null
}

/** The only URL a meeting browser opens. */
export function meetUrl(code: string): string {
  return `https://${MEET_HOST}/${MeetCode.parse(code)}`
}

/** The spoken name's length in characters (google-meeting-service.md §8.5). */
export const MEETING_SPOKEN_NAME_MIN = 2
export const MEETING_SPOKEN_NAME_MAX = 40

/** What people in a call say to ask the agent something, on one line: 2 to 40 characters with a letter. */
export const MeetingSpokenName = z
  .string()
  .trim()
  .regex(/^[^\p{Cc}\u2028\u2029]*$/u, 'expected one line')
  .regex(/\p{L}/u, 'expected at least one letter')
  .refine((name) => [...name].length >= MEETING_SPOKEN_NAME_MIN && [...name].length <= MEETING_SPOKEN_NAME_MAX, {
    message: `expected ${MEETING_SPOKEN_NAME_MIN} to ${MEETING_SPOKEN_NAME_MAX} characters`
  })

// The ids of Claude Code and Codex, an earlier daemon generation's included.
const IN_CALL_RUNTIMES: ReadonlySet<string> = new Set(['claude-acp', 'claude', 'codex-acp', 'codex'])

/** Whether an agent on this runtime can answer in a call: its session must be one the daemon can lock (google-meeting-service.md §8.5). */
export const answersInMeetings = (runtime: string | null | undefined): boolean =>
  !!runtime && IN_CALL_RUNTIMES.has(runtime)

export const MEETING_STATES = ['joining', 'waiting', 'in_call', 'ended', 'failed'] as const
export const MeetingState = z.enum(MEETING_STATES)
export type MeetingState = z.infer<typeof MeetingState>

// `unsupported` is a place that cannot join; `computer_stopped` covers pause, Stop, revoke, removed access and a lapsed grant; `transcription_failed` is a key or endpoint that refuses transcription.
export const MEETING_FAILURE_REASONS = [
  'refused',
  'denied',
  'admit_timeout',
  'no_guests',
  'invalid_meeting',
  'browser_lost',
  'unsupported',
  'computer_unavailable',
  'computer_stopped',
  'daemon_stopped',
  'no_credential',
  'transcription_failed',
  'internal'
] as const
export const MeetingFailureReason = z.enum(MEETING_FAILURE_REASONS)
export type MeetingFailureReason = z.infer<typeof MeetingFailureReason>

export const MEETING_DISPLAY_NAME_MAX = 64
/** The name the agent joins under: trimmed, one line, 1 to 64 characters. */
export const MeetingDisplayName = z
  .string()
  .trim()
  .min(1)
  .max(MEETING_DISPLAY_NAME_MAX)
  .refine((name) => !/[\p{Cc}\u2028\u2029]/u.test(name), 'a display name is one line')

/** Where the agent joins from (D1): one Computer of its organization, or its own daemon. */
export const MeetingLocation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('computer'), computerId: z.uuid() }).strict(),
  z.object({ kind: z.literal('daemon') }).strict()
])
export type MeetingLocation = z.infer<typeof MeetingLocation>

/** Who confirmed the one-time notice of §8, and when; the CP writes it once and keeps it. */
export const MeetingAcknowledgement = z.object({ userId: z.string().min(1).max(128), at: z.iso.datetime() }).strict()
export type MeetingAcknowledgement = z.infer<typeof MeetingAcknowledgement>

/** The agent's Meetings setting as the CP stores it; a client's `acknowledged` is ignored, the CP's is kept. */
export const AgentMeetingsSetting = z
  .object({
    enabled: z.boolean(),
    location: MeetingLocation.nullable(),
    // Absent, the agent joins under its own name.
    displayName: MeetingDisplayName.optional(),
    notes: z.boolean().default(true),
    acknowledged: MeetingAcknowledgement.optional()
  })
  .strict()
export type AgentMeetingsSetting = z.infer<typeof AgentMeetingsSetting>

/** The spec's meetings: shipped only while the switch is on, the setting enabled and a location set; null clears. */
export const AgentMeetingsSpec = z.object({
  location: MeetingLocation,
  displayName: MeetingDisplayName,
  notes: z.boolean()
})
export type AgentMeetingsSpec = z.infer<typeof AgentMeetingsSpec>

export const MEETING_DETAIL_MAX = 500

/** One meeting's progress as the place that runs the join reports it. */
export const MeetingStatus = z.object({
  meetingId: z.uuid(),
  state: MeetingState,
  reason: MeetingFailureReason.optional(),
  detail: z.string().max(MEETING_DETAIL_MAX).optional(),
  // Join attempts so far, each with a fresh browser profile (§3).
  attempts: z.number().int().nonnegative(),
  knockedAt: z.iso.datetime().optional(),
  joinedAt: z.iso.datetime().optional(),
  endedAt: z.iso.datetime().optional()
})
export type MeetingStatus = z.infer<typeof MeetingStatus>

export const MEETING_CHAT_LINE_MAX = 500

export const MeetingStartArgs = z
  .object({
    meetingId: z.uuid(),
    code: MeetCode,
    displayName: MeetingDisplayName,
    // The one line posted in the meeting chat on joining (§3).
    chatLine: z.string().trim().min(1).max(MEETING_CHAT_LINE_MAX).optional()
  })
  .strict()
export type MeetingStartArgs = z.infer<typeof MeetingStartArgs>

export const MeetingRefArgs = z.object({ meetingId: z.uuid() }).strict()
export type MeetingRefArgs = z.infer<typeof MeetingRefArgs>

export const COMPUTER_MEETING_START_TOOL = 'meeting_start'
export const COMPUTER_MEETING_STATE_TOOL = 'meeting_state'
export const COMPUTER_MEETING_LEAVE_TOOL = 'meeting_leave'
export const COMPUTER_MEETING_AUDIO_TOOL = 'meeting_audio'

/** Audio read after `after`, the last chunk seq the caller received; 0 reads from the start. */
export const MeetingAudioArgs = z.object({ meetingId: z.uuid(), after: z.number().int().nonnegative() }).strict()
export type MeetingAudioArgs = z.infer<typeof MeetingAudioArgs>

/** The most chunks one `meeting_audio` reply carries: 30 s of audio. */
export const MEETING_AUDIO_CHUNKS_MAX = 3
/** The most caption blocks one `meeting_audio` reply carries; the rest come with the next. */
export const MEETING_CAPTIONS_MAX = 200
export const MEETING_CAPTION_SPEAKER_MAX = 128
export const MEETING_CAPTION_TEXT_MAX = 2000

/** About 10 s of the call as a standalone Ogg Opus file (mono, 16 kHz, ~32 kbit/s); a skipped seq is a gap. */
export const MeetingAudioChunk = z.object({
  seq: z.number().int().min(1),
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
  // Ogg Opus from a Computer's sink, webm (Opus) from a daemon's in-page recorder.
  mime: z.enum(['audio/ogg', 'audio/webm']),
  data: z.base64()
})
export type MeetingAudioChunk = z.infer<typeof MeetingAudioChunk>

/** One settled caption block: who Meet says spoke, from `at`; used for speaker names only. */
export const MeetingCaption = z.object({
  at: z.iso.datetime(),
  speaker: z.string().max(MEETING_CAPTION_SPEAKER_MAX),
  text: z.string().max(MEETING_CAPTION_TEXT_MAX)
})
export type MeetingCaption = z.infer<typeof MeetingCaption>

/** A `meeting_audio` reply; `final` once the meeting is over and every chunk and caption has been returned. */
export const MeetingAudio = z.object({
  meetingId: z.uuid(),
  chunks: z.array(MeetingAudioChunk).max(MEETING_AUDIO_CHUNKS_MAX),
  // The caption blocks settled since the previous call, each returned once.
  captions: z.array(MeetingCaption).max(MEETING_CAPTIONS_MAX),
  // While captions are observed: blocks that start before this time have all been returned.
  captionsAfter: z.iso.datetime().optional(),
  final: z.boolean()
})
export type MeetingAudio = z.infer<typeof MeetingAudio>

export interface ComputerMeetingTool<Args extends z.ZodType = z.ZodType, Result extends z.ZodType = z.ZodType> {
  name: string
  description: string
  args: Args
  result: Result
}

// `computer-meeting-v1`: tools on the desktop's `/mcp`, listed only to a token whose `mtg` claim names the meeting each call names.
export const COMPUTER_MEETING_TOOLS = [
  {
    name: COMPUTER_MEETING_START_TOOL,
    description:
      'Join a Google Meet call in a browser of its own; repeating it for the same meetingId returns its status.',
    args: MeetingStartArgs,
    result: MeetingStatus
  },
  {
    name: COMPUTER_MEETING_STATE_TOOL,
    description: 'Read the status of a meeting this Computer is joining or has joined.',
    args: MeetingRefArgs,
    result: MeetingStatus
  },
  {
    name: COMPUTER_MEETING_LEAVE_TOOL,
    description: 'Leave a meeting and close its browser.',
    args: MeetingRefArgs,
    result: MeetingStatus
  },
  {
    name: COMPUTER_MEETING_AUDIO_TOOL,
    description:
      "Read the meeting's audio after a chunk seq (at most 3 chunks of 10 s), with the caption blocks settled since the last read.",
    args: MeetingAudioArgs,
    result: MeetingAudio
  }
] as const satisfies readonly ComputerMeetingTool[]

const MEETING_TOOLS_BY_NAME = new Map<string, ComputerMeetingTool>(
  COMPUTER_MEETING_TOOLS.map((tool) => [tool.name, tool])
)

/** The meeting tool of this name, or undefined for any name outside the contract. */
export const computerMeetingTool = (name: string): ComputerMeetingTool | undefined => MEETING_TOOLS_BY_NAME.get(name)
