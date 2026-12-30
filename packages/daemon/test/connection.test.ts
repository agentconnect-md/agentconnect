import { afterEach, describe, it, expect, vi } from 'vitest'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { encodeSlackStatusOverflowValue, SLACK_MANAGE_SESSION_SHORTCUT_CALLBACK_ID } from '@agentconnect.md/protocol'
import { consolidate, SlackConnection } from '../src/slack/connection.js'
import { notJoinedChannel } from '../src/platforms/not-joined.js'
import type { Agent } from '../src/agents/agent-schema.js'

const mk = (id: string, appToken: string, botToken: string): Agent =>
  ({
    id,
    name: id,
    status: 'active',
    runtime: 'claude',
    workspace: { mode: 'from-scratch', path: '/tmp', gitBranch: 'main', pullOnNewSession: true, skills: [] },
    integrations: [
      {
        id: `${id}-int`,
        platform: 'slack',
        core: { bindRules: [] },
        config: { botToken, appToken }
      }
    ],
    output: { mode: 'medium' },
    permissions: { policy: 'ask', autoApprove: [] },
    crons: []
  }) as unknown as Agent

describe('consolidate', () => {
  it('opens one connection per unique appToken and groups integrations', () => {
    const appToken = 'xapp-1-A123-456-secret'
    const groups = consolidate([mk('a', appToken, 'xoxb-a'), mk('b', appToken, 'xoxb-a'), mk('c', 'xapp-2', 'xoxb-c')])
    expect(groups.size).toBe(2)
    expect(groups.get(appToken)).toMatchObject({ appId: 'A123', integrations: expect.any(Array) })
    expect(groups.get(appToken)!.integrations).toHaveLength(2)
    expect(groups.get('xapp-2')!.integrations).toHaveLength(1)
  })
})

function fakeAppWith(
  sessions: { setStatus?: (a: any) => Promise<unknown>; rename?: (a: any) => Promise<unknown> } = {},
  postMessage: (a: any) => Promise<unknown> = async () => ({})
) {
  return {
    message() {},
    event() {},
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: {
      auth: { test: async () => ({ user_id: 'U1', team_id: 'T123' }) },
      chat: { postMessage, getPermalink: async () => ({ permalink: 'https://example.slack.com/thread' }) },
      agents: {
        sessions: { setStatus: sessions.setStatus ?? (async () => ({})), rename: sessions.rename ?? (async () => ({})) }
      }
    },
    start: async () => {},
    stop: async () => {}
  }
}

const deps = () => ({
  group: { appToken: 'xapp-1', botToken: 'xoxb-a', integrations: [] },
  onMessage: () => {},
  newTraceId: () => 't'
})

describe('SlackConnection initialization', () => {
  it('constructs the Bolt v5 Socket Mode receiver', () => {
    expect(() => new SlackConnection(deps() as any)).not.toThrow()
  })

  it('applies the bounded Web API policy to the app and Socket Mode receiver', () => {
    const app = (new SlackConnection(deps() as any) as any).app
    const receiverWebClient = app.receiver.client.webClient

    expect(app.client.retryConfig).toMatchObject({ retries: 2 })
    expect(app.client.timeout).toBe(30_000)
    expect(receiverWebClient.retryConfig).toMatchObject({ retries: 2 })
    expect(receiverWebClient.timeout).toBe(30_000)
  })

  it.each([true, false])(
    'uses a consistent HTTP transport for bootstrap and uploads (sendOnly=%s)',
    async (sendOnly) => {
      const requests: { contentType?: string; body: string }[] = []
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = []
        for await (const chunk of request) chunks.push(chunk)
        requests.push({ contentType: request.headers['content-type'], body: Buffer.concat(chunks).toString() })
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: true, user_id: 'UBOT', bot_id: 'BBOT' }))
      })
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const slackApiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`
      const nativeFetch = vi.fn().mockRejectedValue(new Error('native fetch unavailable'))
      vi.stubGlobal('fetch', nativeFetch)
      vi.stubEnv('HTTPS_PROXY', undefined)
      vi.stubEnv('HTTP_PROXY', undefined)
      try {
        const conn = new SlackConnection({ ...deps(), sendOnly } as any)
        const app = (conn as any).app
        app.client.slackApiUrl = slackApiUrl
        app.client.retryConfig = { retries: 0 }
        app.start = vi.fn(async () => undefined)

        await conn.start()
        expect(conn.botUserId).toBe('UBOT')
        if (!sendOnly) {
          const receiverWebClient = app.receiver.client.webClient
          receiverWebClient.slackApiUrl = slackApiUrl
          receiverWebClient.retryConfig = { retries: 0 }
          await receiverWebClient.apps.connections.open()
        }
        expect(requests).toHaveLength(sendOnly ? 1 : 3)
        expect(requests.at(-1)?.body).toBe('')

        await app.client.chat.postMessage({ channel: 'CEXAMPLE', text: 'hello' })
        expect(new URLSearchParams(requests.at(-1)?.body).get('text')).toBe('hello')
        await app.client.apiCall('example.upload', { file: Buffer.from('payload') })
        expect(requests.at(-1)?.contentType).toMatch(/^multipart\/form-data; boundary=/)
        expect(requests.at(-1)?.body).toContain('payload')
        expect(nativeFetch).not.toHaveBeenCalled()
      } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        server.closeAllConnections()
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    }
  )

  it('caches Bolt authorization across repeated events', async () => {
    const conn = new SlackConnection(deps() as any)
    const app = (conn as any).app
    const authTest = vi.fn(async () => ({
      ok: true,
      user_id: 'UBOT',
      bot_id: 'BBOT',
      url: 'https://example.slack.com/'
    }))
    app.client.auth.test = authTest
    app.start = vi.fn(async () => undefined)

    await conn.start()
    expect(authTest).toHaveBeenCalledTimes(2)

    await app.authorize({ isEnterpriseInstall: false })
    await app.authorize({ isEnterpriseInstall: false })
    expect(authTest).toHaveBeenCalledTimes(2)
  })
})

describe('SlackConnection socket restart', () => {
  afterEach(() => vi.useRealTimers())

  // A started connection on the real Bolt app, its socket open and close stubbed; `socket` is the SDK client that reports reconnects.
  async function started() {
    const conn = new SlackConnection(deps() as any)
    const app = (conn as any).app
    app.client.auth.test = async () => ({ ok: true, user_id: 'UBOT', bot_id: 'BBOT' })
    app.start = vi.fn(async () => undefined)
    app.stop = vi.fn(async () => undefined)
    await conn.start()
    app.start.mockClear()
    vi.useFakeTimers()
    return { conn, app, socket: app.receiver.client }
  }

  it('restarts a socket the SDK left down, and again until Slack says hello', async () => {
    const { conn, app, socket } = await started()
    app.start.mockRejectedValue(new Error('A request error occurred: The operation was aborted due to timeout'))

    socket.emit('reconnecting')
    await vi.advanceTimersByTimeAsync(119_000)
    expect(app.stop).not.toHaveBeenCalled()
    expect(conn.socketDown).toBe(false)

    await vi.advanceTimersByTimeAsync(1_000)
    expect(app.stop).toHaveBeenCalledTimes(1)
    expect(app.start).toHaveBeenCalledTimes(1)
    expect(conn.socketDown).toBe(true)

    await vi.advanceTimersByTimeAsync(120_000)
    expect(app.start).toHaveBeenCalledTimes(2)

    socket.emit('connected')
    expect(conn.socketDown).toBe(false)
    await vi.advanceTimersByTimeAsync(240_000)
    expect(app.start).toHaveBeenCalledTimes(2)
    await conn.stop()
  })

  it('leaves alone a socket the SDK reconnects by itself', async () => {
    const { conn, app, socket } = await started()

    socket.emit('reconnecting')
    await vi.advanceTimersByTimeAsync(60_000)
    socket.emit('connected')
    await vi.advanceTimersByTimeAsync(240_000)

    expect(app.stop).not.toHaveBeenCalled()
    expect(app.start).not.toHaveBeenCalled()
    expect(conn.socketDown).toBe(false)
    await conn.stop()
  })

  it('does not reopen the socket of a stopped connection', async () => {
    const { conn, app, socket } = await started()

    socket.emit('reconnecting')
    await conn.stop()
    socket.emit('reconnecting')
    await vi.advanceTimersByTimeAsync(240_000)

    expect(app.start).not.toHaveBeenCalled()
  })
})

describe('SlackConnection.downloadFile', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('sends the bot token only to canonical Slack file URLs and disables redirects', async () => {
    const fetchMock = vi.fn(async () => new Response('file contents', { headers: { 'content-type': 'text/plain' } }))
    vi.stubGlobal('fetch', fetchMock)
    const conn = new SlackConnection(deps() as any, () => fakeAppWith() as any)
    const url = 'https://files.slack.com/files-pri/T0123-F0456/download/note.txt'

    await expect(conn.downloadFile(url)).resolves.toEqual(Buffer.from('file contents'))
    expect(fetchMock).toHaveBeenCalledOnce()
    expect(fetchMock).toHaveBeenCalledWith(url, {
      headers: { Authorization: 'Bearer xoxb-a' },
      redirect: 'error'
    })
  })

  it('rejects URL confusion and off-origin destinations before making a request', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const conn = new SlackConnection(deps() as any, () => fakeAppWith() as any)

    for (const url of [
      'not a URL',
      'blob:https://files.slack.com/files-pri/T-F/file',
      'http://files.slack.com/files-pri/T-F/file',
      'https://files.slack.com.evil.example/files-pri/T-F/file',
      'https://user@files.slack.com/files-pri/T-F/file',
      'https://files.slack.com:8443/files-pri/T-F/file',
      'https://attacker.example/file'
    ]) {
      await expect(conn.downloadFile(url)).resolves.toBeNull()
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('SlackConnection.openDirectMessage', () => {
  it('resolves a Slack member to the app DM channel', async () => {
    const open = vi.fn(async () => ({ channel: { id: 'D123' } }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { conversations: { open } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(conn.openDirectMessage('U123')).resolves.toBe('D123')
    expect(open).toHaveBeenCalledWith({ users: 'U123' })
  })
})

// assistant-mode.md §5.5: membership is decided from every member, so the listing follows the cursor.
describe('SlackConnection.listMemberIds', () => {
  const fakeAppWithMembers = (members: (a: any) => Promise<unknown>) => ({
    message() {},
    event() {},
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: { auth: { test: async () => ({ user_id: 'U1' }) }, conversations: { members } },
    start: async () => {},
    stop: async () => {}
  })

  it('follows conversations.members to the last page', async () => {
    const members = vi
      .fn()
      .mockResolvedValueOnce({ members: ['U1', 'U2'], response_metadata: { next_cursor: 'page2' } })
      .mockResolvedValueOnce({ members: ['U3'], response_metadata: { next_cursor: '' } })
    const conn = new SlackConnection(deps() as any, () => fakeAppWithMembers(members) as any)
    expect(await conn.listMemberIds('C_PRIV')).toEqual(['U1', 'U2', 'U3'])
    expect(members.mock.calls.map(([args]) => args)).toEqual([
      { channel: 'C_PRIV', limit: 1000 },
      { channel: 'C_PRIV', limit: 1000, cursor: 'page2' }
    ])
  })

  it('fails rather than answer from part of a conversation too large to list', async () => {
    const members = vi.fn(async () => ({ members: ['U1'], response_metadata: { next_cursor: 'more' } }))
    const conn = new SlackConnection(deps() as any, () => fakeAppWithMembers(members) as any)
    await expect(conn.listMemberIds('C_HUGE')).rejects.toThrow(/pages of members/)
    expect(members).toHaveBeenCalledTimes(20)
  })
})

// assistant-mode.md §5.3: a post no event triggered asks whether the channel is a Slack Connect one now.
describe('SlackConnection.getChannelInfo', () => {
  const fakeAppWithInfo = (channel: Record<string, unknown>) => ({
    message() {},
    event() {},
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: { conversations: { info: async () => ({ channel }) } },
    start: async () => {},
    stop: async () => {}
  })

  it('reports a share, or an invitation to one, and null for a channel shared with no one', async () => {
    const reasonOf = async (channel: Record<string, unknown>) =>
      (await new SlackConnection(deps() as any, () => fakeAppWithInfo(channel) as any).getChannelInfo('C1'))
        .externalReason
    expect(await reasonOf({ id: 'C1', is_ext_shared: true })).toBe('externallyShared')
    expect(await reasonOf({ id: 'C1', is_pending_ext_shared: true })).toBe('externallyShared')
    expect(await reasonOf({ id: 'C1', is_ext_shared: false })).toBeNull()
    expect(await reasonOf({ id: 'C1' })).toBeNull()
  })

  // assistant-mode.md §5.13: the topic, and the purpose as the description; an empty one is left out.
  it('reports the topic and the purpose as the description', async () => {
    const infoOf = async (channel: Record<string, unknown>) =>
      await new SlackConnection(deps() as any, () => fakeAppWithInfo(channel) as any).getChannelInfo('C1')
    expect(
      await infoOf({ id: 'C1', topic: { value: 'Freeze on Thursdays' }, purpose: { value: 'Release coordination' } })
    ).toMatchObject({ topic: 'Freeze on Thursdays', description: 'Release coordination' })
    const bare = await infoOf({ id: 'C1', topic: { value: '' }, purpose: { value: '' } })
    expect(bare).not.toHaveProperty('topic')
    expect(bare).not.toHaveProperty('description')
  })
})

describe('SlackConnection.listBotChannels', () => {
  const fakeAppWithConversations = (pages: any[], fail = false) => {
    let call = 0
    return {
      message() {},
      event() {},
      action() {},
      shortcut() {},
      command() {},
      view() {},
      client: {
        auth: { test: async () => ({ user_id: 'U1' }) },
        users: {
          conversations: async () => {
            if (fail) throw new Error('missing_scope')
            return pages[call++] ?? { channels: [] }
          }
        }
      },
      start: async () => {},
      stop: async () => {}
    }
  }

  it('paginates membership and identifies Code sessions, excluding DMs and archived channels', async () => {
    const conn = new SlackConnection(
      deps() as any,
      () =>
        fakeAppWithConversations([
          {
            channels: [
              { id: 'C1', name: 'deploys' },
              { id: 'D1', is_im: true }, // DM — excluded
              { id: 'C2', name: 'ops', is_private: true }
            ],
            response_metadata: { next_cursor: 'page2' }
          },
          {
            channels: [
              { id: 'C3', name: 'code-task', properties: { record_channel: { record_type: 'agent_channel' } } },
              { id: 'C4', name: 'archived-task', is_archived: true }
            ]
          }
        ]) as any
    )
    const channels = await conn.listBotChannels()
    expect(channels).toEqual([
      { id: 'C1', name: 'deploys', isPrivate: false, isCodeSession: false, externalReason: null },
      { id: 'C2', name: 'ops', isPrivate: true, isCodeSession: false, externalReason: null },
      { id: 'C3', name: 'code-task', isPrivate: false, isCodeSession: true, externalReason: null }
    ])
  })

  // assistant-mode.md §5.3: a Slack Connect channel is external, read from the listing already made.
  it('marks a Slack Connect channel external from the listing it already makes', async () => {
    const conn = new SlackConnection(
      deps() as any,
      () =>
        fakeAppWithConversations([
          {
            channels: [
              { id: 'C1', name: 'partners', is_ext_shared: true },
              { id: 'C2', name: 'invited', is_pending_ext_shared: true },
              { id: 'C3', name: 'plain' }
            ]
          }
        ]) as any
    )
    expect((await conn.listBotChannels())?.map((c) => c.externalReason)).toEqual([
      'externallyShared',
      'externallyShared',
      null
    ])
  })

  it('returns null on an API failure (never mistaken for "left all channels")', async () => {
    const conn = new SlackConnection(deps() as any, () => fakeAppWithConversations([], true) as any)
    expect(await conn.listBotChannels()).toBeNull()
  })

  it('lists every public channel of the workspace, marking the ones the bot is in, plus its private channels', async () => {
    // Public channels come from the workspace-wide conversations.list, member or not; private ones only from the membership snapshot.
    const pages = [
      {
        channels: [
          { id: 'C1', name: 'joined-public' },
          { id: 'C5', name: 'other-public' }
        ],
        response_metadata: { next_cursor: 'page2' }
      },
      { channels: [{ id: 'C6', name: 'more-public' }] }
    ]
    let page = 0
    const conversationsList = vi.fn(async () => pages[page++] ?? { channels: [] })
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: {
            auth: { test: async () => ({ user_id: 'U1' }) },
            users: {
              conversations: async () => ({
                channels: [
                  { id: 'C1', name: 'joined-public' },
                  { id: 'C2', name: 'joined-private', is_private: true }
                ]
              })
            },
            conversations: { list: conversationsList }
          },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(conn.listChannels()).resolves.toEqual([
      { id: 'C1', name: 'joined-public', joined: true },
      { id: 'C5', name: 'other-public', joined: false },
      { id: 'C6', name: 'more-public', joined: false },
      { id: 'C2', name: 'joined-private', isPrivate: true, joined: true }
    ])
    expect(conversationsList).toHaveBeenNthCalledWith(1, {
      types: 'public_channel',
      exclude_archived: true,
      limit: 1000
    })
    expect(conversationsList).toHaveBeenNthCalledWith(2, {
      types: 'public_channel',
      exclude_archived: true,
      limit: 1000,
      cursor: 'page2'
    })
  })
})

// Slack requires membership even in a public channel; the connection never joins on its own (#2979): it tags the refusal so core can ask a person first.
describe('SlackConnection never joins a public channel on its own', () => {
  const notInChannel = () =>
    Object.assign(new Error('An API error occurred: not_in_channel'), { data: { error: 'not_in_channel' } })
  const appWith = (client: Record<string, unknown>) =>
    ({
      message() {},
      event() {},
      action() {},
      shortcut() {},
      command() {},
      view() {},
      client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, ...client },
      start: async () => {},
      stop: async () => {}
    }) as any

  it('tags a channel-history refusal with the channel and joins nothing', async () => {
    const history = vi.fn(async () => {
      throw notInChannel()
    })
    const join = vi.fn(async () => ({ ok: true }))
    const conn = new SlackConnection(deps() as any, () => appWith({ conversations: { history, join } }))

    const err = await conn.getChannelHistory('C1').catch((e: unknown) => e)
    expect((err as Error).message).toBe('Slack channel history failed: not_in_channel')
    expect(notJoinedChannel(err)).toBe('C1')
    expect(join).not.toHaveBeenCalled()
    expect(history).toHaveBeenCalledTimes(1)
  })

  it('tags a refused post and thread read, and leaves another refusal untagged', async () => {
    const postMessage = vi.fn().mockRejectedValueOnce(notInChannel())
    const replies = vi
      .fn()
      .mockRejectedValueOnce(notInChannel())
      .mockRejectedValueOnce(Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } }))
    const join = vi.fn(async () => ({ ok: true }))
    const conn = new SlackConnection({ ...deps(), sendIntervalMs: 0 } as any, () =>
      appWith({ chat: { postMessage }, conversations: { replies, join } })
    )

    expect(notJoinedChannel(await conn.postMessage('C1', 'body').catch((e: unknown) => e))).toBe('C1')
    const read = await conn.getThreadReplies('C2', '100.1', 200, { throwOnError: true }).catch((e: unknown) => e)
    expect(notJoinedChannel(read)).toBe('C2')
    const gone = await conn.getThreadReplies('C3', '100.1', 200, { throwOnError: true }).catch((e: unknown) => e)
    expect(notJoinedChannel(gone)).toBeUndefined()
    expect(join).not.toHaveBeenCalled()
  })

  it('joins only when asked to, through conversations.join', async () => {
    const join = vi.fn(async () => ({ ok: true }))
    const conn = new SlackConnection(deps() as any, () => appWith({ conversations: { join } }))

    await conn.joinChannel('C1')
    expect(join).toHaveBeenCalledWith({ channel: 'C1' })
  })
})

describe('SlackConnection.getThreadReplies', () => {
  it('can surface snapshot failures to the turn-final refresh caller', async () => {
    const replies = vi.fn(async () => {
      throw Object.assign(new Error('rate_limited'), { code: 'slack_webapi_rate_limited' })
    })
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(conn.getThreadReplies('C1', '100.1', 200, { throwOnError: true })).rejects.toThrow('rate_limited')
  })

  it('marks a bounded snapshot as truncated when provider rows remain', async () => {
    const replies = vi.fn(async () => ({
      messages: [
        { ts: '100.2', user: 'U1', text: 'first' },
        { ts: '100.3', user: 'U1', text: 'second' }
      ],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )
    const readState = { truncated: false }

    await expect(conn.getThreadReplies('C1', '100.1', 1, { readState })).resolves.toHaveLength(1)
    expect(readState.truncated).toBe(true)
  })

  it('bounds an incremental thread snapshot by the delivered watermark and wall-clock cutoff', async () => {
    const replies = vi.fn(async () => ({
      messages: [{ ts: '100.3', user: 'U1', text: 'latest unread' }],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await conn.getThreadReplies('C1', '100.1', 200, { oldest: '100.2', latest: '100.4' })
    expect(replies).toHaveBeenCalledWith({
      channel: 'C1',
      ts: '100.1',
      limit: 200,
      include_all_metadata: true,
      oldest: '100.2',
      latest: '100.4',
      inclusive: false
    })
  })

  it('recovers an AgentConnect author id from shared-bot message metadata', async () => {
    const replies = vi.fn(async () => ({
      messages: [
        {
          ts: '100.3',
          user: 'USHARED',
          bot_id: 'BSHARED',
          app_id: 'AAGENTCONNECT',
          bot_profile: { name: 'example-bot', icons: { image_72: 'https://avatars.example.test/bot.png' } },
          text: '@agent-a → @agent-b: review this',
          metadata: {
            event_type: 'agentconnect_thread_event',
            event_payload: { author_agent_id: 'agent-a' }
          }
        }
      ],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(conn.getThreadReplies('C1', '100.1')).resolves.toEqual([
      expect.objectContaining({
        sender: 'BSHARED',
        senderName: 'example-bot',
        senderAvatarUrl: 'https://avatars.example.test/bot.png',
        agentAuthorId: 'agent-a',
        appId: 'AAGENTCONNECT',
        isBot: true
      })
    ])
  })

  it('recovers visible legacy attachment text when backfilling a thread', async () => {
    const replies = vi.fn(async () => ({
      messages: [
        {
          ts: '100.2',
          bot_id: 'BCHANGELOGUE',
          text: '<@UBOT>',
          attachments: [
            {
              title: 'reth v2.4.0',
              title_link: 'https://example.test/reth/releases/v2.4.0',
              text: 'Performance improvements',
              actions: [{ type: 'button', text: 'Acknowledge' }]
            }
          ]
        }
      ],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    const [message] = await conn.getThreadReplies('C1', '100.1')
    expect(message?.text).toContain('<https://example.test/reth/releases/v2.4.0|reth v2.4.0>')
    expect(message?.text).toContain('Performance improvements')
    expect(message?.text).not.toContain('Acknowledge')
  })

  it('flags daemon chrome from its metadata event_type so the backfill can skip it', async () => {
    const replies = vi.fn(async () => ({
      messages: [
        {
          ts: '100.2',
          bot_id: 'BSHARED',
          text: ':bar_chart: opus',
          metadata: { event_type: 'agentconnect_chrome', event_payload: { owner_agent_id: 'agent-a' } }
        },
        { ts: '100.3', user: 'U1', text: 'a human message' }
      ],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(conn.getThreadReplies('C1', '100.1')).resolves.toEqual([
      expect.objectContaining({ ts: '100.2', chrome: true, chromeOwnerAgentId: 'agent-a' }),
      expect.objectContaining({ ts: '100.3', chrome: false })
    ])
  })

  it('links the root plainly and each reply inside its thread, and links nothing before auth.test names the workspace', async () => {
    const replies = vi.fn(async () => ({
      messages: [
        { ts: '100.1', user: 'U1', text: 'root' },
        { ts: '100.2', user: 'U2', text: 'reply', thread_ts: '100.1' }
      ],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { replies } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    expect((await conn.getThreadReplies('C1', '100.1')).map((m) => m.link)).toEqual([undefined, undefined])
    conn.workspaceUrl = 'https://workspace.example.test/'
    expect((await conn.getThreadReplies('C1', '100.1')).map((m) => m.link)).toEqual([
      'https://workspace.example.test/archives/C1/p1001',
      'https://workspace.example.test/archives/C1/p1002?thread_ts=100.1&cid=C1'
    ])
  })
})

describe('SlackConnection.getChannelHistory', () => {
  it('forwards the official cursor and time bounds and returns one page', async () => {
    const history = vi.fn(async () => ({
      messages: [
        { ts: '100.5', user: 'U1', text: 'latest', thread_ts: '100.1', reply_count: 2 },
        { ts: '100.4', bot_id: 'B1', text: 'bot message' }
      ],
      has_more: true,
      response_metadata: { next_cursor: 'next-page' }
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { history } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(
      conn.getChannelHistory('C1', { cursor: 'previous-page', limit: 2, oldest: '100.0', latest: '100.5' })
    ).resolves.toEqual({
      messages: [
        { sender: 'U1', ts: '100.5', text: 'latest', isBot: false, threadTs: '100.1', replyCount: 2 },
        { sender: 'B1', ts: '100.4', text: 'bot message', isBot: true }
      ],
      hasMore: true,
      nextCursor: 'next-page'
    })
    expect(history).toHaveBeenCalledWith({
      channel: 'C1',
      cursor: 'previous-page',
      limit: 2,
      oldest: '100.0',
      latest: '100.5',
      inclusive: true
    })
  })

  it('surfaces a bounded Slack API error code to the caller', async () => {
    const history = vi.fn(async () => {
      throw { data: { error: 'missing_scope' } }
    })
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { history } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await expect(conn.getChannelHistory('C1')).rejects.toThrow('Slack channel history failed: missing_scope')
  })

  it('links each message from the workspace URL, a broadcast reply inside its thread', async () => {
    const history = vi.fn(async () => ({
      messages: [
        { ts: '100.5', user: 'U1', text: 'also sent to the channel', thread_ts: '100.1' },
        { ts: '100.1', user: 'U2', text: 'root', thread_ts: '100.1', reply_count: 3 },
        { ts: '100.0', user: 'U3', text: 'plain' }
      ],
      has_more: false
    }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { history } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )
    conn.workspaceUrl = 'https://workspace.example.test/'

    const page = await conn.getChannelHistory('C1')
    expect(page.messages.map((m) => m.link)).toEqual([
      'https://workspace.example.test/archives/C1/p1005?thread_ts=100.1&cid=C1',
      'https://workspace.example.test/archives/C1/p1001',
      'https://workspace.example.test/archives/C1/p1000'
    ])
  })
})

describe('SlackConnection membership events', () => {
  const fakeAppWithEvents = (
    handlers: Map<string, (a: { event: unknown }) => unknown>,
    actions?: Map<string, (a: any) => unknown>,
    opened?: any[],
    shortcuts?: Map<string, (a: any) => unknown>
  ) => ({
    message() {},
    event(type: string, h: (a: { event: unknown }) => unknown) {
      handlers.set(type, h)
    },
    action(id: string, h: (a: any) => unknown) {
      actions?.set(id, h)
    },
    shortcut(id: string, h: (a: any) => unknown) {
      shortcuts?.set(id, h)
    },
    command() {},
    view() {},
    client: {
      auth: { test: async () => ({ user_id: 'UBOT' }) },
      views: { open: async (a: any) => void opened?.push(a), update: async () => {} }
    },
    start: async () => {},
    stop: async () => {}
  })

  it('fires onChannelsChanged when the BOT joins, and on channel_left/group_left', async () => {
    const handlers = new Map<string, (a: { event: unknown }) => unknown>()
    let changed = 0
    const conn = new SlackConnection(
      { ...deps(), onChannelsChanged: () => changed++ } as any,
      () => fakeAppWithEvents(handlers) as any
    )
    await conn.start()
    // Another user joining is NOT a membership change for us.
    await handlers.get('member_joined_channel')!({ event: { user: 'USOMEONE', channel: 'C1' } })
    expect(changed).toBe(0)
    await handlers.get('member_joined_channel')!({ event: { user: 'UBOT', channel: 'C1' } })
    expect(changed).toBe(1)
    await handlers.get('channel_left')!({ event: { channel: 'C1' } })
    await handlers.get('group_left')!({ event: { channel: 'G1' } })
    expect(changed).toBe(3)
  })

  // assistant-mode.md §5.13: the bot's own join names its channel and inviter for the re-list that detects it.
  it('names the channel the bot joined and who added it, and nobody else’s join', async () => {
    const handlers = new Map<string, (a: { event: unknown }) => unknown>()
    const changes: unknown[] = []
    const conn = new SlackConnection(
      { ...deps(), onChannelsChanged: (joined?: unknown) => changes.push(joined) } as any,
      () => fakeAppWithEvents(handlers) as any
    )
    await conn.start()
    await handlers.get('member_joined_channel')!({ event: { user: 'USOMEONE', channel: 'C1', inviter: 'UALICE' } })
    await handlers.get('member_joined_channel')!({ event: { user: 'UBOT', channel: 'C1', inviter: 'UALICE' } })
    await handlers.get('member_joined_channel')!({ event: { user: 'UBOT', channel: 'C2' } })
    await handlers.get('channel_left')!({ event: { channel: 'C1' } })
    expect(changes).toEqual([{ channel: 'C1', inviter: 'UALICE' }, { channel: 'C2' }, undefined])
  })

  // assistant-mode.md §5.3: another member joining is looked up once, for every agent's integration.
  describe('a member joining', () => {
    const joinWorld = (users: Record<string, object>, watched: boolean, home: object = { team_id: 'T1' }) => {
      const handlers = new Map<string, (a: { event: unknown; body?: unknown }) => unknown>()
      const info = vi.fn(async ({ user }: { user: string }) => ({ user: users[user] }))
      const external: [string, string][] = []
      const conn = new SlackConnection(
        {
          ...deps(),
          checksJoinedMembers: () => watched,
          onPlaceExternal: (channel: string, reason: string) => external.push([channel, reason])
        } as any,
        () =>
          ({
            ...fakeAppWithEvents(handlers),
            client: {
              auth: { test: async () => ({ user_id: 'UBOT', ...home }) },
              views: { open: async () => {}, update: async () => {} },
              users: { info }
            }
          }) as any
      )
      const join = async (user: string, body?: unknown, channel = 'C1') =>
        await handlers.get('member_joined_channel')!({ event: { user, channel }, ...(body ? { body } : {}) })
      return { conn, info, external, join }
    }

    it('marks the channel external for a guest or an outside member, and not for a full member', async () => {
      const w = joinWorld(
        {
          UGUEST: { id: 'UGUEST', team_id: 'T1', is_restricted: true },
          UOUT: { id: 'UOUT', team_id: 'T9' },
          UFULL: { id: 'UFULL', team_id: 'T1' }
        },
        true
      )
      await w.conn.start()
      await w.join('UGUEST')
      await w.join('UOUT')
      await w.join('UFULL')
      expect(w.info).toHaveBeenCalledTimes(3)
      expect(w.external).toEqual([
        ['C1', 'guestMember'],
        ['C1', 'externalMember']
      ])
    })

    it('reads a share off the envelope when the member is a full one, or when the lookup fails', async () => {
      const w = joinWorld({ UFULL: { id: 'UFULL', team_id: 'T1' } }, true)
      w.info.mockImplementationOnce(async () => {
        throw new Error('ratelimited')
      })
      await w.conn.start()
      await w.join('UFULL', { is_ext_shared_channel: true })
      await w.join('UFULL', { is_ext_shared_channel: true })
      expect(w.external).toEqual([
        ['C1', 'externallyShared'],
        ['C1', 'externallyShared']
      ])
    })

    it('makes no lookup when no agent’s integration is on the socket', async () => {
      const w = joinWorld({ UGUEST: { id: 'UGUEST', team_id: 'T1', is_restricted: true } }, false)
      await w.conn.start()
      await w.join('UGUEST', { is_ext_shared_channel: true })
      expect(w.info).not.toHaveBeenCalled()
      expect(w.external).toEqual([])
    })

    it('keeps a member of a sibling workspace of the same Enterprise Grid internal, and not one of another organization', async () => {
      const w = joinWorld(
        {
          USIB: { id: 'USIB', team_id: 'T2', enterprise_user: { enterprise_id: 'E1' } },
          UOUT: { id: 'UOUT', team_id: 'T3', enterprise_user: { enterprise_id: 'E9' } }
        },
        true,
        { team_id: 'T1', enterprise_id: 'E1' }
      )
      await w.conn.start()
      await w.join('USIB')
      expect(w.external).toEqual([])
      await w.join('UOUT')
      expect(w.external).toEqual([['C1', 'externalMember']])
    })

    it('asks once per person however many channels they join, and asks again after a minute', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
      try {
        const w = joinWorld({ UGUEST: { id: 'UGUEST', team_id: 'T1', is_restricted: true } }, true)
        await w.conn.start()
        await Promise.all(['C1', 'C2', 'C3'].map((channel) => w.join('UGUEST', undefined, channel)))
        await w.join('UGUEST', undefined, 'C4')
        expect(w.info).toHaveBeenCalledTimes(1)
        expect(w.external.map(([channel]) => channel).sort()).toEqual(['C1', 'C2', 'C3', 'C4'])
        now.mockReturnValue(1_000_000 + 60_000)
        await w.join('UGUEST', undefined, 'C5')
        expect(w.info).toHaveBeenCalledTimes(2)
      } finally {
        now.mockRestore()
      }
    })

    it('looks up a burst of different people a few at a time instead of all at once, joins and membership checks alike', async () => {
      const users = Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`U${i}`, { id: `U${i}`, team_id: 'T1' }] as const)
      )
      const w = joinWorld(users, true)
      let running = 0
      let peak = 0
      const waiting: (() => void)[] = []
      w.info.mockImplementation(async ({ user }: { user: string }) => {
        running++
        peak = Math.max(peak, running)
        await new Promise<void>((resolve) => waiting.push(resolve))
        running--
        return { user: users[user] }
      })
      await w.conn.start()
      const lookups = Object.keys(users).map((user, i) => (i % 2 ? w.join(user) : w.conn.isFullMember(user)))
      await vi.waitFor(() => expect(waiting).toHaveLength(4))
      expect(w.info).toHaveBeenCalledTimes(4)
      while (waiting.length > 0 || w.info.mock.calls.length < 12) {
        waiting.shift()?.()
        await new Promise((resolve) => setImmediate(resolve))
      }
      await Promise.all(lookups)
      expect(w.info).toHaveBeenCalledTimes(12)
      expect(peak).toBe(4)
      expect(w.external).toEqual([])
    })

    // assistant-mode.md §5.5: a draft's asker is a full member only on the platform's word, from the joins' lookup.
    describe('and a full-member check', () => {
      const people = {
        UFULL: { id: 'UFULL', team_id: 'T1' },
        UGUEST: { id: 'UGUEST', team_id: 'T1', is_restricted: true },
        UOUT: { id: 'UOUT', team_id: 'T9' },
        UOTHERBOT: { id: 'UOTHERBOT', team_id: 'T1', is_bot: true }
      }

      it('tells a full member from a guest, an outside member or a bot', async () => {
        const w = joinWorld(people, true)
        await w.conn.start()
        expect(await Promise.all(Object.keys(people).map((user) => w.conn.isFullMember(user)))).toEqual([
          true,
          false,
          false,
          false
        ])
      })

      it('shares one lookup per person a minute with the joins', async () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
        try {
          const w = joinWorld(people, true)
          await w.conn.start()
          await w.join('UFULL')
          expect(await w.conn.isFullMember('UFULL')).toBe(true)
          expect(await w.conn.isFullMember('UFULL')).toBe(true)
          expect(w.info).toHaveBeenCalledTimes(1)
          now.mockReturnValue(1_000_000 + 60_000)
          expect(await w.conn.isFullMember('UFULL')).toBe(true)
          expect(w.info).toHaveBeenCalledTimes(2)
        } finally {
          now.mockRestore()
        }
      })

      it('fails closed when the lookup fails, and asks again next time', async () => {
        const w = joinWorld(people, true)
        w.info.mockImplementationOnce(async () => {
          throw new Error('ratelimited')
        })
        await w.conn.start()
        expect(await w.conn.isFullMember('UFULL')).toBe(false)
        expect(await w.conn.isFullMember('UFULL')).toBe(true)
        expect(w.info).toHaveBeenCalledTimes(2)
      })
    })
  })

  // assistant-mode.md §5.3: the Events API envelope says when a message comes from a Slack Connect channel.
  it('marks a message from a Slack Connect channel as externally shared, from the envelope', async () => {
    let messageHandler!: (a: { message: unknown; body?: unknown }) => unknown
    const delivered: any[] = []
    const conn = new SlackConnection(
      { ...deps(), onMessage: (msg: unknown) => delivered.push(msg) } as any,
      () =>
        ({
          ...fakeAppWithEvents(new Map()),
          message(h: (a: { message: unknown; body?: unknown }) => unknown) {
            messageHandler = h
          }
        }) as any
    )
    await conn.start()
    const message = (ts: string) => ({ type: 'message', channel: 'C1', ts, user: 'U1', text: 'hi' })
    await messageHandler({ message: message('1730000000.000001'), body: { is_ext_shared_channel: true } })
    await messageHandler({ message: message('1730000000.000002'), body: { is_ext_shared_channel: false } })
    expect(delivered.map((msg) => msg.externallyShared)).toEqual([true, undefined])
  })

  it('acknowledges the permission-update URL button', async () => {
    const actions = new Map<string, (a: any) => unknown>()
    const conn = new SlackConnection(deps() as any, () => fakeAppWithEvents(new Map(), actions) as any)
    await conn.start()
    const ack = vi.fn(async () => {})
    await actions.get('ac_update_permissions')!({ ack, action: {} })
    expect(ack).toHaveBeenCalledOnce()
  })

  it('opens the controls modal on Configure and routes status actions by session key', async () => {
    const KEY = 'slack:C1:T1:bot-a'
    const handlers = new Map<string, (a: { event: unknown }) => unknown>()
    const actions = new Map<string, (a: any) => unknown>()
    const opened: any[] = []
    const seen: { kind: string; sessionKey: string; model?: string }[] = []
    const conn = new SlackConnection(
      {
        ...deps(),
        onStatusAction: (a: any) => seen.push(a),
        onStatusInfo: (k: string) => ({
          info: { model: 'opus-4.8', models: ['opus-4.8'] },
          identity: {
            name: 'Review Bot',
            agentUrl: 'https://app/agents/review-bot',
            iconUrl: 'https://app/icons/review-bot.png',
            sessionTitle: 'Fix login flow'
          },
          link: `https://app/s/${k}`
        })
      } as any,
      () => fakeAppWithEvents(handlers, actions, opened) as any
    )
    await conn.start()
    const ack = async () => {}

    // Configure: opens a modal (via trigger_id) carrying the session key in private_metadata.
    await actions.get('ac_manage')!({ ack, action: { value: KEY }, body: { trigger_id: 'trig-1' } })
    expect(opened).toHaveLength(1)
    expect(opened[0].trigger_id).toBe('trig-1')
    expect(opened[0].view.private_metadata).toBe(KEY)
    expect(opened[0].view.blocks[0]).toEqual({
      type: 'context',
      elements: [
        { type: 'image', image_url: 'https://app/icons/review-bot.png', alt_text: 'Review Bot' },
        { type: 'mrkdwn', text: '<https://app/agents/review-bot|Review Bot> ·' },
        { type: 'mrkdwn', text: `<https://app/s/${KEY}|View session>` }
      ]
    })
    expect(opened[0].view.title.text).toBe('Session · Fix login flow')

    // The compact overflow uses the same modal and cancel paths.
    await actions.get('ac_more')!({
      ack,
      action: { block_id: KEY, selected_option: { value: encodeSlackStatusOverflowValue('manage') } },
      body: { trigger_id: 'trig-2' }
    })
    expect(opened).toHaveLength(2)
    expect(opened[1].view.private_metadata).toBe(KEY)
    await actions.get('ac_more')!({
      ack,
      action: { selected_option: { value: JSON.stringify({ v: 1, action: 'manage', target: KEY }) } },
      body: { trigger_id: 'trig-legacy' }
    })
    expect(opened).toHaveLength(3)
    expect(opened[2].view.private_metadata).toBe(KEY)
    await actions.get('ac_more')!({
      ack,
      action: { block_id: KEY, selected_option: { value: encodeSlackStatusOverflowValue('cancel') } },
      body: {}
    })

    // Inside the modal, the session key comes from view.private_metadata.
    await actions.get('ac_set_model')!({
      ack,
      action: { selected_option: { value: 'opus-4.8' } },
      body: { view: { id: 'V1', private_metadata: KEY } }
    })
    await actions.get('ac_cancel')!({ ack, action: {}, body: { view: { id: 'V1', private_metadata: KEY } } })

    expect(seen).toEqual([
      { kind: 'cancel', sessionKey: KEY },
      { kind: 'set-model', sessionKey: KEY, model: 'opus-4.8' },
      { kind: 'cancel', sessionKey: KEY }
    ])
  })

  it('opens the selected conversation session from the message shortcut', async () => {
    const KEY = 'slack:C1:T1:bot-a'
    const shortcuts = new Map<string, (a: any) => unknown>()
    const opened: any[] = []
    const resolve = vi.fn().mockReturnValueOnce(KEY).mockReturnValueOnce(undefined)
    const conn = new SlackConnection(
      {
        ...deps(),
        onMessageShortcut: resolve,
        onStatusInfo: (key: string) => ({
          info: { model: 'opus-4.8' },
          link: `https://app/s/${key}`
        })
      } as any,
      () => fakeAppWithEvents(new Map(), new Map(), opened, shortcuts) as any
    )
    await conn.start()
    const handler = shortcuts.get(SLACK_MANAGE_SESSION_SHORTCUT_CALLBACK_ID)!
    const ack = vi.fn(async () => {})

    await handler({
      ack,
      shortcut: {
        trigger_id: 'trig-shortcut',
        channel: { id: 'C1' },
        message: { ts: 'T1.2', thread_ts: 'T1' },
        user: { id: 'U1' }
      }
    })

    expect(ack).toHaveBeenCalledOnce()
    expect(resolve).toHaveBeenCalledWith({ channel: 'C1', thread: 'T1', userId: 'U1' })
    expect(opened[0]).toMatchObject({
      trigger_id: 'trig-shortcut',
      view: { private_metadata: KEY }
    })

    await handler({
      ack: async () => {},
      shortcut: {
        trigger_id: 'trig-missing',
        channel: { id: 'C2' },
        message: { ts: 'T2' },
        user: { id: 'U1' }
      }
    })
    expect(opened[1]).toMatchObject({
      trigger_id: 'trig-missing',
      view: {
        title: { text: 'Session options' },
        blocks: [{ text: { text: 'No AgentConnect session was found for this conversation.' } }]
      }
    })
  })

  it('openStatusModal lets a forwarded shared click override view.private_metadata', async () => {
    const KEY = 'slack:C1:T1:bot-a'
    const TARGET = JSON.stringify({ v: 1, agentId: 'bot-a', integrationId: 'int-a', sessionKey: KEY })
    const opened: any[] = []
    const conn = new SlackConnection(
      {
        ...deps(),
        onStatusInfo: (k: string) => ({
          info: { model: 'opus-4.8' },
          link: `https://app/s/${k}`
        })
      } as any,
      () => fakeAppWithEvents(new Map(), new Map(), opened) as any
    )

    await conn.openStatusModal('trig-shared', KEY, TARGET)

    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({
      trigger_id: 'trig-shared',
      view: { private_metadata: TARGET }
    })
  })
})

describe('SlackConnection assistant DM threads', () => {
  it('rebases DM message events onto the active assistant thread', async () => {
    let messageHandler!: (a: { message: unknown }) => unknown
    const events = new Map<string, (a: { event: unknown }) => unknown>()
    const delivered: unknown[] = []
    const conn = new SlackConnection(
      {
        ...deps(),
        onMessage: (msg: unknown) => delivered.push(msg)
      } as any,
      () =>
        ({
          message(h: (a: { message: unknown }) => unknown) {
            messageHandler = h
          },
          event(type: string, h: (a: { event: unknown }) => unknown) {
            events.set(type, h)
          },
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: {
            auth: { test: async () => ({ user_id: 'UBOT' }) },
            views: { open: async () => {}, update: async () => {} }
          },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await conn.start()
    await events.get('assistant_thread_started')!({
      event: {
        type: 'assistant_thread_started',
        assistant_thread: {
          user_id: 'U1',
          channel_id: 'D1',
          thread_ts: '1729999327.187299'
        }
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        channel: 'D1',
        channel_type: 'im',
        ts: '1730000000.000001',
        user: 'U1',
        text: 'hello'
      }
    })

    expect(delivered).toHaveLength(1)
    expect(delivered[0]).toMatchObject({
      channel: 'D1',
      thread: '1729999327.187299',
      isDm: true,
      text: 'hello'
    })
  })

  it('ignores structural and Slack system events while retaining human and peer-bot chat', async () => {
    let messageHandler!: (a: { message: unknown }) => unknown
    const delivered: any[] = []
    const conn = new SlackConnection(
      {
        ...deps(),
        onMessage: (msg: unknown) => delivered.push(msg)
      } as any,
      () =>
        ({
          message(h: (a: { message: unknown }) => unknown) {
            messageHandler = h
          },
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: {
            auth: { test: async () => ({ user_id: 'UBOT', bot_id: 'BSELF' }) },
            views: { open: async () => {}, update: async () => {} }
          },
          start: async () => {},
          stop: async () => {}
        }) as any
    )

    await conn.start()
    await messageHandler({
      message: {
        type: 'message',
        subtype: 'message_changed',
        hidden: true,
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484103.018100',
        message: {
          type: 'message',
          subtype: 'assistant_app_thread',
          user: 'UBOT',
          text: 'Updated title',
          thread_ts: '1727484091.821349',
          ts: '1727484091.821349'
        }
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        subtype: 'message_deleted',
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484104.000000'
      }
    })
    // Slack documents that Events API message_replied wrappers can omit subtype.
    // Hidden+nested shape and the lack of a top-level author must still exclude it.
    await messageHandler({
      message: {
        type: 'message',
        hidden: true,
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484104.500000',
        message: {
          type: 'message',
          user: 'U1',
          text: 'thread root update',
          thread_ts: '1727484091.821349',
          ts: '1727484091.821349'
        }
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        subtype: 'assistant_app_thread',
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484105.000000',
        user: 'U1',
        text: 'thread metadata'
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484105.500000',
        user: 'USLACK',
        text: '<@U1> added you to <#C1>.'
      }
    })
    expect(delivered).toEqual([])

    await messageHandler({
      message: {
        type: 'message',
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484106.000000',
        user: 'U1',
        text: 'hello'
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        subtype: 'file_share',
        channel: 'D1',
        channel_type: 'im',
        ts: '1727484107.000000',
        user: 'U1',
        text: 'see attachment'
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        subtype: 'thread_broadcast',
        channel: 'C1',
        ts: '1727484108.000000',
        thread_ts: '1727484000.000000',
        user: 'U1',
        text: 'also send to channel'
      }
    })
    await messageHandler({
      message: {
        type: 'message',
        subtype: 'me_message',
        channel: 'C1',
        ts: '1727484109.000000',
        user: 'U1',
        text: 'is checking the deployment'
      }
    })
    const botMessage = { type: 'message', subtype: 'bot_message', channel: 'C1' }
    await messageHandler({
      message: { ...botMessage, ts: '1727484109.500000', bot_id: 'BSELF', text: 'self echo' }
    })
    await messageHandler({
      message: { ...botMessage, ts: '1727484110.000000', bot_id: 'BPEER', text: 'peer bot update' }
    })

    expect(delivered.map((msg) => msg.text)).toEqual([
      'hello',
      'see attachment',
      'also send to channel',
      'is checking the deployment',
      'peer bot update'
    ])
  })
})

describe('SlackConnection.setStatus', () => {
  it('reports whether Slack took the lifecycle write: true on success and on a dedupe hit, false on failure', async () => {
    let fail = false
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        fakeAppWith({
          setStatus: async () => {
            if (fail) throw new Error('internal_error')
            return {}
          }
        }) as any
    )
    expect(await conn.setStatus('C1', '123.45', 'is thinking…')).toBe(true)
    // Same signature again: nothing is sent, but the slot already shows the state.
    expect(await conn.setStatus('C1', '123.45', 'is thinking…')).toBe(true)
    fail = true
    expect(await conn.setStatus('C1', '123.45', '')).toBe(false)
  })

  it('maps a working status to agents.sessions.setStatus with the acting agent identity', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => fakeAppWith({ setStatus: async (a) => void calls.push(a) }) as any
    )
    await conn.setStatus('C1', '123.45', 'is thinking…', {
      username: '  Release Captain  ',
      icon_url: '  https://console.example.test/icons/bot-a  '
    })
    expect(calls).toEqual([
      {
        channel_id: 'C1',
        thread_ts: '123.45',
        status: 'processing',
        username: 'Release Captain',
        icon_url: 'https://console.example.test/icons/bot-a'
      }
    ])
  })

  it('omits identity when clearing', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => fakeAppWith({ setStatus: async (a) => void calls.push(a) }) as any
    )
    await conn.setStatus('C1', '123.45', '', {
      username: 'Release Captain',
      icon_url: 'https://console.example.test/icons/bot-a'
    })
    expect(calls).toEqual([{ channel_id: 'C1', thread_ts: '123.45', status: 'active' }])
  })

  const lifecycleConn = (record: (a: any) => void) =>
    new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        fakeAppWith({
          setStatus: async (a) => {
            record(a)
            return {}
          }
        }) as any
    )

  it('maps a non-empty status to processing and a clear to active', async () => {
    const lifecycle: any[] = []
    const conn = lifecycleConn((a) => lifecycle.push(a))

    await conn.setStatus('C1', '123.45', 'is thinking…')
    await conn.setStatus('C1', '123.45', '')

    expect(lifecycle).toEqual([
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'active' }
    ])
  })

  it('writes suspended for a waiting status, keeping identity and the displayed owner', async () => {
    const lifecycle: any[] = []
    const conn = lifecycleConn((a) => lifecycle.push(a))

    await conn.setStatus('C1', '123.45', 'Run tests', { username: 'Agent A', sessionKey: 'k1' })
    await conn.setStatus('C1', '123.45', 'Run tests', { username: 'Agent A', sessionKey: 'k1', lifecycle: 'suspended' })
    await conn.setStatus('C1', '123.45', 'Run tests', { username: 'Agent A', sessionKey: 'k1' })

    expect(lifecycle).toEqual([
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing', username: 'Agent A' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'suspended', username: 'Agent A' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing', username: 'Agent A' }
    ])
    expect((conn as any).slotOwner.get('C1:123.45')).toBe('k1')
  })

  // Slack keeps username/icon STICKY on the session, so a same-state write from a different
  // agent must refire — the dedupe key includes the identity, not just the enum.
  it('refires a same-state write when the acting identity changes', async () => {
    const lifecycle: any[] = []
    const conn = lifecycleConn((a) => lifecycle.push(a))

    await conn.setStatus('C1', '123.45', 'is thinking…', { username: 'Agent A' })
    await conn.setStatus('C1', '123.45', 'Searching…', { username: 'Agent A' })
    await conn.setStatus('C1', '123.45', 'is thinking…', { username: 'Agent B' })

    expect(lifecycle).toEqual([
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing', username: 'Agent A' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing', username: 'Agent B' }
    ])
  })

  // Identity needs chat:write.customize; the enum alone runs on chat:write. A manually
  // created bot without the scope keeps the working indicator under the app identity.
  it('drops identity after a missing_scope rejection and keeps the working indicator', async () => {
    const calls: any[] = []
    const missingScope = Object.assign(new Error('An API error occurred: missing_scope'), {
      data: { error: 'missing_scope', needed: 'chat:write.customize', provided: 'chat:write' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        fakeAppWith({
          setStatus: async (a) => {
            calls.push(a)
            if (a.username) throw missingScope
            return {}
          }
        }) as any
    )

    await conn.setStatus('C1', '123.45', 'is thinking…', { username: 'Agent A' })
    await conn.setStatus('C1', '123.45', '')
    await conn.setStatus('C1', '123.45', 'Searching…', { username: 'Agent A' })

    expect(calls).toEqual([
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing', username: 'Agent A' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'active' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing' }
    ])
  })

  it('refires nothing for an unchanged lifecycle state, per channel and thread', async () => {
    const lifecycle: any[] = []
    const conn = lifecycleConn((a) => lifecycle.push(a))

    await conn.setStatus('C1', '123.45', 'is thinking…')
    await conn.setStatus('C1', '123.45', 'Searching…')
    await conn.setStatus('C1', '999.99', 'is thinking…')
    await conn.setStatus('C1', '123.45', '')
    await conn.setStatus('C1', '123.45', '')

    expect(lifecycle).toEqual([
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing' },
      { channel_id: 'C1', thread_ts: '999.99', status: 'processing' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'active' }
    ])
  })

  it('retries a lifecycle state the last call failed on rather than deduping the failure', async () => {
    const lifecycle: any[] = []
    let attempts = 0
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        fakeAppWith({
          setStatus: async (a) => {
            if (++attempts === 1) throw new Error('ratelimited')
            lifecycle.push(a)
            return {}
          }
        }) as any
    )

    await conn.setStatus('C1', '123.45', 'is thinking…')
    await conn.setStatus('C1', '123.45', 'Searching…')

    expect(lifecycle).toEqual([{ channel_id: 'C1', thread_ts: '123.45', status: 'processing' }])
  })

  // The relay forwards the native stop to the owning daemon, so an HTTP bot can answer the
  // Stop button too and both transports drive the same lifecycle enum.
  it('drives the lifecycle enum on a send-only (HTTP) connection as well', async () => {
    const lifecycle: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendOnly: true, sendIntervalMs: 0 } as any,
      () =>
        fakeAppWith({
          setStatus: async (a) => {
            lifecycle.push(a)
            return {}
          }
        }) as any
    )

    await conn.setStatus('C1', '123.45', 'is thinking…')
    await conn.setStatus('C1', '123.45', '')

    expect(lifecycle).toEqual([
      { channel_id: 'C1', thread_ts: '123.45', status: 'processing' },
      { channel_id: 'C1', thread_ts: '123.45', status: 'active' }
    ])
  })

  it('keeps a failing lifecycle call out of dispatch, reporting it as not shown', async () => {
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        fakeAppWith({
          setStatus: async () => {
            throw new Error('not_an_agent_session')
          }
        }) as any
    )
    await expect(conn.setStatus('C1', '123.45', 'is thinking…')).resolves.toBe(false)
  })
})

describe('SlackConnection agent_session_stopped', () => {
  // The native stop button. Slack leaves the session in `processing` after it fires, so the
  // app owes both halves: interrupt the running turn, then transition the session itself.
  const stopApp = (
    handlers: Map<string, (a: { event: unknown }) => unknown>,
    sessionsSetStatus: (a: any) => Promise<unknown>
  ) => ({
    message() {},
    event(type: string, h: (a: { event: unknown }) => unknown) {
      handlers.set(type, h)
    },
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: {
      auth: { test: async () => ({ user_id: 'UBOT' }) },
      views: { open: async () => {}, update: async () => {} },
      chat: { postMessage: async () => ({}), getPermalink: async () => ({ permalink: 'https://example.slack.com/t' }) },
      agents: { sessions: { setStatus: sessionsSetStatus, rename: async () => ({}) } }
    },
    start: async () => {},
    stop: async () => {}
  })

  const stopped = (over: Record<string, unknown> = {}) => ({
    event: {
      type: 'agent_session_stopped',
      channel: 'C1',
      thread_ts: '200.1',
      streaming_message_ts: [],
      user: 'U1',
      event_ts: '200.9',
      ...over
    }
  })

  const started = async (sessionKeys: string[], over: Record<string, unknown> = {}) => {
    const handlers = new Map<string, (a: { event: unknown }) => unknown>()
    const lifecycle: any[] = []
    const actions: any[] = []
    const resolved: any[] = []
    const settles: any[] = []
    const conn = new SlackConnection(
      {
        ...deps(),
        sendIntervalMs: 0,
        onThreadSessions: async (a: unknown) => {
          resolved.push(a)
          return sessionKeys
        },
        onSlotSettle: (a: unknown) => void settles.push(a),
        onStatusAction: (a: unknown) => void actions.push(a),
        ...over
      } as any,
      () =>
        stopApp(handlers, async (a) => {
          lifecycle.push(a)
          return {}
        }) as any
    )
    await conn.start()
    return { conn, handlers, lifecycle, actions, resolved, settles }
  }

  // The Stop control shows ONE turn's identity; stopping cancels that turn and hands the
  // slot to the daemon's settlement (a surviving sibling re-asserts, an empty thread clears).
  // The connection itself no longer writes `active` — that would hide a survivor's Stop.
  it('cancels the newest session and delegates the slot settlement', async () => {
    const { handlers, lifecycle, actions, resolved, settles } = await started(['slack:C1:200.1:bot-a'])

    await handlers.get('agent_session_stopped')!(stopped())

    expect(resolved).toEqual([{ channel: 'C1', thread: '200.1' }])
    expect(actions).toEqual([{ kind: 'cancel', sessionKey: 'slack:C1:200.1:bot-a', actor: { userId: 'U1' } }])
    expect(settles).toEqual([{ channel: 'C1', thread: '200.1', exclude: 'slack:C1:200.1:bot-a' }])
    expect(lifecycle).toEqual([])
  })

  // A shared bot can run several agents in one thread, but the user is stopping the turn the
  // row is naming — the displayed owner (the last `processing` writer) — not everyone's work.
  it('targets the displayed owner recorded by the last processing write', async () => {
    const { conn, handlers, actions, resolved } = await started(['slack:C1:200.1:bot-a'])

    await conn.setStatus('C1', '200.1', 'working', { username: 'A', sessionKey: 'slack:C1:200.1:bot-a' })
    await conn.setStatus('C1', '200.1', 'working', { username: 'B', sessionKey: 'slack:C1:200.1:bot-b' })
    await handlers.get('agent_session_stopped')!(stopped())

    expect(resolved).toEqual([]) // owner known — the store resolver is not consulted
    expect(actions).toEqual([{ kind: 'cancel', sessionKey: 'slack:C1:200.1:bot-b', actor: { userId: 'U1' } }])
  })

  it('an active write clears the displayed owner, so the next stop falls back to the resolver', async () => {
    const { conn, handlers, actions, resolved } = await started(['slack:C1:200.1:bot-a'])

    await conn.setStatus('C1', '200.1', 'working', { username: 'B', sessionKey: 'slack:C1:200.1:bot-b' })
    await conn.setStatus('C1', '200.1', '')
    await handlers.get('agent_session_stopped')!(stopped())

    expect(resolved).toEqual([{ channel: 'C1', thread: '200.1' }])
    expect(actions).toEqual([{ kind: 'cancel', sessionKey: 'slack:C1:200.1:bot-a', actor: { userId: 'U1' } }])
  })

  it('cancels nothing on an empty thread but still settles, so a stale row clears', async () => {
    const { handlers, lifecycle, actions, settles } = await started([])

    await handlers.get('agent_session_stopped')!(stopped())

    expect(actions).toEqual([])
    expect(settles).toEqual([{ channel: 'C1', thread: '200.1' }])
    expect(lifecycle).toEqual([])
  })

  it('ignores a payload without session coordinates', async () => {
    const { handlers, lifecycle, actions } = await started(['slack:C1:200.1:bot-a'])

    await handlers.get('agent_session_stopped')!(stopped({ channel: undefined }))

    expect(actions).toEqual([])
    expect(lifecycle).toEqual([])
  })

  it('uses channel coordinates for a native code channel Stop', async () => {
    const { handlers, actions, resolved } = await started(['slack:C1:C1:bot-a'])
    await handlers.get('agent_session_stopped')!(stopped({ thread_ts: undefined }))
    expect(resolved).toEqual([{ channel: 'C1', thread: 'C1' }])
    expect(actions).toEqual([{ kind: 'cancel', sessionKey: 'slack:C1:C1:bot-a', actor: { userId: 'U1' } }])
  })

  // The relay-forwarded arm. The same event reaches EVERY participant daemon, and per-daemon
  // survivor settlement could disagree (one daemon's `active` racing another's re-assert for
  // Slack's one global slot), so until displayed ownership has a cross-daemon authority this
  // arm keeps the globally consistent all-stop: cancel every local turn, final write `active`.
  it('the forwarded stop cancels every local session and transitions to active', async () => {
    const { conn, handlers, lifecycle, actions, resolved, settles } = await started(
      ['slack:C1:200.1:bot-a', 'slack:C1:200.1:bot-b'],
      { sendOnly: true }
    )
    expect(handlers.has('agent_session_stopped')).toBe(false)

    await conn.agentSessionStopped('C1', '200.1', 'U1')

    expect(resolved).toEqual([{ channel: 'C1', thread: '200.1' }])
    expect(actions).toEqual([
      { kind: 'cancel', sessionKey: 'slack:C1:200.1:bot-a', actor: { userId: 'U1' } },
      { kind: 'cancel', sessionKey: 'slack:C1:200.1:bot-b', actor: { userId: 'U1' } }
    ])
    expect(settles).toEqual([])
    expect(lifecycle).toEqual([{ channel_id: 'C1', thread_ts: '200.1', status: 'active' }])
  })

  it.each([false, true])(
    'one stop also cancels the delegated tasks holding the thread (forwarded: %s)',
    async (sendOnly) => {
      const asked: unknown[] = []
      const { conn, actions } = await started(['slack:C1:200.1:bot-a'], {
        sendOnly,
        onStopThreadTasks: (a: unknown) => {
          asked.push(a)
          return ['slack:C1:sub-task:bot-a']
        }
      })

      await conn.agentSessionStopped('C1', '200.1', 'U1')

      expect(asked).toEqual([{ channel: 'C1', thread: '200.1' }])
      expect(actions).toEqual([
        { kind: 'cancel', sessionKey: 'slack:C1:200.1:bot-a', actor: { userId: 'U1' } },
        { kind: 'cancel', sessionKey: 'slack:C1:sub-task:bot-a', actor: { userId: 'U1' } }
      ])
    }
  )
})

describe('SlackConnection.setTitle', () => {
  it('maps args to agents.sessions.rename', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      deps() as any,
      () => fakeAppWith({ rename: async (a) => void calls.push(a) }) as any
    )
    await conn.setTitle('D1', '123.45', 'Runtime summary')
    expect(calls[0]).toEqual({ channel_id: 'D1', thread_ts: '123.45', title: 'Runtime summary' })
  })

  it('leaves the name of a code channel alone', async () => {
    const rename = vi.fn(async () => ({}))
    const app = fakeAppWith({ rename }) as any
    app.client.conversations = {
      info: async () => ({ channel: { properties: { record_channel: { record_type: 'agent_channel' } } } })
    }
    const conn = new SlackConnection(deps() as any, () => app)
    await conn.setTitle('C1', 'C1', 'Runtime summary')
    expect(rename).not.toHaveBeenCalled()
  })

  it('still titles a plain channel keyed as its own thread', async () => {
    const calls: any[] = []
    const app = fakeAppWith({ rename: async (a) => void calls.push(a) }) as any
    app.client.conversations = { info: async () => ({ channel: { properties: {} } }) }
    const conn = new SlackConnection(deps() as any, () => app)
    await conn.setTitle('C2', 'C2', 'Runtime summary')
    expect(calls).toEqual([{ channel_id: 'C2', title: 'Runtime summary' }])
  })

  it('swallows errors and never rejects (best-effort)', async () => {
    const conn = new SlackConnection(
      deps() as any,
      () =>
        fakeAppWith({
          rename: async () => {
            throw new Error('invalid_thread_ts')
          }
        }) as any
    )
    await expect(conn.setTitle('D1', '123.45', 'Runtime summary')).resolves.toBeUndefined()
  })

  it('coalesces concurrent missing-scope notices into one card', async () => {
    const missingScope = Object.assign(new Error('An API error occurred: missing_scope'), {
      data: { error: 'missing_scope', needed: 'assistant:write', provided: 'chat:write' }
    })
    let resolveCard!: (value: { ts: string }) => void
    const postMessage = vi.fn(
      () =>
        new Promise<{ ts: string }>((resolve) => {
          resolveCard = resolve
        })
    )
    const rename = vi.fn(async () => {
      throw missingScope
    })
    const conn = new SlackConnection(
      { ...deps(), group: { ...deps().group, appId: 'A123' }, sendIntervalMs: 0 } as any,
      () => fakeAppWith({ rename }, postMessage) as any
    )

    const first = conn.setTitle('D1', '123.45', 'First title')
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledOnce())
    const second = conn.setTitle('D1', '123.45', 'Second title')
    await vi.waitFor(() => expect(rename).toHaveBeenCalledTimes(2))
    expect(postMessage).toHaveBeenCalledOnce()

    resolveCard({ ts: 'card-1' })
    await Promise.all([first, second])
  })
})

describe('SlackConnection.editPost', () => {
  function connWithUpdate(calls: any[]) {
    return new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        ({
          message() {},
          event() {},
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: { chat: { update: async (payload: any) => void calls.push(payload) } },
          start: async () => {},
          stop: async () => {}
        }) as any
    )
  }

  it('replaces a post with markdown and keeps the agent as its author', async () => {
    const calls: any[] = []
    const conn = connWithUpdate(calls)

    const edited = await conn.editPost('D1', '123.45', '**Today**', { agentAuthorId: 'agent-a' })

    expect(edited).toBe(true)
    expect(calls[0]).toMatchObject({
      channel: 'D1',
      ts: '123.45',
      blocks: [{ type: 'markdown', text: '**Today**' }],
      metadata: { event_type: 'agentconnect_thread_event', event_payload: { author_agent_id: 'agent-a' } }
    })
  })

  it('adds a reply footer below the text', async () => {
    const calls: any[] = []
    const conn = connWithUpdate(calls)
    const footer = { type: 'context', elements: [{ type: 'mrkdwn', text: 'Butler · session' }] }

    await conn.editPost('D1', '123.45', 'done', { trailingBlocks: [footer] })

    expect(calls[0].blocks).toEqual([{ type: 'markdown', text: 'done' }, footer])
  })
})

describe('SlackConnection.updateBlocks', () => {
  const withUpdate = (update: (payload: any) => Promise<unknown>) => ({
    message() {},
    event() {},
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: { chat: { update } },
    start: async () => {},
    stop: async () => {}
  })

  it('preserves a markdown block table verbatim on edit', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withUpdate(async (payload) => void calls.push(payload)) as any
    )
    const text = '| a | b |\n|---|---|\n| 1 | 2 |'

    await conn.updateBlocks('C1', '123.45', [{ type: 'markdown', text }], text)

    expect(calls[0]).toMatchObject({ text, blocks: [{ type: 'markdown', text }] })
  })

  it('can replace visible blocks without resending the original top-level text', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withUpdate(async (payload) => void calls.push(payload)) as any
    )
    const blocks = [
      { type: 'markdown', text: 'answer' },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'sent by bot (runtime · model) · open in session' }] }
    ]

    await expect(conn.updateBlocks('C1', '123.45', blocks)).resolves.toBe(true)

    expect(calls).toEqual([
      {
        channel: 'C1',
        ts: '123.45',
        blocks,
        unfurl_links: false,
        unfurl_media: false
      }
    ])
  })

  it('re-stamps stable agent authorship when an agent reply is edited', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withUpdate(async (payload) => void calls.push(payload)) as any
    )
    const blocks = [{ type: 'markdown', text: 'updated answer' }]

    await expect(conn.updateBlocks('C1', '123.45', blocks, 'updated answer', false, 'agent-a')).resolves.toBe(true)

    expect(calls[0]).toMatchObject({
      metadata: {
        event_type: 'agentconnect_thread_event',
        event_payload: { author_agent_id: 'agent-a' }
      }
    })
  })

  it('re-stamps agent-scoped chrome ownership when a status bar is edited', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withUpdate(async (payload) => void calls.push(payload)) as any
    )
    const blocks = [{ type: 'section', text: { type: 'mrkdwn', text: 'status' } }]

    await expect(conn.updateBlocks('C1', '123.45', blocks, 'status', true, undefined, 'agent-a')).resolves.toBe(true)

    expect(calls[0]).toMatchObject({
      metadata: {
        event_type: 'agentconnect_chrome',
        event_payload: { owner_agent_id: 'agent-a' }
      }
    })
  })

  it('returns false when the best-effort update fails so callers can retry cleanup', async () => {
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withUpdate(async () => {
          throw new Error('ratelimited')
        }) as any
    )

    await expect(conn.updateBlocks('C1', '123.45', [{ type: 'markdown', text: 'answer' }])).resolves.toBe(false)
  })

  it('also normalizes an outer send-queue timeout rejection to false', async () => {
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withUpdate(async () => undefined) as any
    )
    ;(conn as any).queue = {
      enqueue: vi.fn(async () => {
        throw new Error('PlatformSendQueue: task exceeded 30000ms — abandoned')
      })
    }

    await expect(conn.updateBlocks('C1', '123.45', [{ type: 'markdown', text: 'answer' }])).resolves.toBe(false)
  })
})

describe('SlackConnection chat.postMessage boundary', () => {
  const withPostMessage = (
    postMessage: (payload: any) => Promise<{ ts?: string }>,
    getPermalink: (payload: any) => Promise<{ permalink?: string }> = async () => ({
      permalink: 'https://example.slack.com/thread'
    })
  ) => ({
    message() {},
    event() {},
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: { chat: { postMessage, getPermalink } },
    start: async () => {},
    stop: async () => {}
  })

  it('rejects a different channel used as a thread instead of treating it as a deleted root', async () => {
    const postMessage = vi.fn(async () => ({ ts: '100.2' }))
    const getPermalink = vi.fn(async () => ({ permalink: 'https://example.test/thread' }))
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(postMessage, getPermalink) as any
    )
    await expect(conn.postMessage('C1', 'body', 'C2')).rejects.toThrow('different channel')
    expect(getPermalink).not.toHaveBeenCalled()
    expect(postMessage).not.toHaveBeenCalled()
    await expect(conn.postMessage('C2', 'body', 'C2')).resolves.toBe('100.2')
    expect(postMessage).toHaveBeenCalledWith(expect.not.objectContaining({ thread_ts: 'C2' }))
  })

  it('silently skips a reply when its thread root was deleted', async () => {
    const postMessage = vi.fn(async () => ({ ts: '100.2' }))
    const missingRoot = Object.assign(new Error('An API error occurred: message_not_found'), {
      data: { error: 'message_not_found' }
    })
    const getPermalink = vi.fn(async () => {
      throw missingRoot
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(postMessage, getPermalink) as any
    )

    await expect(conn.postMessage('C1', 'body', '100.1')).resolves.toBeUndefined()
    expect(getPermalink).toHaveBeenCalledWith({ channel: 'C1', message_ts: '100.1' })
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('fails closed when root existence cannot be verified', async () => {
    const postMessage = vi.fn(async () => ({ ts: '100.2' }))
    const rateLimited = Object.assign(new Error('An API error occurred: ratelimited'), {
      data: { error: 'ratelimited' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(postMessage, async () => {
          throw rateLimited
        }) as any
    )

    await expect(conn.postMessage('C1', 'body', '100.1')).rejects.toBe(rateLimited)
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('persists the stable agent author in Slack message metadata', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(async (payload) => (calls.push(payload), { ts: '100.2' })) as any
    )

    await conn.postMessage('C1', '@agent-a → @agent-b: review', '100.1', {
      username: 'Agent A',
      agentAuthorId: 'agent-a'
    })

    expect(calls[0]).toMatchObject({
      username: 'Agent A',
      metadata: {
        event_type: 'agentconnect_thread_event',
        event_payload: { author_agent_id: 'agent-a' }
      }
    })
  })

  it('posts a reply table verbatim in the markdown block and notification fallback', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(async (payload) => (calls.push(payload), { ts: 't1' })) as any
    )
    const text = 'Recent commits:\n| Author | Summary |\n|---|---|\n| alice | fix `ci` |\nDone.'

    await conn.postMessage('C1', text, '100.1')

    expect(calls[0]).toMatchObject({
      text: 'Recent commits:\n| Author | Summary |\n|---|---|\n| alice | fix ci |\nDone.',
      blocks: [{ type: 'markdown', text }]
    })
  })

  it('sends plain text as the notification fallback of a markdown reply', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(async (payload) => (calls.push(payload), { ts: 't1' })) as any
    )
    const text = '**Done:** see [the PR](https://github.com/o/r/pull/1), <@U1>'

    await conn.postMessage('C1', text, '100.1')

    expect(calls[0]).toMatchObject({ text: 'Done: see the PR, <@U1>', blocks: [{ type: 'markdown', text }] })
  })

  it('posts linked trailing context with the reply and disables unfurls on the initial post', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(async (payload) => (calls.push(payload), { ts: `t${calls.length}` })) as any
    )
    const options = { username: 'deploy-bot' }
    const footer = [{ type: 'context', elements: [{ type: 'mrkdwn', text: '<https://app|open>' }] }]

    await conn.postMessage('C1', 'body', '100.1', { ...options, trailingBlocks: footer })
    await conn.postBlocks('C1', [{ type: 'section' }], 'fallback', '100.1', options)

    expect(calls).toHaveLength(2)
    expect(calls.map((payload) => payload.username)).toEqual([options.username, options.username])
    expect(calls[0]).toMatchObject({
      channel: 'C1',
      thread_ts: '100.1',
      text: 'body',
      blocks: [{ type: 'markdown', text: 'body' }, ...footer],
      unfurl_links: false,
      unfurl_media: false
    })
  })

  it('links a hook trigger to its source repository', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(async (payload) => (calls.push(payload), { ts: '100.2' })) as any
    )
    await conn.postMessage('C1', 'Review revision', undefined, {
      sourceRepository: { label: 'example-org/example-repo', url: 'https://github.com/example-org/example-repo' }
    })
    expect(calls[0].blocks).toEqual([
      { type: 'markdown', text: 'Review revision' },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '<https://github.com/example-org/example-repo|example-org/example-repo>' }]
      }
    ])
  })

  it('passes the agent icon_url through, and drops it with username on a missing customize scope', async () => {
    const calls: any[] = []
    const missingCustomize = Object.assign(new Error('An API error occurred: missing_scope'), {
      data: { error: 'missing_scope', needed: 'chat:write.customize', provided: 'chat:write' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          if (payload.icon_url) throw missingCustomize
          return { ts: `t${calls.length}` }
        }) as any
    )
    const footer = [{ type: 'context', elements: [{ type: 'mrkdwn', text: '<https://app|open>' }] }]
    const options = {
      username: 'deploy-bot',
      icon_url: 'https://cp/v1/agents/a1/icon?v=3',
      trailingBlocks: footer
    }

    // First send carries username + icon_url; on missing scope it retries with neither.
    await conn.postMessage('C1', 'body', '100.1', options)
    expect(calls[0]).toMatchObject({ username: options.username, icon_url: options.icon_url })
    expect(calls[1]).not.toHaveProperty('icon_url')
    expect(calls[1]).not.toHaveProperty('username')
    expect(calls[1]).toMatchObject({
      blocks: [{ type: 'markdown', text: 'body' }, ...footer],
      unfurl_links: false,
      unfurl_media: false
    })
  })

  it('leaves an icon_url Slack would refuse for its length off the post, keeping the name', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () => withPostMessage(async (payload) => (calls.push(payload), { ts: `t${calls.length}` })) as any
    )
    // A Google profile picture URL runs past the 255 characters chat.postMessage takes as an icon_url.
    const iconUrl = `https://lh3.googleusercontent.com/a-/${'x'.repeat(1_100)}=s96-c`
    const shortIconUrl = `https://cp/v1/users/u1/picture?v=${'9'.repeat(255 - 'https://cp/v1/users/u1/picture?v='.length)}`

    const landed = await conn.postAsAuthor(
      'D1',
      '100.1',
      { text: 'body', attributedText: '[Joeri via console] body' },
      { name: 'Joeri', iconUrl }
    )
    // Posted under the writer's name in one call, so the body needs no attribution prefix.
    expect(landed).toEqual({ ts: 't1', text: 'body' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ username: 'Joeri', blocks: [{ type: 'markdown', text: 'body' }] })
    expect(calls[0]).not.toHaveProperty('icon_url')

    // Exactly 255 characters still goes through.
    await conn.postMessage('C1', 'body', '100.1', { username: 'Joeri', icon_url: shortIconUrl })
    expect(calls[1]).toMatchObject({ username: 'Joeri', icon_url: shortIconUrl })
  })

  it('keeps the name and drops only the icon when Slack answers invalid_arguments for it', async () => {
    const calls: any[] = []
    const invalidArguments = Object.assign(new Error('An API error occurred: invalid_arguments'), {
      data: { error: 'invalid_arguments' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          if (payload.icon_url) throw invalidArguments
          return { ts: `t${calls.length}` }
        }) as any
    )
    const iconUrl = 'https://pictures/joeri.png'

    const landed = await conn.postAsAuthor(
      'D1',
      '100.1',
      { text: 'body', attributedText: '[Joeri via console] body' },
      { name: 'Joeri', iconUrl }
    )
    // Posted under the writer's name, so the body needs no attribution prefix.
    expect(landed).toEqual({ ts: 't2', text: 'body' })
    expect(calls[0]).toMatchObject({ username: 'Joeri', icon_url: iconUrl })
    expect(calls[1]).toMatchObject({ username: 'Joeri', blocks: [{ type: 'markdown', text: 'body' }] })
    expect(calls[1]).not.toHaveProperty('icon_url')

    // An argument refusal is not a workspace scope: the next decorated post is tried in full again.
    await conn.postMessage('C1', 'body', '100.1', { username: 'Joeri', icon_url: iconUrl })
    expect(calls[2]).toMatchObject({ username: 'Joeri', icon_url: iconUrl })
  })

  it('falls back to the app identity when Slack refuses the name as well', async () => {
    const calls: any[] = []
    const invalidArguments = Object.assign(new Error('An API error occurred: invalid_arguments'), {
      data: { error: 'invalid_arguments' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          if (payload.username || payload.icon_url) throw invalidArguments
          return { ts: `t${calls.length}` }
        }) as any
    )

    const landed = await conn.postAsAuthor(
      'D1',
      '100.1',
      { text: 'body', attributedText: '[Joeri via console] body' },
      { name: 'Joeri', iconUrl: 'https://pictures/joeri.png' }
    )
    expect(landed).toEqual({ ts: 't3', text: '[Joeri via console] body' })
    expect(calls).toHaveLength(3)
    expect(calls[1]).toMatchObject({ username: 'Joeri' })
    expect(calls[1]).not.toHaveProperty('icon_url')
    expect(calls[2]).not.toHaveProperty('username')
    expect(calls[2]).toMatchObject({ blocks: [{ type: 'markdown', text: '[Joeri via console] body' }] })
  })

  it('retries without username, backs off, then re-probes chat:write.customize', async () => {
    const calls: any[] = []
    const missingCustomize = Object.assign(new Error('An API error occurred: missing_scope'), {
      data: { error: 'missing_scope', needed: 'chat:write.customize', provided: 'chat:write' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          if (payload.username) throw missingCustomize
          return { ts: `t${calls.length}` }
        }) as any
    )
    const options = { username: 'support-bot' }

    await expect(conn.postMessage('C1', 'first', '100.1', options)).resolves.toBe('t2')
    await expect(conn.postMessage('C1', 'second', '100.1', options)).resolves.toBe('t3')
    ;(conn as any).customUsernameRetryAt = 0
    await expect(conn.postMessage('C1', 'third', '100.1', options)).resolves.toBe('t5')

    expect(calls[0]).toMatchObject({ username: options.username })
    expect(calls[1]).not.toHaveProperty('username')
    expect(calls[2]).not.toHaveProperty('username')
    expect(calls[3]).toMatchObject({ username: options.username })
    expect(calls[4]).not.toHaveProperty('username')
  })

  it('postAsAuthor preserves a long table under the human identity when the workspace can customize', async () => {
    const calls: any[] = []
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          return { ts: `t${calls.length}` }
        }) as any
    )
    const text = ['| Implementation detail | Verification result |', '|---|---|', ...Array(250).fill('| a | b |')].join(
      '\n'
    )
    const landed = await conn.postAsAuthor(
      'C1',
      '100.1',
      { text, attributedText: `[Ada via console] ${text}` },
      { name: 'Ada', iconUrl: 'https://cdn.example.test/u/1.png' },
      { agentAuthorId: 'agent-1' }
    )
    expect(landed).toEqual({ ts: 't1', text })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      username: 'Ada',
      icon_url: 'https://cdn.example.test/u/1.png',
      text,
      blocks: [{ type: 'markdown', text }]
    })
    expect(calls[0].metadata.event_payload).toMatchObject({ author_agent_id: 'agent-1' })
  })

  it('postAsAuthor switches to the attributed body on the SAME send that proves customize missing, and while latched', async () => {
    const calls: any[] = []
    const missingCustomize = Object.assign(new Error('An API error occurred: missing_scope'), {
      data: { error: 'missing_scope', needed: 'chat:write.customize', provided: 'chat:write' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          if (payload.username) throw missingCustomize
          return { ts: `t${calls.length}` }
        }) as any
    )
    const body = { text: 'looks off?', attributedText: '[Ada via console] looks off?' }

    // First probe: the identity attempt carries the bare body; the retry that lands carries the attribution.
    await expect(conn.postAsAuthor('C1', '100.1', body, { name: 'Ada' })).resolves.toEqual({
      ts: 't2',
      text: body.attributedText
    })
    expect(calls[0]).toMatchObject({ username: 'Ada', text: body.text })
    expect(calls[1]).not.toHaveProperty('username')
    expect(calls[1]).toMatchObject({
      text: body.attributedText,
      blocks: [{ type: 'markdown', text: body.attributedText }]
    })

    // Latched: one attributed send, no identity probe.
    await expect(conn.postAsAuthor('C1', '100.1', body, { name: 'Ada' })).resolves.toEqual({
      ts: 't3',
      text: body.attributedText
    })
    expect(calls).toHaveLength(3)
    expect(calls[2]).not.toHaveProperty('username')
    expect(calls[2]).toMatchObject({ text: body.attributedText })
  })

  it('does not retry an unrelated missing scope and risk a duplicate send', async () => {
    const calls: any[] = []
    const missingChatWrite = Object.assign(new Error('An API error occurred: missing_scope'), {
      data: { error: 'missing_scope', needed: 'chat:write', provided: '' }
    })
    const conn = new SlackConnection(
      { ...deps(), sendIntervalMs: 0 } as any,
      () =>
        withPostMessage(async (payload) => {
          calls.push(payload)
          throw missingChatWrite
        }) as any
    )

    await expect(conn.postMessage('C1', 'body', '100.1', { username: 'support-bot' })).rejects.toBe(missingChatWrite)
    expect(calls).toHaveLength(1)
  })
})

describe('SlackConnection credential lifecycle', () => {
  // Socket Mode delivers every workspace's lifecycle events to any of the app's sockets, so only one positively about THIS install counts.
  const EVENT_TIME = 1_780_000_000
  type Identity = { user_id?: string; team_id?: string }
  const lifecycleApp = (
    handlers: Map<string, (a: { event: unknown; body?: unknown }) => unknown>,
    identity: Identity
  ) => ({
    message() {},
    event(type: string, h: (a: { event: unknown; body?: unknown }) => unknown) {
      handlers.set(type, h)
    },
    action() {},
    shortcut() {},
    command() {},
    view() {},
    client: { auth: { test: async () => ({ bot_id: 'BBOT', ...identity }) } },
    start: async () => {},
    stop: async () => {}
  })

  const started = async (identity: Identity = { user_id: 'UBOT', team_id: 'T1' }) => {
    const handlers = new Map<string, (a: { event: unknown; body?: unknown }) => unknown>()
    const revoked: unknown[] = []
    const conn = new SlackConnection(
      { ...deps(), onCredentialRevoked: (r: unknown) => void revoked.push(r) } as any,
      () => lifecycleApp(handlers, identity) as any
    )
    await conn.start()
    const fire = (type: string, event: unknown, body: unknown = { team_id: 'T1', event_time: EVENT_TIME }) =>
      handlers.get(type)!({ event, body })
    return { revoked, fire }
  }
  const uninstall = { type: 'app_uninstalled' }
  const botRevoked = (...bot: string[]) => ({ type: 'tokens_revoked', tokens: { oauth: ['U2'], bot } })
  // The report names the socket's own identity, which the CP matches against the integration's current bot.
  const self = { eventAtMs: EVENT_TIME * 1000, botUserId: 'UBOT', workspaceId: 'T1' }

  it('reports an uninstall of this workspace with the envelope time as the fence', async () => {
    const { revoked, fire } = await started()
    await fire('app_uninstalled', uninstall)
    expect(revoked).toEqual([{ reason: 'app_uninstalled', ...self }])
  })

  it('reports a token revocation only when it names this bot user', async () => {
    const { revoked, fire } = await started()
    await fire('tokens_revoked', { type: 'tokens_revoked', tokens: { oauth: ['U2'] } })
    await fire('tokens_revoked', botRevoked())
    await fire('tokens_revoked', botRevoked('UOTHERBOT'))
    expect(revoked).toEqual([])
    await fire('tokens_revoked', botRevoked('UOTHERBOT', 'UBOT'))
    expect(revoked).toEqual([{ reason: 'tokens_revoked', ...self }])
  })

  it('ignores an event from another workspace, from no named workspace, or without an event time', async () => {
    const { revoked, fire } = await started()
    await fire('app_uninstalled', uninstall, { team_id: 'T2', event_time: EVENT_TIME })
    await fire('app_uninstalled', uninstall, { event_time: EVENT_TIME })
    await fire('tokens_revoked', botRevoked('UBOT'), { event_time: EVENT_TIME })
    await fire('app_uninstalled', uninstall, { team_id: 'T1' })
    expect(revoked).toEqual([])
  })

  it('ignores every event while its own workspace is unknown', async () => {
    const { revoked, fire } = await started({ user_id: 'UBOT' })
    await fire('app_uninstalled', uninstall)
    await fire('tokens_revoked', botRevoked('UBOT'))
    expect(revoked).toEqual([])
  })

  it('ignores every event while its own bot user is unknown', async () => {
    const { revoked, fire } = await started({ team_id: 'T1' })
    await fire('app_uninstalled', uninstall)
    await fire('tokens_revoked', botRevoked('UBOT'))
    expect(revoked).toEqual([])
  })
})

describe('SlackConnection channel names', () => {
  afterEach(() => vi.useRealTimers())

  // A workspace with one public channel and the private channels the bot was invited to.
  const named = () => {
    const handlers = new Map<string, (a: { event: unknown }) => unknown>()
    const invited = [{ id: 'C0EXAMPLE1', name: 'project-room', is_private: true }]
    const list = vi.fn(async () => ({ channels: [{ id: 'C0EXAMPLE2', name: 'general' }] }))
    const conn = new SlackConnection(
      deps() as any,
      () =>
        ({
          message() {},
          event(type: string, h: (a: { event: unknown }) => unknown) {
            handlers.set(type, h)
          },
          action() {},
          shortcut() {},
          command() {},
          view() {},
          client: {
            auth: { test: async () => ({ user_id: 'UBOT' }) },
            conversations: { list },
            users: { conversations: async () => ({ channels: [...invited] }) }
          },
          start: async () => {},
          stop: async () => {}
        }) as any
    )
    const invite = (id: string, name: string) => void invited.push({ id, name, is_private: true })
    return { conn, list, handlers, invite }
  }

  it('resolves a public channel and a private one the bot is in, with or without #, and leaves an id alone', async () => {
    const { conn, list } = named()
    await expect(conn.resolveChannelName('general')).resolves.toBe('C0EXAMPLE2')
    await expect(conn.resolveChannelName('#project-room')).resolves.toBe('C0EXAMPLE1')
    // Slack keeps every channel name lowercase, so a name's case cannot pick another channel.
    await expect(conn.resolveChannelName('Project-Room')).resolves.toBe('C0EXAMPLE1')
    await expect(conn.resolveChannelName('C0EXAMPLE1')).resolves.toBeUndefined()
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('resolves no name it lists for two channels', async () => {
    const { conn, invite } = named()
    invite('C0EXAMPLE4', 'general')
    await expect(conn.resolveChannelName('general')).resolves.toBeUndefined()
  })

  it('lists once for lookups that arrive together', async () => {
    const { conn, list } = named()
    const ids = await Promise.all(['general', 'project-room', 'unknown-room'].map((n) => conn.resolveChannelName(n)))
    expect(ids).toEqual(['C0EXAMPLE2', 'C0EXAMPLE1', undefined])
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('refreshes once on a miss, so a just-joined channel resolves, and not once per call for a name it cannot see', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
    const { conn, list, invite } = named()
    await expect(conn.resolveChannelName('project-room')).resolves.toBe('C0EXAMPLE1')
    invite('C0EXAMPLE3', 'new-room')
    vi.setSystemTime(60_000)
    await expect(conn.resolveChannelName('new-room')).resolves.toBe('C0EXAMPLE3')
    expect(list).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 3; i += 1) await expect(conn.resolveChannelName('secret-room')).resolves.toBeUndefined()
    expect(list).toHaveBeenCalledTimes(2)
    // An index past its lifetime is listed anew even for a name it holds.
    vi.setSystemTime(60_000 + 10 * 60_000)
    await expect(conn.resolveChannelName('general')).resolves.toBe('C0EXAMPLE2')
    expect(list).toHaveBeenCalledTimes(3)
  })

  it('lists anew on the first miss after the bot joins a channel', async () => {
    const { conn, list, handlers, invite } = named()
    await conn.start()
    await expect(conn.resolveChannelName('secret-room')).resolves.toBeUndefined()
    invite('C0EXAMPLE3', 'new-room')
    await handlers.get('member_joined_channel')!({ event: { user: 'UBOT', channel: 'C0EXAMPLE3' } })
    await expect(conn.resolveChannelName('new-room')).resolves.toBe('C0EXAMPLE3')
    expect(list).toHaveBeenCalledTimes(2)
  })
})
