// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AnchoredFlyout } from './AnchoredFlyout'

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('shared AnchoredFlyout', () => {
  it('portals its menu out of a clipping card, places it with Radix, and closes from the backdrop or Escape', () => {
    act(() =>
      root.render(
        <div className="overflow-hidden">
          <AnchoredFlyout
            ariaLabel="Add things"
            trigger={({ open, toggle, menuId }) => (
              <button aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={toggle}>
                Add
              </button>
            )}
          >
            {({ close }) => <button onClick={() => close()}>One action</button>}
          </AnchoredFlyout>
        </div>
      )
    )
    const trigger = host.querySelector('button')!
    const menu = () => document.body.querySelector<HTMLElement>('[data-anchored-flyout]')

    act(() => trigger.click())
    expect(menu()?.getAttribute('role')).toBe('menu')
    expect(menu()?.getAttribute('aria-label')).toBe('Add things')
    expect(trigger.getAttribute('aria-controls')).toBe(menu()?.id)
    expect(host.contains(menu())).toBe(false)
    expect(menu()?.closest<HTMLElement>('[data-radix-popper-content-wrapper]')?.style.position).toBe('fixed')
    // A menu takes focus at its first item.
    expect(document.activeElement?.textContent).toBe('One action')

    // Scrolling the page moves the flyout with its trigger rather than closing it.
    act(() => void host.dispatchEvent(new Event('scroll')))
    expect(menu()).not.toBeNull()

    act(() => document.body.querySelector<HTMLElement>('[data-anchored-flyout-backdrop]')?.click())
    expect(menu()).toBeNull()

    act(() => trigger.click())
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    act(() => void document.activeElement?.dispatchEvent(escape))
    expect(menu()).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('leaves Escape to an IME composing in a field inside it', () => {
    act(() =>
      root.render(
        <AnchoredFlyout
          role="dialog"
          ariaLabel="Pick a model"
          trigger={({ toggle }) => <button onClick={toggle}>Pick</button>}
        >
          {() => <input aria-label="Search" />}
        </AnchoredFlyout>
      )
    )
    act(() => host.querySelector('button')!.click())
    const opened = () => document.body.querySelector<HTMLElement>('[data-anchored-flyout]')
    // A dialog takes focus at its first control.
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Search')
    const composing = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true
    })
    act(() => void document.activeElement?.dispatchEvent(composing))
    expect(opened()).not.toBeNull()
  })

  it('hands focus back to the trigger when its owner closes it on a pick', async () => {
    function Picker() {
      const [open, setOpen] = useState(false)
      return (
        <AnchoredFlyout
          role="dialog"
          ariaLabel="Pick a repository"
          open={open}
          onOpenChange={setOpen}
          trigger={({ toggle }) => <button onClick={toggle}>Pick</button>}
        >
          {() => <button onClick={() => setOpen(false)}>A repository</button>}
        </AnchoredFlyout>
      )
    }
    act(() => root.render(<Picker />))
    const trigger = host.querySelector('button')!
    act(() => trigger.click())
    const row = document.body.querySelector<HTMLElement>('[data-anchored-flyout] button')!
    expect(document.activeElement).toBe(row)

    act(() => row.click())
    expect(document.body.querySelector('[data-anchored-flyout]')).toBeNull()
    // Radix reports the close a tick after the flyout is gone.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    expect(document.activeElement).toBe(trigger)
  })
})
