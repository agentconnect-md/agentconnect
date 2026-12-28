// When a join scheduled in the console goes (google-meeting-service.md §14.1): a date and a wall-clock time in a zone, and one of five simple repetitions.
import { z } from 'zod'

const DAY_MS = 24 * 60 * 60_000
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export const MEETING_REPEATS = ['none', 'daily', 'weekdays', 'weekly', 'biweekly'] as const
export const MeetingRepeat = z.enum(MEETING_REPEATS)
export type MeetingRepeat = z.infer<typeof MeetingRepeat>

const dayOf = (date: string): number => Date.parse(`${date}T00:00:00Z`)
const dateOf = (day: number): string => new Date(day).toISOString().slice(0, 10)
const isWeekend = (day: number): boolean => [0, 6].includes(new Date(day).getUTCDay())

/** A calendar day that exists, `2027-01-05`. */
export function isMeetingDate(date: string): boolean {
  const day = DATE_PATTERN.test(date) ? dayOf(date) : NaN
  return !Number.isNaN(day) && dateOf(day) === date
}

export const MeetingDate = z.string().refine(isMeetingDate, 'expected a date like 2027-01-05')
export const MeetingTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected a time like 10:00')

/** Whether this runtime knows the zone by an IANA name; an offset is none. */
export function isMeetingZone(zone: string): boolean {
  if (!/^[A-Za-z]/.test(zone)) return false
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

export const MeetingZone = z.string().max(64).refine(isMeetingZone, 'expected an IANA time zone')

/** The first occurrence at or after a date: every weekday from a Saturday starts on the Monday. */
export function firstMeetingDate(date: string, repeat: MeetingRepeat): string {
  let day = dayOf(date)
  if (repeat === 'weekdays') while (isWeekend(day)) day += DAY_MS
  return dateOf(day)
}

/** The occurrence after the one on `date`; null when it does not repeat. */
export function nextMeetingDate(date: string, repeat: MeetingRepeat): string | null {
  if (repeat === 'none') return null
  const days = repeat === 'weekly' ? 7 : repeat === 'biweekly' ? 14 : 1
  return firstMeetingDate(dateOf(dayOf(date) + days * DAY_MS), repeat)
}

/** The wall clock of an instant in a zone, written as if it were UTC. */
function wallOf(at: number, zone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
      .formatToParts(new Date(at))
      .map((part) => [part.type, Number(part.value)])
  )
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!)
}

/** The instant of a wall-clock time in a zone: the first of two where the clocks go back, moved on by the gap where they skip it. */
export function meetingInstant(date: string, time: string, zone: string): number {
  const wall = Date.parse(`${date}T${time}:00Z`)
  const [before, after] = [wall - DAY_MS, wall + DAY_MS].map((at) => wall - (wallOf(at, zone) - at)) as [number, number]
  return [Math.min(before, after), Math.max(before, after)].find((at) => wallOf(at, zone) === wall) ?? before
}
