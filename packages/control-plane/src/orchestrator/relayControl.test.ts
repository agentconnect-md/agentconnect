import { describe, it, expect, vi } from 'vitest'
import { RelayControlSender } from './relayControl.js'
import { RelayRegistry, type RelayChannel } from '../ws/relay-registry.js'
import { MCP_TOOL_POLICY_V1_FEATURE } from '@agentconnect.md/protocol'
import { grantKeyHash, mcpBinding } from './mcpProvider.js'

function ch(relayId: string, send = vi.fn()): RelayChannel {
  return { relayId, send, close: vi.fn() }
}

describe('RelayControlSender.daemonRevoke', () => {
  it('fans rc/daemon-revoke to every connected relay', () => {
    const reg = new RelayRegistry()
    const s1 = vi.fn()
    const s2 = vi.fn()
    reg.add(ch('r1', s1))
    reg.add(ch('r2', s2))

    new RelayControlSender(reg).daemonRevoke('daemon-9')

    expect(s1).toHaveBeenCalledWith('rc/daemon-revoke', { daemonId: 'daemon-9' })
    expect(s2).toHaveBeenCalledWith('rc/daemon-revoke', { daemonId: 'daemon-9' })
  })

  it('isolates a dead relay socket — later relays still receive the revoke', () => {
    const reg = new RelayRegistry()
    const s2 = vi.fn()
    reg.add(
      ch(
        'r1',
        vi.fn(() => {
          throw new Error('dead socket')
        })
      )
    )
    reg.add(ch('r2', s2))

    expect(() => new RelayControlSender(reg).daemonRevoke('d')).not.toThrow()
    expect(s2).toHaveBeenCalledOnce()
  })

  it('no connected relays ⇒ no-op', () => {
    expect(() => new RelayControlSender(new RelayRegistry()).daemonRevoke('d')).not.toThrow()
  })
})

describe('RelayControlSender.hookAssign — Decision routing (code-host-decisions.md §3.3)', () => {
  const rule = {
    hookId: '11111111-1111-4111-8111-111111111111',
    kind: 'webhook',
    agentId: '22222222-2222-4222-8222-222222222222',
    daemonId: 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd',
    sessionMode: 'perDelivery',
    webhook: { urlToken: 'whk_example' }
  } as const

  it('assigns a routed rule only where the relay routes, and removes any stale copy elsewhere', () => {
    const reg = new RelayRegistry()
    const routingRelay = vi.fn()
    const olderRelay = vi.fn()
    reg.add({ relayId: 'new', features: ['hook-decision-routing-v1'], send: routingRelay, close: vi.fn() })
    reg.add({ relayId: 'old', features: [], send: olderRelay, close: vi.fn() })
    const routed = {
      ...rule,
      routing: {
        routingId: '55555555-5555-4555-8555-555555555555',
        decisionId: '44444444-4444-4444-8444-444444444444',
        evaluationAgentId: '22222222-2222-4222-8222-222222222222',
        evaluationDaemonId: 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
      }
    }

    new RelayControlSender(reg).hookAssign(routed as never)

    expect(routingRelay).toHaveBeenCalledWith('rc/hook-assign', routed)
    expect(olderRelay).toHaveBeenCalledWith('rc/hook-remove', { hookId: rule.hookId })
  })

  it('sends a paused rule only to a relay that withholds it, and removes it from one that would dispatch it', () => {
    const reg = new RelayRegistry()
    const pausingRelay = vi.fn()
    const olderRelay = vi.fn()
    reg.add({ relayId: 'new', features: ['hook-pause-v1'], send: pausingRelay, close: vi.fn() })
    reg.add({ relayId: 'old', features: [], send: olderRelay, close: vi.fn() })
    const paused = { ...rule, paused: true }

    new RelayControlSender(reg).hookAssign(paused as never)

    expect(pausingRelay).toHaveBeenCalledWith('rc/hook-assign', paused)
    expect(olderRelay).toHaveBeenCalledWith('rc/hook-remove', { hookId: rule.hookId })
  })

  it('sends an installation rule only to a relay that fills its repository in, and removes it elsewhere', () => {
    const reg = new RelayRegistry()
    const filling = vi.fn()
    const older = vi.fn()
    reg.add({ relayId: 'new', features: ['hook-github-installation-v1'], send: filling, close: vi.fn() })
    reg.add({ relayId: 'old', features: ['hook-decision-routing-v1'], send: older, close: vi.fn() })
    const installationRule = {
      ...rule,
      kind: 'github',
      sessionMode: 'perThread',
      webhook: undefined,
      githubInstallation: {
        installationId: '2345678',
        accountLogin: 'example-org',
        events: ['pull_request:opened'],
        labelFilter: [],
        mentionOnly: false,
        installationIds: ['2345678']
      }
    }

    new RelayControlSender(reg).hookAssign(installationRule as never)

    expect(filling).toHaveBeenCalledWith('rc/hook-assign', installationRule)
    expect(older).toHaveBeenCalledWith('rc/hook-remove', { hookId: rule.hookId })
  })

  it('sends a rule with instructions only to a relay that forwards them, and removes it elsewhere', () => {
    const reg = new RelayRegistry()
    const forwarding = vi.fn()
    const older = vi.fn()
    reg.add({ relayId: 'new', features: ['hook-instructions-v1'], send: forwarding, close: vi.fn() })
    reg.add({ relayId: 'old', features: [], send: older, close: vi.fn() })
    const instructed = { ...rule, webhook: { urlToken: 'whk_example', instructions: 'Triage this alert.' } }

    new RelayControlSender(reg).hookAssign(instructed as never)

    expect(forwarding).toHaveBeenCalledWith('rc/hook-assign', instructed)
    expect(older).toHaveBeenCalledWith('rc/hook-remove', { hookId: rule.hookId })
  })

  it('leaves an unrouted rule on every relay', () => {
    const reg = new RelayRegistry()
    const olderRelay = vi.fn()
    reg.add({ relayId: 'old', features: [], send: olderRelay, close: vi.fn() })
    new RelayControlSender(reg).hookAssign(rule as never)
    expect(olderRelay).toHaveBeenCalledWith('rc/hook-assign', rule)
  })

  it('sends a routed GitLab or Gitea rule only to a relay that routes those providers, and removes it elsewhere', () => {
    const reg = new RelayRegistry()
    const v2Relay = vi.fn()
    const v1Relay = vi.fn()
    reg.add({
      relayId: 'v2',
      features: ['gitea-v1', 'hook-decision-routing-v1', 'hook-decision-routing-v2'],
      send: v2Relay,
      close: vi.fn()
    })
    reg.add({ relayId: 'v1', features: ['gitea-v1', 'hook-decision-routing-v1'], send: v1Relay, close: vi.fn() })
    const routed = {
      ...rule,
      kind: 'gitea',
      webhook: undefined,
      gitea: { repoId: '556677', repoPath: 'example-org/example-repo', host: 'https://gitea.example.test' },
      routing: {
        routingId: '55555555-5555-4555-8555-555555555555',
        decisionId: '44444444-4444-4444-8444-444444444444',
        evaluationAgentId: '22222222-2222-4222-8222-222222222222',
        evaluationDaemonId: 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'
      }
    }
    new RelayControlSender(reg).hookAssign(routed as never)
    expect(v2Relay).toHaveBeenCalledWith('rc/hook-assign', routed)
    expect(v1Relay).toHaveBeenCalledWith('rc/hook-remove', { hookId: rule.hookId })
  })
})

describe('RelayControlSender.githubAppAssign', () => {
  it("sends a dedicated App's webhook secret only to relays that verify them", () => {
    const reg = new RelayRegistry()
    const verifying = vi.fn()
    const older = vi.fn()
    reg.add({ relayId: 'new', features: ['github-app-webhook-v1'], send: verifying, close: vi.fn() })
    reg.add({ relayId: 'old', features: [], send: older, close: vi.fn() })
    const assign = {
      githubAppId: '45454545-4545-4454-8454-454545454545',
      appId: '2000',
      webhookSecret: 'whsec-example'
    }
    const sender = new RelayControlSender(reg)

    sender.githubAppAssign(assign)
    sender.githubAppUnassign(assign.githubAppId)

    expect(verifying.mock.calls).toEqual([
      ['rc/github-app-assign', assign],
      ['rc/github-app-unassign', { githubAppId: assign.githubAppId }]
    ])
    expect(older).not.toHaveBeenCalled()
  })
})

describe('RelayControlSender.mcpAssign', () => {
  it('shapes one binding per relay: restricted grants only where tool policies are enforced', () => {
    const reg = new RelayRegistry()
    const enforcing = vi.fn()
    const older = vi.fn()
    reg.add({ relayId: 'new', features: [MCP_TOOL_POLICY_V1_FEATURE], send: enforcing, close: vi.fn() })
    reg.add({ relayId: 'old', features: [], send: older, close: vi.fn() })
    const provider = { id: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d', orgId: 'org', name: 'docs', url: 'https://x.test' }
    const sender = new RelayControlSender(reg)

    sender.mcpAssign(
      mcpBinding(
        provider,
        [],
        ['oct_shared'],
        [{ key: 'oct_agent', policy: { allow: ['read'], approval: [], ask: [] } }]
      )
    )

    expect(enforcing.mock.calls[0]![1]).toMatchObject({
      grantKeyHashes: [grantKeyHash('oct_shared')],
      restrictedGrants: [{ grantKeyHash: grantKeyHash('oct_agent'), policy: 0 }]
    })
    expect(older.mock.calls[0]![1]).not.toHaveProperty('restrictedGrants')
    expect(sender.relaysLacking(MCP_TOOL_POLICY_V1_FEATURE)).toBe(1)
  })
})
