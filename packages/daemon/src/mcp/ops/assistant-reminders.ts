// A reminder, for every agent (assistant-mode.md §5.9, §5.12): followUp's `remind` mode sets one, listTasks lists it and stopTask cancels it; the daemon posts its text with no model turn.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isCoordinatorCoordinate } from '../../session/append-coordinate.js'
import { isSubsessionCoordinate } from '../../session/subsession-coordinate.js'
import { ASSISTANT_DRAFT_TEXT_MAX } from '../../store/assistant-drafts.js'
import {
  ASSISTANT_REMINDER_HORIZON_MS,
  ASSISTANT_REMINDER_PENDING_MAX,
  type AssistantReminderLedger
} from '../../store/assistant-reminders.js'
import { parseArgs, requiredString } from './args.js'
import { OFFSET_INSTANT, placeOfSession } from './assistant-items.js'
import type { SessionContext, ToolHandler } from './context.js'
import type { ShareFileDeps } from './share-file.js'

/** The ledger calls the tools make. */
export type AssistantReminderLedgerPort = Pick<AssistantReminderLedger, 'create' | 'listOpen' | 'cancel'>

export interface AssistantReminderDeps extends Pick<ShareFileDeps, 'shareTarget'> {
  assistantReminders?: {
    /** Every agent's reminders, in or out of assistant mode. */
    ledger: AssistantReminderLedgerPort
    /** The platform user whose message started the live turn; undefined when no person did. */
    requesterFor(ctx: SessionContext): Promise<string | undefined>
    /** Whether the daemon can post through this bot with no turn; a port without it posts everywhere. */
    posts?(integrationId: string): boolean
    now(): number
  }
}

const AT_MESSAGE = 'argument at must be an ISO-8601 instant with an offset, e.g. 2026-10-09T09:00:00+08:00'

/** What a `remind` follow-up takes: when, and the exact text; a title or done-when given with it is ignored. */
const REMIND_ARGS = z.object({
  at: z
    .string(AT_MESSAGE)
    .refine((value) => OFFSET_INSTANT.test(value) && !Number.isNaN(Date.parse(value)), AT_MESSAGE)
    .transform((value) => Date.parse(value)),
  text: requiredString('text')
    .max(ASSISTANT_DRAFT_TEXT_MAX, `argument text must be at most ${ASSISTANT_DRAFT_TEXT_MAX} characters`)
    .refine((value) => value.trim() !== '', 'argument text must not be empty')
})

const BACKGROUND = 'this is a background session with no conversation of its own'
const NOT_SET = 'No reminder was set.'

const iso = (ms: number): string => new Date(ms).toISOString()

/** Where this session's replies land: the conversation a reminder posts into, or why there is none. */
function conversationOf(ctx: SessionContext, deps: AssistantReminderDeps) {
  if (isSubsessionCoordinate(ctx.thread)) throw new Error(`followUp: ${BACKGROUND}. ${NOT_SET}`)
  const target = deps.shareTarget?.(ctx)
  if (!target) throw new Error(`followUp: a reminder is not available in this environment. ${NOT_SET}`)
  if (!target.ok) {
    throw new Error(
      target.reason === 'headless'
        ? `followUp: this turn posts nothing visible, so it has no conversation to remind. ${NOT_SET}`
        : `followUp: this session has no conversation of its own to post into. ${NOT_SET}`
    )
  }
  if (target.surface === 'page') throw new Error(`followUp: ${BACKGROUND}. ${NOT_SET}`)
  const integrationId = target.integrationId ?? ctx.integrationId
  // Only the session's own conversation, reached through its own bot; webchat has no post path without a turn.
  if (target.platform !== ctx.platform || target.channel !== ctx.channel || integrationId === undefined) {
    throw new Error(
      'followUp: a reminder posts through a chat platform, and this conversation has none the daemon can post to ' +
        `on its own (webchat is not supported yet). ${NOT_SET}`
    )
  }
  return { integrationId, thread: target.thread ?? null }
}

/** `followUp` with mode `remind` sets a reminder: fixed text at a set time, posted by the daemon with no turn. */
export function followUpWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    if ((args as { mode?: unknown } | null | undefined)?.mode !== 'remind') return await inner(ctx, args, deps)
    const input = parseArgs(REMIND_ARGS, args)
    const port = deps.assistantReminders
    if (!port) throw new Error(`followUp: reminders are not available on this daemon. ${NOT_SET}`)
    const target = conversationOf(ctx, deps)
    // Refused here, as `do` is, where the sweep's post would only fail and drop it unseen.
    if (port.posts?.(target.integrationId) === false)
      throw new Error(
        `followUp: a reminder cannot be posted in this kind of conversation yet. Tell the person. ${NOT_SET}`
      )
    const now = port.now()
    if (input.at <= now) throw new Error(`followUp: argument at must be in the future. ${NOT_SET}`)
    if (input.at > now + ASSISTANT_REMINDER_HORIZON_MS)
      throw new Error(`followUp: argument at must be at most 366 days from now. ${NOT_SET}`)
    const created = await port.ledger.create({
      id: randomUUID(),
      agentId: ctx.agentId,
      place: placeOfSession(ctx),
      integrationId: target.integrationId,
      thread: ctx.thread,
      targetThread: target.thread,
      targetDm: ctx.isDm,
      message: input.text,
      dueAt: input.at,
      requesterId: (await port.requesterFor(ctx)) ?? null,
      now
    })
    if (!created) {
      throw new Error(
        `followUp: this agent already holds ${ASSISTANT_REMINDER_PENDING_MAX} pending reminders, the most it may. ` +
          `${NOT_SET} Cancel one with stopTask or wait for one to be posted.`
      )
    }
    return {
      taskId: created.id,
      followUp: { mode: 'remind', at: iso(created.dueAt), text: created.message },
      note:
        'Set. The daemon posts the text here as written at that time; you are not woken for it. listTasks shows ' +
        'it and stopTask cancels it. Never show the taskId to people.'
    }
  }
}

/** A reminder as the task tools list it. */
export interface ListedReminder {
  taskId: string
  kind: 'reminder'
  title: string
  state: 'waiting'
  running: false
  at: string
  text: string
}

const titleOf = (text: string): string => {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/** This conversation's reminders not yet posted or cancelled, soonest first; none in a background session or without a ledger. */
async function openReminders(ctx: SessionContext, deps: AssistantReminderDeps) {
  const ledger = deps.assistantReminders?.ledger
  if (!ledger || isSubsessionCoordinate(ctx.thread)) return []
  return await ledger.listOpen(ctx.agentId, placeOfSession(ctx))
}

const REMINDER_NOTE = 'A reminder is fixed text the daemon posts here at its time, with no turn of yours'

/** `listTasks` also lists the reminders set in this conversation: after its tasks, or beside a coordinator's two lists. */
export function listTasksWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    const listed = (await inner(ctx, args, deps)) as { tasks?: unknown[]; note?: string }
    const open = await openReminders(ctx, deps).catch(() => [])
    const reminders = open
      .filter((reminder) => reminder.status === 'pending')
      .map((reminder): ListedReminder => ({
        taskId: reminder.id,
        kind: 'reminder',
        title: titleOf(reminder.message),
        state: 'waiting',
        running: false,
        at: iso(reminder.dueAt),
        text: reminder.message
      }))
    if (reminders.length === 0) return listed
    if (Array.isArray(listed.tasks)) {
      return {
        ...listed,
        tasks: [...listed.tasks, ...reminders],
        note:
          (listed.tasks.length > 0 && listed.note ? `${listed.note} ` : '') +
          `${REMINDER_NOTE}; stopTask cancels it by its taskId.`
      }
    }
    // A coordinator's first page names them once; it sets a reminder and leaves cancelling one to a task, which has stopTask.
    if (!isCoordinatorCoordinate(ctx.thread) || (args as { after?: unknown } | null | undefined)?.after != null)
      return listed
    return {
      ...listed,
      reminders,
      note:
        (listed.note ? `${listed.note} ` : '') +
        `\`reminders\` are set in this conversation and not posted yet. ${REMINDER_NOTE}. To cancel one, open a ` +
        'task for the request: the task cancels it with stopTask.'
    }
  }
}

/** `stopTask` on a reminder's id cancels that reminder; any other id is the task tools' own. */
export function stopTaskWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    const taskId = (args as { taskId?: unknown } | null | undefined)?.taskId
    const open = typeof taskId === 'string' ? await openReminders(ctx, deps).catch(() => []) : []
    if (typeof taskId !== 'string' || !open.some((reminder) => reminder.id === taskId))
      return await inner(ctx, args, deps)
    const port = deps.assistantReminders!
    const reminder = await port.ledger.cancel(ctx.agentId, taskId, placeOfSession(ctx), port.now())
    if (reminder?.status === 'cancelled')
      return { result: 'stopped', taskId, note: 'The reminder is cancelled. Nothing will be posted for it.' }
    return {
      result: 'refused',
      reason:
        reminder?.status === 'delivering'
          ? 'The reminder is being posted right now and can no longer be cancelled. Nothing was stopped.'
          : 'The reminder is no longer pending. Nothing was stopped.'
    }
  }
}
