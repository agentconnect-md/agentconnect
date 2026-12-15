// Pure helpers for the Notes pages (notes.md §7): filters and the source conversation's timeline.
import type { NotesKind, NotesQuietMinutes, NotesSourceMessageDto, NotesSourcePageDto } from '@/lib/api'

export const NOTES_PAGE_SIZE = 50
export const NOTES_SOURCE_PAGE_SIZE = 50
export const NOTES_QUIET_MINUTES: readonly NotesQuietMinutes[] = [10, 30, 60, 240, 1440]

export interface NotesFilters {
  kind: NotesKind | null
}

/** The list's filters from its query string; anything unknown reads as no filter. */
export function readNotesFilters(params: { get(name: string): string | null }): NotesFilters {
  const kind = params.get('kind')
  return { kind: kind === 'group' || kind === 'direct' ? kind : null }
}

export function notesFiltersQuery(filters: NotesFilters): string {
  const q = new URLSearchParams()
  if (filters.kind) q.set('kind', filters.kind)
  return q.toString()
}

const pad = (n: number) => String(n).padStart(2, '0')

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
export function sourceTimeline(pages: readonly Pick<NotesSourcePageDto, 'messages' | 'gap'>[]): SourceDay[] {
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
