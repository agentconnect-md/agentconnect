// A reminder, for every agent (assistant-mode.md §5.9, §5.12): followUp's `remind` mode takes a follow-up whose fixed text the daemon posts at its time, with no model turn.
import { z } from 'zod'
import { REMINDER_HORIZON_MS } from '../../assistant/reminders.js'
import { isSubsessionCoordinate } from '../../session/subsession-coordinate.js'
import { ASSISTANT_DRAFT_TEXT_MAX } from '../../store/assistant-drafts.js'
import { reminderTitle } from '../../store/assistant-watch-tasks.js'
import { parseArgs, requiredString } from './args.js'
import { OFFSET_INSTANT, type AssistantItemDeps } from './assistant-items.js'
import type { SessionContext, ToolHandler } from './context.js'
import type { ShareFileDeps } from './share-file.js'

export type AssistantReminderDeps = AssistantItemDeps & Pick<ShareFileDeps, 'shareTarget'>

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
function conversationOf(ctx: SessionContext, deps: AssistantReminderDeps): { thread: string | undefined } {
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
  return { thread: target.thread ?? undefined }
}

/** `followUp` with mode `remind` takes a reminder: fixed text at a set time, posted by the daemon with no turn. */
export function followUpWithReminders<D>(inner: ToolHandler<D>): ToolHandler<D & AssistantReminderDeps> {
  return async (ctx, args, deps) => {
    if ((args as { mode?: unknown } | null | undefined)?.mode !== 'remind') return await inner(ctx, args, deps)
    const input = parseArgs(REMIND_ARGS, args)
    const port = deps.assistantItems
    if (!port?.take) throw new Error(`followUp: reminders are not available on this daemon. ${NOT_SET}`)
    const target = conversationOf(ctx, deps)
    const now = port.now()
    if (input.at <= now) throw new Error(`followUp: argument at must be in the future. ${NOT_SET}`)
    if (input.at > now + REMINDER_HORIZON_MS)
      throw new Error(`followUp: argument at must be at most 366 days from now. ${NOT_SET}`)
    const asker = await port.askerFor(ctx)
    const item = await port.take(ctx, {
      title: reminderTitle(input.text),
      comeBackAt: input.at,
      remindText: input.text,
      // Where this turn's replies land, which a coordinator's call takes from the message it names.
      replyThread: target.thread ?? null,
      ...(asker ? { asker } : {})
    })
    return {
      taskId: item.taskKey,
      followUp: { mode: 'remind', at: iso(item.comeBackAt ?? input.at), text: input.text },
      note:
        'Set. The daemon posts the text here as written at that time; you are not woken for it. listTasks shows ' +
        'it and stopTask cancels it. Never show the taskId to people.'
    }
  }
}
