// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest'
import { readingPlace, returnTo } from './reading-place'

const ROW = 100

/** A scroller whose blocks are 100 px each, laid out from its scroll position. */
function scrollerWith(lines: string[]) {
  const el = document.createElement('div')
  const fill = (next: string[]) => {
    el.replaceChildren(
      ...next.map((text, i) => {
        const p = document.createElement('p')
        p.textContent = text
        p.getBoundingClientRect = () =>
          ({ top: i * ROW - el.scrollTop, bottom: (i + 1) * ROW - el.scrollTop }) as DOMRect
        return p
      })
    )
  }
  el.getBoundingClientRect = () => ({ top: 0, bottom: 300 }) as DOMRect
  document.body.append(el)
  fill(lines)
  return { el, fill }
}

afterEach(() => document.body.replaceChildren())

describe('the place in a text that changes', () => {
  const change = (from: string[], at: number, to: string[]) => {
    const { el, fill } = scrollerWith(from)
    el.scrollTop = at
    const place = readingPlace(el)
    fill(to)
    if (place) returnTo(el, place)
    return el.scrollTop
  }

  it('follows the first line on screen when text is added or removed above it', () => {
    expect(change(['a', 'b', 'c', 'd'], 130, ['new', 'a', 'b', 'c', 'd'])).toBe(230)
    expect(change(['a', 'b', 'c', 'd'], 230, ['b', 'c', 'd'])).toBe(130)
  })

  it('holds the next line when the one being read was rewritten, and one above when all below went', () => {
    expect(change(['a', 'b', 'c'], 130, ['x', 'a', 'b, changed', 'c'])).toBe(230)
    expect(change(['a', 'b', 'c'], 200, ['x', 'a', 'b'])).toBe(300)
  })

  it('takes the nearest of equal lines', () => {
    expect(change(['same', 'b', 'c', 'same', 'e'], 300, ['same', 'b', 'c', 'new', 'same', 'e'])).toBe(400)
  })

  it('stays at the top, and where it was when nothing is left of the text', () => {
    expect(change(['a', 'b'], 0, ['new', 'a', 'b'])).toBe(0)
    expect(change(['a', 'b', 'c'], 120, ['x', 'y', 'z'])).toBe(120)
  })
})
