// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId } from '@/lib/api'

const mocks = vi.hoisted(() => ({ role: 'owner' }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: mocks.role, orgPath: (path: string) => path })
}))

import { HandbookLearning } from './HandbookLearning'

let host: HTMLDivElement
let root: Root
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** The route: GET answers the state, PUT sets it (or fails). */
function stub(enabled: boolean, putStatus = 200) {
  let on = enabled
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      if (putStatus !== 200) return json({ message: 'the Handbook is unavailable' }, putStatus)
      on = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled
    }
    return json({ enabled: on, changedAt: null, changedByUserId: null })
  })
  vi.stubGlobal('fetch', fetchMock)
  return () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([, init]) => init!.body)
}
async function render() {
  await act(async () =>
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <HandbookLearning />
      </SWRConfig>
    )
  )
  await settleUntil(() => host.querySelector('[data-handbook-learning]') !== null)
}
async function settleUntil(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    if (done()) return
  }
  throw new Error('view did not settle')
}
const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!
const confirm = () =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Turn on')!

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setApiOrgId('org-test')
  mocks.role = 'owner'
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setApiOrgId(null)
  vi.unstubAllGlobals()
})

describe('the Handbook learning switch', () => {
  it('turns on only after a confirmation that says what it does', async () => {
    const puts = stub(false)
    await render()
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    await act(async () => toggle().click())
    expect(puts()).toEqual([])
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain(
      'Every agent in this organization will send single sentences from members-only public channels'
    )
    await act(async () => confirm().click())
    await settleUntil(() => toggle().getAttribute('aria-checked') === 'true')
    expect(puts()).toEqual(['{"enabled":true}'])
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('turns off at once', async () => {
    const puts = stub(true)
    await render()
    await act(async () => toggle().click())
    await settleUntil(() => toggle().getAttribute('aria-checked') === 'false')
    expect(puts()).toEqual(['{"enabled":false}'])
  })

  it('keeps its state and says so when the change fails', async () => {
    stub(true, 503)
    await render()
    await act(async () => toggle().click())
    await settleUntil(() => host.querySelector('[role="alert"]') !== null)
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('the Handbook is unavailable')
    expect(toggle().getAttribute('aria-checked')).toBe('true')
  })

  it('shows any other member the state without a control', async () => {
    mocks.role = 'collaborator'
    stub(true)
    await render()
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('[data-learning-state]')!.textContent).toBe('On')
  })
})
