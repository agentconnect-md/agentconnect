import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  MEETING_AGENT_MEETINGS_PATH,
  MEETING_SESSION_STATUS_PATH,
  MEETING_TOOL_NAMES,
  MEETING_LIVE_PAGE_MAX,
  MEETING_LIVE_PATH,
  MeetingLeaveResult,
  MeetingLiveRead,
  meetingLeavePath,
  MeetingRecordingRead,
  meetingRecordingPath,
  meetingTranscriptPath,
  MeetingTranscriptRead,
  ServiceToRunner,
  meetingSessionToken,
  parseMeetingTokenKeys,
  type MeetingAgentMeetings,
  type MeetingSessionStatus,
  type MeetingSessionTokenClaims,
  MEETING_SESSION_AUDIO_PATH,
  MEETING_SESSION_SCREEN_PATH,
  type ServiceToRunner as Frame
} from '@agentconnect.md/protocol'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { apiConfig } from './config.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import { memoryNotifier } from '../src/runner/notifier.js'
import { prisma } from './setup.db.js'

const POD = { podName: 'meeting-pod-1', podUid: 'uid-1', slot: 0 }
const AGENT = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const OTHER_AGENT = '1c0a7d5f-9b63-4e1c-8a54-3c8f1f6e9b22'
const DAEMON = '4c1a7e2b-9d3f-4a6b-8e5c-7f2d1b0a9c33'
const MEET = 'https://meet.google.com/abc-defg-hij'
const [KEY] = parseMeetingTokenKeys('t'.repeat(40))
const DOWNLOAD_KEY = Buffer.from('d'.repeat(32))
const config = apiConfig({ MEETING_S3_KEPT_TAGGING: 'ac-cache=live' })

let app: MeetingServiceApp
let base: string
let store: ReturnType<typeof memoryObjectStore>
let offsetMs: number
let downloadKey: Buffer | undefined
let kicksFail: boolean
const clock = { now: () => new Date(Date.now() + offsetMs) }

class Runner {
  readonly frames: Frame[] = []
  private waiters: (() => void)[] = []
  private n = 0
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.frames.push(ServiceToRunner.parse(JSON.parse(String(data))))
      for (const wake of this.waiters.splice(0)) wake()
    })
  }
  static async hello(slot: number): Promise<Runner> {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/runner/ws`, {
      headers: { authorization: 'Bearer pod-token' }
    })
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    const runner = new Runner(ws)
    ws.send(
      JSON.stringify({
        type: 'runner/hello',
        podName: POD.podName,
        podIp: '192.0.2.7',
        nodeName: 'node-a',
        slot,
        slots: 1,
        version: 'test'
      })
    )
    await runner.until('runner/ack')
    return runner
  }
  send(frame: Record<string, unknown>): number {
    const n = ++this.n
    this.ws.send(JSON.stringify({ ...frame, n }))
    return n
  }
  async until<T extends Frame['type']>(type: T, match: (f: Extract<Frame, { type: T }>) => boolean = () => true) {
    for (;;) {
      const found = this.frames.find((f) => f.type === type && match(f as Extract<Frame, { type: T }>))
      if (found) return found as Extract<Frame, { type: T }>
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }
  async state(attemptId: string, state: string, reason?: string, step?: string): Promise<void> {
    const n = this.send({
      type: 'slot/state',
      attemptId,
      state,
      at: Date.now(),
      ...(reason ? { reason } : {}),
      ...(step ? { step } : {})
    })
    await this.until('runner/ack', (f) => f.n >= n)
  }
  async observe(attemptId: string, fields: Record<string, unknown>): Promise<void> {
    const n = this.send({
      type: 'slot/observation',
      attemptId,
      at: Date.now(),
      count: null,
      participants: null,
      levelDb: -90,
      ...fields
    })
    await this.until('runner/ack', (f) => f.n >= n)
  }
}

function token(scope: 'join' | 'use' | 'status', claims: Partial<MeetingSessionTokenClaims> = {}): string {
  const now = clock.now().getTime()
  return meetingSessionToken.sign(
    {
      aud: 'meeting',
      kid: KEY!.kid,
      iat: now,
      exp: now + 120_000,
      scp: scope,
      org: 'org-1',
      agt: AGENT,
      ses: scope === 'status' ? '*' : 'session-1',
      dmn: DAEMON,
      ...(scope === 'join' ? { usr: 'user-1', agn: 'Helper', rte: 'amrt1.x.y' } : {}),
      ...claims
    },
    KEY!.key
  )
}

const clients: Client[] = []
async function mcp(bearer: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${bearer}` } }
  })
  const client = new Client({ name: 'test-daemon', version: '1.0.0' }, { capabilities: {} })
  await client.connect(transport)
  clients.push(client)
  return client
}

interface Called {
  isError?: boolean
  structuredContent?: Record<string, unknown>
}
async function call(bearer: string, name: string, args: Record<string, unknown>): Promise<Called> {
  return (await (await mcp(bearer)).callTool({ name, arguments: args })) as Called
}
const refusal = (code: string) => ({ isError: true, structuredContent: expect.objectContaining({ code }) })

async function joined(): Promise<{ runner: Runner; meetingId: string; attemptId: string }> {
  const runner = await Runner.hello(0)
  const result = await call(token('join'), 'joinMeeting', { url: MEET })
  expect(result.isError).toBeFalsy()
  const start = await runner.until('slot/start')
  return { runner, meetingId: result.structuredContent!.meetingId as string, attemptId: start.attemptId }
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (ok(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition never held')
}

beforeEach(async () => {
  offsetMs = 0
  downloadKey = DOWNLOAD_KEY
  kicksFail = false
  await prisma.botAccount.create({
    data: { email: 'notetaker@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
  })
  await prisma.pod.create({ data: { claimName: 'claim-1', podName: POD.podName, state: 'starting', slots: 1 } })
  await start(config)
})

async function start(withConfig: typeof config): Promise<void> {
  store = memoryObjectStore()
  app = await buildApp({
    config: withConfig,
    prisma,
    clock,
    review: async (bearer) => (bearer === 'pod-token' ? POD : null),
    objectStore: store,
    notifier: (() => {
      const inner = memoryNotifier()
      return {
        ...inner,
        publish: (kick) => (kicksFail ? Promise.reject(new Error('notify failed')) : inner.publish(kick))
      }
    })(),
    secrets: { tokenKeys: () => [KEY!], downloadKey: () => downloadKey },
    chatResultTimeoutMs: 3_000,
    screenWaitMs: 500
  })
  await app.http.listen({ host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${(app.http.server.address() as AddressInfo).port}`
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined)
  await app.shutdown()
})

describe('POST /mcp (§9.2)', () => {
  it('answers 401 without a valid token, 405 to a stream or session request, and lists the tools', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    const post = (authorization?: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(authorization ? { authorization } : {})
        },
        body
      })
    expect((await post()).status).toBe(401)
    expect((await post('Bearer amtk1.e30.AAAA')).status).toBe(401)
    const foreign = meetingSessionToken.sign(meetingSessionToken.read(token('use'))!, Buffer.from('f'.repeat(40)))
    expect((await post(`Bearer ${foreign}`)).status).toBe(401)
    offsetMs = -10 * 60_000
    const stale = token('use')
    offsetMs = 0
    expect((await post(`Bearer ${stale}`)).status).toBe(401)
    expect((await fetch(`${base}/mcp`, { method: 'GET' })).status).toBe(405)
    const tools = await (await mcp(token('use'))).listTools()
    expect(tools.tools.map((t) => t.name).sort()).toEqual([...MEETING_TOOL_NAMES].sort())
  })

  it('admits joinMeeting to a join token alone and the other tools to a use token alone', async () => {
    const { meetingId } = await joined()
    expect(await call(token('use'), 'joinMeeting', { url: MEET })).toMatchObject(refusal('forbidden'))
    expect(await call(token('join'), 'getMeeting', { meetingId })).toMatchObject(refusal('forbidden'))
    expect(await call(token('use'), 'getMeeting', { meetingId })).toMatchObject({
      structuredContent: {
        meetingId,
        code: 'abc-defg-hij',
        state: 'joining',
        restarts: 0,
        transcript: 'none',
        recording: 'none'
      }
    })
  })

  it('joins once per session and key, returns the live meeting to its owner and refuses another session', async () => {
    const runner = await Runner.hello(0)
    const first = await call(token('join'), 'joinMeeting', { url: MEET, idempotencyKey: 'invite-1' })
    expect(first.structuredContent).toMatchObject({ state: 'joining', created: true })
    const meetingId = first.structuredContent!.meetingId as string
    expect(await runner.until('slot/start')).toMatchObject({ meetingUrl: MEET })
    const row = await prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })
    expect(row).toMatchObject({
      orgId: 'org-1',
      agentId: AGENT,
      sessionId: 'session-1',
      requesterUserId: 'user-1',
      agentName: 'Helper',
      routeTicket: 'amrt1.x.y',
      idempotencyKey: 'invite-1'
    })
    expect(
      (await call(token('join'), 'joinMeeting', { url: MEET, idempotencyKey: 'invite-1' })).structuredContent
    ).toEqual({ meetingId, state: 'joining', created: false, record: 'audio' })
    expect((await call(token('join'), 'joinMeeting', { url: MEET })).structuredContent).toEqual({
      meetingId,
      state: 'joining',
      created: false,
      record: 'audio'
    })
    const other = await call(token('join', { ses: 'session-2' }), 'joinMeeting', { url: MEET })
    expect(other).toMatchObject(refusal('already_joined'))
    expect(JSON.stringify(other)).not.toContain(meetingId)
    expect(await call(token('join'), 'joinMeeting', { url: 'https://example.test/abc-defg-hij' })).toMatchObject(
      refusal('invalid_url')
    )
    expect(
      await call(token('join', { ses: 'session-3' }), 'joinMeeting', { url: 'https://meet.google.com/xyz-abcd-efg' })
    ).toMatchObject(refusal('busy'))
    await prisma.botAccount.updateMany({ data: { state: 'disabled' } })
    expect(
      await call(token('join', { ses: 'session-3' }), 'joinMeeting', { url: 'https://meet.google.com/xyz-abcd-efg' })
    ).toMatchObject(refusal('no_account'))
  })

  it('keeps no audio when the join asks for that, and never changes what a live meeting keeps (§7.5)', async () => {
    const runner = await Runner.hello(0)
    const first = await call(token('join'), 'joinMeeting', { url: MEET, record: 'none', idempotencyKey: 'k-1' })
    expect(first.structuredContent).toMatchObject({ created: true, record: 'none' })
    const meetingId = first.structuredContent!.meetingId as string
    expect(await runner.until('slot/start')).toMatchObject({
      record: 'none',
      audio: { on: false, ons: 0 },
      notices: { none: "I'm Helper's notetaker agent, transcribing this meeting. I'm not recording audio or video." }
    })
    // The answer says what the meeting returned keeps, whatever this call asked for.
    for (const args of [{ record: 'audio' }, {}, { record: 'none', idempotencyKey: 'k-1' }])
      expect((await call(token('join'), 'joinMeeting', { url: MEET, ...args })).structuredContent).toEqual({
        meetingId,
        state: 'joining',
        created: false,
        record: 'none'
      })
    expect((await call(token('use'), 'getMeeting', { meetingId })).structuredContent).toMatchObject({
      record: 'none',
      recording: 'none'
    })
    expect(await call(token('join'), 'joinMeeting', { url: MEET, record: 'video' })).toMatchObject({ isError: true })
  })

  it('lets only the owner session use a meeting: another organization or agent finds nothing, another session is refused', async () => {
    const { meetingId } = await joined()
    for (const tool of ['getMeeting', 'leaveMeeting', 'readTranscript', 'getRecording']) {
      expect(await call(token('use', { org: 'org-2' }), tool, { meetingId })).toMatchObject(refusal('not_found'))
      expect(await call(token('use', { agt: OTHER_AGENT }), tool, { meetingId })).toMatchObject(refusal('not_found'))
      expect(await call(token('use', { ses: 'session-2' }), tool, { meetingId })).toMatchObject(refusal('forbidden'))
    }
    expect(await call(token('use', { ses: 'session-2' }), 'sendChat', { meetingId, text: 'hi' })).toMatchObject(
      refusal('forbidden')
    )
    expect(await call(token('use'), 'getMeeting', { meetingId: crypto.randomUUID() })).toMatchObject(
      refusal('not_found')
    )
  })

  it('leaves through the runner, answers unavailable while the runner is unreachable, and not_in_call once ended', async () => {
    const { runner, meetingId, attemptId } = await joined()
    await runner.state(attemptId, 'in_call')
    expect((await call(token('use'), 'leaveMeeting', { meetingId })).structuredContent).toEqual({ state: 'in_call' })
    expect(await runner.until('slot/leave')).toMatchObject({ attemptId, reason: 'left' })
    await prisma.podSlot.updateMany({ data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } })
    expect(await call(token('use'), 'leaveMeeting', { meetingId })).toMatchObject(refusal('unavailable'))
    await runner.state(attemptId, 'ended', 'left')
    expect(await call(token('use'), 'leaveMeeting', { meetingId })).toMatchObject(refusal('not_in_call'))
    expect((await call(token('use'), 'getMeeting', { meetingId })).structuredContent).toMatchObject({
      state: 'ended',
      reason: 'left'
    })
  })

  it("lets the console stop a bot that has not got in yet, as the owner session's leaveMeeting does (§14)", async () => {
    const { runner, meetingId, attemptId } = await joined()
    const leave = (bearer: string) =>
      fetch(`${base}${meetingLeavePath(meetingId)}`, { method: 'POST', headers: { authorization: `Bearer ${bearer}` } })
    expect((await leave(token('status'))).status).toBe(401)
    expect((await leave(token('use', { ses: 'session-2' }))).status).toBe(404)
    const left = await leave(token('use'))
    expect(left.status).toBe(200)
    expect(MeetingLeaveResult.parse(await left.json())).toEqual({ state: 'joining', reached: true })
    expect(await runner.until('slot/leave')).toMatchObject({ attemptId, reason: 'left' })
    await prisma.podSlot.updateMany({ data: { lastSeenAt: new Date(Date.now() - 10 * 60_000) } })
    const stored = await leave(token('use'))
    expect(stored.status).toBe(202)
    expect(await stored.json()).toEqual({ state: 'joining', reached: false })
    await runner.state(attemptId, 'failed', 'left')
    expect((await leave(token('use'))).status).toBe(409)
  })

  it('posts chat through the runner with the agent prefix, within its rules', async () => {
    const { runner, meetingId, attemptId } = await joined()
    expect(await call(token('use'), 'sendChat', { meetingId, text: 'hi' })).toMatchObject(refusal('not_in_call'))
    await runner.state(attemptId, 'in_call')
    const sending = call(token('use'), 'sendChat', { meetingId, text: 'Noted, thanks.' })
    const chat = await runner.until('slot/chat')
    expect(chat).toMatchObject({ attemptId, text: '[Helper] Noted, thanks.' })
    runner.send({ type: 'slot/chat/result', attemptId, chatId: chat.chatId, ok: true })
    const sent = await sending
    expect(sent.isError).toBeFalsy()
    expect(sent.structuredContent).toMatchObject({ sent: true })
    // What was posted is in the transcript as the agent's, and what was not is not.
    const chats = async () => {
      const read = (await call(token('use'), 'readTranscript', { meetingId })).structuredContent!
      return (read.segments as Record<string, unknown>[]).map(({ startMs, endMs, ...segment }) => {
        expect(endMs).toBe(startMs)
        return segment
      })
    }
    const noted = { seq: 1, speaker: 'Helper', text: 'Noted, thanks.', chat: true, own: true }
    expect(await chats()).toEqual([noted])
    expect(await call(token('use'), 'sendChat', { meetingId, text: 'again' })).toMatchObject(refusal('rate_limited'))
    expect(await call(token('use'), 'sendChat', { meetingId, text: 'x'.repeat(492) })).toMatchObject(
      refusal('too_long')
    )
    offsetMs = 11_000
    const disabled = call(token('use'), 'sendChat', { meetingId, text: 'second' })
    const next = await runner.until('slot/chat', (f) => f.chatId !== chat.chatId)
    runner.send({ type: 'slot/chat/result', attemptId, chatId: next.chatId, ok: false, code: 'chat_disabled' })
    expect(await disabled).toMatchObject(refusal('chat_disabled'))
    offsetMs = 22_000
    const silent = call(token('use'), 'sendChat', { meetingId, text: 'third' })
    expect(await silent).toMatchObject(refusal('unavailable'))
    expect(await prisma.chatMessage.count({ where: { state: 'failed', failCode: 'timeout' } })).toBe(1)
    expect(await chats()).toEqual([noted])
    // Its result came after sendChat gave up: it is in the chat, so it is in the transcript, once.
    const late = await runner.until('slot/chat', (f) => f.text.endsWith('third'))
    for (let i = 0; i < 2; i++) {
      const n = runner.send({ type: 'slot/chat/result', attemptId, chatId: late.chatId, ok: true })
      await runner.until('runner/ack', (f) => f.n >= n)
    }
    expect(await chats()).toEqual([noted, { seq: 2, speaker: 'Helper', text: 'third', chat: true, own: true }])
    await prisma.meeting.update({ where: { id: meetingId }, data: { chatSentCount: 30 } })
    offsetMs = 40_000
    expect(await call(token('use'), 'sendChat', { meetingId, text: 'more' })).toMatchObject(refusal('rate_limited'))
  })

  it("still posts when the kick fails, through the runner's heartbeat, and never posts a message past its window", async () => {
    const { runner, meetingId, attemptId } = await joined()
    await runner.state(attemptId, 'in_call')
    const stale = await prisma.chatMessage.create({
      data: {
        meetingId,
        kind: 'agent',
        text: '[Helper] old',
        state: 'queued',
        createdAt: new Date(Date.now() - 60_000)
      }
    })
    kicksFail = true
    const sending = call(token('use'), 'sendChat', { meetingId, text: 'late kick' })
    await eventually(
      () => prisma.chatMessage.count({ where: { state: 'queued' } }),
      (n) => n === 2
    )
    runner.ws.send(JSON.stringify({ type: 'runner/heartbeat', attemptId, state: 'in_call' }))
    const chat = await runner.until('slot/chat')
    expect(chat.text).toBe('[Helper] late kick')
    runner.send({ type: 'slot/chat/result', attemptId, chatId: chat.chatId, ok: true })
    expect((await sending).structuredContent).toMatchObject({ sent: true })
    expect(runner.frames.some((f) => f.type === 'slot/chat' && f.chatId === stale.id)).toBe(false)
  })

  it('pages the live transcript, then the final one with speakers and participants, and answers expired after purge', async () => {
    const { meetingId } = await joined()
    const segment = (version: 'live' | 'final', seq: number, extra: object = {}) => ({
      meetingId,
      version,
      seq,
      kind: 'speech' as const,
      startMs: seq * 1000,
      endMs: seq * 1000 + 900,
      text: `line ${seq}`,
      ...extra
    })
    await prisma.transcriptSegment.createMany({
      data: [
        segment('live', 1),
        segment('live', 2),
        { ...segment('live', 3), kind: 'gap', text: null, gapReason: 'browser_restarted' },
        segment('live', 4)
      ]
    })
    await prisma.meetingParticipant.createMany({
      data: [
        { meetingId, name: 'Ada', firstSeenAt: new Date(1000), lastSeenAt: new Date(2000) },
        { meetingId, name: 'Grace', firstSeenAt: new Date(1500), lastSeenAt: new Date(2000) }
      ]
    })
    const page = (await call(token('use'), 'readTranscript', { meetingId, limit: 2 })).structuredContent!
    expect(page).toEqual({
      version: 'live',
      segments: [
        { seq: 1, startMs: 1000, endMs: 1900, text: 'line 1' },
        { seq: 2, startMs: 2000, endMs: 2900, text: 'line 2' }
      ],
      next: 2,
      participants: ['Ada', 'Grace']
    })
    const rest = (await call(token('use'), 'readTranscript', { meetingId, after: 2 })).structuredContent!
    expect(rest.segments).toEqual([
      { seq: 3, startMs: 3000, endMs: 3900, gap: 'browser_restarted' },
      { seq: 4, startMs: 4000, endMs: 4900, text: 'line 4' }
    ])
    expect(rest.next).toBeUndefined()
    expect(await call(token('use'), 'readTranscript', { meetingId, limit: 501 })).toMatchObject({ isError: true })
    await prisma.transcriptSegment.create({
      data: segment('final', 1, { speaker: 'Speaker 1', mentioned: true })
    })
    await prisma.meeting.update({ where: { id: meetingId }, data: { transcriptState: 'final' } })
    expect((await call(token('use'), 'readTranscript', { meetingId })).structuredContent).toMatchObject({
      version: 'final',
      segments: [{ seq: 1, speaker: 'Speaker 1', text: 'line 1', mentioned: true }]
    })
    await prisma.meeting.update({ where: { id: meetingId }, data: { purgedAt: new Date() } })
    expect(await call(token('use'), 'readTranscript', { meetingId })).toMatchObject(refusal('expired'))
    expect(await call(token('use'), 'getRecording', { meetingId })).toMatchObject(refusal('expired'))
  })
})

describe('GET /v1/session/meeting (§14)', () => {
  const status = async (bearer?: string) =>
    fetch(`${base}${MEETING_SESSION_STATUS_PATH}`, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {})
  const read = async (bearer: string) => ((await (await status(bearer)).json()) as MeetingSessionStatus).meeting

  it("answers a session's newest meeting with its attempt's state, and nothing of another session, agent or organization", async () => {
    expect((await status()).status).toBe(401)
    expect(await read(token('use'))).toBeNull()
    const { runner, meetingId, attemptId } = await joined()
    expect(await read(token('use'))).toMatchObject({ meetingId, state: 'joining', attempt: 'assigned' })
    for (const claims of [{ ses: 'session-2' }, { agt: OTHER_AGENT }, { org: 'org-2' }]) {
      expect(await read(token('use', claims))).toBeNull()
    }
    await runner.state(attemptId, 'signing_in')
    await runner.state(attemptId, 'joining')
    await runner.state(attemptId, 'waiting')
    expect(await read(token('use'))).toMatchObject({ state: 'waiting', attempt: 'waiting' })
    await runner.state(attemptId, 'failed', 'meeting_not_found')
    const failed = await eventually(
      () => read(token('use')),
      (m) => m?.state === 'failed'
    )
    expect(failed).toMatchObject({ meetingId, reason: 'meeting_not_found' })
    expect(failed).not.toHaveProperty('attempt')
    expect(failed?.endedAt).toBeDefined()
  })

  it("carries the browser's step within its state, cleared by a report without one, and Meet's name once in the call", async () => {
    const { runner, attemptId } = await joined()
    await runner.state(attemptId, 'signing_in', undefined, 'browser')
    expect(await read(token('use'))).toMatchObject({ attempt: 'signing_in', step: 'browser', code: 'abc-defg-hij' })
    await runner.state(attemptId, 'signing_in', undefined, 'sign_in')
    expect(await read(token('use'))).toMatchObject({ attempt: 'signing_in', step: 'sign_in' })
    await runner.state(attemptId, 'joining', undefined, 'prejoin')
    expect(await read(token('use'))).toMatchObject({ attempt: 'joining', step: 'prejoin' })
    await runner.state(attemptId, 'waiting')
    expect(await read(token('use'))).not.toHaveProperty('step')
    await runner.state(attemptId, 'in_call')
    await runner.observe(attemptId, { title: 'Weekly planning' })
    expect(await read(token('use'))).toMatchObject({ state: 'in_call', title: 'Weekly planning' })
  })

  it('says which try a join tried again is on, and how many tries a failed one made, to the console and the agent', async () => {
    const { runner, meetingId, attemptId } = await joined()
    expect(await read(token('use'))).toMatchObject({ tries: 1 })
    await runner.state(attemptId, 'failed', 'signed_out')
    const again = await runner.until('slot/start', (f) => f.attemptId !== attemptId)
    expect(await read(token('use'))).toMatchObject({ state: 'joining', attempt: 'assigned', tries: 2 })
    expect((await call(token('use'), 'getMeeting', { meetingId })).structuredContent).toMatchObject({
      state: 'joining',
      tries: 2
    })
    await runner.state(again.attemptId, 'failed', 'network_error')
    expect(await read(token('use'))).toMatchObject({ state: 'failed', reason: 'network_error', tries: 2 })
    expect((await call(token('use'), 'getMeeting', { meetingId })).structuredContent).toMatchObject({
      state: 'failed',
      reason: 'network_error',
      tries: 2
    })
  })

  it('says when the bot lost a call it could not come back to, and only then', async () => {
    const { runner, meetingId, attemptId } = await joined()
    await runner.state(attemptId, 'in_call')
    await prisma.meeting.update({ where: { id: meetingId }, data: { restarts: 3 } })
    expect(await read(token('use'))).not.toHaveProperty('lostAt')
    await runner.state(attemptId, 'failed', 'call_lost')
    const { endedAt } = await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: attemptId } })
    expect(await read(token('use'))).toMatchObject({
      state: 'failed',
      reason: 'call_lost',
      lostAt: endedAt!.toISOString()
    })
  })

  it('counts no tries once the bot got in', async () => {
    const { runner, meetingId, attemptId } = await joined()
    await runner.state(attemptId, 'in_call')
    expect(await read(token('use'))).not.toHaveProperty('tries')
    expect((await call(token('use'), 'getMeeting', { meetingId })).structuredContent).not.toHaveProperty('tries')
  })

  it('refuses a status token any tool', async () => {
    const { meetingId } = await joined()
    expect(await call(token('status'), 'getMeeting', { meetingId })).toMatchObject(refusal('forbidden'))
    expect(await call(token('status'), 'joinMeeting', { url: MEET })).toMatchObject(refusal('forbidden'))
  })
})

describe('GET /v1/agent/meetings (§14)', () => {
  const list = async (bearer?: string) =>
    fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {})
  const read = async (bearer: string) => ((await (await list(bearer)).json()) as MeetingAgentMeetings).meetings

  it("answers the agent's newest meetings across its sessions to a status token alone", async () => {
    expect((await list()).status).toBe(401)
    expect((await list(token('use'))).status).toBe(401)
    expect(await read(token('status'))).toEqual([])
    const { runner, meetingId, attemptId } = await joined()
    expect(await read(token('status'))).toEqual([
      expect.objectContaining({ meetingId, sessionId: 'session-1', state: 'joining', attempt: 'assigned' })
    ])
    expect(await read(token('status', { agt: OTHER_AGENT }))).toEqual([])
    expect(await read(token('status', { org: 'org-2' }))).toEqual([])
    await runner.state(attemptId, 'failed', 'meeting_not_found')
    const [failed] = await eventually(
      () => read(token('status')),
      (m) => m[0]?.state === 'failed'
    )
    expect(failed).toMatchObject({ meetingId, reason: 'meeting_not_found', code: 'abc-defg-hij' })
    expect(failed).not.toHaveProperty('attempt')
    // A final transcript alone is not the session told: that waits for the `ready` event's delivery.
    await prisma.meeting.update({ where: { id: meetingId }, data: { readyAt: new Date() } })
    const [transcribed] = await read(token('status'))
    expect(transcribed!.readyAt).toBeDefined()
    expect(transcribed).not.toHaveProperty('readyDeliveredAt')
    await prisma.meeting.update({ where: { id: meetingId }, data: { readyDeliveredAt: new Date() } })
    expect((await read(token('status')))[0]!.readyDeliveredAt).toBeDefined()
  })
})

describe('POST /v1/agent/meetings (§14)', () => {
  const send = (bearer: string | undefined, body: unknown) =>
    fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body)
    })

  it('sends the bot for a session that need not exist yet, once, to a join token alone', async () => {
    const runner = await Runner.hello(0)
    for (const bearer of [undefined, token('use'), token('status')])
      expect((await send(bearer, { url: MEET })).status).toBe(401)
    const fixed = token('join', { ses: 'session-fixed-ahead', dmn: '00000000-0000-0000-0000-000000000000' })
    const res = await send(fixed, { url: MEET })
    expect(res.status).toBe(200)
    const sent = (await res.json()) as { meetingId: string }
    expect(sent).toEqual({
      ok: true,
      meetingId: expect.any(String),
      state: 'joining',
      created: true,
      record: 'audio'
    })
    await runner.until('slot/start')
    const row = await prisma.meeting.findUniqueOrThrow({ where: { id: sent.meetingId } })
    expect(row).toMatchObject({ sessionId: 'session-fixed-ahead', requesterUserId: 'user-1', routeTicket: 'amrt1.x.y' })
    // The same session again finds its own bot; anyone else's is refused in words the console maps.
    expect(await (await send(fixed, { url: MEET })).json()).toMatchObject({
      ok: true,
      meetingId: sent.meetingId,
      created: false
    })
    expect(await (await send(token('join', { usr: 'user-2', ses: 'other' }), { url: MEET })).json()).toMatchObject({
      ok: false,
      code: 'already_joined'
    })
  })

  it('keeps the name to listen for its token carries, and none without one (§8.5)', async () => {
    await Runner.hello(0)
    const { meetingId } = (await (await send(token('join', { spn: 'Nova' }), { url: MEET })).json()) as {
      meetingId: string
    }
    const stored = () => prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })
    expect((await stored()).spokenName).toBe('Nova')
    // A repeat returns the live meeting as it is.
    await send(token('join'), { url: MEET })
    expect((await stored()).spokenName).toBe('Nova')
  })

  it("takes what to keep and a key for a repeat, and shows the option in the agent's list (§7.5)", async () => {
    await Runner.hello(0)
    const body = { url: MEET, record: 'none', idempotencyKey: 'click-1' }
    const first = await (await send(token('join'), body)).json()
    expect(first).toMatchObject({ ok: true, created: true, record: 'none' })
    expect(await (await send(token('join'), body)).json()).toEqual({ ...(first as object), created: false })
    const list = await fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(((await list.json()) as MeetingAgentMeetings).meetings).toEqual([
      expect.objectContaining({ record: 'none' })
    ])
  })

  it('refuses what is not a Meet link as an answer, and shows why speech is not transcribed', async () => {
    for (const body of [{ url: 'https://example.test/abc' }, {}])
      expect(await (await send(token('join'), body)).json()).toMatchObject({ ok: false, code: 'invalid_url' })
    const { meetingId } = await joined()
    await prisma.meeting.update({ where: { id: meetingId }, data: { transcriptIssue: 'out_of_credits' } })
    const list = await fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(((await list.json()) as { meetings: unknown[] }).meetings).toEqual([
      expect.objectContaining({ meetingId, transcriptIssue: 'out_of_credits' })
    ])
  })
})

describe('recordings and downloads (§9.6)', () => {
  async function ready() {
    const { meetingId, attemptId } = await joined()
    expect(await call(token('use'), 'getRecording', { meetingId })).toMatchObject(refusal('not_ready'))
    expect(await call(token('use'), 'keepRecording', { meetingId })).toMatchObject(refusal('not_ready'))
    const audio = Buffer.from('OggS-audio-bytes')
    const transcript = Buffer.from('{"segments":[]}')
    store.objects.set(`org-1/${meetingId}/audio-1.ogg`, audio)
    store.objects.set(`org-1/${meetingId}/transcript.json`, transcript)
    await prisma.recordingFile.createMany({
      data: [
        {
          meetingId,
          attemptId,
          kind: 'audio',
          part: 1,
          startMs: 0,
          endMs: 60_000,
          objectKey: `org-1/${meetingId}/audio-1.ogg`,
          contentType: 'audio/ogg',
          bytes: audio.length,
          state: 'partial'
        },
        {
          meetingId,
          kind: 'transcript',
          part: 1,
          objectKey: `org-1/${meetingId}/transcript.json`,
          contentType: 'application/json',
          bytes: transcript.length,
          state: 'ready'
        }
      ]
    })
    await prisma.meetingAttempt.update({
      where: { id: attemptId },
      data: { inCallAt: new Date(), audioSpans: [{ startMs: 0 }] }
    })
    await prisma.meeting.update({
      where: { id: meetingId },
      data: { admittedAt: new Date(), readyAt: new Date(), recordingState: 'partial', transcriptState: 'final' }
    })
    return { meetingId, audio, transcript }
  }

  it('lists the files with signed URLs on the service, valid for 15 minutes, and serves them by range', async () => {
    const { meetingId, audio, transcript } = await ready()
    const result = (await call(token('use'), 'getRecording', { meetingId })).structuredContent!
    expect(result.partial).toBe(true)
    const files = result.files as { kind: string; url: string; expiresAt: string; bytes: number }[]
    expect(files.map((f) => [f.kind, f.bytes])).toEqual([
      ['audio', audio.length],
      ['transcript', transcript.length]
    ])
    expect(files[0]).toMatchObject({ part: 1, startMs: 0, endMs: 60_000, contentType: 'audio/ogg' })
    expect(files[1]).not.toHaveProperty('startMs')
    const ttl = new Date(files[0]!.expiresAt).getTime() - Date.now()
    expect(ttl).toBeGreaterThan(890_000)
    expect(ttl).toBeLessThanOrEqual(900_000)
    const local = (url: string) => {
      const parsed = new URL(url)
      expect(parsed.origin).toBe('https://meetings.example.test')
      return `${base}${parsed.pathname}${parsed.search}`
    }
    const whole = await fetch(local(files[0]!.url))
    expect(whole.status).toBe(200)
    expect(whole.headers.get('content-type')).toBe('audio/ogg')
    expect(whole.headers.get('content-length')).toBe(String(audio.length))
    expect(whole.headers.get('content-disposition')).toBe('attachment; filename="audio-1.ogg"')
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(audio)
    const part = await fetch(local(files[0]!.url), { headers: { range: 'bytes=0-3' } })
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe(`bytes 0-3/${audio.length}`)
    expect(await part.text()).toBe('OggS')
    expect(await (await fetch(local(files[1]!.url))).text()).toBe(transcript.toString())

    const tampered = new URL(local(files[0]!.url))
    tampered.searchParams.set('exp', String(Number(tampered.searchParams.get('exp')) + 60))
    expect((await fetch(tampered)).status).toBe(403)
    expect((await fetch(`${base}/v1/files/${crypto.randomUUID()}`)).status).toBe(403)
    offsetMs = 901_000
    expect((await fetch(local(files[0]!.url))).status).toBe(403)
    offsetMs = 0
    await prisma.meeting.update({ where: { id: meetingId }, data: { purgedAt: new Date() } })
    expect((await fetch(local(files[0]!.url))).status).toBe(410)
  })

  it('answers unavailable without a download key', async () => {
    const { meetingId } = await ready()
    downloadKey = undefined
    expect(await call(token('use'), 'getRecording', { meetingId })).toMatchObject(refusal('unavailable'))
  })

  describe('a recording the notes keep (§8.4)', () => {
    const read = (meetingId: string, bearer?: string) =>
      fetch(
        `${base}${meetingRecordingPath(meetingId)}`,
        bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}
      )
    const local = (url: string) => {
      const parsed = new URL(url)
      return `${base}${parsed.pathname}${parsed.search}`
    }

    it('keeps the audio and the transcript for the owner session alone, once ready, and retags both with the kept tag', async () => {
      const { meetingId: id } = await ready()
      expect(await call(token('use', { ses: 'session-2' }), 'keepRecording', { meetingId: id })).toMatchObject(
        refusal('forbidden')
      )
      expect(await call(token('status'), 'keepRecording', { meetingId: id })).toMatchObject(refusal('forbidden'))
      const kept = await call(token('use'), 'keepRecording', { meetingId: id })
      expect(kept.structuredContent).toEqual({ kept: true, files: 1 })
      expect(store.tags.get(`org-1/${id}/audio-1.ogg`)).toBe('ac-cache=live')
      expect(store.tags.get(`org-1/${id}/transcript.json`)).toBe('ac-cache=live')
      expect((await prisma.meeting.findUniqueOrThrow({ where: { id } })).recordingKeptAt).not.toBeNull()
    })

    it('answers kept: false only after the owner and ready checks where no kept tag is configured', async () => {
      await app.shutdown()
      await start(apiConfig({}))
      const { meetingId: id } = await ready()
      expect(await call(token('use', { ses: 'session-2' }), 'keepRecording', { meetingId: id })).toMatchObject(
        refusal('forbidden')
      )
      expect((await call(token('use'), 'keepRecording', { meetingId: id })).structuredContent).toEqual({
        kept: false,
        files: 1
      })
      expect(store.tags.size).toBe(0)
      expect((await prisma.meeting.findUniqueOrThrow({ where: { id } })).recordingKeptAt).toBeNull()
    })

    it('keeps a transcript whose recording failed, and refuses once neither is left', async () => {
      const { meetingId } = await ready()
      const audio = { meetingId, kind: 'audio' as const }
      await prisma.recordingFile.updateMany({ where: audio, data: { state: 'failed' } })
      expect((await call(token('use'), 'keepRecording', { meetingId })).structuredContent).toEqual({
        kept: true,
        files: 0
      })
      const none = MeetingRecordingRead.parse(await (await read(meetingId, token('status'))).json())
      expect(none).toMatchObject({ gone: true, files: [] })
      await prisma.recordingFile.updateMany({ where: { meetingId }, data: { state: 'deleted' } })
      expect(await call(token('use'), 'keepRecording', { meetingId })).toMatchObject(refusal('expired'))
    })

    it('says a recording is being prepared while its upload or the call goes on, and never past retention', async () => {
      const { meetingId } = await ready()
      await prisma.recordingFile.updateMany({ where: { meetingId, kind: 'audio' }, data: { state: 'uploading' } })
      const now = async () => MeetingRecordingRead.parse(await (await read(meetingId, token('status'))).json())
      expect(await now()).toMatchObject({ gone: false, preparing: true, files: [] })
      await prisma.meeting.update({ where: { id: meetingId }, data: { expiresAt: new Date(Date.now() - 1000) } })
      const late = await now()
      expect(late.gone).toBe(true)
      expect(late.preparing).toBeUndefined()
    })

    it('says that a meeting transcribed only has no audio, never that one is being prepared, and keeps its transcript (§7.5)', async () => {
      const { meetingId } = await joined()
      await prisma.meeting.update({ where: { id: meetingId }, data: { record: 'none', audioOn: false } })
      const read = async () =>
        MeetingRecordingRead.parse(
          await (
            await fetch(`${base}${meetingRecordingPath(meetingId)}`, {
              headers: { authorization: `Bearer ${token('status')}` }
            })
          ).json()
        )
      expect(await read()).toMatchObject({ record: 'none', gone: true, partial: false, files: [] })
      expect((await read()).preparing).toBeUndefined()
      store.objects.set(`org-1/${meetingId}/transcript.json`, Buffer.from('{}'))
      await prisma.recordingFile.create({
        data: {
          meetingId,
          kind: 'transcript',
          part: 1,
          objectKey: `org-1/${meetingId}/transcript.json`,
          contentType: 'application/json',
          bytes: 2,
          state: 'ready'
        }
      })
      await prisma.meeting.update({
        where: { id: meetingId },
        data: { admittedAt: new Date(), readyAt: new Date(), transcriptState: 'final' }
      })
      expect((await call(token('use'), 'getRecording', { meetingId })).structuredContent).toMatchObject({
        partial: false,
        files: [{ kind: 'transcript' }]
      })
      expect((await call(token('use'), 'keepRecording', { meetingId })).structuredContent).toEqual({
        kept: true,
        files: 0
      })
    })

    it('serves the kept audio and transcript after the meeting is purged, until the hold is released', async () => {
      const { meetingId } = await ready()
      const files = (await call(token('use'), 'getRecording', { meetingId })).structuredContent!.files as {
        kind: string
        url: string
      }[]
      await call(token('use'), 'keepRecording', { meetingId })
      await prisma.meeting.update({ where: { id: meetingId }, data: { purgedAt: new Date(), expiresAt: new Date() } })
      for (const file of files) expect((await fetch(local(file.url))).status).toBe(200)
      // The agent's own tools still stop with retention.
      expect(await call(token('use'), 'readTranscript', { meetingId })).toMatchObject(refusal('expired'))
      await prisma.meeting.update({ where: { id: meetingId }, data: { recordingKeptAt: null } })
      for (const file of files) expect((await fetch(local(file.url))).status).toBe(410)
    })

    it("answers the meeting's audio with fresh URLs to a status token of its organization alone", async () => {
      const { meetingId, audio } = await ready()
      expect((await read(meetingId)).status).toBe(401)
      expect((await read(meetingId, token('use'))).status).toBe(401)
      expect((await read(meetingId, token('status', { org: 'org-2' }))).status).toBe(404)
      expect((await read(crypto.randomUUID(), token('status'))).status).toBe(404)
      const res = await read(meetingId, token('status', { agt: '00000000-0000-0000-0000-000000000000' }))
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toBe('no-store')
      const body = MeetingRecordingRead.parse(await res.json())
      expect(body).toMatchObject({
        meetingId,
        agentId: AGENT,
        sessionId: 'session-1',
        code: 'abc-defg-hij',
        kept: false,
        partial: true,
        gone: false
      })
      expect(body.files).toHaveLength(1)
      expect(body.files[0]).toMatchObject({ part: 1, contentType: 'audio/ogg', bytes: audio.length })
      expect(Buffer.from(await (await fetch(local(body.files[0]!.url))).arrayBuffer())).toEqual(audio)

      await prisma.meeting.update({ where: { id: meetingId }, data: { expiresAt: new Date(Date.now() - 1000) } })
      const expired = MeetingRecordingRead.parse(await (await read(meetingId, token('status'))).json())
      expect(expired).toMatchObject({ gone: true, files: [] })
      await call(token('use'), 'keepRecording', { meetingId })
      const kept = MeetingRecordingRead.parse(await (await read(meetingId, token('status'))).json())
      expect(kept).toMatchObject({ gone: false, kept: true })
      expect(kept.files).toHaveLength(1)
    })
  })

  it('says where the transcript can be downloaded to a status token alone, readable from the console, until retention or as long as the notes keep it (§8.4)', async () => {
    const { meetingId, transcript } = await ready()
    const read = (id: string, bearer: string) =>
      fetch(`${base}${meetingTranscriptPath(id)}`, { headers: { authorization: `Bearer ${bearer}` } })
    expect((await read(meetingId, token('use'))).status).toBe(401)
    expect((await read(meetingId, token('status', { org: 'org-2' }))).status).toBe(404)
    const res = await read(meetingId, token('status'))
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = MeetingTranscriptRead.parse(await res.json())
    expect(body).toMatchObject({ meetingId, agentId: AGENT, sessionId: 'session-1', gone: false })
    const { pathname, search } = new URL(body.file!.url)
    const file = await fetch(`${base}${pathname}${search}`)
    expect(file.headers.get('access-control-allow-origin')).toBe('*')
    expect(await file.text()).toBe(transcript.toString())
    const now = async () => MeetingTranscriptRead.parse(await (await read(meetingId, token('status'))).json())
    await prisma.meeting.update({ where: { id: meetingId }, data: { expiresAt: new Date(Date.now() - 1000) } })
    const expired = await now()
    expect(expired.gone).toBe(true)
    expect(expired.file).toBeUndefined()
    expect((await fetch(`${base}${pathname}${search}`)).status).toBe(410)
    await call(token('use'), 'keepRecording', { meetingId })
    await prisma.meeting.update({ where: { id: meetingId }, data: { purgedAt: new Date() } })
    expect(await now()).toMatchObject({ gone: false, file: { url: expect.any(String) } })
    // One purged before notes kept transcripts has none left.
    await prisma.recordingFile.updateMany({ where: { meetingId, kind: 'transcript' }, data: { state: 'deleted' } })
    expect((await now()).gone).toBe(true)
  })
})

describe('shared screens (§7.6)', () => {
  const scr = { scr: true }
  async function inCall(
    record: 'audio' | 'screen' | 'none' = 'screen',
    claims: Partial<MeetingSessionTokenClaims> = scr
  ) {
    const runner = await Runner.hello(0)
    const joined = await call(token('join', claims), 'joinMeeting', { url: MEET, record })
    const start = await runner.until('slot/start')
    for (const state of ['signing_in', 'joining', 'in_call']) await runner.state(start.attemptId, state)
    return {
      runner,
      start,
      record: joined.structuredContent!.record,
      meetingId: joined.structuredContent!.meetingId as string
    }
  }
  const said = async (runner: Runner, frame: Record<string, unknown>) => {
    const n = runner.send(frame)
    await runner.until('runner/ack', (f) => f.n >= n)
  }
  const files = (attemptId: string, path: string, init: RequestInit) =>
    fetch(`${base}/v1/runner/attempts/${attemptId}/files/${path}`, {
      ...init,
      headers: { authorization: 'Bearer pod-token', ...init.headers }
    })
  const put = (attemptId: string, kind: string, n: number, body: string) =>
    files(attemptId, `${kind}/parts/${n}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body
    })
  const complete = (attemptId: string, kind: string, body: Record<string, unknown>) =>
    files(attemptId, `${kind}/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
  const turn = (on: boolean, bearer = token('use'), path = MEETING_SESSION_SCREEN_PATH) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ on })
    })
  const row = (id: string) => prisma.meeting.findUniqueOrThrow({ where: { id } })

  it('keeps the audio alone, and refuses videos and the switch, where the token does not allow screens', async () => {
    const { start, meetingId, record } = await inCall('screen', {})
    expect(record).toBe('audio')
    expect(start.record).toBe('audio')
    expect(start.screen).toBeUndefined()
    expect((await put(start.attemptId, 'video-1', 1, 'x')).status).toBe(409)
    expect((await put(start.attemptId, 'video-0', 1, 'x')).status).toBe(404)
    expect((await turn(true)).status).toBe(409)
    const got = (await call(token('use'), 'getMeeting', { meetingId })).structuredContent!
    expect(got).not.toHaveProperty('screens')
  })

  it('takes a video in a meeting that began without audio, and then its silent audio file, which no tool lists (§7.5)', async () => {
    const { runner, start, meetingId } = await inCall('none')
    const { attemptId } = start
    expect(start).toMatchObject({ audio: { on: false, ons: 0 }, screen: { asked: false, ons: 0 } })
    expect(start.notices.screen).toContain('recording shared screens without sound, and transcribing this meeting.')
    await said(runner, { type: 'slot/screen', attemptId, on: true, by: 'chat' })
    expect((await put(attemptId, 'audio', 1, 'silence')).status).toBe(503)
    expect((await put(attemptId, 'video-1', 1, 'x')).status).toBe(200)
    expect((await complete(attemptId, 'video-1', { parts: 1, share: 1, startMs: 0, endMs: 9 })).status).toBe(200)
    expect((await put(attemptId, 'audio', 1, 'silence')).status).toBe(200)
    expect((await complete(attemptId, 'audio', { parts: 1 })).status).toBe(200)
    await prisma.meeting.update({ where: { id: meetingId }, data: { readyAt: new Date() } })
    const got = (await call(token('use'), 'getMeeting', { meetingId })).structuredContent!
    expect(got).toMatchObject({ audio: { on: false }, recording: 'none', screens: { files: 1 } })
    const recording = (await call(token('use'), 'getRecording', { meetingId })).structuredContent as {
      files: unknown[]
    }
    expect(recording.files).toMatchObject([{ kind: 'video' }])
    const page = await fetch(`${base}${meetingRecordingPath(meetingId)}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(MeetingRecordingRead.parse(await page.json())).toMatchObject({
      gone: false,
      audioKept: false,
      files: [{ sound: [] }],
      screens: { files: [{ share: 1 }] }
    })
    const list = await fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(((await list.json()) as { meetings: unknown[] }).meetings).toMatchObject([
      { audioKept: false, screensKept: true }
    ])
    // Deleted, it still says that there was something.
    await prisma.meeting.update({ where: { id: meetingId }, data: { expiresAt: new Date(Date.now() - 1000) } })
    const later = await fetch(`${base}${meetingRecordingPath(meetingId)}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(MeetingRecordingRead.parse(await later.json())).toMatchObject({
      gone: true,
      audioKept: false,
      screensKept: true,
      files: []
    })
  })

  it("stores the runner's switch for audio with the stretches that have sound, and tells the next browser how it stood", async () => {
    const { runner, start, meetingId } = await inCall('audio', {})
    const { attemptId } = start
    const audio = (on: boolean, by: string, at: number, id = attemptId) =>
      said(runner, { type: 'slot/audio/switch', attemptId: id, on, by, at })
    const state = async () => (await call(token('use'), 'getMeeting', { meetingId })).structuredContent!.audio
    await audio(true, 'join', 0)
    expect(await state()).toEqual({ on: true })
    await audio(false, 'voice', 5000)
    expect(await state()).toEqual({ on: false })
    await audio(true, 'agent', 8000)
    await audio(true, 'chat', 9000)
    expect(await row(meetingId)).toMatchObject({ audioOn: true, audioOns: 1 })
    expect((await put(attemptId, 'audio', 1, 'x')).status).toBe(200)
    await said(runner, { type: 'slot/crashed', attemptId, what: 'browser', at: Date.now() })
    const next = await runner.until('slot/start', (f) => f.attemptId !== attemptId)
    expect(next.audio).toEqual({ on: true, ons: 1, tell: true, after: attemptId })
    // A stop the service only hears of now is the next browser's, too.
    for (const s of ['signing_in', 'joining', 'in_call']) await runner.state(next.attemptId, s)
    await audio(true, 'join', 200, next.attemptId)
    await audio(false, 'console', 700, next.attemptId)
    expect(await row(meetingId)).toMatchObject({ audioOn: false, audioOns: 1 })
    const attempts = await prisma.meetingAttempt.findMany({ where: { meetingId }, orderBy: { part: 'asc' } })
    expect(attempts.map((a) => a.audioSpans)).toEqual([
      [{ startMs: 0, endMs: 5000 }, { startMs: 8000 }],
      [{ startMs: 200, endMs: 700 }]
    ])
    // Files say it on the meeting's clock.
    await prisma.recordingFile.updateMany({ where: { meetingId }, data: { state: 'ready', endMs: 20_000 } })
    await prisma.meeting.update({ where: { id: meetingId }, data: { readyAt: new Date() } })
    const got = (await call(token('use'), 'getRecording', { meetingId })).structuredContent as { files: unknown[] }
    expect(got.files).toMatchObject([
      {
        kind: 'audio',
        sound: [
          { startMs: 0, endMs: 5000 },
          { startMs: 8000, endMs: 20_000 }
        ]
      }
    ])
    const list = await fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(((await list.json()) as { meetings: unknown[] }).meetings).toMatchObject([
      { audioOn: false, audioKept: true, screensKept: false }
    ])
  })

  it('uses the switch for audio in every meeting for all four ways, and nobody approves it with a visitor in the call', async () => {
    const { runner, start, meetingId } = await inCall('none', {})
    const { attemptId } = start
    const people = { people: ['Ana'], sharing: [], speaking: [] }
    await said(runner, { type: 'slot/call', attemptId, ...people, outsiders: 'some' })
    for (const by of ['chat', 'voice'])
      for (const on of [true, false]) {
        await said(runner, { type: 'slot/audio/switch', attemptId, on, by, at: 500 })
        expect((await row(meetingId)).audioOn).toBe(on)
      }
    const answer = turn(true, token('use'), MEETING_SESSION_AUDIO_PATH)
    expect(await runner.until('slot/audio/switch')).toEqual({
      type: 'slot/audio/switch',
      attemptId,
      on: true,
      by: 'console'
    })
    await said(runner, { type: 'slot/audio/switch', attemptId, on: true, by: 'console', at: 1000 })
    expect(await (await answer).json()).toEqual({ on: true })
    const asked = call(token('use'), 'turnAudio', { meetingId, on: false, askedAtMs: 9000 })
    expect(await runner.until('slot/audio/switch', (f) => !f.on)).toMatchObject({ by: 'agent', on: false })
    await said(runner, { type: 'slot/audio/switch', attemptId, on: false, by: 'agent', at: 2000 })
    expect((await asked).structuredContent).toEqual({ on: false, changed: true })
  })

  it("stores the runner's switch, turns it off with its browser, and tells the next one what was asked", async () => {
    const { runner, start, meetingId, record } = await inCall()
    expect(record).toBe('screen')
    expect(start).toMatchObject({ record: 'screen', screen: { asked: false, ons: 0 } })
    // The runner picks the line by whether screens are recorded when it posts it.
    expect(start.notices.audio).toBe(
      'I\'m Helper\'s notetaker agent, recording audio and transcribing this meeting. Type "stop recording" to stop recording.'
    )
    expect(start.notices.both).toBe(
      'I\'m Helper\'s notetaker agent, recording audio and shared screens, and transcribing this meeting. Type "stop video" to stop recording screens.'
    )
    await said(runner, { type: 'slot/screen/asked', attemptId: start.attemptId })
    await said(runner, { type: 'slot/screen', attemptId: start.attemptId, on: true, by: 'join' })
    await said(runner, { type: 'slot/screen', attemptId: start.attemptId, on: true, by: 'chat' })
    expect(await row(meetingId)).toMatchObject({ screenOn: true, screenOns: 1, screenAskedAt: expect.any(Date) })
    const list = await fetch(`${base}${MEETING_AGENT_MEETINGS_PATH}`, {
      headers: { authorization: `Bearer ${token('status')}` }
    })
    expect(((await list.json()) as { meetings: unknown[] }).meetings).toMatchObject([
      { record: 'screen', screenOn: true }
    ])
    await said(runner, { type: 'slot/crashed', attemptId: start.attemptId, what: 'browser', at: Date.now() })
    expect((await row(meetingId)).screenOn).toBe(false)
    const next = await runner.until('slot/start', (f) => f.attemptId !== start.attemptId)
    expect(next.screen).toMatchObject({ asked: true, ons: 1, stopped: true })
    // Once the next browser has said so, it is not said again.
    for (const state of ['signing_in', 'joining', 'in_call']) await runner.state(next.attemptId, state)
    const restart = { type: 'slot/screen', attemptId: next.attemptId, on: false, by: 'fault', reason: 'restart' }
    await said(runner, restart)
    expect(await row(meetingId)).toMatchObject({ screenOn: false, screenStopped: false, screenOns: 1 })
    // A late word of the browser that is gone.
    await said(runner, { type: 'slot/screen', attemptId: start.attemptId, on: true, by: 'chat' })
    expect((await row(meetingId)).screenOn).toBe(false)
  })

  it('asks the runner to use the switch for the owner session, and answers how it then stands', async () => {
    const { runner, start } = await inCall('audio')
    expect((await turn(true, token('status'))).status).toBe(401)
    expect((await turn(true, token('use', { ses: 'session-2' }))).status).toBe(409)
    const answer = turn(true)
    expect(await runner.until('slot/screen')).toEqual({
      type: 'slot/screen',
      attemptId: start.attemptId,
      on: true,
      by: 'console'
    })
    await said(runner, { type: 'slot/screen', attemptId: start.attemptId, on: true, by: 'console' })
    expect(await (await answer).json()).toEqual({ on: true })
    // The runner may refuse, as when nobody can be told in the chat; the answer is how the switch stands.
    expect(await (await turn(false)).json()).toEqual({ on: true })
  })

  it('uses the switch for somebody in the call who asked the agent, and never for what was asked before a restart', async () => {
    const { runner, start, meetingId } = await inCall('audio')
    const { attemptId } = start
    await prisma.meetingAttempt.update({ where: { id: attemptId }, data: { clockOffsetMs: 5000 } })
    const use = (on: boolean, askedAtMs: number, bearer = token('use')) =>
      call(bearer, 'turnScreen', { meetingId, on, askedAtMs })
    expect(await use(true, 9000, token('use', { ses: 'session-2' }))).toMatchObject(refusal('forbidden'))
    expect((await use(true, 4000)).structuredContent).toEqual({ on: false, changed: false })
    const answer = use(true, 9000)
    expect(await runner.until('slot/screen')).toEqual({
      type: 'slot/screen',
      attemptId,
      on: true,
      by: 'agent',
      spokenAt: 4000
    })
    await said(runner, { type: 'slot/screen', attemptId, on: true, by: 'agent' })
    expect((await answer).structuredContent).toEqual({ on: true, changed: true })
    expect((await use(true, 9500)).structuredContent).toEqual({ on: true, changed: false })
  })

  it('has no switch in a meeting that may not record shared screens', async () => {
    const { meetingId } = await inCall('audio', {})
    expect(await call(token('use'), 'turnScreen', { meetingId, on: true, askedAtMs: 1 })).toMatchObject(
      refusal('forbidden')
    )
  })

  it('says who is in the call, shares and speaks, only while its browser is in the call and heard from', async () => {
    const { runner, start, meetingId } = await inCall()
    const { attemptId } = start
    const now = async () => (await call(token('use'), 'getMeeting', { meetingId })).structuredContent!.call
    expect(await now()).toBeUndefined()
    const people = { people: ['Ana', 'Bo'], sharing: ['Bo'], speaking: [null] }
    // A runner that says nothing of visitors.
    await said(runner, { type: 'slot/call', attemptId, ...people })
    expect(await now()).toEqual({ ...people, outsiders: 'unknown' })
    await said(runner, { type: 'slot/call', attemptId, ...people, outsiders: 'some' })
    expect(await now()).toEqual({ ...people, outsiders: 'some' })
    await prisma.podSlot.updateMany({ data: { lastSeenAt: new Date(Date.now() - 3600_000) } })
    expect(await now()).toBeUndefined()
    await said(runner, { type: 'slot/crashed', attemptId, what: 'browser', at: Date.now() })
    expect((await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: attemptId } })).callNow).toBeNull()
    expect(await now()).toBeUndefined()
  })

  it('keeps the files from the start: notes saved in the call hold what is stored later (§8.4)', async () => {
    const { runner, start, meetingId } = await inCall()
    const { attemptId } = start
    expect((await call(token('use'), 'keepRecording', { meetingId })).structuredContent).toEqual({
      kept: true,
      files: 0
    })
    expect((await row(meetingId)).recordingKeptAt).not.toBeNull()
    await put(attemptId, 'video-1', 1, 'web')
    await complete(attemptId, 'video-1', { parts: 1, share: 1, startMs: 0, endMs: 1000 })
    await put(attemptId, 'audio', 1, 'OggS')
    expect([...store.tags.keys()]).toEqual([`org-1/${meetingId}/video-1-1.webm`])
    await runner.state(attemptId, 'ended', 'left')
    await complete(attemptId, 'audio', { parts: 1 })
    expect(Object.fromEntries(store.tags)).toEqual({
      [`org-1/${meetingId}/video-1-1.webm`]: 'ac-cache=live',
      [`org-1/${meetingId}/audio-1.ogg`]: 'ac-cache=live'
    })
  })

  it('takes no new video from the moment the meeting goes ready, also one already on its way in', async () => {
    const { start, meetingId } = await inCall()
    let late: Promise<Response> | undefined
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
      late = put(start.attemptId, 'video-1', 1, 'web')
      await new Promise((resolve) => setTimeout(resolve, 300))
      await tx.meeting.update({ where: { id: meetingId }, data: { readyAt: new Date() } })
    })
    expect((await late!).status).toBe(409)
    expect(await prisma.recordingFile.count({ where: { meetingId, kind: 'video' } })).toBe(0)
  })

  it('stores each video with its share, presenter and times, and loses one that is not whole', async () => {
    const { runner, start, meetingId } = await inCall()
    const { attemptId } = start
    await prisma.meetingAttempt.update({ where: { id: attemptId }, data: { clockOffsetMs: 5000 } })
    await said(runner, { type: 'slot/audio/switch', attemptId, on: true, by: 'join', at: 0 })
    await put(attemptId, 'audio', 1, 'OggS')
    await put(attemptId, 'video-1', 1, 'web')
    await put(attemptId, 'video-1', 2, 'm-1')
    expect((await complete(attemptId, 'video-1', { parts: 2 })).status).toBe(400)
    const video = { parts: 2, share: 1, presenter: 'Ada', startMs: 1000, endMs: 61_000 }
    expect((await complete(attemptId, 'video-1', video)).status).toBe(200)
    // An answer that was lost is asked for again, and counted once.
    expect((await complete(attemptId, 'video-1', video)).status).toBe(200)
    await put(attemptId, 'video-2', 1, 'cut')
    await complete(attemptId, 'video-2', { ...video, share: 2 })
    await complete(attemptId, 'audio', { parts: 1 })
    const key = `org-1/${meetingId}/video-1-1.webm`
    expect(await prisma.recordingFile.findMany({ where: { kind: 'video' }, orderBy: { seq: 'asc' } })).toMatchObject([
      { state: 'ready', part: 1, seq: 1, share: 1, presenter: 'Ada', startMs: 6000, endMs: 66_000, objectKey: key },
      { state: 'failed', part: 1, seq: 2, bytes: 0n }
    ])
    expect(store.objects.get(key)!.toString()).toBe('webm-1')
    expect([...store.objects.keys()].sort()).toEqual([`org-1/${meetingId}/audio-1.ogg`, key])
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId } })).toMatchObject({
      screenSeconds: 60,
      screenBytes: 6n
    })
    expect((await call(token('use'), 'getMeeting', { meetingId })).structuredContent).toMatchObject({
      record: 'screen',
      screens: { on: false, files: 1, partial: true }
    })

    await runner.state(attemptId, 'ended', 'alone')
    await prisma.meeting.update({ where: { id: meetingId }, data: { readyAt: new Date(), recordingState: 'ready' } })
    expect((await put(attemptId, 'video-3', 1, 'late')).status).toBe(409)
    const got = (await call(token('use'), 'getRecording', { meetingId })).structuredContent!
    expect(got).toMatchObject({
      partial: false,
      files: [
        { kind: 'audio' },
        { kind: 'video', part: 1, share: 1, presenter: 'Ada', startMs: 6000, endMs: 66_000, contentType: 'video/webm' }
      ]
    })
    const page = MeetingRecordingRead.parse(
      await (
        await fetch(`${base}${meetingRecordingPath(meetingId)}`, {
          headers: { authorization: `Bearer ${token('status')}` }
        })
      ).json()
    )
    expect(page).toMatchObject({
      gone: false,
      partial: false,
      files: [{ part: 1 }],
      screens: { partial: true, files: [{ part: 1, share: 1, presenter: 'Ada', startMs: 6000, endMs: 66_000 }] }
    })
    const url = new URL(page.screens!.files[0]!.url)
    const part = await fetch(`${base}${url.pathname}${url.search}`, { headers: { range: 'bytes=0-3' } })
    expect([part.status, part.headers.get('content-type'), await part.text()]).toEqual([206, 'video/webm', 'webm'])
    expect((await call(token('use'), 'keepRecording', { meetingId })).structuredContent).toEqual({
      kept: true,
      files: 1
    })
    expect(store.tags.get(key)).toBe('ac-cache=live')
  })
})

describe("the call's chat and the live transcript (§8.2, §9.6)", () => {
  const session = { spn: 'Nova', cht: true as const }
  async function inCall(claims: Partial<MeetingSessionTokenClaims> = session) {
    const runner = await Runner.hello(0)
    const joined = await call(token('join', claims), 'joinMeeting', { url: MEET })
    const start = await runner.until('slot/start')
    for (const state of ['signing_in', 'joining', 'in_call']) await runner.state(start.attemptId, state)
    const { attemptId } = start
    const type = async (messageId: string, text: string, fields: Record<string, unknown> = {}) => {
      const n = runner.send({ type: 'slot/chat/message', attemptId, messageId, text, at: 1000, ...fields })
      await runner.until('runner/ack', (f) => f.n >= n)
    }
    return { runner, start, attemptId, type, meetingId: joined.structuredContent!.meetingId as string }
  }
  const segments = async (meetingId: string) =>
    (await call(token('use'), 'readTranscript', { meetingId })).structuredContent!.segments
  const speechEvents = (meetingId: string) => prisma.eventOutbox.count({ where: { meetingId, kind: 'speech' } })
  const transcript = async (meetingId: string) =>
    MeetingTranscriptRead.parse(
      await (
        await fetch(`${base}${meetingTranscriptPath(meetingId)}`, {
          headers: { authorization: `Bearer ${token('status')}` }
        })
      ).json()
    )
  const local = (url: string, after?: number | string) => {
    const { pathname, search } = new URL(url)
    return `${base}${pathname}${search}${after === undefined ? '' : `&after=${after}`}`
  }

  it('keeps what others type, once, with its sender and time, and tells the agent', async () => {
    const { start, attemptId, type, meetingId } = await inCall()
    expect(start.keepChat).toBe(true)
    expect(start.notices.audio).toBe(
      'I\'m Helper\'s notetaker agent, recording audio and transcribing this meeting. Type "stop recording" to stop recording. I also keep this chat. To ask me something, say or type "notetaker" or "Nova" and your question. I answer here in the chat, where everyone can see it.'
    )
    await prisma.meetingAttempt.update({ where: { id: attemptId }, data: { clockOffsetMs: 5000 } })
    await type('msg/1', 'Nova, is it merged?', { sender: 'Ana' })
    await type('msg/1', 'Nova, is it merged?', { sender: 'Ana' })
    await type('msg/2', 'see the link', { at: 2000 })
    expect(await segments(meetingId)).toEqual([
      { seq: 1, startMs: 6000, endMs: 6000, speaker: 'Ana', text: 'Nova, is it merged?', chat: true, mentioned: true },
      { seq: 2, startMs: 7000, endMs: 7000, text: 'see the link', chat: true }
    ])
    // One event stands for both: neither was sent yet.
    expect(await speechEvents(meetingId)).toBe(1)
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })).transcriptState).toBe('live')
  })

  it('keeps a typed command of the switch without telling the agent, and only where the switch is', async () => {
    const { start, type, meetingId } = await inCall({ ...session, scr: true })
    expect(start.notices.both).toContain('Type "stop video" to stop recording screens. I also keep this chat.')
    await type('msg/1', 'Stop video.', { sender: 'Ana' })
    expect(await segments(meetingId)).toMatchObject([{ text: 'Stop video.', chat: true }])
    expect(await speechEvents(meetingId)).toBe(0)
    await type('msg/2', 'how do we stop video?')
    expect(await speechEvents(meetingId)).toBe(1)
  })

  it('keeps no chat of a meeting whose token does not say so, and its joining line promises none', async () => {
    const { start, type, meetingId } = await inCall({ spn: 'Nova' })
    expect(start.keepChat).toBeUndefined()
    expect(start.notices.audio).not.toContain('chat. To ask')
    await type('msg/1', 'Nova, is it merged?')
    expect(await segments(meetingId)).toEqual([])
    expect(await speechEvents(meetingId)).toBe(0)
  })

  it('asks for no chat, and promises none, where the speakers are not read', async () => {
    await app.shutdown()
    await start(apiConfig({ MEETING_SPEAKER_AUDIO: 'false' }))
    const { start: started } = await inCall()
    expect(started.keepChat).toBeUndefined()
    expect(started.notices.audio).not.toContain('I also keep this chat')
  })

  it('serves the transcript as it grows from a read position, until its file is there', async () => {
    const { runner, attemptId, type, meetingId } = await inCall()
    await type('msg/1', 'hello', { sender: 'Ana' })
    await prisma.transcriptSegment.createMany({
      data: [
        { kind: 'missed' as const, speaker: 'Ana' },
        { kind: 'gap' as const, gapReason: 'pod_lost' },
        { kind: 'speech' as const, speaker: 'Bo', text: 'right' },
        { kind: 'chat' as const, speaker: 'Helper', text: 'noted', own: true }
      ].map((row, i) => ({
        meetingId,
        version: 'live' as const,
        seq: i + 2,
        startMs: 2000,
        endMs: 3000,
        createdAt: new Date(),
        ...row
      }))
    })
    const read = await transcript(meetingId)
    expect(read.file).toBeUndefined()
    const page = async (after?: number) => {
      const res = await fetch(local(read.live!.url, after))
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(res.headers.get('cache-control')).toBe('no-store')
      return MeetingLiveRead.parse(await res.json())
    }
    const span = { startMs: 2000, endMs: 3000 }
    expect(await page()).toEqual({
      startedAt: read.startedAt,
      over: false,
      segments: [
        { seq: 1, startMs: 1000, endMs: 1000, speaker: 'Ana', text: 'hello', chat: true },
        { seq: 3, ...span, gap: 'pod_lost' },
        { seq: 4, ...span, speaker: 'Bo', text: 'right' },
        { seq: 5, ...span, speaker: 'Helper', text: 'noted', chat: true, own: true }
      ],
      next: 5
    })
    // Where the bot lost the call for good is told apart here; the agent's tool, whose reasons are a closed set, says that a part is missing.
    await prisma.transcriptSegment.updateMany({ where: { meetingId, kind: 'gap' }, data: { gapReason: 'call_lost' } })
    expect((await page(2)).segments[0]).toEqual({ seq: 3, ...span, gap: 'call_lost' })
    const told = await call(token('use', session), 'readTranscript', { meetingId })
    expect(JSON.stringify(told.structuredContent)).toContain('"gap":"transcription_failed"')
    expect((await page(4)).segments).toHaveLength(1)
    expect(await page(5)).toMatchObject({ segments: [], next: 5 })
    await prisma.transcriptSegment.createMany({
      data: Array.from({ length: MEETING_LIVE_PAGE_MAX }, (_, i) => ({
        meetingId,
        version: 'live' as const,
        kind: 'speech' as const,
        seq: i + 6,
        ...span,
        text: 'x',
        createdAt: new Date()
      }))
    })
    expect(await page()).toMatchObject({ next: MEETING_LIVE_PAGE_MAX + 1 })
    expect((await page(MEETING_LIVE_PAGE_MAX + 1)).segments).toHaveLength(4)
    await runner.state(attemptId, 'ended', 'left')
    expect((await page(5)).over).toBe(true)
    await prisma.recordingFile.create({
      data: {
        meetingId,
        kind: 'transcript',
        part: 1,
        objectKey: `org-1/${meetingId}/transcript.json`,
        contentType: 'application/json',
        bytes: 2,
        state: 'ready'
      }
    })
    const done = await transcript(meetingId)
    expect(done.live).toBeUndefined()
    expect(done.file).toBeDefined()
    // A page that still holds the live URL reads on until it asks again.
    expect((await page(5)).over).toBe(true)
  })

  it('answers a live URL that is expired, changed, for a file or for a deleted meeting so that a page can read it', async () => {
    const { meetingId } = await inCall()
    const { url } = (await transcript(meetingId)).live!
    const status = async (target: string) => {
      const res = await fetch(target)
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      return res.status
    }
    const { search } = new URL(url)
    expect(await status(local(url, 'x'))).toBe(400)
    expect(await status(`${base}${MEETING_LIVE_PATH}/${crypto.randomUUID()}${search}`)).toBe(403)
    // The same signature opens no file.
    expect((await fetch(`${base}/v1/files/${meetingId}${search}`)).status).toBe(403)
    offsetMs = 901_000
    expect(await status(local(url))).toBe(403)
    offsetMs = 0
    downloadKey = undefined
    expect(await status(local(url))).toBe(503)
    downloadKey = DOWNLOAD_KEY
    await prisma.meeting.update({ where: { id: meetingId }, data: { purgedAt: new Date() } })
    expect(await status(local(url))).toBe(410)
  })

  it('offers no live transcript before the bot is in the call', async () => {
    const { meetingId } = await joined()
    const read = await transcript(meetingId)
    expect(read).toMatchObject({ gone: false })
    expect(read.live).toBeUndefined()
  })
})
