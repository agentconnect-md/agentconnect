// @vitest-environment happy-dom

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Field } from './Field'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement
let root: Root

const render = (ui: ReactNode) => act(async () => root.render(ui))
const input = () => host.querySelector('input')!
const described = () =>
  (input().getAttribute('aria-describedby') ?? '')
    .split(' ')
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent)

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('Field', () => {
  it('names the control by its label alone and describes it with the hint', async () => {
    await render(
      <Field label="Slug" hint="Lowercase letters only">
        {(control) => <input {...control} />}
      </Field>
    )
    expect(Array.from(input().labels ?? []).map((label) => label.textContent)).toEqual(['Slug'])
    expect(described()).toEqual(['Lowercase letters only'])
    expect(input().hasAttribute('aria-invalid')).toBe(false)
  })

  it('describes the control with hint and error and marks it invalid', async () => {
    await render(
      <Field label="Slug" hint="Lowercase letters only" error="Already taken">
        {(control) => <input {...control} />}
      </Field>
    )
    expect(described()).toEqual(['Lowercase letters only', 'Already taken'])
    expect(input().getAttribute('aria-invalid')).toBe('true')
  })

  it('leaves a bare field undescribed and takes a given id', async () => {
    await render(
      <Field label="Name" id="custom">
        {(control) => <input {...control} />}
      </Field>
    )
    expect(input().id).toBe('custom')
    expect(input().labels?.[0]?.textContent).toBe('Name')
    expect(input().hasAttribute('aria-describedby')).toBe(false)
  })

  it('captions a group with a span so a click on it presses nothing', async () => {
    await render(
      <Field label="Mode" className="min-w-0">
        <button type="button">A</button>
      </Field>
    )
    expect(host.querySelector('label')).toBeNull()
    expect(host.querySelector('.fld.min-w-0 > span.fldlbl')?.textContent).toBe('Mode')
  })
})
