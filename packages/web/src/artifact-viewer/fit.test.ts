import { describe, expect, it } from 'vitest'
import { FIT_GUTTER, fitScale } from './fit'

describe('fitScale', () => {
  it('leaves a page that fits at its own size', () => expect(fitScale(1200, 816)).toBe(1))

  it('zooms a page out to a narrow frame, keeping the gutter', () => {
    const scale = fitScale(390, 816)
    expect(scale).toBeCloseTo((390 - 2 * FIT_GUTTER) / 816)
    expect(816 * scale + 2 * FIT_GUTTER).toBeCloseTo(390)
  })

  it('never zooms below a tenth or without sizes to go by', () => {
    expect(fitScale(20, 5000)).toBe(0.1)
    expect(fitScale(0, 816)).toBe(1)
    expect(fitScale(390, 0)).toBe(1)
  })
})
