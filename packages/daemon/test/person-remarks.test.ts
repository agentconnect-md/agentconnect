import { describe, expect, it, vi } from 'vitest'
import type { PersonRemark } from '@agentconnect.md/protocol'
import type { Integration } from '../src/agents/agent-schema.js'
import type { PlatformConnection, PlatformUserProfile } from '../src/platforms/contract.js'
import {
  changedRemarks,
  overlayPersonRemarks,
  platformUserProfile,
  remarkAmong,
  remarkOn
} from '../src/platforms/person-remarks.js'
import { ConnectionReconciler, type ConnectionReconcilerHost } from '../src/platforms/connection-reconciler.js'
import { ChannelNameResolver, type ChannelInfoSource } from '../src/messages/channel-name-resolver.js'
import { CpIntegrationRegistry } from '../src/cp/cp-integration-registry.js'
import { notesMessages } from '../src/notes/prompt.js'

const flush = () => new Promise((r) => setImmediate(r))

const integration = (id: string, personRemarks?: PersonRemark[]): Integration =>
  ({
    id,
    origin: 'cp',
    platform: 'wecom',
    core: { bindRules: [], ...(personRemarks ? { personRemarks } : {}) }
  }) as unknown as Integration

/** A connection whose platform names `user-a` and knows nobody else; `bot-1` is a bot. */
function connection(key = 'conn-1'): PlatformConnection & { key: string; asked: string[] } {
  const asked: string[] = []
  return {
    key,
    asked,
    getChannelInfo: async (id: string) => ({ id, isIm: id.startsWith('dm:') }),
    personIdsPerOrganization: true,
    async getUserProfile(user: string): Promise<PlatformUserProfile> {
      asked.push(user)
      if (user === 'user-broken') throw new Error('archive unreachable')
      if (user === 'bot-1') return { id: user, name: 'Helper', isBot: true }
      return user === 'user-a' ? { id: user, name: 'Platform A' } : { id: user }
    }
  } as unknown as PlatformConnection & { key: string; asked: string[] }
}

describe('remarkAmong', () => {
  it('answers the remark every integration of a connection carries, and none where they disagree', () => {
    const one = integration('i1', [{ id: 'user-a', name: 'Alice' }])
    expect(remarkAmong([one, integration('i2', [{ id: 'user-a', name: 'Alice' }])], 'user-a')).toBe('Alice')
    expect(remarkAmong([one, integration('i2', [{ id: 'user-a', name: 'Al' }])], 'user-a')).toBeUndefined()
    // Another organization's integration on the same bot carries none, so none shows.
    expect(remarkAmong([one, integration('i2')], 'user-a')).toBeUndefined()
    expect(remarkAmong([one], 'user-b')).toBeUndefined()
    expect(remarkAmong([], 'user-a')).toBeUndefined()
  })
})

describe('changedRemarks', () => {
  it('lists each person whose remark was added, renamed or removed, with the remark they had', () => {
    const changed = changedRemarks(
      [
        { id: 'kept', name: 'Same' },
        { id: 'renamed', name: 'Old' },
        { id: 'removed', name: 'Gone' }
      ],
      [
        { id: 'kept', name: 'Same' },
        { id: 'renamed', name: 'New' },
        { id: 'added', name: 'Fresh' }
      ]
    )
    expect(Object.fromEntries(changed)).toEqual({ renamed: 'Old', removed: 'Gone', added: undefined })
  })
})

describe('overlayPersonRemarks', () => {
  it('answers a profile with the remark in place of the platform’s name, and keeps the platform’s past it', async () => {
    const conn = connection()
    const remarks: Record<string, string> = { 'user-a': 'Alice (design)', 'user-x': 'Outside X', 'bot-1': 'Not a bot' }
    overlayPersonRemarks(conn, (c, id) => (c === conn ? remarks[id] : undefined))
    overlayPersonRemarks(conn, () => 'applied twice')
    expect(await conn.getUserProfile('user-a')).toEqual({
      id: 'user-a',
      name: 'Alice (design)',
      realName: 'Alice (design)',
      remarked: true
    })
    // A person the platform cannot name reads as the remark, and so does a failed lookup.
    expect((await conn.getUserProfile('user-x')).name).toBe('Outside X')
    remarks['user-broken'] = 'Broken'
    expect((await conn.getUserProfile('user-broken')).name).toBe('Broken')
    // A bot keeps its own name, and a person without a remark the platform's.
    expect((await conn.getUserProfile('bot-1')).name).toBe('Helper')
    expect(await conn.getUserProfile('user-b')).toEqual({ id: 'user-b' })
    expect(await platformUserProfile(conn, 'user-a')).toEqual({ id: 'user-a', name: 'Platform A' })
    expect(remarkOn(conn, 'user-a')).toBe('Alice (design)')
    // A remark cleared later answers with the platform's name again.
    delete remarks['user-a']
    expect(await conn.getUserProfile('user-a')).toEqual({ id: 'user-a', name: 'Platform A' })
  })

  it('names a notes run’s sender by the remark over a name the read carried', async () => {
    const conn = connection()
    overlayPersonRemarks(conn, (_c, id) => (id === 'user-a' ? 'Alice (design)' : undefined))
    const messages = await notesMessages(conn as never, [
      { ts: '2', sender: 'user-a', senderName: 'Inline A', text: 'hi', isBot: false },
      { ts: '1', sender: 'user-c', senderName: 'Inline C', text: 'hello', isBot: false }
    ])
    expect(messages.map((m) => m.senderName)).toEqual(['Inline C', 'Alice (design)'])
  })
})

describe('ChannelNameResolver and remarks', () => {
  it('keeps a remark only under a bot’s scope, never in the names every bot reads', async () => {
    const saved: Array<[string, string, string | undefined]> = []
    const save = (id: string, name: string, scope?: string) => void saved.push([id, name, scope])
    const remarked = async (user: string) => ({ id: user, name: 'Alice (design)', remarked: true })
    const scoped: ChannelInfoSource = {
      personIdsPerOrganization: true,
      getChannelInfo: async (id) => ({ id }),
      getUserProfile: remarked
    }
    const shared: ChannelInfoSource = { getChannelInfo: async (id) => ({ id }), getUserProfile: remarked }
    new ChannelNameResolver(save, { transportScope: () => 'bot-scope' }).notePerson(scoped, 'user-a')
    new ChannelNameResolver(save).notePerson(shared, 'user-a')
    await flush()
    expect(saved).toEqual([['user-a', 'Alice (design)', 'bot-scope']])
  })

  it('asks the profile instead of keeping a name a message carries for a person with a remark', async () => {
    const saved: Array<[string, string]> = []
    const src: ChannelInfoSource = {
      personIdsPerOrganization: true,
      getChannelInfo: async (id) => ({ id }),
      getUserProfile: async (id) => ({ id, name: 'Alice (design)', remarked: true })
    }
    const r = new ChannelNameResolver((id, name) => void saved.push([id, name]), {
      transportScope: () => 'bot-scope',
      remarked: (_src, id) => id === 'user-a'
    })
    r.noteMessage(src, { channel: 'group-1', sender: { id: 'user-a', isBot: false, name: 'Inline A' } })
    await flush()
    expect(saved).toEqual([['user-a', 'Alice (design)']])
  })
})

describe('ConnectionReconciler remarks', () => {
  function setup(stored: Map<string, string>) {
    const integrations = new Map<string, Integration>([
      ['int-1', integration('int-1', [{ id: 'user-a', name: 'Alice' }])]
    ])
    let bound: PlatformConnection | undefined
    const emitted: Array<[string, string | undefined]> = []
    const store = {
      listSessions: async () => [
        { agentId: 'a', platform: 'wecom', channel: 'dm:user-a', transportScope: 'scope-1', triggeredBy: 'user-a' },
        { agentId: 'a', platform: 'wecom', channel: 'dm:user-b', transportScope: 'scope-1', triggeredBy: 'user-b' }
      ],
      deleteScopedDisplayName: vi.fn(async (scope: string, id: string, name: string) => {
        if (stored.get(`${scope} ${id}`) !== name) return false
        stored.delete(`${scope} ${id}`)
        return true
      })
    }
    const resolver = new ChannelNameResolver((id, name, scope) => void stored.set(`${scope} ${id}`, name), {
      transportScope: () => 'scope-1'
    })
    const host = {
      log: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
      cpClient: () => undefined,
      clock: () => undefined,
      srcIntegrationIds: (conn: unknown) => (conn === bound ? ['int-1'] : []),
      integrationConfigById: (id: string) => integrations.get(id),
      connForIntegration: (id: string) => (id === 'int-1' ? bound : undefined),
      transportScopeOf: () => 'scope-1',
      channelNameResolver: () => resolver,
      store: () => store,
      emitSessionMetadataSnapshotsForDisplayName: async (id: string, scope?: string) => void emitted.push([id, scope])
    } as unknown as ConnectionReconcilerHost
    const reconciler = new ConnectionReconciler(host)
    const bind = (conn: PlatformConnection) => {
      bound = conn
      reconciler.emailPool.add(conn as never)
    }
    return { reconciler, integrations, bind, emitted, store }
  }

  it('overlays every connection a pool takes in with its integrations’ remarks', async () => {
    const { bind, integrations } = setup(new Map())
    const conn = connection()
    bind(conn)
    expect((await conn.getUserProfile('user-a')).name).toBe('Alice')
    integrations.set('int-1', integration('int-1'))
    expect((await conn.getUserProfile('user-a')).name).toBe('Platform A')
  })

  it('drops the stored names a removed remark wrote and asks the platform again', async () => {
    const stored = new Map([
      ['scope-1 user-a', 'Alice'],
      ['scope-1 dm:user-a', '@Alice'],
      ['scope-1 dm:user-b', '@Bob']
    ])
    const { reconciler, bind, integrations, emitted } = setup(stored)
    const conn = connection()
    bind(conn)
    integrations.set('int-1', integration('int-1'))
    await reconciler.refreshPersonNames('int-1', new Map([['user-a', 'Alice']]))
    await flush()
    await flush()
    // The platform's own name replaces the remark; another person's DM is untouched.
    expect(Object.fromEntries(stored)).toEqual({
      'scope-1 user-a': 'Platform A',
      'scope-1 dm:user-a': '@Platform A',
      'scope-1 dm:user-b': '@Bob'
    })
    expect(emitted).toEqual([
      ['user-a', 'scope-1'],
      ['dm:user-a', 'scope-1']
    ])
  })

  it('stores a newly set remark at once instead of waiting for the platform name to age', async () => {
    const stored = new Map([['scope-1 user-a', 'Platform A']])
    const { reconciler, bind } = setup(stored)
    const conn = connection()
    bind(conn)
    await reconciler.refreshPersonNames('int-1', new Map([['user-a', undefined]]))
    await flush()
    expect(stored.get('scope-1 user-a')).toBe('Alice')
  })
})

describe('CpIntegrationRegistry remarks', () => {
  it('reports the people whose remark a re-delivered spec changed, and nothing for a first spec', () => {
    const onPersonRemarks = vi.fn()
    const registry = new CpIntegrationRegistry('/tmp/unused', { onPersonRemarks }, () => {})
    const spec = (personRemarks?: PersonRemark[]) =>
      ({
        integrationId: '00000000-0000-4000-8000-0000000000c1',
        agentId: '00000000-0000-4000-8000-0000000000a1',
        platform: 'wecom',
        core: { bindRules: [], ...(personRemarks ? { personRemarks } : {}) },
        config: { botId: 'aibot-example', secret: 'secret-placeholder' }
      }) as never
    registry.upsert(spec([{ id: 'user-a', name: 'Alice' }]))
    expect(onPersonRemarks).not.toHaveBeenCalled()
    registry.upsert(spec([{ id: 'user-a', name: 'Alice' }]))
    expect(onPersonRemarks).not.toHaveBeenCalled()
    registry.upsert(spec())
    expect(onPersonRemarks).toHaveBeenCalledWith('00000000-0000-4000-8000-0000000000c1', new Map([['user-a', 'Alice']]))
  })
})
