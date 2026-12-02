// Every agent's reminders (assistant-mode.md §5.9): a follow-up row whose fixed text the duty holder posts at its time, with no model turn.
import type { Agent } from '../agents/agent-schema.js'
import { isSendQueueTimeout } from '../platforms/send-queue.js'
import type { AssistantWatchTasks, WatchTaskOverview } from '../store/assistant-watch-tasks.js'

/** Reminders an agent may hold pending at once. */
export const REMINDER_PENDING_MAX = 100
/** How far ahead a reminder may be set. */
export const REMINDER_HORIZON_MS = 366 * 24 * 60 * 60_000
/** A reminder more overdue than this when it could first be posted (after a pause) is dropped instead. */
export const REMINDER_LATE_MAX_MS = 24 * 60 * 60_000
/** Platform errors a reminder survives before it is dropped. */
export const REMINDER_MAX_ATTEMPTS = 3
/** A claim older than this was cut short by a restart or a handover, so it may have posted and is never posted again. */
export const REMINDER_CLAIM_STALE_MS = 10 * 60_000
/** A webchat reminder is due this long before its idle conversation could be purged, so the two sweeps never race. */
export const REMINDER_RETENTION_MARGIN_MS = 24 * 60 * 60_000

/** Due reminders one sweep posts per agent; the rest wait for the next sweep. */
const REMINDERS_PER_SWEEP = 20

/** The follow-up rows a sweep reads and settles. */
export type ReminderRows = Pick<
  AssistantWatchTasks,
  | 'reminderAgentsWithWork'
  | 'dueReminders'
  | 'staleReminderClaims'
  | 'claimReminder'
  | 'releaseReminder'
  | 'settleReminder'
  | 'appendObservation'
>

export interface AssistantRemindersHost {
  now(): number
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void }
  agents(): Iterable<Pick<Agent, 'id'>>
  /** This daemon holds the agent's duty, and the agent is neither paused nor draining. */
  mayDeliver(agentId: string): boolean
  draining(): boolean
  reminders: ReminderRows
  /** Why this reminder can no longer be posted where it was set, or undefined while it can: the agent is switched off there, or the conversation is gone. */
  unpostable(reminder: WatchTaskOverview): Promise<string | undefined>
  /** Post the text as the agent, the way an approved draft posts; the message id, or undefined when none came back. Throws on a platform error. */
  post(reminder: WatchTaskOverview): Promise<string | undefined>
}

export class AssistantReminders {
  private sweeping = false

  constructor(private readonly host: AssistantRemindersHost) {}

  /** One pass over the agents this daemon delivers for: drop the long overdue and the cut claims, post what is due. */
  async sweep(): Promise<void> {
    if (this.sweeping || this.host.draining()) return
    this.sweeping = true
    try {
      const deliverable = [...this.host.agents()].map((agent) => agent.id).filter((id) => this.host.mayDeliver(id))
      if (deliverable.length === 0) return
      const now = this.host.now()
      // One probe for every agent, so an agent with nothing due costs no query of its own.
      const busy = await this.host.reminders.reminderAgentsWithWork(deliverable, now, now - REMINDER_CLAIM_STALE_MS)
      for (const agentId of deliverable) {
        if (!busy.has(agentId) || !this.host.mayDeliver(agentId)) continue
        try {
          await this.deliverFor(agentId)
        } catch (err) {
          this.host.log.warn(`reminders: agent ${agentId} was not swept: ${(err as Error).message}`)
        }
      }
    } finally {
      this.sweeping = false
    }
  }

  /** End a reminder that is not posted, with why on its row. */
  private async drop(reminder: Pick<WatchTaskOverview, 'agentId' | 'taskKey'>, why: string): Promise<void> {
    const now = this.host.now()
    if (!(await this.host.reminders.settleReminder(reminder.agentId, reminder.taskKey, 'dropped', now))) return
    await this.host.reminders
      .appendObservation(reminder.agentId, reminder.taskKey, { text: `Not posted: ${why}.`, now })
      .catch(() => undefined)
  }

  private async deliverFor(agentId: string): Promise<void> {
    const { reminders, log } = this.host
    const now = this.host.now()
    for (const taskKey of await reminders.staleReminderClaims(agentId, now - REMINDER_CLAIM_STALE_MS)) {
      await this.drop({ agentId, taskKey }, 'a restart interrupted posting, so it may still have been sent')
      log.warn(`reminder ${taskKey}: a post was cut short and may have landed; ended, never posted again`)
    }
    for (const reminder of await reminders.dueReminders(agentId, now, REMINDERS_PER_SWEEP)) {
      if (this.host.draining() || !this.host.mayDeliver(agentId)) return
      if (now - (reminder.comeBackAt ?? now) > REMINDER_LATE_MAX_MS) {
        await this.drop(reminder, 'it was more than 24 hours late')
        log.info(`reminder ${reminder.taskKey}: more than 24 hours overdue; dropped`)
        continue
      }
      await this.deliver(reminder)
    }
  }

  /** Claim, then post once in its conversation, shared with another organization or not (#2979, B4), or not at all. */
  private async deliver(reminder: WatchTaskOverview): Promise<void> {
    const { reminders, log } = this.host
    const { agentId, taskKey } = reminder
    const attempt = await reminders.claimReminder(agentId, taskKey, this.host.now())
    if (attempt === undefined) return
    const fail = async (failure: string): Promise<void> => {
      await this.drop(reminder, failure)
      log.warn(`reminder ${taskKey} of agent ${agentId} failed: ${failure}`)
    }
    const gone = await this.host.unpostable(reminder)
    if (gone !== undefined) return await fail(gone)
    try {
      const messageId = await this.host.post(reminder)
      // Some platforms swallow a failed send and return no id: unconfirmed, so never posted and never retried.
      if (!messageId) return await fail('the platform returned no message id, so it may not have posted; not retried')
    } catch (err) {
      const failure = (err as Error).message
      // The queue abandoned the send but it keeps running and may still land, so a retry could post twice.
      if (isSendQueueTimeout(err))
        return await fail(`the post timed out and may still have landed; not retried (${failure})`)
      if (attempt >= REMINDER_MAX_ATTEMPTS) return await fail(`${attempt} attempts failed; the last: ${failure}`)
      await reminders.releaseReminder(agentId, taskKey)
      log.info(`reminder ${taskKey}: attempt ${attempt} failed (${failure}); retried on a later sweep`)
      return
    }
    // Outside the retry: a settle that fails leaves the claim to go stale, never to post twice.
    const now = this.host.now()
    await reminders.settleReminder(agentId, taskKey, 'done', now)
    await reminders.appendObservation(agentId, taskKey, { text: 'Posted on schedule.', now }).catch(() => undefined)
    log.debug(`reminder ${taskKey} of agent ${agentId} posted`)
  }
}
