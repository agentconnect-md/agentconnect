// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import { Dialog, DialogBody, DialogHeader } from './Dialog'
import { Select, type SelectOption } from './Select'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

const OPTIONS: SelectOption[] = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta', disabled: true },
  { value: 'c', label: 'Gamma', group: 'more' },
  { value: 'd', label: 'Delta', group: 'more' }
]

const render = (ui: ReactNode) =>
  act(async () =>
    root.render(
      <NextIntlClientProvider locale="en" messages={{ Common: { actions: { close: 'Close' } } }}>
        {ui}
      </NextIntlClientProvider>
    )
  )

function select(props: Partial<Parameters<typeof Select>[0]> = {}) {
  return (
    <Select
      ariaLabel="Letter"
      value="a"
      options={OPTIONS}
      onChange={() => {}}
      trigger={(trigger) => (
        <button {...trigger} data-trigger>
          pick
        </button>
      )}
      renderOption={(option) => option.label}
      groupHeader={(group) => <div data-group>{group}</div>}
      emptyText="No matches"
      {...props}
    />
  )
}

const trigger = () => document.querySelector<HTMLButtonElement>('[data-trigger]')!
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const active = () => {
  const holder = document.querySelector('[aria-activedescendant]')
  return document.getElementById(holder?.getAttribute('aria-activedescendant') ?? '')?.textContent ?? null
}
const press = (key: string) =>
  act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })
const type = (text: string) =>
  act(async () => {
    const input = document.querySelector<HTMLInputElement>('input')!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

describe('Select', () => {
  it('opens from the keyboard on the current option, moves past disabled ones, and picks with Enter', async () => {
    const onChange = vi.fn()
    await render(select({ onChange }))
    trigger().focus()
    await press('ArrowDown')
    expect(trigger().getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement?.getAttribute('role')).toBe('listbox')
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Letter')
    expect(options().map((o) => [o.textContent, o.getAttribute('aria-selected')])).toEqual([
      ['Alpha', 'true'],
      ['Beta', 'false'],
      ['Gamma', 'false'],
      ['Delta', 'false']
    ])
    expect(active()).toBe('Alpha')
    await press('ArrowDown')
    expect(active()).toBe('Gamma')
    await press('End')
    expect(active()).toBe('Delta')
    await press('ArrowDown')
    expect(active()).toBe('Alpha')
    await press('ArrowUp')
    expect(active()).toBe('Delta')
    await press('Enter')
    expect(onChange).toHaveBeenCalledWith('d')
    expect(options()).toHaveLength(0)
    expect(document.activeElement).toBe(trigger())
  })

  it('does not pick a disabled option on click', async () => {
    const onChange = vi.fn()
    await render(select({ onChange }))
    await act(async () => trigger().click())
    await act(async () => options()[1]!.click())
    expect(onChange).not.toHaveBeenCalled()
    await act(async () => options()[2]!.click())
    expect(onChange).toHaveBeenCalledWith('c')
  })

  it('filters as you type, keeps the arrows on what is left, and says when nothing matches', async () => {
    const onChange = vi.fn()
    await render(select({ onChange, searchable: true, searchPlaceholder: 'Search letters' }))
    await act(async () => trigger().click())
    const input = document.querySelector<HTMLInputElement>('input')!
    expect(document.activeElement).toBe(input)
    expect(input.getAttribute('aria-label')).toBe('Letter')
    expect(document.querySelectorAll('[data-group]')).toHaveLength(1)
    await type('ta')
    expect(options().map((o) => o.textContent)).toEqual(['Beta', 'Delta'])
    // Beta is disabled, so the first choice the arrows can land on is Delta.
    expect(active()).toBe('Delta')
    await press('Enter')
    expect(onChange).toHaveBeenCalledWith('d')

    await act(async () => trigger().click())
    await type('alp')
    expect(document.querySelectorAll('[data-group]')).toHaveLength(0)
    await type('zzz')
    expect(options()).toHaveLength(0)
    expect(document.body.textContent).toContain('No matches')
  })

  it('leaves Space and Home to the search box', async () => {
    const onChange = vi.fn()
    await render(select({ onChange, searchable: true }))
    await act(async () => trigger().click())
    await press(' ')
    await press('End')
    expect(onChange).not.toHaveBeenCalled()
    expect(active()).toBe('Alpha')
  })

  it('closes on Escape or Tab without closing the dialog it sits in, and hands focus back', async () => {
    const onClose = vi.fn()
    const onChange = vi.fn()
    await render(
      <Dialog onClose={onClose}>
        <DialogHeader>Host</DialogHeader>
        <DialogBody>{select({ onChange })}</DialogBody>
      </Dialog>
    )
    await act(async () => trigger().click())
    // The list sits inside the dialog node, where the focus trap lets it hold focus.
    expect(options()[0]!.closest('[role="dialog"]')).not.toBeNull()
    await press('Escape')
    expect(options()).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger())

    await act(async () => trigger().click())
    await press('Tab')
    expect(options()).toHaveLength(0)
    expect(document.activeElement).toBe(trigger())
    expect(onChange).not.toHaveBeenCalled()
  })
})
