import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSchema } from '../src/agents/agent-schema.js'
import { ChatSessionApplication } from '../src/session/chat-application.js'
import { ChatSessionContinuation } from '../src/session/chat-continuation.js'
import { coordinatorCoordinate } from '../src/session/append-coordinate.js'
import { sessionKey, transcriptChannelKey, type LocalStore } from '../src/store/local-store.js'
import {
  WebchatTransport,
  webchatAuthorOf,
  type WebchatHost,
  type WebchatReplyConnection
} from '../src/webchat/transport.js'
import type { WebchatSink } from '../src/webchat/types.js'
import { memoryStoreDatabase, openTestStore } from './store-support.js'

const agentId = 'bot-a'
const conversationId = '88888888-8888-4888-8888-888888888888'
const author = { id: 'principal', name: 'Person' }
const opened: LocalStore[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((store) => store.close()))
})

// An AG-UI turn as the relay sends it: text only, no post, runtime, mentions or files.
const apiTurn = (transport: WebchatTransport, sink: WebchatSink, turnId: string) =>
  transport.dispatchWebchatTurn(
    agentId,
    conversationId,
    'hello',
    author,
    sink,
    turnId,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    'ag-ui'
  )

async function fixture() {
  const store = await openTestStore({ database: memoryStoreDatabase() })
  opened.push(store)
  const agents = new Map([
    [
      agentId,
      {
        ...AgentSchema.parse({
          id: agentId,
          name: agentId,
          runtime: 'claude',
          workspace: { mode: 'from-scratch', path: '/tmp/chat-application' }
        }),
        dir: '/tmp/chat-application'
      }
    ]
  ])
  const connections = new Map<string, WebchatReplyConnection>()
  const host: WebchatHost = {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    now: () => 100,
    store: () => store,
    agents: () => agents,
    mergedRules: () => [],
    paused: () => false,
    startFailure: () => undefined,
    safetyDraining: () => false,
    draining: () => false,
    agentDraining: () => false,
    turnFinalContextRefresh: () => true,
    holdContextForOwnTurn: vi.fn(),
    inflight: () => new Set(),
    serialQueue: () => new Map(),
    pending: () => new Map(),
    activeGateEntries: () => new Map(),
    interruptTurn: vi.fn(async () => {}),
    dispatch: vi.fn(async () => null),
    integrationIdForSessionTransport: () => (connections.has('origin') ? 'origin' : undefined),
    connForIntegration: (id) => connections.get(id),
    botUserIds: () => ({}),
    resolveCpAgent: () => null,
    sendWebchatPost: vi.fn(),
    collabAdmits: () => true
  }
  const admission = { full: false }
  const application = new ChatSessionApplication({ ...host, queueFull: () => admission.full })
  const transport = new WebchatTransport(host, application)
  const sink = { output: vi.fn(), done: vi.fn() }
  const send = (turnId: string, postId = turnId) =>
    transport.dispatchWebchatTurn(
      agentId,
      conversationId,
      'hello',
      author,
      sink,
      turnId,
      undefined,
      { model: 'requested' },
      undefined,
      [agentId],
      { postId, at: 100 }
    )
  return { store, host, application, transport, sink, send, agents, admission, connections }
}

describe('shared chat application with the legacy adapter', () => {
  it('dispatches into the canonical session once while the adapter keeps its duplicate-stream gate', async () => {
    const { host, store, send } = await fixture()
    await expect(send('turn-a')).resolves.toEqual({ accepted: true, turnId: 'turn-a' })
    await expect(send('turn-a')).resolves.toEqual({ accepted: false, turnId: 'turn-a', reason: 'busy' })
    expect(host.dispatch).toHaveBeenCalledTimes(1)
    expect(host.dispatch).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        msgId: `webchat:${conversationId}`,
        channel: conversationId,
        traceId: 'turn-a',
        trigger: 'mention',
        sender: { id: 'principal', name: 'Person', isBot: false },
        transcriptPostId: 'turn-a'
      }),
      undefined,
      expect.objectContaining({ conversationId, turnId: 'turn-a' })
    )
    expect(
      await store.transcriptTextAt(transcriptChannelKey(conversationId), '100', {
        sender: author.id,
        recipient: agentId
      })
    ).toMatchObject({ postId: 'turn-a' })
  })

  it('keeps the role the relay verified on the message itself, so it survives a hand-off to a task', async () => {
    const { host, transport, sink } = await fixture()
    const op = { user: 'Person', userId: 'principal', callerRole: 'owner' as const }
    await transport.dispatchWebchatTurn(agentId, conversationId, 'hello', webchatAuthorOf(op), sink, 'turn-r')
    expect(vi.mocked(host.dispatch).mock.calls[0]?.[1]).toMatchObject({ callerRole: 'owner' })
    await transport.dispatchWebchatTurn(agentId, conversationId, 'hi', webchatAuthorOf({ user: 'X' }), sink, 'turn-s')
    expect(vi.mocked(host.dispatch).mock.calls[1]?.[1]).not.toHaveProperty('callerRole')
  })

  it('carries collision-bumped admission coordinates into dispatch and retains the runtime policy', async () => {
    const { host, send, agents } = await fixture()
    await send('turn-a')
    await send('turn-b')
    const calls = vi.mocked(host.dispatch).mock.calls
    expect(calls[0]?.[1].transcriptTs).toBe('100')
    expect(calls[1]?.[1].transcriptTs).toBe('101')
    expect(calls[1]?.[3]?.runtime).toBeUndefined()
    agents.get(agentId)!.chatActions = 'settings'
    await send('turn-c')
    expect(vi.mocked(host.dispatch).mock.calls[2]?.[3]?.runtime).toEqual({ model: 'requested' })
  })

  it('keeps refused steering out of the durable transcript', async () => {
    const { host, transport, sink, store } = await fixture()
    vi.mocked(host.dispatch).mockImplementation(async (_agent, _message, _integration, _context, _meta, options) => {
      options?.onAdmission?.({ accepted: false, reason: 'busy' })
      return null
    })
    await expect(
      transport.dispatchWebchatTurn(
        agentId,
        conversationId,
        'hello',
        author,
        sink,
        'steer-a',
        undefined,
        undefined,
        undefined,
        undefined,
        { postId: 'steer-a', at: 100 },
        undefined,
        true
      )
    ).resolves.toMatchObject({ accepted: false, reason: 'busy' })
    expect(
      await store.transcriptTextAt(transcriptChannelKey(conversationId), '100', {
        sender: author.id,
        recipient: agentId
      })
    ).toBeUndefined()
    expect(transport.probeWebchatStream(agentId, conversationId)).toEqual({
      accepted: false,
      reason: 'stream_not_found'
    })
  })

  it('admits no API turn while another is admitting, running before its done, or queued on the session', async () => {
    const f = await fixture()
    const key = sessionKey('webchat', conversationId, `webchat:${conversationId}`, agentId)
    const inflight = new Set<string>()
    const gate = new Map<string, any>()
    const queue = new Map<string, any[]>()
    const transport = new WebchatTransport(
      { ...f.host, inflight: () => inflight, activeGateEntries: () => gate, serialQueue: () => queue },
      f.application
    )
    // Each dispatch stays in flight, as a turn does, so only the admission verdict frees the session.
    vi.mocked(f.host.dispatch).mockImplementation(() => new Promise(() => {}))
    const api = (turnId: string) => apiTurn(transport, f.sink, turnId)
    const admitted = (call: number) => vi.mocked(f.host.dispatch).mock.calls[call]![5]!.onAdmission!
    await expect(api('t1')).resolves.toEqual({ accepted: true, turnId: 't1' })
    await expect(api('t2')).resolves.toMatchObject({ accepted: false, reason: 'busy' })
    // Admitted: the gate holds the session before its head reports done.
    inflight.add(key)
    await admitted(0)({ accepted: true })
    await expect(api('t3')).resolves.toMatchObject({ accepted: false, reason: 'busy' })
    gate.set(key, { webchat: { doneSent: false } })
    await expect(api('t4')).resolves.toMatchObject({ accepted: false, reason: 'busy' })
    // The caller read the head's done while the gate still finalizes it, so the next turn goes in.
    gate.set(key, { webchat: { doneSent: true } })
    await expect(api('t5')).resolves.toEqual({ accepted: true, turnId: 't5' })
    queue.set(key, [{ webchat: { doneSent: false } }])
    await admitted(1)({ accepted: true })
    await expect(api('t6')).resolves.toMatchObject({ accepted: false, reason: 'busy' })
    expect(f.host.dispatch).toHaveBeenCalledTimes(2)
  })

  it('frees the session for API turns when a dispatch fails before admission', async () => {
    const { host, application } = await fixture()
    const transport = new WebchatTransport(host, application)
    const api = (turnId: string) => apiTurn(transport, { output: vi.fn(), done: vi.fn() }, turnId)
    vi.mocked(host.dispatch).mockRejectedValueOnce(new Error('dispatch failed'))
    await expect(api('t1')).resolves.toMatchObject({ accepted: true })
    await vi.waitFor(() => expect(host.error).toHaveBeenCalled())
    await expect(api('t2')).resolves.toEqual({ accepted: true, turnId: 't2' })
  })

  it('rechecks the shared queue synchronously at admission and starts no dispatch when full', async () => {
    const { host, send, admission } = await fixture()
    admission.full = true
    await expect(send('turn-a')).resolves.toEqual({ accepted: false, turnId: 'turn-a', reason: 'busy' })
    expect(host.dispatch).not.toHaveBeenCalled()
  })
})

// webchat-threads.md §5.1: a coordinator conversation's posts carry their physical thread; any other conversation has none.
describe('webchat threads at turn preparation', () => {
  const coordinate = 'coordinator:1'
  const root = '11111111-1111-4111-8111-111111111111'
  const reply = '22222222-2222-4222-8222-222222222222'
  async function threaded(coordinated = true) {
    const f = await fixture()
    const application = new ChatSessionApplication({
      ...f.host,
      queueFull: () => false,
      coordinatorCoordinate: async () => (coordinated ? coordinate : undefined)
    })
    const prepare = (postId: string, at: number, thread?: string) =>
      application.prepareTurn({
        agentId,
        conversationId,
        turnId: postId,
        text: 'hello',
        author,
        post: { postId, at },
        ...(thread ? { thread } : {})
      })
    const admit = async (postId: string, at: number, thread?: string) => {
      const prepared = await prepare(postId, at, thread)
      if (!prepared.accepted) throw new Error(`refused: ${prepared.reason}`)
      await application.recordAdmission(prepared.turn, {
        agentId,
        conversationId,
        turnId: postId,
        text: 'hello',
        author,
        post: { postId, at },
        ...(thread ? { thread } : {})
      })
      return prepared.turn.message
    }
    return { ...f, prepare, admit }
  }

  it("records a root in its own thread and a reply in its root's, each under its own message id", async () => {
    const { admit, store } = await threaded()
    expect(await admit(root, 100)).toMatchObject({
      msgId: `webchat:${conversationId}:${root}`,
      thread: root,
      sessionThread: coordinate
    })
    expect(await admit(reply, 200, root)).toMatchObject({
      msgId: `webchat:${conversationId}:${reply}`,
      thread: root,
      sessionThread: coordinate
    })
    expect(await store.threadForPlatformMessage(transcriptChannelKey(conversationId), root)).toBe(root)
    expect(await store.threadForPlatformMessage(transcriptChannelKey(conversationId), reply)).toBe(root)
  })

  it('refuses a thread that names a reply or nothing recorded, and takes a root recorded before threads', async () => {
    const { admit, prepare, store } = await threaded()
    await admit(root, 100)
    await admit(reply, 200, root)
    await expect(prepare('33333333-3333-4333-8333-333333333333', 300, reply)).resolves.toEqual({
      accepted: false,
      reason: 'unknown_thread'
    })
    await expect(
      prepare('33333333-3333-4333-8333-333333333333', 300, '66666666-6666-4666-8666-666666666666')
    ).resolves.toEqual({
      accepted: false,
      reason: 'unknown_thread'
    })
    const legacy = '44444444-4444-4444-8444-444444444444'
    await store.appendTranscript({
      channel: transcriptChannelKey(conversationId),
      thread: `webchat:${conversationId}`,
      ts: '50',
      sender: author.id,
      orgAgentId: agentId,
      kind: 'text',
      text: 'before threads',
      postId: legacy
    })
    expect(await admit('55555555-5555-4555-8555-555555555555', 400, legacy)).toMatchObject({ thread: legacy })
  })

  it('keeps an ordinary conversation threadless, and refuses a thread there', async () => {
    const { admit, prepare } = await threaded(false)
    const message = await admit(root, 100)
    expect(message.msgId).toBe(`webchat:${conversationId}`)
    expect(message.thread).toBeUndefined()
    await expect(prepare(reply, 200, root)).resolves.toEqual({ accepted: false, reason: 'unknown_thread' })
  })
})

// webchat-threads.md §4: a reply in a thread a task holds keys on the task, which answers in that thread.
describe('webchat threads a task holds', () => {
  const coordinate = coordinatorCoordinate(1)
  const root = '11111111-1111-4111-8111-111111111111'
  const reply = '22222222-2222-4222-8222-222222222222'

  it('keys a held reply on the task and streams its answer in the thread, while a root stays on the coordinator', async () => {
    const f = await fixture()
    const host: WebchatHost = {
      ...f.host,
      coordinatorCoordinate: async () => coordinate,
      // A task holds the root's thread, so the reply keys on it; the root itself is no reply.
      keyCoordinatorMessage: async (_agentId, msg) => {
        if (msg.transcriptPostId !== msg.thread) delete msg.sessionThread
      }
    }
    const transport = new WebchatTransport(host)
    const send = (postId: string, at: number, thread?: string) =>
      transport.dispatchWebchatTurn(
        agentId,
        conversationId,
        'hello',
        author,
        f.sink,
        postId,
        undefined,
        { model: 'requested' },
        undefined,
        [agentId],
        { postId, at },
        true,
        undefined,
        undefined,
        undefined,
        thread
      )
    await expect(send(root, 100)).resolves.toMatchObject({ accepted: true })
    await expect(send(reply, 200, root)).resolves.toMatchObject({ accepted: true })
    const [first, second] = vi.mocked(f.host.dispatch).mock.calls
    expect(first![1]).toMatchObject({ thread: root, sessionThread: coordinate })
    expect(second![1]).toMatchObject({ thread: root })
    expect(second![1].sessionThread).toBeUndefined()
    // Neither takes the browser's runtime or workspace: both are turns of the coordinator's conversation.
    expect(first![3]).not.toHaveProperty('runtime')
    expect(second![3]).not.toHaveProperty('worktree')
    const [onCoordinator, onTask] = [first![3]!, second![3]!]
    onCoordinator.sink.output({ conversationId, turnId: root, index: 0 })
    onTask.sink.output({ conversationId, turnId: reply, index: 0 })
    onTask.sink.done({ conversationId, turnId: reply, outcome: 'complete' })
    expect(f.sink.output.mock.calls.map(([output]) => output.thread)).toEqual([undefined, root])
    expect(f.sink.done.mock.calls.at(-1)![0]).toMatchObject({ thread: root })
    expect(onTask.thread).toBe(root)
    expect(onCoordinator.thread).toBeUndefined()
  })

  it("gives a task's turn without a browser a post-only context in its thread, and never re-posts a person's message", () => {
    const { transport, host } = fixtureSync()
    const task = {
      platform: 'webchat',
      channel: conversationId,
      thread: root,
      msgId: `webchat:${conversationId}:${reply}`
    }
    const context = transport.webchatThreadContext(task)
    expect(context).toMatchObject({ conversationId, initiator: 'agent', thread: root })
    expect(transport.webchatThreadContext({ ...task, sessionThread: coordinate })).toBeUndefined()
    expect(transport.webchatThreadContext({ ...task, thread: undefined })).toBeUndefined()
    expect(transport.webchatThreadContext({ ...task, channel: 'a2a:bot-a' })).toBeUndefined()
    transport.postAgentWakeInbound(context, {
      ...task,
      traceId: 't',
      source: 'user',
      sender: { id: '77777777-7777-4777-8777-777777777777', isBot: false },
      text: 'hello',
      mentionedBots: [],
      transcriptPostId: reply,
      isDm: true
    })
    expect(host.sendWebchatPost).not.toHaveBeenCalled()
    // What the agent itself hands its task is posted live in the task's thread, not at the conversation's root.
    const inbound = {
      ...task,
      traceId: 't',
      source: 'agent' as const,
      sender: { id: '77777777-7777-4777-8777-777777777777', isBot: true },
      text: 'check each finding',
      mentionedBots: [],
      transcriptPostId: reply,
      isDm: true
    }
    transport.postAgentWakeInbound(context, inbound)
    expect(host.sendWebchatPost).toHaveBeenCalledTimes(1)
    expect(vi.mocked(host.sendWebchatPost).mock.calls[0]![0].post).toMatchObject({
      postId: reply,
      text: 'check each finding',
      thread: root
    })
    transport.postAgentWakeInbound(transport.webchatWakeContext('webchat', conversationId), inbound)
    expect(vi.mocked(host.sendWebchatPost).mock.calls[1]![0].post).not.toHaveProperty('thread')
  })
})

// webchat-threads.md §6.3: a thread an open task holds streams on its own lane, so Stop at the root leaves its turn alone.
describe('a webchat cancel scoped to a thread', () => {
  const root = '11111111-1111-4111-8111-111111111111'
  function lanes() {
    const interruptTurn = vi.fn(async () => {})
    const turn = (sessionKey: string, thread?: string) => ({
      plan: { agentId, sessionKey },
      acpSessionId: `acp-${sessionKey}`,
      webchat: { conversationId, ...(thread ? { thread } : {}) }
    })
    const pending = new Map([
      ['coordinator', turn('coordinator')],
      ['task', turn('task', root)]
    ])
    const host = {
      pending: () => pending,
      activeGateEntries: () => new Map(),
      serialQueue: () => new Map(),
      interruptTurn,
      debug: vi.fn()
    } as unknown as WebchatHost
    return { transport: new WebchatTransport(host, {} as ChatSessionApplication), interruptTurn }
  }
  const stopped = (interruptTurn: ReturnType<typeof vi.fn>) => interruptTurn.mock.calls.map((call) => call[1])

  it('stops only the root’s turn when scoped to the root', async () => {
    const { transport, interruptTurn } = lanes()
    await transport.handleWebchatCancel(conversationId, agentId, null)
    expect(stopped(interruptTurn)).toEqual(['coordinator'])
  })

  it('stops only the turn answering in a thread when scoped to it', async () => {
    const { transport, interruptTurn } = lanes()
    await transport.handleWebchatCancel(conversationId, agentId, root)
    expect(stopped(interruptTurn)).toEqual(['task'])
  })

  it('stops every turn of the conversation when unscoped, as an older relay asks', async () => {
    const { transport, interruptTurn } = lanes()
    await transport.handleWebchatCancel(conversationId, agentId)
    expect(stopped(interruptTurn)).toEqual(['coordinator', 'task'])
  })
})

function fixtureSync() {
  const host = { sendWebchatPost: vi.fn(), now: () => 100 } as unknown as WebchatHost
  return { host, transport: new WebchatTransport(host, {} as ChatSessionApplication) }
}

async function continuationFixture(platform = 'slack') {
  const f = await fixture()
  const key = sessionKey(platform, 'channel', 'thread', agentId, 'account')
  await f.store.upsertSession({
    key,
    agentId,
    platform,
    channel: 'channel',
    thread: 'thread',
    transportScope: 'account',
    sessionId: 'outward',
    acpSessionId: 'runtime-private',
    state: 'idle',
    lastDeliveredTs: null,
    updatedAt: 1
  })
  const postAsAuthor = vi.fn<() => Promise<{ ts: string; text: string } | undefined>>(async () => ({
    ts: '200',
    text: 'continued'
  }))
  const finalizeResponse = vi.fn(async () => true)
  f.connections.set('origin', { postAsAuthor, finalizeResponse } as unknown as WebchatReplyConnection)
  const send = () =>
    f.transport.dispatchWebchatContinuationTurn(
      agentId,
      conversationId,
      'outward',
      'continued',
      author,
      f.sink,
      'continuation-turn'
    )
  return { ...f, key, postAsAuthor, finalizeResponse, send }
}

describe('shared continuation behind the legacy adapter', () => {
  it('reserves admission before the origin mirror and releases execution only after proven delivery', async () => {
    const { host, send, postAsAuthor, finalizeResponse, key } = await continuationFixture()
    const order: string[] = []
    vi.mocked(host.dispatch).mockImplementation(async (_agent, message, integration, context, _meta, options) => {
      expect(sessionKey(message.platform, message.channel, message.thread!, agentId, message.transportScope)).toBe(key)
      expect(message.adoptedSession).toBe(true)
      expect(integration).toBe('origin')
      expect(context?.continuation).toBe(true)
      order.push('admit')
      options?.onAdmission?.({ accepted: true })
      if (await options?.admissionWait) order.push('execute')
      return null
    })
    postAsAuthor.mockImplementation(async () => {
      order.push('mirror')
      return { ts: '200', text: 'continued' }
    })
    await expect(send()).resolves.toEqual({ accepted: true, turnId: 'continuation-turn' })
    expect(order).toEqual(['admit', 'mirror', 'execute'])
    expect(finalizeResponse).toHaveBeenCalledOnce()
    expect(host.dispatch).toHaveBeenCalledOnce()
  })

  it('refuses execution and drops only its stream when the provider cannot prove mirror delivery', async () => {
    const { host, send, postAsAuthor, transport } = await continuationFixture()
    let executed = false
    vi.mocked(host.dispatch).mockImplementation(async (_agent, _message, _integration, _context, _meta, options) => {
      options?.onAdmission?.({ accepted: true })
      executed = await options!.admissionWait!
      return null
    })
    postAsAuthor.mockResolvedValue(undefined)
    await expect(send()).resolves.toEqual({
      accepted: false,
      turnId: 'continuation-turn',
      reason: 'integration_delivery_failed'
    })
    expect(executed).toBe(false)
    expect(transport.probeWebchatStream(agentId, conversationId)).toEqual({
      accepted: false,
      reason: 'stream_not_found'
    })
  })

  it('never mirrors a turn refused by the shared execution gate', async () => {
    const { host, send, postAsAuthor } = await continuationFixture()
    vi.mocked(host.dispatch).mockImplementation(async (_agent, _message, _integration, _context, _meta, options) => {
      options?.onAdmission?.({ accepted: false, reason: 'draining' })
      expect(await options?.admissionWait).toBe(false)
      return null
    })
    await expect(send()).resolves.toMatchObject({ accepted: false, reason: 'draining' })
    expect(postAsAuthor).not.toHaveBeenCalled()
  })

  it('continues a hook transcript once without requiring or invoking a platform integration', async () => {
    const { host, send, connections, postAsAuthor } = await continuationFixture('hook')
    connections.clear()
    await expect(send()).resolves.toMatchObject({ accepted: true })
    expect(host.dispatch).toHaveBeenCalledOnce()
    const call = vi.mocked(host.dispatch).mock.calls[0]!
    expect(call[1]).toMatchObject({
      platform: 'hook',
      channel: 'channel',
      thread: 'thread',
      transportScope: 'account'
    })
    expect(call[2]).toBeUndefined()
    expect(call[3]?.continuation).toBeUndefined()
    expect(postAsAuthor).not.toHaveBeenCalled()
  })
})

describe('durable continuation admission', () => {
  async function prepare() {
    const f = await continuationFixture()
    const continuation = new ChatSessionContinuation(
      {
        ...f.host,
        dispatch: (agent, message, integration, context, options) =>
          f.host.dispatch(agent, message, integration, context, undefined, options)
      },
      f.application
    )
    const prepared = await continuation.prepare({
      agentId,
      conversationId,
      targetSessionId: 'outward',
      turnId: 'durable',
      text: 'continued',
      author
    })
    if (!prepared.accepted) throw new Error('fixture failed')
    return { ...f, continuation, prepared, context: { conversationId, turnId: 'durable', sink: f.sink } }
  }

  it('awaits the durable admission effect after the mirror and before execution', async () => {
    const f = await prepare()
    const order: string[] = []
    f.postAsAuthor.mockImplementation(async () => {
      order.push('mirror')
      return { ts: '200', text: 'continued' }
    })
    vi.mocked(f.host.dispatch).mockImplementation(async (_a, _m, _i, _c, _meta, options) => {
      expect(options).toMatchObject({ requireDurable: true, receiptId: 'stable-receipt' })
      await options?.onAdmission?.({ accepted: true })
      if (await options?.admissionWait) order.push('execute')
      return null
    })
    await f.continuation.dispatch(f.prepared.turn, f.context, vi.fn(), {
      requireDurable: true,
      receiptId: 'stable-receipt',
      onAdmission: async () => {
        await Promise.resolve()
        order.push('echo')
      }
    })
    expect(order).toEqual(['mirror', 'echo', 'execute'])
  })

  it('reconciles a durable duplicate without mirroring again', async () => {
    const f = await prepare()
    const onAdmission = vi.fn(async () => {})
    vi.mocked(f.host.dispatch).mockImplementation(async (_a, _m, _i, _c, _meta, options) => {
      await options?.onAdmission?.({ accepted: true, duplicate: true })
      return null
    })
    await expect(
      f.continuation.dispatch(f.prepared.turn, f.context, vi.fn(), {
        requireDurable: true,
        receiptId: 'stable',
        onAdmission
      })
    ).resolves.toEqual({ accepted: true })
    expect(f.postAsAuthor).not.toHaveBeenCalled()
    expect(onAdmission).toHaveBeenCalledWith({ accepted: true, duplicate: true })
  })

  it('does not acknowledge admission when the platform mirror fails', async () => {
    const f = await prepare()
    f.postAsAuthor.mockResolvedValue(undefined)
    const onAdmission = vi.fn(async () => {})
    vi.mocked(f.host.dispatch).mockImplementation(async (_a, _m, _i, _c, _meta, options) => {
      await options?.onAdmission?.({ accepted: true })
      expect(await options?.admissionWait).toBe(false)
      return null
    })
    await expect(
      f.continuation.dispatch(f.prepared.turn, f.context, vi.fn(), { requireDurable: true, onAdmission })
    ).resolves.toMatchObject({ accepted: false, reason: 'integration_delivery_failed' })
    expect(onAdmission).not.toHaveBeenCalled()
  })
})

describe('an API turn whose new session is refused', () => {
  const api = (transport: WebchatTransport, sink: { output: () => void; done: () => void }, turnId: string) =>
    transport.dispatchWebchatTurn(
      agentId,
      conversationId,
      'hello',
      author,
      sink,
      turnId,
      undefined,
      undefined,
      undefined,
      [agentId],
      { postId: turnId, at: 100 },
      undefined,
      undefined,
      'ai-sdk-ui'
    )

  it('answers the refusal in the ack and dispatches nothing', async () => {
    const { host, transport, sink } = await fixture()
    const detail = 'This organization has used 2 of its 2 sessions this month.'
    host.admitApiSession = vi.fn(async () => ({ reason: 'session_limit_reached' as const, detail }))
    await expect(api(transport, sink, 'turn-a')).resolves.toEqual({
      accepted: false,
      turnId: 'turn-a',
      reason: 'session_limit_reached',
      detail
    })
    expect(host.admitApiSession).toHaveBeenCalledWith(agentId, expect.objectContaining({ channel: conversationId }))
    expect(host.dispatch).not.toHaveBeenCalled()
  })

  it('admits an API turn before dispatching it, and never asks for an ordinary console turn', async () => {
    const { host, transport, sink, send } = await fixture()
    host.admitApiSession = vi.fn(async () => undefined)
    await expect(api(transport, sink, 'turn-a')).resolves.toEqual({ accepted: true, turnId: 'turn-a' })
    expect(host.dispatch).toHaveBeenCalledTimes(1)
    await send('turn-b')
    expect(host.admitApiSession).toHaveBeenCalledTimes(1)
  })
})
