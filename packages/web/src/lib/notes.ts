// Pure helpers for the Notes pages (notes.md §7): filters and the source conversation's timeline.
import type {
  MeetingTranscriptDto,
  NotesKind,
  NotesQuietMinutes,
  NotesSourceMessageDto,
  NotesSourcePageDto,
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

export interface TimelineDay<T> {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string
  items: T[]
}

function localDay(at: number): string {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** Items in time order, split where the local day changes. */
function byDay<T extends { at: number }>(items: readonly T[]): TimelineDay<T>[] {
  const days: TimelineDay<T>[] = []
  for (const item of items) {
    const day = localDay(item.at)
    const last = days.at(-1)
    if (last?.day === day) last.items.push(item)
    else days.push({ day, items: [item] })
  }
  return days
}

/** Pages read newest first, laid out oldest first under day separators, each gap where its span starts. */
export function sourceTimeline(
  pages: readonly Pick<NotesSourcePageDto, 'messages' | 'gap'>[]
): TimelineDay<SourceItem>[] {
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
  return byDay(items)
}

export type TranscriptItem =
  | { type: 'segment'; at: number; segment: NotesTranscriptSegmentDto }
  | { type: 'gap'; at: number; from: string; to: string; lost?: true }

interface TranscriptPage {
  segments: NotesTranscriptSegmentDto[]
  /** Spans of the meeting that were not transcribed; `lost` where the bot lost the call and did not come back. */
  gaps: { from: string; to: string; lost?: true }[]
}

/** A transcript laid out oldest first under day separators, each gap where its span starts. */
export function transcriptTimeline(page: TranscriptPage): TimelineDay<TranscriptItem>[] {
  const items: TranscriptItem[] = []
  const seen = new Set<number>()
  const gaps = new Set<string>()
  for (const segment of page.segments) {
    if (seen.has(segment.seq) || !segment.text.trim()) continue
    seen.add(segment.seq)
    const at = Date.parse(segment.at)
    if (!Number.isNaN(at)) items.push({ type: 'segment', at, segment })
  }
  for (const gap of page.gaps) {
    if (gaps.has(`${gap.from}|${gap.to}`)) continue
    gaps.add(`${gap.from}|${gap.to}`)
    const at = Date.parse(gap.from)
    if (!Number.isNaN(at)) items.push({ type: 'gap', at, ...gap })
  }
  // Segments keep their order by seq; a gap goes ahead of a segment at the same instant.
  items.sort(
    (a, b) =>
      a.at - b.at ||
      (a.type === 'segment' && b.type === 'segment' ? a.segment.seq - b.segment.seq : a.type === 'gap' ? -1 : 1)
  )
  return byDay(items)
}

/** A meeting's whole transcript file as one page, its times moved from the meeting's clock to the calendar; an entry of a kind not known here shows its text, or nothing. */
export function transcriptFilePage({ startedAt, segments }: MeetingTranscriptDto): TranscriptPage {
  const start = Date.parse(startedAt)
  const iso = (ms: number) => new Date(start + ms).toISOString()
  const page: TranscriptPage = { segments: [], gaps: [] }
  segments.forEach((s, index) => {
    if (!Number.isFinite(s?.startMs)) return
    const at = iso(s.startMs)
    const endAt = iso(Number.isFinite(s.endMs) ? s.endMs : s.startMs)
    if (s.gap) page.gaps.push({ from: at, to: endAt, ...(s.gap === 'call_lost' ? { lost: true as const } : {}) })
    else if (typeof s.text === 'string' && s.text)
      page.segments.push({
        seq: s.seq ?? index,
        at,
        endAt,
        ...(typeof s.speaker === 'string' && s.speaker ? { speaker: s.speaker } : {}),
        text: s.text,
        ...(s.chat ? { chat: true } : {})
      })
  })
  return page
}

/** Sound played before a segment's start and after its end, so its first and last words are whole. */
export const SPAN_LEAD_MS = 300
export const SPAN_TAIL_MS = 300
/** A recording was measured to fall 5 ms a minute behind its segments, so the tail grows by 6 ms a minute. */
const SPAN_DRIFT = 0.0001

interface RecordedFile {
  part: number
  startMs?: number
  endMs?: number
  sound?: readonly { startMs: number; endMs: number }[]
}

/** The recording's part that holds this moment, and where that part starts. */
function partAt(files: readonly RecordedFile[], atMs: number) {
  for (const file of files) {
    // Only a sole part may leave its start out: it begins with the meeting's clock.
    const start = file.startMs ?? (files.length === 1 ? 0 : undefined)
    if (start === undefined || atMs < start || (file.endMs !== undefined && atMs >= file.endMs)) continue
    const next = files.find((other) => other.startMs !== undefined && other.startMs > start && other.startMs <= atMs)
    if (!next) return { file, start }
  }
  return null
}

const hasSound = ({ sound }: RecordedFile, startMs: number, endMs: number) =>
  !sound || sound.some((on) => on.startMs < endMs && on.endMs > startMs)

/** Where a moment is in the recording: its part, and the second of that file. */
export function recordingPlace(files: readonly RecordedFile[], atMs: number): { part: number; second: number } | null {
  const at = partAt(files, atMs)
  return at && { part: at.file.part, second: (atMs - at.start) / 1000 }
}

/** Where a segment plays: the recording's part that holds its start, and the seconds of that file; null where none of it was recorded. */
export function recordingSpan(
  files: readonly RecordedFile[],
  startMs: number,
  endMs: number
): { part: number; from: number; to: number } | null {
  const at = partAt(files, startMs)
  if (!at || !hasSound(at.file, startMs, endMs)) return null
  const end = Math.max(endMs, startMs) - at.start
  return {
    part: at.file.part,
    from: Math.max(0, startMs - at.start - SPAN_LEAD_MS) / 1000,
    to: (end + SPAN_TAIL_MS + Math.floor(end * SPAN_DRIFT)) / 1000
  }
}

/** The segment said at `now`, or last before it but not before `from`; what was typed in the chat was not said. */
export function spokenAt(
  segments: readonly NotesTranscriptSegmentDto[],
  from: number,
  now: number
): NotesTranscriptSegmentDto | undefined {
  let last: { at: number; segment: NotesTranscriptSegmentDto } | undefined
  for (const segment of segments) {
    const at = Date.parse(segment.at)
    if (!segment.chat && segment.text.trim() && at >= from && at <= now && (!last || at >= last.at))
      last = { at, segment }
  }
  return last?.segment
}

/** Whether a segment was said in a recorded part while audio was off. */
export function saidWhileOff(files: readonly RecordedFile[], startMs: number, endMs: number): boolean {
  const at = partAt(files, startMs)
  return at !== null && !hasSound(at.file, startMs, endMs)
}
