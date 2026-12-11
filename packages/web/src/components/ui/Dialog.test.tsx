// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { AnchoredFlyout } from './AnchoredFlyout'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from './Dialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root
let opener: HTMLButtonElement

const render = (ui: ReactNode) =>
  act(() =>
    root.render(
      <NextIntlClientProvider locale="en" messages={{ Common: { actions: { close: 'Close' } } }}>
        {ui}
      </NextIntlClientProvider>
    )
  )

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!
const key = (target: EventTarget, init: KeyboardEventInit) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })))

beforeEach(() => {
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

describe('Dialog', () => {
  it('is a modal dialog named by its header', () => {
    render(
      <Dialog onClose={() => {}}>
        <DialogHeader>Delete webhook</DialogHeader>
        <DialogBody>body</DialogBody>
      </Dialog>
    )
    expect(dialog().getAttribute('aria-modal')).toBe('true')
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)?.textContent).toBe('Delete webhook')
    expect(dialog().querySelector('.iconbtn')?.getAttribute('aria-label')).toBe('Close')
  })

  it('is named by a hand-written head, following it when a step replaces the head', async () => {
    const head = (title: string) => (
      <Dialog onClose={() => {}}>
        <div className="modalhead" key={title}>
          <button aria-label="Back" />
          <span>{title}</span>
          <button aria-label="Close" />
        </div>
      </Dialog>
    )
    const name = () => document.getElementById(dialog().getAttribute('aria-labelledby')!)?.textContent
    render(head('Edit agent'))
    expect(name()).toBe('Edit agent')
    render(head('Add repository'))
    await act(() => new Promise((resolve) => setTimeout(resolve)))
    expect(name()).toBe('Add repository')
  })

  it('names a hand-written head by its title alone, not its avatar or subtitle', () => {
    const name = () => document.getElementById(dialog().getAttribute('aria-labelledby')!)?.textContent
    render(
      <Dialog onClose={() => {}} key="avatar">
        <div className="modalhead">
          <span className="flex-none">D</span>
          <span className="flex-1">Edit organization</span>
          <button aria-label="Close" />
        </div>
      </Dialog>
    )
    expect(name()).toBe('Edit organization')
    render(
      <Dialog onClose={() => {}} key="subtitle">
        <div className="modalhead">
          <div className="flex-1">
            <div>
              Edit <span>cloud-1</span>
            </div>
            <div>Workspace and repository access</div>
          </div>
        </div>
      </Dialog>
    )
    expect(name()).toBe('Edit cloud-1')
    render(
      <Dialog onClose={() => {}} key="bare">
        <div className="modalhead">Tools</div>
      </Dialog>
    )
    expect(name()).toBe('Tools')
  })

  it('hands focus back to the opener that is still there after one step replaced another', async () => {
    const step = (name: string) => (
      <Dialog onClose={() => {}} key={name}>
        <button autoFocus>{name}</button>
      </Dialog>
    )
    // Each step settles before the next, as it does between clicks: the replaced dialog's own hand-back has already run.
    for (const ui of [step('workspace'), step('repository'), step('workspace again'), null]) {
      render(ui)
      await act(() => new Promise((resolve) => setTimeout(resolve)))
    }
    expect(document.activeElement).toBe(opener)
  })

  it('takes focus on open, on the dialog rather than its first button, and hands it back on close', async () => {
    render(
      <Dialog onClose={() => {}}>
        <DialogFooter>
          <button>Delete</button>
        </DialogFooter>
      </Dialog>
    )
    expect(document.activeElement).toBe(dialog())
    render(null)
    // FocusScope hands focus back on the next macrotask.
    await act(() => new Promise((resolve) => setTimeout(resolve)))
    expect(document.activeElement).toBe(opener)
  })

  it('leaves focus on a child that asked for it, and still hands it back to the opener', async () => {
    render(
      <Dialog onClose={() => {}}>
        <input autoFocus />
      </Dialog>
    )
    expect(document.activeElement?.tagName).toBe('INPUT')
    // Stray focus comes back to that child even though nothing inside has been focused since it opened.
    act(() => opener.focus())
    expect(document.activeElement?.tagName).toBe('INPUT')
    render(null)
    await act(() => new Promise((resolve) => setTimeout(resolve)))
    expect(document.activeElement).toBe(opener)
  })

  it('keeps Tab and stray focus inside', () => {
    render(
      <Dialog onClose={() => {}}>
        <button>first</button>
        <button>last</button>
      </Dialog>
    )
    const [first, last] = Array.from(dialog().querySelectorAll('button'))
    last!.focus()
    key(last!, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    key(first!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    act(() => opener.focus())
    expect(dialog().contains(document.activeElement)).toBe(true)
  })

  it('closes on Escape and from the header, unless busy', () => {
    const onClose = vi.fn()
    render(
      <Dialog onClose={onClose}>
        <DialogHeader>Title</DialogHeader>
      </Dialog>
    )
    key(window, { key: 'Escape' })
    act(() => dialog().querySelector<HTMLButtonElement>('.iconbtn')!.click())
    expect(onClose).toHaveBeenCalledTimes(2)

    render(
      <Dialog onClose={onClose} busy>
        <DialogHeader>Title</DialogHeader>
      </Dialog>
    )
    key(window, { key: 'Escape' })
    expect(dialog().querySelector<HTMLButtonElement>('.iconbtn')!.disabled).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('lets a header close its own way, and still disables that while the dialog is busy', () => {
    const onClose = vi.fn()
    const onHeaderClose = vi.fn()
    render(
      <Dialog onClose={onClose}>
        <DialogHeader onClose={onHeaderClose}>Title</DialogHeader>
      </Dialog>
    )
    act(() => dialog().querySelector<HTMLButtonElement>('.iconbtn')!.click())
    expect(onHeaderClose).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    render(
      <Dialog onClose={onClose} busy>
        <DialogHeader onClose={onHeaderClose}>Title</DialogHeader>
      </Dialog>
    )
    expect(dialog().querySelector<HTMLButtonElement>('.iconbtn')!.disabled).toBe(true)
  })

  it('draws a toned tile for an icon name and places a leading node as it is, naming the dialog by the title either way', () => {
    render(
      <Dialog onClose={() => {}}>
        <DialogHeader icon="trash" tone="brand">
          Add agent
        </DialogHeader>
      </Dialog>
    )
    const tile = dialog().querySelector('.modalhead > span')!
    expect(tile.className).toContain('bg-(--brand-soft)')
    expect(tile.querySelector('svg')).not.toBeNull()

    render(
      <Dialog onClose={() => {}}>
        <DialogHeader leading={<img alt="Example org" data-mark />}>Edit organization</DialogHeader>
      </Dialog>
    )
    expect(dialog().querySelector('.modalhead > [data-mark]')).not.toBeNull()
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)?.textContent).toBe('Edit organization')
  })

  it('closes on a backdrop click only when asked to', () => {
    const onClose = vi.fn()
    const clickBackdrop = () =>
      act(() => {
        const scrim = document.querySelector<HTMLElement>('.scrim')!
        scrim.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
        scrim.click()
      })
    render(<Dialog onClose={onClose}>body</Dialog>)
    clickBackdrop()
    expect(onClose).not.toHaveBeenCalled()
    render(
      <Dialog onClose={onClose} dismissOnBackdrop>
        <button>inside</button>
      </Dialog>
    )
    // A keyboard-activated button clicks with no press before it.
    act(() => dialog().querySelector('button')!.click())
    expect(onClose).not.toHaveBeenCalled()
    clickBackdrop()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('gives a dialog opened from inside another the focus, the Tab loop and Escape, then hands focus back to the lower one', async () => {
    const lowerClose = vi.fn()
    const upperClose = vi.fn()
    const nested = (confirming: boolean) => (
      <Dialog onClose={lowerClose} ariaLabel="lower">
        <button>save</button>
        {confirming && (
          <Dialog onClose={upperClose} ariaLabel="upper">
            <button>cancel</button>
            <button>confirm</button>
          </Dialog>
        )}
      </Dialog>
    )
    render(nested(false))
    const save = dialog().querySelector('button')!
    act(() => save.focus())
    render(nested(true))

    const upper = document.querySelector<HTMLElement>('[aria-label="upper"]')!
    expect(document.activeElement).toBe(upper)
    const [cancel, confirm] = Array.from(upper.querySelectorAll('button'))
    act(() => confirm!.focus())
    key(confirm!, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
    act(() => save.focus())
    expect(upper.contains(document.activeElement)).toBe(true)

    key(window, { key: 'Escape' })
    expect(upperClose).toHaveBeenCalledTimes(1)
    expect(lowerClose).not.toHaveBeenCalled()

    render(nested(false))
    await act(() => new Promise((resolve) => setTimeout(resolve)))
    expect(document.activeElement).toBe(save)
  })

  it('hosts a flyout opened inside it, so the focus trap does not pull focus back out', () => {
    render(
      <Dialog onClose={() => {}}>
        <AnchoredFlyout ariaLabel="Options" trigger={({ toggle }) => <button onClick={toggle}>open</button>}>
          {() => <button>option</button>}
        </AnchoredFlyout>
      </Dialog>
    )
    act(() => dialog().querySelector('button')!.click())
    const flyout = document.querySelector<HTMLElement>('[data-anchored-flyout]')!
    expect(dialog().contains(flyout)).toBe(true)
    act(() => flyout.querySelector('button')!.focus())
    expect(document.activeElement?.textContent).toBe('option')
  })

  it('leaves Escape to an open flyout even where the flyout cannot prevent the event', () => {
    const onClose = vi.fn()
    render(
      <Dialog onClose={onClose}>
        <AnchoredFlyout ariaLabel="Options" trigger={({ toggle }) => <button onClick={toggle}>open</button>}>
          {() => <button>option</button>}
        </AnchoredFlyout>
      </Dialog>
    )
    const trigger = dialog().querySelector('button')!
    act(() => trigger.click())
    // Not cancelable, as inside a passive listener: only stopping the event keeps it from the dialog.
    key(trigger, { key: 'Escape', cancelable: false })
    expect(document.querySelector('[data-anchored-flyout]')).toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    key(trigger, { key: 'Escape', cancelable: false })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
