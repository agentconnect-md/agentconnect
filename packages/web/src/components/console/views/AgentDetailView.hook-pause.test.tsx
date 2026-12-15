// @vitest-environment happy-dom
// A hook paused after its runs kept failing names the cause on its row, with Resume for someone who may edit the agent.
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  hooks: [] as unknown[],
  canEdit: true,
  resumeHook: vi.fn()
}))

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'agent-1' }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('next/link', () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, myRole: 'owner', orgPath: (path: string) => path })
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({ usePlayground: () => ({ openPlayground: vi.fn() }) }))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: vi.fn() }) }))
vi.mock('@/lib/use-session-list', () => ({ useSessionList: () => ({ sessions: [], total: 0, isLoading: false }) }))
vi.mock('@/lib/acp-registry', () => ({ useAcpRegistry: () => ({ runtimes: [] }), acpRuntime: () => null }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [agent()],
    getAgent: () => agent(),
    getSessions: () => [],
    daemons: [],
    daemonsLoading: false,
    integrations: [],
    agentsLoading: false,
    updateAgent: vi.fn(async () => undefined),
    refresh: vi.fn(),
    memberSets: [],
    orgSetIds: new Set<string>()
  })
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchAgentHooks: vi.fn(async () => mocks.hooks),
  fetchAgentRepos: vi.fn(async () => []),
  fetchAgentInstallations: vi.fn(async () => []),
  fetchGithubInstallations: vi.fn(async () => ({ enabled: false, installations: [] })),
  fetchGitlabConnections: vi.fn(async () => ({ enabled: false, connections: [] })),
  fetchHookRuns: vi.fn(async () => []),
  resumeHook: mocks.resumeHook
}))

function agent() {
  return {
    id: 'agent-1',
    name: 'pilot',
    model: 'sonnet',
    runtime: 'claude',
    desc: '',
    outputMode: '—',
    showFooter: true,
    showStatusBar: false,
    reasoning: '',
    fastMode: false,
    pause: false,
    memoryProvider: 'none',
    memoryAutoDistill: false,
    status: 'online',
    workspace: { mode: 'scratch', files: [] },
    integrations: [],
    visibility: 'org',
    canEdit: mocks.canEdit
  }
}

const PAUSED_PR_ROW = {
  id: 'hook-pr',
  agentId: 'agent-1',
  kind: 'github',
  enabled: true,
  repoId: '1',
  name: 'acme/api',
  repoFullName: 'acme/api',
  family: 'pull_request',
  events: ['pull_request:*', 'issue_comment:created'],
  commentFamilies: [],
  labelFilter: [],
  skipDrafts: false,
  mentionOnly: false,
  reviewPolicy: 'off',
  reportingMode: 'off',
  gateMode: 'informational',
  pausedReason: 'session_start_failed',
  pausedAt: '2026-07-02T09:00:00.000Z'
}

const AgentDetailView = (await import('./AgentDetailView')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

async function render(): Promise<HTMLDivElement> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <AgentDetailView />
      </SWRConfig>
    )
  })
  return host
}

const PAUSED_TEXT = 'Paused: the agent could not start a session'
// The strip carries when it was paused as its tooltip.
const notices = (scope: HTMLElement) =>
  [...scope.querySelectorAll<HTMLElement>('[title^="Paused "]')].filter((el) => el.textContent?.includes(PAUSED_TEXT))
const resumeButtons = (scope: HTMLElement) =>
  [...scope.querySelectorAll<HTMLButtonElement>('button')].filter((el) => el.textContent === 'Resume')

beforeEach(() => {
  mocks.hooks = [PAUSED_PR_ROW]
  mocks.canEdit = true
  mocks.resumeHook.mockReset()
  mocks.resumeHook.mockResolvedValue({ ...PAUSED_PR_ROW, pausedReason: null, pausedAt: null })
})

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  host = undefined
})

describe('AgentDetailView, a paused hook', () => {
  it('names the cause on the row in both layouts, and Resume clears it', async () => {
    const scope = await render()
    expect(notices(scope)).toHaveLength(2)
    expect(resumeButtons(scope)).toHaveLength(2)

    await act(async () => resumeButtons(scope)[0]!.click())
    expect(mocks.resumeHook).toHaveBeenCalledWith('hook-pr')
    expect(notices(scope)).toHaveLength(0)
  })

  it('shows the cause without Resume to someone who may not edit the agent', async () => {
    mocks.canEdit = false
    const scope = await render()
    expect(notices(scope)).toHaveLength(2)
    expect(resumeButtons(scope)).toHaveLength(0)
  })

  it('shows nothing for a hook that is not paused', async () => {
    mocks.hooks = [{ ...PAUSED_PR_ROW, pausedReason: null, pausedAt: null }]
    const scope = await render()
    expect(notices(scope)).toHaveLength(0)
  })
})
