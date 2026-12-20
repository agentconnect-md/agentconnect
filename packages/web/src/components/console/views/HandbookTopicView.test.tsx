// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId, type HandbookTopicPageDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ role: 'owner' }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: mocks.role, orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [],
    members: [{ userId: 'user-ann', name: 'Ann', email: null, isCurrentUser: false }]
  })
}))

import HandbookTopicView from './HandbookTopicView'

const LINE = '- Releases are cut on Tuesdays (#release-train, 2026-12-10)'
function page(over: Partial<HandbookTopicPageDto> = {}): HandbookTopicPageDto {
  return {
    id: 'releases-id',
    slug: 'releases',
    title: 'Releases',
    description: 'How releases go out',
    visibility: 'all',
    readers: [],
    currentRevision: 4,
    changedAt: '2026-12-18T09:30:00.000Z',
    factCount: 1,
    disputedCount: 0,
    staleCount: 0,
    archivedAt: null,
    pinned: false,
    pinnedAt: null,
    waiting: 0,
    needsPerson: { disputedProtected: 0, waitingOnRetired: 0, full: false },
    content: `# Releases\n\n${LINE}\n`,
    source: 'promotion',
    createdAt: '2026-12-01T00:00:00.000Z',
    facts: [
      {
        id: 'fact-1',
        line: 3,
        section: '',
        text: 'Releases are cut on Tuesdays',
        source: '#release-train',
        date: '2026-12-10',
        status: 'active',
        protectedBy: null,
        firstSeenAt: '2026-12-10T00:00:00.000Z',
        lastConfirmedAt: null
      }
    ],
    retiredFacts: [],
    ...over
  }
}
const RETIRED = {
  id: 'fact-9',
  section: '',
  text: 'Swaps are arranged in the channel',
  source: '#on-call',
  date: '2026-11-20',
  retiredAt: '2026-12-11T00:00:00.000Z',
  retiredBy: { kind: 'person' as const, userId: 'user-ann' }
}

let host: HTMLDivElement
let root: Root
let current: HandbookTopicPageDto
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Serves `current`; `write` answers each write and may move `current` on. */
function stub(write: (url: string, init: RequestInit) => Response = () => json(current)) {
  const writes: { method: string; path: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (init?.method && init.method !== 'GET') {
        writes.push({
          method: init.method,
          path: url.slice(url.indexOf('/org-test/') + '/org-test'.length),
          body: JSON.parse(String(init.body))
        })
        return write(url, init)
      }
      if (url.includes('/handbook/topics/')) return json(current)
      if (url.includes('/handbook/changes')) return json({ items: [], cursor: null, more: false })
      if (url.endsWith('/knowledge/organization')) return json({ research: {}, entries: [] })
      return json([])
    })
  )
  return writes
}
async function settleUntil(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    if (done()) return
  }
  throw new Error('view did not settle')
}
async function render() {
  await act(async () =>
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <HandbookTopicView id="releases-id" />
      </SWRConfig>
    )
  )
  await settleUntil(() => host.querySelector('[data-handbook-topic]') !== null)
}
const button = (label: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((candidate) => candidate.textContent === label)
async function press(target: HTMLElement | undefined | null) {
  await act(async () => target!.click())
}
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const textarea = () => document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
const described = (field: HTMLElement) =>
  (field.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent)
    .join(' ')

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setApiOrgId('org-test')
  mocks.role = 'owner'
  current = page()
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setApiOrgId(null)
  vi.unstubAllGlobals()
})

describe('a topic page', () => {
  it('shows a member its state and none of the controls', async () => {
    mocks.role = 'collaborator'
    current = page({
      waiting: 2,
      pinned: true,
      needsPerson: { disputedProtected: 0, waitingOnRetired: 1, full: true },
      retiredFacts: [RETIRED]
    })
    stub()
    await render()
    expect(host.querySelectorAll('button')).toHaveLength(0)
    expect(host.textContent).toContain('2 waiting')
    expect(host.textContent).toContain('Pinned')
    expect(host.querySelector('[data-topic-needs]')!.textContent).toContain('This page is full.')
  })

  it('is quiet when nothing waits, is pinned or was removed', async () => {
    stub()
    await render()
    expect(host.querySelector('[data-topic-needs]')).toBeNull()
    expect(host.querySelector('[data-removed-facts]')).toBeNull()
    expect(host.textContent).not.toContain('waiting')
    expect(host.textContent).not.toContain('Pinned')
  })

  it('removes a fact, lists it as removed, and restores it', async () => {
    const writes = stub((url) => {
      current = url.endsWith('/retire')
        ? page({ currentRevision: 5, facts: [], retiredFacts: [{ ...RETIRED, id: 'fact-1' }] })
        : page({ currentRevision: 6 })
      return json(current)
    })
    await render()
    await press(host.querySelector<HTMLButtonElement>('[aria-label="Remove: Releases are cut on Tuesdays"]'))
    await settleUntil(() => host.querySelector('[data-removed-facts]') !== null)
    const removed = host.querySelector('[data-removed-facts]')!
    expect(removed.textContent).toBe('1 removed fact')
    await press(removed.querySelector('button'))
    expect(removed.textContent).toContain('Removed by Ann')
    await press(button('Restore', removed))
    await settleUntil(() => host.querySelector('[data-removed-facts]') === null)
    expect(writes.map(({ method, path }) => [method, path])).toEqual([
      ['POST', '/handbook/facts/fact-1/retire'],
      ['POST', '/handbook/facts/fact-1/restore']
    ])
  })

  it('opens the removed facts when something waits on one', async () => {
    current = page({
      retiredFacts: [RETIRED],
      needsPerson: { disputedProtected: 0, waitingOnRetired: 1, full: false }
    })
    stub()
    await render()
    expect(host.querySelector('[data-removed-facts]')!.textContent).toContain(RETIRED.text)
    expect(host.querySelector('[data-topic-needs]')!.textContent).toContain('Restore the fact')
  })

  it('pins and unpins, and explains a refusal in plain words', async () => {
    let room = false
    const writes = stub(() => {
      if (!room) return json({ message: 'raw server words' }, 409)
      current = page({ pinned: true })
      return json(current)
    })
    await render()
    await press(button('Pin'))
    await settleUntil(() => host.querySelector('[role="alert"]') !== null)
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('There is no room to pin this topic')
    expect(host.textContent).not.toContain('raw server words')
    await settleUntil(() => button('Pin')?.disabled === false)

    room = true
    await press(button('Pin'))
    await settleUntil(() => button('Unpin') !== undefined)
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(writes.at(-1)).toEqual({ method: 'PUT', path: '/handbook/topics/releases-id/pin', body: { pinned: true } })
  })

  it('does not blame the map when a pin is refused because the topic was archived meanwhile', async () => {
    stub(() => {
      current = page({ archivedAt: '2026-12-19T00:00:00.000Z' })
      return json({ message: 'the topic is archived; restore it first' }, 409)
    })
    await render()
    await press(button('Pin'))
    await settleUntil(() => host.querySelector('[data-topic-archived-note]') !== null)
    expect(host.textContent).not.toContain('There is no room')
  })

  it('archives a topic, which then offers only Restore', async () => {
    const writes = stub(() => {
      current = page({ archivedAt: '2026-12-19T00:00:00.000Z', retiredFacts: [RETIRED] })
      return json({})
    })
    await render()
    await press(button('Archive'))
    await settleUntil(() => host.querySelector('[data-topic-archived-note]') !== null)
    expect(writes).toEqual([{ method: 'POST', path: '/knowledge/releases-id/archive', body: { archived: true } }])
    expect(
      [...host.querySelector('[data-topic-actions]')!.querySelectorAll('button')].map((b) => b.textContent)
    ).toEqual(['Restore'])
    expect(host.querySelector('[aria-label^="Remove:"]')).toBeNull()
    await press(host.querySelector<HTMLButtonElement>('[data-removed-facts] button'))
    expect(button('Restore', host.querySelector('[data-removed-facts]')!)).toBeUndefined()
  })
})

describe('editing a topic page', () => {
  it('names the lines the server would refuse, beside the field, and sends nothing', async () => {
    const writes = stub()
    await render()
    await press(button('Edit'))
    await type(textarea(), `# Releases\n\nNo source here\n${LINE}`)
    await press(button('Save'))
    expect(textarea().getAttribute('aria-invalid')).toBe('true')
    expect(described(textarea())).toContain('Line 3: No source here')
    expect(writes).toEqual([])
    // Fixing the line clears the message as it is typed.
    await type(textarea(), `# Releases\n\n${LINE}`)
    expect(textarea().getAttribute('aria-invalid')).toBeNull()
  })

  it('saves the text and the description on the revision that was opened', async () => {
    const writes = stub(() => {
      current = page({ currentRevision: 5, description: null })
      return json({})
    })
    await render()
    await press(button('Edit'))
    await type(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, '  ')
    await press(button('Save'))
    await settleUntil(() => document.querySelector('[role="dialog"]') === null)
    expect(writes).toEqual([
      {
        method: 'PATCH',
        path: '/knowledge/releases-id',
        body: { title: 'Releases', content: current.content, description: null, expectedRevision: 4 }
      }
    ])
  })

  it('offers a reload when the page changed meanwhile, and saves on the new revision after it', async () => {
    const newer = `# Releases\n\n${LINE}\n- The branch freezes on Mondays (#release-train, 2026-12-12)\n`
    let refused = false
    const writes = stub(() => {
      if (refused) return json({})
      refused = true
      current = page({ currentRevision: 5, content: newer })
      return json({ message: 'raw server words' }, 409)
    })
    await render()
    await press(button('Edit'))
    await type(textarea(), `# Releases\n\n${LINE.replace('Tuesdays', 'Wednesdays')}`)
    await press(button('Save'))
    await settleUntil(() => document.querySelector('[data-topic-stale]') !== null)
    // What was typed stays until the person asks for the reload.
    expect(textarea().value).toContain('Wednesdays')
    expect(button('Copy my text')).toBeDefined()
    expect(button('Save')!.disabled).toBe(true)
    await press(button('Reload'))
    expect(textarea().value).toBe(newer)
    await press(button('Save'))
    await settleUntil(() => document.querySelector('[role="dialog"]') === null)
    expect((writes.at(-1)!.body as { expectedRevision: number }).expectedRevision).toBe(5)
  })

  it('offers a copy of each field that was changed, and of no other, before a reload replaces it', async () => {
    const writeText = vi.fn(async (_text: string) => undefined)
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(writeText)
    stub(() => {
      current = page({ currentRevision: 5, description: 'Someone else’s line' })
      return json({ message: 'raw server words' }, 409)
    })
    await render()
    await press(button('Edit'))
    await type(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, 'My own line')
    await press(button('Save'))
    await settleUntil(() => document.querySelector('[data-topic-stale]') !== null)
    expect(button('Copy my text')).toBeUndefined()
    await press(button('Copy my description'))
    expect(writeText).toHaveBeenCalledWith('My own line')
    await press(button('Reload'))
    expect(document.querySelector<HTMLInputElement>('[role="dialog"] input')!.value).toBe('Someone else’s line')
  })

  it('shows any other refusal in the server’s words', async () => {
    stub(() => json({ message: 'a topic page holds at most 16 KB' }, 400))
    await render()
    await press(button('Edit'))
    await press(button('Save'))
    await settleUntil(() => document.querySelector('[role="dialog"] [role="alert"]') !== null)
    expect(document.querySelector('[role="dialog"] [role="alert"]')!.textContent).toContain('at most 16 KB')
  })
})
