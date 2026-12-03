// Archived conversations under the read and write rules (wecom-conversation-archive.md §4): fail closed until the owner rule ships.
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import {
  CLOSED_LOOKUPS,
  NOBODY,
  NOT_SHARED_HERE,
  askerMayRead,
  checkPlaceRead,
  privateSourceNote,
  readRefusal,
  type ReadAsker,
  type ReadLookups,
  type TurnAskers
} from '../src/assistant/place-access.js'
import type { Integration } from '../src/agents/agent-schema.js'
import type { MessageGateway, SessionContext } from '../src/mcp/ops/context.js'
import {
  archivedReadScope,
  assertPlaceRead,
  describePlace,
  judgePlaceWrite,
  type PlaceAccessDeps
} from '../src/mcp/ops/place-gate.js'
import { listChannels } from '../src/mcp/ops/platform-reads.js'
import { toolsForIntegrations } from '../src/mcp/tools.js'
import { offersChannelHistory } from '../src/platforms/read-ports.js'
import type { PlatformChannelListOptions } from '../src/platforms/contract.js'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { LocalStore } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'

const INT = 'int-wecom'
const ARCHIVED = 'archive:conversation-key'
const ctx = {
  agentId: 'agent',
  platform: 'wecom',
  integrationId: INT,
  channel: 'chat-example-group',
  thread: 'root',
  deliveryThread: 'root',
  isDm: false,
  tools: []
} as SessionContext

const member: ReadAsker = { kind: 'member', platform: 'wecom', integrationId: INT, userId: 'user-alice' }
const consoleUser: ReadAsker = { kind: 'console', userId: 'user-owner' }
const people = (...p: ReadAsker[]): TurnAskers => ({ people: p, nobody: false })

/** Lookups that would open everything they are asked about, so only the archive's own rule can refuse. */
const generous: ReadLookups = {
  member: async () => true,
  fullMember: async () => true,
  console: async (_asker, sessions) => ({ asker: 'linked', visible: new Set(sessions) }),
  linked: async () => 'user-alice'
}

/** A WeCom connection's gateway slice: every `archive:` id names an archived conversation, which it lists when asked. */
function gateway(): MessageGateway & { listChannels: ReturnType<typeof vi.fn> } {
  return {
    isArchivedConversation: (channel: string) => channel.startsWith('archive:'),
    getChannelInfo: async (channel: string) => ({ id: channel, isIm: false, isMpim: true, isPrivate: true }),
    getChannelHistory: async () => ({ messages: [], hasMore: false }),
    listChannels: vi.fn(async (options?: PlatformChannelListOptions) => [
      { id: 'chat-example-group', isPrivate: true },
      ...(options?.archived ? [{ id: ARCHIVED, isPrivate: true, readOnly: true }] : [])
    ]),
    listMembers: async () => [],
    getUserProfile: async (user: string) => ({ id: user }),
    postMessage: async () => 'sent',
    downloadFile: async () => null
  } as unknown as MessageGateway & { listChannels: ReturnType<typeof vi.fn> }
}

function deps(askers: TurnAskers, gw = gateway()): PlaceAccessDeps & { gw: ReturnType<typeof gateway> } {
  return {
    gw,
    gatewayFor: (id: string) => (id === INT ? gw : undefined),
    readAskers: async () => askers,
    readLookups: () => generous,
    targetExternal: async () => false
  } as unknown as PlaceAccessDeps & { gw: ReturnType<typeof gateway> }
}

describe('an archived conversation under the read rule', () => {
  it('is described as a private place its bot vouches for as archived', async () => {
    const source = await describePlace({ platform: 'wecom', channel: ARCHIVED }, undefined, INT, deps(NOBODY))
    expect(source).toMatchObject({ archived: true, kind: 'group_dm', private: true })
    expect(privateSourceNote(source)).toContain('the archived conversation')
  })

  it('is refused to every asker, however generous the platform and console answers are', async () => {
    const source = { platform: 'wecom', channel: ARCHIVED, kind: 'group_dm' as const, private: true, archived: true }
    for (const asker of [member, consoleUser]) expect(await askerMayRead(asker, source, INT, generous)).toBe(false)
    const judge = (askers: TurnAskers) =>
      readRefusal(source, askers, (asker) => askerMayRead(asker, source, INT, generous), true)
    expect(await judge(people(member))).toBe('private')
    expect(await judge(people(consoleUser))).toBe('private')
    expect(await judge(NOBODY)).toBe('private')
  })

  it('refuses getChannelHistory on one with the one answer, for a member, a console user and a run no one started', async () => {
    for (const askers of [people(member), people(consoleUser), NOBODY]) {
      await expect(assertPlaceRead(ctx, 'getChannelHistory', { channel: ARCHIVED }, deps(askers))).rejects.toThrow(
        NOT_SHARED_HERE
      )
    }
  })

  it('is no exception as the session\u2019s own conversation: a session keyed on an archived id still asks the archive rule', async () => {
    const onArchived = { ...ctx, channel: ARCHIVED } as SessionContext
    for (const askers of [people(member), people(consoleUser), NOBODY]) {
      for (const args of [{}, { channel: ARCHIVED }])
        await expect(assertPlaceRead(onArchived, 'getChannelHistory', args, deps(askers))).rejects.toThrow(
          NOT_SHARED_HERE
        )
    }
    // The rule itself, not only the gate: the current conversation shortcut does not cover an archived source.
    const source = { platform: 'wecom', channel: ARCHIVED, kind: 'group_dm' as const, private: true, archived: true }
    const refusal = await checkPlaceRead(
      'getChannelHistory',
      { platform: 'wecom', channel: ARCHIVED },
      source,
      people(consoleUser),
      (asker) => askerMayRead(asker, source, INT, generous),
      true,
      { refused: () => undefined }
    )
    expect(refusal).toBe('private')
  })

  it('grants no listing scope to anyone yet', async () => {
    for (const askers of [people(member), people(consoleUser), people(member, consoleUser), NOBODY])
      expect(await archivedReadScope(ctx, deps(askers))).toBeUndefined()
    expect(await archivedReadScope(ctx, { readLookups: () => CLOSED_LOOKUPS })).toBeUndefined()
  })

  it('keeps archived conversations out of listChannels, and asks the connection for none', async () => {
    const d = deps(people(consoleUser))
    const result = (await listChannels(ctx, { activeSince: '2026-12-01T00:00:00Z' }, d as never)) as {
      channels: { id: string }[]
    }
    expect(result.channels.map((c) => c.id)).toEqual(['chat-example-group'])
    expect(d.gw.listChannels).toHaveBeenCalledWith(undefined)
  })
})

describe('an archived conversation under the write rule', () => {
  it('is never a send target, even for a person the rule would otherwise let post', async () => {
    const target = { kind: 'conversation' as const, platform: 'wecom', integrationId: INT, channel: ARCHIVED }
    await expect(judgePlaceWrite(ctx, 'sendMessage', target, deps(people(member)))).rejects.toThrow(
      "I can't post there from here"
    )
    // Named without a bot, it is still recognized through the agent's bot on that platform.
    const unnamed = { kind: 'conversation' as const, platform: 'wecom', channel: ARCHIVED }
    await expect(judgePlaceWrite(ctx, 'sendMessage', unnamed, deps(people(consoleUser)))).rejects.toThrow(
      "I can't post there from here"
    )
  })
})

describe('history offered by an integration’s configuration', () => {
  const wecom = (archive?: { serverUrl: string; token: string }): Integration =>
    ({
      id: INT,
      platform: 'wecom',
      config: { botId: 'aibot-example', secret: 'secret-placeholder', ...(archive ? { archive } : {}) }
    }) as Integration
  const archive = { serverUrl: 'https://archive.example.test', token: 'archive-token-placeholder' }
  const names = (integrations: Integration[]) =>
    toolsForIntegrations(integrations, { currentPlatform: 'wecom' }).map((t) => t.name)

  it('offers getChannelHistory on WeCom only where the integration has both fields', () => {
    expect(offersChannelHistory('wecom', [wecom()])).toBe(false)
    expect(offersChannelHistory('wecom', [wecom(archive)])).toBe(true)
    expect(names([wecom()])).not.toContain('getChannelHistory')
    expect(names([wecom(archive)])).toContain('getChannelHistory')
  })

  it('keeps a platform that declares history statically unchanged', () => {
    expect(offersChannelHistory('slack', [])).toBe(true)
    expect(offersChannelHistory('telegram', [])).toBe(false)
  })

  it('describes activeSince on listChannels', () => {
    const tool = toolsForIntegrations([wecom()], { currentPlatform: 'wecom' }).find((t) => t.name === 'listChannels')
    expect(JSON.stringify(tool?.inputSchema)).toContain('activeSince')
  })
})

describe('a fire aimed at an archived conversation', () => {
  async function world() {
    const daemon: any = new Daemon({ sandboxMechanism: null })
    const store = await LocalStore.open({ database: SqliteAsyncDatabase.adopt(new DatabaseSync(':memory:')) })
    daemon.store = store
    daemon.agents.set('agent', {
      id: 'agent',
      name: 'Butler',
      chatActions: 'talk',
      integrations: [
        {
          id: INT,
          platform: 'wecom',
          core: {
            mode: 'direct',
            bindRules: [],
            mutedChannels: [],
            gated: false,
            sessionModes: [],
            externalChannels: [],
            decisions: { bindings: [], definitions: [] }
          },
          config: {}
        }
      ]
    })
    const conn = {
      isArchivedConversation: (channel: string) => channel.startsWith('archive:'),
      postMessage: vi.fn(async () => 'post-1'),
      getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: false })),
      listMembers: vi.fn(async () => [])
    }
    daemon.weComConnByIntegration.set(INT, conn)
    return { daemon, store, conn }
  }

  const fire = (source: 'cron' | 'hook', channel: string) =>
    ({
      msgId: `${source}:1`,
      traceId: `${source}:1`,
      source,
      platform: 'wecom',
      channel,
      thread: 'root',
      sender: { id: source, isBot: true },
      text: 'read the archive',
      mentionedBots: [],
      isDm: false
    }) as NormalizedMessage

  it('starts no session for a schedule or a hook, and posts nothing', async () => {
    const w = await world()
    for (const source of ['cron', 'hook'] as const) {
      const result = await w.daemon.anchorTrigger(
        'agent',
        fire(source, ARCHIVED),
        { channel: ARCHIVED, integrationId: INT },
        'A run fired',
        `${source} "c1"`
      )
      expect(result).toMatchObject({ message: null, postAttempted: false, notStarted: { status: 'failed' } })
    }
    // A fire continuing a named thread there is refused the same way.
    const continued = await w.daemon.anchorTrigger(
      'agent',
      fire('hook', ARCHIVED),
      { channel: ARCHIVED, integrationId: INT },
      'A run fired',
      'hook "h1"',
      undefined,
      'thread-1'
    )
    expect(continued).toMatchObject({ message: null, notStarted: { status: 'failed' } })
    expect(w.conn.postMessage).not.toHaveBeenCalled()
    expect(await w.store.listSessions('agent')).toEqual([])
    await w.store.close()
  })

  it('still anchors a fire aimed at one of the bot\u2019s own conversations', async () => {
    const w = await world()
    const result = await w.daemon.anchorTrigger(
      'agent',
      fire('cron', 'chat-example-group'),
      { channel: 'chat-example-group', integrationId: INT },
      'A run fired',
      'cron "c1"'
    )
    expect(result.message).not.toBeNull()
    expect(w.conn.postMessage).toHaveBeenCalledWith('chat-example-group', 'A run fired')
    await w.store.close()
  })
})
