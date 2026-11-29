export interface Viewport {
  x: number
  y: number
  k: number
}

export interface Size {
  width: number
  height: number
}

export interface Rect extends Size {
  x: number
  y: number
}

export const MIN_SCALE = 0.2
export const MAX_SCALE = 2
export const ZOOM_STEP = 1.25

export const clampScale = (k: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, k))

export interface Insets {
  right: number
  bottom: number
}

export type InspectorPlacement = 'none' | 'side' | 'sheet'

export const INSPECTOR_WIDTH = 288
const INSPECTOR_GUTTER = 24
const SHEET_FRACTION = 0.56
const SHEET_MAX_HEIGHT = 320
const NO_INSETS: Insets = { right: 0, bottom: 0 }

/** The part of the stage the inspector covers: a side panel on desktop, a bottom sheet on a phone. */
export function inspectorInsets(placement: InspectorPlacement, container: Size): Insets {
  if (placement === 'side') return { right: INSPECTOR_WIDTH + INSPECTOR_GUTTER, bottom: 0 }
  if (placement === 'sheet') return { right: 0, bottom: Math.min(container.height * SHEET_FRACTION, SHEET_MAX_HEIGHT) }
  return NO_INSETS
}

/** Scale the content down to fit (never up past 100%) and center it in the space the insets leave free. */
export function fitViewport(content: Rect, container: Size, insets: Insets = NO_INSETS, margin = 0): Viewport {
  const width = Math.max(1, container.width - insets.right - margin * 2)
  const height = Math.max(1, container.height - insets.bottom - margin * 2)
  const k = Math.max(MIN_SCALE, Math.min(1, width / content.width, height / content.height))
  return {
    k,
    x: margin + (width - content.width * k) / 2 - content.x * k,
    y: margin + (height - content.height * k) / 2 - content.y * k
  }
}

/** Zoom to `k` keeping the content under `point` (container coordinates) fixed. */
export function zoomAround(view: Viewport, point: { x: number; y: number }, k: number): Viewport {
  const next = clampScale(k)
  const ratio = next / view.k
  return { k: next, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio }
}

/** Pan the least distance that brings `rect` on screen; zoom out only when it cannot fit at the current scale. */
export function revealRect(
  view: Viewport,
  rect: Rect,
  container: Size,
  insets: Insets = NO_INSETS,
  margin = 24
): Viewport {
  const width = container.width - insets.right
  const height = container.height - insets.bottom
  if (rect.width * view.k > width - margin * 2 || rect.height * view.k > height - margin * 2) {
    return fitViewport(rect, container, insets, margin)
  }
  const left = view.x + rect.x * view.k
  const top = view.y + rect.y * view.k
  const right = left + rect.width * view.k
  const bottom = top + rect.height * view.k
  let { x, y } = view
  if (left < margin) x += margin - left
  else if (right > width - margin) x -= right - (width - margin)
  if (top < margin) y += margin - top
  else if (bottom > height - margin) y -= bottom - (height - margin)
  return { k: view.k, x, y }
}

/** Reveal `rect`, first zooming in to `minScale` around it when the current scale is too small to read. */
export function focusRect(
  view: Viewport,
  rect: Rect,
  container: Size,
  insets: Insets = NO_INSETS,
  minScale = 0
): Viewport {
  if (view.k >= minScale) return revealRect(view, rect, container, insets)
  const k = clampScale(minScale)
  return {
    k,
    x: (container.width - insets.right) / 2 - (rect.x + rect.width / 2) * k,
    y: (container.height - insets.bottom) / 2 - (rect.y + rect.height / 2) * k
  }
}
