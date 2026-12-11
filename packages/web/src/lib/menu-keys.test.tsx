// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { roveMenuFocus, useMenuKeys } from './menu-keys'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

function Kebab({ search = false, checked = false }: { search?: boolean; checked?: boolean }) {
  const [open, setOpen] = useState(false)
  const menuRef = useMenuKeys(() => setOpen(false))
  return (
    <>
      <button data-opener="" onClick={() => setOpen((value) => !value)} />
      {open && (
        <div ref={menuRef} data-menu="">
          {search && <input />}
          <button>Edit</button>
          <button role="menuitemradio" disabled>
            Restart
          </button>
          <button role="menuitem" aria-disabled="true">
            Archive
          </button>
          <a href="/logs" role="menuitemradio" aria-checked={checked}>
            Logs
          </a>
          <button onClick={() => setOpen(false)}>Delete</button>
        </div>
      )}
    </>
  )
}

const opener = () => host.querySelector<HTMLElement>('[data-opener]')!
const focused = () => document.activeElement?.textContent
const press = (key: string, target: EventTarget = document.activeElement ?? document) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  act(() => void target.dispatchEvent(event))
  return event
}
const open = () => {
  opener().focus()
  act(() => opener().click())
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useMenuKeys', () => {
  it('enters the menu at its first control and roves past disabled items that carry a menu role, wrapping at both ends', () => {
    act(() => root.render(<Kebab />))
    open()
    expect(focused()).toBe('Edit')
    expect(press('ArrowDown').defaultPrevented).toBe(true)
    expect(focused()).toBe('Logs')
    press('ArrowDown')
    press('ArrowDown')
    expect(focused()).toBe('Edit')
    press('ArrowUp')
    expect(focused()).toBe('Delete')
    press('Home')
    expect(focused()).toBe('Edit')
    press('End')
    expect(focused()).toBe('Delete')
  })

  it('enters at the checked item when the menu has one', () => {
    act(() => root.render(<Kebab checked />))
    open()
    expect(focused()).toBe('Logs')
  })

  it('closes on Escape without letting it reach a dialog underneath, and hands focus back to the opener', () => {
    act(() => root.render(<Kebab />))
    let reached = false
    const below = () => (reached = true)
    window.addEventListener('keydown', below)
    open()
    expect(press('Escape').defaultPrevented).toBe(true)
    window.removeEventListener('keydown', below)
    expect(reached).toBe(false)
    expect(host.querySelector('[data-menu]')).toBeNull()
    expect(document.activeElement).toBe(opener())
  })

  it('hands focus back when an item closes the menu', () => {
    act(() => root.render(<Kebab />))
    open()
    press('End')
    act(() => (document.activeElement as HTMLElement).click())
    expect(document.activeElement).toBe(opener())
  })

  it('leaves the keys of a search field, and an IME composition, alone', () => {
    act(() => root.render(<Kebab search />))
    open()
    const field = host.querySelector('input')!
    field.focus()
    expect(press('ArrowDown', field).defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(field)
    const composing = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true
    })
    act(() => void field.dispatchEvent(composing))
    expect(host.querySelector('[data-menu]')).not.toBeNull()
  })

  it('claims the arrow keys of a menu whose items are all disabled, so the page does not scroll', () => {
    const menu = host.appendChild(document.createElement('div'))
    menu.innerHTML = '<button role="menuitemradio" aria-disabled="true">Opened</button>'
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true })

    expect(roveMenuFocus(menu, event)).toBe(false)
    expect(event.defaultPrevented).toBe(true)
  })
})
