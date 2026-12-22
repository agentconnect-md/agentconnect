// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId, type OrganizationKnowledgeDto } from '@/lib/api'

const mocks = vi.hoisted(() => ({ role: 'owner' as 'owner' | 'collaborator', tab: '' }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.tab)
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, myRole: mocks.role, orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [
      { id: 'agent-atlas', name: 'atlas', displayName: 'Atlas', runtime: 'claude' },
      { id: 'agent-beta', name: 'beta', runtime: 'codex' }
    ],
    integrations: [],
    members: []
  })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ user: null, me: null }) }))

vi.mock('next/dynamic', () => ({
  default: () =>
    function MarkdownStub({ content }: { content: string }) {
      return <div data-markdown>{content}</div>
    }
}))

import KnowledgeView from './KnowledgeView'

const KNOWLEDGE: OrganizationKnowledgeDto = {
  id: '55555555-5555-4555-8555-555555555555',
  title: 'Release policy',
  content: '# Current body',
  summary: 'How releases are cut',
  tags: ['release', 'ops'],
  currentRevision: 2,
  digest: `sha256:${'c'.repeat(64)}`,
  source: 'manual',
  writerKind: null,
  kind: 'entry',
  visibility: 'all',
  readers: [],
  sourceAgentId: null,
  sourceDreamId: null,
  sourceSessionIds: [],
  createdByUserId: 'owner-1',
  reviewedByUserId: null,
  archivedAt: null,
  createdAt: '2026-07-30T00:00:00.000Z',
  updatedAt: '2026-07-31T00:00:00.000Z',
  revisionCreatedAt: '2026-07-31T00:00:00.000Z',
  canManage: true
}

let host: HTMLDivElement
let root: Root

const documents = () => host.querySelector('[data-handbook-documents]')
const fold = () => host.querySelector<HTMLButtonElement>('[data-documents-fold]')!

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const NO_RECORD = { research: { agentId: null, researchedAt: null, runningSince: null }, entries: [] }

/** Every view fetch answers the Handbook as an organization with no record unless a test says otherwise. */
function withRecord(
  answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
  record: unknown = NO_RECORD
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes('/knowledge/organization')
      ? json(record)
      : /\/handbook\/(changes|learning)/.test(String(input))
        ? json({ message: 'Route not found' }, 404)
        : answer(String(input), init)
  )
}

async function renderView() {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <KnowledgeView />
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

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setApiOrgId('org-test')
  mocks.role = 'owner'
  mocks.tab = ''
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  setApiOrgId(null)
  vi.unstubAllGlobals()
})

describe('organization knowledge surface', () => {
  it('shows no Documents group, and nothing to fill, for an organization without one', async () => {
    const fetchMock = withRecord(() => json([]))
    vi.stubGlobal('fetch', fetchMock)
    await renderView()
    await settleUntil(() => host.textContent?.includes('External memory') === true)

    expect(documents()).toBeNull()
    expect(host.textContent).not.toContain('Managed skills')
    const urls = fetchMock.mock.calls.map(([input]) => String(input))
    expect(urls.some((url) => url.includes('/memory-plugin-installations'))).toBe(true)
    expect(urls.some((url) => url.includes('/external-memory-connections'))).toBe(true)
    expect(urls.some((url) => url.includes('/managed-skills'))).toBe(false)
  })

  it('keeps documents collapsed, and lists them as rows that open the document once unfolded', async () => {
    vi.stubGlobal(
      'fetch',
      withRecord((url) => json(url.includes('/knowledge?') ? [KNOWLEDGE, { ...KNOWLEDGE, id: 'second' }] : []))
    )
    await renderView()
    await settleUntil(() => documents() !== null)
    expect(fold().textContent).toBe('2 documents')
    expect(fold().getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).not.toContain('Release policy')

    await act(async () => fold().click())
    const row = host.querySelector<HTMLAnchorElement>(`a[href="/knowledge/${KNOWLEDGE.id}"]`)
    expect(row?.textContent).toContain('Release policy')
    expect(row?.textContent).toContain('How releases are cut')
    expect(row?.textContent).toContain('rev 2')
    // The body and history live on the document's page, not in the list.
    expect(host.textContent).not.toContain('# Current body')
  })

  it('lists archived documents apart, so one can be found and restored even when none is live', async () => {
    const gone = { ...KNOWLEDGE, id: 'gone', title: 'Old runbook', archivedAt: '2026-12-01T00:00:00.000Z' }
    const fetchMock = withRecord((url) => json(url.includes('/knowledge?') ? [gone] : []))
    vi.stubGlobal('fetch', fetchMock)
    await renderView()
    await settleUntil(() => documents() !== null)
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/knowledge?includeArchived=true'))).toBe(true)
    const archived = host.querySelector<HTMLButtonElement>('[data-documents-archived]')!
    expect(archived.textContent).toBe('1 archived document')
    expect(host.querySelector('[data-documents-fold]')).toBeNull()
    expect(host.textContent).not.toContain('Old runbook')

    await act(async () => archived.click())
    expect(host.querySelector('a[href="/knowledge/gone"]')?.textContent).toContain('Archived')
  })

  it('says why when the documents cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      withRecord((url) => (url.includes('/knowledge?') ? json({ message: 'try again later' }, 503) : json([])))
    )
    await renderView()
    await settleUntil(() => documents() !== null)
    expect(documents()!.textContent).toContain('try again later')
  })

  it('names the agent on an entry it published without review, and nothing on one a person published', async () => {
    const automatic = {
      ...KNOWLEDGE,
      id: '66666666-6666-4666-8666-666666666666',
      title: 'Customer escalations',
      source: 'agent' as const,
      sourceAgentId: 'agent-atlas',
      autoPublished: true,
      visibility: 'selected' as const,
      readers: ['agent-atlas']
    }
    vi.stubGlobal(
      'fetch',
      withRecord((url) => (url.includes('/knowledge?') ? json([KNOWLEDGE, automatic]) : json([])))
    )
    await renderView()
    await settleUntil(() => documents() !== null)
    await act(async () => fold().click())
    const row = (id: string) => host.querySelector<HTMLAnchorElement>(`a[href="/knowledge/${id}"]`)
    expect(row(automatic.id)?.textContent).toContain('Published by Atlas without review')
    expect(row(KNOWLEDGE.id)?.textContent).not.toContain('without review')
  })

  it.each(['owner', 'collaborator'] as const)(
    'offers %s no Suggestions and no way to write a document, an old link to the tab included',
    async (role) => {
      mocks.role = role
      mocks.tab = 'tab=suggestions'
      const fetchMock = withRecord((url) => json(url.includes('/knowledge?') ? [KNOWLEDGE] : []))
      vi.stubGlobal('fetch', fetchMock)
      await renderView()
      await settleUntil(() => documents() !== null)
      await act(async () => fold().click())

      expect(host.textContent).toContain('Release policy')
      expect(host.textContent).not.toMatch(/Suggestion|Library|Reject/)
      expect([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Publish')).toBe(false)
      expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/knowledge-suggestions'))).toBe(true)
    }
  )

  it('shows the Handbook with Documents at its end, no research date and a visibility cell on every row', async () => {
    const entry = (
      kind: 'organization' | 'channels' | 'people',
      title: string,
      content: string,
      readers?: string[]
    ) => ({
      ...KNOWLEDGE,
      id: `${kind}-id`,
      kind,
      title,
      content,
      visibility: readers ? 'selected' : 'all',
      readers: readers ?? []
    })
    const record = {
      research: { agentId: 'agent-atlas', researchedAt: '2026-10-17T09:00:00.000Z', runningSince: null },
      entries: [
        entry('organization', 'About', '# About\nExample Org builds release tooling (#general, 2026-10-17)'),
        entry(
          'channels',
          'Channels',
          '# Channels\n- [slack] release: release trains (#release, 2026-10-17)\n- [slack] ops: incidents (#ops, 2026-10-17) (inferred)'
        ),
        entry('people', 'People', '# People', ['agent-atlas', 'agent-beta'])
      ]
    }
    const selected = { ...KNOWLEDGE, id: 'selected-entry', title: 'Runbook', visibility: 'selected', readers: [] }
    const fetchMock = withRecord(
      (url) => json(url.includes('/knowledge?') ? [KNOWLEDGE, selected, ...record.entries] : []),
      record
    )
    vi.stubGlobal('fetch', fetchMock)
    await renderView()
    await settleUntil(() => host.textContent?.includes('Example Org builds release tooling') === true)
    await settleUntil(() => documents() !== null)
    await act(async () => fold().click())

    const content = host.textContent ?? ''
    expect(content).toContain('Handbook')
    // Each row carries its own date; a past research round names none for the whole Handbook.
    expect(content).not.toContain('Researched')
    expect(content.indexOf('Handbook')).toBeLessThan(content.indexOf('Documents'))
    expect(content.indexOf('Documents')).toBeLessThan(content.indexOf('External memory'))
    expect(content).toContain('2 places · 1 read')
    expect(content).toContain('0 people')
    expect(content).toContain('2 agents')
    expect(content).toContain('No agents')
    expect(content).toContain('All agents')
    // The record's entries are the Handbook's rows, never documents.
    expect(host.querySelectorAll('a[href="/knowledge/organization-id"]')).toHaveLength(1)
    expect(content).not.toContain('Research again')
    // A server without the Handbook's routes has no Topics row.
    expect(host.querySelector('a[href="/knowledge/topics"]')).toBeNull()
  })

  const topicRow = {
    id: 'topic-id',
    slug: 'release-train',
    title: 'Release train',
    description: 'When production releases are cut.',
    visibility: 'all',
    readers: [],
    currentRevision: 1,
    changedAt: '2026-12-18T09:30:00.000Z',
    factCount: 6,
    disputedCount: 0,
    staleCount: 0,
    sources: [{ source: '#releases', facts: 6 }],
    reads: 4,
    archivedAt: null as string | null,
    pinned: false,
    pinnedAt: null,
    waiting: 0,
    needsPerson: { disputedProtected: 0, waitingOnRetired: 0, full: false }
  }
  /** The Handbook's routes beside the rest: its topics and the state of its learning switch. */
  function withTopics(topics: unknown[], enabled: boolean, knowledge: unknown[] = []) {
    const rest = withRecord((url) => json(url.includes('/knowledge?') ? knowledge : []))
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).includes('/handbook/topics')
        ? json(topics)
        : String(input).includes('/handbook/learning')
          ? json({ enabled, changedAt: null, changedByUserId: null })
          : rest(input, init)
    )
  }
  const topicsRow = () => host.querySelector<HTMLAnchorElement>('a[href="/knowledge/topics"]')

  it('holds the topics behind one row of the Handbook, with nothing of theirs on this page', async () => {
    const asEntry = { ...KNOWLEDGE, id: 'topic-id', kind: 'topic', title: 'Release train', summary: null }
    const archived = { ...topicRow, id: 'old', factCount: 9, archivedAt: '2026-12-19T09:30:00.000Z' }
    const second = { ...topicRow, id: 'second', title: 'On call', factCount: 1, visibility: 'selected', readers: [] }
    const fetchMock = withTopics([topicRow, second, archived], true, [KNOWLEDGE, asEntry])
    vi.stubGlobal('fetch', fetchMock)
    await renderView()
    await settleUntil(() => topicsRow() !== null && documents() !== null)
    await settleUntil(() => topicsRow()!.textContent!.includes('facts'))

    expect(topicsRow()!.textContent).toContain('2 topics · 7 facts')
    expect(topicsRow()!.textContent).not.toContain('Learning is off')
    // One topic is narrowed, so the row claims no readers for them all.
    expect(topicsRow()!.textContent).not.toContain('All agents')
    expect(topicsRow()!.querySelector('[data-needs-person]')).toBeNull()
    expect(fold().textContent).toBe('1 document')
    await act(async () => fold().click())
    expect(host.textContent).not.toContain('Release train')
    expect(host.querySelector('[role="switch"]')).toBeNull()
    expect(fetchMock.mock.calls.every(([input]) => !String(input).includes('/handbook/changes'))).toBe(true)
  })

  it('says research is running only while it runs, and nothing about research otherwise', async () => {
    vi.stubGlobal('fetch', withTopics([topicRow], true))
    await renderView()
    await settleUntil(() => topicsRow() !== null && host.textContent!.includes('switched into assistant mode'))
    expect(host.textContent).not.toContain('Not researched')
    expect(host.textContent).not.toContain('Research running')

    await act(async () => root.unmount())
    root = createRoot(host)
    const running = { ...NO_RECORD, research: { ...NO_RECORD.research, runningSince: '2026-12-20T14:05:00.000Z' } }
    vi.stubGlobal(
      'fetch',
      withRecord(() => json([]), running)
    )
    await renderView()
    await settleUntil(() => host.textContent?.includes('Research running since') === true)
  })

  it('keeps the row before there is a topic, so the learning switch can be reached', async () => {
    vi.stubGlobal('fetch', withTopics([], false))
    await renderView()
    await settleUntil(() => topicsRow() !== null)
    expect(topicsRow()!.textContent).toContain('Learning is off')

    await act(async () => root.unmount())
    root = createRoot(host)
    vi.stubGlobal('fetch', withTopics([], true))
    await renderView()
    await settleUntil(() => topicsRow() !== null)
    expect(topicsRow()!.textContent).toContain('No topics yet')
  })

  it('marks the row when a topic needs a person', async () => {
    const needing = { ...topicRow, needsPerson: { disputedProtected: 1, waitingOnRetired: 0, full: false } }
    vi.stubGlobal('fetch', withTopics([needing], true))
    await renderView()
    await settleUntil(() => topicsRow()?.querySelector('[data-needs-person]') != null)
    expect(topicsRow()!.querySelector('[data-needs-person]')!.textContent).toBe('Needs a decision')
  })
})
