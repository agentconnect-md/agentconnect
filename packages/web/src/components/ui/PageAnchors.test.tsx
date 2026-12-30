// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it } from 'vitest'
import messages from '../../../messages/en.json'
import { PageAnchors } from './PageAnchors'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let scroller: HTMLDivElement
let root: Root

// happy-dom lays nothing out, so the pane's sizes are given: a page four times as tall as its pane.
beforeEach(() => {
  scroller = document.createElement('div')
  scroller.style.overflowY = 'auto'
  Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true })
  Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true })
  document.body.appendChild(scroller)
  root = createRoot(scroller)
})

afterEach(() => {
  act(() => root.unmount())
  scroller.remove()
})

const draw = (titles: string[]) =>
  act(() =>
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <div>
          <PageAnchors />
          {titles.map((title) => (
            <section key={title} data-anchor={title} />
          ))}
        </div>
      </NextIntlClientProvider>
    )
  )

const ticks = () => [...scroller.querySelectorAll<HTMLButtonElement>('[data-page-anchors] button')]
const names = () => ticks().map((tick) => tick.getAttribute('aria-label'))
// The map follows the tree a frame after it changes.
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))

it('draws a tick for each section, one that arrives later included, and marks the one in view', async () => {
  // Every section sits below the pane's top, as on a page not yet scrolled.
  scroller.getBoundingClientRect = () => ({ top: -100 }) as DOMRect
  draw(['Overview', 'Spend', 'Breakdown'])
  expect(names()).toEqual(['Overview', 'Spend', 'Breakdown'])
  expect(scroller.querySelector('[data-page-anchors]')?.getAttribute('aria-label')).toBe('On this page')
  expect(ticks().map((tick) => tick.getAttribute('aria-current'))).toEqual(['location', null, null])
  draw(['Overview', 'Spend', 'Breakdown', 'Voice input'])
  await settle()
  expect(names()).toEqual(['Overview', 'Spend', 'Breakdown', 'Voice input'])
})

it('scrolls smoothly to a section from its tick, and to the very top from the first', () => {
  draw(['Overview', 'Spend', 'Breakdown'])
  scroller.getBoundingClientRect = () => ({ top: 100 }) as DOMRect
  scroller.querySelector<HTMLElement>('[data-anchor="Breakdown"]')!.getBoundingClientRect = () =>
    ({ top: 400 }) as DOMRect
  const calls: ScrollToOptions[] = []
  scroller.scrollTo = ((options: ScrollToOptions) => calls.push(options)) as never
  act(() => ticks()[2]!.click())
  expect(calls).toEqual([{ top: 284, behavior: 'smooth' }])
  expect(ticks()[2]!.getAttribute('aria-current')).toBe('location')
  act(() => ticks()[0]!.click())
  expect(calls[1]).toEqual({ top: 0, behavior: 'smooth' })
})

it('names a tick while the pointer is on it', () => {
  draw(['Overview', 'Spend', 'Breakdown'])
  act(() => {
    ticks()[1]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
  expect(scroller.querySelector('[role="tooltip"]')?.textContent).toBe('Spend')
  act(() => {
    scroller
      .querySelector('[data-page-anchors]')!
      .dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }))
  })
  expect(scroller.querySelector('[role="tooltip"]')).toBeNull()
})

it('draws one tick for two sections that share a title', () => {
  act(() =>
    root.render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <PageAnchors />
        {['Overview', 'Spend', 'Spend', 'Breakdown'].map((title, i) => (
          <section key={i} data-anchor={title} />
        ))}
      </NextIntlClientProvider>
    )
  )
  expect(names()).toEqual(['Overview', 'Spend', 'Breakdown'])
})

it('draws no map for a page with too few sections or one that does not scroll', () => {
  draw(['Overview', 'Spend'])
  expect(ticks()).toHaveLength(0)
  Object.defineProperty(scroller, 'scrollHeight', { value: 500, configurable: true })
  draw(['Overview', 'Spend', 'Breakdown'])
  expect(ticks()).toHaveLength(0)
})
