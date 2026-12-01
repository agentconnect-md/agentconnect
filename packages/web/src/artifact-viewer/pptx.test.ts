// @vitest-environment happy-dom
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const renderer = vi.hoisted(() => ({ pptxToHtml: vi.fn() }))
vi.mock('@jvmr/pptx-to-html', () => renderer)
// The sanitizer needs a browser's parser, which the test DOM is not; the browser check runs the real one (V10 to V12).
const purify = vi.hoisted(() => ({ sanitize: vi.fn() }))
vi.mock('dompurify', () => ({ default: purify }))
vi.mock('./zip-guard', async (original) => {
  const actual = await original<typeof import('./zip-guard')>()
  return { ...actual, measureZip: vi.fn(async (bytes: Uint8Array) => ({ inflated: 0, container: bytes })) }
})

import { countSlides, MAX_SLIDES, PPTX_ZIP_LIMITS, showPptx, slideNodes } from './pptx'
import { measureZip, ZipTooLargeError } from './zip-guard'

const slide = (body: string): string =>
  `<div class="slide" style="position: relative; width: 1280px; height: 720px; overflow: hidden; background-color: #fff;">${body}</div>`

async function deck(slides: number): Promise<Uint8Array> {
  const archive = new JSZip().file('ppt/presentation.xml', '<p:presentation/>')
  for (let i = 1; i <= slides; i += 1) archive.file(`ppt/slides/slide${i}.xml`, '<p:sld/>')
  archive.file('ppt/slides/_rels/slide1.xml.rels', '<Relationships/>')
  return archive.generateAsync({ type: 'uint8array' })
}

let seen: ((entries: { target: Element; isIntersecting: boolean }[]) => void) | undefined

beforeEach(() => {
  purify.sanitize.mockReset().mockImplementation((html: string) => {
    const template = document.createElement('template')
    template.innerHTML = html
    return template.content
  })
})

describe('countSlides', () => {
  it('counts slide parts from the directory, and nothing else under ppt/slides', async () => {
    expect(countSlides(await deck(3))).toBe(3)
    expect(countSlides(new TextEncoder().encode('not a deck'))).toBe(0)
  })
})

describe('slideNodes', () => {
  it('sanitizes the markup into a fragment, then unlinks links and drops pictures that would be fetched', () => {
    const nodes = slideNodes(
      slide(
        '<div style="position:absolute; left:10px">Revenue <b>up</b></div>' +
          '<img id="kept" src="data:image/png;base64,AAAA">' +
          '<img id="remote" src="https://example.test/pixel.png">' +
          '<a id="link" href="https://example.test/">link</a>' +
          '<iframe src="https://example.test/"></iframe>'
      )
    )
    expect(purify.sanitize.mock.lastCall![1]).toEqual({ FORCE_BODY: true, RETURN_DOM_FRAGMENT: true })
    const holder = document.createElement('div')
    holder.append(nodes)
    expect(holder.querySelector('.slide')!.getAttribute('style')).toContain('width: 1280px')
    expect(holder.textContent).toContain('Revenue up')
    expect(holder.querySelector('#kept')!.getAttribute('src')).toBe('data:image/png;base64,AAAA')
    expect(holder.querySelector('#remote')!.hasAttribute('src')).toBe(false)
    expect(holder.querySelector('#link')!.hasAttribute('href')).toBe(false)
    expect(holder.querySelector('iframe')).toBeNull()
  })
})

describe('showPptx', () => {
  let root: HTMLElement

  const serve = (bytes: Uint8Array): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(bytes as BodyInit))
    )
  }

  beforeEach(() => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
          seen = callback
        }
        observe(): void {}
        unobserve(): void {}
      }
    )
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(): void {}
      }
    )
    renderer.pptxToHtml.mockReset()
    vi.mocked(measureZip)
      .mockReset()
      .mockImplementation(async (bytes) => ({ inflated: 0, container: bytes }))
    root = document.createElement('div')
    document.body.append(root)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    root.remove()
    seen = undefined
  })

  it('puts the first slide in the page and each later one only as it nears the viewport', async () => {
    serve(await deck(3))
    renderer.pptxToHtml.mockResolvedValue([slide('one'), slide('two'), slide('three')])
    await showPptx(root, '/deck.pptx')
    expect(renderer.pptxToHtml.mock.calls[0]).toHaveLength(1)
    const slots = [...root.querySelectorAll<HTMLElement>('.pptx-slide')]
    expect(slots.map((slot) => slot.textContent)).toEqual(['one', '', ''])
    expect(slots.every((slot) => slot.style.width === '1280px' && slot.style.height === '720px')).toBe(true)
    seen?.([{ target: slots[2]!, isIntersecting: true }])
    expect(slots.map((slot) => slot.textContent)).toEqual(['one', '', 'three'])
    seen?.([{ target: slots[2]!, isIntersecting: true }])
    expect(slots[2]!.querySelectorAll('.slide')).toHaveLength(1)
  })

  it('rejects a deck with no slides, so the console falls back', async () => {
    serve(await deck(0))
    renderer.pptxToHtml.mockResolvedValue([])
    await expect(showPptx(root, '/deck.pptx')).rejects.toThrow('no slides')
  })

  it('parses nothing for a deck past the slide limit', async () => {
    serve(await deck(MAX_SLIDES + 1))
    await expect(showPptx(root, '/deck.pptx')).rejects.toThrow(`more than ${MAX_SLIDES} slides`)
    expect(measureZip).not.toHaveBeenCalled()
    expect(renderer.pptxToHtml).not.toHaveBeenCalled()
  })

  it('measures the container against the deck limits and parses nothing past them', async () => {
    serve(await deck(1))
    vi.mocked(measureZip).mockRejectedValueOnce(new ZipTooLargeError())
    await expect(showPptx(root, '/deck.pptx')).rejects.toThrow('preview limit')
    expect(vi.mocked(measureZip).mock.lastCall![1]).toBe(PPTX_ZIP_LIMITS)
    expect(renderer.pptxToHtml).not.toHaveBeenCalled()
  })

  it('rejects when the renderer cannot read the deck', async () => {
    serve(await deck(1))
    renderer.pptxToHtml.mockRejectedValue(new Error('unreadable'))
    await expect(showPptx(root, '/deck.pptx')).rejects.toThrow('unreadable')
  })
})
