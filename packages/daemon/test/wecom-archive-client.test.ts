// The conversation archive's contract client and the WeCom connection's read ports, against a fake archive server (wecom-conversation-archive.md §5).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ARCHIVE_LIST_MAX_PAGES,
  ArchiveError,
  WeComArchiveClient,
  archiveCheckFailure,
  checkArchiveServerUrl
} from '../src/platforms/wecom/archive.js'
import { EGRESS_BLOCKED_CODE, makePinnedLookup, type EgressPolicy } from '../src/platforms/egress-guard.js'
import {
  WeComConnection,
  consolidateWeCom,
  weComSendTarget,
  type WeComArchiveStatusReport
} from '../src/platforms/wecom/connection.js'
import { offersReadPort } from '../src/platforms/read-ports.js'
import type { LoadedAgent } from '../src/agents/load-agents.js'
import { FakeWeComServer, quietLog } from './fakes/wecom-server.js'

const TOKEN = 'archive-token-placeholder'

interface Seen {
  path: string
  query: URLSearchParams
  auth: string | undefined
}

/** A fake archive server: routes answer by path, and every request is recorded. */
class FakeArchiveServer {
  readonly seen: Seen[] = []
  routes = new Map<
    string,
    (q: URLSearchParams) => { status?: number; body?: unknown; raw?: string | Buffer; headers?: Record<string, string> }
  >()
  private server!: Server
  url = ''

  async start(): Promise<void> {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://archive.invalid')
      this.seen.push({ path: url.pathname, query: url.searchParams, auth: req.headers.authorization })
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'no' } }))
        return
      }
      const route = this.routes.get(url.pathname)
      if (!route) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'unknown conversation' } }))
        return
      }
      const answer = route(url.searchParams)
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers })
      res.end(answer.raw ?? JSON.stringify(answer.body))
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }
}

const OPEN: EgressPolicy = { allowPrivate: true, allowedHosts: new Set() }
const POOL: EgressPolicy = { allowPrivate: false, allowedHosts: new Set() }

const conversation = (key: string, kind = 'group') => ({
  key,
  kind,
  participants: [
    { id: 'member-a', kind: 'member' },
    { id: 'contact-b', kind: 'contact' },
    { id: 'bot-c', kind: 'bot' }
  ],
  lastActivityAt: '2026-12-02T08:15:30.123+08:00'
})

let fake: FakeArchiveServer
beforeEach(async () => {
  fake = new FakeArchiveServer()
  await fake.start()
})
afterEach(async () => {
  await fake.stop()
})

const client = (token = TOKEN) => new WeComArchiveClient({ serverUrl: fake.url, token }, { policy: () => OPEN })

describe('the archive contract client', () => {
  it('asks /v1/status with the bearer token and keeps only bounded fields', async () => {
    fake.routes.set('/v1/status', () => ({
      body: {
        state: 'failing',
        lastPulledAt: '2026-12-02T08:15:30.123Z',
        errorCode: 'ip_not_allowed',
        gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-27T00:00:00.000Z' },
        egressAddresses: [
          '203.0.113.7',
          '198.51.100.0/24',
          'list these in WeCom',
          '203.0.113.7/33',
          42,
          'x'.repeat(65)
        ],
        extra: 'ignored'
      }
    }))
    await expect(client().status()).resolves.toEqual({
      state: 'failing',
      lastPulledAt: '2026-12-02T08:15:30.123Z',
      errorCode: 'ip_not_allowed',
      gap: { from: '2026-11-20T00:00:00.000Z', to: '2026-11-27T00:00:00.000Z' },
      egressAddresses: ['203.0.113.7', '198.51.100.0/24']
    })
    expect(fake.seen[0]).toMatchObject({ path: '/v1/status', auth: `Bearer ${TOKEN}` })
  })

  it('drops an error code while pulling and one outside the bounded form', async () => {
    fake.routes.set('/v1/status', () => ({
      body: { state: 'pulling', lastPulledAt: null, errorCode: 'Free text, from the server!', egressAddresses: [] }
    }))
    await expect(client().status()).resolves.toEqual({ state: 'pulling', lastPulledAt: null, egressAddresses: [] })
  })

  it('reports a refused token, a redirect, a non-contract body and a server failure as closed codes', async () => {
    await expect(client('wrong-token').status()).rejects.toMatchObject({ code: 'unauthorized' })
    fake.routes.set('/v1/status', () => ({ status: 302, headers: { location: 'http://elsewhere.example.test/' } }))
    await expect(client().status()).rejects.toMatchObject({ code: 'invalid_response' })
    fake.routes.set('/v1/status', () => ({ raw: '<html>not json</html>' }))
    await expect(client().status()).rejects.toMatchObject({ code: 'invalid_response' })
    fake.routes.set('/v1/status', () => ({ body: { state: 'sleeping', lastPulledAt: null, egressAddresses: [] } }))
    await expect(client().status()).rejects.toMatchObject({ code: 'invalid_response' })
    fake.routes.set('/v1/status', () => ({
      status: 500,
      body: { error: { code: 'internal', message: 'secret detail' } }
    }))
    const failure = await client()
      .status()
      .catch((e: unknown) => e)
    expect(failure).toBeInstanceOf(ArchiveError)
    // The server's own text never reaches the agent or a log.
    expect((failure as Error).message).not.toContain('secret detail')
    expect(archiveCheckFailure(failure)).toBe('unreachable')
  })

  it('refuses a response past its size bound instead of holding it', async () => {
    fake.routes.set('/v1/status', () => ({ raw: `"${'x'.repeat(5 * 1024 * 1024)}"` }))
    await expect(client().status()).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('reports a server that does not answer as unreachable', async () => {
    await fake.stop()
    await expect(client().status()).rejects.toMatchObject({ code: 'unreachable' })
    await fake.start()
  })

  it('lists archived conversations across pages as read-only refs with their participants', async () => {
    fake.routes.set('/v1/conversations', (q) =>
      q.get('cursor') === 'page-2'
        ? { body: { conversations: [conversation('key/2', 'direct')] } }
        : { body: { conversations: [conversation('key 1')], nextCursor: 'page-2' } }
    )
    const refs = await client().conversations({ participant: 'member-a' }, '2026-12-01T00:00:00Z')
    expect(refs).toEqual([
      {
        id: 'archive:key 1',
        isPrivate: true,
        readOnly: true,
        direct: false,
        participants: [{ id: 'member-a' }, { id: 'contact-b', outside: true }, { id: 'bot-c', isBot: true }],
        lastActivityAt: '2026-12-02T00:15:30.123Z'
      },
      expect.objectContaining({ id: 'archive:key/2', direct: true })
    ])
    expect(
      fake.seen.map((s) => [s.query.get('activeSince'), s.query.get('participant'), s.query.get('cursor')])
    ).toEqual([
      ['2026-12-01T00:00:00Z', 'member-a', null],
      ['2026-12-01T00:00:00Z', 'member-a', 'page-2']
    ])
  })

  it('asks no participant filter for the whole archive, and stops after a bounded number of pages', async () => {
    let page = 0
    fake.routes.set('/v1/conversations', () => ({
      body: { conversations: [conversation(`k${page}`)], nextCursor: `c${++page}` }
    }))
    const refs = await client().conversations('all')
    expect(refs).toHaveLength(ARCHIVE_LIST_MAX_PAGES)
    expect(fake.seen.every((s) => !s.query.has('participant'))).toBe(true)
  })

  it('reads one conversation newest first: text, else the message kind, and who is outside', async () => {
    fake.routes.set('/v1/conversations/key%2F1%3Fx/messages', () => ({
      body: {
        messages: [
          {
            id: 'm2',
            sentAt: '2026-12-02T08:15:31.000Z',
            sender: { id: 'contact-b', kind: 'contact' },
            kind: 'image',
            text: null
          },
          {
            id: 'm1',
            sentAt: '2026-12-02T08:15:30.000Z',
            sender: { id: 'member-a', kind: 'member' },
            kind: 'text',
            text: 'hello'
          }
        ],
        nextCursor: 'older'
      }
    }))
    const page = await client().messages('archive:key/1?x', {
      limit: 500,
      oldest: '1764662400000',
      latest: '2026-12-02T09:00:00Z'
    })
    expect(page).toEqual({
      messages: [
        {
          id: 'm2',
          sender: 'contact-b',
          ts: String(Date.parse('2026-12-02T08:15:31.000Z')),
          text: '',
          isBot: false,
          kind: 'image',
          outside: true
        },
        {
          id: 'm1',
          sender: 'member-a',
          ts: String(Date.parse('2026-12-02T08:15:30.000Z')),
          text: 'hello',
          isBot: false
        }
      ],
      hasMore: true,
      nextCursor: 'older'
    })
    expect(fake.seen[0]!.query.get('limit')).toBe('200')
    expect(fake.seen[0]!.query.get('oldest')).toBe('1764662400000')
  })

  it('refuses a malformed time bound before asking, and an unknown conversation as not found', async () => {
    await expect(client().messages('archive:k', { oldest: 'yesterday' })).rejects.toMatchObject({ code: 'bad_request' })
    expect(fake.seen).toHaveLength(0)
    await expect(client().messages('archive:missing')).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('archived media', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)])
  const row = (id: string, kind: string, media?: unknown) => ({
    id,
    sentAt: '2026-12-02T08:15:31.000Z',
    sender: { id: 'member-a', kind: 'member' },
    kind,
    text: null,
    ...(media !== undefined ? { media } : {})
  })

  it('lists held media only when asked, and drops malformed or oversized metadata rather than the page', async () => {
    fake.routes.set('/v1/conversations/k/messages', () => ({
      body: {
        messages: [
          row('m1', 'image', { size: 40, contentType: 'image/png' }),
          row('m2', 'file', { size: 10, contentType: 'application/octet-stream', name: 'plan.pdf' }),
          row('m3', 'voice', { size: 'big', contentType: 'audio/amr' }),
          row('m4', 'file', { size: 64 * 1024 * 1024, contentType: 'application/octet-stream' }),
          row('m5', 'voice', { size: 5, contentType: 'audio/amr', durationSeconds: 3, extra: true })
        ]
      }
    }))
    const plain = await client().messages('archive:k')
    expect(plain.messages.some((m) => 'media' in m)).toBe(false)
    const page = await client().messages('archive:k', { withMedia: true })
    expect(page.messages.map((m) => m.media)).toEqual([
      { size: 40, contentType: 'image/png' },
      { size: 10, contentType: 'application/octet-stream', name: 'plan.pdf' },
      undefined,
      undefined,
      { size: 5, contentType: 'audio/amr', durationSeconds: 3 }
    ])
  })

  it('gives every reader a message’s text and the items it holds, whatever its kind', async () => {
    const held = { index: 1, kind: 'file', size: 9, contentType: 'application/octet-stream', name: 'bom.xlsx' }
    fake.routes.set('/v1/conversations/k/messages', () => ({
      body: {
        messages: [
          {
            ...row('m1', 'mixed'),
            text: 'see\n[image 0]\n[file 1]',
            attachments: [{ index: 0, kind: 'image', size: 40, contentType: 'image/png' }, held, { index: 'x' }]
          },
          { ...row('m2', 'link'), text: '[link]\nSpec', attachments: [] },
          // A server that predates the list: its one media is item 0.
          row('m3', 'image', { size: 40, contentType: 'image/png' })
        ]
      }
    }))
    const page = await client().messages('archive:k')
    expect(page.messages.map((m) => [m.kind, m.text, m.attachments])).toEqual([
      ['mixed', 'see\n[image 0]\n[file 1]', [{ index: 0, kind: 'image', size: 40, contentType: 'image/png' }, held]],
      ['link', '[link]\nSpec', undefined],
      ['image', '', [{ index: 0, kind: 'image', size: 40, contentType: 'image/png' }]]
    ])
  })

  it('fetches one item by its index, with the name the server declares and the caller’s ceiling', async () => {
    fake.routes.set('/v1/conversations/k/messages/m1/media/2', () => ({
      raw: PNG,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': "attachment; filename*=UTF-8''plan%20v2.pdf"
      }
    }))
    const item = await client().media('archive:k', 'm1', 2)
    expect(item).toMatchObject({ contentType: 'application/octet-stream', name: 'plan v2.pdf' })
    await expect(client().media('archive:k', 'm1', 2, 8)).rejects.toMatchObject({ code: 'too_large' })
    await expect(client().media('archive:k', 'm1', -1)).rejects.toMatchObject({ code: 'not_found' })
    await expect(client().media('archive:k', 'm1', 1.5)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('fetches a message’s bytes with the token and their declared type', async () => {
    fake.routes.set('/v1/conversations/k%2F1/messages/m%201/media', () => ({
      raw: PNG,
      headers: { 'content-type': 'image/png; charset=binary' }
    }))
    const media = await client().media('archive:k/1', 'm 1')
    expect(media.contentType).toBe('image/png')
    expect(media.bytes.equals(PNG)).toBe(true)
    expect(fake.seen[0]!.auth).toBe(`Bearer ${TOKEN}`)
  })

  it('reports a message with no bytes as not found, and an item past the ceiling as too large', async () => {
    await expect(client().media('archive:k', 'none')).rejects.toMatchObject({ code: 'not_found' })
    await expect(client().media('chat-1', 'm1')).rejects.toMatchObject({ code: 'not_found' })
    fake.routes.set('/v1/conversations/k/messages/big/media', () => ({
      raw: Buffer.alloc(8 * 1024 * 1024 + 1),
      headers: { 'content-type': 'application/octet-stream' }
    }))
    await expect(client().media('archive:k', 'big')).rejects.toMatchObject({ code: 'too_large' })
  })

  it('enforces the ceiling while reading when the length is not declared', async () => {
    const big = Buffer.alloc(8 * 1024 * 1024 + 1)
    fake.routes.set('/v1/conversations/k/messages/chunked/media', () => ({
      raw: big,
      headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' }
    }))
    await expect(client().media('archive:k', 'chunked')).rejects.toMatchObject({ code: 'too_large' })
  })
})

describe('a group asked of the archive', () => {
  const client = () => new WeComArchiveClient({ serverUrl: fake.url, token: TOKEN }, { policy: () => OPEN })

  it('returns its name and members by its WeCom id', async () => {
    fake.routes.set('/v1/groups/chat-example-group', () => ({
      body: { id: 'chat-example-group', name: 'Release team', members: [{ id: 'member-a', kind: 'member' }], extra: 1 }
    }))
    expect(await client().group('chat-example-group')).toEqual({
      name: 'Release team',
      members: [{ id: 'member-a', kind: 'member' }]
    })
    expect(fake.seen.at(-1)).toMatchObject({ path: '/v1/groups/chat-example-group', auth: `Bearer ${TOKEN}` })
  })

  it('reads a server that knows no such group, or has no such request, as no answer', async () => {
    expect(await client().group('chat-unknown-group')).toBeUndefined()
  })

  it('refuses an answer outside the contract and reports a failing server', async () => {
    fake.routes.set('/v1/groups/chat-example-group', () => ({ body: { name: 'Release team' } }))
    await expect(client().group('chat-example-group')).rejects.toMatchObject({ code: 'invalid_response' })
    fake.routes.set('/v1/groups/chat-example-group', () => ({ status: 503, body: { error: { code: 'unavailable' } } }))
    await expect(client().group('chat-example-group')).rejects.toMatchObject({ code: 'server_error' })
  })
})

describe('a person asked of the archive', () => {
  const client = () => new WeComArchiveClient({ serverUrl: fake.url, token: TOKEN }, { policy: () => OPEN })

  it('returns the name the organization wrote, by their account', async () => {
    fake.routes.set('/v1/users/alice', () => ({ body: { id: 'alice', name: ' 示例成员 ', extra: 1 } }))
    expect(await client().person('alice')).toBe('示例成员')
    expect(fake.seen.at(-1)).toMatchObject({ path: '/v1/users/alice', auth: `Bearer ${TOKEN}` })
  })

  it('reads a server that knows no such member, has no such request, or gives an empty name, as no name', async () => {
    expect(await client().person('nobody')).toBeUndefined()
    fake.routes.set('/v1/users/alice', () => ({ body: { id: 'alice', name: '' } }))
    expect(await client().person('alice')).toBeUndefined()
  })

  it('refuses an answer outside the contract and reports a failing server', async () => {
    fake.routes.set('/v1/users/alice', () => ({ body: { id: 'alice' } }))
    await expect(client().person('alice')).rejects.toMatchObject({ code: 'invalid_response' })
    fake.routes.set('/v1/users/alice', () => ({ status: 503, body: { error: { code: 'unavailable' } } }))
    await expect(client().person('alice')).rejects.toMatchObject({ code: 'server_error' })
  })
})

describe('the archive server address where it is dialed', () => {
  it('normalizes the address and refuses credentials, query strings and link-local or metadata literals', () => {
    expect(checkArchiveServerUrl('https://archive.example.test/base//', OPEN)).toBe('https://archive.example.test/base')
    expect(checkArchiveServerUrl('ftp://archive.example.test', OPEN)).toBeUndefined()
    expect(checkArchiveServerUrl('https://user:pw@archive.example.test', OPEN)).toBeUndefined()
    expect(checkArchiveServerUrl('https://archive.example.test/?a=1', OPEN)).toBeUndefined()
    expect(checkArchiveServerUrl('http://169.254.169.254/', OPEN)).toBeUndefined()
    expect(checkArchiveServerUrl('http://[fe80::1]/', OPEN)).toBeUndefined()
  })

  it('allows a private literal only where the deployment does, or lists the host', () => {
    expect(checkArchiveServerUrl('http://10.0.0.5:8080', OPEN)).toBe('http://10.0.0.5:8080')
    expect(checkArchiveServerUrl('http://10.0.0.5:8080', POOL)).toBeUndefined()
    expect(checkArchiveServerUrl('http://10.0.0.5:8080', { ...POOL, allowedHosts: new Set(['10.0.0.5']) })).toBe(
      'http://10.0.0.5:8080'
    )
  })

  it('never dials an address the guard refused', async () => {
    const refused = new WeComArchiveClient({ serverUrl: fake.url, token: TOKEN }, { policy: () => POOL })
    await expect(refused.status()).rejects.toMatchObject({ code: 'address_refused' })
    expect(fake.seen).toHaveLength(0)
  })

  it('pins DNS: a name resolving to metadata is refused always, to a private address unless allowed', async () => {
    const resolveTo = (address: string) =>
      ((_host: string, _opts: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
        cb(null, [{ address, family: 4 }])) as never
    const lookup = (policy: EgressPolicy, address: string) =>
      new Promise<unknown>((resolve) =>
        makePinnedLookup(() => policy, resolveTo(address))('archive.example.test', {}, (err) => resolve(err))
      )
    expect(await lookup(OPEN, '169.254.169.254')).toMatchObject({ code: EGRESS_BLOCKED_CODE })
    expect(await lookup(POOL, '10.1.2.3')).toMatchObject({ code: EGRESS_BLOCKED_CODE })
    expect(await lookup(OPEN, '10.1.2.3')).toBeNull()
    expect(await lookup({ ...POOL, allowedHosts: new Set(['archive.example.test']) }, '10.1.2.3')).toBeNull()
    expect(await lookup(POOL, '203.0.113.9')).toBeNull()
  })
})

describe('the WeCom connection with an archive', () => {
  const connections: WeComConnection[] = []
  afterEach(async () => {
    for (const conn of connections.splice(0)) await conn.stop()
  })

  function connect(archive?: { serverUrl: string; token: string }) {
    const reports: WeComArchiveStatusReport[] = []
    const conn = new WeComConnection(
      {
        botId: 'aibot-example',
        secret: 'secret-placeholder',
        integrations: [{ agentId: 'agent', integrationId: 'int-wecom' }],
        ...(archive ? { archive: { ...archive, notes: { enabled: true, quietMinutes: 30 } } } : {})
      },
      {
        onMessage: () => undefined,
        log: quietLog,
        createSocket: new FakeWeComServer().createSocket,
        archiveClient: { policy: () => OPEN },
        onArchiveStatus: (report) => (reports.push(report), true)
      }
    )
    connections.push(conn)
    return { conn, reports }
  }

  beforeEach(() => {
    fake.routes.set('/v1/status', () => ({
      body: { state: 'pulling', lastPulledAt: null, egressAddresses: ['203.0.113.7'] }
    }))
  })

  it('offers history only while both fields are set, and asks the status when they arrive', async () => {
    const { conn, reports } = connect()
    expect(offersReadPort(conn, 'getChannelHistory')).toBe(false)
    conn.setArchive({ serverUrl: fake.url, token: TOKEN, notes: { enabled: true, quietMinutes: 30 } })
    expect(offersReadPort(conn, 'getChannelHistory')).toBe(true)
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(reports[0]).toMatchObject({
      serverUrl: fake.url.replace(/\/$/, ''),
      result: { ok: true, status: { state: 'pulling', egressAddresses: ['203.0.113.7'] } }
    })
    conn.setArchive(undefined)
    expect(offersReadPort(conn, 'getChannelHistory')).toBe(false)
  })

  it('reports a status it could not get as a closed failure', async () => {
    const { reports } = connect({ serverUrl: fake.url, token: 'wrong-token' })
    await vi.waitFor(() => expect(reports).toHaveLength(1))
    expect(reports[0]!.result).toEqual({ ok: false, failure: 'unauthorized' })
  })

  it('lists archived conversations only when a scope is granted, and describes them as private', async () => {
    fake.routes.set('/v1/conversations', () => ({ body: { conversations: [conversation('k1', 'direct')] } }))
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.listChannels()).toEqual([])
    expect(fake.seen.some((s) => s.path === '/v1/conversations')).toBe(false)
    expect(await conn.listChannels({ archived: 'all' })).toEqual([
      expect.objectContaining({ id: 'archive:k1', readOnly: true })
    ])
    expect(conn.isArchivedConversation('archive:k1')).toBe(true)
    expect(conn.isArchivedConversation('chat-example-group')).toBe(false)
    expect(await conn.getChannelInfo('archive:k1')).toEqual({
      id: 'archive:k1',
      isIm: true,
      isMpim: false,
      isPrivate: true
    })
  })

  const GROUP = 'chat-example-group'
  const groupAsked = () => fake.seen.filter((s) => s.path === `/v1/groups/${GROUP}`).length
  const member = (id: string, kind = 'member') => ({ id, kind })

  it('names its own group as the archive does, asking once while the name holds', async () => {
    fake.routes.set(`/v1/groups/${GROUP}`, () => ({
      body: { id: GROUP, name: 'Release team', members: [member('alice'), member('aibot-example', 'bot')] }
    }))
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, name: 'Release team' })
    expect((await conn.getChannelInfo(GROUP)).name).toBe('Release team')
    expect(groupAsked()).toBe(1)
  })

  it('names a group the archive gives no name by its members, leaving every bot out', async () => {
    fake.routes.set(`/v1/groups/${GROUP}`, () => ({
      body: {
        id: GROUP,
        name: '',
        members: [member('alice'), member('bob'), member('aibot-example', 'bot'), member('aibot-other', 'bot')]
      }
    }))
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, name: 'alice、bob' })
  })

  it('takes no name from an answer that does not list this bot', async () => {
    fake.routes.set(`/v1/groups/${GROUP}`, () => ({
      body: { id: GROUP, name: 'Someone else’s group', members: [member('alice'), member('aibot-other', 'bot')] }
    }))
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, provisional: true })
  })

  it('falls back to no name when the archive knows no such group or cannot answer', async () => {
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, provisional: true })
    fake.routes.set('/v1/groups/chat-failing-group', () => ({ status: 503, body: {} }))
    expect(await conn.getChannelInfo('chat-failing-group')).toMatchObject({ provisional: true })
    expect((await conn.getChannelInfo('chat-failing-group')).name).toBeUndefined()
  })

  const person = (id: string, name: string) => fake.routes.set(`/v1/users/${id}`, () => ({ body: { id, name } }))
  const personAsked = (id: string) => fake.seen.filter((s) => s.path === `/v1/users/${id}`).length

  it('names the people of a nameless group as the archive does, and by account where it has no name', async () => {
    fake.routes.set(`/v1/groups/${GROUP}`, () => ({
      body: { id: GROUP, name: '', members: [member('alice'), member('bob'), member('aibot-example', 'bot')] }
    }))
    person('alice', '示例成员')
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, name: '示例成员、bob' })
  })

  describe("an archived conversation's name for its notes", () => {
    const ref = (id: string, direct: boolean, participants: { id: string; isBot?: boolean }[] = []) => ({
      id: `archive:${id}`,
      readOnly: true,
      direct,
      participants
    })

    it('takes a group’s own name, though this bot is not in it, and getChannelInfo still gives none', async () => {
      fake.routes.set(`/v1/groups/${GROUP}`, () => ({
        body: { id: GROUP, name: 'Release team', members: [member('alice'), member('aibot-other', 'bot')] }
      }))
      const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
      expect(await conn.nameArchivedConversation(ref(GROUP, false))).toBe('Release team')
      expect((await conn.getChannelInfo(`archive:${GROUP}`)).name).toBeUndefined()
    })

    it('labels a nameless group by its members’ names, bots left out', async () => {
      fake.routes.set(`/v1/groups/${GROUP}`, () => ({
        body: { id: GROUP, name: '', members: [member('alice'), member('bob'), member('aibot-other', 'bot')] }
      }))
      person('alice', '示例成员')
      const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
      expect(await conn.nameArchivedConversation(ref(GROUP, false))).toBe('示例成员、bob')
    })

    it('labels a direct chat by its two people, and gives nothing with none readable', async () => {
      person('alice', '示例成员')
      const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
      const people = [{ id: 'alice' }, { id: 'bob' }, { id: 'aibot-other', isBot: true }]
      expect(await conn.nameArchivedConversation(ref('k-direct', true, people))).toBe('示例成员、bob')
      expect(await conn.nameArchivedConversation(ref('k-unknown', false))).toBeUndefined()
    })
  })

  it('keeps a people label provisional while a name could not be asked', async () => {
    fake.routes.set(`/v1/groups/${GROUP}`, () => ({
      body: { id: GROUP, name: '', members: [member('alice'), member('aibot-example', 'bot')] }
    }))
    fake.routes.set('/v1/users/alice', () => ({ status: 503, body: {} }))
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toMatchObject({ name: 'alice', provisional: true })
  })

  it('asks a person once for every label they are in, and again after an ask that failed', async () => {
    const other = 'chat-example-other'
    for (const id of [GROUP, other])
      fake.routes.set(`/v1/groups/${id}`, () => ({
        body: { id, name: '', members: [member('alice'), member('aibot-example', 'bot')] }
      }))
    fake.routes.set('/v1/users/alice', () => ({ status: 503, body: {} }))
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(await conn.getChannelInfo(GROUP)).toMatchObject({ name: 'alice', provisional: true })
    person('alice', '示例成员')
    expect((await conn.getChannelInfo(other)).name).toBe('示例成员')
    expect(personAsked('alice')).toBe(2)
    fake.routes.set('/v1/groups/chat-example-third', () => ({
      body: { id: 'chat-example-third', name: '', members: [member('alice'), member('aibot-example', 'bot')] }
    }))
    expect((await conn.getChannelInfo('chat-example-third')).name).toBe('示例成员')
    expect(personAsked('alice')).toBe(2)
  })

  it("gives a profile the archive's name and declares its account ids its organization's own", async () => {
    person('alice', '示例成员')
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    expect(conn.personIdsPerOrganization).toBe(true)
    expect(await conn.getUserProfile('alice')).toEqual({ id: 'alice', name: '示例成员' })
    expect(await conn.getUserProfile('alice')).toEqual({ id: 'alice', name: '示例成员' })
    expect(personAsked('alice')).toBe(1)
    expect(await conn.getUserProfile('nobody')).toEqual({ id: 'nobody' })
    expect(await connect().conn.getUserProfile('alice')).toEqual({ id: 'alice' })
  })

  it('drops the names worked out before an archive arrives, so the next ask reads the new one', async () => {
    const { conn } = connect()
    expect(conn.setArchive(undefined)).toBe(false)
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, provisional: true })
    fake.routes.set(`/v1/groups/${GROUP}`, () => ({
      body: { id: GROUP, name: 'Release team', members: [member('aibot-example', 'bot')] }
    }))
    expect(conn.setArchive({ serverUrl: fake.url, token: TOKEN, notes: { enabled: true, quietMinutes: 30 } })).toBe(
      true
    )
    expect(conn.setArchive({ serverUrl: fake.url, token: TOKEN, notes: { enabled: true, quietMinutes: 30 } })).toBe(
      false
    )
    // A changed Notes setting is applied without replacing the client.
    expect(conn.setArchive({ serverUrl: fake.url, token: TOKEN, notes: { enabled: false, quietMinutes: 240 } })).toBe(
      false
    )
    expect(conn.notesSetting()).toEqual({ enabled: false, quietMinutes: 240 })
    expect(await conn.getChannelInfo(GROUP)).toEqual({ id: GROUP, isIm: false, isPrivate: true, name: 'Release team' })
  })

  it('reads history of archived conversations only', async () => {
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    await expect(conn.getChannelHistory!('chat-example-group')).rejects.toThrow('archived conversations only')
  })

  it('never sends to an archived conversation', async () => {
    const { conn } = connect({ serverUrl: fake.url, token: TOKEN })
    await expect(conn.postMessage('archive:k1', 'hello')).rejects.toThrow('read-only')
    await expect(
      conn.uploadFile('archive:k1', { bytes: Buffer.from('hello world'), name: 'a.txt', mimeType: 'text/plain' })
    ).resolves.toMatchObject({ ok: false, reason: 'not_found' })
    expect(() => weComSendTarget('archive:k1')).toThrow('read-only')
  })

  it('keeps the archive out of the connection key, so setting it never redials the bot', () => {
    const agent = (archive?: { serverUrl: string; token: string }) =>
      ({
        id: 'agent',
        integrations: [
          {
            id: 'int-wecom',
            platform: 'wecom',
            config: {
              botId: 'aibot-example',
              secret: 'secret-placeholder',
              ...(archive ? { archive: { ...archive, notes: { enabled: true, quietMinutes: 30 } } } : {})
            }
          }
        ]
      }) as unknown as LoadedAgent
    const without = [...consolidateWeCom([agent()]).entries()]
    const withArchive = [
      ...consolidateWeCom([agent({ serverUrl: 'https://archive.example.test', token: TOKEN })]).entries()
    ]
    expect(withArchive[0]![0]).toBe(without[0]![0])
    expect(withArchive[0]![1].archive).toMatchObject({ serverUrl: 'https://archive.example.test', token: TOKEN })
  })
})
