// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { VoiceInputCard } from './VoiceInputCard'

const onChange = vi.fn(async (_secondsPerHour: number | null) => {})
let host: HTMLDivElement
let root: Root
const render = (over: Partial<Parameters<typeof VoiceInputCard>[0]> = {}) =>
  act(async () =>
    root.render(
      <VoiceInputCard
        orgId="o1"
        secondsPerHour={null}
        defaultSecondsPerHour={14_400}
        isOwner
        onChange={onChange}
        {...over}
      />
    )
  )
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!
const field = () => host.querySelector<HTMLInputElement>('input')
const save = () => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Save')
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), value)
    field()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
const submit = () =>
  act(async () => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  onChange.mockClear()
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

it("is on under the deployment's budget, shows that budget as the empty field's default, and names the field", async () => {
  await render()
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(field()!.value).toBe('')
  expect(field()!.placeholder).toBe('240')
  expect(field()!.labels![0]!.textContent).toBe('Hourly limit')
  expect(save()!.disabled).toBe(true)
})

it('saves typed minutes as seconds, and an emptied field as the default', async () => {
  await render()
  await type('30')
  expect(save()!.disabled).toBe(false)
  await submit()
  expect(onChange).toHaveBeenLastCalledWith(1_800)
  await render({ secondsPerHour: 1_800 })
  expect(field()!.value).toBe('30')
  await type('')
  await submit()
  expect(onChange).toHaveBeenLastCalledWith(null)
})

it('saves nothing it could not store, and says what the field takes', async () => {
  await render()
  await type('0')
  expect(save()!.disabled).toBe(true)
  expect(field()!.getAttribute('aria-invalid')).toBe('true')
  expect(host.textContent).toContain('Enter a whole number of minutes from 1 to 6,000.')
  await submit()
  expect(onChange).not.toHaveBeenCalled()
})

it('turns voice input off as a budget of zero, and hides the limit while it is off', async () => {
  await render()
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(0)
  await render({ secondsPerHour: 0 })
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  expect(field()).toBeNull()
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(null)
})

it('gives back the limit it had when it is turned off and on again on the same page', async () => {
  await render({ secondsPerHour: 600 })
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(0)
  await render({ secondsPerHour: 0 })
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(600)
})

it('does not bring back a limit the owner cleared before turning it off again', async () => {
  await render({ secondsPerHour: 600 })
  await act(async () => toggle().click())
  await render({ secondsPerHour: 0 })
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(600)
  // Back on at ten minutes, the owner clears the field to take the deployment's default.
  await render({ secondsPerHour: 600 })
  await type('')
  await submit()
  expect(onChange).toHaveBeenLastCalledWith(null)
  await render({ secondsPerHour: null })
  await act(async () => toggle().click())
  await render({ secondsPerHour: 0 })
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(null)
})

it('keeps a field that holds no whole number of minutes from saving as the default', async () => {
  await render({ secondsPerHour: 600 })
  for (const typed of ['1e', '-', '1e3']) {
    await type(typed)
    expect(save()!.disabled).toBe(true)
    await submit()
  }
  expect(onChange).not.toHaveBeenCalled()
})

it('turns it on with a budget of its own where the deployment leaves voice input off', async () => {
  await render({ defaultSecondsPerHour: 0 })
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  await act(async () => toggle().click())
  expect(onChange).toHaveBeenLastCalledWith(14_400)
  // With no default to fall back on, the field cannot be emptied.
  await render({ defaultSecondsPerHour: 0, secondsPerHour: 14_400 })
  await type('')
  expect(save()!.disabled).toBe(true)
})

it('shows a member who is not an owner the setting and lets them change nothing', async () => {
  await render({ isOwner: false, secondsPerHour: 600 })
  expect(toggle().disabled).toBe(true)
  expect(field()!.disabled).toBe(true)
  expect(field()!.value).toBe('10')
  expect(save()).toBeUndefined()
})

it('keeps what was typed and says why when the save fails', async () => {
  onChange.mockRejectedValueOnce(new Error('The organization could not be updated.'))
  await render()
  await type('45')
  await submit()
  expect(host.querySelector('[role="alert"]')!.textContent).toBe('The organization could not be updated.')
  expect(field()!.value).toBe('45')
})
