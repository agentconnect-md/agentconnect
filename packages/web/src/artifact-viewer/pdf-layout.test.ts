import { describe, expect, it } from 'vitest'
import { MAX_CANVAS_PIXELS, pageCssWidth, renderScale } from './pdf-layout'

const A4 = { width: 595, height: 842 }

describe('pageCssWidth', () => {
  it('fits a page to a phone-wide frame, less the gutter', () => {
    expect(pageCssWidth(390, A4.width)).toBe(374)
  })

  it('stops growing a page past its zoom cap in a wide frame', () => {
    expect(pageCssWidth(2400, A4.width)).toBeCloseTo(595 * 1.75)
  })

  it('never lays a page out at zero width', () => {
    expect(pageCssWidth(0, A4.width)).toBe(1)
  })
})

describe('renderScale', () => {
  it('draws at the device pixel ratio, capped at 2', () => {
    expect(renderScale(595, A4, 1)).toBeCloseTo(1)
    expect(renderScale(595, A4, 2)).toBeCloseTo(2)
    expect(renderScale(595, A4, 3)).toBeCloseTo(2)
    expect(renderScale(595, A4, 0)).toBeCloseTo(1)
  })

  it('keeps a huge page within the canvas pixel budget', () => {
    const poster = { width: 5000, height: 7000 }
    const scale = renderScale(5000, poster, 2)
    expect(poster.width * scale * poster.height * scale).toBeLessThanOrEqual(MAX_CANVAS_PIXELS + 1)
  })
})
