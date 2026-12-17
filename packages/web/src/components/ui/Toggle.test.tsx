// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Toggle } from './Toggle'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function Example({ onChange, disabled }: { onChange: (next: boolean) => void; disabled?: boolean }) {
  const [checked, setChecked] = useState(false)
  return (
    <Toggle
      checked={checked}
      disabled={disabled}
      ariaLabel="Notifications"
      size="sm"
      onChange={(next) => {
        onChange(next)
        setChecked(next)
      }}
    />
  )
}

function mount(props: Parameters<typeof Example>[0]) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  act(() => root.render(<Example {...props} />))
  return { button: host.querySelector<HTMLButtonElement>('[role="switch"]')!, root }
}

it('is a named switch that reports and draws the next value', () => {
  const onChange = vi.fn()
  const { button, root } = mount({ onChange })
  expect(button.type).toBe('button')
  expect(button.getAttribute('aria-label')).toBe('Notifications')
  expect(button.getAttribute('aria-checked')).toBe('false')
  expect(button.className).toBe('dstoggle sm')
  expect(button.querySelector('.dstoggle-knob')).not.toBeNull()

  act(() => button.click())
  expect(onChange).toHaveBeenLastCalledWith(true)
  expect(button.getAttribute('aria-checked')).toBe('true')
  expect(button.className).toBe('dstoggle sm on')

  act(() => button.click())
  expect(onChange).toHaveBeenLastCalledWith(false)
  act(() => root.unmount())
})

it('ignores clicks while disabled', () => {
  const onChange = vi.fn()
  const { button, root } = mount({ onChange, disabled: true })
  expect(button.disabled).toBe(true)
  act(() => button.click())
  expect(onChange).not.toHaveBeenCalled()
  expect(button.getAttribute('aria-checked')).toBe('false')
  act(() => root.unmount())
})
