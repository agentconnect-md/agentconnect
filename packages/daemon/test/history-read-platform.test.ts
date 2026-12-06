// getChannelHistory on another platform: the read rule judges the bot the handler reads through, as on the session's own.
import { describe, expect, it, vi } from 'vitest'
import { NOT_SHARED_HERE, type ReadAsker, type ReadLookups } from '../src/assistant/place-access.js'
import type { MessageGateway, SessionContext } from '../src/mcp/ops/context.js'
import { executeTool, type OpsDeps } from '../src/mcp/ops.js'
import type { SessionRecord } from '../src/store/local-store.js'

const SLACK = 'int-slack'
const PRIVATE = 'G_PRIVATE'
const asker: ReadAsker = { kind: 'console', userId: 'user-alice' }

/** A Telegram session of an agent that also has a Slack bot. */
const session = {
  agentId: 'agent',
  platform: 'telegram',
  integrationId: 'int-tg',
  channel: '-100123',
  thread: 'root',
  deliveryThread: 'root',
  isDm: false,
  tools: [],
  integrations: [
    { id: 'int-tg', platform: 'telegram' },
    { id: SLACK, platform: 'slack' }
  ]
} as unknown as SessionContext

/** The Slack bot's connection: G_PRIVATE is a private channel with one message. */
function slackGateway(): MessageGateway & { getChannelHistory: ReturnType<typeof vi.fn> } {
  return {
    getChannelInfo: async (id: string) => ({ id, name: 'deals', isPrivate: true }),
    getChannelHistory: vi.fn(async () => ({
      messages: [{ sender: 'U_BOB', ts: '100.1', text: 'hello', isBot: false }],
      hasMore: false
    }))
  } as unknown as MessageGateway & { getChannelHistory: ReturnType<typeof vi.fn> }
}

/** The console user linked Slack account U_ALICE, a member of G_PRIVATE only when `member`; the console shows every session it is asked about. */
function world(member: boolean, agentSessionThere: boolean) {
  const gw = slackGateway()
  const lookups: ReadLookups = {
    member: async (_bot, channel, user) => member && channel === PRIVATE && user === 'U_ALICE',
    fullMember: async () => true,
    console: async (_asker, sessions) => ({ asker: 'linked', visible: new Set(sessions) }),
    linked: async (bot) => (bot === SLACK ? 'U_ALICE' : null)
  }
  const row = { platform: 'slack', sessionId: 'session-there', conversationKind: 'channel' } as unknown as SessionRecord
  const deps = {
    gatewayFor: (id: string) => (id === SLACK ? gw : undefined),
    readAskers: async () => ({ people: [asker], nobody: false }),
    readLookups: () => lookups,
    placeStore: { latestSession: async () => (agentSessionThere ? row : undefined) }
  } as unknown as OpsDeps
  return { gw, deps }
}

const reads = [
  { platform: 'slack', channel: PRIVATE },
  { platform: 'slack', integrationId: SLACK, channel: PRIVATE }
]

describe('getChannelHistory on another platform', () => {
  it('reads a private conversation for a linked member the agent has no session with, with its private-source note', async () => {
    for (const args of reads) {
      const { gw, deps } = world(true, false)
      const page = (await executeTool(session, 'getChannelHistory', args, deps)) as {
        privateSource?: string
        messages: { text: string }[]
      }
      expect(page.messages.map((m) => m.text)).toEqual(['hello'])
      expect(page.privateSource).toBeDefined()
      expect(gw.getChannelHistory).toHaveBeenCalledWith(PRIVATE, {})
    }
  })

  it('refuses a linked non-member though the console shows the agent’s session there, with or without the bot named', async () => {
    for (const args of reads) {
      const { gw, deps } = world(false, true)
      await expect(executeTool(session, 'getChannelHistory', args, deps)).rejects.toThrow(NOT_SHARED_HERE)
      expect(gw.getChannelHistory).not.toHaveBeenCalled()
    }
  })
})
