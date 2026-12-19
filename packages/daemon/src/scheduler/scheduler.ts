import { Cron, type CronOptions } from 'croner'
import { scheduleStopAt } from '@agentconnect.md/protocol'
import type { CronDef } from '../agents/agent-schema.js'
import type { NormalizedMessage } from '../messages/normalized.js'
import { deriveTitle } from '../session/derive-title.js'

/** The zone a fire is read in, canonically spelled: the schedule's own, or the host's when it names
 *  none or names one no formatter accepts — croner reads a zone-less expression in local time, so
 *  that IS its clock. `own` is false wherever the host clock is the answer, since the line then has
 *  no second clock to warn about. */
function firingZone(timezone?: string): { zone: string; own: boolean } {
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!timezone) return { zone: host, own: false }
  try {
    // One call both validates the name and hands back its canonical spelling — a def saying `utc`
    // reads as `UTC` rather than being echoed back as the operator happened to type it.
    const zone = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).resolvedOptions().timeZone
    return { zone, own: true }
  } catch {
    return { zone: host, own: false }
  }
}

/** `YYYY-MM-DD HH:mm` in `timeZone`. Locale-pinned and assembled from parts, so the host's own
 *  locale cannot reword it and `hourCycle` cannot render midnight as hour 24. */
function wallClock(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now)
  const at = (type: string): string => parts.find((part) => part.type === type)?.value ?? ''
  return `${at('year')}-${at('month')}-${at('day')} ${at('hour')}:${at('minute')}`
}

/**
 * The one line of context a scheduled turn needs that its own process cannot tell it: when it fired,
 * on the clock the schedule fires by. The daemon host runs its own clock — UTC in a container — so an
 * agent asked for "today's digest" at 01:58 local dates the file to yesterday whenever the two zones
 * straddle midnight. The timezone is on the CronDef already; it just never reached the turn.
 */
export function scheduledRunContext(cron: CronDef, now: Date): string {
  const { zone, own } = firingZone(cron.timezone)
  const whose = own ? "the schedule's own clock; this host's may differ" : "this host's own clock"
  return `Scheduled run: ${wallClock(now, zone)} ${zone} — ${whose}.`
}

/** The channel anchor of a targeted fire: the schedule's name and when it fired — never its prompt, which only the session sees. */
export function cronAnchorText(cron: CronDef, now: Date): string {
  const { zone } = firingZone(cron.timezone)
  return `⏰ ${cronLabel(cron)} · ${wallClock(now, zone)} ${zone}`
}

/** How people know a schedule: its name, else a generic label, or a hand-authored one's id. */
export function cronLabel(cron: CronDef): string {
  return cron.name?.trim() || (cron.origin === 'cp' ? 'Scheduled task' : cron.id)
}

/** How croner reads a schedule: on its own clock when it names one, and never past its end. */
function cronOptions(definition: { timezone?: string; until?: string }): CronOptions {
  return {
    ...(definition.timezone ? { timezone: definition.timezone } : {}),
    ...(definition.until ? { stopAt: scheduleStopAt(definition.until) } : {})
  }
}

/** A schedule's next run after `now`, on its own clock as its anchor writes the time; undefined when none is due or the expression does not parse. */
export function cronNextRunText(cron: CronDef, now: Date): string | undefined {
  const { zone } = firingZone(cron.timezone)
  try {
    const next = new Cron(cron.schedule, { ...cronOptions(cron), paused: true })
    const at = next.nextRun(now)
    next.stop()
    return at ? `${wallClock(at, zone)} ${zone}` : undefined
  } catch {
    return undefined
  }
}

export function buildSyntheticMessage(
  agentId: string,
  cron: CronDef,
  traceId: string,
  now: Date = new Date()
): { agentId: string; msg: NormalizedMessage } {
  // `msg.text` doubles as the fallback session title, and the stamp leads it — so the title comes
  // from the TRIGGER instead. Through `deriveTitle`, not raw: `initialSessionTitle` is taken as
  // written apart from a trim, and a schedule prompt is routinely long and multi-line, so copying
  // it would persist the whole prompt as the title and push it to platform title surfaces.
  const title = deriveTitle(cron.trigger)
  // The run's local time reads the schedule's own zone; a host clock is never presented as the people's.
  const { zone, own } = firingZone(cron.timezone)
  // No target ⇒ headless fire: a minted key on the legacy 'slack' platform, so existing sessions stay continuous.
  const msg: NormalizedMessage = {
    msgId: `cron:${cron.id}:${traceId}`,
    traceId,
    source: 'cron',
    platform: cron.target?.platform ?? 'slack',
    channel: cron.target?.channel ?? `cron:${cron.id}`,
    thread: `cron:${cron.id}:${traceId}`, // fresh thread per fire (replaced by the real anchor ts when posted)
    sender: { id: `cron:${cron.id}`, isBot: false },
    text: `${scheduledRunContext(cron, now)}\n\n${cron.trigger}`,
    ...(own ? { scheduleTimeZone: zone } : {}),
    ...(title ? { initialSessionTitle: title } : {}),
    mentionedBots: [],
    isDm: false,
    trigger: 'cron',
    ...(cron.target ? (cron.replyInAnchor ? { replyInAnchor: true } : {}) : { headless: true, syntheticChannel: true })
  }
  return { agentId, msg }
}

/** A headless fire's session: its channel is the `cron:<id>` sender minted above, so it has no conversation to post into. */
export function isHeadlessCronSession(rec: { channel: string; triggeredBy?: string | null }): boolean {
  return rec.triggeredBy?.startsWith('cron:') === true && rec.channel === rec.triggeredBy
}

/** The post a schedule's fire was anchored to; a headless or unanchored fire has none, and a folded-in message makes the turn no longer the schedule's alone. */
export function scheduleAnchorOf(
  msg: Pick<NormalizedMessage, 'source' | 'channel' | 'transcriptTs' | 'headless'>,
  foldedMessages: number
): { channel: string; ts: string } | undefined {
  if (msg.source !== 'cron' || msg.headless === true || msg.transcriptTs === undefined || foldedMessages > 0)
    return undefined
  return { channel: msg.channel, ts: msg.transcriptTs }
}

/** The anchor a schedule's or webhook's fire edits to its final reply: only a posted one, on a turn that is still the fire's alone. */
export function replyAnchorOf(
  msg: Pick<NormalizedMessage, 'source' | 'channel' | 'transcriptTs' | 'headless' | 'replyInAnchor'>,
  foldedMessages: number
): { channel: string; ts: string } | undefined {
  if (msg.replyInAnchor !== true || (msg.source !== 'cron' && msg.source !== 'hook')) return undefined
  if (msg.headless === true || msg.transcriptTs === undefined || foldedMessages > 0) return undefined
  return { channel: msg.channel, ts: msg.transcriptTs }
}

/** A schedule's task as it starts in a room its fire made: the same schedule's turn, in that room, reporting no run of its own. */
export function scheduleRoomMessage(
  fire: NormalizedMessage,
  channel: string,
  task: string,
  traceId: string
): NormalizedMessage {
  const title = deriveTitle(task)
  const id = `${fire.msgId}:room:${channel}`
  return {
    msgId: id,
    traceId,
    source: 'cron',
    platform: fire.platform,
    channel,
    thread: id, // replaced by the task post's ts when posted
    sender: fire.sender,
    text: task,
    ...(fire.scheduleTimeZone ? { scheduleTimeZone: fire.scheduleTimeZone } : {}),
    ...(fire.cronRun ? { roomOfCron: fire.cronRun.cronId } : {}),
    ...(title ? { initialSessionTitle: title } : {}),
    mentionedBots: [],
    isDm: false,
    trigger: 'cron'
  }
}

/** Staleness cap on a catch-up: past this, a swallowed moment is history rather than a late fire. */
const CATCH_UP_GRACE_CAP_MS = 60 * 60 * 1_000

/** The fields that DEFINE when a schedule fires — a cron entry or an agent's dreaming policy. */
export interface ScheduleDefinition {
  schedule: string
  timezone?: string
  enabled: boolean
  /** The instant after which it no longer fires; absent ⇒ it has no end. */
  until?: string
}

/** Durable record of the last fire: when it happened, and under which definition. */
export interface ScheduleRun {
  lastRunAt: number
  definition: string | null
}

/**
 * Identity of a schedule DEFINITION, stored next to its stamp.
 *
 * A stamp on its own proves nothing about the CURRENT schedule: cron ids are edited in place and
 * dreaming policies are mutable, so "daily, last fired 03:00" then "switched to hourly at 12:30"
 * would otherwise look like an hourly fire owed at 12:00 that the hourly definition never covered.
 * Comparing this fingerprint answers "is that stamp a fire of THIS definition".
 */
export function scheduleFingerprint(definition: ScheduleDefinition): string {
  // An end joins only where there is one, so a stamp written before ends existed still matches its schedule.
  const end = definition.until ? [definition.until] : []
  return JSON.stringify([definition.enabled, definition.schedule, definition.timezone ?? null, ...end])
}

/**
 * The one occurrence a duty handover swallowed, or undefined when nothing is owed (#1031).
 *
 * A freshly constructed `Cron` knows nothing of a moment that has already passed, so a schedule
 * whose moment lands between the old holder unregistering and the new one arming runs nowhere.
 * This answers "was a fire of THIS definition due since its stamp": the previous occurrence, when
 * it is newer than the stamp and still within one interval (capped). Only the NEWEST missed moment
 * is returned — a catch-up compensates a gap, it never replays a backlog. Nothing is owed without a
 * stamp (nothing durable says this schedule has ever been due) or when the stamp was written under
 * a different definition (the moment it recorded belongs to a schedule that no longer exists).
 */
export function missedOccurrence(
  definition: ScheduleDefinition,
  run: ScheduleRun | undefined,
  now: number
): number | undefined {
  if (!definition.enabled || !run || run.definition !== scheduleFingerprint(definition)) return undefined
  let runs: Date[]
  try {
    // Pattern-only: croner schedules nothing without a handler, so this is a pure query.
    runs = new Cron(definition.schedule, cronOptions(definition)).previousRuns(2, new Date(now))
  } catch {
    return undefined // malformed patterns are warned about where they are armed
  }
  const [previous, before] = runs
  if (!previous || previous.getTime() <= run.lastRunAt) return undefined
  const interval = before ? previous.getTime() - before.getTime() : CATCH_UP_GRACE_CAP_MS
  const grace = Math.min(interval, CATCH_UP_GRACE_CAP_MS)
  return now - previous.getTime() <= grace ? previous.getTime() : undefined
}

/**
 * Local scheduler for `agent.json.crons[]` (D5). Jobs are keyed per agent so the
 * reconciler can converge them on any agent change (design §5.2: crons change →
 * Scheduler upsert/remove) — `sync` replaces an agent's whole job set, `unregister`
 * drops it. A malformed schedule skips that one cron (warned), never the rest.
 */
export class Scheduler {
  private jobs = new Map<string, Cron[]>() // agentId → live jobs
  constructor(
    private deps: {
      onFire: (agentId: string, msg: NormalizedMessage, cron: CronDef) => void
      newTraceId: () => string
      warn?: (msg: string) => void
    }
  ) {}

  /** Converge one agent's job set to its current `crons[]` (replace-all, idempotent).
   *  Disabled crons stay on disk but are not scheduled. */
  sync(agentId: string, crons: CronDef[]): void {
    this.unregister(agentId)
    const jobs: Cron[] = []
    for (const cron of crons) {
      if (cron.enabled === false) continue
      try {
        jobs.push(
          new Cron(cron.schedule, cronOptions(cron), () => {
            const { msg } = buildSyntheticMessage(agentId, cron, this.deps.newTraceId())
            this.deps.onFire(agentId, msg, cron)
          })
        )
      } catch (err) {
        this.deps.warn?.(`scheduler: skipping cron "${cron.id}" of agent "${agentId}": ${(err as Error).message}`)
      }
    }
    if (jobs.length) this.jobs.set(agentId, jobs)
  }

  /** Stop and drop an agent's jobs (agent removed / deactivated). */
  unregister(agentId: string): void {
    for (const j of this.jobs.get(agentId) ?? []) j.stop()
    this.jobs.delete(agentId)
  }

  /** Live job count for one agent (0 when none). */
  count(agentId: string): number {
    return this.jobs.get(agentId)?.length ?? 0
  }

  stop(): void {
    for (const agentId of [...this.jobs.keys()]) this.unregister(agentId)
  }
}
