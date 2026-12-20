// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fmtDate, setApiOrgId, type HandbookMapDto, type HandbookTopicDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ search: '', replace: vi.fn(), phone: false }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search)
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: 'owner', orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [
      { id: 'agent-atlas', name: 'atlas', displayName: 'Atlas', runtime: 'claude' },
      { id: 'agent-beta', name: 'beta', runtime: 'codex' }
    ]
  })
}))

import { HandbookTopics } from './HandbookTopics'

function topic(slug: string, over: Partial<HandbookTopicDto> = {}): HandbookTopicDto {
  return {
    id: `${slug}-id`,
    slug,
    title: `${slug[0]!.toUpperCase()}${slug.slice(1)}`,
    description: `About ${slug}.`,
    visibility: 'all',
    readers: [],
    currentRevision: 1,
    changedAt: '2026-12-10T09:00:00.000Z',
    factCount: 3,
    disputedCount: 0,
    staleCount: 0,
    sources: [],
    reads: 0,
    archivedAt: null,
    pinned: false,
    pinnedAt: null,
    waiting: 0,
    needsPerson: { disputedProtected: 0, waitingOnRetired: 0, full: false },
    ...over
  }
}

const TOPICS = [
  topic('releases', { factCount: 6, disputedCount: 1, changedAt: '2026-12-18T09:00:00.000Z' }),
  topic('pricing', { factCount: 1 }),
  topic('office', { description: null })
]

function mapOf(slugs: string[], shown: number, bytes: number): HandbookMapDto {
  const topics = slugs.map((slug, at) => ({
    ...TOPICS.find((candidate) => candidate.slug === slug)!,
    readerReads: 0,
    inMap: at < shown
  }))
  return {
    agentId: 'agent-atlas',
    audience: 'members',
    withheld: false,
    text: topics.length ? `- ${slugs[0]}: literal text\nand 1 more topic; use \`findKnowledge\`` : '',
    bytes,
    budgetBytes: 4096,
    shown,
    topics
  }
}

let host: HTMLDivElement
let root: Root

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Answers the topic list and, per agent, its map; anything else is a miss. */
function stubFetch(topics: unknown, maps: Record<string, HandbookMapDto> = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/handbook/topics')) return json(topics)
    const agentId = /\/handbook\/map\?agentId=([^&]+)&audience=members$/.exec(url)?.[1]
    return agentId && maps[agentId] ? json(maps[agentId]) : json({ message: 'not found' }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function render() {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <HandbookTopics />
      </SWRConfig>
    )
  })
}

async function settleUntil(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    if (done()) return
  }
  throw new Error('view did not settle')
}

const group = () => host.querySelector('[data-handbook-topics]')
const rows = () => [...host.querySelectorAll<HTMLAnchorElement>('[data-handbook-topics] a.row')]
const cutOffs = () => [...host.querySelectorAll<HTMLElement>('[data-map-cutoff]')]
const picker = () => host.querySelector<HTMLButtonElement>('[data-handbook-topics] button.selbtn')!

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setApiOrgId('org-test')
  mocks.search = ''
  mocks.phone = false
  mocks.replace.mockClear()
  window.matchMedia = ((query: string) => ({
    matches: mocks.phone,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {}
  })) as unknown as typeof window.matchMedia
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setApiOrgId(null)
  vi.unstubAllGlobals()
})

describe('the Handbook topic list', () => {
  it('says that agents write the topics while there is none, and asks for no map', async () => {
    mocks.search = 'reader=agent-atlas'
    const fetchMock = stubFetch([])
    await render()
    await settleUntil(() => host.querySelector('[data-topics-empty]') !== null)

    expect(host.querySelector('[data-topics-empty]')!.textContent).toBe(
      'No topics yet. Agents create them as they learn.'
    )
    expect(picker()).toBeNull()
    expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/handbook/map'))).toBe(true)
  })

  it('says why when the topic list cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ message: 'try again later' }, 503))
    )
    await render()
    await settleUntil(() => host.textContent?.includes('try again later') === true)

    expect(group()).toBeNull()
  })

  it('lists one row per topic as the route orders them, with no cut-off and a marker only on a disputed topic', async () => {
    stubFetch(TOPICS)
    await render()
    await settleUntil(() => rows().length === 3)

    expect(rows().map((row) => row.getAttribute('href'))).toEqual([
      '/knowledge/releases-id',
      '/knowledge/pricing-id',
      '/knowledge/office-id'
    ])
    const [releases, pricing, office] = rows()
    expect(releases!.textContent).toContain('Releases')
    expect(releases!.textContent).toContain('About releases.')
    expect(releases!.textContent).toContain('6 facts')
    expect(releases!.textContent).toContain(fmtDate('2026-12-18T09:00:00.000Z'))
    expect(releases!.textContent).toContain('1 disputed')
    expect(pricing!.textContent).toContain('1 fact')
    expect(pricing!.textContent).not.toContain('1 facts')
    expect(pricing!.textContent).not.toContain('disputed')
    expect(office!.textContent).not.toContain('disputed')
    expect(cutOffs()).toHaveLength(0)
    expect(host.textContent).not.toContain('View text')
    expect(picker().textContent).toBe('As an agent sees it')
  })

  it("reorders the list to the picked agent's map and draws one cut-off where its budget runs out", async () => {
    mocks.search = 'reader=agent-atlas'
    stubFetch(TOPICS, { 'agent-atlas': mapOf(['pricing', 'office', 'releases'], 2, 2150) })
    await render()
    await settleUntil(() => cutOffs().length === 1)

    expect(rows().map((row) => row.getAttribute('href'))).toEqual([
      '/knowledge/pricing-id',
      '/knowledge/office-id',
      '/knowledge/releases-id'
    ])
    // The rule stands after the last topic that has a line in the map.
    const order = [...group()!.querySelectorAll('a.row, [data-map-cutoff]')].map((node) =>
      node.hasAttribute('data-map-cutoff') ? 'cut-off' : node.getAttribute('href')
    )
    expect(order).toEqual(['/knowledge/pricing-id', '/knowledge/office-id', 'cut-off', '/knowledge/releases-id'])
    expect(cutOffs()[0]!.textContent).toBe("In this agent's context · 2 of 4 KBFound by search only")
    expect(picker().textContent).toBe('Atlas')
  })

  it('opens the literal text the picked agent receives', async () => {
    mocks.search = 'reader=agent-atlas'
    const map = mapOf(['pricing', 'office', 'releases'], 2, 2150)
    stubFetch(TOPICS, { 'agent-atlas': map })
    await render()
    await settleUntil(() => cutOffs().length === 1)

    const open = [...host.querySelectorAll('button')].find((button) => button.textContent === 'View text')!
    await act(async () => open.click())
    const dialog = document.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('What Atlas receives')
    expect(dialog.querySelector('[data-map-text]')!.textContent).toBe(map.text)
  })

  it('ends the list with the budget in use when every topic fits, without a search-only label', async () => {
    mocks.search = 'reader=agent-atlas'
    stubFetch(TOPICS, { 'agent-atlas': mapOf(['office', 'pricing'], 2, 410) })
    await render()
    await settleUntil(() => cutOffs().length === 1)

    expect(rows()).toHaveLength(2)
    expect(group()!.lastElementChild).toBe(cutOffs()[0])
    expect(cutOffs()[0]!.textContent).toBe("In this agent's context · 0.4 of 4 KB")
  })

  it('says so when the picked agent reads no topic, and offers no text', async () => {
    mocks.search = 'reader=agent-atlas'
    stubFetch(TOPICS, { 'agent-atlas': mapOf([], 0, 0) })
    await render()
    await settleUntil(() => host.textContent?.includes("This agent doesn't read any topics.") === true)

    expect(rows()).toHaveLength(0)
    expect(cutOffs()).toHaveLength(0)
    expect(host.textContent).not.toContain('View text')
  })

  it('keeps the organization order, with no cut-off, for a reader the organization does not have', async () => {
    mocks.search = 'reader=agent-gone'
    const fetchMock = stubFetch(TOPICS)
    await render()
    await settleUntil(() => rows().length === 3)

    expect(cutOffs()).toHaveLength(0)
    expect(picker().textContent).toBe('As an agent sees it')
    expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/handbook/map'))).toBe(true)
  })

  it('picks a reader from a dropdown into the address, and clears it with All agents', async () => {
    mocks.search = 'from=email'
    stubFetch(TOPICS)
    await render()
    await settleUntil(() => rows().length === 3)

    await act(async () => picker().click())
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options().map((option) => option.textContent)).toEqual(['All agents', 'Atlas', 'beta'])
    expect(document.querySelector('[data-reader-sheet]')).toBeNull()
    await act(async () => options()[1]!.click())
    expect(mocks.replace).toHaveBeenLastCalledWith('/knowledge/topics?from=email&reader=agent-atlas', { scroll: false })

    await act(async () => picker().click())
    await act(async () => options()[0]!.click())
    expect(mocks.replace).toHaveBeenLastCalledWith('/knowledge/topics?from=email', { scroll: false })
  })

  it('opens the picker as a sheet on a phone', async () => {
    mocks.phone = true
    mocks.search = 'reader=agent-atlas'
    stubFetch(TOPICS, { 'agent-atlas': mapOf(['pricing', 'office', 'releases'], 2, 2150) })
    await render()
    await settleUntil(() => cutOffs().length === 1)

    await act(async () => picker().click())
    const sheet = document.querySelector('[data-reader-sheet]')!
    expect(sheet.getAttribute('role')).toBe('dialog')
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0)
    const choices = [...sheet.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
    expect(choices.map((choice) => [choice.textContent, choice.getAttribute('aria-pressed')])).toEqual([
      ['All agents', 'false'],
      ['Atlas', 'true'],
      ['beta', 'false']
    ])
    await act(async () => choices[2]!.click())
    expect(mocks.replace).toHaveBeenLastCalledWith('/knowledge/topics?reader=agent-beta', { scroll: false })
    expect(document.querySelector('[data-reader-sheet]')).toBeNull()
  })

  it('says what waits and what needs a person, and stays quiet on a topic with neither', async () => {
    stubFetch([
      topic('releases', {
        pinned: true,
        waiting: 2,
        needsPerson: { disputedProtected: 0, waitingOnRetired: 1, full: true }
      }),
      topic('pricing')
    ])
    await render()
    await settleUntil(() => rows().length === 2)

    const [releases, pricing] = rows()
    expect(releases!.querySelector('[aria-label="Pinned"]')).not.toBeNull()
    expect(releases!.textContent).toContain('2 waiting')
    const marker = releases!.querySelector('[data-needs-person]')!
    expect(marker.textContent).toBe('Needs a decision')
    expect(marker.getAttribute('title')).toContain('This page is full.')
    expect(pricing!.querySelector('[aria-label="Pinned"]')).toBeNull()
    expect(pricing!.querySelector('[data-needs-person]')).toBeNull()
    expect(pricing!.textContent).not.toContain('waiting')
  })

  it("says what the order is while no reader is picked, and not over one agent's map", async () => {
    stubFetch(TOPICS, { 'agent-atlas': mapOf(['pricing', 'office', 'releases'], 2, 2150) })
    await render()
    await settleUntil(() => rows().length === 3)
    expect(host.querySelector('[data-topic-order]')!.textContent).toBe('Most read by agents first')

    mocks.search = 'reader=agent-atlas'
    await render()
    await settleUntil(() => cutOffs().length === 1)
    expect(host.querySelector('[data-topic-order]')).toBeNull()
  })

  it('folds a long list, saying how many hidden topics need a person, and opens it', async () => {
    const many = Array.from({ length: 12 }, (_, at) =>
      topic(`topic-${at}`, at === 11 ? { needsPerson: { disputedProtected: 1, waitingOnRetired: 0, full: false } } : {})
    )
    stubFetch(many)
    await render()
    await settleUntil(() => rows().length === 8)

    const fold = () => host.querySelector<HTMLButtonElement>('[data-topic-fold]')!
    expect(fold().textContent).toBe('Show all 12 topics · 1 needs a decision')
    expect(fold().getAttribute('aria-expanded')).toBe('false')
    await act(async () => fold().click())
    expect(rows()).toHaveLength(12)
    expect(fold().textContent).toBe('Show fewer')
  })

  it("never folds a topic in the reader's context: the fold comes after the cut-off", async () => {
    mocks.search = 'reader=agent-atlas'
    const many = Array.from({ length: 14 }, (_, at) => topic(`topic-${at}`))
    const map = { ...mapOf([], 10, 4000), topics: many.map((row, at) => ({ ...row, readerReads: 0, inMap: at < 10 })) }
    stubFetch(many, { 'agent-atlas': map })
    await render()
    await settleUntil(() => cutOffs().length === 1)

    expect(rows()).toHaveLength(10)
    expect(cutOffs()[0]!.textContent).toContain('Found by search only')
    expect(cutOffs()[0]!.nextElementSibling?.hasAttribute('data-topic-fold')).toBe(true)
    await act(async () => host.querySelector<HTMLButtonElement>('[data-topic-fold]')!.click())
    expect(rows()).toHaveLength(14)
    expect(cutOffs()).toHaveLength(1)
    expect(cutOffs()[0]!.previousElementSibling?.getAttribute('href')).toBe('/knowledge/topic-9-id')
  })

  it('keeps archived topics behind a toggle, out of the list and its counts', async () => {
    const fetchMock = stubFetch([...TOPICS, topic('offsites', { archivedAt: '2026-12-19T09:00:00.000Z' })])
    await render()
    await settleUntil(() => rows().length === 3)

    expect(String(fetchMock.mock.calls[0]![0])).toContain('/handbook/topics?includeArchived=true')
    const toggle = host.querySelector<HTMLButtonElement>('[data-topic-archived]')!
    expect(toggle.textContent).toBe('1 archived topic')
    await act(async () => toggle.click())
    expect(rows()).toHaveLength(4)
    expect(rows()[3]!.textContent).toContain('OffsitesArchived')
  })
})
