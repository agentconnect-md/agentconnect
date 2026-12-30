import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { ServiceToRunner, type ServiceToRunner as Frame } from '@agentconnect.md/protocol'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { apiConfig } from './config.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import type { RunnerIdentity } from '../src/k8s/token-review.js'
import { ticketHash } from '../src/idp/tickets.js'
import type { AudioChunk, MissedAudio } from '../src/runner/hub.js'
import { joinTries } from '../src/meetings/meetings.js'
import { GUEST_TRIES, JOIN_RETRY_WAIT_MS, SIGN_IN_GAP_MS } from '../src/meetings/state.js'
import { prisma } from './setup.db.js'

const POD = { podName: 'meeting-pod-1', podUid: 'uid-1' }
const slotToken = (slot: number) => `pod-1-slot-${slot}`
const config = apiConfig()

let app: MeetingServiceApp
let base: string
let podId: string
let store: ReturnType<typeof memoryObjectStore>
let chunks: AudioChunk[]
let missed: MissedAudio[]
const tokens: Record<string, RunnerIdentity> = {
  'pod-1-slot-0': { ...POD, slot: 0 },
  'pod-1-slot-1': { ...POD, slot: 1 },
  'warm-token': { podName: 'warm-pod', podUid: 'uid-9', slot: 0 }
}

class Runner {
  readonly frames: Frame[] = []
  closed?: number
  private waiters: (() => void)[] = []
  private n = 0
  constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.frames.push(ServiceToRunner.parse(JSON.parse(String(data))))
      for (const wake of this.waiters.splice(0)) wake()
    })
    ws.on('close', (code) => {
      this.closed = code
      for (const wake of this.waiters.splice(0)) wake()
    })
  }
  static async open(token: string): Promise<Runner> {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/runner/ws`, {
      headers: { authorization: `Bearer ${token}` }
    })
    const runner = new Runner(ws)
    await new Promise((resolve, reject) => {
      ws.once('open', resolve)
      ws.once('error', reject)
    })
    return runner
  }
  send(frame: Record<string, unknown>, numbered = true): number {
    const n = numbered ? ++this.n : 0
    this.ws.send(JSON.stringify(numbered ? { ...frame, n } : frame))
    return n
  }
  async until<T extends Frame['type']>(type: T, match: (f: Extract<Frame, { type: T }>) => boolean = () => true) {
    for (;;) {
      const found = this.frames.find((f) => f.type === type && match(f as Extract<Frame, { type: T }>))
      if (found) return found as Extract<Frame, { type: T }>
      if (this.closed !== undefined) throw new Error(`closed ${this.closed} waiting for ${type}`)
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }
  async acked(n: number): Promise<void> {
    await this.until('runner/ack', (f) => f.n >= n)
  }
  async closedWith(): Promise<number> {
    while (this.closed === undefined) await new Promise<void>((resolve) => this.waiters.push(resolve))
    return this.closed
  }
}

async function hello(token = slotToken(0), slot = 0, attempt?: { attemptId: string; state: string }): Promise<Runner> {
  const runner = await Runner.open(token)
  runner.send(
    {
      type: 'runner/hello',
      podName: tokens[token]!.podName,
      podIp: '192.0.2.7',
      nodeName: 'node-a',
      slot,
      slots: 2,
      version: 'test',
      ...(attempt ? { attempt } : {})
    },
    false
  )
  await runner.until('runner/ack')
  return runner
}

const request = (session = 'session-1', url = 'https://meet.google.com/abc-defg-hij', joinMode?: 'anonymous') => ({
  ...(joinMode ? { joinMode } : {}),
  orgId: 'org-1',
  agentId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
  sessionId: session,
  requesterUserId: 'user-1',
  agentName: 'Helper',
  routeTicket: 'amrt1.x.y',
  url
})
const join = (...args: Parameters<typeof request>) => app.meetings.join(request(...args))

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (ok(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('condition never held')
}

beforeEach(async () => {
  await prisma.botAccount.create({
    data: { email: 'notetaker@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
  })
  podId = (
    await prisma.pod.create({ data: { claimName: 'claim-1', podName: POD.podName, state: 'starting', slots: 2 } })
  ).id
  await prisma.idpTlsKey.create({ data: { spki: 'c3BraQ==' } })
  store = memoryObjectStore()
  chunks = []
  missed = []
  app = await buildApp({
    config,
    prisma,
    review: async (token) => {
      if (token === 'outage-token') throw new Error('the API server is unreachable')
      return tokens[token] ?? null
    },
    objectStore: store,
    audio: { accept: async (chunk) => void chunks.push(chunk), missed: async (audio) => void missed.push(audio) }
  })
  await app.http.listen({ host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${(app.http.server.address() as AddressInfo).port}`
})

afterEach(async () => {
  await app.shutdown()
})

describe('the runner connection (§9.4)', () => {
  it('closes an unauthenticated runner with 4401 and an unclaimed pod with 4409', async () => {
    expect(await (await Runner.open('nope')).closedWith()).toBe(4401)
    const warm = await Runner.open('warm-token')
    warm.send(
      { type: 'runner/hello', podName: 'warm-pod', podIp: '192.0.2.9', nodeName: 'n', slot: 0, version: 't' },
      false
    )
    expect(await warm.closedWith()).toBe(4409)
  })

  it('refuses with 4401 a runner whose token names another slot of the pod', async () => {
    const sibling = await Runner.open(slotToken(1))
    sibling.send(
      { type: 'runner/hello', podName: POD.podName, podIp: '192.0.2.7', nodeName: 'n', slot: 0, version: 't' },
      false
    )
    expect(await sibling.closedWith()).toBe(4401)
    expect(await prisma.podSlot.count({ where: { podId } })).toBe(0)
  })

  it('closes with 4422 on a numbered frame that skips one, acknowledging nothing past the gap', async () => {
    const runner = await hello(slotToken(0), 0)
    runner.ws.send(
      JSON.stringify({
        type: 'slot/chat/result',
        n: 2,
        attemptId: crypto.randomUUID(),
        chatId: crypto.randomUUID(),
        ok: true
      })
    )
    expect(await runner.closedWith()).toBe(4422)
    const row = await prisma.podSlot.findUniqueOrThrow({ where: { podId_slot: { podId, slot: 0 } } })
    expect(row.runnerAck).toBe(0n)
  })

  it('asks a runner to dial again, and an upload to retry, when the token review itself fails', async () => {
    expect(await (await Runner.open('outage-token')).closedWith()).toBe(1013)
    const put = await fetch(`${base}/v1/runner/attempts/${crypto.randomUUID()}/files/audio/parts/1`, {
      method: 'PUT',
      headers: { authorization: 'Bearer outage-token', 'content-type': 'application/octet-stream' },
      body: Buffer.from('x')
    })
    expect(put.status).toBe(503)
  })

  it('records the slot, readies the pod once every slot connected, and acknowledges', async () => {
    await hello(slotToken(0), 0)
    expect((await prisma.pod.findUnique({ where: { id: podId } }))!.state).toBe('starting')
    await hello(slotToken(1), 1)
    const pod = await prisma.pod.findUnique({ where: { id: podId } })
    expect(pod).toMatchObject({ state: 'ready', podUid: 'uid-1', podIp: '192.0.2.7', nodeName: 'node-a' })
  })
})

describe('a meeting through its runner', () => {
  async function placed() {
    const runners = [await hello(slotToken(0), 0), await hello(slotToken(1), 1)]
    const answer = await join()
    if (!answer.ok) throw new Error(answer.code)
    const start = await runners[0]!.until('slot/start')
    return { runner: runners[0]!, other: runners[1]!, meeting: answer.meeting, start }
  }

  it('starts the slot with a one-time ticket, the pinned IdP keys and the joining line', async () => {
    const { start, meeting } = await placed()
    expect(start).toMatchObject({
      meetingUrl: 'https://meet.google.com/abc-defg-hij',
      account: { email: 'notetaker@bots.example.test' },
      idpUrl: 'https://meeting-idp.example.test',
      idpSpki: ['c3BraQ=='],
      notices: {
        audio:
          'I\'m Helper\'s notetaker agent, recording audio and transcribing this meeting. Type "stop recording" to stop recording.'
      },
      part: 1,
      clockOffsetMs: 0
    })
    expect(start.limits).toMatchObject({
      aloneLeaveMs: 120_000,
      silenceLeaveMs: 600_000,
      chunkMs: 10_000,
      utteranceSilenceMs: 1500,
      utteranceMaxMs: 30_000
    })
    const ticket = await prisma.signInTicket.findFirst({ where: { attemptId: start.attemptId } })
    expect(ticket).toMatchObject({ podIp: '192.0.2.7', consumedAt: null })
    expect(meeting.state).toBe('joining')
  })

  it('says in the joining line how to ask, where questions can be answered (§8.5)', async () => {
    const [runner] = [await hello(slotToken(0), 0), await hello(slotToken(1), 1)]
    const answer = await app.meetings.join({ ...request(), agentName: 'test-cloud-4', spokenName: 'test-cloud-4' })
    expect(answer.ok).toBe(true)
    expect((await runner.until('slot/start')).notices.audio).toBe(
      'I\'m test-cloud-4\'s notetaker agent, recording audio and transcribing this meeting. Type "stop recording" to stop recording. To ask me something, say "notetaker" or "test-cloud-4" and your question. I answer here in the chat, where everyone can see it.'
    )
  })

  it('says in the joining line that no audio is kept, and how to ask all the same (§7.5)', async () => {
    const [runner] = [await hello(slotToken(0), 0), await hello(slotToken(1), 1)]
    await app.meetings.join({ ...request(), spokenName: 'Nova', agentName: 'Nova', record: 'none' })
    const start = await runner.until('slot/start')
    expect(start.audio).toEqual({ on: false, ons: 0 })
    expect(start.notices.none).toMatch(
      /^I'm Nova's notetaker agent, transcribing this meeting\. I'm not recording audio or video\. To ask me something, say /
    )
  })

  it('starts an anonymous join as a guest: no account, no ticket, no IdP (§9.4)', async () => {
    const [runner] = [await hello(slotToken(0), 0), await hello(slotToken(1), 1)]
    await prisma.botAccount.updateMany({ data: { state: 'unhealthy' } })
    const answer = await join('session-1', 'https://meet.google.com/abc-defg-hij', 'anonymous')
    if (!answer.ok) throw new Error(answer.code)
    expect(answer.meeting.joinMode).toBe('anonymous')
    const start = await runner.until('slot/start')
    expect(start.account).toBeUndefined()
    expect(start.ticket).toBeUndefined()
    expect(start.idpUrl).toBeUndefined()
    expect(start.audio).toEqual({ on: true, ons: 0 })
    expect(await prisma.meetingAttempt.findUnique({ where: { id: start.attemptId } })).toMatchObject({
      accountId: null
    })
    expect(await prisma.signInTicket.count()).toBe(0)
    // Google refuses the guest each time: a fresh browser after the wait, three in all, then the refusal (§12.8).
    let current = start
    for (let tryNo = 1; tryNo <= GUEST_TRIES; tryNo++) {
      await runner.acked(
        runner.send({ type: 'slot/state', attemptId: current.attemptId, state: 'joining', at: Date.now() })
      )
      await runner.acked(
        runner.send({
          type: 'slot/state',
          attemptId: current.attemptId,
          state: 'failed',
          reason: 'refused',
          at: Date.now()
        })
      )
      if (tryNo === GUEST_TRIES) break
      const prior = current.attemptId
      current = await runner.until('slot/start', (f) => f.attemptId !== prior && f.part === tryNo + 1)
      expect(current.account).toBeUndefined()
      expect(current.waitMs).toBeGreaterThan(JOIN_RETRY_WAIT_MS - 5000)
      expect(current.waitMs).toBeLessThanOrEqual(JOIN_RETRY_WAIT_MS)
      expect(await app.meetings.get(answer.meeting.id)).toMatchObject({ state: 'joining' })
    }
    const failed = await prisma.meeting.findUniqueOrThrow({ where: { id: answer.meeting.id } })
    expect(failed).toMatchObject({ state: 'failed', reason: 'refused' })
    expect((await joinTries(prisma, [answer.meeting.id])).get(answer.meeting.id)).toBe(GUEST_TRIES)
  })

  it('gives a guest one fresh browser for a browser that died before admission, then fails with that reason', async () => {
    const [runner] = [await hello(slotToken(0), 0), await hello(slotToken(1), 1)]
    const answer = await join('session-1', 'https://meet.google.com/abc-defg-hij', 'anonymous')
    if (!answer.ok) throw new Error(answer.code)
    const start = await runner!.until('slot/start')
    await runner!.acked(
      runner!.send({ type: 'slot/state', attemptId: start.attemptId, state: 'waiting', at: Date.now() })
    )
    await runner!.acked(
      runner!.send({ type: 'slot/crashed', attemptId: start.attemptId, what: 'browser', at: Date.now() })
    )
    const second = await runner!.until('slot/start', (f) => f.attemptId !== start.attemptId)
    // The meeting leaves the waiting room until the new browser knocks.
    expect(await app.meetings.get(answer.meeting.id)).toMatchObject({ state: 'joining', restarts: 0 })
    await runner!.acked(
      runner!.send({ type: 'slot/crashed', attemptId: second.attemptId, what: 'browser', at: Date.now() })
    )
    expect(await app.meetings.get(answer.meeting.id)).toMatchObject({ state: 'failed', reason: 'browser_crashed' })
  })

  it('answers a second join: the same meeting to the owner, already_joined to another session, busy once both slots are taken', async () => {
    const { meeting } = await placed()
    expect(await join()).toMatchObject({ ok: true, created: false, meeting: { id: meeting.id } })
    expect(await join('session-2')).toEqual({ ok: false, code: 'already_joined' })
    expect(await join('session-2', 'https://meet.google.com/xyz-abcd-efg')).toMatchObject({ ok: true, created: true })
    expect(await join('session-3', 'https://meet.google.com/qrs-tuvw-xyz')).toEqual({ ok: false, code: 'busy' })
    expect(await join('session-2', 'https://example.test/abc-defg-hij')).toEqual({ ok: false, code: 'invalid_url' })
  })

  it('tells a runner to drop an attempt that ran out its 15 seconds before it reported', async () => {
    const { runner, start, meeting } = await placed()
    expect(await app.meetings.expireAssigned(new Date(Date.now() + 1000))).toBe(1)
    runner.send({ type: 'slot/state', attemptId: start.attemptId, state: 'signing_in', at: Date.now() })
    expect(await runner.until('slot/leave')).toMatchObject({ attemptId: start.attemptId, reason: 'stale' })
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'failed', reason: 'pod_lost' })
  })

  it('moves the meeting with the runner, stores observations and audio once, and ends it with usage and events', async () => {
    const { runner, start, meeting } = await placed()
    const attemptId = start.attemptId
    for (const state of ['signing_in', 'joining', 'waiting', 'in_call'] as const)
      runner.send({
        type: 'slot/state',
        attemptId,
        state,
        at: Date.now(),
        ...(state === 'in_call' ? { egressIp: '203.0.113.5' } : {})
      })
    const observed = runner.send({
      type: 'slot/observation',
      attemptId,
      at: Date.now(),
      count: 3,
      participants: ['Ada', 'Grace', 'AgentConnect Notetaker'],
      levelDb: -20
    })
    await runner.acked(observed)
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'in_call' })
    const audio = Buffer.from('OggS-chunk')
    const header = runner.send({
      type: 'slot/audio',
      attemptId,
      seq: 0,
      startMs: 0,
      durationMs: 10_000,
      bytes: audio.length
    })
    runner.ws.send(audio)
    await runner.acked(header)
    // A resent frame is acknowledged again and not stored twice.
    runner.ws.send(
      JSON.stringify({
        type: 'slot/audio',
        n: header,
        attemptId,
        seq: 0,
        startMs: 0,
        durationMs: 10_000,
        bytes: audio.length
      })
    )
    runner.ws.send(audio)
    // One speaker's utterance carries the name, and audio dropped during an outage only its place.
    const named = runner.send({
      type: 'slot/audio',
      attemptId,
      seq: 1,
      startMs: 12_000,
      durationMs: 3_000,
      bytes: audio.length,
      source: 'speaker',
      speaker: { name: 'Ada', by: 'meet' }
    })
    runner.ws.send(audio)
    await runner.acked(named)
    const dropped = runner.send({
      type: 'slot/missed',
      attemptId,
      seq: 2,
      startMs: 20_000,
      durationMs: 4_000,
      source: 'speaker',
      speaker: { name: 'Grace', by: 'captions' }
    })
    await runner.acked(dropped)
    const ended = runner.send({ type: 'slot/state', attemptId, state: 'ended', reason: 'alone', at: Date.now() })
    await runner.acked(ended)
    expect(chunks).toHaveLength(2)
    // A header without a source, from an older runner, reads as the mixed audio.
    expect(chunks[0]).toMatchObject({ seq: 0, meetingId: meeting.id, data: audio, source: 'mixed' })
    expect(chunks[0]!.speaker).toBeUndefined()
    expect(chunks[1]).toMatchObject({
      seq: 1,
      startMs: 12_000,
      source: 'speaker',
      speaker: { name: 'Ada', by: 'meet' }
    })
    expect(missed).toEqual([
      expect.objectContaining({
        seq: 2,
        startMs: 20_000,
        durationMs: 4_000,
        speaker: { name: 'Grace', by: 'captions' }
      })
    ])
    const row = await app.meetings.get(meeting.id)
    expect(row).toMatchObject({ state: 'ended', reason: 'alone' })
    expect(row!.admittedAt).not.toBeNull()
    expect(row!.expiresAt!.getTime() - row!.endedAt!.getTime()).toBe(7 * 86_400_000)
    expect((await prisma.eventOutbox.findMany({ orderBy: { seq: 'asc' } })).map((e) => [e.seq, e.kind])).toEqual([
      [1, 'admitted'],
      [2, 'ended']
    ])
    expect((await prisma.meetingParticipant.findMany()).map((p) => p.name).sort()).toEqual([
      'Ada',
      'AgentConnect Notetaker',
      'Grace'
    ])
    expect(await prisma.meetingUsage.findUnique({ where: { meetingId: meeting.id } })).toMatchObject({ orgId: 'org-1' })
    expect((await prisma.meetingAttempt.findUnique({ where: { id: attemptId } }))!.egressIp).toBe('203.0.113.5')
  })

  it("catches up a leave whose kick was lost on the runner's next heartbeat", async () => {
    const { runner, start } = await placed()
    await prisma.meetingAttempt.update({ where: { id: start.attemptId }, data: { leaveReason: 'operator_ended' } })
    runner.send({ type: 'runner/heartbeat', attemptId: start.attemptId, state: 'signing_in' }, false)
    expect(await runner.until('slot/leave')).toMatchObject({ attemptId: start.attemptId, reason: 'operator_ended' })
  })

  it('tells the runner to leave, and a leave before admission ends the meeting as left', async () => {
    const { runner, start, meeting } = await placed()
    await app.meetings.leave(meeting.id, 'left')
    expect(await runner.until('slot/leave')).toMatchObject({ attemptId: start.attemptId, reason: 'left' })
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: start.attemptId, state: 'failed', reason: 'left', at: Date.now() })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'ended', reason: 'left' })
  })

  it('restarts a crashed browser in place as the next part, with a gap, and fails after the limit', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: start.attemptId, state: 'in_call', at: Date.now() })
    )
    await runner.acked(
      runner.send({ type: 'slot/crashed', attemptId: start.attemptId, what: 'browser', at: Date.now() })
    )
    const second = await runner.until('slot/start', (f) => f.attemptId !== start.attemptId)
    expect(second.part).toBe(2)
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'rejoining', restarts: 1 })
    // The meeting's clock started a minute ago, so the rejoin's audio lands a minute in.
    await prisma.meeting.update({ where: { id: meeting.id }, data: { admittedAt: new Date(Date.now() - 60_000) } })
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: second.attemptId, state: 'in_call', at: Date.now() })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'in_call' })
    const offset = (await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: second.attemptId } })).clockOffsetMs
    expect(offset).toBeGreaterThanOrEqual(60_000)
    const audio = Buffer.from('OggS-after-rejoin')
    const header = runner.send({
      type: 'slot/audio',
      attemptId: second.attemptId,
      seq: 0,
      startMs: 2_000,
      durationMs: 10_000,
      bytes: audio.length
    })
    runner.ws.send(audio)
    await runner.acked(header)
    expect(chunks.at(-1)).toMatchObject({ attemptId: second.attemptId, startMs: offset + 2_000 })
    expect(await prisma.transcriptSegment.findMany()).toEqual([
      expect.objectContaining({ kind: 'gap', gapReason: 'browser_restarted', endMs: offset })
    ])
    expect((await prisma.eventOutbox.findMany()).map((e) => e.kind)).toEqual(['admitted'])
  })

  it('starts two sign-ins of one account 15 seconds apart, and the first at once (§12.3)', async () => {
    const { other, start } = await placed()
    expect(start.waitMs).toBeUndefined()
    const second = await join('session-2', 'https://meet.google.com/xyz-abcd-efg')
    if (!second.ok) throw new Error(second.code)
    const next = await other.until('slot/start')
    expect(next.account).toEqual(start.account)
    expect(next.waitMs).toBeGreaterThan(SIGN_IN_GAP_MS - 5000)
    expect(next.waitMs).toBeLessThanOrEqual(SIGN_IN_GAP_MS)
    const ticket = await prisma.signInTicket.findFirstOrThrow({ where: { attemptId: next.attemptId } })
    expect(ticket.expiresAt.getTime() - ticket.createdAt.getTime()).toBeGreaterThanOrEqual(
      next.waitMs! + config.MEETING_TICKET_TTL_SEC * 1000 - 1000
    )
  })

  it('signs in again in a fresh browser with a fresh ticket after the wait, and marks the account only when that fails too', async () => {
    await prisma.botAccount.create({
      data: { email: 'second@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
    })
    const { runner, start, meeting } = await placed()
    const fail = (attemptId: string, reason: string) =>
      runner.acked(runner.send({ type: 'slot/state', attemptId, state: 'failed', reason, at: Date.now() }))
    const firstEmail = start.account!.email
    await fail(start.attemptId, 'sign_in_failed')
    const again = await runner.until('slot/start', (f) => f.attemptId !== start.attemptId)
    expect(again.account!.email).toBe(firstEmail)
    expect(again.ticket).not.toBe(start.ticket)
    expect(again.waitMs).toBeGreaterThan(JOIN_RETRY_WAIT_MS - 5000)
    // The ticket's lifetime counts from when the browser starts, after the wait, however short the lifetime.
    const ticket = await prisma.signInTicket.findFirstOrThrow({ where: { attemptId: again.attemptId } })
    expect(ticket.expiresAt.getTime() - ticket.createdAt.getTime()).toBeGreaterThanOrEqual(
      again.waitMs! + config.MEETING_TICKET_TTL_SEC * 1000 - 1000
    )
    expect((await prisma.botAccount.findUnique({ where: { email: firstEmail } }))!.state).toBe('healthy')
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'joining' })
    // The second try of the same account fails its sign-in too: now it is marked, and the next account starts at once.
    await fail(again.attemptId, 'sign_in_failed')
    const next = await runner.until(
      'slot/start',
      (f) => f.attemptId !== start.attemptId && f.attemptId !== again.attemptId
    )
    expect(next.account!.email).not.toBe(firstEmail)
    expect(next.waitMs).toBeUndefined()
    expect((await prisma.botAccount.findUnique({ where: { email: firstEmail } }))!.state).toBe('unhealthy')
    // The next account gets its own two tries.
    await fail(next.attemptId, 'sign_in_failed')
    const nextAgain = await runner.until('slot/start', (f) => f.part === 4)
    expect(nextAgain.account!.email).toBe(next.account!.email)
    await fail(nextAgain.attemptId, 'sign_in_failed')
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'failed', reason: 'no_account' })
    expect(await prisma.signInTicket.count({ where: { attempt: { meetingId: meeting.id } } })).toBe(4)
    expect(await join('session-3', 'https://meet.google.com/xyz-abcd-efg')).toEqual({ ok: false, code: 'no_account' })
  })

  it('fails with the true reason, the account still healthy, when the second try fails for something other than its sign-in', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({
        type: 'slot/state',
        attemptId: start.attemptId,
        state: 'failed',
        reason: 'signed_out',
        at: Date.now()
      })
    )
    const again = await runner.until('slot/start', (f) => f.attemptId !== start.attemptId)
    await runner.acked(
      runner.send({
        type: 'slot/state',
        attemptId: again.attemptId,
        state: 'failed',
        reason: 'network_error',
        at: Date.now()
      })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'failed', reason: 'network_error' })
    expect((await prisma.botAccount.findFirstOrThrow()).state).toBe('healthy')
    expect((await joinTries(prisma, [meeting.id])).get(meeting.id)).toBe(2)
  })

  it.each([
    { lobby: true, reason: 'waiting_timeout' },
    { lobby: false, reason: 'signed_out' }
  ])('fails as $reason when Google signs the bot out, its waiting room seen: $lobby', async ({ lobby, reason }) => {
    const { runner, start, meeting } = await placed()
    const report = async (attemptId: string, state: 'joining' | 'waiting' | 'failed') =>
      await runner.acked(
        runner.send({
          type: 'slot/state',
          attemptId,
          state,
          ...(state === 'failed' ? { reason: 'signed_out' } : {}),
          at: Date.now()
        })
      )
    await report(start.attemptId, 'joining')
    if (lobby) await report(start.attemptId, 'waiting')
    // On the account page the runner is joining again before it gives up.
    if (lobby) await report(start.attemptId, 'joining')
    await report(start.attemptId, 'failed')
    const again = await runner.until('slot/start', (f) => f.attemptId !== start.attemptId)
    await report(again.attemptId, 'failed')
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'failed', reason })
    // The attempt keeps what its runner saw, no third browser knocks, and the account stays healthy.
    const attempts = await prisma.meetingAttempt.findMany({ where: { meetingId: meeting.id } })
    expect(attempts.map((attempt) => attempt.reason)).toEqual(['signed_out', 'signed_out'])
    expect((await prisma.botAccount.findFirstOrThrow()).state).toBe('healthy')
  })

  it('stops at once and marks the account when Google asks it for more than its sign-in', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({
        type: 'slot/state',
        attemptId: start.attemptId,
        state: 'failed',
        reason: 'account_challenged',
        at: Date.now()
      })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'failed', reason: 'account_challenged' })
    expect(await prisma.botAccount.findFirstOrThrow()).toMatchObject({
      state: 'unhealthy',
      unhealthyReason: 'account_challenged'
    })
    expect(await prisma.meetingAttempt.count({ where: { meetingId: meeting.id } })).toBe(1)
  })

  it('never tries again a join the host denied, or one that waited out the waiting room', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: start.attemptId, state: 'failed', reason: 'denied', at: Date.now() })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'failed', reason: 'denied' })
    expect(await prisma.meetingAttempt.count({ where: { meetingId: meeting.id } })).toBe(1)
  })

  it('ends a join asked to leave while its next try waits, through the runner holding that try', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({
        type: 'slot/state',
        attemptId: start.attemptId,
        state: 'failed',
        reason: 'signed_out',
        at: Date.now()
      })
    )
    const again = await runner.until('slot/start', (f) => f.attemptId !== start.attemptId)
    await runner.acked(
      runner.send({
        type: 'slot/state',
        attemptId: again.attemptId,
        state: 'signing_in',
        step: 'browser',
        at: Date.now()
      })
    )
    await app.meetings.leave(meeting.id, 'left')
    expect(await runner.until('slot/leave')).toMatchObject({ attemptId: again.attemptId, reason: 'left' })
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: again.attemptId, state: 'ended', reason: 'left', at: Date.now() })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'ended', reason: 'left' })
  })

  it('gives the slot holding a signed-in attempt two more tickets when Google asks again, and no more (§12.3)', async () => {
    const { runner, other, start } = await placed()
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: start.attemptId, state: 'joining', at: Date.now() })
    )
    // A sibling slot asking for this slot's attempt is acknowledged and given nothing.
    await other.acked(other.send({ type: 'slot/reauth', attemptId: start.attemptId, at: Date.now() }))
    expect(other.frames.some((f) => f.type === 'slot/ticket')).toBe(false)
    await runner.acked(runner.send({ type: 'slot/reauth', attemptId: start.attemptId, at: Date.now() }))
    const second = await runner.until('slot/ticket')
    expect(second.attemptId).toBe(start.attemptId)
    expect(second.ticket).toMatch(/^[\w-]{43}$/)
    const tickets = await prisma.signInTicket.findMany({
      where: { attemptId: start.attemptId },
      orderBy: { createdAt: 'asc' }
    })
    expect(tickets).toHaveLength(2)
    expect(tickets[1]).toMatchObject({ podIp: '192.0.2.7', consumedAt: null })
    expect(Buffer.from(tickets[1]!.tokenHash)).toEqual(Buffer.from(ticketHash(second.ticket!)))
    await prisma.signInTicket.updateMany({ where: { attemptId: start.attemptId }, data: { consumedAt: new Date() } })
    await runner.acked(runner.send({ type: 'slot/reauth', attemptId: start.attemptId, at: Date.now() }))
    const third = await runner.until('slot/ticket', (f) => f.ticket !== undefined && f.ticket !== second.ticket)
    expect(third.attemptId).toBe(start.attemptId)
    expect(await prisma.signInTicket.count({ where: { attemptId: start.attemptId } })).toBe(3)
    await runner.acked(runner.send({ type: 'slot/reauth', attemptId: start.attemptId, at: Date.now() }))
    const fourth = await runner.until('slot/ticket', (f) => f.ticket === undefined)
    expect(fourth).toEqual({ type: 'slot/ticket', attemptId: start.attemptId })
    expect(await prisma.signInTicket.count({ where: { attemptId: start.attemptId } })).toBe(3)
  })

  it('gives no ticket for an attempt that already ended', async () => {
    const { runner, start } = await placed()
    await runner.acked(
      runner.send({
        type: 'slot/state',
        attemptId: start.attemptId,
        state: 'failed',
        reason: 'join_timeout',
        at: Date.now()
      })
    )
    await runner.acked(runner.send({ type: 'slot/reauth', attemptId: start.attemptId, at: Date.now() }))
    expect(await runner.until('slot/ticket')).toEqual({ type: 'slot/ticket', attemptId: start.attemptId })
    expect(await prisma.signInTicket.count({ where: { attemptId: start.attemptId } })).toBe(1)
  })

  it("ignores, but acknowledges, a sibling slot's frames about this slot's attempt", async () => {
    const { other, start, meeting } = await placed()
    await other.acked(other.send({ type: 'slot/crashed', attemptId: start.attemptId, what: 'browser', at: Date.now() }))
    await other.acked(
      other.send({ type: 'slot/state', attemptId: start.attemptId, state: 'failed', reason: 'refused', at: Date.now() })
    )
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'joining' })
    expect(await prisma.meetingAttempt.findUnique({ where: { id: start.attemptId } })).toMatchObject({
      state: 'assigned'
    })
  })

  it('treats a live attempt a reconnecting runner does not name as a crash (§5.4)', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({ type: 'slot/state', attemptId: start.attemptId, state: 'in_call', at: Date.now() })
    )
    runner.ws.close()
    const again = await hello(slotToken(0), 0)
    const restarted = await again.until('slot/start', (f) => f.attemptId !== start.attemptId)
    expect(restarted.part).toBe(2)
    expect(await app.meetings.get(meeting.id)).toMatchObject({ state: 'rejoining' })
  })

  it('takes no audio of an attempt before its runner said that something is recorded (§7.5)', async () => {
    const { runner, start, meeting } = await placed()
    const put = () =>
      fetch(`${base}/v1/runner/attempts/${start.attemptId}/files/audio/parts/1`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${slotToken(0)}`, 'content-type': 'application/octet-stream' },
        body: 'one'
      })
    expect((await put()).status).toBe(503)
    expect(await prisma.recordingFile.count()).toBe(0)
    expect(store.objects.size).toBe(0)
    await runner.acked(
      runner.send({ type: 'slot/audio/switch', attemptId: start.attemptId, on: true, by: 'join', at: 0 })
    )
    expect((await put()).status).toBe(200)
    expect((await app.meetings.get(meeting.id))?.recordingState).toBe('recording')
  })

  it('joins uploaded parts into one recording, partial when a part is missing', async () => {
    const { runner, start, meeting } = await placed()
    await runner.acked(
      runner.send({ type: 'slot/audio/switch', attemptId: start.attemptId, on: true, by: 'join', at: 0 })
    )
    const put = (n: number, body: string) =>
      fetch(`${base}/v1/runner/attempts/${start.attemptId}/files/audio/parts/${n}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${slotToken(0)}`, 'content-type': 'application/octet-stream' },
        body
      })
    expect((await put(1, 'one-')).status).toBe(200)
    expect((await put(2, 'two')).status).toBe(200)
    expect((await put(2, 'TWO')).status).toBe(200)
    const stranger = await fetch(`${base}/v1/runner/attempts/${start.attemptId}/files/audio/parts/3`, {
      method: 'PUT',
      headers: { authorization: 'Bearer warm-token', 'content-type': 'application/octet-stream' },
      body: 'x'
    })
    expect(stranger.status).toBe(403)
    const sibling = await fetch(`${base}/v1/runner/attempts/${start.attemptId}/files/audio/parts/3`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${slotToken(1)}`, 'content-type': 'application/octet-stream' },
      body: 'x'
    })
    expect(sibling.status).toBe(403)
    const complete = await fetch(`${base}/v1/runner/attempts/${start.attemptId}/files/audio/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${slotToken(0)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ parts: 3 })
    })
    expect(complete.status).toBe(200)
    const file = await prisma.recordingFile.findFirst({ where: { meetingId: meeting.id } })
    expect(file).toMatchObject({ state: 'partial', kind: 'audio', part: 1, contentType: 'audio/ogg' })
    expect(file!.objectKey).toBe(`org-1/${meeting.id}/audio-1.ogg`)
    expect(store.objects.get(file!.objectKey)!.toString()).toBe('one-TWO')
    expect([...store.objects.keys()]).toEqual([file!.objectKey])
    expect(
      await eventually(
        () => app.meetings.get(meeting.id),
        (m) => m?.recordingState === 'recording'
      )
    ).toBeTruthy()
  })
})
