// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useCombobox } from './useCombobox'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const FRUIT = ['Apple', 'Apricot', 'Banana']

function Field({
  onPick,
  disabled,
  keepOpenEmpty
}: {
  onPick: (fruit: string) => void
  disabled?: boolean
  keepOpenEmpty?: boolean
}) {
  const [query, setQuery] = useState('')
  const options = FRUIT.filter((fruit) => fruit.toLowerCase().includes(query.toLowerCase()))
  const box = useCombobox({
    options,
    keyOf: (fruit) => fruit,
    onPick: (fruit) => {
      setQuery('')
      onPick(fruit)
    },
    disabled,
    keepOpenEmpty
  })
  return (
    <>
      <input
        {...box.inputProps}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          box.queryChanged()
        }}
      />
      {box.open && (
        <ul {...box.listProps}>
          {options.map((fruit) => (
            <li key={fruit} {...box.optionProps(fruit)}>
              {fruit}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const input = () => host.querySelector('input')!
const rows = () => [...host.querySelectorAll<HTMLElement>('[role="option"]')]
const highlighted = () => document.getElementById(input().getAttribute('aria-activedescendant') ?? '')?.textContent

function mount(props: Partial<Parameters<typeof Field>[0]> = {}) {
  const onPick = vi.fn()
  act(() => root.render(<Field onPick={onPick} {...props} />))
  return onPick
}

/** Returns whether the key was left for a layer around the field. */
function press(key: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  act(() => void input().dispatchEvent(event))
  return !event.defaultPrevented
}

function type(value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(input(), value)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('opens on focus, wraps the highlight with the arrows and picks it with Enter', () => {
  const onPick = mount()
  expect(input().getAttribute('aria-expanded')).toBe('false')
  expect(input().hasAttribute('aria-controls')).toBe(false)

  act(() => input().focus())
  expect(input().getAttribute('aria-expanded')).toBe('true')
  expect(input().getAttribute('aria-controls')).toBe(host.querySelector('[role="listbox"]')!.id)
  expect(highlighted()).toBe('Apple')
  expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false'])

  press('ArrowUp')
  expect(highlighted()).toBe('Banana')
  press('ArrowDown')
  press('ArrowDown')
  expect(highlighted()).toBe('Apricot')

  expect(press('Enter')).toBe(false)
  expect(onPick).toHaveBeenCalledWith('Apricot')
  expect(rows()).toEqual([])
  expect(document.activeElement).toBe(input())
})

it('puts a new query on its first row and leaves an IME its keys', () => {
  const onPick = mount()
  act(() => input().focus())
  press('ArrowDown')
  type('ap')
  expect(rows().map((row) => row.textContent)).toEqual(['Apple', 'Apricot'])
  expect(highlighted()).toBe('Apple')

  expect(press('Enter', { isComposing: true })).toBe(true)
  expect(onPick).not.toHaveBeenCalled()
})

it('takes Escape only while the list is open, and reopens with an arrow', () => {
  mount()
  act(() => input().focus())
  expect(press('Escape')).toBe(false)
  expect(rows()).toEqual([])
  // The second Escape belongs to the dialog around the field.
  expect(press('Escape')).toBe(true)
  expect(press('Enter')).toBe(true)

  press('ArrowDown')
  expect(highlighted()).toBe('Apple')
  act(() => input().blur())
  expect(rows()).toEqual([])
})

it('picks on a click without taking focus from the field, and follows the pointer', () => {
  const onPick = mount()
  act(() => input().focus())
  const row = rows()[2]!
  act(() => void row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
  expect(highlighted()).toBe('Banana')

  const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
  act(() => void row.dispatchEvent(down))
  expect(down.defaultPrevented).toBe(true)
  act(() => row.click())
  expect(onPick).toHaveBeenCalledWith('Banana')
})

it('stays shut with nothing to offer unless the caller draws an empty row, and while disabled', () => {
  mount()
  type('zzz')
  expect(input().getAttribute('aria-expanded')).toBe('false')
  expect(press('Escape')).toBe(true)

  mount({ keepOpenEmpty: true })
  expect(input().getAttribute('aria-expanded')).toBe('true')
  expect(press('Escape')).toBe(false)

  type('a')
  mount({ disabled: true })
  expect(input().getAttribute('aria-expanded')).toBe('false')
})
