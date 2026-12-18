// @vitest-environment happy-dom

import { act, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { Dialog, DialogHeader } from './Dialog'
import { DropdownMenu, MenuItem, MenuRadioGroup, MenuRadioItem, MenuSub } from './DropdownMenu'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

const render = (ui: ReactNode) =>
  act(() =>
    root.render(
      <NextIntlClientProvider locale="en" messages={{ Common: { actions: { close: 'Close' } } }}>
        {ui}
      </NextIntlClientProvider>
    )
  )

const trigger = () => document.querySelector<HTMLButtonElement>('[data-trigger]')!
const menu = () => document.querySelector<HTMLElement>('[role="menu"]')
const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]'))
const key = (target: EventTarget, init: KeyboardEventInit) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })))
const click = (el: HTMLElement) => act(() => el.click())
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const Actions = ({ onRename, onDelete }: { onRename: () => void; onDelete: () => void }) => (
  <DropdownMenu
    ariaLabel="Actions"
    trigger={
      <button type="button" data-trigger="">
        More
      </button>
    }
  >
    <MenuItem onSelect={onRename}>Rename</MenuItem>
    <MenuItem danger onSelect={onDelete}>
      Delete
    </MenuItem>
  </DropdownMenu>
)

describe('DropdownMenu', () => {
  it('opens from a click that sends no pointerdown, names its menu and wires the trigger', () => {
    render(<Actions onRename={() => {}} onDelete={() => {}} />)
    expect(trigger().getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger().getAttribute('aria-expanded')).toBe('false')
    click(trigger())
    expect(menu()?.getAttribute('aria-label')).toBe('Actions')
    expect(menu()?.getAttribute('aria-labelledby')).toBeNull()
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(trigger().getAttribute('aria-controls')).toBe(menu()!.id)
    expect(items().map((item) => [item.tagName, item.getAttribute('role'), item.className])).toEqual([
      ['BUTTON', 'menuitem', 'dmi outline-none data-[highlighted]:bg-(--surface-hover)'],
      ['BUTTON', 'menuitem', 'dmi danger outline-none data-[highlighted]:bg-(--status-error-soft)']
    ])
    click(trigger())
    expect(menu()).toBeNull()
  })

  it('runs the chosen item and closes', () => {
    const onDelete = vi.fn()
    render(<Actions onRename={() => {}} onDelete={onDelete} />)
    click(trigger())
    click(items()[1]!)
    expect(onDelete).toHaveBeenCalledOnce()
    expect(menu()).toBeNull()
  })

  it('opens from the keyboard on the first item and roves with the arrows', async () => {
    render(<Actions onRename={() => {}} onDelete={() => {}} />)
    trigger().focus()
    key(trigger(), { key: 'ArrowDown' })
    await settle()
    expect(document.activeElement).toBe(items()[0])
    key(document.activeElement!, { key: 'ArrowDown' })
    await settle()
    expect(document.activeElement).toBe(items()[1])
  })

  it('takes Escape inside a dialog, closes only itself and hands focus back to its trigger', async () => {
    const onClose = vi.fn()
    render(
      <Dialog onClose={onClose}>
        <DialogHeader>Edit</DialogHeader>
        <Actions onRename={() => {}} onDelete={() => {}} />
      </Dialog>
    )
    trigger().focus()
    key(trigger(), { key: 'Enter' })
    await settle()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.contains(menu())).toBe(true)
    key(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(menu()).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger())
    key(document.activeElement!, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('checks the radio item that matches the value', () => {
    const onValueChange = vi.fn()
    render(
      <DropdownMenu trigger={<button data-trigger="">Language</button>}>
        <MenuRadioGroup value="en" onValueChange={onValueChange}>
          <MenuRadioItem value="en">English</MenuRadioItem>
          <MenuRadioItem value="zh">中文</MenuRadioItem>
        </MenuRadioGroup>
      </DropdownMenu>
    )
    click(trigger())
    expect(items().map((item) => [item.getAttribute('role'), item.getAttribute('aria-checked')])).toEqual([
      ['menuitemradio', 'true'],
      ['menuitemradio', 'false']
    ])
    click(items()[1]!)
    expect(onValueChange).toHaveBeenCalledWith('zh')
  })

  it('opens a submenu from its row with ArrowRight', async () => {
    render(
      <DropdownMenu trigger={<button data-trigger="">Settings</button>}>
        <MenuSub label="Theme" ariaLabel="Theme">
          <MenuItem>Dark</MenuItem>
        </MenuSub>
      </DropdownMenu>
    )
    trigger().focus()
    key(trigger(), { key: 'ArrowDown' })
    await settle()
    const row = items()[0]!
    expect(row.getAttribute('aria-haspopup')).toBe('menu')
    key(row, { key: 'ArrowRight' })
    await settle()
    expect(document.querySelector('[role="menu"][aria-label="Theme"]')?.textContent).toBe('Dark')
  })
})

describe('DropdownMenu opening a dialog', () => {
  it('leaves focus in the dialog, and the dialog hands it back to the menu trigger', async () => {
    function Page() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <DropdownMenu trigger={<button data-trigger="">More</button>}>
            <MenuItem onSelect={() => setOpen(true)}>Delete</MenuItem>
          </DropdownMenu>
          {open && (
            <Dialog onClose={() => setOpen(false)}>
              <DialogHeader>Delete?</DialogHeader>
            </Dialog>
          )}
        </>
      )
    }
    render(<Page />)
    trigger().focus()
    key(trigger(), { key: 'Enter' })
    await settle()
    key(document.activeElement!, { key: 'Enter' })
    await settle()
    const dialog = document.querySelector('[role="dialog"]')!
    expect(menu()).toBeNull()
    expect(dialog.contains(document.activeElement)).toBe(true)
    key(document.activeElement!, { key: 'Escape' })
    await settle()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })
})

describe('DropdownMenu backdrop', () => {
  it('takes the press that closes it, so a touch outside reaches nothing under it', () => {
    const behind = vi.fn()
    render(
      <div onClick={behind}>
        <Actions onRename={() => {}} onDelete={() => {}} />
      </div>
    )
    click(trigger())
    behind.mockClear()
    const backdrop = document.querySelector<HTMLElement>('[data-menu-backdrop]')!
    // A fixed layer over the page, under the menu.
    expect(backdrop.className).toContain('fixed inset-0')
    click(backdrop)
    expect(menu()).toBeNull()
    expect(behind).not.toHaveBeenCalled()
  })
})
