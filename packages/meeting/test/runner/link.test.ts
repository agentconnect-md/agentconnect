import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Backoff } from '@agentconnect.md/connection'
import { RunnerLink, type LinkOptions, type NumberedFrame, type SlotCommand } from '../../src/runner/link.js'
import { FakeService } from './fake-service.js'

const ATTEMPT = '6c1f9a2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b'
const state = (s: 'signing_in' | 'joining' | 'waiting' | 'in_call'): NumberedFrame => ({
  type: 'slot/state',
  attemptId: ATTEMPT,
  state: s,
  at: 1
})
const audio = (seq: number, durationMs = 10_000): NumberedFrame => ({
  type: 'slot/audio',
  attemptId: ATTEMPT,
  seq,
  startMs: (seq - 1) * 10_000,
  durationMs,
  bytes: 4
})

let service: FakeService
let links: RunnerLink[]
let tokens: string[]

beforeEach(async () => {
  service = await FakeService.start()
  links = []
  tokens = ['token-1']
})

afterEach(async () => {
  for (const link of links) link.stop()
  await service.close()
})

function link(options: Partial<LinkOptions> = {}) {
  const commands: SlotCommand[] = []
  let unauthorized = 0
  const created = new RunnerLink({
    url: service.url,
    token: () => tokens[0]!,
    hello: () => ({
      podName: 'meeting-pod-1',
      podIp: '192.0.2.7',
      nodeName: 'node-a',
      slot: 1,
      slots: 2,
      version: 'test'
    }),
    heartbeat: () => ({ state: 'idle' }),
    heartbeatMs: 60_000,
    onCommand: (command) => commands.push(command),
    onUnauthorized: () => unauthorized++,
    backoff: new Backoff({ baseMs: 20, capMs: 40, jitter: () => 0 }),
    notClaimedRetryMs: 30,
    ...options
  })
  links.push(created)
  return { link: created, commands, unauthorized: () => unauthorized }
}

const bytes = Buffer.from('OggS')

describe('the runner link (§9.4)', () => {
  it('says hello with its bearer token and numbers what a restarted process queued from the stored ack', async () => {
    service.ack = 40
    const { link: l } = link()
    l.send(state('signing_in'))
    l.send(state('joining'))
    expect(l.held().map((h) => h.n)).toEqual([undefined, undefined])
    l.start()
    await service.until(() => service.ack === 42)
    expect(service.headers[0]!.authorization).toBe('Bearer token-1')
    expect(service.frames('runner/hello')[0]).toMatchObject({
      podName: 'meeting-pod-1',
      podIp: '192.0.2.7',
      nodeName: 'node-a',
      slot: 1,
      slots: 2,
      version: 'test'
    })
    expect(service.stored.map((f) => [f.n, f.state])).toEqual([
      [41, 'signing_in'],
      [42, 'joining']
    ])
    await service.until(() => l.held().length === 0)
  })

  it('drops what the hello acknowledges after a reconnect and renumbers the rest from it', async () => {
    const { link: l } = link()
    l.start()
    await service.until(() => l.connected)
    service.quiet = true
    l.send(state('signing_in'))
    l.send(state('joining'))
    await service.until(() => service.ack === 2)
    // Stored but never acknowledged, then the replica dies; a frame queued meanwhile follows them.
    service.drop()
    await service.until(() => !l.connected)
    l.send(state('waiting'))
    tokens[0] = 'token-2'
    service.quiet = false
    await service.until(() => service.ack === 3)
    expect(service.headers.at(-1)!.authorization).toBe('Bearer token-2')
    expect(service.stored.map((f) => [f.n, f.state])).toEqual([
      [1, 'signing_in'],
      [2, 'joining'],
      [3, 'waiting']
    ])
    await service.until(() => l.held().length === 0)
  })

  it('keeps only the times and speaker of audio it cannot hold, as slot/missed in its place, and keeps state frames', async () => {
    const { link: l } = link({ maxAudioMs: 20_000 })
    l.send(state('in_call'))
    l.send(audio(1), bytes)
    l.send(audio(2), bytes)
    l.send(state('in_call'))
    l.send(audio(3), bytes)
    expect(l.held().map((h) => [h.frame.type, 'seq' in h.frame ? h.frame.seq : 0, h.bytes ?? 0])).toEqual([
      ['slot/state', 0, 0],
      ['slot/missed', 1, 0],
      ['slot/audio', 2, 4],
      ['slot/state', 0, 0],
      ['slot/audio', 3, 4]
    ])
    service.ack = 7
    l.start()
    await service.until(() => service.ack === 12)
    expect(service.stored.map((f) => [f.n, f.type, f.seq])).toEqual([
      [8, 'slot/state', undefined],
      [9, 'slot/missed', 1],
      [10, 'slot/audio', 2],
      [11, 'slot/state', undefined],
      [12, 'slot/audio', 3]
    ])
    expect(service.stored[1]).toMatchObject({ source: 'mixed', durationMs: expect.any(Number) })
  })

  it('sends each audio header with its bytes right after it', async () => {
    const { link: l } = link()
    l.start()
    await service.until(() => l.connected)
    for (let i = 1; i <= 20; i++) {
      l.send(audio(i), bytes)
      l.send({ type: 'slot/observation', attemptId: ATTEMPT, at: i, count: 2, participants: ['Ada'], levelDb: -30 })
    }
    await service.until(() => service.ack === 40)
    const sequence = service.received.filter((r) => r.kind === 'binary' || r.frame!.type !== 'runner/hello')
    for (const [i, r] of sequence.entries())
      if (r.kind === 'text' && r.frame!.type === 'slot/audio') expect(sequence[i + 1]!.kind).toBe('binary')
    expect(service.stored.filter((f) => f.type === 'slot/audio').map((f) => f.data)).toEqual(Array(20).fill('OggS'))
  })

  it('reconnects after a 4422 and replays from the last acknowledgement', async () => {
    const { link: l } = link()
    l.start()
    await service.until(() => l.connected)
    service.failAt = 2
    l.send(state('signing_in'))
    l.send(state('joining'))
    l.send(state('waiting'))
    await service.until(() => service.ack === 3)
    expect(service.connections).toBe(2)
    expect(service.stored.map((f) => [f.n, f.state])).toEqual([
      [1, 'signing_in'],
      [2, 'joining'],
      [3, 'waiting']
    ])
  })

  it('stays alive and dials again while its pod is not claimed (4409)', async () => {
    service.refuseHello = 4409
    const { link: l, unauthorized } = link()
    l.start()
    await service.until(() => service.connections >= 3)
    service.refuseHello = undefined
    await service.until(() => l.connected)
    expect(unauthorized()).toBe(0)
  })

  it('gives up on a refused token (4401)', async () => {
    service.refuseHello = 4401
    const { link: l, unauthorized } = link()
    l.start()
    await service.until(() => unauthorized() === 1)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(service.connections).toBe(1)
  })

  it('hands commands to the slot, beats while connected, and names the running attempt in its hello', async () => {
    const { link: l, commands } = link({
      heartbeatMs: 30,
      heartbeat: () => ({ attemptId: ATTEMPT, state: 'in_call' }),
      hello: () => ({
        podName: 'meeting-pod-1',
        podIp: '192.0.2.7',
        nodeName: '',
        slot: 0,
        slots: 1,
        version: 'test',
        attempt: { attemptId: ATTEMPT, state: 'in_call' }
      })
    })
    l.start()
    await service.until(() => service.frames('runner/heartbeat').length >= 3)
    expect(service.frames('runner/heartbeat')[0]).toEqual({
      type: 'runner/heartbeat',
      attemptId: ATTEMPT,
      state: 'in_call'
    })
    expect(service.frames('runner/hello')[0]!.attempt).toEqual({ attemptId: ATTEMPT, state: 'in_call' })
    service.send({ type: 'slot/leave', attemptId: ATTEMPT, reason: 'left' })
    service.send({ type: 'slot/leave', attemptId: 'not-a-uuid', reason: 'left' })
    await service.until(() => commands.length === 1)
    expect(commands[0]).toEqual({ type: 'slot/leave', attemptId: ATTEMPT, reason: 'left' })
  })

  it('backs off when the token file cannot be read', async () => {
    let reads = 0
    const { link: l } = link({
      token: () => {
        if (++reads < 3) throw new Error('no token yet')
        return 'token-1'
      }
    })
    l.start()
    await service.until(() => l.connected)
    expect(reads).toBe(3)
  })
})
