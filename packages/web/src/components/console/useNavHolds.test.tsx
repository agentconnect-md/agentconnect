// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ listNotes: vi.fn() }))

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-a' } }) }))
vi.mock('@/lib/api', () => ({ listNotes: mocks.listNotes }))

import { useNavHolds } from './useNavHolds'

let host: HTMLDivElement
let root: Root

function Probe() {
  return <span data-notes={String(useNavHolds().notes)} />
}

async function render() {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <Probe />
      </SWRConfig>
    )
  })
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
  return host.querySelector('span')!.dataset.notes
}

const setDomain = (domain?: string) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = domain
    ? { ARTIFACTS_CONTENT_DOMAIN: domain }
    : {}
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mocks.listNotes.mockReset()
  setDomain('content.example.test')
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setDomain()
})

describe('what the navigation holds (notes.md §7.1)', () => {
  it('holds notes once one row of the list comes back', async () => {
    mocks.listNotes.mockResolvedValue({ notes: [{ artifactId: 'art-1' }], nextCursor: null })
    expect(await render()).toBe('true')
    expect(mocks.listNotes).toHaveBeenCalledWith({}, { orgId: 'org-a', limit: 1 })
  })

  it('holds none for an empty list or a failed read', async () => {
    mocks.listNotes.mockResolvedValue({ notes: [], nextCursor: null })
    expect(await render()).toBe('false')
    await act(async () => root.unmount())
    root = createRoot(host)
    mocks.listNotes.mockRejectedValue(new Error('offline'))
    expect(await render()).toBe('false')
  })

  it('asks nothing on a deployment without artifacts', async () => {
    setDomain()
    expect(await render()).toBe('false')
    expect(mocks.listNotes).not.toHaveBeenCalled()
  })
})
