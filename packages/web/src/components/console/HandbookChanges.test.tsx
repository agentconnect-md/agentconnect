// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId, type HandbookChangeDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ role: 'owner' }))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: mocks.role, orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [{ id: 'agent-atlas', name: 'atlas', displayName: 'Atlas', runtime: 'claude' }],
    members: [
      { userId: 'user-me', name: 'Sam', email: null, isCurrentUser: true },
      { userId: 'user-ann', name: 'Ann', email: null, isCurrentUser: false }
    ]
  })
}))

import { HandbookChanges } from './HandbookChanges'

function change(id: string, over: Partial<HandbookChangeDto> = {}): HandbookChangeDto {
  return {
    id,
    at: '2026-12-18T09:00:00.000Z',
    kind: 'fact_added',
    topic: { id: 'releases-id', slug: 'releases', title: 'Releases', archived: false },
    fact: { id: `${id}-fact`, text: `Line ${id}`, source: '#release-train', date: '2026-12-10', status: 'active' },
    revision: 2,
    publication: 'automatic',
    actor: { kind: 'automatic', agentId: 'agent-atlas', evidence: { stated: 0, witnesses: 2, privateShares: 0 } },
    undoes: null,
    undone: null,
    undoable: false,
    ...over
  }
}

let host: HTMLDivElement
let root: Root

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
const list = (items: HandbookChangeDto[], cursor: string | null = null) =>
  json({ items, cursor, more: cursor !== null })

async function render(props: { topicId?: string; stamp?: string } = {}) {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <HandbookChanges {...props} />
      </SWRConfig>
    )
  })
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
const rows = () => [...host.querySelectorAll<HTMLElement>('[data-handbook-change]')]
const button = (label: string, within: ParentNode = host) =>
  [...within.querySelectorAll('button')].find((candidate) => candidate.textContent === label)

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

describe('Recent changes', () => {
  it('draws nothing while there is no change', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => list([]))
    vi.stubGlobal('fetch', fetchMock)
    await render()
    await settleUntil(() => fetchMock.mock.calls.length > 0)
    await settleUntil(() => true)
    expect(host.textContent).toBe('')
  })

  it('says what changed, on which topic, and whether a person or the automation did it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        list([
          change('a'),
          change('b', { kind: 'fact_retired', actor: { kind: 'person', userId: 'user-ann' }, publication: 'manual' }),
          change('c', { kind: 'topic_archived', fact: null, actor: { kind: 'person', userId: 'user-me' } }),
          change('d', { kind: 'fact_retired', actor: { kind: 'person', userId: 'user-ann' }, undoes: 'x' }),
          change('e', {
            actor: {
              kind: 'automatic',
              agentId: null,
              evidence: { stated: 1, witnesses: 0, privateShares: 0 }
            },
            undone: { at: '2026-12-18T10:00:00.000Z', byUserId: 'user-ann' }
          }),
          change('f', {
            actor: {
              kind: 'automatic',
              agentId: 'agent-atlas',
              evidence: { stated: 0, witnesses: 0, privateShares: 1, observed: 2, leads: 1 }
            }
          })
        ])
      )
    )
    await render()
    await settleUntil(() => rows().length === 6)

    const [a, b, c, d, e, f] = rows().map((row) => row.textContent)
    expect(a).toContain('Fact addedReleases')
    expect(a).toContain('Line a#release-train2026-12-10')
    expect(a).toContain('Automatic · 2 messages · via Atlas')
    expect(b).toContain('Fact removed')
    expect(b).toContain('By Ann')
    expect(c).toContain('Topic archived')
    expect(c).toContain('By you')
    expect(d).toContain('Undone by Ann')
    expect(e).toContain('Automatic · stated by a person ·')
    expect(e).toContain('Undone')
    expect(f).toContain('Automatic · 1 private share · observed in 2 conversations · 1 scheduled run · via Atlas')
    expect(rows()[0]!.querySelector('a')!.getAttribute('href')).toBe('/knowledge/releases-id')
  })

  it('offers Undo only on what can be undone, and only to an owner', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => list([change('a', { undoable: true }), change('b')]))
    )
    await render()
    await settleUntil(() => rows().length === 2)
    expect(button('Undo', rows()[0]!)).toBeDefined()
    expect(button('Undo', rows()[1]!)).toBeUndefined()

    mocks.role = 'collaborator'
    await render()
    expect(button('Undo')).toBeUndefined()
  })

  it('undoes a change and reads the list again', async () => {
    let undone = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        undone = String(input).endsWith('/handbook/changes/a/undo')
        return json(change('a'))
      }
      return list(
        undone
          ? [
              change('z', { kind: 'fact_retired', undoes: 'a', actor: { kind: 'person', userId: 'user-me' } }),
              change('a')
            ]
          : [change('a', { undoable: true })]
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    await render()
    await settleUntil(() => rows().length === 1)
    await act(async () => button('Undo')!.click())
    await settleUntil(() => rows().length === 2)
    expect(rows()[0]!.textContent).toContain('Undone by you')
    expect(button('Undo')).toBeUndefined()
    expect(host.querySelector('[role="status"]')).toBeNull()
  })

  it('refreshes the item and says why, when the change is no longer the last one to its line', async () => {
    let moved = false
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          moved = true
          return json({ message: 'raw server words' }, 409)
        }
        return list([change('a', { undoable: !moved })])
      })
    )
    await render()
    await settleUntil(() => rows().length === 1)
    await act(async () => button('Undo')!.click())
    await settleUntil(() => button('Undo') === undefined && button('Undoing…') === undefined)
    expect(rows()[0]!.querySelector('[role="status"]')!.textContent).toBe(
      'This fact has changed since, so this change can no longer be undone.'
    )
    expect(host.textContent).not.toContain('raw server words')
  })

  it('shows any other failure as it is and keeps the Undo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        init?.method === 'POST'
          ? json({ message: 'the Handbook is unavailable' }, 503)
          : list([change('a', { undoable: true })])
      )
    )
    await render()
    await settleUntil(() => rows().length === 1)
    await act(async () => button('Undo')!.click())
    await settleUntil(() => host.querySelector('[role="alert"]') !== null && button('Undo') !== undefined)
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('the Handbook is unavailable')
  })

  it('reads older changes by the cursor, narrowed to its topic, which the rows then leave out', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('cursor=41') ? list([change('b')]) : list([change('a')], '41')
    )
    vi.stubGlobal('fetch', fetchMock)
    await render({ topicId: 'releases-id' })
    await settleUntil(() => rows().length === 1)
    expect(rows()[0]!.querySelector('a')).toBeNull()
    await act(async () => button('Show older')!.click())
    await settleUntil(() => rows().length === 2)
    expect(button('Show older')).toBeUndefined()
    expect(fetchMock.mock.calls.every(([input]) => String(input).includes('topicId=releases-id'))).toBe(true)
  })

  it('reads again when the topic it stands on changed', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => list([change('a')]))
    vi.stubGlobal('fetch', fetchMock)
    const tree = (stamp: string) => (
      <SWRConfig value={CONFIG}>
        <HandbookChanges topicId="releases-id" stamp={stamp} />
      </SWRConfig>
    )
    const cache = new Map()
    const CONFIG = { provider: () => cache, dedupingInterval: 0 }
    await act(async () => root.render(tree('1')))
    await settleUntil(() => rows().length === 1)
    await settleUntil(() => true)
    const before = fetchMock.mock.calls.length
    await act(async () => root.render(tree('2')))
    await settleUntil(() => fetchMock.mock.calls.length > before)
  })
})
