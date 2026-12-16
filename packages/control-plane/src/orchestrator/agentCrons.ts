// An agent's own crons (`cron/self`, agent-cron-tools-v1): list, save and delete the crons bound to it, and retire a one-shot after its run.
import { randomUUID } from 'node:crypto'
import { Cron } from 'croner'
import {
  isOneShotSchedule,
  scheduleStopAt,
  type AgentCronResult,
  type AgentCronSave,
  type AgentCronView,
  type ReadAccessAsker
} from '@agentconnect.md/protocol'
import { canEdit, canView } from '../authorization/policy.js'
import { CronId, IntegrationId } from '../domain/ids.js'
import { OrgMembershipMissing } from '../persistence/errors.js'
import { refreshMutationAgent } from '../http/mutation-agent.js'
import type {
  AgentRecord,
  AgentRepo,
  AuditRepo,
  CronRecord,
  CronRepo,
  IntegrationRepo,
  ViewCtx
} from '../persistence/ports.js'
import { toDbPlatform } from '../persistence/platform.js'
import type { AgentDelivery, DeliveryErrorHandler } from './agentDelivery.js'
import type { AgentMutationGate } from './agentMutationGate.js'
import { cronToUpsert } from './placement.js'

export interface AgentCronDeps {
  crons: Pick<CronRepo, 'get' | 'upsert' | 'remove' | 'listForAgent'>
  agents: Pick<AgentRepo, 'get'>
  integrations: Pick<IntegrationRepo, 'get'>
  audit: Pick<AuditRepo, 'append'>
  delivery: Pick<AgentDelivery, 'cronUpsert' | 'cronRemove'>
  mutations: Pick<AgentMutationGate, 'tryBeginMutation'>
  recomputeDuties?: (orgId: string) => void
  /** Re-judges the agent's open `cron` capability requests against its crons. */
  cronsChanged?: (agent: AgentRecord) => Promise<void>
  /** The console user of the agent's organization the asker resolves to, with their role, as read-access resolves them; null for none, rejects when it cannot say. */
  consoleUserOf?: (agent: AgentRecord, asker: ReadAccessAsker) => Promise<ViewCtx | null>
  now?: () => Date
  log: { warn(obj: object, msg: string): void }
}

const refused = (message: string): AgentCronResult => ({ status: 'refused', message })

/** Below "Talk, approve and change settings" nobody changes the agent's crons from chat (capability-requests.md §4.13). */
const NOT_FROM_CHAT =
  "this agent's scheduled tasks are not changed from chat; someone who can edit them changes them in the console under Schedules"

/** A person behind the change who may not edit this cron in the console, or who is no console user at all. */
const NOT_EDITABLE =
  'only someone who can edit this scheduled task in the console can change or delete it; they can do it there under Schedules'

/** A person behind the save who may not edit the agent in the console, as the console's own schedule write requires (resource-visibility.md §14.12). */
const NOT_AGENT_EDITOR =
  'only someone who can edit this agent can create or change its scheduled tasks; they can do it in the console under Schedules'

/** A cron that is not the agent's, or that the people behind the turn may not see: its existence is not revealed. */
const NO_SUCH_CRON = 'no cron with that id is bound to you'

/** Who could not be confirmed for a moment. */
const UNCONFIRMED = 'who is asking could not be confirmed; try again'

/** Whether a cron shows to whoever the turn reads as: what the console shows a console user, else only one set to Everyone. */
function visibleTo(cron: CronRecord, reader: ViewCtx | null): boolean {
  return reader ? canView(cron, reader) : cron.visibility === 'org'
}

/** `runAt`'s instant as the wall-clock time croner reads in `timezone`, e.g. `2026-11-12T09:00:00`. */
export function wallClockIn(instant: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(instant)
  const at = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  return `${at('year')}-${at('month')}-${at('day')}T${at('hour')}:${at('minute')}:${at('second')}`
}

function validTimezone(timezone: string): boolean {
  try {
    const canonical = new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone
    return !canonical.startsWith('+') && !canonical.startsWith('-')
  } catch {
    return false
  }
}

/** Whether `firedAt` is a fire of THIS one-shot definition: its one moment lies at or before the
 *  report. A schedule replaced while a run was in flight has no fire before it, so nothing retires. */
function firedThisOneShot(schedule: string, timezone: string, firedAt: Date): boolean {
  if (!isOneShotSchedule(schedule)) return false
  try {
    return new Cron(schedule, { timezone, paused: true }).previousRuns(1, new Date(firedAt.getTime() + 1000)).length > 0
  } catch {
    return false
  }
}

/** The schedule's next fire after `now` and no later than `until`, or a reason it has none. */
export function nextFire(schedule: string, timezone: string, now: Date, until?: Date): Date | string {
  try {
    const cron = new Cron(schedule, { timezone, paused: true, ...(until ? { stopAt: scheduleStopAt(until) } : {}) })
    const next = cron.nextRun(now)
    cron.stop()
    return next ?? (until ? 'the schedule never fires at or before the end time' : 'the schedule never fires after now')
  } catch (err) {
    return `not a valid croner schedule: ${(err as Error).message}`
  }
}

export function agentCronView(cron: CronRecord): AgentCronView {
  return {
    cronId: cron.id,
    name: cron.name,
    schedule: cron.schedule,
    timezone: cron.timezone,
    once: isOneShotSchedule(cron.schedule),
    until: cron.until ? cron.until.toISOString() : null,
    trigger: cron.trigger,
    enabled: cron.enabled,
    target: cron.targetChannel
      ? {
          platform: toDbPlatform(cron.targetPlatform),
          channel: cron.targetChannel,
          integrationId: cron.targetIntegrationId
        }
      : null,
    lastRunAt: cron.lastRunAt ? cron.lastRunAt.toISOString() : null
  }
}

export class AgentCronService {
  constructor(private readonly deps: AgentCronDeps) {}

  private pushFailed(what: string): DeliveryErrorHandler {
    return (err, daemonId) =>
      this.deps.log.warn({ err, daemonId }, `${what} push failed — daemon converges on next register`)
  }

  /** The crons bound to the agent that whoever its turn reads as may see; a conversation shared with another organization sees none (§4.13). */
  async list(agent: AgentRecord, asker?: ReadAccessAsker, external?: boolean): Promise<AgentCronResult> {
    if (external) return { status: 'ok', crons: [] }
    const reader = await this.readerOf(agent, asker)
    if (reader === undefined) return refused(UNCONFIRMED)
    const crons = await this.deps.crons.listForAgent(agent.id)
    return {
      status: 'ok',
      crons: crons.filter((c) => c.orgId === agent.orgId && visibleTo(c, reader)).map(agentCronView)
    }
  }

  /** The console user the turn reads as, null for none, undefined when that cannot be said for a moment. */
  private async readerOf(agent: AgentRecord, asker?: ReadAccessAsker): Promise<ViewCtx | null | undefined> {
    if (!asker || !this.deps.consoleUserOf) return null
    return await this.deps.consoleUserOf(agent, asker).catch(() => undefined)
  }

  async save(
    agent: AgentRecord,
    input: AgentCronSave,
    asker?: ReadAccessAsker,
    editedBy?: readonly ReadAccessAsker[]
  ): Promise<AgentCronResult> {
    if (agent.chatActions !== 'settings') return refused(NOT_FROM_CHAT)
    if ((input.schedule === undefined) === (input.runAt === undefined))
      return refused('give exactly one of schedule (recurring) or runAt (once)')
    if (!validTimezone(input.timezone)) return refused(`not a valid IANA timezone: ${input.timezone}`)
    const now = this.deps.now?.() ?? new Date()
    let schedule: string
    const until = input.until === undefined ? undefined : new Date(input.until)
    if (input.runAt !== undefined) {
      if (until) return refused('until ends a recurring schedule; a one-shot has none')
      const at = new Date(input.runAt)
      if (at.getTime() <= now.getTime() + 60_000) return refused('runAt must be at least a minute in the future')
      schedule = wallClockIn(at, input.timezone)
    } else {
      schedule = input.schedule!.trim()
      if (isOneShotSchedule(schedule))
        return refused('a date-time schedule fires once: pass it as runAt with an offset')
    }
    const next = nextFire(schedule, input.timezone, now, until)
    if (typeof next === 'string') return refused(next)

    // The person the turn reads as decides what it sees, and the save is their edit (§4.13).
    const reader = await this.readerOf(agent, asker)
    if (reader === undefined) return refused(UNCONFIRMED)
    const existing = input.cronId ? await this.deps.crons.get(agent.orgId, CronId(input.cronId)) : null
    if (input.cronId && (existing?.agentId !== agent.id || !visibleTo(existing, reader))) return refused(NO_SUCH_CRON)
    const notEditable = existing ? await this.notEditableBy(agent, existing, editedBy) : undefined
    if (notEditable) return notEditable
    const notAgentEditor = await this.notAgentEditorOf(agent, editedBy)
    if (notAgentEditor) return notAgentEditor

    let targetIntegrationId: IntegrationId | undefined
    let targetPlatform = existing?.targetPlatform
    if (input.target) {
      const integration = await this.deps.integrations.get(agent.orgId, IntegrationId(input.target.integrationId))
      if (!integration || integration.agentId !== agent.id) return refused('the target integration is not one of yours')
      targetIntegrationId = integration.id
      targetPlatform = toDbPlatform(integration.platform)
    }

    // With no one person behind it, its runs read as no one.
    const editor = reader?.userId ?? null

    const release = this.deps.mutations.tryBeginMutation(agent.id)
    if (!release) return refused('your agent is being moved; try again in a moment')
    try {
      const current = await refreshMutationAgent(this.deps.agents, agent)
      if (!current) return refused('your agent changed meanwhile; try again')
      const upserted = this.deps.crons.upsert({
        cronId: existing?.id ?? CronId(randomUUID()),
        orgId: agent.orgId,
        agentId: agent.id,
        ...((input.name ?? existing?.name) ? { name: input.name ?? existing!.name! } : {}),
        schedule,
        timezone: input.timezone,
        ...(targetPlatform ? { targetPlatform } : {}),
        // An edit without a target keeps the one the cron has.
        ...(input.target
          ? { targetChannel: input.target.channel, ...(targetIntegrationId ? { targetIntegrationId } : {}) }
          : input.target === undefined && existing?.targetChannel
            ? {
                targetChannel: existing.targetChannel,
                ...(existing.targetIntegrationId ? { targetIntegrationId: existing.targetIntegrationId } : {})
              }
            : {}),
        trigger: input.trigger,
        enabled: input.enabled ?? existing?.enabled ?? true,
        ...(until ? { until } : {}),
        ...(editor ? { lastModifiedByUserId: editor } : { readsAsNoPerson: true })
      })
      const cron = await upserted.catch((err: unknown) => {
        if (err instanceof OrgMembershipMissing) return null
        throw err
      })
      // An editor stamped must be an active member, as in the console.
      if (!cron) return refused('the person asking is not an active member of your organization')
      this.deps.recomputeDuties?.(agent.orgId)
      this.audit(agent, 'cron/upsert', `cron ${cron.id} upserted by its agent`, {
        cronId: cron.id,
        schedule: cron.schedule,
        timezone: cron.timezone,
        targetChannel: cron.targetChannel,
        enabled: cron.enabled,
        until: cron.until?.toISOString() ?? null,
        readsAs: editor
      })
      const wire = cronToUpsert(cron)
      if (wire) await this.deps.delivery.cronUpsert(current, wire, this.pushFailed('cron/upsert'))
      await this.deps
        .cronsChanged?.(current)
        .catch((err: unknown) =>
          this.deps.log.warn({ err }, 'capability request: re-evaluation after an agent cron save failed')
        )
      return { status: 'ok', cron: agentCronView(cron) }
    } finally {
      release()
    }
  }

  async remove(
    agent: AgentRecord,
    cronId: string,
    asker?: ReadAccessAsker,
    editedBy?: readonly ReadAccessAsker[]
  ): Promise<AgentCronResult> {
    if (agent.chatActions !== 'settings') return refused(NOT_FROM_CHAT)
    const reader = await this.readerOf(agent, asker)
    if (reader === undefined) return refused(UNCONFIRMED)
    const existing = await this.deps.crons.get(agent.orgId, CronId(cronId))
    if (existing?.agentId !== agent.id || !visibleTo(existing, reader)) return refused(NO_SUCH_CRON)
    const notEditable = await this.notEditableBy(agent, existing, editedBy)
    if (notEditable) return notEditable
    return (await this.removeBound(agent, existing, 'by its agent'))
      ? { status: 'ok' }
      : refused('the cron changed meanwhile; try again')
  }

  /** A refusal unless every person named may edit this cron in the console; one they may not see reads as absent. */
  private async notEditableBy(
    agent: AgentRecord,
    cron: CronRecord,
    editedBy: readonly ReadAccessAsker[] = []
  ): Promise<AgentCronResult | undefined> {
    for (const person of editedBy) {
      const resolve = this.deps.consoleUserOf
      const viewer = resolve ? await resolve(agent, person).catch(() => undefined) : undefined
      if (viewer === undefined) return refused(UNCONFIRMED)
      if (!visibleTo(cron, viewer)) return refused(NO_SUCH_CRON)
      if (!viewer || !canEdit(cron, viewer)) return refused(NOT_EDITABLE)
    }
    return undefined
  }

  /** A refusal unless every person named may edit the agent itself, as creating or changing its schedule in the console needs. */
  private async notAgentEditorOf(
    agent: AgentRecord,
    editedBy: readonly ReadAccessAsker[] = []
  ): Promise<AgentCronResult | undefined> {
    for (const person of editedBy) {
      const resolve = this.deps.consoleUserOf
      const viewer = resolve ? await resolve(agent, person).catch(() => undefined) : undefined
      if (viewer === undefined) return refused(UNCONFIRMED)
      if (!viewer || !canEdit(agent, viewer)) return refused(NOT_AGENT_EDITOR)
    }
    return undefined
  }

  /** A one-shot cron's run completed: it has nothing left to fire, so it goes — but only if the
   *  run reported is a fire of the definition stored now, never one of a schedule since replaced. */
  async retireOneShot(cron: CronRecord, firedAt: Date): Promise<void> {
    if (!cron.agentId) return
    const current = await this.deps.crons.get(cron.orgId, cron.id)
    if (!current?.agentId || !firedThisOneShot(current.schedule, current.timezone, firedAt)) return
    const agent = await this.deps.agents.get(cron.orgId, current.agentId)
    if (!agent) return
    // The definition is re-checked inside the delete, so a save that lands in between wins.
    await this.removeBound(agent, current, 'after its one run', {
      schedule: current.schedule,
      timezone: current.timezone
    })
  }

  private async removeBound(
    agent: AgentRecord,
    cron: CronRecord,
    why: string,
    definition?: { schedule: string; timezone: string }
  ): Promise<boolean> {
    const release = this.deps.mutations.tryBeginMutation(agent.id)
    if (!release) return false
    try {
      if (!(await this.deps.crons.remove(agent.orgId, cron.id, agent.id, definition))) return false
      this.deps.recomputeDuties?.(agent.orgId)
      this.audit(agent, 'cron/remove', `cron ${cron.id} removed ${why}`, { cronId: cron.id })
      await this.deps.delivery.cronRemove(agent, cron.id, cron.orgId, this.pushFailed('cron/remove'))
      return true
    } finally {
      release()
    }
  }

  private audit(agent: AgentRecord, frameType: string, message: string, details: Record<string, unknown>): void {
    void this.deps.audit
      .append({ kind: 'cron_change', orgId: agent.orgId, agentId: agent.id, frameType, message, details })
      .catch(() => {})
  }
}
