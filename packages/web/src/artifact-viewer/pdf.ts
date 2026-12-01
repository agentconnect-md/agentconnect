// The PDF viewer (artifact-file-preview.md §4.1): pdf.js pages on canvases, drawn as they scroll into view and fitted to the frame's width.
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist'
import { pageCssWidth, renderScale } from './pdf-layout'

/** Canvases kept at once; a page scrolled far away gives its canvas back. */
const MAX_LIVE_CANVASES = 8
const RESIZE_MS = 150

interface PageSlot {
  number: number
  el: HTMLDivElement
  /** The page's size in points at scale 1; the first page's until this one has loaded. */
  size: { width: number; height: number }
  canvas: HTMLCanvasElement | null
  task: RenderTask | null
  /** The CSS width the canvas was drawn for, so a resize redraws only what changed. */
  drawnWidth: number
}

const asset = (path: string): string => new URL(path, import.meta.url).href

/** Draw `file`, a path of this origin, into `root`; resolves once the first page is on screen and rejects if it cannot be drawn. */
export async function showPdf(root: HTMLElement, file: string): Promise<void> {
  GlobalWorkerOptions.workerSrc = asset('./pdfjs/pdf.worker.min.mjs')
  const response = await fetch(file)
  if (!response.ok) throw new Error(`the file could not be read (${response.status})`)
  const doc: PDFDocumentProxy = await getDocument({
    data: new Uint8Array(await response.arrayBuffer()),
    cMapUrl: asset('./pdfjs/cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: asset('./pdfjs/standard_fonts/'),
    wasmUrl: asset('./pdfjs/wasm/'),
    iccUrl: asset('./pdfjs/iccs/'),
    // Standard fonts come from the viewer's own files, so every device draws the same glyphs and none waits on a system font.
    useSystemFonts: false,
    enableXfa: false
  }).promise

  const first = await doc.getPage(1)
  const firstSize = first.getViewport({ scale: 1 })
  const slots: PageSlot[] = []
  /** Slots holding a canvas, oldest first. */
  const live: PageSlot[] = []
  /** Slots in or near the viewport, which keep their canvases. */
  const near = new Set<PageSlot>()
  for (let number = 1; number <= doc.numPages; number += 1) {
    const el = document.createElement('div')
    el.className = 'pdf-page'
    el.dataset.page = String(number)
    root.append(el)
    slots.push({
      number,
      el,
      size: { width: firstSize.width, height: firstSize.height },
      canvas: null,
      task: null,
      drawnWidth: 0
    })
  }

  const layout = (slot: PageSlot): number => {
    const width = pageCssWidth(root.clientWidth, slot.size.width)
    slot.el.style.width = `${width}px`
    slot.el.style.height = `${(width * slot.size.height) / slot.size.width}px`
    return width
  }

  const release = (slot: PageSlot): void => {
    slot.task?.cancel()
    slot.task = null
    if (slot.canvas) {
      // Zeroing the size frees the backing store at once on engines that hold it until collection.
      slot.canvas.width = 0
      slot.canvas.height = 0
      slot.canvas.remove()
    }
    slot.canvas = null
    slot.drawnWidth = 0
    const held = live.indexOf(slot)
    if (held !== -1) live.splice(held, 1)
  }

  const draw = async (slot: PageSlot): Promise<void> => {
    const page = slot.number === 1 ? first : await doc.getPage(slot.number)
    const size = page.getViewport({ scale: 1 })
    slot.size = { width: size.width, height: size.height }
    const width = layout(slot)
    if (slot.canvas && slot.drawnWidth === width) return
    release(slot)
    const viewport = page.getViewport({ scale: renderScale(width, slot.size, window.devicePixelRatio || 1) })
    const canvas = document.createElement('canvas')
    canvas.width = Math.floor(viewport.width)
    canvas.height = Math.floor(viewport.height)
    canvas.setAttribute('role', 'img')
    canvas.setAttribute('aria-label', `Page ${slot.number}`)
    slot.canvas = canvas
    slot.drawnWidth = width
    slot.el.append(canvas)
    live.push(slot)
    // Past the budget, pages that scrolled away give their canvases back, oldest first.
    for (let i = 0; live.length > MAX_LIVE_CANVASES && i < live.length;) {
      const held = live[i]!
      if (held === slot || near.has(held)) i += 1
      else release(held)
    }
    slot.task = page.render({ canvas, viewport })
    try {
      await slot.task.promise
    } catch (error) {
      // A cancelled render is a page that scrolled away or was redrawn; any other failure is the caller's to report.
      if ((error as { name?: string } | null)?.name !== 'RenderingCancelledException') throw error
    } finally {
      if (slot.canvas === canvas) slot.task = null
    }
  }

  // A later page that fails stays blank and is logged; only the first page decides whether the preview opened.
  const drawLater = (slot: PageSlot): void => void draw(slot).catch((error: unknown) => console.error(error))

  const bySlot = new Map<Element, PageSlot>(slots.map((slot) => [slot.el, slot]))
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const slot = bySlot.get(entry.target)
        if (!slot) continue
        if (entry.isIntersecting) {
          near.add(slot)
          drawLater(slot)
        } else near.delete(slot)
      }
    },
    // An explicit root, since a cross-origin frame's implicit root ignores the margin and would draw a page only once it shows.
    { root, rootMargin: '150% 0px' }
  )

  for (const slot of slots) layout(slot)
  await draw(slots[0]!)
  for (const slot of slots) observer.observe(slot.el)

  let timer: number | undefined
  new ResizeObserver(() => {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      for (const slot of slots) layout(slot)
      for (const slot of near) drawLater(slot)
    }, RESIZE_MS)
  }).observe(root)
}
