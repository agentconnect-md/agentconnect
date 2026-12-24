// Archived conversations under the read and write rules (wecom-conversation-archive.md §4): an organization owner reads them, nobody else yet.
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { READ_ACCESS_V1_FEATURE, type AgentReadAccess } from '@agentconnect.md/protocol'
import {
  CLOSED_LOOKUPS,
  NOBODY,
  NOT_SHARED_HERE,
  askerMayRead,
  checkPlaceRead,
  isPrivateSource,
  privateSourceNote,
  readRefusal,
  type ReadAsker,
  type ReadLookups,
  type TurnAskers
} from '../src/assistant/place-access.js'
import type { CronDef, Integration } from '../src/agents/agent-schema.js'
import type { MessageGateway, SessionContext } from '../src/mcp/ops/context.js'
import { executeTool, type OpsDeps } from '../src/mcp/ops.js'
import {
  archivedReadScope,
  assertPlaceRead,
  describePlace,
  judgePlaceRead,
  judgePlaceWrite,
  type PlaceAccessDeps
} from '../src/mcp/ops/place-gate.js'
import { listChannels } from '../src/mcp/ops/platform-reads.js'
import { toolsForIntegrations } from '../src/mcp/tools.js'
import { offersChannelHistory } from '../src/platforms/read-ports.js'
import type { PlatformChannelListOptions } from '../src/platforms/contract.js'
import { WeComConnection } from '../src/platforms/wecom/connection.js'
import { CpCronRegistry } from '../src/cp/cp-cron.js'
import { buildSyntheticMessage } from '../src/scheduler/scheduler.js'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { LocalStore, sessionKey } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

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

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)])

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

/** The same, with `user-owner` an owner of the organization for as long as `owners` says so. */
function withOwners(owners = new Set(['user-owner'])): ReadLookups & { owner: ReturnType<typeof vi.fn> } {
  return {
    ...generous,
    owner: vi.fn(async (asker: ReadAsker) => asker.kind === 'console' && owners.has(asker.userId))
  }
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

function deps(
  askers: TurnAskers,
  gw = gateway(),
  lookups: ReadLookups = generous
): PlaceAccessDeps & { gw: ReturnType<typeof gateway> } {
  return {
    gw,
    gatewayFor: (id: string) => (id === INT ? gw : undefined),
    readAskers: async () => askers,
    readLookups: () => lookups,
    targetExternal: async () => false
  } as unknown as PlaceAccessDeps & { gw: ReturnType<typeof gateway> }
}

describe('an archived conversation under the read rule', () => {
  it('is described as a private place its bot vouches for as archived', async () => {
    const source = await describePlace({ platform: 'wecom', channel: ARCHIVED }, undefined, INT, deps(NOBODY))
    expect(source).toMatchObject({ archived: true, kind: 'group_dm', private: true })
    expect(privateSourceNote(source)).toContain('the archived conversation')
  })

  it('is refused to anyone but an owner, however generous the platform and console answers are', async () => {
    const source = { platform: 'wecom', channel: ARCHIVED, kind: 'group_dm' as const, private: true, archived: true }
    for (const asker of [member, consoleUser]) expect(await askerMayRead(asker, source, INT, generous)).toBe(false)
    const lookups = withOwners()
    expect(await askerMayRead(consoleUser, source, INT, lookups)).toBe(true)
    // A member waits on the id mapping, and a console user who is not an owner reads none of it.
    expect(await askerMayRead(member, source, INT, lookups)).toBe(false)
    expect(await askerMayRead({ kind: 'console', userId: 'user-member' }, source, INT, lookups)).toBe(false)
    const judge = (askers: TurnAskers, l: ReadLookups = generous) =>
      readRefusal(source, askers, (asker) => askerMayRead(asker, source, INT, l), true)
    expect(await judge(people(member))).toBe('private')
    expect(await judge(people(consoleUser))).toBe('private')
    expect(await judge(NOBODY)).toBe('private')
    expect(await judge(people(consoleUser), lookups)).toBeUndefined()
    // Every person on the turn must be an owner, and a turn no person is behind reads none.
    expect(await judge(people(consoleUser, member), lookups)).toBe('private')
    expect(await judge(NOBODY, lookups)).toBe('private')
    expect(await judge({ people: [consoleUser], nobody: true }, lookups)).toBe('private')
    // A role the Control Plane cannot answer opens nothing.
    const failing = { ...generous, owner: async () => Promise.reject(new Error('control plane unreachable')) }
    expect(await judge(people(consoleUser), failing)).toBe('private')
  })

  it('keeps its private-source note whatever it could be described as', async () => {
    const source = { platform: 'wecom', channel: ARCHIVED, archived: true }
    expect(isPrivateSource(source)).toBe(true)
    const owned = deps(people(consoleUser), gateway(), withOwners())
    const verdict = await judgePlaceRead(ctx, 'getChannelHistory', source, INT, owned)
    expect(verdict).toEqual({ privateSource: privateSourceNote(source) })
    expect(privateSourceNote(source)).toContain('the archived conversation')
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
    // There too an owner reads it, with the note.
    const owned = deps(people(consoleUser), gateway(), withOwners())
    expect(await assertPlaceRead(onArchived, 'getChannelHistory', {}, owned)).toContain('the archived conversation')
  })

  it('grants the whole archive as a listing scope to owners only', async () => {
    const lookups = withOwners()
    expect(await archivedReadScope(ctx, deps(people(consoleUser), gateway(), lookups))).toBe('all')
    for (const askers of [
      people(member),
      people(member, consoleUser),
      people({ kind: 'console', userId: 'x' }),
      NOBODY
    ])
      expect(await archivedReadScope(ctx, deps(askers, gateway(), lookups))).toBeUndefined()
    for (const askers of [people(member), people(consoleUser), NOBODY])
      expect(await archivedReadScope(ctx, deps(askers))).toBeUndefined()
    expect(await archivedReadScope(ctx, { readLookups: () => CLOSED_LOOKUPS })).toBeUndefined()
    const failing = { ...generous, owner: async () => Promise.reject(new Error('control plane unreachable')) }
    expect(await archivedReadScope(ctx, deps(people(consoleUser), gateway(), failing))).toBeUndefined()
  })

  it('keeps archived conversations out of listChannels for anyone else, and asks the connection for none', async () => {
    const d = deps(people(consoleUser))
    const result = (await listChannels(ctx, { activeSince: '2026-12-01T00:00:00Z' }, d as never)) as {
      channels: { id: string }[]
    }
    expect(result.channels.map((c) => c.id)).toEqual(['chat-example-group'])
    expect(d.gw.listChannels).toHaveBeenCalledWith(undefined)
  })

  it('lists every archived conversation for an owner, with and without activeSince', async () => {
    const d = deps(people(consoleUser), gateway(), withOwners())
    const since = (await listChannels(ctx, { activeSince: '2026-12-01T00:00:00Z' }, d as never)) as {
      channels: { id: string }[]
    }
    expect(since.channels.map((c) => c.id)).toEqual(['chat-example-group', ARCHIVED])
    expect(d.gw.listChannels).toHaveBeenLastCalledWith({ archived: 'all', activeSince: '2026-12-01T00:00:00Z' })
    await listChannels(ctx, {}, d as never)
    expect(d.gw.listChannels).toHaveBeenLastCalledWith({ archived: 'all' })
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

describe('an owner reading the archive through the tools, against a fake server', () => {
  const TOKEN = 'archive-token-placeholder'
  const connections: WeComConnection[] = []
  afterEach(async () => {
    for (const conn of connections.splice(0)) await conn.stop()
  })

  /** A WeCom connection whose archive answers from memory; every request it makes is recorded. */
  function world(askers: () => TurnAskers, lookups: ReadLookups) {
    const seen: URL[] = []
    const answer = (url: URL): unknown => {
      if (url.pathname === '/v1/status') return { state: 'pulling', lastPulledAt: null, egressAddresses: [] }
      if (url.pathname === '/v1/conversations')
        return {
          conversations: [
            {
              key: 'conversation-key',
              kind: 'group',
              participants: [{ id: 'member-a', kind: 'member' }],
              lastActivityAt: '2026-12-02T08:15:30.123Z'
            }
          ]
        }
      const first = !url.searchParams.has('cursor')
      return {
        messages: [
          {
            id: first ? 'm2' : 'm1',
            sentAt: first ? '2026-12-02T08:15:30.123Z' : '2026-12-02T08:00:00.000Z',
            sender: { id: 'contact-b', kind: 'contact' },
            kind: 'text',
            text: first ? 'second' : 'first'
          }
        ],
        ...(first ? { nextCursor: 'page-2' } : {})
      }
    }
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      seen.push(url)
      // Item 0 is an image; item 1 a file declared as an image, with a name.
      if (url.pathname.endsWith('/media')) return new Response(PNG, { headers: { 'content-type': 'image/png' } })
      if (url.pathname.endsWith('/media/1'))
        return new Response(Buffer.from('%PDF-1.7'), {
          headers: { 'content-type': 'image/png', 'content-disposition': "attachment; filename*=UTF-8''plan.pdf" }
        })
      if (url.pathname.includes('/media/')) return new Response('{}', { status: 404 })
      return new Response(JSON.stringify(answer(url)), { status: 200 })
    })
    const conn = new WeComConnection(
      {
        botId: 'aibot-example',
        secret: 'secret-placeholder',
        integrations: [{ agentId: 'agent', integrationId: INT }],
        archive: { serverUrl: 'https://archive.example.test', token: TOKEN, notes: { enabled: true, quietMinutes: 30 } }
      },
      {
        onMessage: () => undefined,
        log: quietLog,
        createSocket: new FakeWeComServer().createSocket,
        archiveClient: { policy: () => ({ allowPrivate: true, allowedHosts: new Set() }), fetchImpl }
      }
    )
    connections.push(conn)
    const opsDeps = {
      gatewayFor: (id: string) => (id === INT ? conn : undefined),
      readAskers: async () => askers(),
      readLookups: () => lookups
    } as unknown as OpsDeps
    const reads = () => seen.filter((url) => url.pathname !== '/v1/status')
    return { conn, opsDeps, reads }
  }

  const session = { ...ctx, integrations: [{ id: INT, platform: 'wecom' }] } as SessionContext
  type Listed = { channels: { id: string; readOnly?: boolean }[] }
  type Page = { privateSource?: string; messages: { text: string }[]; nextCursor?: string }

  it('lists without a participant filter and reads every page with its private-source note', async () => {
    const lookups = withOwners()
    const w = world(() => people(consoleUser), lookups)
    for (const args of [{}, { activeSince: '2026-12-01T00:00:00Z' }]) {
      const listed = (await executeTool(session, 'listChannels', args, w.opsDeps)) as Listed
      expect(listed.channels.filter((c) => c.readOnly).map((c) => c.id)).toEqual([ARCHIVED])
      const asked = w.reads().at(-1)!
      expect(asked.pathname).toBe('/v1/conversations')
      expect(asked.searchParams.has('participant')).toBe(false)
      expect(asked.searchParams.get('activeSince')).toBe(args.activeSince ?? null)
      const first = (await executeTool(
        session,
        'getChannelHistory',
        { channel: ARCHIVED, ...(args.activeSince ? { oldest: args.activeSince } : {}) },
        w.opsDeps
      )) as Page
      const second = (await executeTool(
        session,
        'getChannelHistory',
        { channel: ARCHIVED, cursor: first.nextCursor },
        w.opsDeps
      )) as Page
      expect([first, second].map((page) => page.messages.map((m) => m.text))).toEqual([['second'], ['first']])
      for (const page of [first, second]) expect(page.privateSource).toContain('the archived conversation')
      expect(Object.keys(first)[0]).toBe('privateSource')
    }
    expect(w.reads().map((url) => url.pathname)).toEqual([
      '/v1/conversations',
      '/v1/conversations/conversation-key/messages',
      '/v1/conversations/conversation-key/messages',
      '/v1/conversations',
      '/v1/conversations/conversation-key/messages',
      '/v1/conversations/conversation-key/messages'
    ])
  })

  it('reads an item a message holds for an owner: an image viewable, any other file saved under its name', async () => {
    const w = world(() => people(consoleUser), withOwners())
    const saved: { name: string; bytes: Buffer }[] = []
    const opsDeps = {
      ...w.opsDeps,
      saveAttachment: async (_ctx: SessionContext, name: string, bytes: Buffer) => {
        saved.push({ name, bytes })
        return { ok: true as const, path: `uploads/${name}`, name }
      }
    } as unknown as OpsDeps
    type Blocks = { mcpContent: { type: string; text?: string; data?: string; mimeType?: string }[] }
    const read = (index: number) =>
      executeTool(session, 'getChannelHistory', { channel: ARCHIVED, attachment: { messageId: 'm2', index } }, opsDeps)
    const image = (await read(0)) as Blocks
    expect(image.mcpContent[0]!.text).toContain('the archived conversation')
    expect(image.mcpContent[1]).toEqual({ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' })
    // Declared an image, but its bytes are not one: never shown as an image.
    const file = (await read(1)) as Blocks
    expect(file.mcpContent.map((b) => b.type)).toEqual(['text', 'text'])
    expect(saved).toEqual([{ name: 'plan.pdf', bytes: Buffer.from('%PDF-1.7') }])
    await expect(read(2)).rejects.toThrow('holds no attachment with this index')
    expect(w.reads().map((url) => url.pathname)).toEqual([
      '/v1/conversations/conversation-key/messages/m2/media',
      '/v1/conversations/conversation-key/messages/m2/media/1',
      '/v1/conversations/conversation-key/messages/m2/media/2'
    ])
  })

  it('asks the server for no item on behalf of anyone the read rule refuses', async () => {
    for (const askers of [people(member), people({ kind: 'console', userId: 'user-member' }), NOBODY]) {
      const w = world(() => askers, withOwners())
      const attachment = { messageId: 'm2', index: 0 }
      await expect(
        executeTool(session, 'getChannelHistory', { channel: ARCHIVED, attachment }, w.opsDeps)
      ).rejects.toThrow(NOT_SHARED_HERE)
      expect(w.reads()).toEqual([])
    }
  })

  it('asks the server nothing for a member, a console user who is not an owner, or a run no person is behind', async () => {
    for (const askers of [people(member), people({ kind: 'console', userId: 'user-member' }), NOBODY]) {
      const w = world(() => askers, withOwners())
      const listed = (await executeTool(session, 'listChannels', { activeSince: '1764662400000' }, w.opsDeps)) as Listed
      expect(listed.channels.some((c) => c.readOnly)).toBe(false)
      await expect(executeTool(session, 'getChannelHistory', { channel: ARCHIVED }, w.opsDeps)).rejects.toThrow(
        NOT_SHARED_HERE
      )
      expect(w.reads()).toEqual([])
    }
  })

  it('reads one from a schedule with no target, whose session sits on another platform, when the call names WeCom', async () => {
    const w = world(() => people(consoleUser), withOwners())
    // A headless fire's session is keyed on the legacy Slack platform with no bot of its own (scheduler.ts).
    const headless = {
      ...ctx,
      platform: 'slack',
      integrationId: undefined,
      channel: 'cron:schedule-example',
      integrations: [{ id: INT, platform: 'wecom' }]
    } as unknown as SessionContext
    const listed = (await executeTool(headless, 'listChannels', { platform: 'wecom' }, w.opsDeps)) as Listed & {
      platform: string
    }
    expect(listed.platform).toBe('wecom')
    expect(listed.channels.filter((c) => c.readOnly).map((c) => c.id)).toEqual([ARCHIVED])
    const page = (await executeTool(
      headless,
      'getChannelHistory',
      { platform: listed.platform, channel: ARCHIVED },
      w.opsDeps
    )) as Page
    expect(page.messages.map((m) => m.text)).toEqual(['second'])
    expect(page.privateSource).toContain('the archived conversation')
    // Without it the call is on the session's platform, where the agent has no bot; a tool not routed by `platform` ignores it.
    await expect(executeTool(headless, 'getChannelHistory', { channel: ARCHIVED }, w.opsDeps)).rejects.toThrow(
      /no slack integration; its platforms are WeCom — pass `platform`/
    )
    await expect(
      executeTool(headless, 'getThreadHistory', { platform: 'wecom', channel: ARCHIVED, thread: 'm2' }, w.opsDeps)
    ).rejects.toThrow(NOT_SHARED_HERE)
    expect(w.reads().map((url) => url.pathname)).toEqual([
      '/v1/conversations',
      '/v1/conversations/conversation-key/messages'
    ])
  })

  it('checks the role at each read: an owner demoted between two reads is refused the second', async () => {
    const owners = new Set(['user-owner'])
    const lookups = withOwners(owners)
    const w = world(() => people(consoleUser), lookups)
    expect((await executeTool(session, 'getChannelHistory', { channel: ARCHIVED }, w.opsDeps)) as Page).toMatchObject({
      messages: [{ text: 'second' }]
    })
    owners.delete('user-owner')
    await expect(executeTool(session, 'getChannelHistory', { channel: ARCHIVED }, w.opsDeps)).rejects.toThrow(
      NOT_SHARED_HERE
    )
    const listed = (await executeTool(session, 'listChannels', {}, w.opsDeps)) as Listed
    expect(listed.channels.some((c) => c.readOnly)).toBe(false)
    expect(w.reads().map((url) => url.pathname)).toEqual(['/v1/conversations/conversation-key/messages'])
    expect(lookups.owner).toHaveBeenCalledTimes(3)
  })
})

describe('a scheduled run reads the archive as the person who last edited its schedule', () => {
  const OWNER = 'user-owner'
  const MEMBER = 'user-member'

  /** A daemon whose Control Plane names owners by the live role, asked through `agent/read-access`. */
  function world(owners: Set<string>, features = new Set([READ_ACCESS_V1_FEATURE])) {
    const daemon: any = new Daemon({ sandboxMechanism: null })
    const readAccess = vi.fn(async (req: AgentReadAccess) => {
      const userId = 'consoleUserId' in req.asker ? req.asker.consoleUserId : undefined
      return userId
        ? { asker: 'linked', visibleSessionIds: [], consoleUserId: userId, orgOwner: owners.has(userId) }
        : { asker: 'unidentifiable', visibleSessionIds: [] }
    })
    daemon.cpClient = { supportsServerFeature: (f: string) => features.has(f), readAccess }
    daemon.cpCrons = new CpCronRegistry(() => undefined)
    const cronId = 'cron-archive-digest'
    const run = { ...ctx, thread: 'cron-thread' } as SessionContext
    daemon.activeGateEntries.set(sessionKey('wecom', ctx.channel, run.thread, 'agent', undefined), {
      msg: {
        msgId: 'cron:1',
        traceId: 'cron:1',
        source: 'cron',
        platform: 'wecom',
        channel: ctx.channel,
        thread: run.thread,
        sender: { id: 'agent', isBot: true },
        text: 'read what is new in the archive',
        mentionedBots: [],
        isDm: false,
        cronRun: { cronId, firedAt: '2026-12-02T09:00:00.000Z' }
      },
      integrationId: INT
    })
    // The Control Plane sends the schedule again whenever its edits or its sharing change who it reads as.
    const edited = (askerUserId?: string) =>
      daemon.cpCrons.upsert({
        cronId,
        agentId: 'agent',
        schedule: '0 9 * * *',
        timezone: 'UTC',
        trigger: 'read what is new in the archive',
        enabled: true,
        ...(askerUserId ? { askerUserId } : {})
      })
    const scope = () =>
      archivedReadScope(run, {
        readAskers: (c: SessionContext) => daemon.readAskersFor(c),
        readLookups: (agentId: string) => daemon.placeMembers.lookupsFor(agentId)
      })
    const stop = () => daemon.activeGateEntries.clear()
    return { daemon, run, edited, scope, readAccess, stop }
  }

  it('saves the agent’s edit of a schedule as the one person its turn reads as, and as no one otherwise', async () => {
    const w = world(new Set([OWNER]))
    const save = {
      op: 'save',
      agentId: 'agent',
      cron: { cronId: 'cron-archive-digest', timezone: 'UTC', trigger: 'read all of it' }
    }
    const sent = async (at: SessionContext) => (await w.daemon.withCronAsker(at, save)).asker
    // An owner's schedule run reads as the owner, so its edit is the owner's.
    w.edited(OWNER)
    expect(await sent(w.run)).toEqual({ consoleUserId: OWNER })
    // A member's message makes the edit that member's.
    const chat = { ...ctx, thread: 'root' } as SessionContext
    const chatKey = sessionKey('wecom', ctx.channel, 'root', 'agent', undefined)
    const message = (userId: string) => ({
      msgId: `wecom:${userId}`,
      traceId: `wecom:${userId}`,
      source: 'user',
      platform: 'wecom',
      channel: ctx.channel,
      thread: 'root',
      sender: { id: userId, isBot: false },
      text: 'rewrite the archive schedule',
      mentionedBots: [],
      isDm: false
    })
    w.daemon.activeGateEntries.set(chatKey, { msg: message('user-alice'), integrationId: INT })
    expect(await sent(chat)).toEqual({ integrationId: INT, memberId: 'user-alice' })
    // Two people on one turn, or a run no person is behind, make no one's edit.
    w.daemon.activeGateEntries.get(chatKey).foldedMessages = [{ msg: message('user-bob'), integrationId: INT }]
    expect(await sent(chat)).toBeUndefined()
    w.edited()
    expect(await sent(w.run)).toBeUndefined()
    // A listing names the same person, here no one.
    expect(await w.daemon.withCronAsker(chat, { op: 'list', agentId: 'agent' })).toEqual({
      op: 'list',
      agentId: 'agent'
    })
    // The Control Plane then sends the schedule reading as the member, whose run reads no archived conversation.
    w.edited(MEMBER)
    expect(await w.scope()).toBeUndefined()
    w.stop()
  })

  it('reads every archived conversation for an owner’s schedule, and none once a member edits or reshares it', async () => {
    const w = world(new Set([OWNER]))
    w.edited(OWNER)
    expect(await w.scope()).toBe('all')
    expect(w.readAccess).toHaveBeenLastCalledWith(
      { agentId: 'agent', asker: { consoleUserId: OWNER }, sessionIds: [] },
      undefined
    )
    // A member's edit, a change to who can see it included, makes the run read as that member.
    w.edited(MEMBER)
    expect(await w.scope()).toBeUndefined()
    w.edited(OWNER)
    expect(await w.scope()).toBe('all')
    w.stop()
  })

  it('reads none for a schedule that records no person, or on a Control Plane that cannot answer', async () => {
    const w = world(new Set([OWNER]))
    w.edited()
    expect(await w.scope()).toBeUndefined()
    expect(w.readAccess).not.toHaveBeenCalled()
    w.stop()
    const older = world(new Set([OWNER]), new Set())
    older.edited(OWNER)
    expect(await older.scope()).toBeUndefined()
    older.stop()
  })

  it('asks the role afresh at each read, so a demotion holds from the next one', async () => {
    const owners = new Set([OWNER])
    const w = world(owners)
    w.edited(OWNER)
    expect(await w.scope()).toBe('all')
    owners.delete(OWNER)
    expect(await w.scope()).toBeUndefined()
    expect(w.readAccess).toHaveBeenCalledTimes(2)
    w.stop()
  })
})

describe('history offered by an integration’s configuration', () => {
  const wecom = (archive?: { serverUrl: string; token: string }): Integration =>
    ({
      id: INT,
      platform: 'wecom',
      config: { botId: 'aibot-example', secret: 'secret-placeholder', ...(archive ? { archive } : {}) }
    }) as Integration
  const archive = {
    serverUrl: 'https://archive.example.test',
    token: 'archive-token-placeholder',
    notes: { enabled: true, quietMinutes: 30 }
  }
  const names = (integrations: Integration[]) =>
    toolsForIntegrations(integrations, { currentPlatform: 'wecom' }).map((t) => t.name)

  it('offers getChannelHistory on WeCom only where the integration has both fields', () => {
    expect(offersChannelHistory('wecom', [wecom()])).toBe(false)
    expect(offersChannelHistory('wecom', [wecom(archive)])).toBe(true)
    expect(names([wecom()])).not.toContain('getChannelHistory')
    expect(names([wecom(archive)])).toContain('getChannelHistory')
  })

  it('offers getChannelHistory, routed to WeCom, to a schedule with no target of an agent whose only bot is WeCom', () => {
    const cron: CronDef = { id: 'c1', schedule: '0 * * * *', trigger: 'read the archive', enabled: true }
    const { msg } = buildSyntheticMessage('agent', cron, 'trace-1')
    // The offer follows the run's session platform, the legacy key a fire with no target gets.
    const tool = toolsForIntegrations([wecom(archive)], { currentPlatform: msg.platform }).find(
      (t) => t.name === 'getChannelHistory'
    )
    expect((tool?.inputSchema.properties as Record<string, { enum: string[] }>).platform?.enum).toEqual(['wecom'])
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

describe('the gap on an archived page', () => {
  it('carries the span the last status reported it did not keep', async () => {
    const gap = { from: '2026-11-20T00:00:00.000Z', to: '2026-11-22T00:00:00.000Z' }
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const body =
        url.pathname === '/v1/status'
          ? { state: 'pulling', lastPulledAt: null, gap, egressAddresses: [] }
          : { messages: [] }
      return new Response(JSON.stringify(body), { status: 200 })
    })
    const conn = new WeComConnection(
      {
        botId: 'aibot-example',
        secret: 'secret-placeholder',
        integrations: [{ agentId: 'agent', integrationId: INT }],
        archive: {
          serverUrl: 'https://archive.example.test',
          token: 'archive-token-placeholder',
          notes: { enabled: true, quietMinutes: 30 }
        }
      },
      {
        onMessage: () => undefined,
        log: quietLog,
        createSocket: new FakeWeComServer().createSocket,
        archiveClient: { policy: () => ({ allowPrivate: true, allowedHosts: new Set() }), fetchImpl }
      }
    )
    try {
      await conn.checkArchive()
      expect(await conn.getChannelHistory!('archive:conversation-key')).toEqual({ messages: [], hasMore: false, gap })
    } finally {
      await conn.stop()
    }
  })
})
