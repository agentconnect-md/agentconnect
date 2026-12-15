// A notes run's read of its own conversation's older messages (notes.md §4.3): the conversation is the run's, never an argument.
import { z } from 'zod'
import type { PlatformChannelHistoryMessage } from '../platforms/contract.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'
import { parseArgs } from '../mcp/ops/args.js'
import type { SessionContext, ToolHandler } from '../mcp/ops/context.js'
import { isNotesCoordinate } from './coordinate.js'
import { archiveGapWithin, notesMessages, quotedMessages } from './prompt.js'
import type { NotesConnection, NotesJob } from './watch.js'
import type { MeetingTranscriptRow } from '../store/meetings.js'
import {
  MAX_LISTED_GAPS,
  MEETING_READ_PAGE,
  isoTime,
  quotedTranscript,
  type MeetingNotesJob,
  type MeetingTranscriptReader
} from './meeting.js'

/** Messages one call returns when it names no limit, and the most it may name. */
export const NOTES_HISTORY_DEFAULT_LIMIT = 50
export const NOTES_HISTORY_MAX_LIMIT = 100
/** The most message text one call returns, in characters; past it the rest is left for the next call. */
export const NOTES_HISTORY_MAX_TEXT_CHARS = 20_000
/** The largest page the archive serves. */
const ARCHIVE_PAGE = 200

export const NOTES_HISTORY_ARGS = z.object({
  before: z
    .string('argument before must be a string')
    .max(64)
    .refine((v) => !Number.isNaN(Date.parse(v)), 'argument before must be an ISO time')
    .optional(),
  cursor: z
    .string('argument cursor must be a string')
    .max(24)
    .regex(/^\d{1,16}\.\d{1,6}$/, 'argument cursor must be the cursor a previous call returned')
    .optional(),
  limit: z
    .number('argument limit must be a number')
    .int('argument limit must be a whole number')
    .min(1, 'argument limit must be 1 or more')
    .max(NOTES_HISTORY_MAX_LIMIT, `argument limit must be at most ${NOTES_HISTORY_MAX_LIMIT}`)
    .optional()
})

export const NOTES_HISTORY_TOOL: ToolDescriptor = {
  name: 'readConversationHistory',
  description:
    'Read earlier messages of the conversation or meeting these notes are for, newest first in pages, as quoted data. ' +
    'Pass the `cursor` a call returns to read further back.',
  inputSchema: obj({
    before: { type: 'string', description: 'An ISO time to start before; omit for the newest.' },
    cursor: { type: 'string', description: 'The cursor a previous call returned; it wins over `before`.' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: NOTES_HISTORY_MAX_LIMIT,
      description: `How many messages, default ${NOTES_HISTORY_DEFAULT_LIMIT}.`
    }
  })
}

/** A live notes run: an archived conversation read through its bot's connection, or a meeting read from the store. */
export type NotesLiveRun =
  | { kind: 'archive'; job: NotesJob; conn: NotesConnection }
  | { kind: 'meeting'; job: MeetingNotesJob; read: MeetingTranscriptReader }

/** The live notes run a session belongs to: the job it was started for and what it reads through. */
export interface NotesHistoryDeps {
  notesRun?(ctx: SessionContext): Promise<NotesLiveRun | undefined>
}

/** One page of the run's own conversation from `cursor` or `before`, never past the activity the run is for, as quoted data. */
export async function readNotesHistory(
  conn: NotesConnection,
  job: NotesJob,
  args: z.output<typeof NOTES_HISTORY_ARGS>,
  nonce?: string
): Promise<string> {
  const limit = args.limit ?? NOTES_HISTORY_DEFAULT_LIMIT
  // A cursor `<t>.<skip>` reads at or before t, past the first `skip` messages at t that earlier calls returned.
  const [t, skip] = args.cursor
    ? (args.cursor.split('.').map(Number) as [number, number])
    : [args.before === undefined ? job.activityAt : Date.parse(args.before) - 1, 0]
  const latest = Math.min(t, job.activityAt)
  const want = skip + limit + 1
  const raw: PlatformChannelHistoryMessage[] = []
  let archiveCursor: string | undefined
  for (;;) {
    const page = await conn.getChannelHistory(job.conversationId, {
      latest: String(latest),
      limit: Math.min(ARCHIVE_PAGE, want - raw.length),
      ...(archiveCursor ? { cursor: archiveCursor } : {})
    })
    raw.push(...page.messages.filter((m) => Number(m.ts) <= latest))
    archiveCursor = page.hasMore ? page.nextCursor : undefined
    if (!archiveCursor || raw.length >= want) break
  }
  // Skipping by count relies on the archive returning messages that share a time in the same order on every read.
  let skipped = 0
  const unread = raw.filter((m) => !(Number(m.ts) === t && skipped++ < skip))
  let budget = NOTES_HISTORY_MAX_TEXT_CHARS
  const kept: PlatformChannelHistoryMessage[] = []
  for (const m of unread.slice(0, limit)) {
    if (m.text.length > budget) {
      if (kept.length === 0) kept.push({ ...m, text: `${m.text.slice(0, budget)} […]` })
      break
    }
    budget -= m.text.length
    kept.push(m)
  }
  const oldest = kept.length ? Number(kept[kept.length - 1]!.ts) : undefined
  const more = oldest !== undefined && (archiveCursor !== undefined || unread.length > kept.length)
  let next: string | undefined
  if (more) {
    const atOldest = kept.filter((m) => Number(m.ts) === oldest).length
    next = `${oldest}.${oldest === t ? skip + atOldest : atOldest}`
  }
  const messages = await notesMessages(conn, kept)
  const gap = archiveGapWithin(conn, more ? oldest! - 1 : -Infinity, latest)
  const iso = (at: number) => new Date(at).toISOString()
  const header = [
    messages.length
      ? `Messages: ${messages.length}, from ${iso(messages[0]!.at)} to ${iso(messages[messages.length - 1]!.at)}, oldest first.`
      : `Messages: none at or before ${iso(latest)}.`,
    next !== undefined
      ? `There are earlier messages: pass cursor ${JSON.stringify(next)} to read them.`
      : 'The archive holds no earlier messages.',
    ...(gap ? [`The archive did not keep messages from ${gap.from} to ${gap.to}; any in that span are missing.`] : [])
  ]
  return [...header, ...quotedMessages(messages, nonce)].join('\n')
}

/** The notes run's history read; any other session, or a run no longer live, is refused. */
export const readConversationHistory: ToolHandler<NotesHistoryDeps> = async (ctx, args, deps) => {
  const a = parseArgs(NOTES_HISTORY_ARGS, args)
  const run = isNotesCoordinate(ctx.thread) ? await deps.notesRun?.(ctx) : undefined
  if (!run)
    throw new Error('readConversationHistory: this session is not a live notes run, so it has no conversation to read.')
  if (run.kind === 'meeting') return await readMeetingHistory(run.read, run.job, a)
  return await readNotesHistory(run.conn, run.job, a)
}

/** One page of the run's own meeting, newest first from `cursor` or `before`, as quoted data. */
export async function readMeetingHistory(
  read: MeetingTranscriptReader,
  job: MeetingNotesJob,
  args: z.output<typeof NOTES_HISTORY_ARGS>,
  nonce?: string
): Promise<string> {
  const limit = args.limit ?? NOTES_HISTORY_DEFAULT_LIMIT
  // A cursor `<seq>.0` reads the segments before that seq.
  let before = args.cursor ? Number(args.cursor.split('.')[0]) : undefined
  const until = args.cursor === undefined && args.before !== undefined ? Date.parse(args.before) : undefined
  const kept: MeetingTranscriptRow[] = []
  const gaps: MeetingTranscriptRow[] = []
  let budget = NOTES_HISTORY_MAX_TEXT_CHARS
  let more = false
  let next: number | undefined
  scan: for (;;) {
    const rows = await read.transcript(job.meeting.meetingId, before, MEETING_READ_PAGE)
    for (const row of rows) {
      if (until !== undefined && row.startedAt >= until) continue
      if (kept.length >= limit || (row.text !== null && row.text.length > budget)) {
        more = true
        break scan
      }
      if (row.text === null) gaps.push(row)
      else {
        budget -= row.text.length
        kept.push(row)
      }
      next = row.seq
    }
    if (rows.length < MEETING_READ_PAGE) break
    before = rows[rows.length - 1]!.seq
  }
  const segments = kept.reverse()
  const listed = gaps.reverse().slice(0, MAX_LISTED_GAPS)
  const header = [
    segments.length
      ? `Segments: ${segments.length}, from ${isoTime(segments[0]!.startedAt)} to ${isoTime(segments[segments.length - 1]!.endedAt)}, oldest first.`
      : 'Segments: none.',
    more && next !== undefined
      ? `There are earlier segments: pass cursor ${JSON.stringify(`${next}.0`)} to read them.`
      : 'The transcript holds no earlier segments.',
    ...(listed.length
      ? [
          `Audio was lost or not transcribed from ${listed.map((g) => `${isoTime(g.startedAt)} to ${isoTime(g.endedAt)}`).join(', ')}.`
        ]
      : [])
  ]
  return [...header, ...quotedTranscript(segments, nonce)].join('\n')
}
