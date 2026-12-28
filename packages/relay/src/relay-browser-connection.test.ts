import { describe, it, expect, vi } from 'vitest'
import {
  RD_WEBCHAT_THREAD_SCOPE_V1,
  RD_WEBCHAT_ATTACH_V1,
  type RdAck,
  type RdMsgWebchat,
  type WebchatRemoteMcpEntitlement
} from '@agentconnect.md/protocol'
import { FakeClock, WireError, type ServerTransport } from '@agentconnect.md/connection'
import { RelayBrowserConnection, parseBrowserFrame } from './relay-browser-connection.js'
import type { RelayDaemonConnection } from './relay-daemon-connection.js'
import { WebchatVoiceCalls } from './webchat-voice.js'
import type { Logger } from './log.js'

const CHAT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const AGENT = '11111111-1111-4111-8111-111111111111'
const THREAD = '5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a'
const DAEMON = '99999999-9999-4999-8999-999999999999'
const USER = 'ada@example.com'
const PICTURE = 'https://cdn.example.test/avatars/user-1.png'
const ENTITLEMENT: WebchatRemoteMcpEntitlement = {
  authorityId: '33333333-3333-4333-8333-333333333333',
  authorityGeneration: 7,
  expiresAt: '2026-07-31T12:00:00.000Z'
}
const silentLog: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

class FakeBrowserTransport implements ServerTransport {
  readonly subprotocol = ''
  readonly remoteAddr = 'test'
  sent: Array<Record<string, unknown>> = []
  private msgCb?: (t: string) => void
  private closeCb?: (c: number, r: string) => void
  send(text: string): void {
    this.sent.push(JSON.parse(text) as Record<string, unknown>)
  }
  onMessage(cb: (t: string) => void): void {
    this.msgCb = cb
  }
  onClose(cb: (c: number, r: string) => void): void {
    this.closeCb = cb
  }
  close(): void {}
  feed(obj: unknown): void {
    this.msgCb?.(typeof obj === 'string' ? obj : JSON.stringify(obj))
  }
  fireClose(): void {
    this.closeCb?.(1000, 'gone')
  }
  last(type: string): Record<string, unknown> | undefined {
    return [...this.sent].reverse().find((f) => f.type === type)
  }
}

function build(
  over: {
    daemon?: RelayDaemonConnection | undefined
    ack?: RdAck
    remoteMcp?: WebchatRemoteMcpEntitlement
    log?: Logger
    participants?: Array<{
      agentId: string
      daemonId?: string
      primary?: boolean
      targetSessionId?: string
      callerRole?: 'editor' | 'owner' | 'participant'
    }>
    targetSessionId?: string
    /** Every feature, none, or exactly these. */
    supports?: boolean | readonly string[]
  } = {}
) {
  const sent: RdMsgWebchat[] = []
  const sendMsg = vi.fn(async (m: RdMsgWebchat): Promise<RdAck> => {
    sent.push(m)
    return over.ack ?? { msgId: m.msgId, accepted: true }
  })
  const daemon =
    'daemon' in over
      ? over.daemon
      : ({
          sendMsg,
          supports: (feature: string) =>
            Array.isArray(over.supports) ? over.supports.includes(feature) : over.supports !== false
        } as unknown as RelayDaemonConnection)
  const register = vi.fn()
  const unregister = vi.fn()
  const clock = new FakeClock()
  const voice = new WebchatVoiceCalls(clock)
  const transport = new FakeBrowserTransport()
  const conn = new RelayBrowserConnection(transport, {
    chatId: CHAT,
    agentId: AGENT,
    participants: over.participants ?? [{ agentId: AGENT, daemonId: DAEMON, primary: true }],
    user: USER,
    ...(over.targetSessionId ? { targetSessionId: over.targetSessionId } : {}),
    ...(over.remoteMcp ? { remoteMcp: over.remoteMcp } : {}),
    daemonConnFor: () => daemon,
    register,
    unregister,
    voice,
    log: over.log ?? silentLog
  })
  conn.start()
  return { conn, transport, sendMsg, sent, register, unregister, voice, clock, daemon }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('parseBrowserFrame', () => {
  it('forwards uploaded-file references and drops a turn whose references are malformed', () => {
    const file = {
      uploadId: '3f1c2a4e-9b7d-4e21-8c3a-0d5e6f7a8b9c',
      name: 'spec.pdf',
      mimeType: 'application/pdf',
      size: 12,
      sha256: Buffer.alloc(32, 1).toString('base64')
    }
    expect(parseBrowserFrame({ text: '', files: [file] }, USER)).toEqual({
      op: { op: 'turn', text: '', user: USER, files: [file] }
    })
    expect(parseBrowserFrame({ text: 'hi', files: [{ ...file, name: '../x' }] }, USER)).toBeNull()
    expect(parseBrowserFrame({ text: 'hi', files: [{ ...file, uploadId: 'nope' }] }, USER)).toBeNull()
  })

  it('carries the steer-or-refuse flag (#547) only when the browser set it to true', () => {
    expect(parseBrowserFrame({ text: 'hi', steer: true }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER, steer: true }
    })
    expect(parseBrowserFrame({ text: 'hi', steer: 'yes' }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER }
    })
    expect(parseBrowserFrame({ text: 'hi', steer: false }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER }
    })
  })

  it('carries the browser time zone, and leaves out a malformed one without dropping the turn', () => {
    expect(parseBrowserFrame({ text: 'hi', timeZone: 'America/Los_Angeles' }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER, timeZone: 'America/Los_Angeles' }
    })
    for (const timeZone of ['Asia/Shanghai; drop', 'x'.repeat(65), 42, ''])
      expect(parseBrowserFrame({ text: 'hi', timeZone }, USER)).toEqual({ op: { op: 'turn', text: 'hi', user: USER } })
  })

  it('carries a thread root postId, lowercased, and refuses a turn whose thread is malformed', () => {
    const root = '44444444-4444-4444-8444-44444444444A'
    expect(parseBrowserFrame({ text: 'hi', thread: root }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER, thread: root.toLowerCase() }
    })
    for (const thread of [`webchat:${CHAT}`, '', 42, null])
      expect(parseBrowserFrame({ text: 'hi', thread }, USER)).toBeNull()
  })

  it('carries a platform thread only on a continued session’s turn, as typed (webchat-threads.md §7)', () => {
    const ts = '1720000000.000100'
    expect(parseBrowserFrame({ text: 'hi', thread: ts }, USER)).toBeNull()
    expect(parseBrowserFrame({ text: 'hi', thread: ts }, USER, undefined, undefined, undefined, true)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER, thread: ts }
    })
    for (const thread of [`webchat:${CHAT}`, '', '.1720000000'])
      expect(parseBrowserFrame({ text: 'hi', thread }, USER, undefined, undefined, undefined, true)).toBeNull()
  })

  it('forwards the browser time zone on the turn it bridges to the daemon', async () => {
    const { transport, sent } = build()
    transport.feed({ text: 'hi', turnId: AGENT, timeZone: 'Asia/Shanghai' })
    await tick()
    expect(sent[0]?.payload).toMatchObject({ op: 'turn', text: 'hi', timeZone: 'Asia/Shanghai' })
  })

  it('maps a bare {text} and {type:"message",text} to a turn op carrying the user', () => {
    expect(parseBrowserFrame({ text: 'hi' }, USER)).toEqual({ op: { op: 'turn', text: 'hi', user: USER } })
    expect(parseBrowserFrame({ type: 'message', text: 'hi', turnId: AGENT }, USER)).toEqual({
      op: {
        op: 'turn',
        text: 'hi',
        user: USER,
        turnId: AGENT
      }
    })
  })
  it('carries staged runtime and worktree choices on the first turn', () => {
    const runtime = { model: 'gpt-5.6-sol', effort: 'xhigh', permissionMode: 'full-access', fastMode: true }
    expect(parseBrowserFrame({ text: 'hi', runtime, worktree: false }, USER)).toEqual({
      op: {
        op: 'turn',
        text: 'hi',
        user: USER,
        runtime,
        worktree: false
      }
    })
    expect(parseBrowserFrame({ text: 'hi', runtime: { fastMode: 'yes' } }, USER)).toBeNull()
    expect(parseBrowserFrame({ text: 'hi', worktree: 'yes' }, USER)).toBeNull()
  })
  it('maps a bounded image attachment while keeping the verified user authoritative', () => {
    const attachment = {
      name: 'screen.webp',
      mimeType: 'image/webp',
      data: Buffer.from('image').toString('base64')
    }
    expect(parseBrowserFrame({ text: '', user: 'spoofed', attachments: [attachment] }, USER)).toEqual({
      op: {
        op: 'turn',
        text: '',
        user: USER,
        attachments: [attachment]
      }
    })
    expect(parseBrowserFrame({ text: '', attachments: [{ ...attachment, data: 'invalid' }] }, USER)).toBeNull()
  })
  it("carries the verified stable principal beside the display handle, never the browser's", () => {
    expect(parseBrowserFrame({ text: 'hi', userId: 'spoofed' }, USER, 'user-1')).toEqual({
      op: { op: 'turn', text: 'hi', user: USER, userId: 'user-1' }
    })
    // The avatar rides the same verdict, so a browser cannot pick the identity a mirror posts under.
    expect(
      parseBrowserFrame({ text: 'hi', userPicture: 'https://evil.example.test/x.png' }, USER, 'user-1', PICTURE)
    ).toEqual({ op: { op: 'turn', text: 'hi', user: USER, userId: 'user-1', userPicture: PICTURE } })
    // Linked chat identities come from the verdict too, never from the browser envelope.
    expect(
      parseBrowserFrame({ text: 'hi', userIdentities: ['slack:T9:U9'] }, USER, 'user-1', undefined, ['slack:T1:U1'])
    ).toEqual({ op: { op: 'turn', text: 'hi', user: USER, userId: 'user-1', userIdentities: ['slack:T1:U1'] } })
    // A CP that returns no principal leaves the claim off entirely, rather than
    // inventing one from the handle — the daemon owns that fallback.
    expect(parseBrowserFrame({ text: 'hi' }, USER)).toEqual({ op: { op: 'turn', text: 'hi', user: USER } })
  })
  it('maps the session-control envelopes', () => {
    expect(parseBrowserFrame({ type: 'resume', turnId: AGENT, generation: 3, afterIndex: 4 }, USER)).toEqual({
      op: {
        op: 'resume',
        turnId: AGENT,
        generation: 3,
        afterIndex: 4
      }
    })
    expect(parseBrowserFrame({ type: 'set_model', model: 'claude' }, USER)).toEqual({
      op: { op: 'set_model', model: 'claude' }
    })
    expect(parseBrowserFrame({ type: 'set_effort', effort: 'high' }, USER)).toEqual({
      op: { op: 'set_effort', effort: 'high' }
    })
    expect(parseBrowserFrame({ type: 'set_permission_mode', permissionMode: 'plan' }, USER)).toEqual({
      op: { op: 'set_permission_mode', permissionMode: 'plan' }
    })
    expect(parseBrowserFrame({ type: 'set_fast', fastMode: true }, USER)).toEqual({
      op: { op: 'set_fast', fastMode: true }
    })
    expect(parseBrowserFrame({ type: 'cancel' }, USER)).toEqual({ op: { op: 'cancel' } })
    expect(parseBrowserFrame({ type: 'new_session' }, USER, 'user-1')).toEqual({
      op: { op: 'new_session', userId: 'user-1' }
    })
    expect(parseBrowserFrame({ type: 'attach' }, USER)).toEqual({ op: { op: 'attach' } })
    expect(parseBrowserFrame({ type: 'attach', agentId: AGENT }, USER)).toEqual({
      op: { op: 'attach', agentId: AGENT }
    })
    expect(parseBrowserFrame({ type: 'attach', agentId: 'not-a-uuid' }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'attach', agentId: AGENT, thread: null }, USER)).toEqual({
      op: { op: 'attach', agentId: AGENT, thread: null }
    })
    expect(parseBrowserFrame({ type: 'attach', thread: THREAD.toUpperCase() }, USER)).toEqual({
      op: { op: 'attach', thread: THREAD }
    })
    expect(parseBrowserFrame({ type: 'attach', thread: 'not-a-root' }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'cancel', thread: null }, USER)).toEqual({ op: { op: 'cancel', thread: null } })
    expect(parseBrowserFrame({ type: 'cancel', thread: 'not-a-root' }, USER)).toBeNull()
  })
  it('maps the elicitation answer, Dismiss included, and rejects a malformed one', () => {
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: 'yes' }, USER)).toEqual({
      op: { op: 'elicitation_choice', requestId: 'elicit-1', value: 'yes' }
    })
    // null is Dismiss and must survive parsing as null — not be dropped into an absent field.
    expect(
      parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: null, agentId: AGENT }, USER)
    ).toEqual({ op: { op: 'elicitation_choice', requestId: 'elicit-1', value: null, agentId: AGENT } })
    // A multi-select answers with the chosen list; anything else in it is not an answer.
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: ['a', 'b'] }, USER)).toEqual({
      op: { op: 'elicitation_choice', requestId: 'elicit-1', value: ['a', 'b'] }
    })
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: [] }, USER)).toEqual({
      op: { op: 'elicitation_choice', requestId: 'elicit-1', value: [] }
    })
    // A typed field answers with a real number; a non-finite one is not a number a schema means.
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: 42 }, USER)).toEqual({
      op: { op: 'elicitation_choice', requestId: 'elicit-1', value: 42 }
    })
    // A multi-field form answers with one value per field, keyed by property name.
    expect(
      parseBrowserFrame(
        { type: 'elicitation_choice', requestId: 'elicit-1', value: { branch: 'main', checks: ['lint'], retries: 3 } },
        USER
      )
    ).toEqual({
      op: { op: 'elicitation_choice', requestId: 'elicit-1', value: { branch: 'main', checks: ['lint'], retries: 3 } }
    })
    // An all-optional form left alone answers with an EMPTY record — a real answer, forwarded.
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: {} }, USER)).toEqual({
      op: { op: 'elicitation_choice', requestId: 'elicit-1', value: {} }
    })
    // A nested object is not a field value.
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'e-1', value: { a: { b: 1 } } }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: Number.NaN }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1', value: ['a', 7] }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: 'elicit-1' }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'elicitation_choice', value: 'yes' }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'elicitation_choice', requestId: '', value: 'yes' }, USER)).toBeNull()
    expect(
      parseBrowserFrame({ type: 'elicitation_choice', requestId: 'e', value: 'yes', agentId: 'not-a-uuid' }, USER)
    ).toBeNull()
  })
  it('preserves structured mentions on the turn op and surfaces targets separately', () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    expect(parseBrowserFrame({ text: 'hi', mentions: [AGENT, PEER], targets: [AGENT, PEER] }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER, mentions: [AGENT, PEER] },
      targets: [AGENT, PEER]
    })
    expect(parseBrowserFrame({ text: 'hi', mentions: ['not-a-uuid'] }, USER)).toEqual({
      op: { op: 'turn', text: 'hi', user: USER }
    })
  })
  it('rejects malformed / unknown envelopes', () => {
    expect(parseBrowserFrame({ type: 'set_model' }, USER)).toBeNull() // no model
    expect(parseBrowserFrame({ type: 'set_fast', fastMode: 'yes' }, USER)).toBeNull() // wrong type
    expect(parseBrowserFrame({ type: 'resume', turnId: AGENT, generation: 1, afterIndex: -2 }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'resume', turnId: AGENT, generation: 1, afterIndex: 1.5 }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'resume', turnId: AGENT, generation: 0, afterIndex: 0 }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'resume', generation: 1, afterIndex: 0 }, USER)).toBeNull()
    expect(parseBrowserFrame({ type: 'nope' }, USER)).toBeNull()
    expect(parseBrowserFrame(null, USER)).toBeNull()
    expect(parseBrowserFrame(42, USER)).toBeNull()
  })

  it('stamps an MCP App RPC with the relay’s OWN verified author, never the frame’s claim', () => {
    // The page asking is agent-authored HTML, so a `ui/message` it sends must be attributed from
    // the relay's verdict — anything the frame said about who it is has to be dropped.
    expect(
      parseBrowserFrame(
        {
          type: 'app_rpc',
          appId: 'app-1',
          callId: 'c-1',
          rpc: { method: 'ui/message', text: 'ship it' },
          user: 'someone-else',
          userId: 'forged'
        },
        USER,
        'principal-1'
      )
    ).toEqual({
      op: {
        op: 'app_rpc',
        appId: 'app-1',
        callId: 'c-1',
        rpc: { method: 'ui/message', text: 'ship it' },
        user: USER,
        userId: 'principal-1'
      }
    })
  })

  it('refuses an app RPC naming a method this host does not serve, or missing its correlation', () => {
    // `ui/open-link` is browser-local (webchat-mcp-apps.md §7.3); it must never reach a wire.
    expect(
      parseBrowserFrame(
        { type: 'app_rpc', appId: 'a', callId: 'c', rpc: { method: 'ui/open-link', url: 'https://example.test' } },
        USER
      )
    ).toBeNull()
    expect(
      parseBrowserFrame({ type: 'app_rpc', appId: 'a', rpc: { method: 'ui/message', text: 'x' } }, USER)
    ).toBeNull()
    expect(parseBrowserFrame({ type: 'app_rpc', appId: 'a', callId: 'c' }, USER)).toBeNull()
  })

  it('stamps a Fill card answer with the relay’s verified author and passes only well-formed values', () => {
    const requestId = '7f9d6c1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f'
    expect(
      parseBrowserFrame(
        {
          type: 'fill_submit',
          requestId,
          values: [
            { field: 'f1', value: 'ada' },
            { field: 'f2', checked: true }
          ],
          userId: 'forged',
          agentId: AGENT.toUpperCase()
        },
        USER,
        'principal-1'
      )
    ).toEqual({
      op: {
        op: 'fill_submit',
        requestId,
        values: [
          { field: 'f1', value: 'ada' },
          { field: 'f2', checked: true }
        ],
        user: USER,
        userId: 'principal-1',
        agentId: AGENT
      }
    })
    expect(
      parseBrowserFrame(
        { type: 'fill_submit', requestId, cancel: true, userIdentities: ['forged'] },
        USER,
        'principal-1',
        undefined,
        ['slack:T1:U1']
      )
    ).toEqual({
      op: {
        op: 'fill_submit',
        requestId,
        cancel: true,
        user: USER,
        userId: 'principal-1',
        userIdentities: ['slack:T1:U1']
      }
    })
    expect(
      parseBrowserFrame({ type: 'fill_open', requestId }, USER, 'principal-1', undefined, ['slack:T1:U1'])
    ).toEqual({
      op: { op: 'fill_open', requestId, user: USER, userId: 'principal-1', userIdentities: ['slack:T1:U1'] }
    })
    expect(parseBrowserFrame({ type: 'fill_submit', requestId: 'not-a-uuid', cancel: true }, USER)).toBeNull()
    expect(
      parseBrowserFrame({ type: 'fill_submit', requestId, values: [{ field: 'f1', value: 'x', checked: true }] }, USER)
    ).toBeNull()
  })

  it('takes a frame close, addressed to the participant that owns the card', () => {
    expect(parseBrowserFrame({ type: 'app_close', appId: 'app-1', agentId: AGENT.toUpperCase() }, USER)).toEqual({
      op: { op: 'app_close', appId: 'app-1', agentId: AGENT }
    })
    expect(parseBrowserFrame({ type: 'app_close' }, USER)).toBeNull()
  })
})

describe('RelayBrowserConnection', () => {
  it('registers and greets the browser with a ready frame on start', () => {
    const { transport, register } = build()
    expect(register).toHaveBeenCalledWith(CHAT, expect.any(RelayBrowserConnection))
    expect(transport.last('ready')).toEqual({
      type: 'ready',
      conversationId: CHAT,
      agentId: AGENT,
      features: [
        'webchat-images-v1',
        'webchat-threads-v1',
        'webchat-new-session-v1',
        'continuation-threads-v1',
        'webchat-upload-previews-v1',
        'webchat-voice-v1',
        'webchat-thread-scope-v1'
      ],
      participants: [{ agentId: AGENT, primary: true }]
    })
  })

  it('forwards an image update for its own conversation only', () => {
    const { conn, transport } = build()
    const update = {
      conversationId: CHAT,
      agentId: AGENT,
      postId: AGENT,
      revision: 1,
      original: { kind: 'inline' as const }
    }
    conn.onImageUpdate(update)
    expect(transport.last('image_update')).toEqual({ type: 'image_update', update })
    conn.onImageUpdate({ ...update, conversationId: AGENT, revision: 2 })
    expect(transport.last('image_update')).toEqual({ type: 'image_update', update })
  })

  it('forwards a prompt suggestion for its own conversation only', () => {
    const { conn, transport } = build()
    const suggestion = { conversationId: CHAT, agentId: AGENT, text: 'Run the tests' }
    conn.onPromptSuggestion(suggestion)
    expect(transport.last('prompt_suggestion')).toEqual({ type: 'prompt_suggestion', suggestion })
    conn.onPromptSuggestion({ ...suggestion, conversationId: AGENT, text: 'Elsewhere' })
    expect(transport.last('prompt_suggestion')).toEqual({ type: 'prompt_suggestion', suggestion })
  })

  it('stamps the verified role on each participant’s turns and runtime changes, never one the browser sent', async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true, callerRole: 'owner' },
        { agentId: PEER, daemonId: DAEMON, callerRole: 'participant' }
      ]
    })
    transport.feed({ text: 'both of you', targets: [AGENT, PEER], callerRole: 'editor' })
    transport.feed({ type: 'set_model', model: 'b', callerRole: 'editor' })
    transport.feed({ type: 'cancel', agentId: AGENT })
    await tick()
    const stamped = sent.map((frame) => [
      frame.agentId,
      frame.payload.op,
      'callerRole' in frame.payload ? frame.payload.callerRole : undefined
    ])
    expect(stamped).toEqual([
      [AGENT, 'turn', 'owner'],
      [PEER, 'turn', 'participant'],
      [AGENT, 'set_model', 'owner'],
      [AGENT, 'cancel', undefined]
    ])
  })

  it('stamps no role from a verdict that carries none', async () => {
    const { transport, sent } = build()
    transport.feed({ type: 'set_fast', fastMode: true })
    await tick()
    expect(sent[0]?.payload).toEqual({ op: 'set_fast', fastMode: true })
  })

  it("sends a conversation's new_session to its primary with the verified role, and answers with the daemon's verdict", async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({
      ack: { msgId: 'm', accepted: true, reason: 'cleared' },
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true, callerRole: 'owner' },
        { agentId: PEER, daemonId: DAEMON, callerRole: 'participant' }
      ]
    })
    transport.feed({ type: 'new_session', callerRole: 'editor' })
    await tick()
    expect(sent.map((frame) => [frame.agentId, frame.payload])).toEqual([
      [AGENT, expect.objectContaining({ op: 'new_session', callerRole: 'owner' })]
    ])
    expect(transport.last('new_session')).toEqual({
      type: 'new_session',
      ack: { accepted: true, agentId: AGENT, reason: 'cleared' }
    })
  })

  it('tells only this browser why a runtime change was refused', async () => {
    const reason = 'Only an Agent editor or the owner of this conversation can change its runtime settings.'
    const { transport } = build({ ack: { msgId: 'm', accepted: false, reason } })
    transport.feed({ type: 'set_effort', effort: 'high' })
    await tick()
    expect(transport.last('refused')).toEqual({
      type: 'refused',
      refused: { op: 'set_effort', agentId: AGENT, reason }
    })
  })

  it('stamps the verdict targetSessionId verbatim onto every rd/msg — turn and close alike', async () => {
    const TARGET = 'acp-session-cont-1'
    const { conn, transport, sent } = build({ targetSessionId: TARGET })
    transport.feed(JSON.stringify({ text: 'continue this' }))
    await tick()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ chatId: CHAT, targetSessionId: TARGET, payload: { op: 'turn' } })
    conn['onClose']()
    await tick()
    expect(sent.at(-1)).toMatchObject({ targetSessionId: TARGET, payload: { op: 'close' } })
  })

  it('forwards a continued coordinator’s platform thread on the targeted turn', async () => {
    const { transport, sent } = build({ targetSessionId: 'acp-session-cont-1' })
    transport.feed(JSON.stringify({ text: 'in the thread', thread: '1720000000.000100' }))
    await tick()
    expect(sent[0]).toMatchObject({ payload: { op: 'turn', thread: '1720000000.000100' } })
  })

  it("stamps each continued participant's own session and sends no context copy to a member left out", async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const THIRD = '44444444-4444-4444-8444-444444444444'
    const { conn, transport, sent } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true, targetSessionId: 'session-a' },
        { agentId: PEER, daemonId: DAEMON, targetSessionId: 'session-b' },
        { agentId: THIRD, daemonId: DAEMON, targetSessionId: 'session-c' }
      ]
    })
    transport.feed({ text: 'both of you', mentions: [AGENT, PEER], targets: [AGENT, PEER] })
    await tick()
    // Two turns, and no transcript-only context copy for the third member.
    expect(sent.map((frame) => [frame.agentId, frame.targetSessionId, frame.payload.op])).toEqual([
      [AGENT, 'session-a', 'turn'],
      [PEER, 'session-b', 'turn']
    ])
    const [first, second] = sent.map((frame) => frame.payload as { post?: { postId: string; at: number } })
    expect(first?.post?.postId).toBeDefined()
    expect(second?.post).toEqual(first?.post)
    conn['onClose']()
    await tick()
    expect(
      sent.filter((frame) => frame.payload.op === 'close').map((frame) => [frame.agentId, frame.targetSessionId])
    ).toEqual(
      expect.arrayContaining([
        [AGENT, 'session-a'],
        [PEER, 'session-b'],
        [THIRD, 'session-c']
      ])
    )
  })

  it("gives peers' context copies the uploaded files' marker, never the uploads themselves", async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const file = {
      uploadId: '3f1c2a4e-9b7d-4e21-8c3a-0d5e6f7a8b9c',
      name: 'spec.pdf',
      mimeType: 'application/pdf',
      size: 12,
      sha256: Buffer.alloc(32, 1).toString('base64')
    }
    const { transport, sent } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true },
        { agentId: PEER, daemonId: DAEMON }
      ]
    })
    transport.feed({ text: 'read this', files: [file], targets: [AGENT] })
    await tick()
    expect(sent.find((frame) => frame.agentId === AGENT)?.payload).toMatchObject({ op: 'turn', files: [file] })
    const context = sent.find((frame) => frame.agentId === PEER)?.payload as {
      op: string
      post: Record<string, unknown>
    }
    expect(context.op).toBe('context')
    expect(context.post.text).toBe('read this\n[attached: spec.pdf (application/pdf)]')
    expect(context.post).not.toHaveProperty('files')

    transport.feed({ text: '', files: [file], targets: [AGENT] })
    await tick()
    const fileOnly = sent.filter((frame) => frame.agentId === PEER).at(-1)?.payload as { post: { text: string } }
    expect(fileOnly.post.text).toBe('[attached: spec.pdf (application/pdf)]')
  })

  it("forwards a thread reply's thread on the targeted turn and on peers' context copies", async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const thread = '44444444-4444-4444-8444-444444444444'
    const { transport, sent } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true },
        { agentId: PEER, daemonId: DAEMON }
      ]
    })
    transport.feed({ text: 'in thread', thread, targets: [AGENT] })
    await tick()
    expect(sent.find((frame) => frame.agentId === AGENT)?.payload).toMatchObject({ op: 'turn', thread })
    expect(sent.find((frame) => frame.agentId === PEER)?.payload).toMatchObject({ op: 'context', post: { thread } })

    transport.feed({ text: 'at the root', targets: [AGENT] })
    await tick()
    expect(sent.filter((frame) => frame.agentId === AGENT).at(-1)?.payload).not.toHaveProperty('thread')
    expect(
      (sent.filter((frame) => frame.agentId === PEER).at(-1)?.payload as { post: object }).post
    ).not.toHaveProperty('thread')
  })

  it('surfaces an unknown_thread refusal to the browser', async () => {
    const { transport } = build({ ack: { msgId: 'x', accepted: false, reason: 'unknown_thread' } })
    transport.feed({ text: 'hi', thread: '44444444-4444-4444-8444-444444444444' })
    await tick()
    expect(transport.last('ack')).toEqual({
      type: 'ack',
      ack: { accepted: false, agentId: AGENT, reason: 'unknown_thread' }
    })
  })

  it('forwards structured mentions inside every per-target rd/msg(turn) payload', async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true },
        { agentId: PEER, daemonId: DAEMON }
      ]
    })
    transport.feed({ text: 'hi', mentions: [AGENT, PEER], targets: [AGENT, PEER] })
    await tick()
    expect(sent).toHaveLength(2)
    expect(sent.map((frame) => frame.agentId).sort()).toEqual([AGENT, PEER].sort())
    for (const frame of sent) {
      expect(frame.payload).toMatchObject({ op: 'turn', text: 'hi', mentions: [AGENT, PEER] })
    }
  })

  it('bridges a {text} turn to an rd/msg(turn) and forwards the daemon ack', async () => {
    const { transport, sent } = build({ ack: { msgId: 'x', accepted: true } })
    transport.feed({ text: 'hello there' })
    await tick()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      source: 'webchat',
      agentId: AGENT,
      chatId: CHAT,
      sessionKey: CHAT,
      payload: { op: 'turn', text: 'hello there', user: USER }
    })
    // The accepted ack names the post the message is recorded under.
    const postId = (sent[0]!.payload as { post: { postId: string } }).post.postId
    expect(transport.last('ack')).toEqual({ type: 'ack', ack: { accepted: true, agentId: AGENT, postId } })
  })

  it('copies the verified remote-MCP entitlement to every webchat operation', async () => {
    const { transport, sent } = build({ remoteMcp: ENTITLEMENT })
    const operations = [
      { text: 'hello there' },
      { type: 'resume', turnId: AGENT, generation: 4, afterIndex: 7 },
      { type: 'set_model', model: 'claude' },
      { type: 'set_effort', effort: 'high' },
      { type: 'set_permission_mode', permissionMode: 'plan' },
      { type: 'set_fast', fastMode: true },
      { type: 'cancel' }
    ]

    for (const operation of operations) transport.feed(operation)
    transport.fireClose()
    await tick()

    expect(sent).toHaveLength(operations.length + 1)
    expect(sent.map(({ remoteMcp }) => remoteMcp)).toEqual(
      Array.from({ length: operations.length + 1 }, () => ENTITLEMENT)
    )
    expect(sent.at(-1)?.payload).toEqual({ op: 'close' })
  })

  it('routes an elicitation answer to the participant whose card it is', async () => {
    const PEER = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true },
        { agentId: PEER, daemonId: DAEMON }
      ]
    })
    transport.feed({ type: 'elicitation_choice', requestId: 'elicit-3', value: 'yes', agentId: PEER })
    transport.feed({ type: 'elicitation_choice', requestId: 'elicit-4', value: null })
    await tick()
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({
      agentId: PEER,
      chatId: CHAT,
      payload: { op: 'elicitation_choice', requestId: 'elicit-3', value: 'yes' }
    })
    // No agentId named ⇒ the conversation's primary, exactly like `cancel`.
    expect(sent[1]).toMatchObject({
      agentId: AGENT,
      payload: { op: 'elicitation_choice', requestId: 'elicit-4', value: null }
    })
  })

  it('keeps ordinary browser connections entitlement-free', async () => {
    const { transport, sent } = build()
    transport.feed({ text: 'ordinary webchat' })
    transport.fireClose()
    await tick()

    expect(sent).toHaveLength(2)
    expect(sent.every((message) => message.remoteMcp === undefined)).toBe(true)
  })

  it('does not parse browser entitlement fields at any nesting depth', () => {
    const forged = {
      authorityId: '44444444-4444-4444-8444-444444444444',
      authorityGeneration: 999,
      expiresAt: '2099-01-01T00:00:00.000Z'
    }
    const parsed = parseBrowserFrame(
      {
        type: 'message',
        text: 'try to escape',
        remoteMcp: forged,
        payload: { remoteMcp: forged },
        runtime: { model: 'claude', remoteMcp: forged }
      },
      USER
    )

    expect(parsed).toEqual({ op: { op: 'turn', text: 'try to escape', user: USER, runtime: { model: 'claude' } } })
    expect(parsed).not.toHaveProperty('op.remoteMcp')
    expect(parsed).not.toHaveProperty('op.payload')
    expect(parsed).not.toHaveProperty('op.runtime.remoteMcp')
  })

  it('bridges an image-only turn without putting the bytes on any control-plane path', async () => {
    const { transport, sent } = build()
    const attachment = {
      name: 'screen.webp',
      mimeType: 'image/webp',
      data: Buffer.from('image').toString('base64')
    }
    transport.feed({ attachments: [attachment] })
    await tick()
    expect(sent[0]).toMatchObject({
      source: 'webchat',
      payload: { op: 'turn', text: '', user: USER, attachments: [attachment] }
    })
  })

  it('surfaces a rejected turn ack with its reason', async () => {
    const { transport } = build({ ack: { msgId: 'x', accepted: false, reason: 'paused' } })
    transport.feed({ text: 'hi' })
    await tick()
    expect(transport.last('ack')).toEqual({ type: 'ack', ack: { accepted: false, agentId: AGENT, reason: 'paused' } })
  })

  it('surfaces a steered turn verdict to the browser (#547)', async () => {
    const turnId = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({ ack: { msgId: 'turn-1', accepted: true, turnId, steered: true } })
    transport.feed({ text: 'use staging', turnId, steer: true })
    await tick()
    expect(sent[0]).toMatchObject({ payload: { op: 'turn', text: 'use staging', turnId, steer: true } })
    expect(transport.last('ack')).toEqual({
      type: 'ack',
      ack: { accepted: true, turnId, agentId: AGENT, steered: true, postId: expect.any(String) }
    })
  })

  it('forwards a resume cursor and surfaces its replay verdict', async () => {
    const turnId = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({ ack: { msgId: 'resume-1', accepted: true, turnId } })
    transport.feed({ type: 'resume', turnId, generation: 4, afterIndex: 7 })
    await tick()
    expect(sent[0]).toMatchObject({ payload: { op: 'resume', turnId, generation: 4, afterIndex: 7 } })
    expect(transport.last('resumed')).toEqual({
      type: 'resumed',
      ack: { accepted: true, turnId, agentId: AGENT }
    })
  })

  it('forwards an attach probe and surfaces the named stream on {type:"attached"}', async () => {
    const turnId = '22222222-2222-4222-8222-222222222222'
    const { transport, sent } = build({ ack: { msgId: 'attach-1', accepted: true, turnId, generation: 2 } })
    transport.feed({ type: 'attach', agentId: AGENT })
    await tick()
    expect(sent[0]).toMatchObject({ agentId: AGENT, payload: { op: 'attach', agentId: AGENT } })
    expect(transport.last('attached')).toEqual({
      type: 'attached',
      ack: { accepted: true, turnId, agentId: AGENT, generation: 2 }
    })
  })

  it('refuses the attach probe locally for a daemon without webchat-attach-v1', async () => {
    const { transport, sent } = build({ supports: false })
    transport.feed({ type: 'attach', agentId: AGENT })
    await tick()
    expect(sent).toHaveLength(0)
    expect(transport.last('attached')).toEqual({
      type: 'attached',
      ack: { accepted: false, agentId: AGENT, reason: 'unsupported' }
    })
  })

  it('forwards a thread-scoped attach probe to a daemon that scopes it', async () => {
    const { transport, sent } = build({ supports: [RD_WEBCHAT_ATTACH_V1, RD_WEBCHAT_THREAD_SCOPE_V1] })
    transport.feed({ type: 'attach', agentId: AGENT, thread: THREAD })
    transport.feed({ type: 'attach', agentId: AGENT, thread: null })
    await tick()
    expect(sent.map((m) => m.payload)).toEqual([
      { op: 'attach', agentId: AGENT, thread: THREAD },
      { op: 'attach', agentId: AGENT, thread: null }
    ])
  })

  it('asks an older daemon for the root’s stream unscoped, and refuses it a thread’s', async () => {
    const { transport, sent } = build({ supports: [RD_WEBCHAT_ATTACH_V1] })
    transport.feed({ type: 'attach', agentId: AGENT, thread: null })
    await tick()
    expect(sent.map((m) => m.payload)).toEqual([{ op: 'attach', agentId: AGENT }])
    transport.feed({ type: 'attach', agentId: AGENT, thread: THREAD })
    await tick()
    expect(sent).toHaveLength(1)
    expect(transport.last('attached')).toEqual({
      type: 'attached',
      ack: { accepted: false, agentId: AGENT, reason: 'unsupported' }
    })
  })

  it('cancels only the scoped turn on a daemon that scopes it, and the whole conversation’s on an older one', async () => {
    const scoped = build({ supports: [RD_WEBCHAT_ATTACH_V1, RD_WEBCHAT_THREAD_SCOPE_V1] })
    scoped.transport.feed({ type: 'cancel', agentId: AGENT, thread: null })
    await tick()
    expect(scoped.sent.map((m) => m.payload)).toEqual([{ op: 'cancel', agentId: AGENT, thread: null }])
    const older = build({ supports: [RD_WEBCHAT_ATTACH_V1] })
    older.transport.feed({ type: 'cancel', agentId: AGENT, thread: null })
    // A Stop that stops too much beats one that silently does nothing.
    older.transport.feed({ type: 'cancel', agentId: AGENT, thread: THREAD })
    await tick()
    expect(older.sent.map((m) => m.payload)).toEqual([
      { op: 'cancel', agentId: AGENT },
      { op: 'cancel', agentId: AGENT }
    ])
  })

  it('answers the attach probe with a quiet per-agent refusal when the daemon is offline', async () => {
    const { transport } = build({ daemon: undefined })
    transport.feed({ type: 'attach' })
    await tick()
    expect(transport.last('attached')).toEqual({
      type: 'attached',
      ack: { accepted: false, agentId: AGENT, reason: 'no_agent' }
    })
    expect(transport.last('error')).toBeUndefined()
  })

  // A stream that "never came back" is diagnosed from these lines alone: who joined/left the
  // conversation (with the close code), and which daemon refused a resume, and why.
  it('logs the browser join/leave and every refused resume with the daemon and reason', async () => {
    const turnId = '22222222-2222-4222-8222-222222222222'
    const lines: string[] = []
    const log: Logger = { debug: () => {}, info: (m) => lines.push(m), warn: (m) => lines.push(m), error: () => {} }
    const { conn, transport } = build({
      log,
      ack: { msgId: 'resume-1', accepted: false, reason: 'stream_not_found' }
    })
    expect(lines[0]).toMatch(new RegExp(`browser joined conversation ${CHAT} \\(1 participant`))
    transport.feed({ type: 'resume', turnId, generation: 4, afterIndex: 7 })
    await tick()
    expect(lines.at(-1)).toBe(
      `webchat: resume ${turnId} for ${AGENT} in ${CHAT} refused by ${DAEMON}: stream_not_found`
    )
    conn['onClose'](1006, '')
    expect(lines.at(-1)).toBe(`webchat: browser left conversation ${CHAT} (close 1006)`)
  })

  it('forwards the thread an agent post and its stream answer in', () => {
    const { conn, transport } = build()
    const thread = '44444444-4444-4444-8444-444444444444'
    const post = {
      postId: '55555555-5555-4555-8555-555555555555',
      conversationId: CHAT,
      author: { kind: 'agent' as const, agentId: AGENT },
      text: 'answer',
      at: 1,
      thread
    }
    conn.onPost({ conversationId: CHAT, agentId: AGENT, post })
    expect(transport.last('post')).toEqual({ type: 'post', post })
    const output = {
      conversationId: CHAT,
      turnId: AGENT,
      thread,
      index: 0,
      event: { kind: 'message' as const, text: 'a' }
    }
    conn.onChat({ chatId: CHAT, seq: 0, event: { kind: 'output', output } })
    conn.onChat({
      chatId: CHAT,
      seq: 1,
      event: { kind: 'done', done: { conversationId: CHAT, turnId: AGENT, thread } }
    })
    expect(transport.last('output')).toEqual({ type: 'output', output })
    expect(transport.last('done')).toEqual({ type: 'done', done: { conversationId: CHAT, turnId: AGENT, thread } })
  })

  it('translates an rd/chat output/done back to {type:output}/{type:done}', () => {
    const { conn, transport } = build()
    const outputPayload = { conversationId: CHAT, turnId: AGENT, index: 0, status: { model: 'claude' } }
    const donePayload = { conversationId: CHAT, turnId: AGENT }
    conn.onChat({ chatId: CHAT, seq: 0, event: { kind: 'output', output: outputPayload } })
    conn.onChat({ chatId: CHAT, seq: 1, event: { kind: 'done', done: donePayload } })
    expect(transport.last('output')).toEqual({ type: 'output', output: outputPayload })
    expect(transport.last('done')).toEqual({ type: 'done', done: donePayload })
  })

  it('asks the browser to resync the participants a relinked daemon serves, and only those', () => {
    const OTHER = '22222222-2222-4222-8222-222222222222'
    const OTHER_DAEMON = '88888888-8888-4888-8888-888888888888'
    const { conn, transport } = build({
      participants: [
        { agentId: AGENT, daemonId: DAEMON, primary: true },
        { agentId: OTHER, daemonId: OTHER_DAEMON }
      ]
    })
    conn.onDaemonReady(OTHER_DAEMON)
    expect(transport.last('resync')).toEqual({ type: 'resync', agentIds: [OTHER] })
    transport.sent = []
    conn.onDaemonReady('77777777-7777-4777-8777-777777777777')
    expect(transport.last('resync')).toBeUndefined()
  })

  it('goes silent on a daemon relink after the browser closed', () => {
    const { conn, transport } = build()
    transport.fireClose()
    transport.sent = []
    conn.onDaemonReady(DAEMON)
    expect(transport.sent).toEqual([])
  })

  it('forwards a session-control op WITHOUT sending an ack (only turns are acked)', async () => {
    const { transport, sent } = build()
    transport.feed({ type: 'set_model', model: 'claude' })
    await tick()
    expect(sent[0]).toMatchObject({ payload: { op: 'set_model', model: 'claude' } })
    expect(transport.last('ack')).toBeUndefined()
  })

  it('answers an error frame when the agent daemon is offline (no rd/msg attempted)', async () => {
    const warnings: string[] = []
    const log: Logger = { ...silentLog, warn: (m) => warnings.push(m) }
    const { transport, sendMsg } = build({ daemon: undefined, log })
    transport.feed({ text: 'hi' })
    await tick()
    expect(sendMsg).not.toHaveBeenCalled() // daemonConn() → undefined ⇒ never bridged
    expect(transport.last('error')).toEqual({ type: 'error', message: 'agent daemon offline' })
    expect(warnings).toEqual([
      `webchat: turn for ${AGENT} in ${CHAT} has no live daemon to reach (verdict named ${DAEMON})`
    ])
  })

  it('answers an error frame on an unparseable or unrecognized envelope, logging its shape but no values', async () => {
    const warnings: string[] = []
    const log: Logger = { ...silentLog, warn: (m) => warnings.push(m) }
    const { transport } = build({ log })
    transport.feed('}{ not json')
    expect(transport.last('error')).toEqual({ type: 'error', message: 'invalid frame' })
    transport.feed({ type: 'wat', 'secret value': 'do-not-log' })
    expect(transport.last('error')).toEqual({ type: 'error', message: 'unrecognized frame' })
    transport.feed([1])
    expect(warnings).toEqual([
      `webchat: non-JSON frame in ${CHAT}`,
      `webchat: unrecognized frame in ${CHAT} (type wat; fields type,?)`,
      `webchat: unrecognized frame in ${CHAT} (not an object)`
    ])
    expect(warnings.join('\n')).not.toContain('do-not-log')
  })

  it('answers an error frame when rd/msg delivery rejects', async () => {
    const sendMsg = vi.fn(async () => {
      throw new Error('ack timeout')
    })
    const daemon = { sendMsg } as unknown as RelayDaemonConnection
    const transport = new FakeBrowserTransport()
    new RelayBrowserConnection(transport, {
      chatId: CHAT,
      agentId: AGENT,
      participants: [{ agentId: AGENT, daemonId: DAEMON, primary: true }],
      user: USER,
      daemonConnFor: () => daemon,
      register: vi.fn(),
      unregister: vi.fn(),
      voice: new WebchatVoiceCalls(new FakeClock()),
      log: silentLog
    }).start()
    transport.feed({ text: 'hi' })
    await tick()
    expect(transport.last('error')).toEqual({ type: 'error', message: 'delivery failed' })
  })

  it('logs safe delivery-failure categories without raw messages, details, payload, or entitlement fields', async () => {
    const sensitivePayload = `browser said secret; remoteMcp=${JSON.stringify(ENTITLEMENT)}`
    const cases: Array<{ error: unknown; diagnostic: string }> = [
      {
        error: new WireError('INTERNAL', `no ack after 5 tries for ${ENTITLEMENT.authorityId}`, true),
        diagnostic: 'kind=ack_timeout code=INTERNAL retryable=true'
      },
      {
        error: new WireError('INTERNAL', 'connection closed', true),
        diagnostic: 'kind=connection_closed code=INTERNAL retryable=true'
      },
      {
        error: new WireError('BAD_PAYLOAD', `invalid correlated reply: ${sensitivePayload}`, false, {
          remoteMcp: ENTITLEMENT,
          payload: sensitivePayload
        }),
        diagnostic: 'kind=remote_protocol code=BAD_PAYLOAD retryable=false'
      },
      {
        error: new WireError(`secret-${ENTITLEMENT.authorityGeneration}`, sensitivePayload, false),
        diagnostic: 'kind=unknown_wire_error'
      },
      {
        error: new Error(sensitivePayload),
        diagnostic: 'kind=unknown_error'
      }
    ]

    for (const { error, diagnostic } of cases) {
      const warnings: string[] = []
      const log: Logger = {
        debug: () => {},
        info: () => {},
        warn: (message) => warnings.push(message),
        error: () => {}
      }
      const sendMsg = vi.fn(async () => {
        throw error
      })
      const { transport } = build({
        daemon: { sendMsg } as unknown as RelayDaemonConnection,
        remoteMcp: ENTITLEMENT,
        log
      })

      transport.feed({ text: sensitivePayload })
      await tick()

      expect(warnings).toEqual([`relay: webchat op delivery failed ${diagnostic}`])
      const observable = JSON.stringify({ warnings, browserError: transport.last('error') })
      expect(observable).not.toContain(ENTITLEMENT.authorityId)
      expect(observable).not.toContain(String(ENTITLEMENT.authorityGeneration))
      expect(observable).not.toContain(ENTITLEMENT.expiresAt)
      expect(observable).not.toContain(sensitivePayload)
    }
  })

  it('treats browser close as transport observability while an accepted turn keeps completing', async () => {
    let completeTurn!: (value: RdAck) => void
    const delivered: RdMsgWebchat[] = []
    const sendMsg = vi.fn((message: RdMsgWebchat) => {
      delivered.push(message)
      return message.payload.op === 'turn'
        ? new Promise<RdAck>((resolve) => {
            completeTurn = resolve
          })
        : Promise.resolve({ msgId: message.msgId, accepted: true })
    })
    const { transport } = build({
      daemon: { sendMsg } as unknown as RelayDaemonConnection,
      remoteMcp: ENTITLEMENT
    })

    transport.feed({ text: 'long turn' })
    await tick()
    transport.fireClose()
    await tick()
    completeTurn({ msgId: delivered[0]!.msgId, accepted: true })
    await tick()

    expect(delivered.map(({ payload }) => payload.op)).toEqual(['turn', 'close'])
    expect(delivered[0]?.remoteMcp).toEqual(ENTITLEMENT)
    expect(delivered[1]?.remoteMcp).toEqual(ENTITLEMENT)
    expect(transport.last('ack')).toBeUndefined()
  })

  it('on close: unregisters and forwards a best-effort {op:close} to the daemon', async () => {
    const { transport, sent, unregister } = build()
    transport.fireClose()
    await tick()
    expect(unregister).toHaveBeenCalledWith(CHAT, expect.any(RelayBrowserConnection))
    expect(sent.at(-1)).toMatchObject({ payload: { op: 'close' }, chatId: CHAT })
  })

  it('goes silent after close — a late rd/chat is not written to the socket', () => {
    const { conn, transport } = build()
    const before = transport.sent.length
    transport.fireClose()
    conn.onChat({ chatId: CHAT, seq: 9, event: { kind: 'done', done: { conversationId: CHAT, turnId: AGENT } } })
    expect(transport.sent.length).toBe(before) // nothing appended post-close
  })
})

describe('webchat rendezvous fallback (rollout replaced the recorded daemon)', () => {
  const DAEMON2 = '88888888-8888-4888-8888-888888888888'
  const DAEMON3 = '77777777-7777-4777-8777-777777777777'

  function buildRouted(opts: { conns: Record<string, RdAck | 'accept'>; rendezvous?: string }) {
    const calls: Array<{ daemonId: string; msg: RdMsgWebchat }> = []
    const connFor = (daemonId: string): RelayDaemonConnection | undefined => {
      const verdict = opts.conns[daemonId]
      if (!verdict) return undefined
      return {
        sendMsg: async (msg: RdMsgWebchat): Promise<RdAck> => {
          calls.push({ daemonId, msg })
          return verdict === 'accept' ? { msgId: msg.msgId, accepted: true } : verdict
        }
      } as unknown as RelayDaemonConnection
    }
    const rendezvous = vi.fn(() => {
      const id = opts.rendezvous
      const conn = id ? connFor(id) : undefined
      return id && conn ? { daemonId: id, conn } : undefined
    })
    const transport = new FakeBrowserTransport()
    new RelayBrowserConnection(transport, {
      chatId: CHAT,
      agentId: AGENT,
      participants: [{ agentId: AGENT, daemonId: DAEMON, recordedDaemonId: DAEMON, primary: true }],
      user: USER,
      daemonConnFor: connFor,
      rendezvousDaemonConn: rendezvous,
      register: vi.fn(),
      unregister: vi.fn(),
      voice: new WebchatVoiceCalls(new FakeClock()),
      log: silentLog
    }).start()
    return { transport, calls, rendezvous }
  }

  it('delivers through a live same-org member when the recorded daemon is gone', async () => {
    const { transport, calls } = buildRouted({ conns: { [DAEMON2]: 'accept' }, rendezvous: DAEMON2 })
    transport.feed({ text: 'hi' })
    await tick()
    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON2])
    expect(transport.last('ack')).toMatchObject({ ack: { accepted: true, agentId: AGENT } })
    expect(transport.last('error')).toBeUndefined()
  })

  it('heals the roster: the next op goes direct instead of repeating the rendezvous', async () => {
    const { transport, calls, rendezvous } = buildRouted({ conns: { [DAEMON2]: 'accept' }, rendezvous: DAEMON2 })
    transport.feed({ text: 'hi' })
    await tick()
    transport.feed({ text: 'again' })
    await tick()
    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON2, DAEMON2])
    expect(rendezvous).toHaveBeenCalledTimes(1)
  })

  // #2218: the member that recorded the conversation rides every op, and no re-route rewrites it —
  // whoever the turn reaches decides whether it holds that content.
  it('carries the recorded member on each op, through a rendezvous and a not_holder re-route', async () => {
    const { transport, calls } = buildRouted({
      conns: {
        [DAEMON2]: { msgId: 'x', accepted: false, reason: 'not_holder', holderDaemonId: DAEMON3 },
        [DAEMON3]: 'accept'
      },
      rendezvous: DAEMON2
    })
    transport.feed({ text: 'hi' })
    await tick()

    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON2, DAEMON3])
    expect(calls.map((c) => c.msg.recordedDaemonId)).toEqual([DAEMON, DAEMON])
    // The placement heals to the holder; the recorded member does not.
    transport.feed({ text: 'again' })
    await tick()
    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON2, DAEMON3, DAEMON3])
    expect(calls.at(-1)!.msg.recordedDaemonId).toBe(DAEMON)
  })

  it('keeps the offline error when no same-org member is connected', async () => {
    const { transport, calls } = buildRouted({ conns: {} })
    transport.feed({ text: 'hi' })
    await tick()
    expect(calls).toEqual([])
    expect(transport.last('error')).toEqual({ type: 'error', message: 'agent daemon offline' })
  })

  it('follows a not_holder verdict from the rendezvous member to the named holder', async () => {
    const { transport, calls } = buildRouted({
      conns: {
        [DAEMON2]: { msgId: 'x', accepted: false, reason: 'not_holder', holderDaemonId: DAEMON3 },
        [DAEMON3]: 'accept'
      },
      rendezvous: DAEMON2
    })
    transport.feed({ text: 'hi' })
    await tick()
    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON2, DAEMON3])
    expect(transport.last('ack')).toMatchObject({ ack: { accepted: true, agentId: AGENT } })
    // Healed to the holder: a second op goes straight to it.
    transport.feed({ text: 'again' })
    await tick()
    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON2, DAEMON3, DAEMON3])
  })

  it('heals after the ordinary holder re-route when the recorded daemon still answers', async () => {
    const { transport, calls } = buildRouted({
      conns: {
        [DAEMON]: { msgId: 'x', accepted: false, reason: 'not_holder', holderDaemonId: DAEMON3 },
        [DAEMON3]: 'accept'
      }
    })
    transport.feed({ text: 'hi' })
    await tick()
    transport.feed({ text: 'again' })
    await tick()
    expect(calls.map((c) => c.daemonId)).toEqual([DAEMON, DAEMON3, DAEMON3])
  })
})

describe('voice input — the transcribe op (webchat-voice-input.md §4)', () => {
  const CALL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const VOICE = 'webchat-voice-v1'
  const audio = { mimeType: 'audio/webm', data: Buffer.alloc(1_200, 1).toString('base64') }
  const frame = (over: Record<string, unknown> = {}) => ({ type: 'transcribe', callId: CALL, audio, ...over })
  /** Each answer the browser was sent, as the outcome under the ids it rode. */
  const answered = (transport: FakeBrowserTransport) =>
    transport.sent
      .filter((f) => f.type === 'output')
      .map((f) => f.output as { turnId: string; event: { callId: string; outcome: unknown } })
      .map((o) => ({ turnId: o.turnId, callId: o.event.callId, outcome: o.event.outcome }))
  const refusedWith = (reason: string) => [{ turnId: CALL, callId: CALL, outcome: { ok: false, reason } }]

  it('parses the frame with the relay-stamped user and nothing the browser named for one', () => {
    expect(parseBrowserFrame(frame({ user: 'someone else', userId: 'forged' }), USER, 'user-1')).toEqual({
      op: { op: 'transcribe', callId: CALL, audio, user: USER, userId: 'user-1' }
    })
    expect(parseBrowserFrame(frame({ callId: 'c1' }), USER)).toBeNull()
  })

  it("forwards the clip to the primary agent's daemon under an id of the relay's own", async () => {
    const { transport, sent, voice, daemon } = build()
    transport.feed(frame())
    await tick()
    expect(sent).toHaveLength(1)
    const payload = sent[0]!.payload as { op: string; callId: string; audio: unknown; user: string }
    expect(sent[0]).toMatchObject({ source: 'webchat', agentId: AGENT, chatId: CHAT })
    expect(payload).toMatchObject({ op: 'transcribe', audio, user: USER })
    expect(payload.callId).not.toBe(CALL)
    expect(answered(transport)).toEqual([])
    // The daemon answers under the relay's id; the browser gets it back under its own.
    voice.answer(
      {
        chatId: CHAT,
        seq: 1,
        event: {
          kind: 'output',
          output: {
            conversationId: CHAT,
            turnId: payload.callId,
            index: 0,
            event: { kind: 'transcribe_result', callId: payload.callId, outcome: { ok: true, text: 'hello' } }
          }
        }
      },
      daemon
    )
    expect(answered(transport)).toEqual([{ turnId: CALL, callId: CALL, outcome: { ok: true, text: 'hello' } }])
  })

  it('answers unavailable itself for a daemon that does not advertise the feature, and sends it nothing', async () => {
    const { transport, sendMsg } = build({ supports: [] })
    transport.feed(frame())
    await tick()
    expect(sendMsg).not.toHaveBeenCalled()
    expect(answered(transport)).toEqual(refusedWith('unavailable'))
  })

  it('answers failed itself when the daemon is not connected', async () => {
    const { transport } = build({ daemon: undefined })
    transport.feed(frame())
    await tick()
    expect(answered(transport)).toEqual(refusedWith('failed'))
    expect(transport.last('error')).toBeUndefined()
  })

  it("turns the daemon's refusal in its ack into failed, and one for an op it does not serve into unavailable", async () => {
    const busy = build({ ack: { msgId: 'm', accepted: false, reason: 'busy' } })
    busy.transport.feed(frame())
    await tick()
    expect(answered(busy.transport)).toEqual(refusedWith('failed'))
    expect(busy.voice.size()).toBe(0)
    const off = build({ ack: { msgId: 'm', accepted: false, reason: 'unsupported' } })
    off.transport.feed(frame())
    await tick()
    expect(answered(off.transport)).toEqual(refusedWith('unavailable'))
  })

  it('answers failed when delivery fails, under the callId and never as a bare error', async () => {
    const daemon = {
      supports: () => true,
      sendMsg: vi.fn(async () => {
        throw new WireError('INTERNAL', 'connection closed', true)
      })
    } as unknown as RelayDaemonConnection
    const { transport, voice } = build({ daemon })
    transport.feed(frame())
    await tick()
    expect(answered(transport)).toEqual(refusedWith('failed'))
    expect(transport.last('error')).toBeUndefined()
    expect(voice.size()).toBe(0)
  })

  it('answers refused under the callId for a frame that fails the schema besides', async () => {
    const tooLarge = { mimeType: 'audio/webm', data: Buffer.alloc(160 * 1024 + 1, 1).toString('base64') }
    const bads = [
      { audio: tooLarge },
      { audio: { ...audio, mimeType: 'audio/wav' } },
      { audio: { ...audio, data: 'AA=A' } }
    ]
    for (const bad of bads) {
      const { transport, sendMsg } = build()
      transport.feed(frame(bad))
      await tick()
      expect(sendMsg).not.toHaveBeenCalled()
      expect(answered(transport)).toEqual(refusedWith('refused'))
      expect(transport.last('error')).toBeUndefined()
    }
  })

  it('still answers a bare error for a frame that names no call', async () => {
    // The second looks like a UUID and is not one the protocol takes, so an answer on it would not decode as a turn id.
    for (const callId of ['not-a-uuid', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa']) {
      const { transport } = build()
      transport.feed(frame({ callId }))
      await tick()
      expect(answered(transport)).toEqual([])
      expect(transport.last('error')).toEqual({ type: 'error', message: 'unrecognized frame' })
    }
  })

  it('answers a second call failed without forwarding it while one waits', async () => {
    const { transport, sendMsg } = build()
    transport.feed(frame())
    await tick()
    const second = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    transport.feed(frame({ callId: second }))
    await tick()
    expect(sendMsg).toHaveBeenCalledTimes(1)
    expect(answered(transport)).toEqual([{ turnId: second, callId: second, outcome: { ok: false, reason: 'failed' } }])
  })

  it('answers failed 30 seconds after the ack when no answer has come, and takes the next call', async () => {
    const { transport, sendMsg, clock } = build()
    transport.feed(frame())
    await tick()
    clock.advance(29_999)
    expect(answered(transport)).toEqual([])
    clock.advance(1)
    expect(answered(transport)).toEqual(refusedWith('failed'))
    transport.feed(frame())
    await tick()
    expect(sendMsg).toHaveBeenCalledTimes(2)
  })

  it('answers failed when the daemon link closes while the call waits', async () => {
    const { transport, voice, daemon } = build()
    transport.feed(frame())
    await tick()
    voice.closeLink(daemon!)
    expect(answered(transport)).toEqual(refusedWith('failed'))
  })

  it('forgets its waiting call when the browser leaves', async () => {
    const { transport, voice } = build()
    transport.feed(frame())
    await tick()
    expect(voice.size()).toBe(1)
    transport.fireClose()
    expect(voice.size()).toBe(0)
  })

  it('lists the feature in ready', () => {
    const { transport } = build()
    expect((transport.last('ready') as { features: string[] }).features).toContain(VOICE)
  })
})

describe('voice input — an op sent on to the duty holder', () => {
  const CALL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const HOLDER = '88888888-8888-4888-8888-888888888888'
  const audio = { mimeType: 'audio/webm', data: Buffer.alloc(1_200, 1).toString('base64') }

  it('takes the answer from the link that took the op, and drops one from the link that passed it on', async () => {
    const sent: Array<{ daemonId: string; callId: string }> = []
    const link = (daemonId: string, ack: (msg: RdMsgWebchat) => RdAck) =>
      ({
        supports: () => true,
        sendMsg: async (msg: RdMsgWebchat): Promise<RdAck> => {
          sent.push({ daemonId, callId: (msg.payload as { callId: string }).callId })
          return ack(msg)
        }
      }) as unknown as RelayDaemonConnection
    const first = link(DAEMON, (m) => ({
      msgId: m.msgId,
      accepted: false,
      reason: 'not_holder',
      holderDaemonId: HOLDER
    }))
    const holder = link(HOLDER, (m) => ({ msgId: m.msgId, accepted: true }))
    const voice = new WebchatVoiceCalls(new FakeClock())
    const transport = new FakeBrowserTransport()
    new RelayBrowserConnection(transport, {
      chatId: CHAT,
      agentId: AGENT,
      participants: [{ agentId: AGENT, daemonId: DAEMON, primary: true }],
      user: USER,
      daemonConnFor: (id) => (id === DAEMON ? first : id === HOLDER ? holder : undefined),
      register: vi.fn(),
      unregister: vi.fn(),
      voice,
      log: silentLog
    }).start()
    transport.feed({ type: 'transcribe', callId: CALL, audio })
    await tick()
    // The same relay id goes to both members: the op is one call, sent on.
    expect(sent.map((s) => s.daemonId)).toEqual([DAEMON, HOLDER])
    expect(sent[0]!.callId).toBe(sent[1]!.callId)
    const id = sent[1]!.callId
    const answer = (text: string) => ({
      chatId: CHAT,
      seq: 1,
      event: {
        kind: 'output' as const,
        output: {
          conversationId: CHAT,
          turnId: id,
          index: 0,
          event: { kind: 'transcribe_result' as const, callId: id, outcome: { ok: true as const, text } }
        }
      }
    })
    voice.answer(answer('from the wrong member'), first)
    expect(transport.last('output')).toBeUndefined()
    voice.answer(answer('from the holder'), holder)
    expect(transport.last('output')).toMatchObject({
      output: { turnId: CALL, event: { callId: CALL, outcome: { ok: true, text: 'from the holder' } } }
    })
  })
})
