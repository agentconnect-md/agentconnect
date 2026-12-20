// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId, type HandbookTopicDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ register: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams()
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: 'owner', orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ agents: [], members: [] }) }))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ user: null, me: null }) }))
vi.mock('@/components/console/Shell', () => ({ useCrumbSlot: () => ({ register: mocks.register }) }))

import HandbookTopicsView from './HandbookTopicsView'

function topic(slug: string, sources: HandbookTopicDto['sources'], archivedAt: string | null = null): HandbookTopicDto {
  return {
    id: `${slug}-id`,
    slug,
    title: slug,
    description: null,
    visibility: 'all',
    readers: [],
    currentRevision: 1,
    changedAt: '2026-12-10T09:00:00.000Z',
    factCount: sources.reduce((sum, entry) => sum + entry.facts, 0),
    disputedCount: 0,
    staleCount: 0,
    sources,
    reads: 0,
    archivedAt,
    pinned: false,
    pinnedAt: null,
    waiting: 0,
    needsPerson: { disputedProtected: 0, waitingOnRetired: 0, full: false }
  }
}

let host: HTMLDivElement
let root: Root
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

async function render(topics: HandbookTopicDto[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/handbook/topics')) return json(topics)
      if (url.includes('/handbook/learning')) return json({ enabled: true, changedAt: null, changedByUserId: null })
      if (url.includes('/handbook/changes')) return json({ items: [], cursor: null, more: false })
      if (url.includes('/knowledge?')) return json([])
      return json({ message: 'not found' }, 404)
    })
  )
  await act(async () =>
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <HandbookTopicsView />
      </SWRConfig>
    )
  )
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    if (host.querySelector('[data-handbook-topics]') && host.querySelector('[role="switch"]')) return
  }
  throw new Error('view did not settle')
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setApiOrgId('org-test')
  mocks.register.mockClear()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setApiOrgId(null)
  vi.unstubAllGlobals()
})

describe('the Topics page', () => {
  it('adds up where the facts of every topic in use came from, each place once and the most cited first', async () => {
    await render([
      topic('releases', [
        { source: '#eng', facts: 1 },
        { source: '#releases', facts: 2 }
      ]),
      topic('refunds', [{ source: '#ENG', facts: 3 }]),
      topic('old', [{ source: '#gone', facts: 9 }], '2026-12-19T09:00:00.000Z')
    ])
    const rail = [...host.querySelectorAll('section')].find((section) => section.textContent?.includes('Channels'))!
    expect(rail.textContent).toBe('Channels2eng4releases2')
    expect(host.textContent).toContain('2 topics · 6 facts')
    expect(host.textContent).not.toContain('gone')
    // No footnote stands beside the list, so no source carries a number to look for.
    expect(rail.querySelector('[id^="about-source"]')).toBeNull()
  })

  it('holds the learning switch before there is a topic, and names itself to the phone app bar', async () => {
    await render([])
    expect(host.querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('[data-topics-empty]')).not.toBeNull()
    expect(host.textContent).not.toContain('0 topics')
    expect(mocks.register).toHaveBeenCalledWith({ id: 'topics', title: 'Topics', status: '', statusLabel: '' })
  })
})
