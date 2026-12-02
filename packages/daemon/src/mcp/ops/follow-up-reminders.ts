// A reminder as followUp's `remind` mode, listed by listTasks and cancelled by stopTask (assistant-mode.md §5.12): the reminder ledger behind the task tools.
import { z } from 'zod'
import { isSubsessionCoordinate } from '../../session/subsession-coordinate.js'
import { ASSISTANT_DRAFT_TEXT_MAX } from '../../store/assistant-drafts.js'
import { parseArgs, requiredString } from './args.js'
import { placeOfSession } from './assistant-items.js'
import { cancelReminder, remind, type AssistantReminderDeps } from './assistant-reminders.js'
import type { ToolHandler } from './context.js'

/** What a `remind` follow-up takes: when, and the exact text; a title or done-when given with it is ignored. */
const REMIND_MODE_ARGS = z.object({
  at: requiredString('at'),
  text: requiredString('text')
    .max(ASSISTANT_DRAFT_TEXT_MAX, `argument text must be at most ${ASSISTANT_DRAFT_TEXT_MAX} characters`)
    .refine((value) => value.trim() !== '', 'argument text must not be empty')
})

const modeOf = (args: unknown): unknown => (args as { mode?: unknown } | null | undefined)?.mode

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

/** `followUp` with mode `remind` sets a reminder: fixed text at a set time, posted by the daemon with no turn. */
export function followUpWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    if (modeOf(args) !== 'remind') return await inner(ctx, args, deps)
    const input = parseArgs(REMIND_MODE_ARGS, args)
    const set = (await remind(ctx, { at: input.at, message: input.text }, deps)) as { id: string; at: string }
    return {
      taskId: set.id,
      followUp: { mode: 'remind', at: set.at, text: input.text },
      note:
        'Set. The daemon posts the text here as written at that time; you are not woken for it. listTasks shows ' +
        'it and stopTask cancels it. Never show the taskId to people.'
    }
  }
}

/** This conversation's pending reminders, soonest first; none in a background session or without a ledger. */
async function pendingReminders(
  ctx: Parameters<ToolHandler<AssistantReminderDeps>>[0],
  deps: AssistantReminderDeps
): Promise<ListedReminder[]> {
  const ledger = deps.assistantReminders?.ledger
  if (!ledger || isSubsessionCoordinate(ctx.thread)) return []
  const open = await ledger.listOpen(ctx.agentId, placeOfSession(ctx))
  return open
    .filter((reminder) => reminder.status === 'pending')
    .map((reminder) => ({
      taskId: reminder.id,
      kind: 'reminder' as const,
      title: titleOf(reminder.message),
      state: 'waiting' as const,
      running: false as const,
      at: new Date(reminder.dueAt).toISOString(),
      text: reminder.message
    }))
}

/** `listTasks` also lists the reminders set in this conversation, after its tasks. */
export function listTasksWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    const listed = (await inner(ctx, args, deps)) as { tasks?: unknown[]; note?: string }
    const reminders = await pendingReminders(ctx, deps).catch(() => [])
    if (reminders.length === 0 || !Array.isArray(listed.tasks)) return listed
    return {
      ...listed,
      tasks: [...listed.tasks, ...reminders],
      note:
        (listed.tasks.length > 0 && listed.note ? `${listed.note} ` : '') +
        'A reminder is fixed text the daemon posts here at its time, with no turn of yours; stopTask cancels it by its taskId.'
    }
  }
}

/** `stopTask` on a reminder's id cancels that reminder; any other id is the task tools' own. */
export function stopTaskWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    const taskId = (args as { taskId?: unknown } | null | undefined)?.taskId
    const reminders = typeof taskId === 'string' ? await pendingReminders(ctx, deps).catch(() => []) : []
    if (typeof taskId !== 'string' || !reminders.some((reminder) => reminder.taskId === taskId))
      return await inner(ctx, args, deps)
    await cancelReminder(ctx, { id: taskId }, deps)
    return { result: 'stopped', taskId, note: 'The reminder is cancelled. Nothing will be posted for it.' }
  }
}
