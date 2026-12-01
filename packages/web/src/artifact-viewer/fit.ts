// How far a fixed-width page zooms out to fit the frame; pure, so it is unit-tested.

/** The gutter kept on each side of a page that has been zoomed to fit. */
export const FIT_GUTTER = 8

/** The zoom that fits a page `natural` pixels wide into `frame` pixels, never above 1. */
export function fitScale(frame: number, natural: number): number {
  if (natural <= 0 || frame <= 0) return 1
  return Math.min(1, Math.max(0.1, (frame - 2 * FIT_GUTTER) / natural))
}
