import { describe, expect, it } from 'vitest'
import { choiceConfidence, scoreConfidence } from '../src/decisions/confidence.js'

describe('Decision confidence', () => {
  it('rescales the top Choice probability so an even split is 0 and certainty is 1', () => {
    expect(choiceConfidence([0.5, 0.5])).toBe(0)
    expect(choiceConfidence([0, 1, 0])).toBe(1)
    expect(choiceConfidence([0.75, 0.25])).toBe(0.5)
    expect(choiceConfidence([0.94, 0.04, 0.02])).toBe(0.91)
    // Only the top probability counts, not how the rest is shared.
    expect(choiceConfidence([0.6, 0.3, 0.1])).toBe(0.4)
    expect(choiceConfidence([0.6, 0.2, 0.2])).toBe(0.4)
    expect(choiceConfidence(Array.from({ length: 10 }, (_, index) => (index ? 0.05 : 0.55)))).toBe(0.5)
  })

  it('measures Score spread around the most likely level, unlike the Choice formula', () => {
    expect(scoreConfidence([0, 1, 0])).toBe(1)
    expect(scoreConfidence([0, 0.5, 0.5])).toBe(0.25)
    expect(scoreConfidence([0.5, 0, 0.5])).toBe(0)
    expect(scoreConfidence([0, 0.52, 0.48])).toBe(0.28)
    expect(scoreConfidence([0, 0.75, 0.25])).toBe(0.625)
    expect(scoreConfidence([0, 0, 0.5, 0, 0.5])).toBeCloseTo(1 - 1 / 1.2, 6)
    // Mass far from the peak would go negative without the floor.
    expect(scoreConfidence([0.4, 0, 0, 0, 0.6])).toBe(0)
  })

  it('stays inside the unit interval for degenerate distributions', () => {
    expect(choiceConfidence([1])).toBe(1)
    expect(scoreConfidence([1])).toBe(1)
    expect(choiceConfidence([0.2, 0.2])).toBe(0)
  })
})
