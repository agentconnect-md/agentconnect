import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as joinPath } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, loadRunnerConfig, uploadOrigin, type RunnerConfig } from '../../src/runner/config.js'
import { startHealth } from '../../src/runner/health.js'
import { startRunner, type Runner } from '../../src/runner/runner.js'
import { FakeService } from './fake-service.js'
import { A1, FakeJoin, FakeRecording, startFrame } from './slot-fakes.js'

let service: FakeService
let dir: string
let runner: Runner | undefined

beforeEach(async () => {
  service = await FakeService.start()
  dir = mkdtempSync(joinPath(tmpdir(), 'runner-test-'))
  writeFileSync(joinPath(dir, 'token'), 'token-1\n')
})

afterEach(async () => {
  await runner?.stop()
  runner = undefined
  await service.close()
  rmSync(dir, { recursive: true, force: true })
})

const config = (): RunnerConfig => ({
  slot: 1,
  slots: 2,
  url: service.url,
  tokenFile: joinPath(dir, 'token'),
  podName: 'meeting-pod-1',
  podIp: '192.0.2.7',
  nodeName: 'node-a',
  healthPort: 0,
  heartbeatMs: 50
})

describe('the runner process', () => {
  it('runs a meeting end to end over its link, with uploads on the same origin and its health endpoint', async () => {
    const joins: FakeJoin[] = []
    const recordings: FakeRecording[] = []
    const uploads: { method: string; url: string; auth: string }[] = []
    runner = await startRunner(config(), {
      version: '2.0.0-test',
      sweep: () => undefined,
      log: () => undefined,
      join: (options) => {
        const join = new FakeJoin(options)
        joins.push(join)
        return join
      },
      media: async () => ({
        dir: '/tmp/meeting-runner/x',
        env: { PULSE_SINK: 'meeting_x' },
        recording: (hooks) => {
          const recording = new FakeRecording(hooks)
          recordings.push(recording)
          return recording
        },
        encode: async (pcm) => pcm,
        close: async () => undefined
      }),
      fetch: async (url, init) => {
        uploads.push({
          method: init!.method!,
          url: String(url),
          auth: (init!.headers as Record<string, string>).authorization!
        })
        return new Response('{}', { status: 200 })
      }
    })
    await service.until(() => runner!.link.connected)
    expect(service.frames('runner/hello')[0]).toEqual({
      type: 'runner/hello',
      podName: 'meeting-pod-1',
      podIp: '192.0.2.7',
      nodeName: 'node-a',
      slot: 1,
      slots: 2,
      version: '2.0.0-test'
    })
    const health = await fetch(`http://127.0.0.1:${runner.health.port}/healthz`)
    expect(health.status).toBe(200)

    service.send(startFrame())
    await service.until(() => joins.length === 1)
    joins[0]!.signedIn()
    joins[0]!.move('in_call')
    await service.until(() => recordings.length === 1)
    recordings[0]!.hooks.onChunk({ seq: 1, startedAt: Date.now(), durationMs: 10_000, data: Buffer.from('ogg') })
    recordings[0]!.hooks.onFile(Buffer.from('OggS'))
    await service.until(() => service.frames('runner/heartbeat').some((f) => f.state === 'in_call'))
    service.send({ type: 'slot/leave', attemptId: A1, reason: 'left' })
    await service.until(() => service.stored.some((f) => f.state === 'ended'))
    expect(service.stored.map((f) => [f.n, f.type, f.state ?? f.data])).toEqual([
      [1, 'slot/state', 'signing_in'],
      [2, 'slot/state', 'joining'],
      [3, 'slot/state', 'in_call'],
      [4, 'slot/audio/switch', undefined],
      [5, 'slot/audio', 'ogg'],
      [6, 'slot/state', 'ended']
    ])
    const origin = uploadOrigin(service.url)
    expect(uploads).toEqual([
      { method: 'PUT', url: `${origin}/v1/runner/attempts/${A1}/files/audio/parts/1`, auth: 'Bearer token-1' },
      { method: 'POST', url: `${origin}/v1/runner/attempts/${A1}/files/audio/complete`, auth: 'Bearer token-1' }
    ])

    // A restarted connection names the attempt whose end it reported, and the stored ack covers it.
    service.drop()
    await service.until(() => service.frames('runner/hello').length === 2 && runner!.link.connected)
    expect(service.frames('runner/hello')[1]!.attempt).toEqual({ attemptId: A1, state: 'ended' })
  })

  it('reports a refused token so the process can exit', async () => {
    service.refuseHello = 4401
    let refused = 0
    runner = await startRunner(config(), {
      sweep: () => undefined,
      log: () => undefined,
      onUnauthorized: () => void refused++
    })
    await service.until(() => refused === 1)
  })
})

describe('the runner configuration', () => {
  const env = {
    MEETING_SLOT: '2',
    MEETING_SLOTS: '4',
    MEETING_RUNNER_URL: 'ws://meeting-api.example.test:8080/v1/runner/ws',
    MEETING_RUNNER_TOKEN_FILE: '/var/run/meeting-runner/token',
    POD_NAME: 'meeting-pod-1',
    POD_IP: '192.0.2.7',
    NODE_NAME: 'node-a'
  }

  it('reads the chart contract with its defaults', () => {
    expect(loadRunnerConfig(env)).toEqual({
      slot: 2,
      slots: 4,
      url: 'ws://meeting-api.example.test:8080/v1/runner/ws',
      tokenFile: '/var/run/meeting-runner/token',
      podName: 'meeting-pod-1',
      podIp: '192.0.2.7',
      nodeName: 'node-a',
      healthPort: 8102,
      heartbeatMs: 10_000
    })
    expect(loadRunnerConfig({ ...env, MEETING_HEALTH_PORT: '9000', MEETING_RUNNER_HEARTBEAT_SEC: '5' })).toMatchObject({
      healthPort: 9000,
      heartbeatMs: 5000
    })
    expect(uploadOrigin('ws://meeting-api.example.test:8080/v1/runner/ws')).toBe('http://meeting-api.example.test:8080')
    expect(uploadOrigin('wss://meeting-api.example.test/v1/runner/ws')).toBe('https://meeting-api.example.test')
  })

  it.each([
    [{ MEETING_SLOT: undefined }, 'MEETING_SLOT is required'],
    [{ MEETING_SLOT: '4' }, 'MEETING_SLOT must be below MEETING_SLOTS'],
    [{ MEETING_SLOTS: 'x' }, 'MEETING_SLOTS must be a whole number'],
    [{ MEETING_RUNNER_URL: 'http://meeting-api.example.test' }, 'MEETING_RUNNER_URL must be ws or wss'],
    [{ POD_IP: '' }, 'POD_IP is required']
  ])('refuses %o', (patch, problem) => {
    expect(() => loadRunnerConfig({ ...env, ...patch })).toThrow(new ConfigError(problem))
  })
})

describe('the health endpoint', () => {
  it('answers 200 while healthy and 503 when not', async () => {
    let healthy = true
    const server = await startHealth({ port: 0, host: '127.0.0.1', healthy: () => healthy })
    try {
      expect((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status).toBe(200)
      healthy = false
      expect((await fetch(`http://127.0.0.1:${server.port}/healthz`)).status).toBe(503)
      expect((await fetch(`http://127.0.0.1:${server.port}/other`)).status).toBe(404)
    } finally {
      await server.close()
    }
  })
})
