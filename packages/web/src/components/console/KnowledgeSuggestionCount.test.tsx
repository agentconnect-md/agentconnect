// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId } from '@/lib/api'

const mocks = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'collaborator' }))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: mocks.role })
}))

import { KnowledgeSuggestionCount } from './KnowledgeSuggestionCount'

let host: HTMLDivElement
let root: Root

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

async function render() {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <KnowledgeSuggestionCount />
      </SWRConfig>
    )
  })
}

async function settle() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}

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

describe('KnowledgeSuggestionCount', () => {
  it('counts the pending suggestions an owner has to review', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => json([{ id: 'a' }, { id: 'b' }]))
    vi.stubGlobal('fetch', fetchMock)
    await render()
    await settle()

    const badge = host.querySelector('span')
    expect(badge?.textContent).toBe('2')
    expect(badge?.getAttribute('aria-label')).toBe('2 suggestions waiting for review')
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/knowledge-suggestions?state=pending')
  })

  it('shows nothing when no suggestion is pending', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json([]))
    )
    await render()
    await settle()

    expect(host.textContent).toBe('')
  })

  it('neither counts nor asks for a member who cannot review', async () => {
    mocks.role = 'collaborator'
    const fetchMock = vi.fn(async () => json([{ id: 'a' }]))
    vi.stubGlobal('fetch', fetchMock)
    await render()
    await settle()

    expect(host.textContent).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
