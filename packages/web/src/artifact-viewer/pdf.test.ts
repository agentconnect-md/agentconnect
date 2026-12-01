// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pdfjs = vi.hoisted(() => ({ getDocument: vi.fn(), GlobalWorkerOptions: { workerSrc: '' } }))
vi.mock('pdfjs-dist', () => pdfjs)

import { showPdf } from './pdf'

type Outcome = 'drawn' | 'broken' | 'cancelled'

let seen: ((entries: { target: Element; isIntersecting: boolean }[]) => void) | undefined

class FakeIntersectionObserver {
  constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
    seen = callback
  }
  observe(): void {}
}

class FakeResizeObserver {
  observe(): void {}
}

function render(outcome: Outcome): { promise: Promise<void>; cancel: () => void } {
  if (outcome === 'drawn') return { promise: Promise.resolve(), cancel: () => {} }
  const error = Object.assign(new Error(outcome), {
    name: outcome === 'cancelled' ? 'RenderingCancelledException' : 'Error'
  })
  return { promise: Promise.reject(error), cancel: () => {} }
}

/** A document whose page `n` renders as `pages[n - 1]` says. */
function documentOf(pages: Outcome[]): void {
  pdfjs.getDocument.mockReturnValue({
    promise: Promise.resolve({
      numPages: pages.length,
      getPage: async (number: number) => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
        render: () => render(pages[number - 1]!)
      })
    })
  })
}

describe('showPdf', () => {
  let root: HTMLElement
  let logged: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1, 2, 3])))
    )
    logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    root = document.createElement('div')
    document.body.append(root)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    logged.mockRestore()
    root.remove()
    seen = undefined
  })

  it('resolves once the first page is drawn, with a slot for every page', async () => {
    documentOf(['drawn', 'drawn', 'drawn'])
    await expect(showPdf(root, '/report.pdf')).resolves.toBeUndefined()
    expect(root.querySelectorAll('.pdf-page')).toHaveLength(3)
    expect(root.querySelectorAll('canvas')).toHaveLength(1)
  })

  it('rejects when the first page cannot be drawn, so the console falls back', async () => {
    documentOf(['broken', 'drawn'])
    await expect(showPdf(root, '/report.pdf')).rejects.toThrow('broken')
  })

  it('rejects when the file cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    )
    await expect(showPdf(root, '/report.pdf')).rejects.toThrow('404')
  })

  it('does not count a cancelled render as a failure', async () => {
    documentOf(['cancelled'])
    await expect(showPdf(root, '/report.pdf')).resolves.toBeUndefined()
  })

  it('leaves a later page that fails blank and logs it', async () => {
    documentOf(['drawn', 'broken'])
    await showPdf(root, '/report.pdf')
    const second = root.querySelectorAll('.pdf-page')[1]!
    seen?.([{ target: second, isIntersecting: true }])
    await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(1))
    expect(root.querySelectorAll('.pdf-page')).toHaveLength(2)
  })
})
