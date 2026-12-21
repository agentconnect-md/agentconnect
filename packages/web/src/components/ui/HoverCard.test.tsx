// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useHoverCard } from './HoverCard'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.useFakeTimers()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

function Hint({ interactive = false }: { interactive?: boolean }) {
  const card = useHoverCard({ interactive })
  return (
    <>
      <button {...card.triggerProps}>model</button>
      {card.card(<span data-card="">details</span>)}
    </>
  )
}

const trigger = () => host.querySelector('button')!
const tip = () => document.querySelector<HTMLElement>('[role="tooltip"]')
const mouse = (target: Element, type: 'mouseover' | 'mouseout') =>
  act(() => void target.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget: document.body })))

it('opens after a dwell, describes its trigger, and closes when the pointer leaves', () => {
  act(() => root.render(<Hint />))
  mouse(trigger(), 'mouseover')
  expect(tip()).toBeNull()
  act(() => vi.advanceTimersByTime(250))
  expect(tip()?.textContent).toBe('details')
  expect(trigger().getAttribute('aria-describedby')).toBe(tip()!.id)
  expect(tip()!.closest<HTMLElement>('[data-radix-popper-content-wrapper]')?.style.position).toBe('fixed')
  expect(tip()!.style.maxHeight).toBe('var(--radix-popover-content-available-height)')
  mouse(trigger(), 'mouseout')
  expect(tip()).toBeNull()
})

it('keeps an interactive card open while the pointer crosses onto it', () => {
  act(() => root.render(<Hint interactive />))
  mouse(trigger(), 'mouseover')
  act(() => vi.advanceTimersByTime(250))
  mouse(trigger(), 'mouseout')
  mouse(tip()!, 'mouseover')
  act(() => vi.advanceTimersByTime(500))
  expect(tip()).not.toBeNull()
  // A long card scrolls rather than running off the viewport.
  expect(tip()!.className).toContain('overflow-y-auto')
  mouse(tip()!, 'mouseout')
  act(() => vi.advanceTimersByTime(150))
  expect(tip()).toBeNull()
})

it('closes on Escape without letting the key reach a dialog under it', () => {
  act(() => root.render(<Hint />))
  mouse(trigger(), 'mouseover')
  act(() => vi.advanceTimersByTime(250))
  let reached = false
  const below = () => (reached = true)
  window.addEventListener('keydown', below)
  act(
    () => void trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  )
  window.removeEventListener('keydown', below)
  expect(tip()).toBeNull()
  expect(reached).toBe(false)
})

function FocusHint({ side }: { side?: 'top' | 'bottom' }) {
  const card = useHoverCard({ focus: true, side })
  return (
    <>
      <button {...card.triggerProps}>about</button>
      {card.card(<span>details</span>)}
    </>
  )
}

it('opens on keyboard focus too, on the side it is asked for, and closes on blur', async () => {
  for (const side of ['top', 'bottom'] as const) {
    act(() => root.render(<FocusHint side={side} />))
    act(() => trigger().focus())
    act(() => vi.advanceTimersByTime(250))
    // Radix settles the placement a microtask after the card mounts.
    await act(async () => {})
    expect(tip()?.getAttribute('data-side'), side).toBe(side)
    act(() => trigger().blur())
    expect(tip()).toBeNull()
  }
})
