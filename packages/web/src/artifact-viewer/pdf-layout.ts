// Sizing for the PDF viewer's pages, kept free of the DOM so it can be tested.

/** Canvases past this many pixels fail to allocate on phones. */
export const MAX_CANVAS_PIXELS = 16_000_000
/** Device pixel ratios above this cost memory for no visible gain. */
export const MAX_PIXEL_RATIO = 2
/** A page is never drawn wider than this multiple of its own width. */
const MAX_ZOOM = 1.75
const GUTTER = 16

/** The CSS width a page of `pageWidth` points is laid out at in a container `containerWidth` wide. */
export function pageCssWidth(containerWidth: number, pageWidth: number): number {
  return Math.max(1, Math.min(containerWidth - GUTTER, pageWidth * MAX_ZOOM))
}

/** The scale a page is rendered at for a CSS width, bounded by the pixel ratio cap and the canvas pixel budget. */
export function renderScale(cssWidth: number, page: { width: number; height: number }, pixelRatio: number): number {
  const ratio = Math.min(Math.max(pixelRatio, 1), MAX_PIXEL_RATIO)
  const scale = (cssWidth / page.width) * ratio
  const pixels = page.width * scale * page.height * scale
  return pixels > MAX_CANVAS_PIXELS ? scale * Math.sqrt(MAX_CANVAS_PIXELS / pixels) : scale
}
