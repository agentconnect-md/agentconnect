// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { enterMenu, roveMenuFocus } from './menu-keys'

let menu: HTMLDivElement

const MENU = `
  <button>Edit</button>
  <button role="menuitemradio" disabled>Restart</button>
  <button role="menuitem" aria-disabled="true">Archive</button>
  <a href="/logs" role="menuitemradio" aria-checked="false">Logs</a>
  <button>Delete</button>
`

const focused = () => document.activeElement?.textContent
const press = (key: string, target: EventTarget = document.activeElement ?? document) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  Object.defineProperty(event, 'target', { value: target })
  roveMenuFocus(menu, event)
  return event
}

beforeEach(() => {
  menu = document.body.appendChild(document.createElement('div'))
  menu.innerHTML = MENU
})

afterEach(() => menu.remove())

describe('menu keys', () => {
  it('enters at the first control and roves past disabled items, wrapping at both ends', () => {
    enterMenu(menu)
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
    menu.querySelector('a')!.setAttribute('aria-checked', 'true')
    enterMenu(menu)
    expect(focused()).toBe('Logs')
  })

  it('leaves the keys of a search field alone', () => {
    const field = menu.insertBefore(document.createElement('input'), menu.firstChild)
    field.focus()
    expect(press('ArrowDown', field).defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(field)
  })

  it('claims the arrow keys of a menu whose items are all disabled, so the page does not scroll', () => {
    menu.innerHTML = '<button role="menuitemradio" aria-disabled="true">Opened</button>'
    const event = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true })
    expect(roveMenuFocus(menu, event)).toBe(false)
    expect(event.defaultPrevented).toBe(true)
  })
})
