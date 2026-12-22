// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const viewport = vi.hoisted(() => ({ mobile: true }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => viewport.mobile }))

import { BottomSheet } from './BottomSheet'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root
let opener: HTMLButtonElement

beforeEach(() => {
  viewport.mobile = true
  opener = document.body.appendChild(document.createElement('button'))
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  opener.focus()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  opener.remove()
})

const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]')
const open = (onClose: () => void) =>
  act(() =>
    root.render(
      <BottomSheet onClose={onClose} ariaLabel="Row actions" data-sheet="">
        <button type="button">Rename</button>
      </BottomSheet>
    )
  )

describe('BottomSheet', () => {
  it('is a named modal dialog that takes focus and hands it back to its opener', async () => {
    open(() => undefined)
    expect(sheet()?.getAttribute('aria-modal')).toBe('true')
    expect(sheet()?.getAttribute('aria-label')).toBe('Row actions')
    expect(sheet()?.hasAttribute('data-sheet')).toBe(true)
    expect(sheet()?.contains(document.activeElement)).toBe(true)

    act(() => root.render(null))
    // FocusScope hands focus back on the next macrotask.
    await act(() => new Promise((resolve) => setTimeout(resolve)))
    expect(document.activeElement).toBe(opener)
  })

  it('closes on Escape and on a press on the backdrop, but not on one inside the sheet', () => {
    const onClose = vi.fn()
    open(onClose)
    const press = (target: Element) =>
      act(() => {
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        target.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })

    press(sheet()!.querySelector('button')!)
    expect(onClose).not.toHaveBeenCalled()

    press(sheet()!.parentElement!)
    expect(onClose).toHaveBeenCalledTimes(1)

    act(
      () =>
        void document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
    )
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('renders nothing at desktop width, so no hidden layer traps focus', () => {
    viewport.mobile = false
    open(() => undefined)
    expect(sheet()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })
})
