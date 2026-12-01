// @vitest-environment happy-dom
import { DecompressionStream as NodeDecompressionStream } from 'node:stream/web'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const docx = vi.hoisted(() => ({ renderAsync: vi.fn() }))
vi.mock('docx-preview', () => docx)

vi.mock('./zip-guard', async (original) => {
  const actual = await original<typeof import('./zip-guard')>()
  return { ...actual, measureZip: vi.fn(actual.measureZip) }
})

import { DOCX_ZIP_LIMITS, showDocx } from './docx'
import { measureZip, ZipTooLargeError } from './zip-guard'

describe('showDocx', () => {
  let root: HTMLElement

  const serve = (bytes: Uint8Array, status = 200): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(status === 200 ? (bytes as BodyInit) : null, { status }))
    )
  }

  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
      }
    )
    // The DOM environment has no inflate stream of its own.
    vi.stubGlobal('DecompressionStream', NodeDecompressionStream)
    docx.renderAsync.mockReset()
    root = document.createElement('div')
    document.body.append(root)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    root.remove()
  })

  it('renders with embedded HTML chunks off and disarms what was drawn', async () => {
    serve(await new JSZip().file('word/document.xml', '<w:document/>').generateAsync({ type: 'uint8array' }))
    docx.renderAsync.mockImplementation(async (_data: unknown, body: HTMLElement) => {
      body.innerHTML =
        '<div class="docx-wrapper"><section class="docx"><a href="https://example.test/">x</a></section></div>'
    })
    await showDocx(root, '/report.docx')
    expect(docx.renderAsync).toHaveBeenCalledTimes(1)
    expect(docx.renderAsync.mock.calls[0]![3]).toMatchObject({ renderAltChunks: false, useBase64URL: true })
    expect(root.querySelector('a')!.hasAttribute('href')).toBe(false)
  })

  it('measures the container against the document limits and parses nothing past them', async () => {
    const bytes = await new JSZip().file('word/document.xml', '<w:document/>').generateAsync({ type: 'uint8array' })
    serve(bytes)
    vi.mocked(measureZip).mockRejectedValueOnce(new ZipTooLargeError())
    await expect(showDocx(root, '/bomb.docx')).rejects.toThrow('preview limit')
    expect(vi.mocked(measureZip).mock.lastCall![1]).toBe(DOCX_ZIP_LIMITS)
    expect(docx.renderAsync).not.toHaveBeenCalled()
  })

  it('rejects a file that cannot be read or is no container', async () => {
    serve(new Uint8Array(), 404)
    await expect(showDocx(root, '/report.docx')).rejects.toThrow('404')
    serve(new TextEncoder().encode('plain text, not a document'))
    await expect(showDocx(root, '/report.docx')).rejects.toThrow('ZIP')
    expect(docx.renderAsync).not.toHaveBeenCalled()
  })
})
