// A notes run's read of its own conversation's older messages (notes.md §4.3): the conversation is the run's, never an argument.
import { z } from 'zod'
import type { PlatformChannelHistoryMessage } from '../platforms/contract.js'
import { obj, type ToolDescriptor } from '../tool-schema/descriptor.js'
import { parseArgs } from '../mcp/ops/args.js'
import type { SessionContext, ToolHandler } from '../mcp/ops/context.js'
import { isNotesCoordinate } from './coordinate.js'
import { archiveGapWithin, notesMessages, quotedMessages } from './prompt.js'
import type { NotesConnection, NotesJob } from './watch.js'

/** Messages one call returns when it names no limit, and the most it may name. */
export const NOTES_HISTORY_DEFAULT_LIMIT = 50
export const NOTES_HISTORY_MAX_LIMIT = 100
/** The most message text one call returns, in characters; past it the rest is left for the next call. */
export const NOTES_HISTORY_MAX_TEXT_CHARS = 20_000

export const NOTES_HISTORY_ARGS = z.object({
  before: z
    .string('argument before must be a string')
    .max(64)
    .refine((v) => !Number.isNaN(Date.parse(v)), 'argument before must be an ISO time')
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
    'Read earlier messages of the conversation these notes are for, newest first in pages, as quoted data. ' +
    'Pass the `before` time a call returns to read further back.',
  inputSchema: obj({
    before: { type: 'string', description: 'An ISO time: only messages before it; omit for the newest.' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: NOTES_HISTORY_MAX_LIMIT,
      description: `How many messages, default ${NOTES_HISTORY_DEFAULT_LIMIT}.`
    }
  })
}

/** The live notes run a session belongs to: the job it was started for and the connection it reads through. */
export interface NotesHistoryDeps {
  notesRun?(ctx: SessionContext): Promise<{ job: NotesJob; conn: NotesConnection } | undefined>
}

/** One page of the run's own conversation before `before`, never past the activity the run is for, wrapped as quoted data. */
export async function readNotesHistory(
  conn: NotesConnection,
  job: NotesJob,
  args: z.output<typeof NOTES_HISTORY_ARGS>,
  nonce?: string
): Promise<string> {
  const limit = args.limit ?? NOTES_HISTORY_DEFAULT_LIMIT
  const latest = args.before === undefined ? job.activityAt : Math.min(Date.parse(args.before) - 1, job.activityAt)
  // One message past the limit shows whether the next call must start inside the oldest returned time.
  const page = await conn.getChannelHistory(job.conversationId, { latest: String(latest), limit: limit + 1 })
  const raw = page.messages.filter((m) => Number(m.ts) <= latest)
  let budget = NOTES_HISTORY_MAX_TEXT_CHARS
  const kept: PlatformChannelHistoryMessage[] = []
  for (const m of raw.slice(0, limit)) {
    if (m.text.length > budget) {
      if (kept.length === 0) kept.push({ ...m, text: `${m.text.slice(0, budget)} […]` })
      break
    }
    budget -= m.text.length
    kept.push(m)
  }
  let next: number | undefined
  if ((page.hasMore || raw.length > kept.length) && kept.length) {
    const oldest = Number(kept[kept.length - 1]!.ts)
    const leftOut = raw[kept.length]
    next = oldest
    // A message left out at the oldest time: that time's messages go whole to the next call, which reads up to it.
    if (leftOut && Number(leftOut.ts) === oldest && kept.some((m) => Number(m.ts) > oldest)) {
      while (Number(kept[kept.length - 1]!.ts) === oldest) kept.pop()
      next = oldest + 1
    }
  }
  const messages = await notesMessages(conn, kept)
  const gap = archiveGapWithin(conn, next === undefined ? -Infinity : next - 1, latest)
  const iso = (t: number) => new Date(t).toISOString()
  const header = [
    messages.length
      ? `Messages: ${messages.length}, from ${iso(messages[0]!.at)} to ${iso(messages[messages.length - 1]!.at)}, oldest first.`
      : `Messages: none before ${iso(latest + 1)}.`,
    next !== undefined
      ? `There are earlier messages: pass before ${JSON.stringify(iso(next))} to read them.`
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
  return await readNotesHistory(run.conn, run.job, a)
}
