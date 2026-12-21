import { describe, expect, it } from 'vitest'
import { recordingStateOf, splitByOverlap } from './final.js'

const span = (startMs: number, endMs: number) => ({ startMs, endMs })

describe('the final transcript (§7.2)', () => {
  it('retries only the stretches of a missed utterance that no other utterance overlaps', () => {
    expect(splitByOverlap(span(10_000, 20_000), [])).toEqual({ free: [span(10_000, 20_000)], overlapped: [] })
    expect(
      splitByOverlap(span(10_000, 20_000), [
        span(0, 12_000),
        span(14_000, 15_000),
        span(14_500, 16_000),
        span(25_000, 30_000)
      ])
    ).toEqual({
      free: [span(12_000, 14_000), span(16_000, 20_000)],
      overlapped: [span(10_000, 12_000), span(14_000, 16_000)]
    })
    expect(splitByOverlap(span(10_000, 20_000), [span(5_000, 25_000)])).toEqual({
      free: [],
      overlapped: [span(10_000, 20_000)]
    })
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
