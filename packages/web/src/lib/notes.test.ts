import { describe, expect, it } from 'vitest'
import type { NotesSourceMessageDto, NotesTranscriptSegmentDto } from '@/lib/api'
import { notesFiltersQuery, readNotesFilters, sourceTimeline, transcriptFilePage, transcriptTimeline } from './notes'

const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min)
const msg = (id: string, ts: Date, extra: Partial<NotesSourceMessageDto> = {}): NotesSourceMessageDto => ({
  id,
  ts: ts.toISOString(),
  senderId: 'user-alice',
  senderKind: 'member',
  kind: 'text',
  text: id,
  ...extra
})

describe('filters', () => {
  it('reads the kind and drops anything else', () => {
    expect(readNotesFilters(new URLSearchParams('kind=group&sort=new'))).toEqual({ kind: 'group' })
    expect(readNotesFilters(new URLSearchParams('kind=meeting'))).toEqual({ kind: null })
  })

  it('reads the meeting kind only with meetings on', () => {
    expect(readNotesFilters(new URLSearchParams('kind=meeting'), true)).toEqual({ kind: 'meeting' })
    expect(notesFiltersQuery({ kind: 'meeting' })).toBe('kind=meeting')
  })

  it('writes only what is set', () => {
    expect(notesFiltersQuery({ kind: 'direct' })).toBe('kind=direct')
    expect(notesFiltersQuery({ kind: null })).toBe('')
  })
})

describe('the source timeline', () => {
  it('lays newest-first pages out oldest first, grouped by day', () => {
    const pages = [
      { messages: [msg('c', at(2026, 12, 3, 9)), msg('b', at(2026, 12, 1, 11))], nextCursor: 'next' },
      { messages: [msg('a', at(2026, 12, 1, 10))] }
    ]
    const days = sourceTimeline(pages)
    expect(days.map((d) => d.day)).toEqual(['2026-12-01', '2026-12-03'])
    expect(days.flatMap((d) => d.items.map((i) => (i.type === 'message' ? i.message.id : 'gap')))).toEqual([
      'a',
      'b',
      'c'
    ])
  })

  it('places a gap where its span starts, once', () => {
    const gap = { from: at(2026, 12, 3, 2).toISOString(), to: at(2026, 12, 3, 6).toISOString() }
    const pages = [
      { messages: [msg('late', at(2026, 12, 3, 16))], gap },
      { messages: [msg('early', at(2026, 12, 1, 10))], gap }
    ]
    const days = sourceTimeline(pages)
    expect(days.map((d) => d.items.map((i) => (i.type === 'message' ? i.message.id : 'gap')))).toEqual([
      ['early'],
      ['gap', 'late']
    ])
  })

  it('drops a message repeated across pages', () => {
    const one = msg('same', at(2026, 12, 1))
    expect(sourceTimeline([{ messages: [one] }, { messages: [one] }])[0]?.items).toHaveLength(1)
  })
})

describe('the transcript timeline', () => {
  const seg = (seq: number, ts: Date, speaker?: string, text = `s${seq}`): NotesTranscriptSegmentDto => ({
    seq,
    at: ts.toISOString(),
    endAt: new Date(ts.getTime() + 10_000).toISOString(),
    ...(speaker ? { speaker } : {}),
    text
  })
  const shape = (pages: Parameters<typeof transcriptTimeline>[0]) =>
    transcriptTimeline(pages).map((d) => [
      d.day,
      ...d.items.map((i) => (i.type === 'gap' ? 'gap' : `${i.segment.speaker ?? '?'}:${i.segment.seq}`))
    ])

  it('lays newest-first pages out oldest first, one item per segment, grouped by day', () => {
    const pages = [
      { segments: [seg(4, at(2026, 12, 2, 0, 1), 'Bo'), seg(3, at(2026, 12, 1, 23, 59), 'Ada')], nextCursor: 'n' },
      { segments: [seg(2, at(2026, 12, 1, 23, 59), 'Ada'), seg(1, at(2026, 12, 1, 23, 58))] }
    ]
    expect(shape(pages)).toEqual([
      ['2026-12-01', '?:1', 'Ada:2', 'Ada:3'],
      ['2026-12-02', 'Bo:4']
    ])
  })

  it('marks each gap once where it starts, and drops repeats and silence', () => {
    const gap = { from: at(2026, 12, 1, 10, 5).toISOString(), to: at(2026, 12, 1, 10, 7).toISOString() }
    const pages = [
      { segments: [seg(9, at(2026, 12, 1, 10, 7), 'Ada'), seg(8, at(2026, 12, 1, 10, 6), 'Ada', '  ')], gaps: [gap] },
      { segments: [seg(2, at(2026, 12, 1, 10, 2), 'Ada'), seg(1, at(2026, 12, 1, 10, 0), 'Ada')], gaps: [gap] },
      { segments: [seg(1, at(2026, 12, 1, 10, 0), 'Ada')] }
    ]
    expect(shape(pages)).toEqual([['2026-12-01', 'Ada:1', 'Ada:2', 'gap', 'Ada:9']])
  })

  it('reads a whole file from the meeting’s start, unnamed speech and gaps included', () => {
    const page = transcriptFilePage({
      startedAt: at(2026, 12, 1, 10, 0).toISOString(),
      segments: [
        { startMs: 0, endMs: 4_000, speaker: 'Ada', text: 'hello' },
        { startMs: 60_000, endMs: 120_000, gap: 'browser_restarted' },
        { startMs: 120_000, endMs: 121_000, text: 'back' }
      ]
    })
    expect(page.gaps).toEqual([
      { from: at(2026, 12, 1, 10, 1).toISOString(), to: at(2026, 12, 1, 10, 2).toISOString() }
    ])
    expect(shape([page])).toEqual([['2026-12-01', 'Ada:0', 'gap', '?:2']])
  })
})
