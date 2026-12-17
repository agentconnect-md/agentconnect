// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, DaemonRow } from '@/lib/data'

const mocks = vi.hoisted(() => ({
  mobile: false,
  daemon: null as DaemonRow | null,
  agents: [] as Agent[],
  openModal: vi.fn()
}))
vi.mock('next/navigation', () => ({ useParams: () => ({ id: 'd1' }), useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/org-context', () => ({
  useOrgs: () => ({ orgPath: (path: string) => `/example${path}`, activeOrg: { role: 'collaborator' } })
}))
vi.mock('@/lib/profile', () => ({ useProfile: () => ({ me: null }) }))
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => mocks.mobile }))
vi.mock('@/lib/feature-flags', () => ({ featureFlagEnabled: () => false }))
vi.mock('@/lib/acp-registry', () => ({
  useAcpRegistry: () => ({}),
  acpRuntime: (_registry: unknown, id: string) => (id === 'opencode' ? { name: 'OpenCode' } : undefined)
}))
vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({ daemons: [mocks.daemon], agents: mocks.agents, memberSets: [], members: [] })
}))
vi.mock('@/components/console/ModalProvider', () => ({ useModal: () => ({ openModal: mocks.openModal }) }))
vi.mock('@/components/console/FleetDetail', async (original) => ({
  ...(await original<typeof import('@/components/console/FleetDetail')>()),
  FleetUsageCard: () => null,
  FleetAgentsCard: () => null
}))

import DaemonDetailView from './DaemonDetailView'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  mocks.openModal.mockClear()
  mocks.agents = []
  mocks.daemon = {
    daemonId: 'd1',
    name: 'Example daemon',
    version: '1.0.0',
    status: 'online',
    pool: false,
    caps: {
      platforms: [],
      runtimes: ['claude', 'codex'],
      acp: true,
      features: [],
      strategies: { host: { available: true }, microsandbox: { available: true } }
    },
    runtimeModels: [
      { runtime: 'claude', version: '9.0.0', hostVersion: '2.0.0', models: ['example-model'] },
      {
        runtime: 'codex',
        version: '3.0.0',
        hostVersion: '3.0.0',
        models: [],
        authRequired: true,
        unavailableReason: 'image-binary-missing'
      }
    ],
    cpu: 0,
    mem: 0,
    loadAgents: 0,
    conns: '4',
    activeSessions: '0',
    uptime: '1m',
    lastSeenAt: '2026-01-01T00:00:00.000Z',
    createdAtIso: '2026-01-01T00:00:00.000Z',
    availableVersions: [],
    createdBy: '',
    lastModifiedBy: '',
    visibility: 'org',
    sharedWith: []
  } as unknown as DaemonRow
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

const render = () => act(async () => root.render(<DaemonDetailView />))
const control = () => host.querySelector('[aria-label="Runtime environment"]')
const choose = async (label: string) => {
  const button = Array.from(control()!.querySelectorAll('button')).find((b) => b.textContent === label)!
  await act(async () => button.click())
}

describe.each([false, true])('daemon reconnect permission (mobile: %s)', (mobile) => {
  it.each([false, true])('uses the server-issued credential permission (%s) for a collaborator', async (allowed) => {
    mocks.mobile = mobile
    Object.assign(mocks.daemon!, { status: 'offline', canEdit: true, canIssueKey: allowed })
    await render()
    if (!mobile) {
      await act(async () => host.querySelector<HTMLButtonElement>('button[title="Daemon actions"]')!.click())
    }
    const reconnect = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Reconnect'
    )
    expect(Boolean(reconnect)).toBe(allowed)
    if (reconnect) {
      await act(async () => reconnect.click())
      expect(mocks.openModal).toHaveBeenCalledWith('reconnectDaemon', mocks.daemon)
    }
  })
})

describe.each([false, true])('runtime environment view (mobile: %s)', (mobile) => {
  beforeEach(() => {
    mocks.mobile = mobile
  })

  it('defaults to host and switches versions and warnings without changing the reported facts', async () => {
    await render()
    expect(control()?.querySelector('[aria-checked="true"]')?.textContent).toBe('Host')
    expect(host.textContent).toContain('v2.0.0')
    expect(host.textContent).not.toContain('v9.0.0')
    expect(host.textContent).toContain('Login required')
    expect(host.textContent).not.toContain('Binary not installed in image')

    await choose('VM')
    expect(host.textContent).toContain('v9.0.0')
    expect(host.textContent).not.toContain('v2.0.0')
    expect(host.textContent).not.toContain('v3.0.0')
    expect(host.textContent).toContain('Binary not installed in image')
    expect(host.textContent).not.toContain('Login required')

    await choose('Host')
    expect(host.textContent).toContain('v3.0.0')
    expect(host.textContent).toContain('Login required')
    expect(host.textContent).not.toContain('Binary not installed in image')
    expect(mocks.daemon!.runtimeModels[1]!.unavailableReason).toBe('image-binary-missing')
  })

  it('shows one strategy without tabs when the table offers nothing else', async () => {
    mocks.daemon!.caps.strategies = { microsandbox: { available: true } }
    mocks.daemon!.runtimeModels.push({
      runtime: 'opencode',
      version: '1',
      models: [],
      hostAvailable: false,
      credentialsConfigured: false,
      authRequired: true
    })
    await render()
    expect(control()).toBeNull()
    expect(host.querySelector('[title^="microsandbox"]')?.textContent).toBe('VM')
    expect(host.textContent).toContain('v9.0.0')
    expect(host.textContent).not.toContain('v2.0.0')
    expect(host.textContent).toContain('Binary not installed in image')
    expect(host.textContent).not.toContain('OpenCode')
    expect(host.textContent).toContain('Show runtimes not on host')
  })

  it('shows the pool without tabs, its runtimes as the pod reports them, whatever table it carries', async () => {
    mocks.daemon!.pool = true
    mocks.daemon!.runtimeModels.push({
      runtime: 'opencode',
      version: '1',
      models: [],
      hostAvailable: false,
      credentialsConfigured: false,
      authRequired: true
    })
    await render()
    expect(control()).toBeNull()
    expect(host.querySelector('[title^="microsandbox"]')).toBeNull()
    expect(host.querySelector('[title^="No isolation boundary"]')).toBeNull()
    expect(host.textContent).toContain('v9.0.0')
    expect(host.textContent).not.toContain('v2.0.0')
    expect(host.textContent).toContain('Binary not installed in image')
    expect(host.textContent).toContain('OpenCode')
    expect(host.textContent).not.toContain('Show runtimes not on host')
  })

  it('shows a daemon that reports no table as host alone', async () => {
    delete mocks.daemon!.caps.strategies
    await render()
    expect(control()).toBeNull()
    expect(host.querySelector('[title^="No isolation boundary"]')?.textContent).toBe('Host')
    expect(host.textContent).toContain('v2.0.0')
    expect(host.textContent).not.toContain('v9.0.0')
  })

  it.each(['Host', 'VM'])('applies all four installation/login states in %s', async (environment) => {
    mocks.daemon!.runtimeModels = [
      { runtime: 'opencode', version: '1', models: [], hostAvailable: true, credentialsConfigured: true },
      {
        runtime: 'codex',
        version: '1',
        models: [],
        hostAvailable: true,
        credentialsConfigured: false,
        authRequired: true
      },
      {
        runtime: 'claude',
        version: '1',
        models: [],
        hostAvailable: false,
        credentialsConfigured: true,
        authRequired: true,
        unavailableReason: 'image-binary-missing'
      },
      {
        runtime: 'grok-build',
        version: '1',
        models: [],
        hostAvailable: false,
        credentialsConfigured: false,
        authRequired: true,
        unavailableReason: 'image-binary-missing'
      }
    ]
    await render()
    if (environment === 'VM') await choose(environment)
    expect(host.textContent).toContain('OpenCode')
    expect(host.textContent).toContain('Codex')
    expect(host.textContent).toContain('Claude')
    expect(host.textContent?.toLowerCase()).not.toContain('grok')
    expect(host.textContent?.match(/Login required/g)).toHaveLength(1)
    expect(host.textContent?.match(/Binary not installed/g)).toHaveLength(1)
    expect(host.textContent).toContain(
      environment === 'Host' ? 'Binary not installed on host' : 'Binary not installed in image'
    )
  })

  it.each([false, true])(
    'folds image-only runtimes, preserving saved login state (%s)',
    async (credentialsConfigured) => {
      mocks.daemon!.runtimeModels = [
        {
          runtime: 'opencode',
          version: '1',
          models: [],
          hostAvailable: false,
          credentialsConfigured,
          authRequired: true
        },
        {
          runtime: 'codex',
          version: '1',
          models: [],
          hostAvailable: true,
          credentialsConfigured: false,
          authRequired: true,
          unavailableReason: 'image-binary-missing'
        }
      ]
      await render()
      expect(host.textContent?.includes('OpenCode')).toBe(credentialsConfigured)
      expect(host.textContent).toContain('Codex')
      await choose('VM')
      expect(host.textContent).not.toContain('OpenCode')
      expect(host.textContent).not.toContain('Login required')
      expect(host.textContent).toContain('Expand below to see runtimes not installed on host.')
      const disclosure = Array.from(host.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Show runtimes not on host (1)')
      )!
      expect(disclosure.getAttribute('aria-expanded')).toBe('false')
      await act(async () => disclosure.click())
      expect(disclosure.getAttribute('aria-expanded')).toBe('true')
      expect(host.textContent).toContain('OpenCode')
      expect(host.textContent).not.toContain('Codex')
      expect(host.textContent?.match(/Login required/g)).toHaveLength(1)
      expect(host.textContent).not.toContain('Binary not installed')
      await act(async () => disclosure.click())
      expect(host.textContent).not.toContain('OpenCode')
      expect(mocks.daemon!.runtimeModels[0]!.credentialsConfigured).toBe(credentialsConfigured)
    }
  )
})

const KVM = 'microsandbox needs a usable /dev/kvm'
const agent = (id: string, execution: string) =>
  ({
    id,
    name: id,
    daemon: 'd1',
    runtime: 'claude',
    model: 'example-model',
    execution,
    status: 'online'
  }) as unknown as Agent
const expand = async (label: string) => {
  const button = Array.from(host.querySelectorAll('button[aria-expanded]')).find((b) =>
    b.textContent?.includes(label)
  ) as HTMLButtonElement
  await act(async () => button.click())
}

describe.each([false, true])('one runtime tab per strategy in the daemon’s table (mobile: %s)', (mobile) => {
  beforeEach(() => {
    mocks.mobile = mobile
    mocks.daemon!.caps.strategies = {
      microsandbox: { available: false, reason: KVM },
      srt: { available: true },
      host: { available: true }
    }
    mocks.daemon!.runtimeModels = [
      {
        runtime: 'claude',
        version: '9.0.0',
        hostVersion: '2.0.0',
        models: ['host-model'],
        strategies: {
          host: { available: true, models: ['host-model'] },
          srt: { available: true, models: ['srt-model', 'srt-model-2'], modelsSource: 'cached' },
          microsandbox: { available: false, unavailableReason: KVM }
        }
      },
      {
        runtime: 'codex',
        version: '3.0.0',
        hostVersion: '3.0.0',
        models: [],
        credentialsConfigured: false,
        authRequired: true,
        strategies: {
          host: { available: true },
          srt: { available: false, unavailableReason: 'this runtime is not installed on this host' },
          microsandbox: { available: false, unavailableReason: KVM }
        }
      }
    ]
    mocks.agents = [agent('a1', 'host'), agent('a2', 'srt'), agent('a3', 'srt')]
  })

  it('names each tab plainly in a stable order, with its technology, boundary and intended use in the tooltip', async () => {
    await render()
    const tabs = Array.from(control()!.querySelectorAll('button'))
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Host', 'Sandbox', 'VM'])
    expect(tabs.map((tab) => tab.getAttribute('title'))).toEqual([
      'No isolation boundary: sessions run directly on the machine. For trusted tasks that need full host access.',
      'SRT: process isolation with bubblewrap on Linux. For trusted internal development and automation.',
      'microsandbox: one microVM per session (requires KVM). For general-purpose tasks and less-trusted code.'
    ])
    expect(control()?.querySelector('[aria-checked="true"]')?.textContent).toBe('Host')
  })

  it('lists the runtimes a strategy starts, with their models there and the agents that run in it', async () => {
    await render()
    expect(host.textContent).toContain('v2.0.0 · 1 agent1 model')
    expect(host.textContent).toContain('Codex')
    await choose('Sandbox')
    expect(host.textContent).toContain('v2.0.0 · 2 agents2 models')
    expect(host.textContent).not.toContain('Codex')
    await expand('Claude')
    expect(host.textContent).toContain('srt-model-2')
  })

  it('lists every hosted agent on the pool, whose pod is the boundary whatever strategy each names', async () => {
    mocks.daemon!.pool = true
    await render()
    expect(control()).toBeNull()
    expect(host.textContent).toContain('v9.0.0 · 3 agents')
  })

  it('shows an unavailable strategy’s probe reason instead of runtimes', async () => {
    await render()
    await choose('VM')
    expect(host.textContent).toContain(`VM is unavailable on this daemon. ${KVM}`)
    expect(host.textContent).not.toContain('v2.0.0')
    await choose('Host')
    expect(host.textContent).toContain('v2.0.0')
  })
})
