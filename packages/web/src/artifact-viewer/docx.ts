// The DOCX viewer (artifact-file-preview.md §4.2): docx-preview's pages, scaled down to a narrow frame, with nothing in them that leaves the page.
import { renderAsync } from 'docx-preview'
import { fitScale } from './fit'
import { measureZip, type ZipLimits } from './zip-guard'

/** What a document may inflate to: ten times the size the console previews, in no more parts than a large report has. */
export const DOCX_ZIP_LIMITS: ZipLimits = { maxEntries: 5000, maxBytes: 200 * 1024 * 1024 }
const RESIZE_MS = 150

/** Leave links that stay in the document and unlink the rest, whose address moves to the tooltip: the frame opens nothing. */
export function disarm(body: ParentNode): void {
  for (const node of body.querySelectorAll('iframe, object, embed, script, link, meta, base, form')) node.remove()
  for (const link of body.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href') ?? ''
    if (href.startsWith('#')) continue
    link.removeAttribute('href')
    if (/^(https?|mailto):/i.test(href)) link.setAttribute('title', href)
  }
}

/** Draw `file`, a path of this origin, into `root`; resolves once the document is laid out and rejects if it cannot be read. */
export async function showDocx(root: HTMLElement, file: string): Promise<void> {
  const response = await fetch(file)
  if (!response.ok) throw new Error(`the file could not be read (${response.status})`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  await measureZip(bytes, DOCX_ZIP_LIMITS)

  const styles = document.createElement('div')
  const body = document.createElement('div')
  body.className = 'docx-body'
  root.append(styles, body)
  await renderAsync(bytes, body, styles, {
    className: 'docx',
    inWrapper: true,
    breakPages: true,
    // Fonts and images become `data:` URLs, which the viewer's policy allows where it allows no `blob:` font.
    useBase64URL: true,
    // An embedded HTML chunk would arrive as a frame of the file's own markup.
    renderAltChunks: false,
    renderComments: false,
    renderChanges: false,
    experimental: false,
    debug: false
  })
  disarm(body)

  const wrapper = body.querySelector<HTMLElement>('.docx-wrapper')
  if (!wrapper) return
  // Pages have the width the file gives them, so a frame narrower than the widest one zooms the whole document out.
  const natural = Math.max(
    0,
    ...[...wrapper.querySelectorAll<HTMLElement>(':scope > section')].map((page) => page.offsetWidth)
  )
  const fit = (): void => {
    wrapper.style.zoom = String(fitScale(root.clientWidth, natural))
  }
  fit()
  let timer: number | undefined
  new ResizeObserver(() => {
    window.clearTimeout(timer)
    timer = window.setTimeout(fit, RESIZE_MS)
  }).observe(root)
}
