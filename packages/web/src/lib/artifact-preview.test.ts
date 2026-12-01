import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  browserShowsPdf,
  consoleViewer,
  loadViewerBuild,
  onPhoneLayout,
  pdfOpensInBrowserViewer,
  PREVIEW_MAX_BYTES,
  previewHasSource,
  previewIsApproximate,
  previewKind,
  readViewerManifest,
  resetViewerFiles,
  VIEWER_REFRESH_MS,
  viewerEntryPath
} from './artifact-preview'

const MANIFEST = {
  build: '0123456789abcdef',
  files: { 'index.html': 'text/html', 'pdfjs/pdf.worker.min.mjs': 'text/javascript' }
}

afterEach(() => resetViewerFiles())

describe('which viewer shows a PDF', () => {
  it("keeps the browser's viewer only on a desktop that has one", () => {
    expect(pdfOpensInBrowserViewer(false, true)).toBe(true)
    expect(pdfOpensInBrowserViewer(false, false)).toBe(false)
    expect(pdfOpensInBrowserViewer(true, true)).toBe(false)
    expect(pdfOpensInBrowserViewer(true, false)).toBe(false)
  })

  it('takes a browser that does not say to embed PDFs', () => {
    expect(browserShowsPdf({ pdfViewerEnabled: true })).toBe(true)
    expect(browserShowsPdf({})).toBe(true)
    expect(browserShowsPdf({ pdfViewerEnabled: false })).toBe(false)
  })

  it('reads the phone layout from the 768px breakpoint', () => {
    const matchMedia = vi.fn((query: string) => ({ matches: query === '(max-width: 768px)' }) as MediaQueryList)
    expect(onPhoneLayout({ matchMedia })).toBe(true)
    expect(onPhoneLayout({ matchMedia: () => ({ matches: false }) as MediaQueryList })).toBe(false)
  })
})

describe('previewKind', () => {
  const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

  it.each([
    ['application/pdf', 'report.pdf', 'pdf'],
    ['application/pdf; qs=1', 'report', 'pdf'],
    [docx, 'report.docx', 'docx'],
    ['application/octet-stream', 'report.docx', 'docx'],
    ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'deck.pptx', 'pptx'],
    ['application/zip', 'deck.pptx', 'pptx'],
    ['application/vnd.ms-powerpoint', 'deck.ppt', null],
    ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'book.xlsx', 'workbook'],
    ['application/vnd.ms-excel', 'book.xls', 'workbook'],
    ['application/octet-stream', 'book.ods', 'workbook'],
    ['text/csv', 'data.csv', 'csv'],
    ['text/tab-separated-values', 'data.tsv', 'tsv'],
    ['text/plain', 'data.csv', null],
    ['text/html', 'page.docx', null],
    ['application/pdf', 'notes.md', null],
    ['text/markdown', 'notes.md', null],
    ['application/msword', 'report.doc', null],
    ['text/html', 'index.html', null]
  ])('%s at %s opens in %s', (mediaType, path, kind) => expect(previewKind(mediaType, path)).toBe(kind))

  it('marks only the Office viewers as approximate, and gives each its limit', () => {
    expect(previewIsApproximate('docx')).toBe(true)
    expect(previewIsApproximate('pptx')).toBe(true)
    expect(previewIsApproximate('workbook')).toBe(false)
    expect(previewIsApproximate('csv')).toBe(false)
    expect(previewHasSource('csv')).toBe(true)
    expect(previewHasSource('tsv')).toBe(true)
    expect(previewHasSource('workbook')).toBe(false)
    expect(PREVIEW_MAX_BYTES.workbook).toBe(20 * 1024 * 1024)
    expect(PREVIEW_MAX_BYTES.csv).toBe(10 * 1024 * 1024)
    expect(PREVIEW_MAX_BYTES.pptx).toBe(30 * 1024 * 1024)
    expect(previewIsApproximate('pdf')).toBe(false)
    expect(PREVIEW_MAX_BYTES.docx).toBe(20 * 1024 * 1024)
    expect(PREVIEW_MAX_BYTES.pdf).toBe(50 * 1024 * 1024)
  })
})

describe('viewerEntryPath', () => {
  it('names the viewer page under the reserved prefix, with the entry as an encoded path', () => {
    expect(viewerEntryPath('0123456789abcdef', 'pdf', 'docs/a b.pdf')).toBe(
      '/__ac/viewer/0123456789abcdef/index.html?kind=pdf&file=%2Fdocs%2Fa%2520b.pdf'
    )
  })

  it('tells only the table viewer the console’s language, for the line it writes when it truncates', () => {
    expect(viewerEntryPath('0123456789abcdef', 'csv', 'data.csv', 'zh-CN')).toBe(
      '/__ac/viewer/0123456789abcdef/index.html?kind=csv&file=%2Fdata.csv&lang=zh-CN'
    )
    expect(viewerEntryPath('0123456789abcdef', 'workbook', 'book.xlsx', 'en')).toContain('&lang=en')
    expect(viewerEntryPath('0123456789abcdef', 'docx', 'a.docx', 'zh-CN')).not.toContain('lang')
  })
})

describe('readViewerManifest', () => {
  it('keys every file by its path under the build', () => {
    const manifest = readViewerManifest(MANIFEST)!
    expect(manifest.build).toBe('0123456789abcdef')
    expect([...manifest.files]).toEqual([
      ['0123456789abcdef/index.html', 'text/html'],
      ['0123456789abcdef/pdfjs/pdf.worker.min.mjs', 'text/javascript']
    ])
  })

  it.each([
    null,
    {},
    { build: '../x', files: { 'index.html': 'text/html' } },
    { build: '0123456789abcdef', files: { 'main.js': 'text/javascript' } },
    { build: '0123456789abcdef', files: { 'index.html': 'text/html', '../secret': 'text/plain' } },
    { build: '0123456789abcdef', files: { 'index.html': 'text/html', 'a//b.js': 'text/javascript' } },
    { build: '0123456789abcdef', files: { 'index.html': 7 } }
  ])('refuses %j', (data) => expect(readViewerManifest(data)).toBeNull())
})

describe("the console's viewer files", () => {
  const NEWER = { build: 'fedcba9876543210', files: { 'index.html': 'text/html' } }
  const respond = (body: unknown, ok = true) =>
    ({ ok, status: ok ? 200 : 404, json: async () => body, arrayBuffer: async () => new ArrayBuffer(3) }) as Response
  const serving = (manifest: { current: unknown }) =>
    vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      String(url).endsWith('manifest.json') ? respond(manifest.current) : respond(null)
    )

  it("reads the manifest once and each file once, from the console's own origin", async () => {
    const fetcher = serving({ current: MANIFEST })
    expect(await loadViewerBuild(fetcher as typeof fetch)).toBe('0123456789abcdef')
    expect(await loadViewerBuild(fetcher as typeof fetch)).toBe('0123456789abcdef')
    const viewer = consoleViewer(fetcher as typeof fetch)
    const file = await viewer.read('0123456789abcdef/index.html')
    expect(file).toMatchObject({ mediaType: 'text/html' })
    await viewer.read('0123456789abcdef/index.html')
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      '/artifact-viewer/manifest.json',
      '/artifact-viewer/0123456789abcdef/index.html'
    ])
    for (const call of fetcher.mock.calls) expect(call[1]).toMatchObject({ credentials: 'omit' })
  })

  it('answers a file without a build having been loaded first, as a tab showing a site does', async () => {
    const fetcher = serving({ current: MANIFEST })
    const file = await consoleViewer(fetcher as typeof fetch).read('0123456789abcdef/pdfjs/pdf.worker.min.mjs')
    expect(file?.mediaType).toBe('text/javascript')
  })

  it('looks again for a build newer than the one it read, but not on every miss', async () => {
    const manifest = { current: MANIFEST as unknown }
    const fetcher = serving(manifest)
    let time = 0
    const viewer = consoleViewer(fetcher as typeof fetch, () => time)
    expect(await viewer.read('0123456789abcdef/index.html')).not.toBeNull()
    const manifests = () => fetcher.mock.calls.filter((call) => String(call[0]).endsWith('manifest.json')).length
    // A flood of unknown paths costs one extra read of the manifest per window.
    expect(await viewer.read('fedcba9876543210/index.html')).toBeNull()
    expect(await viewer.read('fedcba9876543210/other.js')).toBeNull()
    expect(manifests()).toBe(2)
    // The console was redeployed: after the window an older tab finds the newer build, and keeps its own.
    manifest.current = NEWER
    time = VIEWER_REFRESH_MS
    expect(await viewer.read('fedcba9876543210/index.html')).toMatchObject({ mediaType: 'text/html' })
    expect(await viewer.read('0123456789abcdef/index.html')).not.toBeNull()
    expect(manifests()).toBe(3)
  })

  it('fails without a manifest and tries again next time', async () => {
    const fetcher = vi.fn(async () => respond(null, false))
    await expect(loadViewerBuild(fetcher as typeof fetch)).rejects.toThrow(/could not be read/)
    await expect(loadViewerBuild(fetcher as typeof fetch)).rejects.toThrow(/could not be read/)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(await consoleViewer(fetcher as typeof fetch, () => 0).read('0123456789abcdef/index.html')).toBeNull()
  })

  it('forgets a file that could not be read', async () => {
    let files = 0
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
      if (String(url).endsWith('manifest.json')) return respond(MANIFEST)
      files += 1
      return respond(null, files > 1)
    })
    const viewer = consoleViewer(fetcher as typeof fetch)
    await expect(viewer.read('0123456789abcdef/index.html')).rejects.toThrow(/could not be read/)
    await expect(viewer.read('0123456789abcdef/index.html')).resolves.toMatchObject({ mediaType: 'text/html' })
  })
})
