// The slide viewer (artifact-file-preview.md §4.4): one library's HTML for each slide, sanitized, inserted as it nears the viewport and zoomed to the frame.
import { pptxToHtml } from '@jvmr/pptx-to-html'
import DOMPurify from 'dompurify'
import { fitScale } from './fit'
import { disarm, inlineImagesOnly } from './inert'
import { measureZip, readZipEntries, type ZipLimits } from './zip-guard'

/** What a deck may inflate to: ten times the size the console previews. */
export const PPTX_ZIP_LIMITS: ZipLimits = { maxEntries: 20_000, maxBytes: 300 * 1024 * 1024 }
/** Decks past this many slides are not shown (§5.2); the count before the parse is a shortcut for decks with ordinary part names. */
export const MAX_SLIDES = 300
const RESIZE_MS = 150
const SLIDE_PART = /^ppt\/slides\/slide\d+\.xml$/

/** How many parts named as slides usually are a container lists; a deck may name them otherwise, which the count after the parse catches. */
export function countSlides(bytes: Uint8Array): number {
  return (readZipEntries(bytes) ?? []).filter((entry) => SLIDE_PART.test(entry.name)).length
}

/** One slide's markup as inert nodes: no script, no handler, no link that navigates, no picture fetched from elsewhere. */
export function slideNodes(html: string): DocumentFragment {
  const nodes =
    DOMPurify.sanitize(html, { FORCE_BODY: true, RETURN_DOM_FRAGMENT: true }) ?? document.createDocumentFragment()
  disarm(nodes)
  inlineImagesOnly(nodes)
  return nodes
}

/** The size the renderer gave a slide's root, or null when its markup has none. */
function slideSize(nodes: DocumentFragment): { width: number; height: number } | null {
  const style = nodes.querySelector<HTMLElement>('.slide')?.style
  const width = Number.parseFloat(style?.width ?? '')
  const height = Number.parseFloat(style?.height ?? '')
  return width > 0 && height > 0 ? { width, height } : null
}

/** Draw `file`, a path of this origin, into `root`; resolves once the first slide is in the page and rejects for a deck it cannot read. */
export async function showPptx(root: HTMLElement, file: string): Promise<void> {
  const response = await fetch(file)
  if (!response.ok) throw new Error(`the file could not be read (${response.status})`)
  const buffer = await response.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  if (countSlides(bytes) > MAX_SLIDES) throw new Error(`the deck has more than ${MAX_SLIDES} slides`)
  // The parser is given the container as it was measured, not the file as it came.
  const { container } = await measureZip(bytes, PPTX_ZIP_LIMITS)

  // No target size is given, so each slide comes back at the size the deck declares and the page does the scaling.
  const slides = await pptxToHtml(container.buffer as ArrayBuffer)
  if (slides.length === 0) throw new Error('the deck has no slides')
  if (slides.length > MAX_SLIDES) throw new Error(`the deck has more than ${MAX_SLIDES} slides`)

  const first = slideNodes(slides[0]!)
  const size = slideSize(first) ?? { width: 960, height: 540 }
  const deck = document.createElement('div')
  deck.className = 'pptx-deck'
  const slots = slides.map((_, index) => {
    const slot = document.createElement('div')
    slot.className = 'pptx-slide'
    slot.dataset.slide = String(index + 1)
    slot.style.width = `${size.width}px`
    slot.style.height = `${size.height}px`
    deck.append(slot)
    return slot
  })
  slots[0]!.append(first)
  /** Slides not yet in the page; each is sanitized only when it is about to be seen. */
  const waiting = new Map<Element, string>(slots.slice(1).map((slot, index) => [slot, slides[index + 1]!]))
  root.append(deck)

  const fit = (): void => {
    deck.style.zoom = String(fitScale(root.clientWidth, size.width))
  }
  fit()
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const html = waiting.get(entry.target)
        if (!entry.isIntersecting || html === undefined) continue
        waiting.delete(entry.target)
        observer.unobserve(entry.target)
        entry.target.append(slideNodes(html))
      }
    },
    // An explicit root, since a cross-origin frame's implicit root ignores the margin.
    { root, rootMargin: '150% 0px' }
  )
  for (const slot of waiting.keys()) observer.observe(slot)
  let timer: number | undefined
  new ResizeObserver(() => {
    window.clearTimeout(timer)
    timer = window.setTimeout(fit, RESIZE_MS)
  }).observe(root)
}
