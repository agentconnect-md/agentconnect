// Pure helpers for the Notes pages (notes.md §7): weeks, filters and the source conversation's timeline.
import type { NotesKind, NotesQuietMinutes, NotesSourceMessageDto, NotesSourcePageDto } from '@/lib/api'

export const NOTES_PAGE_SIZE = 50
export const NOTES_SOURCE_PAGE_SIZE = 50
export const NOTES_QUIET_MINUTES: readonly NotesQuietMinutes[] = [10, 30, 60, 240, 1440]
/** How many weeks back the week filter offers. */
export const NOTES_WEEK_CHOICES = 12

export interface NotesFilters {
  kind: NotesKind | null
  week: string | null
}

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar day as `YYYY-MM-DD`; a well-formed string that names no day is not one. */
function isDay(value: string): boolean {
  if (!DAY.test(value)) return false
  const at = Date.parse(`${value}T00:00:00Z`)
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(value)
}

/** The list's filters from its query string; anything unknown reads as no filter. */
export function readNotesFilters(params: { get(name: string): string | null }): NotesFilters {
  const kind = params.get('kind')
  const week = params.get('week')
  return {
    kind: kind === 'group' || kind === 'direct' ? kind : null,
    week: week && isDay(week) ? week : null
  }
}

export function notesFiltersQuery(filters: NotesFilters): string {
  const q = new URLSearchParams()
  if (filters.kind) q.set('kind', filters.kind)
  if (filters.week) q.set('week', filters.week)
  return q.toString()
}

const pad = (n: number) => String(n).padStart(2, '0')

/** The Monday of the week holding `date` (local calendar), as `YYYY-MM-DD`. */
export function mondayOf(date: Date): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** This week's Monday and the `count - 1` before it, newest first. */
export function recentWeeks(now: Date, count = NOTES_WEEK_CHOICES): string[] {
  const [y, m, d] = mondayOf(now).split('-').map(Number) as [number, number, number]
  return Array.from({ length: count }, (_, i) => {
    const day = new Date(y, m - 1, d - 7 * i)
    return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
  })
}

/** A week's Monday and Sunday as UTC-midnight dates, so formatting with `timeZone: 'UTC'` keeps the calendar day. */
export function weekBounds(week: string): { start: Date; end: Date } {
  const start = new Date(`${week}T00:00:00Z`)
  return { start, end: new Date(start.getTime() + 6 * 86_400_000) }
}

/** "Dec 1 – 7": Monday to Sunday in the given locale. */
export function formatWeekRange(week: string, locale: string): string {
  const { start, end } = weekBounds(week)
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' }).formatRange(start, end)
}

export type SourceItem =
  | { type: 'message'; at: number; message: NotesSourceMessageDto }
  | { type: 'gap'; at: number; from: string; to: string }

export interface SourceDay {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string
  items: SourceItem[]
}

function localDay(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Pages read newest first, laid out oldest first under day separators, each gap where its span starts. */
export function sourceTimeline(pages: readonly NotesSourcePageDto[]): SourceDay[] {
  const items: SourceItem[] = []
  const seen = new Set<string>()
  const gaps = new Set<string>()
  for (const page of pages) {
    for (const message of page.messages) {
      if (seen.has(message.id)) continue
      seen.add(message.id)
      const at = Date.parse(message.ts)
      if (!Number.isNaN(at)) items.push({ type: 'message', at, message })
    }
    const gap = page.gap
    if (gap && !gaps.has(`${gap.from}|${gap.to}`)) {
      gaps.add(`${gap.from}|${gap.to}`)
      const at = Date.parse(gap.from)
      if (!Number.isNaN(at)) items.push({ type: 'gap', at, from: gap.from, to: gap.to })
    }
  }
  // Stable sort keeps a gap ahead of a message at the same instant.
  items.sort((a, b) => a.at - b.at || (a.type === b.type ? 0 : a.type === 'gap' ? -1 : 1))
  const days: SourceDay[] = []
  for (const item of items) {
    const day = localDay(item.at)
    const last = days.at(-1)
    if (last?.day === day) last.items.push(item)
    else days.push({ day, items: [item] })
  }
  return days
}
