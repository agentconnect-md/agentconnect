import { z } from 'zod'
import { MAX_WORKSPACE_DOWNLOAD_BYTES } from './workspace.js'
import { MeetingState } from '../meetings.js'

// A notes page's source conversation (notes.md §7.3): C→D REQ → REP, read through the bot's connection and stored nowhere.

/** Advertised by a daemon that answers `notes/source/messages`; the CP never sends the frame to one without it. */
export const NOTES_SOURCE_READS_FEATURE = 'notes-source-reads-v1'

export const NOTES_SOURCE_PAGE_MAX = 100
export const NOTES_SOURCE_PAGE_DEFAULT = 50

/** C→D REQ: one page of the conversation a notes artifact records, newest first. */
export const NotesSourceMessagesReq = z.object({
  integrationId: z.string().min(1).max(128),
  conversationId: z.string().min(1).max(512),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.number().int().min(1).max(NOTES_SOURCE_PAGE_MAX).optional()
})
export type NotesSourceMessagesReq = z.infer<typeof NotesSourceMessagesReq>

export const NotesSourceSenderKind = z.enum(['member', 'outside', 'bot'])
export type NotesSourceSenderKind = z.infer<typeof NotesSourceSenderKind>

/** Advertised by a daemon that lists held media and answers `notes/source/media`; an older one yields no media. */
export const NOTES_SOURCE_MEDIA_FEATURE = 'notes-source-media-v1'

/** Ceiling on one media item, the console download's: a larger item is listed without media. */
export const NOTES_SOURCE_MEDIA_MAX_BYTES = MAX_WORKSPACE_DOWNLOAD_BYTES

/** Raw bytes per slice: their base64 stays well inside one reply frame. */
export const NOTES_SOURCE_MEDIA_SLICE_BYTES = 128 * 1024

/** What the archive holds of a message's bytes: their size and declared type, a file's name, a voice message's length. */
export const NotesSourceMedia = z.object({
  size: z.number().int().min(1).max(NOTES_SOURCE_MEDIA_MAX_BYTES),
  contentType: z.string().min(1).max(128),
  name: z.string().min(1).max(512).optional(),
  durationSeconds: z.number().nonnegative().max(86_400).optional()
})
export type NotesSourceMedia = z.infer<typeof NotesSourceMedia>

/** One message: `text` only when `kind` is `text`; any other kind carries no body, and `media` when the archive holds its bytes. */
export const NotesSourceMessage = z.object({
  id: z.string().min(1).max(512),
  ts: z.string().min(1).max(64),
  senderId: z.string().max(512),
  senderName: z.string().max(512).optional(),
  senderKind: NotesSourceSenderKind,
  kind: z.string().min(1).max(32),
  text: z.string().optional(),
  media: NotesSourceMedia.optional()
})
export type NotesSourceMessage = z.infer<typeof NotesSourceMessage>

/** Why the daemon could not read the source: no connection for the integration, a connection serving no archive for it, or a server it could not reach. */
export const NotesSourceRefusal = z.enum(['no_connection', 'no_archive', 'unreachable'])
export type NotesSourceRefusal = z.infer<typeof NotesSourceRefusal>

/** D→C REP: a page, or a closed refusal. */
export const NotesSourceMessagesPage = z.union([
  z.object({
    messages: z.array(NotesSourceMessage).max(NOTES_SOURCE_PAGE_MAX),
    nextCursor: z.string().min(1).max(2048).optional(),
    gap: z.object({ from: z.string(), to: z.string() }).optional()
  }),
  z.object({ refused: NotesSourceRefusal })
])
export type NotesSourceMessagesPage = z.infer<typeof NotesSourceMessagesPage>

/** C→D REQ: one slice of a message's media in the notes' own conversation, from `offset`. */
export const NotesSourceMediaReq = z.object({
  integrationId: z.string().min(1).max(128),
  conversationId: z.string().min(1).max(512),
  messageId: z.string().min(1).max(512),
  offset: z.number().int().min(0).max(NOTES_SOURCE_MEDIA_MAX_BYTES)
})
export type NotesSourceMediaReq = z.infer<typeof NotesSourceMediaReq>

/** Why a media read failed: the source refusals, no bytes held for the message, or bytes past the ceiling. */
export const NotesSourceMediaRefusal = z.enum([...NotesSourceRefusal.options, 'not_found', 'too_large'])
export type NotesSourceMediaRefusal = z.infer<typeof NotesSourceMediaRefusal>

/** D→C REP: a base64 slice of the item with its total size and declared type, or a closed refusal. */
export const NotesSourceMediaSlice = z.union([
  z.object({
    size: z.number().int().min(1).max(NOTES_SOURCE_MEDIA_MAX_BYTES),
    contentType: z.string().min(1).max(128),
    offset: z.number().int().min(0),
    content: z.string().max(Math.ceil(NOTES_SOURCE_MEDIA_SLICE_BYTES / 3) * 4),
    nextOffset: z.number().int().positive().optional()
  }),
  z.object({ refused: NotesSourceMediaRefusal })
])
export type NotesSourceMediaSlice = z.infer<typeof NotesSourceMediaSlice>

// A meeting notes page's transcript (meeting-notetaker.md §6): C→D REQ → REP, only to a daemon advertising MEETING_TRANSCRIPT_READS_FEATURE.

export const NOTES_SOURCE_MEETING_PAGE_MAX = 200
export const MEETING_TRANSCRIPT_SPEAKER_MAX = 128
export const MEETING_TRANSCRIPT_TEXT_MAX = 4000

/** C→D REQ: one page of a meeting's stored transcript, newest first. */
export const NotesSourceMeetingReq = z.object({
  agentId: z.uuid(),
  meetingId: z.uuid(),
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.number().int().min(1).max(NOTES_SOURCE_MEETING_PAGE_MAX).optional()
})
export type NotesSourceMeetingReq = z.infer<typeof NotesSourceMeetingReq>

/** One transcribed chunk: its time span, the caption speaker it overlaps most if any, and the text. */
export const MeetingTranscriptSegment = z.object({
  seq: z.number().int().min(1),
  at: z.iso.datetime(),
  endAt: z.iso.datetime(),
  speaker: z.string().max(MEETING_TRANSCRIPT_SPEAKER_MAX).optional(),
  text: z.string().max(MEETING_TRANSCRIPT_TEXT_MAX)
})
export type MeetingTranscriptSegment = z.infer<typeof MeetingTranscriptSegment>

/** D→C REP: a page with the spans not transcribed and the meeting's state, or a refusal (a meeting the daemon does not hold). */
export const NotesSourceMeetingPage = z.union([
  z.object({
    segments: z.array(MeetingTranscriptSegment).max(NOTES_SOURCE_MEETING_PAGE_MAX),
    nextCursor: z.string().min(1).max(2048).optional(),
    gaps: z
      .array(z.object({ from: z.iso.datetime(), to: z.iso.datetime() }))
      .max(NOTES_SOURCE_MEETING_PAGE_MAX)
      .optional(),
    state: MeetingState,
    title: z.string().min(1).max(512).optional()
  }),
  z.object({ refused: z.string().min(1).max(64) })
])
export type NotesSourceMeetingPage = z.infer<typeof NotesSourceMeetingPage>
