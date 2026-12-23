// @vitest-environment happy-dom
// The Google Meeting tile (google-meeting-service.md §14): a Workflow integration offered with a meeting service, added once the notice is confirmed.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '@/lib/data'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const ADDED = {
  joinMode: 'anonymous',
  noticeAcceptedAt: '2026-12-18T00:00:00.000Z',
  addedByUserId: 'u1',
  addedAt: '2026-12-18T00:00:00.000Z'
}
const mocks = vi.hoisted(() => ({
  integration: null as unknown,
  included: true,
  lookup: 'ok' as 'ok' | 'fail' | 'hang',
  put: vi.fn(async (_agentId: string, input: { joinMode?: string }) => ({
    integration: { joinMode: input.joinMode ?? 'account', noticeAcceptedAt: '', addedByUserId: null, addedAt: '' }
  }))
}))

vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, orgPath: (path: string) => path })
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    bots: [],
    integrations: [],
    daemons: [],
    daemonsLoading: false,
    memberSets: [],
    createIntegration: vi.fn(),
    createHook: vi.fn(),
    createGithubHook: vi.fn(),
    createGitlabHook: vi.fn(),
    refresh: vi.fn(),
    updateAgent: vi.fn()
  })
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchAgentHooks: vi.fn(async () => []),
  fetchAgentRepos: vi.fn(async () => []),
  fetchAgentInstallations: vi.fn(async () => []),
  fetchGithubInstallations: vi.fn(async () => ({ enabled: false, installations: [] })),
  fetchAgentApiEntries: vi.fn(async () => []),
  fetchAgentMeetingIntegration: vi.fn(async () => {
    if (mocks.lookup === 'fail') throw new Error('lookup failed')
    if (mocks.lookup === 'hang') await new Promise(() => {})
    return { integration: mocks.integration, included: mocks.included }
  }),
  putAgentMeetingIntegration: mocks.put
}))

const AddIntegrationModal = (await import('./AddIntegrationModal')).default

const agent = {
  id: 'agent-a',
  name: 'docs',
  daemon: '—',
  placementKind: 'daemon',
  canEdit: true,
  workspace: { mode: 'scratch', files: [] }
} as unknown as Agent

let root: Root | undefined
let host: HTMLDivElement | undefined
const onClose = vi.fn()

async function render(platform = 'google-meeting'): Promise<void> {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <AddIntegrationModal agent={agent} initialPlatform={platform} onClose={onClose} />
      </SWRConfig>
    )
  })
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}

const setEnv = (env: Record<string, string>) => {
  ;(window as unknown as { __AC_ENV?: Record<string, string> }).__AC_ENV = env
}
const addButton = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Add Google Meeting'))!
const mode = (label: string) =>
  [...document.querySelectorAll('[role="radio"]')].find((r) => r.textContent?.includes(label))!
const workflow = () => document.querySelector('section[aria-label="Workflow"]')

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  mocks.integration = null
  mocks.included = true
  mocks.lookup = 'ok'
  mocks.put.mockClear()
  onClose.mockClear()
  setEnv({})
})

describe('AddIntegrationModal, Google Meeting', () => {
  it('is not offered without a meeting service', async () => {
    await render('webhook')
    expect(workflow()?.textContent).not.toContain('Google Meeting')
  })

  it('sits in the Workflow group and adds only after the notice is confirmed, with the picked join mode', async () => {
    setEnv({ MEETING_SERVICE: 'true' })
    await render()
    expect(workflow()?.textContent).toContain('Google Meeting')
    const notice = document.querySelector('[data-meeting-notice]')?.textContent
    for (const said of [
      "is sent to the agent's model as it's spoken",
      'Camera feeds may appear',
      "Google Meet's terms"
    ])
      expect(notice).toContain(said)
    expect(mode('AgentConnect Google account').getAttribute('aria-checked')).toBe('true')
    expect(mode('Your own Google account')).toBeUndefined()
    expect(document.body.textContent).not.toContain('Coming later')
    await act(async () => addButton().click())
    expect(mocks.put).not.toHaveBeenCalled()

    await act(async () => (mode('Anonymous') as HTMLElement).click())
    const confirm = document.querySelector<HTMLInputElement>('[data-google-meeting-add] input[type="checkbox"]')!
    await act(async () => confirm.click())
    await act(async () => addButton().click())
    expect(mocks.put).toHaveBeenCalledWith('agent-a', { joinMode: 'anonymous', acceptNotice: true })
    expect(onClose).toHaveBeenCalled()
  })

  it('says the agent already has it and adds nothing', async () => {
    setEnv({ MEETING_SERVICE: 'true' })
    mocks.integration = ADDED
    await render()
    expect(document.body.textContent).toContain('already has Google Meeting')
    expect(document.querySelector('[data-google-meeting-add]')).toBeNull()
    await act(async () => addButton().click())
    expect(mocks.put).not.toHaveBeenCalled()
  })

  it('says the plan leaves it out, with the way to change it, and offers no add', async () => {
    setEnv({ MEETING_SERVICE: 'true' })
    mocks.included = false
    await render()
    const pane = document.querySelector('[data-meeting-not-included]')!
    expect(pane.textContent).toContain("Your plan doesn't include the meeting notetaker.")
    expect(pane.querySelector('a')!.getAttribute('href')).toBe('/billing')
    expect(document.querySelector('[data-google-meeting-add]')).toBeNull()
    expect(addButton()).toBeUndefined()
  })

  it.each([
    ['still loading', 'hang', 'Checking whether'],
    ['failed', 'fail', 'Could not check']
  ] as const)('adds nothing while the lookup is %s', async (_label, lookup, text) => {
    setEnv({ MEETING_SERVICE: 'true' })
    mocks.lookup = lookup
    await render()
    expect(document.body.textContent).toContain(text)
    expect(document.querySelector('[data-google-meeting-add]')).toBeNull()
    await act(async () => addButton().click())
    expect(mocks.put).not.toHaveBeenCalled()
  })
})
