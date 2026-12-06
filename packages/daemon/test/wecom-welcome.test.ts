import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LoadedAgent } from '../src/agents/load-agents.js'
import type { Welcome } from '../src/platforms/contract.js'
import { WeComConnection, weComWelcomeText } from '../src/platforms/wecom/connection.js'
import { buildWelcome, firstVisitWelcome } from '../src/platforms/welcome.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

const BOT = 'aibot-example'
const CONSOLE = 'https://console.example.test/agents/agent-a'

const connections: WeComConnection[] = []
afterEach(async () => {
  for (const conn of connections.splice(0)) await conn.stop()
})

function setup(onEnterChat: (userId: string) => Promise<Welcome | undefined>) {
  const server = new FakeWeComServer()
  const entries: string[] = []
  const conn = new WeComConnection(
    { botId: BOT, secret: 'secret-placeholder', integrations: [{ agentId: 'agent-a', integrationId: 'int-a' }] },
    {
      onMessage: () => {},
      log: quietLog,
      createSocket: server.createSocket,
      onEnterChat: async (userId) => {
        entries.push(userId)
        return await onEnterChat(userId)
      }
    }
  )
  connections.push(conn)
  return { server, conn, entries }
}

function agent(opts: { id?: string; pause?: boolean; mutedChannels?: string[] } = {}): LoadedAgent {
  return {
    id: opts.id ?? 'agent-a',
    ...(opts.pause ? { pause: true } : {}),
    integrations: [
      {
        id: 'int-a',
        platform: 'wecom',
        core: { bindRules: [], ...(opts.mutedChannels ? { mutedChannels: opts.mutedChannels } : {}) },
        config: { botId: BOT, secret: 'secret-placeholder' }
      }
    ]
  } as unknown as LoadedAgent
}

const visit = (agents: LoadedAgent[], hasSession = false) =>
  firstVisitWelcome({
    agents,
    platform: 'wecom',
    channel: 'dm:user-alice',
    integrationIds: ['int-a'],
    hasSession: async () => hasSession,
    consoleUrl: () => CONSOLE
  })

const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('the WeCom welcome on a first visit', () => {
  it('greets a member once under the enter_chat req_id, as plain text', async () => {
    const welcome = buildWelcome({ isDm: true, enabled: true, consoleUrl: CONSOLE })
    const { server, conn, entries } = setup(async () => welcome)
    await conn.start()
    server.last.enterChat('req-enter-1', 'user-alice')
    await vi.waitFor(() => expect(server.last.frames('aibot_respond_welcome_msg')).toHaveLength(1))
    const [frame] = server.last.frames('aibot_respond_welcome_msg')
    expect(frame!.headers.req_id).toBe('req-enter-1')
    expect(frame!.body).toEqual({ msgtype: 'text', text: { content: weComWelcomeText(welcome) } })
    expect(weComWelcomeText(welcome)).toContain(`Open AgentConnect: ${CONSOLE}`)
    // A redelivered event, or reopening the chat, does not greet twice.
    server.last.enterChat('req-enter-1', 'user-alice')
    server.last.enterChat('req-enter-2', 'user-alice')
    await settle()
    expect(entries).toEqual(['user-alice'])
    expect(server.last.frames('aibot_respond_welcome_msg')).toHaveLength(1)
  })

  it('sends nothing when core has no welcome due', async () => {
    const { server, conn, entries } = setup(async () => undefined)
    await conn.start()
    server.last.enterChat('req-enter-1', 'user-bob')
    await vi.waitFor(() => expect(entries).toEqual(['user-bob']))
    await settle()
    expect(server.last.frames('aibot_respond_welcome_msg')).toHaveLength(0)
  })

  it('greets any agent serving the bot when the member has no session there', async () => {
    expect(await visit([agent()])).toEqual(buildWelcome({ isDm: true, enabled: true, consoleUrl: CONSOLE }))
  })

  it('does not greet a member who already has a session with the bot', async () => {
    expect(await visit([agent()], true)).toBeUndefined()
  })

  it('says a paused agent, or one muted in this chat, is not enabled here yet', async () => {
    const off = buildWelcome({ isDm: true, enabled: false, consoleUrl: CONSOLE })
    expect(await visit([agent({ pause: true })])).toEqual(off)
    expect(await visit([agent({ mutedChannels: ['dm:user-alice'] })])).toEqual(off)
  })

  it('does not guess between several agents sharing one bot', async () => {
    expect(await visit([agent(), agent({ id: 'agent-b' })])).toBeUndefined()
  })
})
