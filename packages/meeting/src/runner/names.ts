// Naming audio from Meet's captions (google-meeting-service.md §7.2): who the caption blocks say spoke over an utterance; the words are never kept.
import type { CaptionBatch } from '../captions.js'

/** How long after an utterance ends its captions may still settle before it goes unnamed. */
export const CAPTION_WAIT_MS = 3000
/** Captions show a little after the words are spoken, so a block is taken to start this much earlier. */
export const CAPTION_LAG_MS = 800
/** Blocks kept for naming; older ones can no longer overlap a fresh utterance. */
const SPANS_MAX = 500

interface Span {
  speaker: string
  from: number
  to: number
}

/** The caption speakers of one attempt, by time; only names and times are held. */
export class CaptionNames {
  private spans: Span[] = []
  private settled = 0

  add(batch: CaptionBatch): void {
    for (const caption of batch.captions) {
      const at = Date.parse(caption.at)
      const until = caption.until ? Date.parse(caption.until) : at
      if (!Number.isFinite(at) || !caption.speaker.trim()) continue
      this.spans.push({ speaker: caption.speaker.trim(), from: at - CAPTION_LAG_MS, to: Math.max(at, until) })
    }
    if (this.spans.length > SPANS_MAX) this.spans.splice(0, this.spans.length - SPANS_MAX)
    const before = Date.parse(batch.settledBefore)
    if (Number.isFinite(before)) this.settled = Math.max(this.settled, before)
  }

  /** Whether every block that could overlap a stretch ending at `to`, its lag counted, has been handed over. */
  settledThrough(to: number): boolean {
    return this.settled >= to + CAPTION_LAG_MS
  }

  /** The speaker whose blocks cover the most of [from, to), if at least half of it. */
  name(from: number, to: number): string | undefined {
    if (!(to > from)) return undefined
    const covered = new Map<string, [number, number][]>()
    for (const span of this.spans) {
      const start = Math.max(from, span.from)
      const end = Math.min(to, span.to)
      if (end <= start) continue
      const list = covered.get(span.speaker) ?? []
      list.push([start, end])
      covered.set(span.speaker, list)
    }
    let best: string | undefined
    let bestMs = 0
    for (const [speaker, list] of covered) {
      const ms = union(list)
      if (ms > bestMs) {
        best = speaker
        bestMs = ms
      }
    }
    return bestMs * 2 >= to - from ? best : undefined
  }
}

/** The length of a union of intervals. */
function union(list: [number, number][]): number {
  list.sort((a, b) => a[0] - b[0])
  let total = 0
  let [start, end] = list[0]!
  for (const [s, e] of list.slice(1)) {
    if (s > end) {
      total += end - start
      start = s
      end = e
    } else end = Math.max(end, e)
  }
  return total + end - start
}
