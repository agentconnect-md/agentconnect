// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setApiOrgId, type OrganizationKnowledgeDto } from '@/lib/api'
import type { AgentKnowledgeScope } from '@/lib/data'

const mocks = vi.hoisted(() => ({
  updateAgent: vi.fn(async (_id: string, _patch: unknown) => undefined)
}))

vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-test' }, orgPath: (path: string) => path, myRole: 'owner' })
}))
vi.mock('@/lib/data-context', () => ({ useConsoleData: () => ({ updateAgent: mocks.updateAgent }) }))

import { AgentKnowledgeCard, choosableEntries } from './AgentKnowledgeCard'

const ENTRY: OrganizationKnowledgeDto = {
  id: 'entry-id',
  title: 'Release policy',
  content: '# Current',
  summary: null,
  tags: [],
  currentRevision: 1,
  digest: `sha256:${'c'.repeat(64)}`,
  source: 'manual',
  writerKind: null,
  kind: 'entry',
  visibility: 'all',
  readers: [],
  sourceAgentId: null,
  sourceDreamId: null,
  sourceSessionIds: [],
  createdByUserId: null,
  reviewedByUserId: null,
  archivedAt: null,
  createdAt: '2026-10-18T00:00:00.000Z',
  updatedAt: '2026-10-18T00:00:00.000Z',
  revisionCreatedAt: '2026-10-18T00:00:00.000Z',
  canManage: true
}
const entry = (over: Partial<OrganizationKnowledgeDto>): OrganizationKnowledgeDto => ({ ...ENTRY, ...over })
const LIBRARY = [
  entry({ id: 'pricing', title: 'Pricing FAQ', summary: 'What we quote' }),
  entry({
    id: 'about',
    title: 'About',
    kind: 'organization',
    content: '# About\nExample Org builds chips. (#general, 2026-10-17)'
  }),
  entry({ id: 'internal', title: 'Incident runbook', visibility: 'selected', readers: ['agent-b'] })
]

let host: HTMLDivElement
let root: Root

async function render(
  scope: AgentKnowledgeScope,
  ids: string[] = [],
  over: { canEdit?: boolean; assistant?: boolean } = {}
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(LIBRARY), { status: 200, headers: { 'content-type': 'application/json' } })
    )
  )
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <AgentKnowledgeCard
          canEdit={over.canEdit ?? true}
          agent={{
            id: 'agent-a',
            name: 'support',
            displayName: 'Support',
            autoPublishKnowledge: false,
            knowledgeScope: scope,
            knowledgeEntryIds: ids,
            ...(over.assistant ? { assistantMode: { enabled: true } as never } : {})
          }}
        />
      </SWRConfig>
    )
  })
  for (let attempt = 0; attempt < 10; attempt += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

const segment = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('[role="radiogroup"] button')].find((b) => b.textContent === label)
const rows = () => [...host.querySelectorAll('[data-knowledge-entries] label')].map((row) => row.textContent)

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  setApiOrgId('org-test')
  mocks.updateAgent.mockClear()
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

describe('which knowledge an agent reads (organization-knowledge.md §17)', () => {
  it('offers only entries every agent reads, the Handbook first', () => {
    expect(choosableEntries(LIBRARY).map((e) => e.id)).toEqual(['about', 'pricing'])
  })

  it('reads all knowledge by default and lists nothing to choose', async () => {
    await render('all')
    expect(segment('All knowledge')?.getAttribute('aria-checked')).toBe('true')
    expect(host.querySelector('[data-knowledge-entries]')).toBeNull()
    expect(host.querySelector('[data-knowledge-auto-publish]')).not.toBeNull()
  })

  it('switches with the stored entries kept, and saves each entry it checks', async () => {
    await render('all', ['pricing'])
    await act(async () => segment('Chosen entries')!.click())
    expect(mocks.updateAgent).toHaveBeenLastCalledWith('agent-a', {
      knowledgeScope: 'selected',
      knowledgeEntryIds: ['pricing']
    })
    await render('selected', ['pricing'])
    await act(async () => segment('All knowledge')!.click())
    expect(mocks.updateAgent).toHaveBeenLastCalledWith('agent-a', {
      knowledgeScope: 'all',
      knowledgeEntryIds: ['pricing']
    })

    await render('selected', ['about'])
    const [about, pricing] = rows()
    expect(about).toMatch(/^AboutExample Org builds chips/)
    expect(pricing).toBe('Pricing FAQWhat we quote')
    const boxes = [...host.querySelectorAll<HTMLInputElement>('[data-knowledge-entries] input[type="checkbox"]')]
    expect(boxes.map((box) => box.checked)).toEqual([true, false])
    await act(async () => boxes[1]!.click())
    expect(mocks.updateAgent).toHaveBeenLastCalledWith('agent-a', {
      knowledgeScope: 'selected',
      knowledgeEntryIds: ['about', 'pricing']
    })
  })

  it('shows a viewer the chosen entries with nothing to change', async () => {
    await render('selected', ['pricing'], { canEdit: false })
    expect(host.querySelector('[role="radiogroup"]')).toBeNull()
    expect(rows()).toEqual(['Pricing FAQWhat we quote'])
    expect(host.querySelector('[data-knowledge-entries] input')).toBeNull()
  })

  it('reads all knowledge in assistant mode, whatever is stored', async () => {
    await render('selected', ['pricing'], { assistant: true })
    expect(host.querySelector('[role="radiogroup"]')).toBeNull()
    expect(host.textContent).toContain('All knowledge')
    expect(host.querySelector('[title="Assistant mode reads all knowledge"]')).not.toBeNull()
    expect(host.querySelector('[data-knowledge-entries]')).toBeNull()
  })
})
