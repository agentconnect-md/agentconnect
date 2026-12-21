// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OUTPUT_MODE_OPTIONS } from '@/lib/output-mode'
import { OutputModeHelp } from './OutputModeHelp'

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

it('opens the comparison as a card the pointer can reach and scroll, so a short viewport still shows every mode', () => {
  act(() => root.render(<OutputModeHelp activeMode="low" />))
  const button = host.querySelector<HTMLButtonElement>('button[aria-label="Compare output modes"]')!
  act(() => button.focus())
  act(() => vi.advanceTimersByTime(250))
  const card = document.querySelector<HTMLElement>('[role="tooltip"]')!
  for (const mode of OUTPUT_MODE_OPTIONS) expect(card.textContent).toContain(mode.label)
  // Capped to the room Radix measures, and scrolled within it.
  expect(card.style.maxHeight).toBe('var(--radix-popover-content-available-height)')
  expect(card.className).toContain('overflow-y-auto')
  expect(card.className).not.toContain('pointer-events-none')
})
