import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeClock } from '@agentconnect.md/connection'
import type { IntegrationWeComArchive } from '@agentconnect.md/protocol'
import type { LoadedAgent } from '../src/agents/load-agents.js'
import { ConnectionReconciler, type ConnectionReconcilerHost } from '../src/platforms/connection-reconciler.js'
import { WECOM_KICK_COOLDOWN_BASE_MS, type WeComConnection } from '../src/platforms/wecom/connection.js'
import { ChannelNameResolver } from '../src/messages/channel-name-resolver.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

// The production client dials through `ws`; the fake server stands in for WeCom.
const fake = vi.hoisted(() => ({ server: undefined as FakeWeComServer | undefined }))
vi.mock('ws', async (importOriginal) => ({
  ...(await importOriginal<typeof import('ws')>()),
  WebSocket: function FakeWebSocket(url: string) {
    return fake.server!.createSocket(url)
  }
}))

afterEach(() => {
  fake.server = undefined
})

const BOT = 'aibot-example'

function agent(id: string, secret: string, archive?: IntegrationWeComArchive): LoadedAgent {
  const config = { botId: BOT, secret, ...(archive ? { archive } : {}) }
  return {
    id,
    integrations: [{ id: `int-${id}`, platform: 'wecom', core: { bindRules: [] }, config }]
  } as unknown as LoadedAgent
}

type SenderRead = (agentId: string, platform: string, transportScope: string, channel: string) => Promise<string[]>

type StoredSession = { agentId: string; platform: string; channel: string; transportScope: string; triggeredBy: string }

function setup(
  initial: LoadedAgent[],
  senders?: { read: SenderRead; scopeOf: (integrationId: string) => string | undefined },
  stored?: { resolver: ChannelNameResolver; sessions: StoredSession[] }
) {
  const server = new FakeWeComServer()
  fake.server = server
  const clock = new FakeClock(1_000_000)
  let agents = initial
  const bound = new Map<string, WeComConnection>()
  const inbound: [string, string[]][] = []
  const listSessions = vi.fn(async () => stored?.sessions ?? [])
  const host = {
    log: () => quietLog,
    clock: () => clock,
    draining: () => false,
    transportAgents: () => agents,
    evaluationIntegrationIds: () => new Set<string>(),
    channelSnapshots: () => new Map(),
    boundIntegrationIds: () => [...bound.keys()],
    bindings: () => ({
      slack: new Map(),
      telegram: new Map(),
      discord: new Map(),
      feishu: new Map(),
      linear: new Map(),
      googlechat: new Map(),
      wecom: bound
    }),
    bindWeCom: (id: string, conn: WeComConnection) => void bound.set(id, conn),
    unbindIntegration: (id: string) => void bound.delete(id),
    srcIntegrationIds: (conn: unknown) => [...bound].filter(([, c]) => c === conn).map(([id]) => id),
    channelNameResolver: () => stored?.resolver,
    integrationIdForTransportScope: (agentId: string, _platform: string, scope: string) =>
      [...bound.keys()].find((id) => id === `int-${agentId}` && senders?.scopeOf(id) === scope),
    connForIntegration: (id: string) => bound.get(id),
    integrationConfigById: () => undefined,
    refreshObservedChannels: async () => {},
    onInbound: (msg: NormalizedMessage, ids: string[]) => void inbound.push([msg.msgId, ids]),
    waitForConnectionUses: async () => {},
    cpClient: () => undefined,
    ...(senders
      ? {
          store: () => ({ channelSenders: senders.read, listSessions }),
          transportScopeOf: senders.scopeOf
        }
      : {})
  } as unknown as ConnectionReconcilerHost
  const reconciler = new ConnectionReconciler(host)
  const setAgents = (next: LoadedAgent[]) => void (agents = next)
  return { server, clock, reconciler, bound, inbound, listSessions, setAgents }
}

describe('WeCom connection reconciliation', () => {
  it('opens one long connection for every integration of one bot and hands its messages on', async () => {
    const { server, reconciler, bound, inbound } = setup([
      agent('a', 'secret-placeholder'),
      agent('b', 'secret-placeholder')
    ])
    try {
      await reconciler.reconcileWeComConnections()
      await reconciler.reconcileWeComConnections()
      expect(server.sockets).toHaveLength(1)
      expect(reconciler.weComPool.all()).toHaveLength(1)
      expect([...bound.keys()]).toEqual(['int-a', 'int-b'])
      server.last.message('req-1', {
        msgid: 'msg-1',
        aibotid: BOT,
        chattype: 'single',
        from: { userid: 'user-alice' },
        msgtype: 'text',
        text: { content: 'hi' }
      })
      expect(inbound).toEqual([[`wecom:${BOT}:msg-1`, ['int-a', 'int-b']]])
    } finally {
      await reconciler.dispose()
    }
  })

  it('names a group from the sessions of its own bot only, and from none it cannot attribute', async () => {
    const read = vi.fn<SenderRead>(async (agentId) => (agentId === 'a' ? ['user-alice'] : ['user-bob']))
    const { reconciler, bound } = setup(
      [agent('a', 'secret-placeholder'), agent('b', 'secret-placeholder'), agent('c', 'secret-placeholder')],
      { read, scopeOf: (integrationId) => (integrationId === 'int-c' ? undefined : `scope-${integrationId}`) }
    )
    try {
      await reconciler.reconcileWeComConnections()
      expect((await bound.get('int-a')!.getChannelInfo('chat-example-group')).name).toBe('user-alice、user-bob…')
      // Each read names one agent and that agent's own bot; the integration with no recorded bot is never read.
      expect(read.mock.calls).toEqual([
        ['a', 'wecom', 'scope-int-a', 'chat-example-group'],
        ['b', 'wecom', 'scope-int-b', 'chat-example-group']
      ])
    } finally {
      await reconciler.dispose()
    }
  })

  it('names the stored groups and people again when an open connection gets an archive, whatever was asked before', async () => {
    const group = 'chat-example-group'
    const archive = createServer((req, res) => {
      const body =
        req.url === `/v1/groups/${group}`
          ? { id: group, name: 'Release team', members: [{ id: BOT, kind: 'bot' }] }
          : req.url === '/v1/users/user-alice'
            ? { id: 'user-alice', name: 'Example member' }
            : undefined
      res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body ?? {}))
    })
    await new Promise<void>((resolve) => archive.listen(0, '127.0.0.1', resolve))
    const serverUrl = `http://127.0.0.1:${(archive.address() as AddressInfo).port}`
    const saved: [string, string][] = []
    const resolver = new ChannelNameResolver((id, name) => void saved.push([id, name]), {
      transportScope: () => 'wecom:scope-test'
    })
    const sessions = [
      { agentId: 'a', platform: 'wecom', channel: group, transportScope: 'scope-int-a', triggeredBy: 'user-alice' }
    ]
    const { reconciler, setAgents } = setup(
      [agent('a', 'secret-placeholder')],
      { read: async () => ['user-alice'], scopeOf: (integrationId) => `scope-${integrationId}` },
      { resolver, sessions }
    )
    try {
      await reconciler.reconcileWeComConnections()
      await vi.waitFor(() => expect(saved).toEqual([[group, 'user-alice…']]))
      setAgents([
        agent('a', 'secret-placeholder', {
          serverUrl,
          token: 'archive-token-placeholder',
          notes: { enabled: true, quietMinutes: 30 }
        })
      ])
      await reconciler.reconcileWeComConnections()
      await vi.waitFor(() => expect(saved).toContainEqual([group, 'Release team']))
      await vi.waitFor(() => expect(saved).toContainEqual(['user-alice', 'Example member']))
    } finally {
      await reconciler.dispose()
      await new Promise((resolve) => archive.close(resolve))
    }
  })

  it('names the stored groups of an integration when it gets its connection, without waiting for a new message', async () => {
    const saved: [string, string][] = []
    const resolver = new ChannelNameResolver((id, name) => void saved.push([id, name]), {
      transportScope: () => 'wecom:scope-test'
    })
    const stored = (agentId: string, channel: string, triggeredBy: string) => ({
      agentId,
      platform: 'wecom',
      channel,
      transportScope: `scope-int-${agentId}`,
      triggeredBy
    })
    const sessions = [stored('a', 'chat-example-group', 'user-alice'), stored('b', 'chat-example-other', 'user-bob')]
    const read: SenderRead = async (agentId, _platform, _scope, channel) =>
      sessions.filter((row) => row.agentId === agentId && row.channel === channel).map((row) => row.triggeredBy)
    const { reconciler, listSessions, setAgents } = setup(
      [agent('a', 'secret-placeholder')],
      { read, scopeOf: (integrationId) => `scope-${integrationId}` },
      { resolver, sessions }
    )
    try {
      await reconciler.reconcileWeComConnections()
      await vi.waitFor(() => expect(saved).toEqual([['chat-example-group', 'user-alice…']]))
      // A second integration of the same bot joins the connection that is already open, and its group is named too.
      setAgents([agent('a', 'secret-placeholder'), agent('b', 'secret-placeholder')])
      await reconciler.reconcileWeComConnections()
      await vi.waitFor(() => expect(saved.at(-1)).toEqual(['chat-example-other', 'user-bob…']))
      expect(saved).toHaveLength(2)
      // A pass that binds nothing new reads the stored sessions no further time.
      await reconciler.reconcileWeComConnections()
      expect(listSessions).toHaveBeenCalledTimes(2)
    } finally {
      await reconciler.dispose()
    }
  })

  it('leaves a kicked connection down until its cooldown, then redials through the reconciler', async () => {
    const { server, clock, reconciler } = setup([agent('a', 'secret-placeholder')])
    try {
      await reconciler.reconcileWeComConnections()
      server.last.kick()
      // An ordinary reconcile pass inside the cooldown does not dial.
      await reconciler.reconcileWeComConnections()
      clock.advance(WECOM_KICK_COOLDOWN_BASE_MS - 1)
      expect(server.sockets).toHaveLength(1)
      clock.advance(1)
      await vi.waitFor(() => expect(server.sockets).toHaveLength(2))
      await vi.waitFor(() => expect(reconciler.weComPool.all()[0]!.connected).toBe(true))
      expect(server.last.frames('aibot_subscribe')).toHaveLength(1)
    } finally {
      reconciler.cancelRetryTimers()
      await reconciler.dispose()
    }
  })

  it('connects at once when the Secret changes, even while the old connection waits out a kick', async () => {
    const { server, reconciler, bound, setAgents } = setup([agent('a', 'secret-placeholder')])
    try {
      await reconciler.reconcileWeComConnections()
      const old = server.last
      old.kick()
      setAgents([agent('a', 'secret-placeholder-rotated')])
      await reconciler.closeUnusedPlatformConnections()
      expect(bound.has('int-a')).toBe(false)
      expect(reconciler.weComPool.all()).toHaveLength(0)
      await reconciler.reconcileWeComConnections()
      expect(server.sockets).toHaveLength(2)
      expect(server.last.frames('aibot_subscribe')[0]!.body).toMatchObject({ secret: 'secret-placeholder-rotated' })
      expect(bound.get('int-a')?.connected).toBe(true)
    } finally {
      reconciler.cancelRetryTimers()
      await reconciler.dispose()
    }
  })
})
