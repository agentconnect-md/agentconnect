// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EditableTitle, type TitleRename } from './EditableTitle'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

function render(value: string, rename?: TitleRename) {
  act(() => root.render(<EditableTitle value={value} {...(rename ? { rename } : {})} />))
}
const input = () => container.querySelector('input')
const pencil = () => container.querySelector<HTMLButtonElement>('button[aria-label="Rename"]')
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text)
    input()!.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function press(key: string) {
  await act(async () => {
    input()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  })
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('EditableTitle', () => {
  it('shows the title alone to a viewer who may not rename it', () => {
    render('Weekly sync')
    expect(container.querySelector('h1')?.textContent).toBe('Weekly sync')
    expect(pencil()).toBeNull()
    act(() => container.querySelector('h1')!.click())
    expect(input()).toBeNull()
  })

  it('saves the trimmed title on Enter', async () => {
    const onSave = vi.fn(async () => undefined)
    render('Weekly sync', { onSave, maxLength: 200 })
    act(() => pencil()!.click())
    expect(input()?.value).toBe('Weekly sync')
    expect(input()?.maxLength).toBe(200)
    await type('  Planning  ')
    await press('Enter')
    expect(onSave).toHaveBeenCalledWith('Planning')
    expect(input()).toBeNull()
  })

  it('opens from the title too, and Escape leaves it unchanged', async () => {
    const onSave = vi.fn(async () => undefined)
    render('Weekly sync', { onSave, maxLength: 200 })
    act(() => container.querySelector('h1')!.click())
    await type('Planning')
    await press('Escape')
    expect(input()).toBeNull()
    expect(onSave).not.toHaveBeenCalled()
    expect(container.querySelector('h1')?.textContent).toBe('Weekly sync')
  })

  it('reads an empty title as a cancel unless clearing is allowed', async () => {
    const onSave = vi.fn(async () => undefined)
    render('Weekly sync', { onSave, maxLength: 200 })
    act(() => pencil()!.click())
    await type('   ')
    await press('Enter')
    expect(onSave).not.toHaveBeenCalled()
    render('Weekly sync', { onSave, maxLength: 200, allowEmpty: true })
    act(() => pencil()!.click())
    await type('')
    await press('Enter')
    expect(onSave).toHaveBeenCalledWith('')
  })

  it('keeps the input open with the refusal when saving fails', async () => {
    const onSave = vi.fn(async () => {
      throw new Error('nope')
    })
    render('Weekly sync', { onSave, maxLength: 200, refusal: () => 'Only editors can rename this.' })
    act(() => pencil()!.click())
    await type('Planning')
    await press('Enter')
    expect(input()?.getAttribute('aria-invalid')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Only editors can rename this.')
  })
})
