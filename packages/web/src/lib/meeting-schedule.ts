// A meeting join at a later time, as the console asks for it and says it (google-meeting-service.md §14.1).
import { firstMeetingDate, meetingInstant, type MeetingRepeat } from '@agentconnect.md/protocol/meeting-schedule'
import { zonedWallClock } from '@/lib/cron'

/** How long before its start a scheduled meeting is joined. */
export const SCHEDULE_LEAD_MS = 60_000
const HOUR_MS = 60 * 60_000
// A start suggested to somebody leaves this much time to fill the dialog in.
const SUGGESTED_AHEAD_MS = 10 * 60_000

/** When the notetaker goes: a start by the clock of a zone, and how it repeats. */
export interface MeetingWhen {
  timezone: string
  date: string
  time: string
  repeat: MeetingRepeat
}

export interface WallClock {
  date: string
  time: string
}

/** What a zone's clock shows at an instant. */
export function wallClock(at: number, timezone: string): WallClock {
  const [date = '', time = ''] = zonedWallClock(new Date(at).toISOString(), timezone).split('T')
  return { date, time }
}

/** The next full hour that is not about to pass. */
export function suggestedStart(now: number, timezone: string): WallClock {
  const { date, time } = wallClock(now + SUGGESTED_AHEAD_MS + HOUR_MS, timezone)
  return { date, time: `${time.slice(0, 2)}:00` }
}

/** The instant of the start as it was entered, or null while the date or the time is not whole. */
export function startOf({ date, time, timezone }: MeetingWhen): number | null {
  const at = date && time ? meetingInstant(date, time, timezone) : NaN
  return Number.isNaN(at) ? null : at
}

/** The instant of the first occurrence: every weekday from a Saturday starts on the Monday. */
export function firstStartOf(when: MeetingWhen): number | null {
  return startOf(when) === null ? null : startOf({ ...when, date: firstMeetingDate(when.date, when.repeat) })
}

export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const

/** The day of the week of a date, or null while it is not whole. */
export function weekdayOf(date: string): (typeof WEEKDAYS)[number] | null {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? null
}

/** A zone's name as people say it, such as "Eastern Time"; its id where the browser has none. */
export function zoneName(timezone: string, at: number, locale: string): string {
  try {
    const parts = new Intl.DateTimeFormat(locale, { timeZone: timezone, timeZoneName: 'longGeneric' }).formatToParts(at)
    return parts.find((part) => part.type === 'timeZoneName')?.value ?? timezone
  } catch {
    return timezone
  }
}
