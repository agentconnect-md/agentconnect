// Where a reader is in a Markdown text, by the blocks on screen, so a newer text can be put under the same lines.
const BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,tr,pre'

/** The blocks to hold on to, the best first, each with its distance from the scroller's top; null at the very top, which stays the top. */
export type ReadingPlace = { index: number; text: string; top: number }[]

const blocksOf = (scroller: HTMLElement) =>
  [...scroller.querySelectorAll<HTMLElement>(BLOCKS)].map((el, index) => ({
    index,
    text: el.textContent?.trim() ?? '',
    box: el.getBoundingClientRect()
  }))

export function readingPlace(scroller: HTMLElement): ReadingPlace | null {
  if (scroller.scrollTop <= 0) return null
  const top = scroller.getBoundingClientRect().top
  const blocks = blocksOf(scroller).filter((block) => block.text)
  const first = blocks.findIndex((block) => block.box.bottom > top)
  const at = first < 0 ? blocks.length : first
  // What is on screen and below it, then what is above, the nearest first.
  return [...blocks.slice(at), ...blocks.slice(0, at).reverse()].map(({ index, text, box }) => ({
    index,
    text,
    top: box.top - top
  }))
}

/** Scrolls so the first remembered block that is still there stands where it stood. */
export function returnTo(scroller: HTMLElement, place: ReadingPlace): void {
  const top = scroller.getBoundingClientRect().top
  const now = new Map<string, ReturnType<typeof blocksOf>>()
  for (const block of blocksOf(scroller)) now.set(block.text, [...(now.get(block.text) ?? []), block])
  for (const was of place) {
    const same = now.get(was.text)
    if (!same) continue
    // A text that occurs more than once: the one nearest to where it was.
    const block = same.reduce((a, b) => (Math.abs(b.index - was.index) < Math.abs(a.index - was.index) ? b : a))
    scroller.scrollTop += block.box.top - top - was.top
    return
  }
}
