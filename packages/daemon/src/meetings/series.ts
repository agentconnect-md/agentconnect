// What a recurring invite comes to (google-meeting-service.md §13): which occurrence is joined when, out of the series and the occurrences changed one by one.
import type { MeetingSeriesEntry } from '../store/meeting-series.js'
import type { SeriesEvent } from './ics.js'
import { seriesStarts, startsAt } from './recurrence.js'

/** An occurrence to join: the original start that names it, with the event and the mail that hold for it. */
export interface SeriesOccurrence {
  id: number
  event: SeriesEvent & { code: string }
  entry: MeetingSeriesEntry
}

// A uid is one content line of the calendar, so no uid holds the line break that separates an occurrence's key.
const SEPARATOR = '\n'

/** The key of an occurrence's row among the agent's invites. */
export const occurrenceKey = (uid: string, id: number): string => `${uid}${SEPARATOR}${id}`

/** The occurrence a row is for, or undefined for a row of another event or one set aside. */
export function occurrenceOf(uid: string, key: string): number | undefined {
  if (!key.startsWith(`${uid}${SEPARATOR}`)) return undefined
  const rest = key.slice(uid.length + SEPARATOR.length)
  return /^\d+$/.test(rest) ? Number(rest) : undefined
}

/** The series whose occurrence a row's key names; undefined for a single event. */
export function seriesOf(key: string): string | undefined {
  const uid = key.split(SEPARATOR, 1)[0]!
  return occurrenceOf(uid, key) === undefined ? undefined : uid
}

/** Whether a mail about the same series or the same occurrence takes the stored one's place: a repeated one may, an older one not. */
export function supersedes(event: SeriesEvent, stored: SeriesEvent): boolean {
  if (event.sequence !== stored.sequence) return event.sequence > stored.sequence
  // The original request must not undo its own cancellation when it arrives late.
  const revives = stored.cancelled && !event.cancelled
  if (event.stamp === null || stored.stamp === null) return !revives
  return revives ? event.stamp > stored.stamp : event.stamp >= stored.stamp
}

// Whether the occurrence was changed after the series was; their sequences count apart, so the time of writing decides first.
export function changedAfter(occurrence: SeriesEvent, series: Pick<SeriesEvent, 'stamp' | 'sequence'>): boolean {
  if (occurrence.stamp !== null && series.stamp !== null) return occurrence.stamp > series.stamp
  return occurrence.sequence > series.sequence
}

type Inviter = Pick<MeetingSeriesEntry, 'requester' | 'requesterName' | 'conversation' | 'sessionKey'>

export class SeriesPlan {
  private readonly series: MeetingSeriesEntry | undefined
  private readonly changed: Map<number, MeetingSeriesEntry>

  constructor(entries: readonly MeetingSeriesEntry[]) {
    this.series = entries.find((entry) => entry.event.occurrence === null)
    this.changed = new Map(
      entries.flatMap((entry) => (entry.event.occurrence === null ? [] : [[entry.event.occurrence, entry] as const]))
    )
  }

  /** Whether this is a series, and not only occurrences the agent was invited to one by one. */
  get repeats(): boolean {
    return !!this.series?.event.recurrence
  }

  private inSeries(id: number): boolean {
    const event = this.series?.event
    return !!event?.recurrence && !event.cancelled && startsAt(event.recurrence, id)
  }

  /** The occurrence as it stands now; undefined when it is not to be joined. */
  at(id: number): SeriesOccurrence | undefined {
    const { series } = this
    const inSeries = this.inSeries(id)
    const changed = this.changed.get(id)
    // A change of an occurrence the series no longer has counts only when it is the newer word, or the agent was invited to that one alone.
    if (changed && (inSeries || !series || changedAfter(changed.event, series.event))) {
      if (changed.event.cancelled) return undefined
      // Somebody outside the organization cannot turn an occurrence of a member's series into another meeting.
      if (changed.requester || !series?.requester || !inSeries) {
        return joinable(id, changed.event, changed.requester ? { ...changed, ...inviterOf(series, changed) } : changed)
      }
    }
    if (!series || !inSeries) return undefined
    const { start, end } = series.event
    return joinable(id, { ...series.event, start: id, end: id + (end - start) }, series)
  }

  /** Whether the occurrence that `at` leaves out was called off, and not only moved out of the series by a change of its rule. */
  cancelled(id: number): boolean {
    return this.changed.get(id)?.event.cancelled === true || this.series?.event.cancelled === true
  }

  /** The occurrences that start by `dueBy` and are not over at `now`, and the next one after `dueBy` with its start. */
  look(
    now: number,
    dueBy: number
  ): { due: SeriesOccurrence[]; next: SeriesOccurrence | undefined; nextAt: number | undefined } {
    const due: SeriesOccurrence[] = []
    let next: SeriesOccurrence | undefined
    const take = (occurrence: SeriesOccurrence | undefined): boolean => {
      if (!occurrence || occurrence.event.end <= now) return false
      const { start } = occurrence.event
      if (start <= dueBy) due.push(occurrence)
      else if (!next || start < next.event.start) next = occurrence
      return start > dueBy
    }
    for (const id of this.changed.keys()) take(this.at(id))
    const event = this.series?.event
    if (event?.recurrence && !event.cancelled && event.code)
      for (const id of seriesStarts(event.recurrence, now - (event.end - event.start)))
        if (!this.changed.has(id) && take(this.at(id))) break
    return { due, next, nextAt: next?.event.start }
  }
}

/** Who an event is joined for, and the mail that is answered: a member's who invited the agent first, also after somebody else changed it. */
export function inviterOf(first: Inviter | undefined, change: Inviter): Inviter {
  const from = first?.requester && first.requester.userId !== change.requester?.userId ? first : change
  const { requester, requesterName, conversation, sessionKey } = from
  return { requester, requesterName, conversation, sessionKey }
}

function joinable(id: number, event: SeriesEvent, entry: MeetingSeriesEntry): SeriesOccurrence | undefined {
  return event.code === null ? undefined : { id, event: { ...event, code: event.code }, entry }
}
