// @vitest-environment happy-dom
// All sessions lists conversations unless its Type filter ticks tasks or memory dreams too, or instead: a URL param the list and facet reads pass to the CP, on desktop and in the phone's filter sheet.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sessionFromDto, type SessionDto, type SessionListFilters } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  search: '',
  listFilters: [] as SessionListFilters[],
  facetFilters: [] as SessionListFilters[],
  openSheet: null as null | (() => void),
  sessions: [] as unknown[]
}))

vi.mock('next/link', () => ({
  default: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <a className={className}>{children}</a>
  )
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search)
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, orgPath: (path: string) => `/acme${path}` })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
// The phone's filter sheet renders at phone width only.
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => true }))
// Marks would fetch their images, which the test environment aborts on teardown.
vi.mock('@/components/marks', async (original) => ({
  ...(await original<typeof import('@/components/marks')>()),
  PlatformMark: () => <span />,
  AgentIconView: () => <span />
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({ usePlayground: () => ({ pgSessionList: [] }) }))
vi.mock('@/components/console/Shell', () => ({
  useMobileFilterSlot: () => ({
    register: (slot: { open: () => void } | null) => {
      if (slot) mocks.openSheet = slot.open
    }
  })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [],
    allSessions: [],
    crons: [],
    members: [],
    integrations: [],
    sessionFacets: { agentIds: [], agentNames: {}, integrations: [], channels: [], triggers: [] }
  })
}))
vi.mock('@/lib/use-session-list', () => ({
  useSessionList: (_orgId: string, filters: SessionListFilters) => {
    mocks.listFilters.push(filters)
    return {
      sessions: mocks.sessions,
      total: mocks.sessions.length,
      nextCursor: null,
      loadingMore: false,
      loadMore: () => undefined,
      isLoading: false,
      isValidating: false
    }
  },
  sessionFilterAgentKey: () => ''
}))
vi.mock('@/lib/use-session-facets', () => ({
  useSessionFacets: (_orgId: string, filters: SessionListFilters) => {
    mocks.facetFilters.push(filters)
    return { data: { agentIds: [], agentNames: {}, integrations: [], channels: [], triggers: [] } }
  }
}))

const SessionsView = (await import('./SessionsView')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

async function render() {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(<SessionsView />)
  })
}

const typeButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Filter types"]')
const typeOption = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-multiselectable="true"] [role="option"]')).find(
    (option) => option.textContent === label
  )
const sheetPill = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('.msheet button')).find(
    (button) => button.textContent === label
  )

beforeEach(() => {
  mocks.search = ''
  mocks.listFilters = []
  mocks.facetFilters = []
  mocks.openSheet = null
  mocks.sessions = []
})

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  mocks.replace.mockClear()
})

describe('SessionsView, the Type filter', () => {
  it('asks the CP for conversations alone by default, for the rows and the facets alike', async () => {
    await render()
    expect(mocks.listFilters.at(-1)).toEqual({ kinds: ['conversation'] })
    expect(mocks.facetFilters.at(-1)).toEqual({ kinds: ['conversation'] })
    expect(typeButton()?.textContent).toBe('Conversations')
  })

  it('ticks a kind through the URL, keeping the other filters and the menu open', async () => {
    mocks.search = 'agent=agent-a'
    await render()
    await act(async () => typeButton()?.click())
    await act(async () => typeOption('Tasks')?.click())
    expect(mocks.replace).toHaveBeenCalledWith('/acme/sessions?agent=agent-a&type=conversation&type=task')
    expect(typeOption('Memory dreams')).toBeDefined()
  })

  it('closes the Type menu on Escape and hands focus back to its button', async () => {
    await render()
    await act(async () => typeButton()?.click())
    // Focus enters the list, so the arrows work from the first press.
    expect(document.activeElement?.getAttribute('role')).toBe('option')
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    expect(typeOption('Tasks')).toBeUndefined()
    expect(document.activeElement).toBe(typeButton())
  })

  it('lists one kind alone, and keeps its last kind ticked', async () => {
    mocks.search = 'type=task'
    await render()
    expect(mocks.listFilters.at(-1)).toEqual({ kinds: ['task'] })
    expect(mocks.facetFilters.at(-1)).toEqual({ kinds: ['task'] })
    expect(typeButton()?.textContent).toBe('Tasks')
    await act(async () => typeButton()?.click())
    expect(typeOption('Tasks')?.getAttribute('aria-selected')).toBe('true')
    expect(typeOption('Tasks')?.getAttribute('aria-disabled')).toBe('true')
    await act(async () => typeOption('Tasks')?.click())
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('names every ticked kind, and unticks one back to rest', async () => {
    mocks.search = 'type=conversation&type=task&type=dream'
    await render()
    expect(mocks.listFilters.at(-1)).toEqual({ kinds: ['conversation', 'task', 'dream'] })
    expect(typeButton()?.textContent).toBe('Conversations, tasks, dreams')
    await act(async () => typeButton()?.click())
    await act(async () => typeOption('Conversations')?.click())
    expect(mocks.replace).toHaveBeenLastCalledWith('/acme/sessions?type=task&type=dream')

    if (root) await act(async () => root?.unmount())
    host?.remove()
    mocks.search = 'type=conversation&type=dream'
    await render()
    await act(async () => typeButton()?.click())
    await act(async () => typeOption('Memory dreams')?.click())
    expect(mocks.replace).toHaveBeenLastCalledWith('/acme/sessions')
  })

  it('offers the same choice in the phone’s filter sheet, and a chip that clears it', async () => {
    await render()
    await act(async () => mocks.openSheet?.())
    expect(sheetPill('Conversations')).toBeDefined()
    await act(async () => sheetPill('Memory dreams')?.click())
    expect(mocks.replace).toHaveBeenCalledWith('/acme/sessions?type=conversation&type=dream')

    if (root) await act(async () => root?.unmount())
    host?.remove()
    mocks.search = 'type=dream'
    await render()
    const clear = document.querySelector<HTMLElement>('[aria-label="Clear Type filter"]')
    expect(clear).not.toBeNull()
    await act(async () => clear?.click())
    expect(mocks.replace).toHaveBeenLastCalledWith('/acme/sessions')
  })
  it('closes the phone’s filter sheet on Escape', async () => {
    await render()
    await act(async () => mocks.openSheet?.())
    const sheet = () => document.querySelector('[role="dialog"][aria-label="Filter sessions"]')
    expect(sheet()).not.toBeNull()
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    })
    expect(sheet()).toBeNull()
  })
})

// auto-session-mode.md §11: the list labels an Auto conversation's coordinator, on desktop and on a phone alike.
describe('SessionsView, the kind of a session', () => {
  it('labels a coordinator’s and a meeting’s row in both arrangements, and no other row', async () => {
    const row = (id: string, thread: string, title: string, meeting = false) =>
      sessionFromDto({
        sessionId: id,
        sessionKey: { platform: 'slack', channel: 'C1', thread },
        agentId: 'agent-1',
        title,
        status: 'idle',
        lastActivityAt: '2026-10-30T09:00:00.000Z',
        usage: null,
        triggeredBy: 'U0ALICE',
        channelName: 'eng',
        triggeredByName: 'alice',
        threadUrl: null,
        ...(meeting ? { meeting } : {})
      } as unknown as SessionDto)
    mocks.sessions = [
      row('meeting', '1700000000.000200', 'Weekly planning', true),
      row('coordinator', 'append:coordinator-1700000000000', 'morning all'),
      row('task', '1700000000.000100', 'Webhook retries')
    ]
    mocks.search = 'view=flat'
    await render()
    const tagged = (title: string, kind: string) =>
      Array.from(document.querySelectorAll('a.row')).filter(
        (link) => link.textContent?.includes(title) && link.querySelector(`[data-${kind}-tag]`)
      )
    for (const [title, kind, label] of [
      ['morning all', 'coordinator', 'Coordinator'],
      ['Weekly planning', 'meeting', 'Meeting']
    ] as const) {
      expect(tagged(title, kind)).toHaveLength(1)
      const tags = [...document.querySelectorAll(`[data-${kind}-tag]`)]
      expect(tags.map((tag) => tag.textContent)).toEqual([label, label])
      expect(tagged('Webhook retries', kind)).toHaveLength(0)
    }
  })
})

// A row's state as the session page draws it: one icon, gray at rest or closed, green while a turn runs.
describe('SessionsView, a row’s state', () => {
  it('draws closed and idle gray and a prompting session running, never a closed one in red', async () => {
    const row = (id: string, status: string) =>
      sessionFromDto({
        sessionId: id,
        sessionKey: { platform: 'slack', channel: 'C1', thread: `1700000000.00${id.length}` },
        agentId: 'agent-1',
        title: `Session ${id}`,
        status,
        lastActivityAt: '2026-10-30T09:00:00.000Z',
        usage: null,
        triggeredBy: 'U0ALICE',
        channelName: 'eng',
        triggeredByName: 'alice',
        threadUrl: null
      } as unknown as SessionDto)
    mocks.sessions = [row('a', 'closed'), row('bb', 'idle'), row('ccc', 'prompting')]
    mocks.search = 'view=flat'
    await render()
    const states = (title: string) =>
      Array.from(document.querySelectorAll('a.row'))
        .find((link) => link.textContent?.includes(title))
        ?.querySelector('.hidden.desktop\\:flex [data-session-status]')
        ?.getAttribute('data-session-status')
    expect(states('Session a')).toBe('idle')
    expect(states('Session bb')).toBe('idle')
    expect(states('Session ccc')).toBe('running')
    expect(document.querySelector('[data-session-status] [data-state-icon]')?.getAttribute('aria-label')).toBe('closed')
  })
})
