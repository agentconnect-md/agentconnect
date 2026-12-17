// @vitest-environment happy-dom

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ToggleGroup, ToggleItem } from './ToggleGroup'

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

const items = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
const key = (target: Element, k: string) =>
  act(() => void target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })))
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)))

function Chips({ onChange }: { onChange: (value: string[]) => void }) {
  const [value, setValue] = useState(['slack'])
  return (
    <ToggleGroup
      type="multiple"
      aria-label="Platforms"
      value={value}
      onValueChange={(next) => {
        onChange(next)
        setValue(next)
      }}
    >
      <ToggleItem value="slack">Slack</ToggleItem>
      <ToggleItem value="discord">Discord</ToggleItem>
    </ToggleGroup>
  )
}

function Choice({ onChange }: { onChange: (value: string) => void }) {
  const [value, setValue] = useState('desktop')
  return (
    <ToggleGroup
      type="single"
      aria-label="View"
      value={value}
      onValueChange={(next) => {
        onChange(next)
        setValue(next)
      }}
    >
      <ToggleItem value="desktop">Desktop</ToggleItem>
      <ToggleItem value="browser">Browser</ToggleItem>
    </ToggleGroup>
  )
}

it('presses chips on and off together, with one tab stop and arrows between them', async () => {
  const onChange = vi.fn()
  act(() => root.render(<Chips onChange={onChange} />))
  expect(host.firstElementChild?.getAttribute('aria-label')).toBe('Platforms')
  expect(items().map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false'])
  // One tab stop: the group takes it and hands focus to an item.
  expect((host.firstElementChild as HTMLElement).tabIndex).toBe(0)
  expect(items().map((b) => b.tabIndex)).toEqual([-1, -1])
  act(() => items()[1]!.click())
  expect(onChange).toHaveBeenLastCalledWith(['slack', 'discord'])
  act(() => items()[0]!.click())
  expect(onChange).toHaveBeenLastCalledWith(['discord'])
  items()[1]!.focus()
  key(items()[1]!, 'ArrowLeft')
  await settle()
  expect(document.activeElement).toBe(items()[0])
})

it('keeps a single choice chosen when its item is pressed again', () => {
  const onChange = vi.fn()
  act(() => root.render(<Choice onChange={onChange} />))
  expect(host.firstElementChild?.getAttribute('role')).toBe('radiogroup')
  expect(items().map((b) => [b.getAttribute('role'), b.getAttribute('aria-checked')])).toEqual([
    ['radio', 'true'],
    ['radio', 'false']
  ])
  act(() => items()[0]!.click())
  expect(onChange).not.toHaveBeenCalled()
  expect(items()[0]!.getAttribute('aria-checked')).toBe('true')
  act(() => items()[1]!.click())
  expect(onChange).toHaveBeenCalledWith('browser')
})

it('requires a single group to be controlled', () => {
  // @ts-expect-error a single group needs `value`: Radix would clear an uncontrolled choice.
  void (<ToggleGroup type="single" aria-label="View" defaultValue="desktop" />)
  // @ts-expect-error a single group needs `value` even with no `defaultValue`.
  void (<ToggleGroup type="single" aria-label="View" />)
  void (<ToggleGroup type="multiple" aria-label="Platforms" defaultValue={['slack']} />)
})
