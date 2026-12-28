// When a recurring invite's meetings start (google-meeting-service.md §13): its rule runs on the event's wall clock, so an hour stays that hour when the clocks change.
import { RRuleTemporal } from 'rrule-temporal'
import { instantIn, utcStamp, wallIn, type SeriesRecurrence } from './ics.js'

const DAY_MS = 24 * 60 * 60_000
const RULE_MAX = 2_048
/** What a calendar offers; a rule that repeats within a day is not a meeting's. */
const FREQUENCIES = /(?:^|;)FREQ=(?:DAILY|WEEKLY|MONTHLY|YEARLY)(?:;|$)/i

// The rule on the wall clock, written as UTC: an UNTIL instant becomes the zone's wall time, and an UNTIL date counts to its end.
function wallRule({ rule, wallStart, zone }: SeriesRecurrence & { rule: string }): RRuleTemporal {
  const local = rule.replace(/(^|;)UNTIL=([^;]*)/i, (_m, lead: string, until: string) => {
    if (/^\d{8}$/.test(until)) return `${lead}UNTIL=${until}T235959Z`
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(until)
    if (!m) return `${lead}UNTIL=${until}Z`
    const at = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`)
    return `${lead}UNTIL=${utcStamp(wallIn(zone, at))}`
  })
  // A series always has its first start (RFC 5545 §3.8.5.3), also where the rule alone would pass over it.
  return new RRuleTemporal({ rruleString: `DTSTART:${utcStamp(wallStart)}\nRRULE:${local}`, includeDtstart: true })
}

/** Whether this reads the rule at all. */
export function readableRecurrence(recurrence: SeriesRecurrence): boolean {
  const { rule } = recurrence
  if (rule === null) return true
  if (rule.length > RULE_MAX || !FREQUENCIES.test(rule)) return false
  try {
    wallRule({ ...recurrence, rule }).next(new Date(recurrence.wallStart), true)
    return true
  } catch {
    return false
  }
}

// The library gives up on a rule that has no further day, such as a 30 February; the series has ended then.
function nextWall(rules: RRuleTemporal, after: number, including: boolean): number | undefined {
  try {
    return rules.next(new Date(after), including)?.epochMilliseconds
  } catch {
    return undefined
  }
}

/** The starts the rule gives at or after `from`, in order; it ends with the series. */
function* ruleStarts(recurrence: SeriesRecurrence, from: number): Generator<number> {
  const { rule, zone, wallStart } = recurrence
  if (rule === null) {
    const start = instantIn(zone, wallStart)
    if (start !== undefined && start >= from) yield start
    return
  }
  const rules = wallRule({ ...recurrence, rule })
  // No zone is a day away from UTC, so nothing at or after `from` lies before this wall time.
  let at = nextWall(rules, Math.max(from - DAY_MS, wallStart), true)
  while (at !== undefined) {
    const start = instantIn(zone, at)
    if (start !== undefined && start >= from) yield start
    at = nextWall(rules, at, false)
  }
}

/** The starts of a series at or after `from`, in order, without those removed from it. */
export function* seriesStarts(recurrence: SeriesRecurrence, from: number): Generator<number> {
  const removed = new Set(recurrence.removed)
  const added = [...new Set(recurrence.added)].filter((at) => at >= from).sort((a, b) => a - b)
  let last: number | undefined
  for (const start of merged(ruleStarts(recurrence, from), added)) {
    if (start === last || removed.has(start)) continue
    last = start
    yield start
  }
}

function* merged(starts: Generator<number>, added: number[]): Generator<number> {
  let next = 0
  for (const start of starts) {
    while (next < added.length && added[next]! <= start) yield added[next++]!
    yield start
  }
  yield* added.slice(next)
}

/** Whether the series has an occurrence that starts at this instant. */
export function startsAt(recurrence: SeriesRecurrence, at: number): boolean {
  const { value } = seriesStarts(recurrence, at).next()
  return value === at
}
