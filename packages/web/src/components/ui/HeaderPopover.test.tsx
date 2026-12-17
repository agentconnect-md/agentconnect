// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { HeaderPopover, useHeaderPopover } from './HeaderPopover'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function Header() {
  const requests = useHeaderPopover()
  return (
    <>
      <HeaderPopover
        state={requests}
        ariaLabel="Approval requests"
        trigger={(props) => (
          <button type="button" data-requests="" {...props}>
            Requests
          </button>
        )}
      >
        <button type="button">Allow</button>
        <button type="button">Deny</button>
      </HeaderPopover>
      <button type="button" data-next="">
        Details
      </button>
    </>
  )
}

const tab = (target: Element, shiftKey = false) => {
  const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
  act(() => void target.dispatchEvent(event))
  return event
}
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === name)!

it('walks Tab from the trigger into the portaled panel, back to the trigger, and on past it', () => {
  act(() => root.render(<Header />))
  const trigger = button('Requests')
  // Closed: Tab is the browser's.
  expect(tab(trigger).defaultPrevented).toBe(false)
  act(() => trigger.focus())
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(host.contains(button('Allow'))).toBe(false)

  expect(tab(trigger).defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(button('Allow'))
  expect(trigger.getAttribute('aria-expanded')).toBe('true')

  expect(tab(button('Allow'), true).defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(trigger)

  act(() => button('Deny').focus())
  expect(tab(button('Deny')).defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(button('Details'))
})

it('takes no focus when hovered open', () => {
  act(() => root.render(<Header />))
  const trigger = button('Requests')
  act(
    () =>
      void trigger.parentElement!.dispatchEvent(
        new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })
      )
  )
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(document.body)
})
