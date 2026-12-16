// @vitest-environment happy-dom
/**
 * The Configuration rows read the runtime catalog through the PLACEMENT, not through a member id.
 * A set placement carries the pool sentinel in `daemon`, which matches no daemon row — resolving
 * it as a machine found nothing and printed an em-dash model for every Cloud and group agent,
 * even one with a model explicitly saved.
 */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { SWRConfig } from 'swr'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, DaemonRow, MemberSetRow } from '@/lib/data'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  agent: {} as unknown,
  daemons: [] as unknown[],
  memberSets: [] as unknown[],
  saved: [] as string[],
  tab: 'tab=config'
}))

// The page's routing reads key off the API mode and organization; an empty one makes no request.
vi.mock('@/lib/decisions/provider', () => ({
  useOptionalDecisionsPrototype: () => ({ decisions: [], api: { mode: 'live' }, orgId: '' }),
  useDecisionProviders: () => ({ providers: [], daemonId: null, error: null })
}))
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'agent-1' }),
  useSearchParams: () => new URLSearchParams(mocks.tab),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() })
}))
vi.mock('next/link', () => ({ default: ({ children }: { children?: ReactNode }) => <span>{children}</span> }))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ activeOrg: { id: 'org-1' }, myRole: 'owner', orgPath: (path: string) => path })
}))
vi.mock('@/components/console/PlaygroundProvider', () => ({ usePlayground: () => ({ openPlayground: vi.fn() }) }))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: vi.fn() }) }))
vi.mock('@/components/console/AssistantModePanel', () => ({ AssistantModePanel: () => null }))
vi.mock('@/lib/use-session-list', () => ({ useSessionList: () => ({ sessions: [], total: 0, isLoading: false }) }))
vi.mock('@/lib/acp-registry', () => ({ useAcpRegistry: () => ({ runtimes: [] }), acpRuntime: () => null }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    members: [],
    serviceAccounts: [],
    agents: [mocks.agent],
    getAgent: () => mocks.agent,
    getSessions: () => [],
    daemons: mocks.daemons,
    daemonsLoading: false,
    integrations: [],
    agentsLoading: false,
    updateAgent: vi.fn(async () => undefined),
    refresh: vi.fn(),
    memberSets: mocks.memberSets,
    orgSetIds: new Set((mocks.memberSets as MemberSetRow[]).map((set) => set.setId)),
    mcpProviders: [],
    connectorsEnabled: false
  })
}))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchAgentHooks: vi.fn(async () => []),
  fetchAgentRepos: vi.fn(async () => []),
  fetchAgentInstallations: vi.fn(async () => []),
  fetchGithubInstallations: vi.fn(async () => ({ enabled: false, installations: [] })),
  fetchGitlabConnections: vi.fn(async () => ({ enabled: false, connections: [] })),
  fetchAgentDto: vi.fn(async () => ({ mcpServers: mocks.saved })),
  fetchAgentMcpToolPolicies: vi.fn(async () => {
    throw new Error('not served')
  })
}))
vi.mock('@/components/console/AgentSkillsCard', () => ({ AgentSkillsCard: () => null }))
vi.mock('@/components/console/AgentDecisionsCard', () => ({ AgentDecisionsCard: () => null }))
vi.mock('@/components/console/AgentComputersCard', () => ({ AgentComputersCard: () => null }))

/** One daemon reporting a claude catalog. `pool` and `memberSetId` are what a set resolves through. */
function daemon(over: Partial<DaemonRow>): DaemonRow {
  return {
    daemonId: 'd1',
    pool: false,
    memberSetId: null,
    name: 'edge-1',
    status: 'online',
    caps: { platforms: [], runtimes: ['claude'], acp: true, features: [] },
    runtimeModels: [
      {
        runtime: 'claude',
        version: '2.0.0',
        models: ['opus', 'sonnet'],
        acpProtocolVersion: 1,
        mcpCapabilities: null,
        modelCatalog: {
          defaultModel: 'sonnet',
          models: [
            { id: 'opus', name: 'Opus' },
            { id: 'sonnet', name: 'Sonnet' }
          ]
        },
        authRequired: false
      }
    ],
    mcpServers: [],
    ...over
  } as unknown as DaemonRow
}

function agentOn(placement: Partial<Agent>): Agent {
  return {
    id: 'agent-1',
    name: 'pilot',
    model: 'opus',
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
    placementReady: true,
    workspace: { mode: 'scratch', files: [] },
    integrations: [],
    visibility: 'org',
    callableBy: 'all',
    allowedCallerAgentIds: [],
    canCall: 'all',
    allowedTargetAgentIds: [],
    env: [],
    secretKeys: [],
    organizationVariables: [],
    organizationSecretKeys: [],
    hookKinds: [],
    sharedWith: [],
    permissionMode: '',
    createdBy: '',
    createdAt: '',
    lastModifiedBy: '',
    lastModifiedAt: '',
    region: '—',
    repo: '—',
    workdir: '—',
    tokens: '—',
    cost: '—',
    ...placement
  } as unknown as Agent
}

const AgentDetailView = (await import('./AgentDetailView')).default

let root: Root | undefined
let host: HTMLDivElement | undefined

async function render(): Promise<string> {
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
  return host.textContent ?? ''
}

/** The Integrations grid's tiles by label, with the greyed-out treatment each carries. */
function tileStates(): Record<string, boolean> {
  const tiles = host!.querySelectorAll('[aria-disabled]')
  return Object.fromEntries(
    [...tiles].map((tile) => [(tile.textContent ?? '').trim(), tile.getAttribute('aria-disabled') === 'true'])
  )
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  host = undefined
  mocks.daemons = []
  mocks.memberSets = []
  mocks.saved = []
  mocks.tab = 'tab=config'
})

describe('AgentDetailView, model row by placement', () => {
  it('names the saved model for a POOL agent, which names no member', async () => {
    mocks.agent = agentOn({ daemon: 'pool', placementKind: 'set', setId: null })
    mocks.daemons = [daemon({ daemonId: 'pod-1', pool: true })]
    const text = await render()
    expect(text).toContain('opus')
  })

  it("falls back to the pool catalog's own default when no model is saved", async () => {
    mocks.agent = agentOn({ daemon: 'pool', placementKind: 'set', setId: null, model: '' })
    mocks.daemons = [daemon({ daemonId: 'pod-1', pool: true })]
    const text = await render()
    expect(text).toContain('sonnet')
  })

  it('reads a GROUP placement through one of its members', async () => {
    mocks.agent = agentOn({ daemon: 'set:g1', placementKind: 'set', setId: 'g1' })
    mocks.memberSets = [{ setId: 'g1', name: 'lab', memberDaemonIds: ['lab-1'], agentCount: 1 }]
    mocks.daemons = [daemon({ daemonId: 'lab-1', memberSetId: 'g1' })]
    const text = await render()
    expect(text).toContain('opus')
  })

  it('still names a single machine’s model through that machine', async () => {
    mocks.agent = agentOn({ daemon: 'd1', placementKind: 'daemon', setId: null })
    mocks.daemons = [daemon({})]
    const text = await render()
    expect(text).toContain('opus')
  })

  it('keeps the em-dash when nothing reports a catalog at all', async () => {
    mocks.agent = agentOn({ daemon: 'pool', placementKind: 'set', setId: null })
    mocks.daemons = [daemon({ daemonId: 'pod-1', pool: true, runtimeModels: [] })]
    const text = await render()
    expect(text).not.toContain('opus')
    expect(text).toContain('—')
  })
})

describe('AgentDetailView, execution strategy row by placement', () => {
  it('names a machine agent’s strategy plainly, its technology and boundary in the tooltip', async () => {
    mocks.agent = agentOn({ daemon: 'd1', placementKind: 'daemon', setId: null, execution: 'microsandbox' })
    mocks.daemons = [daemon({})]
    const text = await render()
    expect(text).toContain('Execution strategyVM')
    expect(host!.querySelector('[title^="microsandbox"]')?.textContent).toBe('VM')
  })

  it('names a group agent’s strategy', async () => {
    mocks.agent = agentOn({ daemon: 'set:g1', placementKind: 'set', setId: 'g1', execution: 'srt' })
    mocks.memberSets = [{ setId: 'g1', name: 'lab', memberDaemonIds: ['lab-1'], agentCount: 1 }]
    mocks.daemons = [daemon({ daemonId: 'lab-1', memberSetId: 'g1' })]
    const text = await render()
    expect(text).toContain('Execution strategySandbox')
  })

  it('shows no strategy for a pool agent, whose boundary is its pod', async () => {
    mocks.agent = agentOn({ daemon: 'pool', placementKind: 'set', setId: null, execution: 'host' })
    mocks.daemons = [daemon({ daemonId: 'pod-1', pool: true })]
    const text = await render()
    expect(text).not.toContain('Execution strategy')
  })
})

describe('AgentDetailView, platform grid by placement', () => {
  it("greys out a bot platform the POOL's members do not advertise", async () => {
    mocks.tab = ''
    mocks.agent = agentOn({ daemon: 'pool', placementKind: 'set', setId: null, canEdit: true })
    mocks.daemons = [
      daemon({
        daemonId: 'pod-1',
        pool: true,
        caps: { platforms: ['slack'], runtimes: ['claude'], acp: true, features: [] }
      })
    ]
    await render()
    const tiles = tileStates()
    expect(tiles['Slack']).toBe(false)
    expect(tiles['Telegram']).toBe(true)
    // Relay/CP-backed triggers ride no daemon adapter, so they stay selectable.
    expect(tiles['Webhook']).toBe(false)
    expect(tiles['GitHub']).toBe(false)
  })

  it('keeps every platform selectable for an UNPLACED agent', async () => {
    mocks.tab = ''
    mocks.agent = agentOn({
      daemon: '—',
      placementKind: 'daemon',
      setId: null,
      status: 'offline',
      placementReady: false,
      canEdit: true
    })
    mocks.daemons = []
    await render()
    expect(Object.values(tileStates()).every((disabled) => !disabled)).toBe(true)
  })
})

describe('AgentDetailView, Tools tab by placement', () => {
  const localServers: DaemonRow['mcpServers'] = [
    { name: 'browser', transport: 'stdio' },
    { name: 'files', transport: 'stdio' }
  ]

  /** Open the Tools card's Add menu (it portals to the body) and read what it offers. */
  async function openAddMenu(): Promise<string> {
    const trigger = [...host!.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Add')
    expect(trigger).toBeTruthy()
    await act(async () => {
      trigger!.click()
    })
    return document.querySelector('[data-anchored-flyout]')?.textContent ?? ''
  }

  it('shows and offers a GROUP member’s daemon-local servers, naming the group', async () => {
    mocks.tab = 'tab=tools'
    mocks.saved = ['browser']
    mocks.agent = agentOn({ daemon: 'set:g1', placementKind: 'set', setId: 'g1', canEdit: true })
    mocks.memberSets = [{ setId: 'g1', name: 'lab', memberDaemonIds: ['lab-1'], agentCount: 1 }]
    mocks.daemons = [daemon({ daemonId: 'lab-1', name: 'lab-mac-1', memberSetId: 'g1', mcpServers: localServers })]
    const text = await render()
    expect(text).toContain('browser')
    expect(text).not.toContain('Not available to this agent')
    expect(text).toContain('claude on lab')
    expect(text).not.toContain('lab-mac-1')
    expect(await openAddMenu()).toContain('files')
  })

  it('still reads a single machine’s daemon-local servers through that machine', async () => {
    mocks.tab = 'tab=tools'
    mocks.saved = ['browser']
    mocks.agent = agentOn({ daemon: 'd1', placementKind: 'daemon', setId: null, canEdit: true })
    mocks.daemons = [daemon({ mcpServers: localServers })]
    const text = await render()
    expect(text).not.toContain('Not available to this agent')
    expect(text).toContain('claude on edge-1')
    expect(await openAddMenu()).toContain('files')
  })
})
