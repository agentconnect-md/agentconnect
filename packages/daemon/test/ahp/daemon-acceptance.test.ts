import { afterEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket, { WebSocketServer } from 'ws'
import { AhpClient } from '@microsoft/agent-host-protocol/client'
import { WebSocketTransport } from '@microsoft/agent-host-protocol/ws'
import {
  ActionType,
  AhpErrorCodes,
  chatReducer,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputResponseKind,
  MessageKind,
  ResponsePartKind,
  ToolCallConfirmationReason,
  ToolCallStatus,
  ToolResultContentType,
  type ActionEnvelope,
  type ChatAction,
  type ChatState,
  type RootState,
  type SessionState
} from '@microsoft/agent-host-protocol'
import type {
  AhpAttachmentAuthorization,
  AhpSessionBinding,
  RdMsgWebchat,
  RdAck,
  RdChatEvent
} from '@agentconnect.md/protocol'
import { Daemon } from '../../src/daemon.js'
import type { AhpService, AhpServiceOptions } from '../../src/ahp/service.js'
import type { LiveAppRegistry } from '../../src/mcp/apps/cards.js'
import { transcriptChannelKey, type LocalStore } from '../../src/store/local-store.js'
import { WAIT } from '../wait-support.js'

const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const orgId = 'fixture-org'
const uri = 'ahp-session:/acceptance'
const chat = 'ahp-chat:/acceptance/main'
const dispose: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of dispose.splice(0).reverse()) await cleanup()
})
type Mode = 'off' | 'shadow' | 'on'
type Internals = {
  ahp: AhpService
  cfg: { features: { ahp: { mode: Mode } } }
  cpClient: unknown
  cpCollab: { replace(directory: unknown): void }
  handleRelayMsg(message: RdMsgWebchat, emit: (event: RdChatEvent) => void): Promise<RdAck> | RdAck
  liveApps: LiveAppRegistry
  store: LocalStore
}

// Only the control-plane metadata boundary is scripted; execution uses the actual Daemon, store and ACP child.
function registry() {
  const bindings = new Map<string, AhpSessionBinding>()
  const allowed = (scope: { orgId: string; agentId: string; grant: string }) =>
    scope.orgId === orgId && scope.agentId === agentId && scope.grant === 'fixture-grant'
  const callbacks: AhpServiceOptions['registry'] = {
    reserve: async (input) => {
      if (!allowed(input)) return { ok: false, reason: 'forbidden' }
      let binding = bindings.get(input.sessionUri)
      if (!binding) {
        binding = {
          sessionUri: input.sessionUri,
          reservationId: randomUUID(),
          conversationId: randomUUID(),
          callerRole: 'owner',
          callerApproves: true
        }
        bindings.set(input.sessionUri, binding)
      }
      return { ok: true, ...binding }
    },
    finalize: async (input) => {
      const binding = [...bindings.values()].find((entry) => entry.reservationId === input.reservationId)
      if (!binding || !allowed(input)) return { ok: false, reason: 'forbidden' }
      binding.sessionId = input.sessionId
      return { ok: true, ...binding }
    },
    resolve: async (input) => {
      const binding = bindings.get(input.sessionUri)
      return allowed(input) && binding ? { ok: true, ...binding } : { ok: false, reason: 'not_found' }
    },
    list: async (input) =>
      allowed(input)
        ? { ok: true, sessions: [...bindings.values()].filter((binding) => binding.sessionId) }
        : { ok: false, reason: 'forbidden' }
  }
  return callbacks
}
function authorization(): AhpAttachmentAuthorization {
  return {
    orgId,
    agentId,
    userId: 'fixture-user',
    user: 'Fixture user',
    callerRole: 'owner',
    callerApproves: true,
    grant: { token: 'fixture-grant', expiresAtMs: Date.now() + 60_000 }
  }
}
function scaffold() {
  const root = mkdtempSync(join(tmpdir(), 'ahp-daemon-acceptance-'))
  const script = join(root, 'acp-agent.mjs')
  const log = join(root, 'runtime.jsonl')
  copyFileSync(fileURLToPath(new URL('../fixtures/ahp-acp-agent.mjs', import.meta.url)), script)
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      features: { ahp: { mode: 'on' } },
      runtimes: { fixture: { command: process.execPath, args: [script, log] } }
    })
  )
  const agentDir = join(root, 'agents', agentId)
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'agent.json'),
    JSON.stringify({
      id: agentId,
      name: 'Acceptance fixture',
      status: 'active',
      runtime: 'fixture',
      workspace: { mode: 'from-scratch', path: join(agentDir, 'workspace') },
      integrations: [],
      output: { mode: 'medium' }
    })
  )
  dispose.push(async () => rmSync(root, { recursive: true, force: true }))
  const messages = (): { method: string; params?: unknown }[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  const methods = () => messages().map((entry) => entry.method)
  const responses = () =>
    messages()
      .filter((entry) => entry.method === 'response')
      .map((entry) => entry.params)
  return { root, methods, responses }
}
async function boot(
  root: string,
  metadata: ReturnType<typeof registry>,
  attested: Pick<AhpAttachmentAuthorization, 'signedInPerson'> = {}
) {
  const daemon = new Daemon({ root })
  let started = false
  let stopped = false
  const stop = async () => {
    if (stopped) return
    stopped = true
    try {
      await daemon.stop()
    } catch (error) {
      if (started) throw error
    }
  }
  dispose.push(stop)
  await daemon.start()
  started = true
  const internal = daemon as unknown as Internals
  internal.cpClient = {
    ahpSessionReserve: metadata.reserve,
    ahpSessionFinalize: metadata.finalize,
    ahpSessionResolve: metadata.resolve,
    ahpSessionList: metadata.list,
    organizationScope: () => 'connection',
    memberSet: () => undefined,
    emitUsageReport: () => {},
    emitSessionActivity: () => {},
    emitAgentActivity: () => {},
    emitEventSession: () => {},
    stop: async () => {}
  }
  internal.cpCollab.replace({
    generation: 1,
    channels: [],
    agents: [
      {
        orgId,
        agentId,
        daemonId: 'fixture-daemon',
        name: 'Acceptance fixture',
        callPolicy: 'all',
        allowedCallerAgentIds: [],
        outboundPolicy: 'all',
        allowedTargetAgentIds: []
      }
    ]
  })
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 64 * 1024 })
  await once(server, 'listening')
  server.on('connection', (socket) => {
    const attachmentId = randomUUID()
    const connectionId = randomUUID()
    const opened = internal.ahp.open(
      { attachmentId, authorization: { ...authorization(), ...attested } },
      { send: (message) => socket.send(message), close: () => socket.close() },
      connectionId
    )
    socket.on('message', (data) => {
      void opened
        .then((ok) =>
          ok ? internal.ahp.receive({ attachmentId, message: data.toString() }, connectionId) : socket.close()
        )
        .catch(() => socket.close())
    })
    socket.on('close', () => {
      internal.ahp.close({ attachmentId, reason: 'client_closed' }, connectionId)
    })
    void opened
      .then((ok) => {
        if (!ok) socket.close()
      })
      .catch(() => socket.close())
  })
  let serverClosed = false
  const closeServer = async () => {
    if (serverClosed) return
    serverClosed = true
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  dispose.push(closeServer)
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture listener')
  return { internal, stop, closeServer, connect: () => connect(`ws://127.0.0.1:${address.port}`) }
}
async function connect(url: string) {
  const socket = new WebSocket(url)
  await once(socket, 'open')
  const client = new AhpClient(WebSocketTransport.fromSocket(socket as unknown as globalThis.WebSocket), {
    requestTimeoutMs: WAIT.timeout
  })
  client.connect()
  let state: ChatState | undefined
  let seq = 0
  const buffered: ActionEnvelope[] = []
  let closed = false
  socket.on('close', () => {
    closed = true
  })
  const apply = (envelope: ActionEnvelope) => {
    if (envelope.channel !== chat || envelope.rejectionReason) return
    if (!state) {
      buffered.push(envelope)
      return
    }
    if (envelope.serverSeq > seq) {
      state = chatReducer(state, envelope.action as ChatAction)
      seq = envelope.serverSeq
    }
  }
  const events = (async () => {
    for await (const item of client.events()) if (item.event.type === 'action') apply(item.event.params)
  })()
  const close = async () => {
    await client.shutdown()
    await events
  }
  dispose.push(close)
  const subscribe = async () => {
    const snapshot = (await client.subscribe(chat)).result.snapshot!
    state = snapshot.state as ChatState
    seq = snapshot.fromSeq
    for (const envelope of buffered.splice(0)) apply(envelope)
  }
  const send = (turnId: string, text: string, extra: Partial<ChatState['turns'][number]['message']> = {}) =>
    client.dispatch(chat, {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt: new Date().toISOString(),
      message: { text, origin: { kind: MessageKind.User }, ...extra }
    })
  return { client, close, subscribe, send, state: () => state, sequence: () => seq, closed: () => closed }
}

describe('actual Daemon AHP acceptance with official SDK and an ACP process', () => {
  it('shows a runtime edit as a file edit whose snapshots read back from the transcript', async () => {
    const files = scaffold()
    const host = await boot(files.root, registry())
    const viewer = await host.connect()
    await viewer.client.initialize({ clientId: 'viewer', protocolVersions: ['1.0.0'] })
    await viewer.client.request('createSession', { channel: uri, provider: agentId })
    await viewer.subscribe()
    viewer.send(randomUUID(), '[ahp:edit]')
    await expect.poll(() => viewer.state()?.turns.length, WAIT).toBe(1)
    const tool = viewer
      .state()!
      .turns[0]!.responseParts.find(
        (part) => part.kind === ResponsePartKind.ToolCall && part.toolCall.toolCallId === 'runtime:fixture-edit'
      )
    if (tool?.kind !== ResponsePartKind.ToolCall || tool.toolCall.status !== ToolCallStatus.Completed)
      throw new Error('Missing completed edit')
    const edit = tool.toolCall.content?.find((item) => item.type === ToolResultContentType.FileEdit)
    if (edit?.type !== ToolResultContentType.FileEdit) throw new Error('Missing file edit')
    expect(edit).toMatchObject({ after: { uri: 'file:///work/fixture.txt' }, diff: { added: 1, removed: 1 } })
    const read = (contentUri: string) =>
      viewer.client.request('resourceRead', { channel: 'ahp-root://', uri: contentUri })
    expect(await read(edit.before!.content.uri)).toMatchObject({ data: 'old line\n', encoding: 'utf-8' })
    expect(await read(edit.after!.content.uri)).toMatchObject({ data: 'new line\n', encoding: 'utf-8' })
    await expect(
      read(edit.after!.content.uri.replace(Buffer.from(uri).toString('hex'), Buffer.from(`${uri}x`).toString('hex')))
    ).rejects.toMatchObject({ code: AhpErrorCodes.NotFound })
    expect(viewer.closed()).toBe(false)
  })

  it.each<[string, Pick<AhpAttachmentAuthorization, 'signedInPerson'>, 'person' | undefined]>([
    ['is a person’s where the relay said one signed in', { signedInPerson: true }, 'person'],
    ['proves nobody where it did not', {}, undefined],
    ['proves nobody where it said that is not known', { signedInPerson: false }, undefined]
  ])('a typed message %s, and an MCP App’s message never is', async (_name, attested, typed) => {
    const files = scaffold()
    const metadata = registry()
    const host = await boot(files.root, metadata, attested)
    const viewer = await host.connect()
    await viewer.client.initialize({ clientId: 'viewer', protocolVersions: ['1.0.0'] })
    await viewer.client.request('createSession', { channel: uri, provider: agentId })
    await viewer.subscribe()
    viewer.send(randomUUID(), 'typed by the reader')
    await expect.poll(() => viewer.state()?.turns.length, WAIT).toBe(1)
    const [binding] = await metadata
      .list({ orgId, agentId, grant: 'fixture-grant', limit: 1 })
      .then((found) => (found.ok ? found.sessions : []))
    const session = (await host.internal.store.getSessionByOutwardId(binding!.sessionId!, agentId))!
    host.internal.liveApps.open({
      appId: 'app-1',
      conversationId: binding!.conversationId,
      agentId,
      sessionKey: session.key,
      server: 'server',
      toolName: 'server__open',
      openedAt: Date.now(),
      stream: {} as never
    })
    await viewer.client.request(
      'agentconnect/appRpc' as 'listSessions',
      {
        channel: chat,
        appId: 'app-1',
        callId: 'call-1',
        rpc: { method: 'ui/message', text: 'posted by the page' }
      } as never
    )
    await expect.poll(() => viewer.state()?.turns.length, WAIT).toBe(2)
    const rows = await host.internal.store.dreamTranscriptText(
      {
        transcriptChannel: transcriptChannelKey(session.channel, session.transportScope),
        coordinate: session.thread,
        sessionKey: session.key,
        agentId
      },
      50
    )
    const said = (text: string) => rows.find((row) => row.text === text)!
    expect(said('typed by the reader').sender).toBe('fixture-user')
    expect(said('typed by the reader').authorClass).toBe(typed)
    expect(said('posted by the page').sender).toBe('fixture-user')
    expect(said('posted by the page').authorClass).toBeUndefined()
  })

  it('serves the session workspace read-only and turns a fragment edit into whole-file snapshots', async () => {
    const files = scaffold()
    const host = await boot(files.root, registry())
    const viewer = await host.connect()
    await viewer.client.initialize({ clientId: 'viewer', protocolVersions: ['1.0.0'] })
    await viewer.client.request('createSession', { channel: uri, provider: agentId })
    const session = (await viewer.client.subscribe(uri)).result.snapshot!.state as SessionState
    const [workspace] = session.workingDirectories ?? []
    expect(workspace).toMatch(/^file:\/\/\/.*\/workspace$/)
    await viewer.subscribe()
    viewer.send(randomUUID(), '[ahp:write]')
    await expect.poll(() => viewer.state()?.turns.length, WAIT).toBe(1)

    const request = <T>(method: string, target: string, extra: object = {}) =>
      viewer.client.request(method as 'resourceRead', { channel: 'ahp-root://', uri: target, ...extra }) as Promise<T>
    expect(await request('resourceList', workspace!)).toEqual({ entries: [{ name: 'docs', type: 'directory' }] })
    expect(await request('resourceList', `${workspace}/docs`)).toEqual({
      entries: [{ name: 'notes.txt', type: 'file' }]
    })
    expect(await request('resourceResolve', `${workspace}/docs`)).toEqual({
      uri: `${workspace}/docs`,
      type: 'directory'
    })
    expect(await request('resourceResolve', `${workspace}/docs/notes.txt`)).toMatchObject({ type: 'file', size: 20 })
    expect(await request('resourceRead', `${workspace}/docs/notes.txt`)).toEqual({
      data: Buffer.from('alpha\nBRAVO\ncharlie\n').toString('base64'),
      encoding: 'base64'
    })
    expect(await request('resourceRead', `${workspace}/docs/notes.txt`, { encoding: 'utf-8' })).toEqual({
      data: 'alpha\nBRAVO\ncharlie\n',
      encoding: 'utf-8'
    })
    // Nothing outside the session's root is reachable, by a sibling path, a traversal or another scheme.
    for (const outside of [
      `${workspace}/../agent.json`,
      `${workspace}-sibling/x`,
      'file:///etc/hosts',
      `${workspace}/docs/missing.txt`
    ]) {
      await expect(request('resourceRead', outside)).rejects.toMatchObject({ code: AhpErrorCodes.NotFound })
      await expect(request('resourceResolve', outside)).rejects.toMatchObject({ code: AhpErrorCodes.NotFound })
    }
    await expect(request('resourceList', 'file:///')).rejects.toMatchObject({ code: AhpErrorCodes.NotFound })
    // A link out of the workspace is refused by the reader itself, and that refusal reads as absence too.
    const directory = fileURLToPath(workspace!)
    symlinkSync(join(files.root, 'config.json'), join(directory, 'docs', 'escape.json'))
    symlinkSync(files.root, join(directory, 'outside'))
    await expect(request('resourceRead', `${workspace}/docs/escape.json`)).rejects.toMatchObject({
      code: AhpErrorCodes.NotFound
    })
    await expect(request('resourceList', `${workspace}/outside`)).rejects.toMatchObject({
      code: AhpErrorCodes.NotFound
    })
    expect(viewer.closed()).toBe(false)

    const tool = viewer
      .state()!
      .turns[0]!.responseParts.find(
        (part) => part.kind === ResponsePartKind.ToolCall && part.toolCall.toolCallId === 'runtime:fixture-write'
      )
    if (tool?.kind !== ResponsePartKind.ToolCall || tool.toolCall.status !== ToolCallStatus.Completed)
      throw new Error('Missing completed edit')
    const edit = tool.toolCall.content?.find((item) => item.type === ToolResultContentType.FileEdit)
    if (edit?.type !== ToolResultContentType.FileEdit) throw new Error('Missing file edit')
    expect(edit.after!.uri).toBe(`${workspace}/docs/notes.txt`)
    expect(await request('resourceRead', edit.before!.content.uri)).toMatchObject({ data: 'alpha\nbravo\ncharlie\n' })
    expect(await request('resourceRead', edit.after!.content.uri)).toMatchObject({ data: 'alpha\nBRAVO\ncharlie\n' })
    expect(viewer.closed()).toBe(false)
  })

  it('creates, approves, answers, reconnects, cancels and cold-resumes without duplicate execution', async () => {
    const files = scaffold()
    const metadata = registry()
    const host = await boot(files.root, metadata)
    const first = await host.connect()
    const second = await host.connect()
    const initialized = await first.client.initialize({
      clientId: 'first',
      protocolVersions: ['1.0.0'],
      initialSubscriptions: ['ahp-root://']
    })
    const root = initialized.snapshots?.find((snapshot) => snapshot.resource === 'ahp-root://')?.state as RootState
    expect(root.agents[0]?.models).toHaveLength(1)
    await second.client.initialize({ clientId: 'second', protocolVersions: ['1.0.0'] })
    await first.client.request('createSession', { channel: uri, provider: agentId })
    expect(
      (await first.client.request('listSessions', { channel: 'ahp-root://' })).items.map((item) => item.resource)
    ).toContain(uri)
    await first.subscribe()
    await second.subscribe()
    first.client.dispatch(chat, {
      type: ActionType.ChatDraftChanged,
      draft: { text: 'typing', origin: { kind: MessageKind.User } }
    })
    await expect.poll(() => second.state()?.draft?.text, WAIT).toBe('typing')
    const approval = randomUUID()
    // VS Code's shape: its own model picker, custom agent and editor context ride along and are ignored.
    first.send(approval, '[ahp:approve]', {
      model: { id: 'copilot/gpt' },
      agent: { uri: 'file:///agents/review.agent.md' },
      attachments: [{ type: 'resource', label: 'main.ts', uri: 'file:///src/main.ts' } as never]
    })
    await expect
      .poll(
        () =>
          second
            .state()
            ?.activeTurn?.responseParts.some(
              (part) =>
                part.kind === ResponsePartKind.ToolCall && part.toolCall.status === ToolCallStatus.PendingConfirmation
            ),
        WAIT
      )
      .toBe(true)
    const permission = second
      .state()!
      .activeTurn!.responseParts.find(
        (part) => part.kind === ResponsePartKind.ToolCall && part.toolCall.status === ToolCallStatus.PendingConfirmation
      )!
    if (permission.kind !== ResponsePartKind.ToolCall) throw new Error('Missing actual permission request')
    expect(second.state()!.activeTurn!.message).toEqual({ text: '[ahp:approve]', origin: { kind: MessageKind.User } })
    second.client.dispatch(chat, {
      type: ActionType.ChatToolCallConfirmed,
      turnId: approval,
      toolCallId: permission.toolCall.toolCallId,
      approved: true,
      confirmed: ToolCallConfirmationReason.UserAction,
      selectedOptionId: 'allow-once'
    })
    await expect.poll(() => first.state()?.turns.find((turn) => turn.id === approval)?.state, WAIT).toBe('complete')
    expect(files.responses()).toContainEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    await expect.poll(() => second.state(), WAIT).toEqual(first.state())
    const input = randomUUID()
    first.send(input, '[ahp:input]')
    await expect
      .poll(
        () =>
          second
            .state()
            ?.activeTurn?.responseParts.some((part) => part.kind === ResponsePartKind.InputRequest && !part.response),
        WAIT
      )
      .toBe(true)
    const question = second
      .state()!
      .activeTurn!.responseParts.find((part) => part.kind === ResponsePartKind.InputRequest)!
    if (question.kind !== ResponsePartKind.InputRequest) throw new Error('Missing actual input request')
    second.client.dispatch(chat, {
      type: ActionType.ChatInputCompleted,
      requestId: question.request.id,
      response: ChatInputResponseKind.Accept,
      answers: {
        value: {
          state: ChatInputAnswerState.Submitted,
          value: { kind: ChatInputAnswerValueKind.Selected, value: 'two' }
        }
      }
    })
    await expect.poll(() => first.state()?.turns.find((turn) => turn.id === input)?.state, WAIT).toBe('complete')
    expect(files.responses()).toContainEqual({ action: 'accept', content: { value: 'two' } })
    const held = randomUUID()
    first.send(held, '[ahp:hold]')
    await expect.poll(() => JSON.stringify(first.state()?.activeTurn), WAIT).toContain('fixture started')
    const cursor = first.sequence()
    await first.close()
    expect(files.methods().filter((method) => method === 'session/cancel')).toHaveLength(0)
    const reconnected = await host.connect()
    await reconnected.client.reconnect({ clientId: 'first', lastSeenServerSeq: cursor, subscriptions: [chat] })
    await reconnected.subscribe()
    expect(reconnected.state()?.activeTurn?.id).toBe(held)
    reconnected.client.dispatch(chat, { type: ActionType.ChatTurnCancelled, turnId: held, duration: 0 })
    await expect.poll(() => second.state()?.turns.find((turn) => turn.id === held)?.state, WAIT).toBe('cancelled')
    await expect.poll(() => files.methods().filter((method) => method === 'session/cancel').length, WAIT).toBe(1)
    expect(files.methods().filter((method) => method === 'session/prompt')).toHaveLength(3)
    await second.close()
    await reconnected.close()
    await host.closeServer()
    await host.stop()
    const cold = await boot(files.root, metadata)
    const resumed = await cold.connect()
    await resumed.client.initialize({ clientId: 'cold', protocolVersions: ['1.0.0'] })
    await resumed.subscribe()
    expect(resumed.state()?.activeTurn).toBeUndefined()
    expect(resumed.state()?.turns.map((turn) => turn.id)).toEqual([approval, input, held])
    resumed.send(approval, '[ahp:approve]')
    await expect.poll(resumed.closed, WAIT).toBe(true)
    expect(files.methods().filter((method) => method === 'session/prompt')).toHaveLength(3)
    for (const mode of ['off', 'shadow'] as const) {
      cold.internal.cfg.features.ahp.mode = mode
      expect(
        await cold.internal.ahp.open(
          { attachmentId: randomUUID(), authorization: authorization() },
          { send: () => {}, close: () => {} },
          randomUUID()
        )
      ).toBe(false)
      const events: RdChatEvent[] = []
      const conversation = randomUUID()
      const admitted = await cold.internal.handleRelayMsg(
        {
          source: 'webchat',
          agentId,
          sessionKey: conversation,
          msgId: randomUUID(),
          chatId: conversation,
          payload: { op: 'turn', text: `Legacy ${mode}`, user: 'Fixture user' }
        },
        (event) => events.push(event)
      )
      expect(admitted.accepted).toBe(true)
      await expect.poll(() => events.some((event) => event.kind === 'done'), WAIT).toBe(true)
      expect(events.find((event) => event.kind === 'done')?.done.error).toBeUndefined()
    }
    expect(files.methods().filter((method) => method === 'session/prompt')).toHaveLength(5)
  })
})
