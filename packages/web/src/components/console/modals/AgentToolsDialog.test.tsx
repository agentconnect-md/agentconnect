// @vitest-environment happy-dom
// The dialog's Tools card reads daemon-reported MCP servers through the agent's PLACEMENT: a set placement names no member, so a daemon-id lookup found none.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AGENT_TOOLS_URI } from '@agentconnect.md/protocol/mcp-app'
import type { Agent, DaemonRow } from '@/lib/data'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mocks = vi.hoisted(() => ({
  agent: {} as unknown,
  daemons: [] as unknown[],
  memberSets: [] as unknown[],
  saved: [] as string[]
}))

vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org-1' } }) }))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [mocks.agent],
    daemons: mocks.daemons,
    memberSets: mocks.memberSets,
    loading: false,
    mcpProviders: [],
    connectorsEnabled: false,
    updateAgent: vi.fn(async () => undefined)
  })
}))
vi.mock('@/lib/api', () => ({
  fetchAgentDto: vi.fn(async () => ({ mcpServers: mocks.saved, skills: [] })),
  fetchAgentMcpToolPolicies: vi.fn(async () => {
    throw new Error('not served')
  }),
  fetchConnectorCatalog: vi.fn(async () => ({ providers: [] })),
  fetchMcpToolCatalog: vi.fn(async () => ({
    tools: [],
    fetchedAt: new Date().toISOString(),
    failure: null,
    groups: { readOnly: 0, write: 0, other: 0 }
  }))
}))
vi.mock('@/components/marks', () => ({ GithubMark: () => null }))
vi.mock('@/components/console/McpServersCard', () => ({
  CreateMcpProviderModal: () => null,
  EditMcpProviderModal: () => null,
  EditConnectorModal: () => null
}))
vi.mock('@/components/console/AgentSkillsCard', () => ({ AgentSkillsCard: () => null }))

const AgentToolsDialog = (await import('./AgentToolsDialog')).default

/** A daemon reporting its own local stdio servers, as `~/.agentconnect/config.json` declares them. */
function daemon(over: Partial<DaemonRow>): DaemonRow {
  return {
    daemonId: 'd1',
    pool: false,
    memberSetId: null,
    name: 'edge-1',
    status: 'online',
    runtimeModels: [],
    mcpServers: [
      { name: 'browser', transport: 'stdio' },
      { name: 'files', transport: 'stdio' }
    ],
    ...over
  } as unknown as DaemonRow
}

const agentOn = (placement: Partial<Agent>) =>
  ({ id: 'agent-1', name: 'pilot', runtime: 'claude', permissionMode: '', canEdit: true, ...placement }) as Agent

let root: Root | undefined
let host: HTMLDivElement | undefined

async function render(): Promise<string> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  const ui = {
    resourceUri: AGENT_TOOLS_URI,
    resourceVersion: 1,
    orgId: 'org-1',
    intent: { agentId: 'agent-1', focus: 'mcp' }
  } as const
  await act(async () => {
    root!.render(<AgentToolsDialog ui={ui} onClose={() => undefined} onCompleted={() => undefined} />)
  })
  return host.textContent ?? ''
}

/** Open the card's Add menu (it portals to the body) and read what it offers. */
async function openAddMenu(): Promise<string> {
  const trigger = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Add'))
  expect(trigger).toBeTruthy()
  await act(async () => {
    trigger!.click()
  })
  return document.querySelector('[data-anchored-flyout]')?.textContent ?? ''
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  host?.remove()
  root = undefined
  host = undefined
  mocks.daemons = []
  mocks.memberSets = []
  mocks.saved = []
})

describe('AgentToolsDialog, daemon-reported MCP servers by placement', () => {
  it('shows and offers a GROUP member’s servers, naming the group rather than the member', async () => {
    mocks.agent = agentOn({ daemon: 'set:g1', placementKind: 'set', setId: 'g1' })
    mocks.memberSets = [{ setId: 'g1', name: 'lab', memberDaemonIds: ['lab-1'], agentCount: 1 }]
    mocks.daemons = [
      daemon({ daemonId: 'lab-1', name: 'lab-mac-1', memberSetId: 'g1' }),
      daemon({ daemonId: 'd-other', name: 'other', mcpServers: [{ name: 'elsewhere', transport: 'stdio' }] })
    ]
    mocks.saved = ['browser']
    const text = await render()
    expect(text).toContain('browser')
    expect(text).toContain('stdio')
    expect(text).not.toContain('Not available to this agent')
    expect(text).toContain('claude on lab')
    expect(text).not.toContain('lab-mac-1')
    const menu = await openAddMenu()
    expect(menu).toContain('files')
    expect(menu).not.toContain('elsewhere')
  })

  it('shows a POOL member’s servers', async () => {
    mocks.agent = agentOn({ daemon: 'pool', placementKind: 'set', setId: null })
    mocks.daemons = [daemon({ daemonId: 'pod-1', name: 'pod-1', pool: true })]
    mocks.saved = ['browser']
    const text = await render()
    expect(text).not.toContain('Not available to this agent')
    expect(text).not.toContain('pod-1')
    expect(await openAddMenu()).toContain('files')
  })

  it('still reads a single machine’s servers through that machine', async () => {
    mocks.agent = agentOn({ daemon: 'd1', placementKind: 'daemon', setId: null })
    mocks.daemons = [daemon({})]
    mocks.saved = ['browser']
    const text = await render()
    expect(text).not.toContain('Not available to this agent')
    expect(text).toContain('claude on edge-1')
    expect(await openAddMenu()).toContain('files')
  })

  it('marks a saved daemon server unavailable when no member of the group reports it', async () => {
    mocks.agent = agentOn({ daemon: 'set:g1', placementKind: 'set', setId: 'g1' })
    mocks.memberSets = [{ setId: 'g1', name: 'lab', memberDaemonIds: ['lab-1'], agentCount: 1 }]
    mocks.daemons = [daemon({ daemonId: 'lab-1', memberSetId: 'g1', mcpServers: [] })]
    mocks.saved = ['browser']
    expect(await render()).toContain('Not available to this agent')
  })
})
