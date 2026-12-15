// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotesDto } from '@/lib/api'

const api = vi.hoisted(() => ({ listNotes: vi.fn() }))
const nav = vi.hoisted(() => ({ query: '' }))

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  listNotes: api.listNotes
}))
vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => <a {...props}>{children}</a>
}))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.query),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() })
}))
vi.mock('@/components/marks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/marks')>()),
  AgentIconView: () => <span data-agent-icon="" />,
  PlatformMark: () => <span data-platform-mark="" />
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [{ id: AGENT, name: 'scribe', displayName: 'Scribe', icon: 'sparkles', runtime: 'claude' }],
    integrations: [{ id: INTEGRATION, platform: 'wecom' }]
  })
}))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, orgPath: (path: string) => `/acme${path}` })
}))

import NotesView from './NotesView'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const AGENT = '7d0c6c1e-3f0a-4b8e-9f51-0a1b2c3d4e5f'
const INTEGRATION = 'b1b1b1b1-1111-4111-8111-111111111111'
const MEETING = '5e2a8c1d-6b7f-4a3e-9c2d-1f0e9d8c7b6a'
const GROUP: NotesDto = {
  artifactId: '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d',
  title: 'Example group',
  agentId: AGENT,
  integrationId: INTEGRATION,
  conversationId: 'conv-1',
  kind: 'group',
  latestRevision: 1,
  writtenAt: new Date().toISOString()
}
const MEETING_ROW: NotesDto = {
  artifactId: '1c7e2e66-6054-4d9f-8b62-3f1b9c6c2d4e',
  title: 'abc-defg-hij · Dec 1',
  agentId: AGENT,
  integrationId: null,
  conversationId: MEETING,
  kind: 'meeting',
  meetingId: MEETING,
  latestRevision: 1,
  writtenAt: new Date().toISOString()
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

async function render() {
  await act(async () => {
    root.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <NotesView />
      </SWRConfig>
    )
  })
  for (let i = 0; i < 4; i++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}

const kinds = () => [...container.querySelectorAll('[data-notes-filters] [data-kind]')].map((b) => b.textContent)

beforeEach(() => {
  window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net', FEATURE_FLAGS: 'meetings' }
  nav.query = ''
  api.listNotes.mockReset().mockResolvedValue({ notes: [GROUP, MEETING_ROW], nextCursor: null })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  delete window.__AC_ENV
  act(() => root.unmount())
  container.remove()
})

describe('the Notes list with meetings', () => {
  it('offers a Meetings filter and lists a meeting’s notes as a Meeting, with a meeting icon instead of a platform mark', async () => {
    await render()
    expect(kinds()).toEqual(['All', 'Groups', 'DMs', 'Meetings'])
    const row = container.querySelector(`[data-notes-row="${MEETING_ROW.artifactId}"]`)!
    expect(row.textContent).toContain('Meeting')
    expect(row.textContent).toContain('Scribe')
    expect(row.querySelector('[data-platform-mark]')).toBeNull()
    expect(row.querySelector('svg.lucide-video')).not.toBeNull()
    expect(container.querySelector(`[data-notes-row="${GROUP.artifactId}"] [data-platform-mark]`)).not.toBeNull()
  })

  it('reads the meeting filter from the address', async () => {
    nav.query = 'kind=meeting'
    await render()
    expect(api.listNotes).toHaveBeenCalledWith({ kind: 'meeting' }, expect.objectContaining({ orgId: 'org-1' }))
  })

  it('names meetings in the empty state', async () => {
    api.listNotes.mockResolvedValue({ notes: [], nextCursor: null })
    await render()
    expect(container.querySelector('[data-notes-state="empty"]')?.textContent).toContain('meetings')
  })

  it('offers no Meetings filter, and ignores one in the address, with the flag off', async () => {
    window.__AC_ENV = { ARTIFACTS_CONTENT_DOMAIN: 'example-usercontent.net' }
    nav.query = 'kind=meeting'
    api.listNotes.mockResolvedValue({ notes: [], nextCursor: null })
    await render()
    expect(kinds()).toEqual(['All', 'Groups', 'DMs'])
    expect(api.listNotes).toHaveBeenCalledWith({ kind: null }, expect.anything())
    expect(container.querySelector('[data-notes-state="empty"]')?.textContent).not.toContain('meetings')
  })
})
