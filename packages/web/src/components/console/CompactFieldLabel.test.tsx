// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/Dialog'
import { CompactFieldLabel } from './CompactFieldLabel'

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

const info = () => document.querySelector<HTMLButtonElement>('button[aria-label="About Show footer"]')!
const card = () => document.querySelector<HTMLElement>('[role="tooltip"]')

describe('CompactFieldLabel', () => {
  it('shows its detail in a card above the button on focus, inside the dialog that holds it', async () => {
    const closeDialog = vi.fn()
    act(() =>
      root.render(
        <Dialog onClose={closeDialog} ariaLabel="Output">
          <CompactFieldLabel label="Show footer" detail="Replies include agent and session links." />
        </Dialog>
      )
    )
    // Described before the card exists, by the hidden copy.
    const hidden = document.getElementById(info().getAttribute('aria-describedby')!)
    expect(hidden?.className).toBe('sr-only')
    expect(hidden?.textContent).toBe('Replies include agent and session links.')
    expect(card()).toBeNull()

    act(() => info().focus())
    act(() => vi.advanceTimersByTime(250))
    await act(async () => {})
    expect(card()?.textContent).toBe('Replies include agent and session links.')
    expect(card()?.getAttribute('data-side')).toBe('top')
    // Portalled into the dialog's layer, so its scroll body cannot clip it.
    expect(document.querySelector('[aria-modal="true"]')?.contains(card())).toBe(true)

    act(
      () => void info().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    )
    expect(card()).toBeNull()
    expect(closeDialog).not.toHaveBeenCalled()
  })
})
