// A small calendar (ICS) reader for meeting invites (meeting-notetaker.md §7): one event's Meet code, times, title and people.
import { EMAIL_ADDRESS_PATTERN, parseMeetCode } from '@agentconnect.md/protocol'

/** The longest event UID kept; a longer one is not an invite this reads. */
export const INVITE_UID_MAX = 1024
/** The longest event title kept. */
export const INVITE_TITLE_MAX = 200
/** The most attendee addresses kept, organizer included. */
export const INVITE_ATTENDEES_MAX = 200
const ADDRESS_MAX = 320
/** An event with a start but neither an end nor a duration is read as this long. */
const DEFAULT_LENGTH_MS = 60 * 60_000

/** One content line: its upper-cased name, its parameters (names upper-cased) and its raw value. */
interface IcsLine {
  name: string
  params: Record<string, string>
  value: string
}

/** A component with its own lines and the components nested in it. */
interface IcsComponent {
  name: string
  lines: IcsLine[]
  children: IcsComponent[]
}

/** One invite as the meetings path reads it. */
export interface MeetingInvite {
  method: string
  uid: string
  sequence: number
  /** The Meet code, null when the event carries no Google Meet link. */
  code: string | null
  /** The link is the event's own conference, not only one written into its text. */
  ownConference: boolean
  start: number
  end: number
  title: string | null
  organizer: string | null
  /** Organizer and attendees, lower-cased, each once. */
  attendees: string[]
}

export type InviteReading =
  | { kind: 'invite'; invite: MeetingInvite }
  | { kind: 'none'; reason: 'no_event' | 'no_uid' | 'recurring' | 'all_day' | 'unreadable_time' }

// Undo line folding: a line break followed by a space or a tab continues the line before.
function unfold(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\n[ \t]/g, '')
    .split('\n')
    .filter((line) => line.trim() !== '')
}

// `NAME;PARAM=VALUE;PARAM="quoted:value":value`, split at the first colon outside quotes.
function parseLine(raw: string): IcsLine | undefined {
  let quoted = false
  let colon = -1
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '"') quoted = !quoted
    else if (ch === ':' && !quoted) {
      colon = i
      break
    }
  }
  if (colon <= 0) return undefined
  const head = raw.slice(0, colon)
  const parts: string[] = []
  let current = ''
  quoted = false
  for (const ch of head) {
    if (ch === '"') quoted = !quoted
    if (ch === ';' && !quoted) {
      parts.push(current)
      current = ''
    } else current += ch
  }
  parts.push(current)
  const params: Record<string, string> = {}
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    params[part.slice(0, eq).trim().toUpperCase()] = part
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1')
  }
  return { name: parts[0]!.trim().toUpperCase(), params, value: raw.slice(colon + 1) }
}

/** The calendar's components, nested as BEGIN and END say; lines outside any component are dropped. */
function parseComponents(text: string): IcsComponent[] {
  const roots: IcsComponent[] = []
  const stack: IcsComponent[] = []
  for (const raw of unfold(text)) {
    const line = parseLine(raw)
    if (!line) continue
    if (line.name === 'BEGIN') {
      const component: IcsComponent = { name: line.value.trim().toUpperCase(), lines: [], children: [] }
      ;(stack.at(-1)?.children ?? roots).push(component)
      stack.push(component)
    } else if (line.name === 'END') {
      const name = line.value.trim().toUpperCase()
      let at = stack.length - 1
      while (at >= 0 && stack[at]!.name !== name) at--
      if (at >= 0) stack.length = at
    } else stack.at(-1)?.lines.push(line)
  }
  return roots
}

const first = (component: IcsComponent, name: string) => component.lines.find((line) => line.name === name)
const all = (component: IcsComponent, name: string) => component.lines.filter((line) => line.name === name)

/** A TEXT value with its escapes undone. */
export function icsText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_m, ch: string) => (ch === 'n' || ch === 'N' ? '\n' : ch))
}

// A `mailto:` value as a canonical address, or undefined.
function mailto(value: string): string | undefined {
  const match = /^\s*mailto:(.+)$/i.exec(value)
  const address = match?.[1]?.trim().toLowerCase()
  return address && address.length <= ADDRESS_MAX && EMAIL_ADDRESS_PATTERN.test(address) ? address : undefined
}

const MEET_LINK = /https:\/\/meet\.google\.com\/[A-Za-z-]+/gi
const LINK_FIELDS = ['LOCATION', 'DESCRIPTION', 'URL', 'CONFERENCE', 'X-GOOGLE-CONFERENCE'] as const

/** The first Google Meet code the event's link fields carry, read only through `parseMeetCode`. */
function meetCodeOf(event: IcsComponent): string | null {
  for (const field of LINK_FIELDS) {
    for (const line of all(event, field)) {
      const value = icsText(line.value)
      const whole = field === 'DESCRIPTION' ? null : parseMeetCode(value)
      if (whole) return whole
      for (const link of value.match(MEET_LINK) ?? []) {
        const code = parseMeetCode(link)
        if (code) return code
      }
    }
  }
  return null
}

const DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/

// A `YYYYMMDDTHHMMSS[Z]` value, its fields read as if UTC, and whether it was UTC.
function wall(value: string): { ms: number; utc: boolean } | undefined {
  const m = DATE_TIME.exec(value.trim())
  if (!m) return undefined
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number]
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return undefined
  return { ms: Date.UTC(y, mo - 1, d, h, mi, Math.min(s, 59)), utc: m[7] === 'Z' }
}

/** The zone's offset from UTC at an instant, in ms, or undefined for a zone this runtime does not know. */
function zoneOffset(zone: string, at: number): number | undefined {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).formatToParts(new Date(at))
  } catch {
    return undefined
  }
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value)
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'))
  return Number.isNaN(asUtc) ? undefined : asUtc - Math.floor(at / 1000) * 1000
}

/** A wall time in an IANA zone as an instant; undefined for a zone this runtime does not know. */
export function zonedInstant(wallMs: number, zone: string): number | undefined {
  const guess = zoneOffset(zone, wallMs)
  if (guess === undefined) return undefined
  const offset = zoneOffset(zone, wallMs - guess)
  return offset === undefined ? undefined : wallMs - offset
}

// `+0100` / `-0530` as ms.
function utcOffset(value: string | undefined): number | undefined {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(value?.trim() ?? '')
  if (!m) return undefined
  const ms = (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000
  return m[1] === '-' ? -ms : ms
}

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

// The onset of a yearly `BYMONTH=m;BYDAY=nWD` rule in one year, at the observance's time of day.
function yearlyOnset(rule: Record<string, string>, year: number, timeOfDay: number): number | undefined {
  const month = Number(rule.BYMONTH)
  const byDay = /^([+-]?\d)?([A-Z]{2})$/.exec(rule.BYDAY ?? '')
  const weekday = byDay ? WEEKDAYS.indexOf(byDay[2]!) : -1
  if (!(month >= 1 && month <= 12) || weekday < 0) return undefined
  const nth = Number(byDay![1] ?? 1)
  let day: number
  if (nth > 0) {
    const firstDay = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
    day = 1 + ((weekday - firstDay + 7) % 7) + (nth - 1) * 7
  } else {
    const last = new Date(Date.UTC(year, month, 0))
    day = last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7) + (nth + 1) * 7
  }
  return Date.UTC(year, month - 1, day) + timeOfDay
}

/** A wall time in a zone the calendar defines itself (Outlook's Windows names): the offset of the observance in force. */
function definedInstant(wallMs: number, zone: IcsComponent): number | undefined {
  let best: { onset: number; offset: number } | undefined
  let earliest: { onset: number; offset: number } | undefined
  const year = new Date(wallMs).getUTCFullYear()
  for (const observance of zone.children) {
    if (observance.name !== 'STANDARD' && observance.name !== 'DAYLIGHT') continue
    const start = wall(first(observance, 'DTSTART')?.value ?? '')
    const to = utcOffset(first(observance, 'TZOFFSETTO')?.value)
    const from = utcOffset(first(observance, 'TZOFFSETFROM')?.value) ?? to
    if (!start || to === undefined || from === undefined) continue
    const ruleLine = first(observance, 'RRULE')?.value
    const rule = Object.fromEntries((ruleLine ?? '').split(';').map((p) => p.split('=') as [string, string]))
    const onsets: number[] = []
    if (ruleLine && rule.FREQ === 'YEARLY') {
      const timeOfDay = start.ms % 86_400_000
      for (const y of [year - 1, year]) {
        const onset = yearlyOnset(rule, y, timeOfDay)
        if (onset !== undefined && onset >= start.ms) onsets.push(onset)
      }
    } else onsets.push(start.ms)
    for (const onset of onsets) {
      if (!earliest || onset < earliest.onset) earliest = { onset, offset: from }
      if (onset <= wallMs && (!best || onset > best.onset)) best = { onset, offset: to }
    }
  }
  const offset = (best ?? earliest)?.offset
  return offset === undefined ? undefined : wallMs - offset
}

type TimeReading = { kind: 'instant'; ms: number } | { kind: 'all_day' } | { kind: 'unreadable' }

function readTime(line: IcsLine | undefined, zones: IcsComponent[], floatingZone: string | undefined): TimeReading {
  if (!line) return { kind: 'unreadable' }
  if (line.params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(line.value.trim())) return { kind: 'all_day' }
  const at = wall(line.value)
  if (!at) return { kind: 'unreadable' }
  if (at.utc) return { kind: 'instant', ms: at.ms }
  const tzid = line.params.TZID
  if (!tzid) {
    // A floating time is the requester's own wall clock, else UTC.
    const ms = floatingZone ? zonedInstant(at.ms, floatingZone) : at.ms
    return ms === undefined ? { kind: 'instant', ms: at.ms } : { kind: 'instant', ms }
  }
  const iana = zonedInstant(at.ms, tzid)
  if (iana !== undefined) return { kind: 'instant', ms: iana }
  const defined = zones.find((zone) => first(zone, 'TZID')?.value.trim() === tzid)
  const ms = defined ? definedInstant(at.ms, defined) : undefined
  return ms === undefined ? { kind: 'unreadable' } : { kind: 'instant', ms }
}

// `P1DT2H30M`, `PT45M`, `P1W` as ms; undefined for anything else.
function duration(value: string | undefined): number | undefined {
  const m = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value?.trim() ?? '')
  if (!m || value!.trim() === 'P' || value!.trim().endsWith('T')) return undefined
  const [w, d, h, mi, s] = m.slice(1).map((v) => Number(v ?? 0)) as [number, number, number, number, number]
  return ((((w * 7 + d) * 24 + h) * 60 + mi) * 60 + s) * 1000
}

/** Read the invite a calendar part carries: its first event, or why it is not one the meetings path schedules. */
export function readMeetingInvite(
  text: string,
  opts: { method?: string | undefined; floatingZone?: string | undefined } = {}
): InviteReading {
  const roots = parseComponents(text)
  const calendar = roots.find((component) => component.name === 'VCALENDAR')
  if (!calendar) return { kind: 'none', reason: 'no_event' }
  const events = calendar.children.filter((component) => component.name === 'VEVENT')
  const event = events[0]
  if (!event) return { kind: 'none', reason: 'no_event' }
  // A series, or one changed instance of one, is not scheduled in this phase.
  if (events.some((e) => first(e, 'RRULE') || first(e, 'RDATE') || first(e, 'RECURRENCE-ID')))
    return { kind: 'none', reason: 'recurring' }
  const uid = first(event, 'UID')?.value.trim()
  if (!uid || uid.length > INVITE_UID_MAX) return { kind: 'none', reason: 'no_uid' }
  const method = (first(calendar, 'METHOD')?.value ?? opts.method ?? 'REQUEST').trim().toUpperCase() || 'REQUEST'
  const zones = calendar.children.filter((component) => component.name === 'VTIMEZONE')
  const start = readTime(first(event, 'DTSTART'), zones, opts.floatingZone)
  if (start.kind === 'all_day') return { kind: 'none', reason: 'all_day' }
  if (start.kind !== 'instant') return { kind: 'none', reason: 'unreadable_time' }
  const endLine = first(event, 'DTEND')
  const end = endLine ? readTime(endLine, zones, opts.floatingZone) : undefined
  if (end && end.kind !== 'instant') return { kind: 'none', reason: 'unreadable_time' }
  const length = duration(first(event, 'DURATION')?.value)
  const endMs = end?.kind === 'instant' ? end.ms : start.ms + (length ?? DEFAULT_LENGTH_MS)
  const sequence = Number(first(event, 'SEQUENCE')?.value.trim() ?? 0)
  const summary = icsText(first(event, 'SUMMARY')?.value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  const organizer = mailto(first(event, 'ORGANIZER')?.value ?? '') ?? null
  const attendees = [
    ...new Set([organizer, ...all(event, 'ATTENDEE').map((line) => mailto(line.value))].filter((a): a is string => !!a))
  ].slice(0, INVITE_ATTENDEES_MAX)
  const code = meetCodeOf(event)
  return {
    kind: 'invite',
    invite: {
      method,
      uid,
      sequence: Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : 0,
      code,
      ownConference:
        code !== null && all(event, 'X-GOOGLE-CONFERENCE').some((line) => parseMeetCode(icsText(line.value)) === code),
      start: start.ms,
      end: Math.max(endMs, start.ms),
      title: summary ? summary.slice(0, INVITE_TITLE_MAX) : null,
      organizer,
      attendees
    }
  }
}
