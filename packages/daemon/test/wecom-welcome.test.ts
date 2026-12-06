// A member opening a WeCom bot's direct chat: the built-in preset welcomes an empty chat once, and the record outlives the connection.
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Daemon } from '../src/daemon.js'
import { WeComConnection } from '../src/platforms/wecom/connection.js'
import { DM_WELCOME_TEXT } from '../src/platforms/welcome.js'
import { LocalStore, transcriptChannelKey } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

const BOT = 'aibot-example'
const DM = { channel: 'dm:user-alice', thread: 'dm' }

const connections: WeComConnection[] = []
const stores: LocalStore[] = []
afterEach(async () => {
  for (const conn of connections.splice(0)) await conn.stop()
  for (const store of stores.splice(0)) await store.close()
})

type AgentOpts = { id?: string; builtin?: boolean; pause?: boolean; status?: string; core?: Record<string, unknown> }

function agent(opts: AgentOpts = {}) {
  const id = opts.id ?? 'agent-a'
  return {
    id,
    name: 'Butler',
    builtin: opts.builtin ?? true,
    status: opts.status ?? 'active',
    ...(opts.pause ? { pause: true } : {}),
    integrations: [
      {
        id: 'int-a',
        platform: 'wecom',
        core: { mode: 'direct', bindRules: [], mutedChannels: [], gated: false, ...opts.core },
        config: { botId: BOT, secret: 'secret-placeholder' }
      }
    ]
  }
}

async function world(agents = [agent()]) {
  const daemon: any = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
  const store = await LocalStore.open({ database: SqliteAsyncDatabase.adopt(new DatabaseSync(':memory:')) })
  stores.push(store)
  daemon.store = store
  for (const a of agents) daemon.agents.set(a.id, a)
  const host = daemon.connectionReconcilerHost()
  const ids = ['int-a']
  const due = () => host.welcomeOnFirstVisit('wecom', DM, ids) as Promise<string | undefined>
  /** A fresh connection wired as the reconciler wires it; each one stands for a daemon restart. */
  const connect = async () => {
    const server = new FakeWeComServer()
    const conn = new WeComConnection(
      { botId: BOT, secret: 'secret-placeholder', integrations: [{ agentId: 'agent-a', integrationId: 'int-a' }] },
      {
        onMessage: () => {},
        log: quietLog,
        createSocket: server.createSocket,
        onEnterChat: async () => await due(),
        onWelcomeSent: async (_userId, text) => await host.recordDmWelcome('wecom', DM, ids, text)
      }
    )
    connections.push(conn)
    await conn.start()
    return server
  }
  return { daemon, store, due, connect }
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('the WeCom direct-chat welcome', () => {
  it('welcomes the built-in preset’s empty, On chat once, as text under the event’s req_id, and never after a new connection', async () => {
    const w = await world()
    const first = await w.connect()
    first.last.enterChat('req-enter-1', 'user-alice')
    await vi.waitFor(() => expect(first.last.frames('aibot_respond_welcome_msg')).toHaveLength(1))
    const [frame] = first.last.frames('aibot_respond_welcome_msg')
    expect(frame!.headers.req_id).toBe('req-enter-1')
    expect(frame!.body).toEqual({ msgtype: 'text', text: { content: DM_WELCOME_TEXT } })
    // The next day's event, on this connection and on a new one, finds the recorded welcome.
    first.last.enterChat('req-enter-2', 'user-alice')
    await vi.waitFor(async () => expect(await w.due()).toBeUndefined())
    const second = await w.connect()
    second.last.enterChat('req-enter-3', 'user-alice')
    await settle()
    expect(second.last.frames('aibot_respond_welcome_msg')).toHaveLength(0)
    expect(first.last.frames('aibot_respond_welcome_msg')).toHaveLength(1)
  })

  it('does not welcome a chat that already holds a message', async () => {
    const w = await world()
    await w.store.appendTranscript({
      channel: transcriptChannelKey('dm:user-alice', w.daemon.transportScopeForIntegrationIds(['int-a'])),
      thread: 'dm',
      ts: '1',
      sender: 'user-alice',
      kind: 'text',
      text: 'hello'
    })
    expect(await w.due()).toBeUndefined()
  })

  it.each<[string, AgentOpts]>([
    ['a custom agent', { builtin: false }],
    ['a paused agent', { pause: true }],
    ['an inactive agent', { status: 'disabled' }],
    ['a chat switched Off', { core: { mutedChannels: ['dm:user-alice'] } }],
    ['a Restricted chat without a grant', { core: { gated: true } }]
  ])('sends nothing for %s', async (_how, opts) => {
    const w = await world([agent(opts)])
    expect(await w.due()).toBeUndefined()
  })

  it('sends nothing for a bot shared by several agents', async () => {
    const w = await world([agent(), agent({ id: 'agent-b' })])
    expect(await w.due()).toBeUndefined()
  })
})
