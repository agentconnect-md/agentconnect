// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { DecisionModelResult } from './DecisionModelResult'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
let root: Root
let container: HTMLDivElement
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function render(status: 'unavailable' | 'answered', text: string) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () =>
    root.render(
      <DecisionModelResult
        question={null}
        answer={null}
        summary={null}
        matchedKeys={[]}
        matched={false}
        requestedModel="jev-1.13.0"
        actualModel={null}
        latencyMs={null}
        usage={null}
        status={status}
        expired={false}
        rawRequest={null}
        rawResponse={{ text, truncated: false }}
      />
    )
  )
}

it("shows the provider's own error message under an unavailable result", async () => {
  await render('unavailable', '{"error":{"message":"Model typesafe/jev-1.13.0 does not exist","code":400}}')
  expect(container.querySelector('[data-testid="provider-error"]')?.textContent).toContain(
    'Model typesafe/jev-1.13.0 does not exist'
  )
})

it('shows no provider error when the body has no message', async () => {
  await render('unavailable', 'upstream failed')
  expect(container.querySelector('[data-testid="provider-error"]')).toBeNull()
})
