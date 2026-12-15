import {
  NOTES_SOURCE_MEDIA_MAX_BYTES,
  NOTES_SOURCE_MEDIA_SLICE_BYTES,
  NOTES_SOURCE_MEETING_PAGE_MAX,
  NOTES_SOURCE_PAGE_DEFAULT,
  type AnyFrame,
  type MeetingState,
  type MeetingTranscriptSegment,
  type NotesSourceMeetingPage,
  type NotesSourceMeetingReq,
  type NotesSourceMediaReq,
  type NotesSourceMediaSlice,
  type NotesSourceMessage,
  type NotesSourceMessagesPage,
  type NotesSourceMessagesReq
} from '@agentconnect.md/protocol'
import type { PlatformChannelHistoryMessage, PlatformConnection } from '../../platforms/contract.js'
import { platformUserProfile } from '../../platforms/person-remarks.js'
import type { MeetingTranscriptRow } from '../../store/meetings.js'
import type { ControlHandler } from './context.js'

/** A meeting this daemon holds: its state, its notes' title, and its stored transcript newest first. */
export interface MeetingTranscriptSource {
  state: MeetingState
  title?: string
  read(beforeSeq: number | undefined, limit: number): Promise<MeetingTranscriptRow[]>
}

export interface NotesSourceControlDeps {
  /** The live connection of an integration's bot on this daemon, if it holds one. */
  connectionForIntegration?: (integrationId: string) => PlatformConnection | undefined
  /** The agent's meeting with its transcript, when this daemon holds it. */
  meetingTranscriptSource?: (agentId: string, meetingId: string) => Promise<MeetingTranscriptSource | undefined>
}

// The history port's epoch-millisecond times as ISO; any other form passes as given.
const isoOf = (ts: string) => (/^\d{1,16}$/.test(ts) ? new Date(Number(ts)).toISOString() : ts)

const senderKindOf = (m: PlatformChannelHistoryMessage) => (m.isBot ? 'bot' : m.outside ? 'outside' : 'member')

/** Each sender's name as the platform gives it, from the read or else the profile past any remark, which the Control Plane adds; a failed lookup leaves it out. */
async function senderNames(
  conn: PlatformConnection,
  messages: readonly PlatformChannelHistoryMessage[]
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  for (const m of messages) if (m.senderName) names.set(m.sender, m.senderName)
  const unnamed = [...new Set(messages.filter((m) => !m.isBot && !names.has(m.sender)).map((m) => m.sender))]
  const profiles = await Promise.allSettled(unnamed.map((id) => platformUserProfile(conn, id)))
  profiles.forEach((answer, i) => {
    const name = answer.status === 'fulfilled' ? answer.value.name : undefined
    if (name && name !== unnamed[i]) names.set(unnamed[i]!, name)
  })
  return names
}

/** Read one page of an archived conversation for the console's notes page; nothing of it is kept. */
export async function readNotesSource(
  deps: NotesSourceControlDeps,
  req: NotesSourceMessagesReq
): Promise<NotesSourceMessagesPage> {
  const conn = deps.connectionForIntegration?.(req.integrationId)
  if (!conn) return { refused: 'no_connection' }
  if (!conn.getChannelHistory || conn.isArchivedConversation?.(req.conversationId) !== true)
    return { refused: 'no_archive' }
  const limit = req.limit ?? NOTES_SOURCE_PAGE_DEFAULT
  let page
  try {
    page = await conn.getChannelHistory(req.conversationId, {
      limit,
      withMedia: true,
      ...(req.cursor ? { cursor: req.cursor } : {})
    })
  } catch {
    return { refused: 'unreachable' }
  }
  const read = page.messages.slice(0, limit)
  const names = await senderNames(conn, read)
  const messages = read.map((m): NotesSourceMessage => {
    const kind = m.kind ?? 'text'
    const name = names.get(m.sender)
    return {
      id: m.id ?? m.ts,
      ts: isoOf(m.ts),
      senderId: m.sender,
      ...(name ? { senderName: name } : {}),
      senderKind: senderKindOf(m),
      kind,
      ...(kind === 'text' ? { text: m.text } : {}),
      ...(kind !== 'text' && m.media ? { media: m.media } : {})
    }
  })
  return {
    messages,
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    ...(page.gap ? { gap: page.gap } : {})
  }
}

export const notesSourceMessages: ControlHandler<NotesSourceControlDeps> = (frame: AnyFrame, deps, wire) => {
  Promise.resolve()
    .then(() => readNotesSource(deps, frame.payload as NotesSourceMessagesReq))
    .then((page) => wire.reply(frame, 'notes/source/messages/page', page))
    .catch((err) =>
      wire.sendError(frame.id, 'INTERNAL', `notes/source/messages failed: ${(err as Error).message}`, false)
    )
}

// Items read for slicing, kept briefly so a download's later slices do not fetch the item again.
const MEDIA_HELD_MS = 60_000
const MEDIA_HELD_MAX = 4
const heldMedia = new Map<string, { bytes: Buffer; contentType: string; at: number }>()

/** Forget every held item; for tests. */
export function clearHeldNotesMedia(): void {
  heldMedia.clear()
}

function archiveRefusal(error: unknown): 'not_found' | 'too_large' | 'unreachable' {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'not_found' ? 'not_found' : code === 'too_large' ? 'too_large' : 'unreachable'
}

/** One slice of a source message's held media; the conversation is the notes' own, never the browser's. */
export async function readNotesSourceMedia(
  deps: NotesSourceControlDeps,
  req: NotesSourceMediaReq,
  now = Date.now()
): Promise<NotesSourceMediaSlice> {
  const conn = deps.connectionForIntegration?.(req.integrationId)
  if (!conn) return { refused: 'no_connection' }
  if (!conn.getArchivedMedia || conn.isArchivedConversation?.(req.conversationId) !== true)
    return { refused: 'no_archive' }
  for (const [k, v] of heldMedia) if (now - v.at > MEDIA_HELD_MS) heldMedia.delete(k)
  const key = JSON.stringify([req.integrationId, req.conversationId, req.messageId])
  let item = req.offset > 0 ? heldMedia.get(key) : undefined
  if (!item) {
    try {
      const read = await conn.getArchivedMedia(req.conversationId, req.messageId)
      item = { ...read, at: now }
    } catch (error) {
      return { refused: archiveRefusal(error) }
    }
    if (item.bytes.byteLength > NOTES_SOURCE_MEDIA_MAX_BYTES) return { refused: 'too_large' }
    heldMedia.delete(key)
    heldMedia.set(key, item)
    while (heldMedia.size > MEDIA_HELD_MAX) heldMedia.delete(heldMedia.keys().next().value!)
  }
  const size = item.bytes.byteLength
  if (req.offset >= size) return { refused: 'not_found' }
  const end = Math.min(size, req.offset + NOTES_SOURCE_MEDIA_SLICE_BYTES)
  if (end >= size) heldMedia.delete(key)
  return {
    size,
    contentType: item.contentType,
    offset: req.offset,
    content: item.bytes.subarray(req.offset, end).toString('base64'),
    ...(end < size ? { nextOffset: end } : {})
  }
}

export const notesSourceMedia: ControlHandler<NotesSourceControlDeps> = (frame: AnyFrame, deps, wire) => {
  Promise.resolve()
    .then(() => readNotesSourceMedia(deps, frame.payload as NotesSourceMediaReq))
    .then((slice) => wire.reply(frame, 'notes/source/media/slice', slice))
    .catch((err) => wire.sendError(frame.id, 'INTERNAL', `notes/source/media failed: ${(err as Error).message}`, false))
}

/** Segments a transcript page holds when the request names no limit. */
export const NOTES_SOURCE_MEETING_PAGE_DEFAULT = 100
const MEETING_READ_ROWS = 200

/** Read one page of a meeting's transcript for the console's notes page, newest first; nothing of it is kept elsewhere. */
export async function readMeetingTranscript(
  deps: NotesSourceControlDeps,
  req: NotesSourceMeetingReq
): Promise<NotesSourceMeetingPage> {
  const source = await deps.meetingTranscriptSource?.(req.agentId, req.meetingId)
  if (!source) return { refused: 'not_found' }
  let before: number | undefined
  if (req.cursor !== undefined) {
    if (!/^\d{1,16}$/.test(req.cursor)) return { refused: 'bad_cursor' }
    before = Number(req.cursor)
  }
  const limit = Math.min(req.limit ?? NOTES_SOURCE_MEETING_PAGE_DEFAULT, NOTES_SOURCE_MEETING_PAGE_MAX)
  const segments: MeetingTranscriptSegment[] = []
  const gaps: { from: string; to: string }[] = []
  let last: number | undefined
  let more = false
  read: for (;;) {
    const rows = await source.read(before, MEETING_READ_ROWS)
    for (const row of rows) {
      if (segments.length >= limit || gaps.length >= NOTES_SOURCE_MEETING_PAGE_MAX) {
        more = true
        break read
      }
      if (row.text === null)
        gaps.push({ from: new Date(row.startedAt).toISOString(), to: new Date(row.endedAt).toISOString() })
      else
        segments.push({
          seq: row.seq,
          at: new Date(row.startedAt).toISOString(),
          endAt: new Date(row.endedAt).toISOString(),
          ...(row.speaker ? { speaker: row.speaker } : {}),
          text: row.text
        })
      last = row.seq
    }
    if (rows.length < MEETING_READ_ROWS) break
    before = rows[rows.length - 1]!.seq
  }
  return {
    segments,
    ...(more && last !== undefined ? { nextCursor: String(last) } : {}),
    ...(gaps.length ? { gaps } : {}),
    state: source.state,
    ...(source.title ? { title: source.title } : {})
  }
}

export const notesSourceMeeting: ControlHandler<NotesSourceControlDeps> = (frame: AnyFrame, deps, wire) => {
  Promise.resolve()
    .then(() => readMeetingTranscript(deps, frame.payload as NotesSourceMeetingReq))
    .then((page) => wire.reply(frame, 'notes/source/meeting/page', page))
    .catch((err) =>
      wire.sendError(frame.id, 'INTERNAL', `notes/source/meeting failed: ${(err as Error).message}`, false)
    )
}
