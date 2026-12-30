import { describe, expect, it } from 'vitest'
import type { NotesSourceMessageDto, NotesTranscriptSegmentDto } from '@/lib/api'
import {
  notesFiltersQuery,
  readNotesFilters,
  recordingPlace,
  recordingSpan,
  saidWhileOff,
  spokenAt,
  sourceTimeline,
  transcriptFilePage,
  transcriptTimeline
} from './notes'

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
  const shape = (page: Parameters<typeof transcriptTimeline>[0]) =>
    transcriptTimeline(page).map((d) => [
      d.day,
      ...d.items.map((i) => (i.type === 'gap' ? 'gap' : `${i.segment.speaker ?? '?'}:${i.segment.seq}`))
    ])

  it('lays a transcript out oldest first, one item per segment, grouped by day', () => {
    const segments = [
      seg(4, at(2026, 12, 2, 0, 1), 'Bo'),
      seg(3, at(2026, 12, 1, 23, 59), 'Ada'),
      seg(2, at(2026, 12, 1, 23, 59), 'Ada'),
      seg(1, at(2026, 12, 1, 23, 58))
    ]
    expect(shape({ segments, gaps: [] })).toEqual([
      ['2026-12-01', '?:1', 'Ada:2', 'Ada:3'],
      ['2026-12-02', 'Bo:4']
    ])
  })

  it('marks each gap once where it starts, and drops repeats and silence', () => {
    const gap = { from: at(2026, 12, 1, 10, 5).toISOString(), to: at(2026, 12, 1, 10, 7).toISOString() }
    const segments = [
      seg(1, at(2026, 12, 1, 10, 0), 'Ada'),
      seg(1, at(2026, 12, 1, 10, 0), 'Ada'),
      seg(2, at(2026, 12, 1, 10, 2), 'Ada'),
      seg(8, at(2026, 12, 1, 10, 6), 'Ada', '  '),
      seg(9, at(2026, 12, 1, 10, 7), 'Ada')
    ]
    expect(shape({ segments, gaps: [gap, gap] })).toEqual([['2026-12-01', 'Ada:1', 'Ada:2', 'gap', 'Ada:9']])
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
    expect(shape(page)).toEqual([['2026-12-01', 'Ada:0', 'gap', '?:2']])
  })
})

describe('transcriptFilePage', () => {
  it('marks where the bot lost the call for good, apart from other gaps', () => {
    const page = transcriptFilePage({
      startedAt: '2026-12-01T10:00:00.000Z',
      segments: [
        { startMs: 0, endMs: 1_000, text: 'hello' },
        { startMs: 60_000, endMs: 60_000, gap: 'call_lost' }
      ]
    })
    const from = '2026-12-01T10:01:00.000Z'
    expect(page.gaps).toEqual([{ from, to: from, lost: true }])
    expect(transcriptTimeline(page).at(-1)!.items.at(-1)).toMatchObject({ type: 'gap', from, lost: true })
  })

  it('keeps the chat mark, and an entry of an unknown kind never breaks the page', () => {
    const page = transcriptFilePage({
      startedAt: '2026-12-01T10:00:00.000Z',
      segments: [
        { startMs: 0, endMs: 0, speaker: 'Helper', text: 'noted', chat: true },
        { startMs: 1_000, text: 'from later', poll: {} },
        { startMs: 2_000, endMs: 3_000, reaction: 'x' },
        { startMs: 3_000, endMs: 4_000, text: { rich: 'x' } },
        { text: 'no time' },
        null
      ] as never
    })
    expect(page.segments).toEqual([
      {
        seq: 0,
        at: '2026-12-01T10:00:00.000Z',
        endAt: '2026-12-01T10:00:00.000Z',
        speaker: 'Helper',
        text: 'noted',
        chat: true
      },
      { seq: 1, at: '2026-12-01T10:00:01.000Z', endAt: '2026-12-01T10:00:01.000Z', text: 'from later' }
    ])
    expect(page.gaps).toEqual([])
  })
})

describe('recordingSpan', () => {
  const two = [
    { part: 1, startMs: 0, endMs: 60_000 },
    { part: 2, startMs: 70_000, endMs: 120_000 }
  ]

  it('finds the part that holds a segment and its place in that file, with a margin on both sides', () => {
    expect(recordingSpan(two, 10_000, 12_000)).toEqual({ part: 1, from: 9.7, to: 12.301 })
    expect(recordingSpan(two, 72_000, 73_000)).toEqual({ part: 2, from: 1.7, to: 3.3 })
    expect(recordingSpan(two, 100, 900)).toEqual({ part: 1, from: 0, to: 1.2 })
  })

  it('ends later the further into a part, as the recording falls behind', () => {
    const hour = 3_600_000
    expect(recordingSpan([{ part: 1, startMs: 0 }], hour - 2_000, hour)).toEqual({ part: 1, from: 3597.7, to: 3600.66 })
  })

  it('answers nothing where nothing was recorded', () => {
    expect(recordingSpan([], 0, 1_000)).toBeNull()
    expect(recordingSpan(two, 65_000, 66_000)).toBeNull()
    expect(recordingSpan(two, 130_000, 131_000)).toBeNull()
    // Without their starts, several parts cannot be told apart; a sole one begins with the clock.
    expect(recordingSpan([{ part: 1 }, { part: 2 }], 0, 1_000)).toBeNull()
    expect(recordingSpan([{ part: 1 }], 1_000, 2_000)).toEqual({ part: 1, from: 0.7, to: 2.3 })
  })

  it('plays a segment of which some was recorded, and none that was said while audio was off', () => {
    const files = [{ ...two[0]!, sound: [{ startMs: 10_000, endMs: 20_000 }] }]
    expect(recordingSpan(files, 8_000, 11_000)).toEqual({ part: 1, from: 7.7, to: 11.301 })
    expect(recordingSpan(files, 5_000, 10_000)).toBeNull()
    expect(recordingSpan(files, 20_000, 22_000)).toBeNull()
  })

  it('tells a segment said while audio was off from one that no part holds', () => {
    const files = [{ ...two[0]!, sound: [{ startMs: 10_000, endMs: 20_000 }] }, two[1]!]
    expect(saidWhileOff(files, 5_000, 10_000)).toBe(true)
    expect(saidWhileOff(files, 8_000, 11_000)).toBe(false)
    expect(saidWhileOff(files, 65_000, 66_000)).toBe(false)
    expect(saidWhileOff(files, 72_000, 73_000)).toBe(false)
  })

  it('finds a moment also where audio was off, and none between two parts', () => {
    expect(recordingPlace([{ ...two[0]!, sound: [] }], 5_000)).toEqual({ part: 1, second: 5 })
    expect(recordingPlace(two, 65_000)).toBeNull()
  })

  it('takes the last segment said so far in a part, and no chat message', () => {
    const said = (seq: number, second: number, more = {}) => ({
      seq,
      at: new Date(second * 1000).toISOString(),
      endAt: new Date(second * 1000 + 500).toISOString(),
      text: `line ${seq}`,
      ...more
    })
    const segments = [said(1, 10), said(2, 20), said(3, 25, { chat: true }), said(4, 80)]
    const at = (from: number, now: number) => spokenAt(segments, from * 1000, now * 1000)?.seq
    expect([at(0, 9), at(0, 10), at(0, 30), at(70, 75), at(70, 90)]).toEqual([undefined, 1, 2, undefined, 4])
  })

  it('takes the later part where the first says no end', () => {
    expect(recordingSpan([{ part: 1, startMs: 0 }, two[1]!], 72_000, 73_000)?.part).toBe(2)
  })
})
