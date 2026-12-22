// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DaemonRow } from '@/lib/data'

const mocks = vi.hoisted(() => ({
  mcpProviders: [
    { id: 'p-grafana', name: 'grafana', visibility: 'org' },
    { id: 'p-linear', name: 'linear', visibility: 'org' }
  ] as unknown[],
  saved: [] as string[],
  policies: [] as unknown[],
  compatibility: {
    daemonsWithoutAgentDefinitions: ['d-old'],
    relaysWithoutToolPolicies: 0,
    daemonsWithoutApprovals: [] as string[],
    relaysWithoutApprovals: 0
  }
}))

vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    updateAgent: vi.fn(async () => undefined),
    mcpProviders: mocks.mcpProviders,
    connectorsEnabled: false,
    daemons: [
      { daemonId: 'd-old', name: 'old-mac' },
      { daemonId: 'd-pool', name: 'pool-1' }
    ]
  })
}))
vi.mock('@/lib/api', () => ({
  fetchAgentDto: vi.fn(async () => ({ mcpServers: mocks.saved })),
  fetchAgentMcpToolPolicies: vi.fn(async () => ({
    policies: mocks.policies,
    compatibility: mocks.compatibility
  })),
  fetchConnectorCatalog: vi.fn(async () => ({ providers: [] })),
  fetchMcpToolCatalog: vi.fn(async () => ({
    tools: [],
    fetchedAt: new Date().toISOString(),
    failure: null,
    groups: { readOnly: 0, write: 0, other: 0 }
  })),
  repoLabel: (r: unknown) => String(r),
  repoWebUrl: () => undefined
}))
vi.mock('@/components/marks', () => ({ GithubMark: () => null }))
vi.mock('@/components/console/McpServersCard', () => ({
  CreateMcpProviderModal: () => null,
  EditMcpProviderModal: ({ provider }: { provider: { name: string } }) => <div>edit-mcp:{provider.name}</div>,
  EditConnectorModal: ({ provider }: { provider: { name: string } }) => <div>edit-connector:{provider.name}</div>
}))
vi.mock('@/components/console/McpToolPermissionsPanel', () => ({
  McpToolPermissionsPanel: (props: {
    onClose: () => void
    providerName: string
    policy: { providerId: string } | null
    compatibility: { daemonsWithoutAgentDefinitions: string[]; daemonsWithoutApprovals: string[] }
    runtimeGate: { refusal: { reason: string }; runtime: string; mode: string } | null
  }) => (
    <div>
      <span>
        permissions:{props.providerName}:{props.policy ? 'restricted' : 'full'}:
        {props.compatibility.daemonsWithoutAgentDefinitions.join(',')}
      </span>
      <span data-testid="compat">{JSON.stringify(props.compatibility)}</span>
      <button onClick={props.onClose}>close-permissions</button>
      <span data-testid="gate">{JSON.stringify(props.runtimeGate)}</span>
    </div>
  )
}))

import { AgentToolsCard } from './AgentToolsCard'
import { fetchMcpToolCatalog } from '@/lib/api'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let host: HTMLDivElement | undefined
let root: Root | undefined

async function render(
  daemon: DaemonRow | undefined,
  canEdit = true,
  runtime = 'claude',
  permissionMode = ''
): Promise<string> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root!.render(
      <AgentToolsCard
        agentId="a1"
        runtime={runtime}
        permissionMode={permissionMode}
        daemon={daemon}
        placementName={daemon?.name ?? '—'}
        canEdit={canEdit}
      />
    )
  })
  return host.textContent ?? ''
}

/** Open the header's Add menu and read what it offers. It portals to the body,
 *  so the attachable names are never in the card's own subtree. */
async function openAddMenu(): Promise<string> {
  const trigger = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('Add'))
  expect(trigger).toBeTruthy()
  await act(async () => {
    trigger!.click()
  })
  return document.querySelector('[data-anchored-flyout]')?.textContent ?? ''
}

afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  mocks.saved = []
  mocks.policies = []
  mocks.compatibility.daemonsWithoutApprovals = []
  mocks.compatibility.relaysWithoutApprovals = 0
})

describe('AgentToolsCard', () => {
  // A pool- or group-placed agent carries a placement sentinel instead of a member id, so the
  // console resolves no owning daemon for it. Gating the whole candidate list on that lookup hid
  // every org-registry server such an agent could attach — and those are http-proxied, so they
  // never needed a daemon in the first place.
  it('offers the org registry servers for an agent with no resolved daemon', async () => {
    await render(undefined)
    const menu = await openAddMenu()
    expect(menu).toContain('grafana')
    expect(menu).toContain('linear')
  })

  it('unions the daemon-reported servers with the registry when a daemon does resolve', async () => {
    const daemon = {
      name: 'mac-studio',
      mcpServers: [{ name: 'daemon-local', transport: 'stdio' }],
      runtimeModels: []
    } as unknown as DaemonRow
    await render(daemon)
    const menu = await openAddMenu()
    expect(menu).toContain('daemon-local')
    expect(menu).toContain('grafana')
  })

  // The rows are the saved allow-list, so an attached server leaves the Add menu.
  it('rows the attached servers and drops them from the Add menu', async () => {
    mocks.saved = ['grafana']
    const text = await render(undefined)
    expect(text).toContain('grafana')
    expect(text).not.toContain('linear')
    const menu = await openAddMenu()
    expect(menu).toContain('linear')
    expect(menu).not.toContain('grafana')
  })

  it('shows the empty state when the agent has nothing attached', async () => {
    expect(await render(undefined)).toContain('No MCP servers')
  })

  // `canEdit` is false for a real agent the caller may see but not change, and
  // `GET /agents/:id` is view-gated — so the saved roster must still be fetched and
  // shown, just without the mutation controls. Short-circuiting to [] would claim an
  // empty roster the card never checked.
  it('shows the saved roster read-only for an agent the caller cannot edit', async () => {
    mocks.saved = ['grafana']
    const text = await render(undefined, false)
    expect(text).toContain('grafana')
    expect(text).not.toContain('Loading tools')
    expect(text).not.toContain('No MCP servers')
    // No Add menu, and no per-row remove.
    expect(text).not.toContain('Add')
    expect(host?.querySelector('button[title="Remove from this agent"]')).toBeNull()
  })

  it('says so in the menu when the org registry is empty too', async () => {
    const saved = mocks.mcpProviders
    mocks.mcpProviders = []
    try {
      await render(undefined)
      expect(await openAddMenu()).toContain('already attached')
    } finally {
      mocks.mcpProviders = saved
    }
  })

  // An attached registry server opens the same dialog its registry tile does, but only for a caller who may edit it.
  it('opens the registry edit dialog from an attached row the caller may edit', async () => {
    const saved = mocks.mcpProviders
    mocks.mcpProviders = [
      { name: 'grafana', visibility: 'org', kind: 'custom', canEdit: true },
      { name: 'linear', visibility: 'org', kind: 'custom', canEdit: false }
    ]
    mocks.saved = ['grafana', 'linear']
    try {
      await render(undefined)
      const open = host!.querySelectorAll('button[title="View or edit this server"]')
      expect(open).toHaveLength(1)
      expect(open[0]!.textContent).toContain('grafana')
      await act(async () => {
        ;(open[0] as HTMLButtonElement).click()
      })
      expect(host!.textContent).toContain('edit-mcp:grafana')
    } finally {
      mocks.mcpProviders = saved
    }
  })

  // Only a registry server has a check the console can read; a daemon-local one never leaves its machine.
  it('shows the last check under registry servers only', async () => {
    mocks.saved = ['grafana', 'daemon-local']
    await render({
      name: 'mac-studio',
      mcpServers: [{ name: 'daemon-local', transport: 'stdio' }],
      runtimeModels: []
    } as unknown as DaemonRow)
    expect(host!.querySelectorAll('[data-testid="mcp-check-line"]')).toHaveLength(1)
    expect(host!.querySelector('button[aria-label="Check again: grafana"]')).not.toBeNull()
  })

  it('rereads only the server whose permissions panel closed', async () => {
    mocks.saved = ['grafana', 'linear']
    await render(undefined)
    const click = (label: string) =>
      act(async () => {
        ;[...document.querySelectorAll('button')].find((b) => b.textContent === label)!.click()
      })
    await click('Edit permissions')
    vi.mocked(fetchMcpToolCatalog).mockClear()
    await click('close-permissions')
    expect(vi.mocked(fetchMcpToolCatalog).mock.calls).toEqual([['p-grafana']])
  })

  // Each registry row says whether the agent has Full access to its tools or a restriction, with the saved counts.
  it('shows each registry server as Full access or Restricted with its decision counts', async () => {
    mocks.saved = ['grafana', 'linear']
    mocks.policies = [
      {
        providerId: 'p-linear',
        providerName: 'linear',
        groups: { readOnly: 'allow', write: 'block', other: 'block' },
        overrides: {},
        allowTools: ['a', 'b', 'c'],
        approvalTools: [],
        askTools: [],
        catalogFetchedAt: null,
        updatedBy: null,
        updatedAt: '2026-11-01T00:00:00.000Z',
        drift: null
      }
    ]
    await render(undefined)
    const lines = [...host!.querySelectorAll('[data-testid="tool-permissions-line"]')].map((l) => l.textContent)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('Full access')
    expect(lines[0]).toContain('Every tool is allowed.')
    expect(lines[1]).toContain('Restricted')
    expect(lines[1]).toContain('3 allowed · the rest blocked')
  })

  it('opens the permissions panel for an editor, with daemon names resolved', async () => {
    mocks.saved = ['grafana']
    await render(undefined)
    const edit = [...host!.querySelectorAll('button')].find((b) => b.textContent === 'Edit permissions')
    await act(async () => {
      edit!.click()
    })
    expect(host!.textContent).toContain('permissions:grafana:full:old-mac')
  })

  it('shows the permission status read-only to a caller who cannot edit the agent', async () => {
    mocks.saved = ['grafana']
    const text = await render(undefined, false)
    expect(text).toContain('Full access')
    expect(text).not.toContain('Edit permissions')
  })

  const openPanel = async () => {
    const edit = [...host!.querySelectorAll('button')].find((b) => b.textContent === 'Edit permissions')
    await act(async () => {
      edit!.click()
    })
  }

  // A daemon or relay that cannot attach a restricted server at all already has its own warning.
  it('names approval-lacking daemons and relays only once', async () => {
    mocks.saved = ['grafana']
    mocks.compatibility.daemonsWithoutApprovals = ['d-old', 'd-pool']
    mocks.compatibility.relaysWithoutApprovals = 0
    await render(undefined)
    await openPanel()
    expect(JSON.parse(host!.querySelector('[data-testid="compat"]')!.textContent!)).toEqual({
      daemonsWithoutAgentDefinitions: ['old-mac'],
      relaysWithoutToolPolicies: 0,
      daemonsWithoutApprovals: ['pool-1'],
      relaysWithoutApprovals: 0
    })
  })

  it('passes the runtime gate of a Codex agent in Full access, and none for Claude in Manual', async () => {
    mocks.saved = ['grafana']
    await render(undefined, true, 'codex-acp', 'agent-full-access')
    await openPanel()
    expect(JSON.parse(host!.querySelector('[data-testid="gate"]')!.textContent!)).toEqual({
      refusal: { reason: 'noAsking', refused: ['approval', 'ask'] },
      runtime: 'Codex',
      mode: 'Full access'
    })
    act(() => root?.unmount())
    host?.remove()
    await render(undefined, true, 'claude', 'default')
    await openPanel()
    expect(host!.querySelector('[data-testid="gate"]')!.textContent).toBe('null')
  })

  // A blank mode is the runtime's default, Auto review for Codex.
  it('reads a blank Codex mode as Auto review', async () => {
    mocks.saved = ['grafana']
    await render(undefined, true, 'codex', '')
    await openPanel()
    expect(JSON.parse(host!.querySelector('[data-testid="gate"]')!.textContent!)).toMatchObject({
      refusal: { reason: 'reviewerOnly' },
      mode: 'Auto review'
    })
  })
})
