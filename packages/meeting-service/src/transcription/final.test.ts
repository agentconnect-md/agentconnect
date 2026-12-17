import { describe, expect, it } from 'vitest'
import { chooseReferences, placeSegments, recordingStateOf, referenceWindow } from './final.js'

const seg = (start: number, end: number, speaker: string, text = 'words') => ({ start, end, speaker, text })

describe('the final pass on the meeting clock (§7.2)', () => {
  it("puts a piece's segments at the part's start plus the piece's, with labels numbered across pieces", () => {
    const first = placeSegments([seg(0, 4.2, 'A'), seg(4.2, 9, 'B'), seg(9, 12.5, 'A')], 600_000, new Set(), 1)
    expect(first.placed).toEqual([
      { startMs: 600_000, endMs: 604_200, speaker: 'Speaker 1', text: 'words' },
      { startMs: 604_200, endMs: 609_000, speaker: 'Speaker 2', text: 'words' },
      { startMs: 609_000, endMs: 612_500, speaker: 'Speaker 1', text: 'words' }
    ])
    expect(first.next).toBe(3)
    // A later piece keeps the names its references matched, and numbers anyone new after them.
    const second = placeSegments(
      [seg(1, 2, 'Speaker 2'), seg(2, 3, 'A'), seg(3, 4, 'A', '  ')],
      1_800_000,
      new Set(['Speaker 1', 'Speaker 2']),
      first.next
    )
    expect(second.placed.map((s) => [s.startMs, s.speaker])).toEqual([
      [1_801_000, 'Speaker 2'],
      [1_802_000, 'Speaker 3']
    ])
    expect(second.next).toBe(4)
  })

  it("cuts a speaker's reference from their longest segment, at most seven seconds of it", () => {
    const placed = placeSegments(
      [seg(0, 2, 'A'), seg(2, 14, 'A'), seg(14, 16, 'B'), seg(16, 20.5, 'C')],
      0,
      new Set(),
      1
    ).placed
    expect(referenceWindow(placed, 'Speaker 1')).toEqual({ fromMs: 2_000, toMs: 9_000 })
    expect(referenceWindow(placed, 'Speaker 2')).toBeNull()
    expect(referenceWindow(placed, 'Speaker 3')).toEqual({ fromMs: 16_000, toMs: 20_500 })
  })

  it('passes the four speakers heard last as references', () => {
    const clip = Buffer.from('clip')
    const refs = new Map(
      [1, 2, 3, 4, 5].map((n) => [`Speaker ${n}`, { clip, heardMs: [50, 10, 40, 30, 20][n - 1]! }] as const)
    )
    expect(chooseReferences(refs).map((r) => r.name)).toEqual(['Speaker 1', 'Speaker 3', 'Speaker 4', 'Speaker 5'])
  })

  it('calls the recording whole only when every attempt in the call left a whole file', () => {
    const a = { id: 'a' }
    const b = { id: 'b' }
    expect(recordingStateOf([], [a])).toBe('none')
    expect(recordingStateOf([{ state: 'failed', attemptId: 'a' }], [a])).toBe('failed')
    expect(recordingStateOf([{ state: 'ready', attemptId: 'a' }], [a])).toBe('ready')
    expect(recordingStateOf([{ state: 'ready', attemptId: 'b' }], [a, b])).toBe('partial')
    expect(recordingStateOf([{ state: 'partial', attemptId: 'a' }], [a])).toBe('partial')
    expect(
      recordingStateOf(
        [
          { state: 'ready', attemptId: 'a' },
          { state: 'failed', attemptId: 'b' }
        ],
        [a, b]
      )
    ).toBe('partial')
  })
})
