// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true,"navigation":{"disableChildFrameNavigation":true}}}

import { act, Profiler } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactManifestFile, ArtifactRevisionDto } from '@/lib/artifact'

const bytes = vi.hoisted(() => ({ fetch: vi.fn() }))

vi.mock('@/lib/artifact-download', async (original) => ({
  ...(await original<typeof import('@/lib/artifact-download')>()),
  fetchArtifactFile: bytes.fetch,
  memberFileUrl: (id: string, revision: number) => `${id}@r${revision}`
}))
vi.mock('@/lib/artifact-preview', async (original) => ({
  ...(await original<typeof import('@/lib/artifact-preview')>()),
  loadViewerBuild: async () => 'b1'
}))
vi.mock('next/dynamic', async () => {
  const { default: MarkdownView } = await import('@/components/console/MarkdownView')
  return { default: () => MarkdownView }
})

import { ArtifactBody } from './ArtifactBody'
import { ArtifactFetchError } from '@/lib/artifact-download'
import { RETRY_MS } from './useLoadRetry'
import { ArtifactReportProvider, type ArtifactBodyReport } from './artifact-report'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

function revisionOf(entry: string, files: Record<string, [string, string]>): ArtifactRevisionDto {
  const manifest: ArtifactManifestFile[] = Object.entries(files).map(([path, [mediaType, body]]) => ({
    path,
    mediaType,
    sha256: '0'.repeat(64),
    bytes: body.length
  }))
  const entryFile = manifest.find((f) => f.path === entry)!
  return {
    artifactId: ID,
    number: 1,
    latestRevision: 1,
    entry,
    entryMediaType: entryFile.mediaType,
    fileCount: manifest.length,
    totalBytes: manifest.reduce((sum, f) => sum + f.bytes, 0),
    producedBy: { agentId: 'agent-1', name: 'Atlas' },
    producedInSessionId: 'session-1',
    createdAt: '2026-11-25T10:00:00.000Z',
    manifest: { entry, files: manifest }
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let objectUrls = 0

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function settle() {
  for (let i = 0; i < 5; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

/** The browser as a desktop with a PDF viewer unless told otherwise. */
function browser(options: { phone?: boolean; pdfViewer?: boolean } = {}) {
  vi.stubGlobal('matchMedia', () => ({ matches: options.phone === true }))
  Object.defineProperty(navigator, 'pdfViewerEnabled', { configurable: true, value: options.pdfViewer ?? true })
}

async function renderBody(
  entry: string,
  files: Record<string, [string, string]>,
  contentDomain?: string,
  notes?: boolean
) {
  bytes.fetch.mockImplementation(async (_fileUrl: unknown, file: { path: string; mediaType: string }) => {
    const found = files[file.path]
    if (!found) throw new Error('no such file')
    return new Blob([found[1]], { type: file.mediaType })
  })
  await act(async () => {
    root.render(
      <ArtifactBody
        artifactId={ID}
        revision={revisionOf(entry, files)}
        title="Report"
        download={<button type="button">Download</button>}
        contentDomain={contentDomain}
        notes={notes}
      />
    )
  })
  await settle()
}

beforeEach(() => {
  bytes.fetch.mockReset()
  objectUrls = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test/${++objectUrls}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'pdfViewerEnabled')
  vi.restoreAllMocks()
})

describe('ArtifactBody', () => {
  it.each(['artifact', 'revision'] as const)(
    'never commits the previous file’s error when the %s changes',
    async (changed) => {
      const errors: boolean[] = []
      const render = async (number: number) => {
        const revision = {
          ...revisionOf('notes.txt', { 'notes.txt': ['text/plain', 'notes'] }),
          number: changed === 'revision' ? number : 1
        }
        const artifactId = changed === 'artifact' && number === 2 ? 'another-artifact' : ID
        await act(async () =>
          root.render(
            <Profiler id="body" onRender={() => errors.push(container.textContent!.includes('can’t be opened'))}>
              <ArtifactBody artifactId={artifactId} revision={revision} title="Notes" download={null} />
            </Profiler>
          )
        )
        await settle()
      }
      bytes.fetch.mockRejectedValue(new ArtifactFetchError('notes.txt', 404))
      await render(1)
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      errors.length = 0
      const pending = deferred<Blob>()
      bytes.fetch.mockReturnValue(pending.promise)
      await render(2)
      expect(errors).not.toContain(true)
      expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
      await act(async () => pending.resolve(new Blob(['replacement'], { type: 'text/plain' })))
      await settle()
      expect(container.querySelector('pre code')!.textContent).toBe('replacement')
      expect(errors).not.toContain(true)
    }
  )

  it('ignores a late successful read from an artifact that has been replaced', async () => {
    const old = deferred<Blob>()
    const next = deferred<Blob>()
    bytes.fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise)
    const revision = revisionOf('notes.txt', { 'notes.txt': ['text/plain', 'notes'] })
    const render = async (artifactId: string) => {
      await act(async () =>
        root.render(<ArtifactBody artifactId={artifactId} revision={revision} title="Notes" download={null} />)
      )
      await settle()
    }
    await render(ID)
    await render('another-artifact')
    await act(async () => old.resolve(new Blob(['stale'], { type: 'text/plain' })))
    await settle()
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(container.textContent).not.toContain('stale')
    await act(async () => next.resolve(new Blob(['current'], { type: 'text/plain' })))
    await settle()
    expect(container.querySelector('pre code')!.textContent).toBe('current')
  })

  it('runs a page as srcdoc in a frame with only allow-scripts and no injected policy', async () => {
    const html = '<!doctype html><html><body><script>fetch("https://api.example.test")</script>Hi</body></html>'
    await renderBody('index.html', { 'index.html': ['text/html', html] })
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame.getAttribute('srcdoc')).toBe(html)
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(frame.getAttribute('src')).toBeNull()
  })

  it('runs a page on its revision’s content-domain origin when one is configured, reading its entry once', async () => {
    await renderBody('index.html', { 'index.html': ['text/html', '<h1>Hi</h1>'] }, 'example-usercontent.net')
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe(`https://a${ID.replaceAll('-', '')}r1.example-usercontent.net/__ac/shim`)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
    expect(frame.getAttribute('srcdoc')).toBeNull()
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps other types in the console with a content domain configured', async () => {
    await renderBody('chart.png', { 'chart.png': ['image/png', 'png-bytes'] }, 'example-usercontent.net')
    expect(container.querySelector('img')!.getAttribute('src')).toBe('blob:test/1')
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('shows an image from a typed blob URL', async () => {
    await renderBody('chart.png', { 'chart.png': ['image/png', 'png-bytes'] })
    const img = container.querySelector('img')!
    expect(img.getAttribute('src')).toBe('blob:test/1')
    expect(vi.mocked(URL.createObjectURL).mock.calls[0]![0]).toMatchObject({ type: 'image/png' })
  })

  it('shows an SVG from a data URL, which stays inert even opened in its own tab', async () => {
    await renderBody('chart.svg', { 'chart.svg': ['image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>'] })
    expect(container.querySelector('img')!.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/)
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('embeds a PDF with a download fallback for browsers that embed none', async () => {
    await renderBody('report.pdf', {
      'report.pdf': ['application/pdf', '%PDF-1.7'],
      'report.docx': ['application/zip', 'PK']
    })
    const object = container.querySelector('object')!
    expect(object.getAttribute('type')).toBe('application/pdf')
    expect(object.getAttribute('data')).toBe('blob:test/1')
    expect(object.textContent).toContain('Download')
  })

  it("keeps a PDF in the browser's viewer on a desktop that has one, content domain or not", async () => {
    browser()
    await renderBody('report.pdf', { 'report.pdf': ['application/pdf', '%PDF-1.7'] }, 'example-usercontent.net')
    expect(container.querySelector('object')!.getAttribute('data')).toBe('blob:test/1')
    expect(container.querySelector('iframe')).toBeNull()
  })

  it.each([
    ['a phone', { phone: true }],
    ['a browser without a PDF viewer', { pdfViewer: false }]
  ])('opens a PDF in the viewer frame on %s, reading its entry once', async (_name, options) => {
    browser(options)
    await renderBody('report.pdf', { 'report.pdf': ['application/pdf', '%PDF-1.7'] }, 'example-usercontent.net')
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe(`https://a${ID.replaceAll('-', '')}r1.example-usercontent.net/__ac/shim`)
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin')
    expect(container.querySelector('object')).toBeNull()
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['phone', { phone: false }, 'iframe'],
    ['desktop', { phone: true }, 'object']
  ] as const)("follows an embedder's %s form factor over the width for a PDF", async (formFactor, options, shown) => {
    browser(options)
    bytes.fetch.mockImplementation(async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }))
    await act(async () => {
      root.render(
        <ArtifactBody
          artifactId={ID}
          revision={revisionOf('report.pdf', { 'report.pdf': ['application/pdf', '%PDF-1.7'] })}
          title="Report"
          download={null}
          contentDomain="example-usercontent.net"
          formFactor={formFactor}
        />
      )
    })
    await settle()
    expect(container.querySelector(shown)).not.toBeNull()
    expect(container.querySelector(shown === 'iframe' ? 'object' : 'iframe')).toBeNull()
  })

  it('tells an embedder what it drew, a fallback included', async () => {
    const reports: ArtifactBodyReport[] = []
    bytes.fetch.mockImplementation(async () => new Blob(['png'], { type: 'image/png' }))
    const body = (entry: string, mediaType: string) => (
      <ArtifactReportProvider value={(report) => reports.push(report)}>
        <ArtifactBody
          artifactId={ID}
          revision={revisionOf(entry, { [entry]: [mediaType, 'x'] })}
          title="Report"
          download={null}
        />
      </ArtifactReportProvider>
    )
    await act(async () => root.render(body('chart.png', 'image/png')))
    await settle()
    expect(reports).toEqual([{ t: 'rendered' }])
    reports.length = 0
    await act(async () => root.render(body('deck.ppt', 'application/vnd.ms-powerpoint')))
    await settle()
    expect(reports).toEqual([{ t: 'fallback', reason: 'no-preview' }, { t: 'rendered' }])
  })

  it("embeds a PDF in the browser's viewer on a phone when no content domain is configured", async () => {
    browser({ phone: true })
    await renderBody('report.pdf', { 'report.pdf': ['application/pdf', '%PDF-1.7'] })
    expect(container.querySelector('object')).not.toBeNull()
    expect(container.querySelector('iframe')).toBeNull()
  })

  it('offers Download, and parses nothing, for a PDF past the preview limit', async () => {
    browser({ phone: true })
    const revision = revisionOf('report.pdf', { 'report.pdf': ['application/pdf', '%PDF-1.7'] })
    revision.manifest.files[0]!.bytes = 50 * 1024 * 1024 + 1
    await act(async () => {
      root.render(
        <ArtifactBody
          artifactId={ID}
          revision={revision}
          title="Report"
          download={<button type="button">Download</button>}
          contentDomain="example-usercontent.net"
        />
      )
    })
    await settle()
    expect(container.textContent).toContain('report.pdf')
    expect(container.textContent).toContain('Over the 50.0 MB preview limit')
    expect(container.textContent).toContain('Download')
    expect(container.querySelector('iframe')).toBeNull()
    expect(bytes.fetch).not.toHaveBeenCalled()
  })

  it('opens a Word document in the viewer frame under the approximate notice, on a desktop too', async () => {
    browser()
    await renderBody('report.docx', { 'report.docx': [DOCX, 'PK'] }, 'example-usercontent.net')
    const frame = container.querySelector('iframe')!
    expect(frame.getAttribute('src')).toBe(`https://a${ID.replaceAll('-', '')}r1.example-usercontent.net/__ac/shim`)
    const notice = container.querySelector('[data-artifact-approximate]')!
    expect(notice.textContent).toContain(
      'Approximate preview. Layout, fonts, and charts may differ from the original file.'
    )
    expect(notice.querySelector('button')!.textContent).toBe('Download')
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
  })

  it('shows no approximate notice above a PDF, which is the file itself', async () => {
    browser({ phone: true })
    await renderBody('report.pdf', { 'report.pdf': ['application/pdf', '%PDF-1.7'] }, 'example-usercontent.net')
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(container.querySelector('[data-artifact-approximate]')).toBeNull()
  })

  it('offers a Word document as a download where no content domain can draw it', async () => {
    await renderBody('report.docx', { 'report.docx': ['application/octet-stream', 'PK'] })
    expect(container.textContent).toContain('report.docx')
    expect(container.textContent).toContain('No preview')
    expect(container.querySelector('iframe')).toBeNull()
    expect(bytes.fetch).not.toHaveBeenCalled()
  })

  it('offers Download, and parses nothing, for a Word document past its limit', async () => {
    const revision = revisionOf('report.docx', { 'report.docx': [DOCX, 'PK'] })
    revision.manifest.files[0]!.bytes = 20 * 1024 * 1024 + 1
    await act(async () => {
      root.render(
        <ArtifactBody
          artifactId={ID}
          revision={revision}
          title="Report"
          download={<button type="button">Download</button>}
          contentDomain="example-usercontent.net"
        />
      )
    })
    await settle()
    expect(container.textContent).toContain('Over the 20.0 MB preview limit')
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('[data-artifact-approximate]')).toBeNull()
    expect(bytes.fetch).not.toHaveBeenCalled()
  })

  it('renders Markdown with local images swapped for blob URLs of the revision’s files', async () => {
    await renderBody('docs/report.md', {
      'docs/report.md': ['text/markdown', '# Q3\n\n![chart](img/chart.png)\n\n![remote](https://example.test/x.png)'],
      'docs/img/chart.png': ['image/png', 'png-bytes']
    })
    expect(container.querySelector('h1')!.textContent).toBe('Q3')
    const [local, remote] = [...container.querySelectorAll('img')]
    expect(local!.getAttribute('src')).toBe('blob:test/1')
    expect(remote!.getAttribute('src')).toBe('https://example.test/x.png')
    expect(bytes.fetch).toHaveBeenCalledWith(`${ID}@r1`, expect.objectContaining({ path: 'docs/img/chart.png' }))
  })

  it('shows notes with their own images and no remote image', async () => {
    await renderBody(
      'notes.md',
      {
        'notes.md': ['text/markdown', '![chart](chart.png)\n\n![x](https://outside.example.test/?q=read)'],
        'chart.png': ['image/png', 'png-bytes']
      },
      undefined,
      true
    )
    const [local, remote] = [...container.querySelectorAll('img')]
    expect(local!.getAttribute('src')).toBe('blob:test/1')
    expect(remote!.hasAttribute('src')).toBe(false)
    expect(container.innerHTML).not.toContain('outside.example.test')
  })

  it('highlights source', async () => {
    await renderBody('data.json', { 'data.json': ['application/json', '{"a": 1}'] })
    const code = container.querySelector('pre.hljs code')!
    expect(code.textContent).toBe('{"a": 1}')
    expect(code.innerHTML).toContain('hljs-')
  })

  it('opens a deck in the viewer frame under the approximate notice', async () => {
    browser()
    await renderBody('deck.pptx', { 'deck.pptx': [PPTX, 'PK'] }, 'example-usercontent.net')
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(container.querySelector('[data-artifact-approximate]')).not.toBeNull()
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
  })

  it('offers a deck as a download where no content domain can draw it, or past its limit', async () => {
    await renderBody('deck.pptx', { 'deck.pptx': [PPTX, 'PK'] })
    expect(container.textContent).toContain('No preview')
    expect(container.querySelector('iframe')).toBeNull()
    const revision = revisionOf('deck.pptx', { 'deck.pptx': [PPTX, 'PK'] })
    revision.manifest.files[0]!.bytes = 30 * 1024 * 1024 + 1
    await act(async () => {
      root.render(
        <ArtifactBody
          artifactId={ID}
          revision={revision}
          title="Deck"
          download={<button type="button">Download</button>}
          contentDomain="example-usercontent.net"
        />
      )
    })
    await settle()
    expect(container.textContent).toContain('Over the 30.0 MB preview limit')
    expect(container.querySelector('iframe')).toBeNull()
    expect(bytes.fetch).not.toHaveBeenCalled()
  })

  it('opens a workbook in the viewer frame with no approximate notice', async () => {
    browser()
    await renderBody('book.xlsx', { 'book.xlsx': [XLSX, 'PK'] }, 'example-usercontent.net')
    expect(container.querySelector('iframe')).not.toBeNull()
    expect(container.querySelector('[data-artifact-approximate]')).toBeNull()
    expect(container.querySelector('[data-artifact-view-switch]')).toBeNull()
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
  })

  it('opens a CSV as a table with a switch to its source', async () => {
    browser()
    await renderBody('data.csv', { 'data.csv': ['text/csv', 'a,b\n1,2'] }, 'example-usercontent.net')
    expect(container.querySelector('iframe')).not.toBeNull()
    const [table, source] = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-artifact-view-switch] [role="radio"]')
    ]
    expect([table!.textContent, table!.getAttribute('aria-checked')]).toEqual(['Table', 'true'])
    expect(bytes.fetch).toHaveBeenCalledTimes(1)
    await act(async () => source!.click())
    await settle()
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('pre.hljs code')!.textContent).toBe('a,b\n1,2')
    expect(container.querySelector('[data-artifact-view-switch] [aria-checked="true"]')!.textContent).toBe('Source')
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-artifact-view-switch] [role="radio"]')!.click()
    )
    expect(container.querySelector('iframe')).not.toBeNull()
  })

  it('shows a CSV as source where no content domain can draw the table, and a workbook as a download', async () => {
    await renderBody('data.csv', { 'data.csv': ['text/csv', 'a,b\n1,2'] })
    expect(container.querySelector('pre.hljs code')!.textContent).toBe('a,b\n1,2')
    expect(container.querySelector('[data-artifact-view-switch]')).toBeNull()
    await renderBody('book.xlsx', { 'book.xlsx': [XLSX, 'PK'] })
    expect(container.textContent).toContain('No preview')
  })

  it('offers Download, and parses nothing, for a CSV past its limit', async () => {
    const revision = revisionOf('data.csv', { 'data.csv': ['text/csv', 'a,b'] })
    revision.manifest.files[0]!.bytes = 10 * 1024 * 1024 + 1
    await act(async () => {
      root.render(
        <ArtifactBody
          artifactId={ID}
          revision={revision}
          title="Data"
          download={<button type="button">Download</button>}
          contentDomain="example-usercontent.net"
        />
      )
    })
    await settle()
    expect(container.textContent).toContain('Over the 10.0 MB preview limit')
    expect(container.querySelector('iframe')).toBeNull()
    expect(bytes.fetch).not.toHaveBeenCalled()
  })

  it('offers only the name, size and download for a type that does not render', async () => {
    await renderBody('deck.ppt', { 'deck.ppt': ['application/vnd.ms-powerpoint', 'PK'] })
    expect(container.textContent).toContain('deck.ppt')
    expect(container.textContent).toContain('No preview')
    expect(container.querySelector('button')!.textContent).toBe('Download')
    expect(bytes.fetch).not.toHaveBeenCalled()
  })

  describe('a file read that fails', () => {
    const FILES: Record<string, [string, string]> = { 'notes.txt': ['text/plain', 'notes'] }
    const read = async () => new Blob(['notes'], { type: 'text/plain' })
    const loading = () => container.querySelector('[aria-busy="true"]') !== null
    const alert = () => container.querySelector('[role="alert"]')
    const pass = async (ms: number) => {
      for (let i = 0; i < ms; i += 500) await act(async () => await vi.advanceTimersByTimeAsync(500))
    }
    const open = async () => {
      await act(async () => {
        root.render(
          <ArtifactBody artifactId={ID} revision={revisionOf('notes.txt', FILES)} title="T" download={null} />
        )
      })
      await pass(500)
    }
    const visible = (state: 'hidden' | 'visible') => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
      act(() => void document.dispatchEvent(new Event('visibilitychange')))
    }

    beforeEach(() => vi.useFakeTimers())
    afterEach(() => {
      Reflect.deleteProperty(document, 'visibilityState')
      vi.useRealTimers()
    })

    it('keeps loading after one failed request and opens by itself', async () => {
      bytes.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockImplementation(read)
      await open()
      expect(loading()).toBe(true)
      expect(alert()).toBeNull()
      await pass(2_000)
      expect(container.querySelector('pre code')!.textContent).toBe('notes')
      expect(bytes.fetch).toHaveBeenCalledTimes(2)
    })

    it('gives up after a bounded number of requests, names the connection, and tries again when asked', async () => {
      bytes.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
      await open()
      await pass(150_000)
      expect(loading()).toBe(false)
      expect(alert()!.textContent).toContain('connection failed')
      expect(bytes.fetch).toHaveBeenCalledTimes(RETRY_MS.length + 1)
      await pass(300_000)
      expect(bytes.fetch).toHaveBeenCalledTimes(RETRY_MS.length + 1)
      bytes.fetch.mockImplementation(read)
      await act(async () => alert()!.querySelector('button')!.click())
      await pass(500)
      expect(container.querySelector('pre code')!.textContent).toBe('notes')
    })

    it('names the server when the store answers with an error', async () => {
      bytes.fetch.mockRejectedValue(new ArtifactFetchError('notes.txt', 503))
      await open()
      await pass(150_000)
      expect(alert()!.textContent).toContain('server')
    })

    it.each([404, 410])(
      'says at once that a file the store no longer has (%i) is gone, without retrying',
      async (status) => {
        bytes.fetch.mockRejectedValue(new ArtifactFetchError('notes.txt', status))
        await open()
        expect(alert()!.textContent).toContain('may have been deleted')
        expect(alert()!.querySelector('button')).toBeNull()
        await pass(150_000)
        expect(bytes.fetch).toHaveBeenCalledTimes(1)
      }
    )

    it('tries again as soon as the network returns, also after giving up', async () => {
      bytes.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
      await open()
      await pass(150_000)
      bytes.fetch.mockImplementation(read)
      act(() => void window.dispatchEvent(new Event('online')))
      await pass(1_000)
      expect(container.querySelector('pre code')!.textContent).toBe('notes')
    })

    it('asks for nothing in a hidden tab and tries again when it is shown', async () => {
      bytes.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      await open()
      await pass(60_000)
      expect(bytes.fetch).toHaveBeenCalledTimes(1)
      bytes.fetch.mockImplementation(read)
      visible('visible')
      await pass(1_000)
      expect(container.querySelector('pre code')!.textContent).toBe('notes')
    })

    it('asks for nothing when the tab is hidden during a pause, and tries again when it is shown', async () => {
      bytes.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
      await open()
      visible('hidden')
      await pass(60_000)
      expect(bytes.fetch).toHaveBeenCalledTimes(1)
      bytes.fetch.mockImplementation(read)
      visible('visible')
      await pass(1_000)
      expect(container.querySelector('pre code')!.textContent).toBe('notes')
    })

    it('starts no request past the limit, however slowly each one failed', async () => {
      const at: number[] = []
      const start = Date.now()
      bytes.fetch.mockImplementation(async () => {
        at.push(Date.now() - start)
        await new Promise((resolve) => setTimeout(resolve, 25_000))
        throw new TypeError('Failed to fetch')
      })
      await open()
      await pass(240_000)
      expect(alert()!.textContent).toContain('connection failed')
      // The first failure comes at 25 s and the limit two minutes after it.
      expect(Math.max(...at)).toBeLessThan(25_000 + 120_000 + 500)
    })

    it('does not send a request for every flip between tabs', async () => {
      bytes.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
      await open()
      for (let i = 0; i < 20; i++) {
        visible('hidden')
        visible('visible')
        await pass(500)
      }
      expect(bytes.fetch.mock.calls.length).toBeLessThanOrEqual(6)
    })

    it('fails at once for an embedder, which shows the failure itself', async () => {
      const reports: ArtifactBodyReport[] = []
      bytes.fetch.mockRejectedValue(new TypeError('Failed to fetch'))
      await act(async () => {
        root.render(
          <ArtifactReportProvider value={(report) => reports.push(report)}>
            <ArtifactBody artifactId={ID} revision={revisionOf('notes.txt', FILES)} title="T" download={null} />
          </ArtifactReportProvider>
        )
      })
      await pass(500)
      expect(reports).toEqual([{ t: 'failed', message: 'the entry could not be loaded' }])
    })
  })

  it('says an image the browser cannot decode is damaged', async () => {
    await renderBody('a.png', { 'a.png': ['image/png', 'not a png'] })
    await act(async () => container.querySelector('img')!.dispatchEvent(new Event('error')))
    expect(container.textContent).toContain('may be damaged')
    expect(container.querySelector('button')!.textContent).toBe('Download')
  })
})
