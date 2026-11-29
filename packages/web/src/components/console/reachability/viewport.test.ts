import { describe, expect, it } from 'vitest'
import { fitViewport, focusRect, inspectorInsets, MAX_SCALE, MIN_SCALE, revealRect, zoomAround } from './viewport'

const container = { width: 1000, height: 600 }

describe('topology viewport', () => {
  it('scales a large graph down to fit and centers it', () => {
    const view = fitViewport({ x: 0, y: 0, width: 2000, height: 600 }, container)
    expect(view.k).toBe(0.5)
    expect(view.x).toBe(0)
    expect(view.y).toBe(150)
  })

  it('never enlarges a small graph past 100% when fitting', () => {
    const view = fitViewport({ x: 0, y: 0, width: 400, height: 200 }, container)
    expect(view).toEqual({ k: 1, x: 300, y: 200 })
  })

  it('fits into the space left of an open inspector', () => {
    const view = fitViewport({ x: 0, y: 0, width: 1400, height: 300 }, container, { right: 300, bottom: 0 })
    expect(view.k).toBe(0.5)
    expect(view.x + 1400 * view.k).toBeLessThanOrEqual(700)
  })

  it('keeps the content under the cursor fixed while zooming', () => {
    const before = { x: 40, y: -20, k: 0.8 }
    const point = { x: 320, y: 210 }
    const after = zoomAround(before, point, 1.6)
    expect((point.x - after.x) / after.k).toBeCloseTo((point.x - before.x) / before.k)
    expect((point.y - after.y) / after.k).toBeCloseTo((point.y - before.y) / before.k)
  })

  it('clamps zoom to the supported range', () => {
    const view = { x: 0, y: 0, k: 1 }
    expect(zoomAround(view, { x: 0, y: 0 }, 99).k).toBe(MAX_SCALE)
    expect(zoomAround(view, { x: 0, y: 0 }, 0.001).k).toBe(MIN_SCALE)
  })

  it('leaves the camera alone when the target is already visible', () => {
    const view = { x: 0, y: 0, k: 1 }
    expect(revealRect(view, { x: 100, y: 100, width: 196, height: 66 }, container)).toEqual(view)
  })

  it('pans just far enough to clear the inspector', () => {
    const view = revealRect({ x: 0, y: 0, k: 1 }, { x: 760, y: 100, width: 196, height: 66 }, container, {
      right: 300,
      bottom: 0
    })
    expect(view.k).toBe(1)
    expect(view.x + 760 + 196).toBe(700 - 24)
    expect(view.y).toBe(0)
  })

  it('zooms out when the target cannot fit at the current scale', () => {
    const view = revealRect({ x: 0, y: 0, k: 2 }, { x: 0, y: 0, width: 900, height: 400 }, container)
    expect(view.k).toBeLessThan(2)
    expect(900 * view.k).toBeLessThanOrEqual(container.width)
  })

  it('reserves a side panel on desktop and a capped bottom sheet on a phone', () => {
    expect(inspectorInsets('none', container)).toEqual({ right: 0, bottom: 0 })
    expect(inspectorInsets('side', container).right).toBeGreaterThan(0)
    expect(inspectorInsets('sheet', { width: 343, height: 480 })).toEqual({ right: 0, bottom: 480 * 0.56 })
    expect(inspectorInsets('sheet', { width: 343, height: 800 }).bottom).toBe(320)
  })

  it('zooms an unreadably small selection in and centers it above the sheet', () => {
    const phone = { width: 343, height: 480 }
    const insets = inspectorInsets('sheet', phone)
    const rect = { x: 600, y: 300, width: 196, height: 66 }
    const view = focusRect({ x: 0, y: 0, k: 0.34 }, rect, phone, insets, 0.9)
    expect(view.k).toBe(0.9)
    expect(view.x + (rect.x + rect.width / 2) * view.k).toBeCloseTo(phone.width / 2)
    expect(view.y + (rect.y + rect.height / 2) * view.k).toBeCloseTo((phone.height - insets.bottom) / 2)
  })

  it('does not change a scale that is already readable when focusing', () => {
    const view = { x: 0, y: 0, k: 1 }
    expect(focusRect(view, { x: 100, y: 100, width: 196, height: 66 }, container, undefined, 0.9)).toEqual(view)
  })
})
