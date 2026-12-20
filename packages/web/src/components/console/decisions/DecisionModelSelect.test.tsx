// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { DecisionModelSelect } from './DecisionModelSelect'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let container: HTMLDivElement
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function render(model: string) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      <DecisionModelSelect
        providerId="openrouter"
        model={model}
        questionType="choice"
        providers={[]}
        disabled={false}
        onChange={() => {}}
      />
    )
  )
}

it('says when a saved model is no longer listed by its provider', async () => {
  await render('liquid/d1.2')
  expect(container.textContent).toContain('no longer lists this model')
  expect(container.textContent).toContain('liquid/d1.2')
})

it('says nothing for a listed model', async () => {
  await render('typesafe/jev-1.16')
  expect(container.textContent).not.toContain('no longer lists this model')
})
