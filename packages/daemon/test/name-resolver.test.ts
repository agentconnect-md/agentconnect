import { describe, it, expect, vi } from 'vitest'
import { SlackNameResolver } from '../src/slack/name-resolver.js'
import type { SlackConnection } from '../src/slack/connection.js'
import { ChannelNameResolver, type ChannelInfoSource } from '../src/messages/channel-name-resolver.js'

// The resolver only touches getChannelInfo/getUserProfile/getBotProfile.
function fakeConn(over: Partial<Pick<SlackConnection, 'getChannelInfo' | 'getUserProfile' | 'getBotProfile'>> = {}) {
  return {
    getBotProfile: vi.fn(async () => ({
      name: 'release-notes',
      avatarUrl: 'https://avatars.example.test/release-notes.png'
    })),
    getChannelInfo: vi.fn(async (id: string) => ({ id, name: 'deploys' })),
    getUserProfile: vi.fn(async (id: string) => ({
      id,
      name: 'dana',
      realName: 'Dana Reyes',
      avatarUrl: 'https://avatars.example.test/dana.png'
    })),
    ...over
  } as unknown as SlackConnection & {
    getChannelInfo: ReturnType<typeof vi.fn>
    getUserProfile: ReturnType<typeof vi.fn>
    getBotProfile: ReturnType<typeof vi.fn>
  }
}

const msg = (channel: string, id: string, isBot = false) => ({ channel, sender: { id, isBot } })

const flush = () => new Promise((r) => setImmediate(r))

describe('SlackNameResolver', () => {
  it('resolves channel + human sender once and saves realName over handle', async () => {
    const saved = new Map<string, string>()
    const avatars = new Map<string, string>()
    const conn = fakeConn()
    const r = new SlackNameResolver(
      (id, name) => void saved.set(id, name),
      undefined,
      Date.now,
      (_conn, id, avatarUrl) => void avatars.set(id, avatarUrl)
    )
    r.noteMessage(conn, msg('C1', 'U1'))
    r.noteMessage(conn, msg('C1', 'U1')) // same ids again — must not re-hit the API
    await flush()
    expect(saved.get('C1')).toBe('deploys')
    expect(saved.get('U1')).toBe('Dana Reyes')
    expect(avatars.get('U1')).toBe('https://avatars.example.test/dana.png')
    expect(conn.getChannelInfo).toHaveBeenCalledTimes(1)
    expect(conn.getUserProfile).toHaveBeenCalledTimes(1)
  })

  it('never asks users.info about a bot sender or a non-user id, still resolving the channel', async () => {
    const conn = fakeConn()
    const r = new SlackNameResolver(() => {})
    r.noteMessage(conn, msg('C1', 'B99', true)) // bot frame
    r.noteMessage(conn, msg('C1', 'B99', false)) // "B…" is not a user id either
    await flush()
    expect(conn.getUserProfile).not.toHaveBeenCalled()
    expect(conn.getChannelInfo).toHaveBeenCalledTimes(1)
  })

  it('looks up a bot whose post carried no name, saving its name and icon once per TTL', async () => {
    const saved = new Map<string, string>()
    const avatars = new Map<string, string>()
    const conn = fakeConn()
    const r = new SlackNameResolver(
      (id, name) => void saved.set(id, name),
      undefined,
      Date.now,
      (_conn, id, avatarUrl) => void avatars.set(id, avatarUrl)
    )
    r.noteMessage(conn, msg('C1', 'B99', true))
    r.noteMessage(conn, msg('C1', 'B99', true))
    await flush()
    expect(saved.get('B99')).toBe('release-notes')
    expect(avatars.get('B99')).toBe('https://avatars.example.test/release-notes.png')
    expect(conn.getBotProfile).toHaveBeenCalledTimes(1)
    expect(conn.getBotProfile).toHaveBeenCalledWith('B99')
  })

  it('asks again for a bot after a failed lookup’s TTL, and saves nothing for one Slack cannot name', async () => {
    let now = 0
    const saved = vi.fn()
    const getBotProfile = vi.fn().mockRejectedValueOnce(new Error('ratelimited')).mockResolvedValueOnce({})
    const conn = fakeConn({ getBotProfile: getBotProfile as never })
    const r = new SlackNameResolver(saved, undefined, () => now)
    r.noteMessage(conn, msg('C1', 'B99', true))
    await flush()
    now = 5 * 60 * 1000 // inside the failure TTL
    r.noteMessage(conn, msg('C1', 'B99', true))
    await flush()
    expect(getBotProfile).toHaveBeenCalledTimes(1)
    now = 11 * 60 * 1000
    r.noteMessage(conn, msg('C1', 'B99', true))
    await flush()
    expect(getBotProfile).toHaveBeenCalledTimes(2)
    expect(saved.mock.calls.filter(([id]) => id === 'B99')).toEqual([])
  })

  it('names a bot sender from its post’s bot profile without a lookup, once per TTL', async () => {
    const saved = vi.fn()
    const conn = fakeConn()
    const r = new SlackNameResolver(saved)
    r.noteMessage(conn, { channel: 'C1', sender: { id: 'B99', isBot: true, name: 'example-bot' } })
    r.noteMessage(conn, { channel: 'C1', sender: { id: 'B99', isBot: true, name: 'example-bot' } })
    await flush()
    expect(saved.mock.calls.filter(([id]) => id === 'B99')).toEqual([['B99', 'example-bot']])
    expect(conn.getUserProfile).not.toHaveBeenCalled()
    expect(conn.getBotProfile).not.toHaveBeenCalled()
  })

  it('labels a DM channel by its counterpart user, "@"-prefixed, once', async () => {
    const saved = new Map<string, string>()
    const conn = fakeConn({ getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: true, user: 'U7' })) as never })
    const r = new SlackNameResolver((id, name) => void saved.set(id, name))
    r.noteMessage(conn, msg('D1', 'U1'))
    await flush()
    r.noteMessage(conn, msg('D1', 'U1'))
    await flush()
    expect(saved.get('D1')).toBe('@Dana Reyes')
    expect(conn.getChannelInfo).toHaveBeenCalledTimes(1)
    expect(conn.getUserProfile).toHaveBeenCalledWith('U7')
  })

  it('caches a nameless channel attempt (DM without counterpart) without saving anything', async () => {
    const saved = new Map<string, string>()
    const conn = fakeConn({ getChannelInfo: vi.fn(async (id: string) => ({ id, isIm: true })) as never })
    const r = new SlackNameResolver((id, name) => void saved.set(id, name))
    r.noteMessage(conn, msg('D1', 'U1'))
    await flush()
    r.noteMessage(conn, msg('D1', 'U1'))
    await flush()
    expect(saved.has('D1')).toBe(false)
    expect(conn.getChannelInfo).toHaveBeenCalledTimes(1)
  })

  it('retries a failed lookup after the failure TTL, not before', async () => {
    let now = 0
    const conn = fakeConn({ getChannelInfo: vi.fn(async () => Promise.reject(new Error('ratelimited'))) as never })
    const r = new SlackNameResolver(
      () => {},
      undefined,
      () => now
    )
    r.noteMessage(conn, msg('C1', 'U1', true))
    await flush()
    now = 5 * 60 * 1000 // < 10min failure TTL → still backing off
    r.noteMessage(conn, msg('C1', 'U1', true))
    await flush()
    expect(conn.getChannelInfo).toHaveBeenCalledTimes(1)
    now = 11 * 60 * 1000 // past the TTL → retried
    r.noteMessage(conn, msg('C1', 'U1', true))
    await flush()
    expect(conn.getChannelInfo).toHaveBeenCalledTimes(2)
  })
})

describe('ChannelNameResolver', () => {
  const source = (info: Awaited<ReturnType<ChannelInfoSource['getChannelInfo']>>): ChannelInfoSource => ({
    getChannelInfo: vi.fn(async () => info),
    getUserProfile: vi.fn(async (id: string) => ({
      id,
      name: 'dana',
      realName: 'Dana Reyes',
      avatarUrl: 'https://avatars.example.test/dana.png'
    }))
  })

  it('labels a Discord thread with its enclosing channel, not the thread title', async () => {
    const saved = new Map<string, string>()
    const r = new ChannelNameResolver((id, name) => void saved.set(id, name))
    r.noteChannel(source({ id: 'T1', name: '@bot deploy the docs', parentName: 'general' }), 'T1')
    await flush()
    expect(saved.get('T1')).toBe('general')
  })

  it('saves a provisional name and asks again after the failure TTL, where a settled one waits out the long TTL', async () => {
    let now = 0
    const saved = new Map<string, string>()
    const r = new ChannelNameResolver((id, name) => void saved.set(id, name), { now: () => now })
    const provisional = source({ id: 'G1', name: 'alice…', provisional: true })
    const settled = source({ id: 'G2', name: 'Release team' })
    r.noteChannel(provisional, 'G1')
    r.noteChannel(settled, 'G2')
    await flush()
    expect([saved.get('G1'), saved.get('G2')]).toEqual(['alice…', 'Release team'])
    now = 5 * 60 * 1000
    r.noteChannel(provisional, 'G1')
    await flush()
    expect(provisional.getChannelInfo).toHaveBeenCalledTimes(1)
    now = 11 * 60 * 1000
    r.noteChannel(provisional, 'G1')
    r.noteChannel(settled, 'G2')
    await flush()
    expect(provisional.getChannelInfo).toHaveBeenCalledTimes(2)
    expect(settled.getChannelInfo).toHaveBeenCalledTimes(1)
  })

  it('asks at once for an id it was told to forget, whatever was asked before', async () => {
    const r = new ChannelNameResolver(() => undefined)
    const settled = source({ id: 'G1', name: 'Release team' })
    r.noteChannel(settled, 'G1')
    await flush()
    r.noteChannel(settled, 'G1')
    await flush()
    expect(settled.getChannelInfo).toHaveBeenCalledTimes(1)
    r.forget(settled, 'G1')
    r.noteChannel(settled, 'G1')
    await flush()
    expect(settled.getChannelInfo).toHaveBeenCalledTimes(2)
  })

  it('keeps the channel name when there is no parent', async () => {
    const saved = new Map<string, string>()
    const r = new ChannelNameResolver((id, name) => void saved.set(id, name))
    r.noteChannel(source({ id: 'C1', name: 'general' }), 'C1')
    await flush()
    expect(saved.get('C1')).toBe('general')
  })

  it('reports a thread scope (its enclosing channel) and names the channel itself', async () => {
    const saved = new Map<string, string>()
    const scopes = new Map<string, { parentId?: string }>()
    const r = new ChannelNameResolver((id, name) => void saved.set(id, name), {
      saveScope: (id, scope) => void scopes.set(id, scope)
    })
    r.noteChannel(source({ id: 'T1', name: 'deploy the docs', parentId: 'C1', parentName: 'general' }), 'T1')
    await flush()
    expect(scopes.get('T1')).toEqual({ parentId: 'C1' })
    // The enclosing channel is a reportable conversation of its own.
    expect(saved.get('C1')).toBe('general')
    // A non-thread channel has no scope to report.
    r.noteChannel(source({ id: 'C9', name: 'ops' }), 'C9')
    await flush()
    expect(scopes.has('C9')).toBe(false)
  })

  it('reports whether the platform called the conversation private, and nothing when it cannot tell', async () => {
    const scopes = new Map<string, { isPrivate?: boolean }>()
    const r = new ChannelNameResolver(() => {}, { saveScope: (id, scope) => void scopes.set(id, scope) })
    r.noteChannel(source({ id: 'G1', name: 'leads', isPrivate: true }), 'G1')
    r.noteChannel(source({ id: 'C1', name: 'general', isPrivate: false }), 'C1')
    r.noteChannel(source({ id: 'C2', name: 'ops' }), 'C2')
    await flush()
    expect(scopes.get('G1')).toEqual({ isPrivate: true })
    expect(scopes.get('C1')).toEqual({ isPrivate: false })
    expect(scopes.has('C2')).toBe(false)
  })

  it('noteMessage caches the human sender and the users they mentioned', async () => {
    const saved = new Map<string, string>()
    const avatars = new Map<string, string>()
    const src = source({ id: 'C1', name: 'general' })
    const r = new ChannelNameResolver((id, name) => void saved.set(id, name), {
      saveAvatar: (_source, id, avatarUrl) => void avatars.set(id, avatarUrl)
    })
    r.noteMessage(src, { channel: 'C1', sender: { id: 'U9', isBot: false }, mentionedUserIds: ['U7'] })
    await flush()
    expect(saved.get('U9')).toBe('Dana Reyes')
    expect(saved.get('U7')).toBe('Dana Reyes')
    expect(avatars.get('U9')).toBe('https://avatars.example.test/dana.png')
    expect(avatars.get('U7')).toBe('https://avatars.example.test/dana.png')
  })

  it('noteMessage rate-limits an observed sender name without a profile lookup', async () => {
    const save = vi.fn()
    const src = source({ id: 'C1', name: 'general' })
    const r = new ChannelNameResolver(save)
    r.noteMessage(src, { channel: 'C1', sender: { id: 'U9', isBot: false, name: '@dana' } })
    r.noteMessage(src, { channel: 'C1', sender: { id: 'U9', isBot: false, name: '@dana' } })
    await flush()
    expect(save.mock.calls.filter(([id]) => id === 'U9')).toEqual([['U9', '@dana', undefined]])
    expect(src.getUserProfile).not.toHaveBeenCalled()
  })

  it('noteMessage skips a bot sender (agent frames are labelled by agentId upstream)', async () => {
    const saved = new Map<string, string>()
    const src = source({ id: 'C1', name: 'general' })
    const r = new ChannelNameResolver((id, name) => void saved.set(id, name))
    r.noteMessage(src, { channel: 'C1', sender: { id: 'B1', isBot: true, name: '@bot' } })
    await flush()
    expect(src.getUserProfile).not.toHaveBeenCalled()
    expect(saved.has('B1')).toBe(false)
  })

  describe("a source whose person ids are its organization's own", () => {
    const orgSource = (name: string): ChannelInfoSource & { getUserProfile: ReturnType<typeof vi.fn> } => ({
      personIdsPerOrganization: true,
      getChannelInfo: vi.fn(async (id: string) =>
        id.startsWith('dm:') ? { id, isIm: true } : { id, name: 'Release team' }
      ),
      getUserProfile: vi.fn(async (id: string) => ({ id, name }))
    })

    it("keeps each bot's people and direct chats under its own scope, asked once per bot", async () => {
      const saved: [string, string, string | undefined][] = []
      const one = orgSource('Org one person')
      const two = orgSource('Org two person')
      const scopes = new Map<ChannelInfoSource, string>([
        [one, 'wecom:scope-one'],
        [two, 'wecom:scope-two']
      ])
      const r = new ChannelNameResolver((id, name, scope) => void saved.push([id, name, scope]), {
        transportScope: (src) => scopes.get(src)
      })
      for (const src of [one, two]) {
        r.noteMessage(src, { channel: 'dm:admin', sender: { id: 'admin', isBot: false } })
        r.noteMessage(src, { channel: 'chat-shared', sender: { id: 'admin', isBot: false } })
      }
      await flush()
      expect(saved).toEqual(
        expect.arrayContaining([
          ['admin', 'Org one person', 'wecom:scope-one'],
          ['dm:admin', '@Org one person', 'wecom:scope-one'],
          ['admin', 'Org two person', 'wecom:scope-two'],
          ['dm:admin', '@Org two person', 'wecom:scope-two'],
          ['chat-shared', 'Release team', undefined]
        ])
      )
      expect(saved.filter(([id]) => id === 'admin')).toHaveLength(2)
      expect(one.getChannelInfo).toHaveBeenCalledTimes(2)
      expect(two.getChannelInfo).toHaveBeenCalledTimes(2)
      // Forgetting for one bot releases only that bot's attempt.
      r.forget(one, 'chat-shared')
      r.noteChannel(one, 'chat-shared')
      r.noteChannel(two, 'chat-shared')
      await flush()
      expect(one.getChannelInfo).toHaveBeenCalledTimes(3)
      expect(two.getChannelInfo).toHaveBeenCalledTimes(2)
    })

    it('learns nothing through a bot whose scope cannot be told', async () => {
      const save = vi.fn()
      const src = orgSource('Org one person')
      const r = new ChannelNameResolver(save, { transportScope: () => undefined })
      r.noteMessage(src, { channel: 'dm:admin', sender: { id: 'admin', isBot: false, name: 'Admin' } })
      await flush()
      expect(save).not.toHaveBeenCalled()
      expect(src.getUserProfile).not.toHaveBeenCalled()
      expect(await r.timeZoneOf(src, 'admin')).toBeUndefined()
    })
  })
})
