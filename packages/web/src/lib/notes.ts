// Pure helpers for the Notes pages (notes.md §7): filters and the source conversation's timeline.
import type {
  NotesKind,
  NotesQuietMinutes,
  NotesSourceMessageDto,
  NotesSourcePageDto,
  NotesTranscriptPageDto,
  NotesTranscriptSegmentDto
} from '@/lib/api'

export const NOTES_PAGE_SIZE = 50
export const NOTES_SOURCE_PAGE_SIZE = 50
export const NOTES_QUIET_MINUTES: readonly NotesQuietMinutes[] = [10, 30, 60, 240, 1440]

export interface NotesFilters {
  kind: NotesKind | null
}

/** The list's filters from its query string; anything unknown, or `meeting` without meetings, reads as no filter. */
export function readNotesFilters(params: { get(name: string): string | null }, meetings = false): NotesFilters {
  const kind = params.get('kind')
  return { kind: kind === 'group' || kind === 'direct' || (meetings && kind === 'meeting') ? kind : null }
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

export type TranscriptItem =
  | { type: 'turn'; at: number; speaker?: string; segments: NotesTranscriptSegmentDto[] }
  | { type: 'gap'; at: number; from: string; to: string }

// A turn restarts after a minute, so a long stretch by one speaker still shows when it was said.
const TURN_SPAN_MS = 60_000

/** Transcript pages read newest first, laid out oldest first: one speaker's consecutive segments form a turn, gaps between. */
export function transcriptTimeline(
  pages: readonly Pick<NotesTranscriptPageDto, 'segments' | 'gaps'>[]
): TranscriptItem[] {
  const entries: (
    { type: 'segment'; at: number; segment: NotesTranscriptSegmentDto } | Extract<TranscriptItem, { type: 'gap' }>
  )[] = []
  const seen = new Set<number>()
  const gaps = new Set<string>()
  for (const page of pages) {
    for (const segment of page.segments) {
      if (seen.has(segment.seq) || !segment.text.trim()) continue
      seen.add(segment.seq)
      const at = Date.parse(segment.at)
      if (!Number.isNaN(at)) entries.push({ type: 'segment', at, segment })
    }
    for (const gap of page.gaps ?? []) {
      if (gaps.has(`${gap.from}|${gap.to}`)) continue
      gaps.add(`${gap.from}|${gap.to}`)
      const at = Date.parse(gap.from)
      if (!Number.isNaN(at)) entries.push({ type: 'gap', at, from: gap.from, to: gap.to })
    }
  }
  // Segments keep their order by seq; a gap goes ahead of a segment at the same instant.
  entries.sort(
    (a, b) =>
      a.at - b.at ||
      (a.type === 'segment' && b.type === 'segment' ? a.segment.seq - b.segment.seq : a.type === 'gap' ? -1 : 1)
  )
  const items: TranscriptItem[] = []
  for (const entry of entries) {
    if (entry.type === 'gap') {
      items.push(entry)
      continue
    }
    const speaker = entry.segment.speaker || undefined
    const last = items.at(-1)
    if (last?.type === 'turn' && last.speaker === speaker && entry.at - last.at < TURN_SPAN_MS)
      last.segments.push(entry.segment)
    else items.push({ type: 'turn', at: entry.at, ...(speaker ? { speaker } : {}), segments: [entry.segment] })
  }
  return items
}
