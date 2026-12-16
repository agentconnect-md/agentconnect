// Client-side cron helpers for the Schedules console: the human-readable
// reading of an expression and the next-fire preview. Both are display-only —
// the daemon (croner, same library) remains authoritative for actual firing.
import { Cron } from 'croner'
// The `i18n` entry is the one that bundles the locale table; the default entry ships English only.
import cronstrue from 'cronstrue/i18n'
import { DEFAULT_LOCALE, LOCALES, type Locale } from '@/i18n/config'
import type { CronDto, UpsertCronInput } from './api'

// The visual "Repeats" builder in the schedule modal speaks in these presets;
// `custom` is the escape hatch that exposes the raw expression. buildCron turns
// a preset + time into a 5-field cron; parseCron does the inverse so editing an
// existing schedule lands on the matching preset (falling back to `custom`).
export type CronMode = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom'

export interface CronParts {
  mode: CronMode
  minute: number // 0–59
  hour: number // 0–23
  weekday: number // 0–6, Sunday = 0
}

/** Compose a 5-field cron from the builder parts (never called for `custom`,
 *  which drives the raw expression directly). */
export function buildCron(mode: Exclude<CronMode, 'custom'>, hour: number, minute: number, weekday: number): string {
  switch (mode) {
    case 'hourly':
      return `${minute} * * * *`
    case 'daily':
      return `${minute} ${hour} * * *`
    case 'weekdays':
      return `${minute} ${hour} * * 1-5`
    case 'weekly':
      return `${minute} ${hour} * * ${weekday}`
  }
}

/** Recognize the presets buildCron emits and read them back into builder parts.
 *  Anything else (ranges, step values, comma lists, day-of-month …) is `custom`,
 *  paired with sensible defaults so the builder still has a complete state. */
export function parseCron(expr: string): CronParts {
  const parts = expr.trim().split(/\s+/)
  const fallback: CronParts = { mode: 'custom', minute: 0, hour: 9, weekday: 1 }
  if (parts.length !== 5) return fallback
  const [min, hr, dom, mon, dow] = parts
  const num = (s: string | undefined, hi: number) => (s && /^\d+$/.test(s) && +s <= hi ? +s : null)
  const minute = num(min, 59)
  if (minute === null || dom !== '*' || mon !== '*') return fallback
  // Hourly: fires every hour, so the hour field is a wildcard.
  if (hr === '*') return dow === '*' ? { mode: 'hourly', minute, hour: 9, weekday: 1 } : fallback
  const hour = num(hr, 23)
  if (hour === null) return fallback
  if (dow === '*') return { mode: 'daily', minute, hour, weekday: 1 }
  if (dow === '1-5') return { mode: 'weekdays', minute, hour, weekday: 1 }
  const weekday = num(dow, 6)
  if (weekday !== null) return { mode: 'weekly', minute, hour, weekday }
  return fallback
}

/** "0 9 * * 1" → "At 09:00 AM, only on Monday" (localized); null when the
 *  expression doesn't parse (the caller decides how to show the error). */
export function cronHuman(expr: string, locale: Locale = DEFAULT_LOCALE): string | null {
  try {
    return cronstrue.toString(expr, { locale: LOCALES[locale].cronstrue })
  } catch {
    return null
  }
}

export function isIanaTimezone(timezone: string): boolean {
  if (!timezone) return false
  try {
    const canonical = new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone
    return !canonical.startsWith('+') && !canonical.startsWith('-')
  } catch {
    return false
  }
}

export function cronTimezoneSelectModel(
  storedTimezone: string | null | undefined,
  browserTimezone: string,
  supportedTimezones: readonly string[]
) {
  const values = [
    ...new Set([...supportedTimezones, 'UTC', browserTimezone, storedTimezone].filter((value) => value != null))
  ].sort()
  return {
    initialValue: storedTimezone ?? browserTimezone,
    // The browser-default row is flagged, not labelled: the caller renders
    // Crons.dialog.timezoneBrowserDefault so the copy stays translatable.
    options: values.map((value) => ({
      value,
      browserDefault: storedTimezone == null && value === browserTimezone
    }))
  }
}

// Validate with the scheduler's Croner parser, matching cronerSchedule; cronHuman is only for display.
export function isValidCron(expr: string): boolean {
  const value = expr.trim()
  if (!value) return false
  try {
    new Cron(value, { paused: true }).stop()
    return true
  } catch {
    return false
  }
}

/** Whether a schedule's end has passed: it no longer runs by itself, and stays until someone deletes it. */
/** Whether to offer a schedule's toggle and Edit: its agent can be edited, or the console does not know that agent. */
export function cronEditable(
  cron: Pick<CronDto, 'agentId'>,
  agents: readonly { id: string; canEdit: boolean }[]
): boolean {
  const agent = agents.find((a) => a.id === cron.agentId)
  return !agent || agent.canEdit
}

export function cronEnded(cron: { until: string | null }, now: number = Date.now()): boolean {
  return cron.until !== null && new Date(cron.until).getTime() < now
}

/** The schedule's next run, or null when it has none: a bad expression, or an end (`until`) no fire comes before. */
export function cronNext(expr: string, timezone: string, until?: string | null): Date | null {
  try {
    // croner's `stopAt` is exclusive, and a fire exactly at the end still runs.
    const stopAt = until ? { stopAt: new Date(new Date(until).getTime() + 1000) } : {}
    const job = new Cron(expr, { paused: true, timezone, ...stopAt })
    const next = job.nextRun()
    job.stop()
    return next
  } catch {
    return null
  }
}

function wallClockParts(instant: Date, timeZone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(instant)
  return Object.fromEntries(parts.map((part) => [part.type, part.value]))
}

/** An instant as the `YYYY-MM-DDTHH:mm` a `datetime-local` input holds, on `timeZone`'s clock; empty when either is not valid. */
export function zonedWallClock(instant: string, timeZone: string): string {
  const at = new Date(instant)
  if (Number.isNaN(at.getTime()) || !isIanaTimezone(timeZone)) return ''
  const p = wallClockParts(at, timeZone)
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

/** The instant a `YYYY-MM-DDTHH:mm` wall-clock time names on `timeZone`'s clock; null when either is not valid. */
export function zonedInstant(wallClock: string, timeZone: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(wallClock)
  if (!match || !isIanaTimezone(timeZone)) return null
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number]
  const naive = Date.UTC(year, month - 1, day, hour, minute)
  if (Number.isNaN(naive)) return null
  // The zone's offset at a nearby instant, applied twice so a time just past a clock change lands on its own side.
  const offsetAt = (instant: number): number => {
    const p = wallClockParts(new Date(instant), timeZone)
    return Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!) - instant
  }
  const first = naive - offsetAt(naive)
  return new Date(naive - offsetAt(first)).toISOString()
}

/** Build the complete PUT body for an existing cron. Centralizing this keeps
 * every edit/toggle path from accidentally dropping the stored timezone. */
export function cronUpdateInput(cron: CronDto, overrides: Partial<UpsertCronInput> = {}): UpsertCronInput | null {
  if (!cron.agentId) return null
  return {
    agentId: cron.agentId,
    ...(cron.name ? { name: cron.name } : {}),
    schedule: cron.schedule,
    timezone: cron.timezone,
    targetPlatform: cron.targetPlatform,
    ...(cron.targetChannel ? { targetChannel: cron.targetChannel } : {}),
    ...(cron.targetIntegrationId ? { targetIntegrationId: cron.targetIntegrationId } : {}),
    trigger: cron.trigger,
    enabled: cron.enabled,
    ...overrides
  }
}

/** Resolve the timezone fragment owned by the create/edit modal. A blank
 * create delegates to the CP default; an edit must retain an explicit zone. */
export function cronTimezoneInput(
  cron: CronDto | null | undefined,
  timezone: string
): Pick<UpsertCronInput, 'timezone'> | null {
  const value = timezone.trim()
  if (!value) return cron ? null : {}
  if (cron && timezone === cron.timezone) return { timezone }
  return isIanaTimezone(value) ? { timezone: value } : null
}

/** The calendar day an instant falls on IN `timeZone`, as `YYYY-MM-DD`, so "Today" means today there. */
export function zonedDay(d: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

/** Short next-run label: "in 14 min" / "Today 3:00 AM" / "Mon 9:00 AM" / "—", in `timeZone` or the viewer's own. */
export function fmtNextRun(d: Date | null, timeZone?: string): string {
  if (!d) return '—'
  const now = Date.now()
  const mins = Math.round((d.getTime() - now) / 60000)
  if (mins < 1) return 'now'
  // Relative for the next hour: a duration reads the same in every zone, so no conversion applies.
  if (mins < 60) return `in ${mins} min`
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone })
  const day = zonedDay(d, timeZone)
  if (day === zonedDay(new Date(now), timeZone)) return `Today ${time}`
  if (day === zonedDay(new Date(now + 86400000), timeZone)) return `Tomorrow ${time}`
  return `${d.toLocaleDateString([], { weekday: 'short', timeZone })} ${time}`
}
