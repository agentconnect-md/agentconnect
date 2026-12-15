import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHUNK_MS,
  ChunkStore,
  MAX_HELD_CHUNKS,
  MeetingAudioCapture,
  PulseServer,
  Recorder,
  meetingAudioReply,
  missingAudioCommands,
  opusenc,
  pulseDir,
  type AudioTools
} from '../src/audio.js'
import { FakeProcess } from './fakes.js'

const T0 = Date.UTC(2026, 11, 15, 10)
// s16le mono at 16 kHz: 32 bytes a millisecond.
const pcm = (ms: number, fill = 1) => Buffer.alloc(ms * 32, fill)
const flush = () => new Promise((resolve) => setImmediate(resolve))

const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ChunkStore', () => {
  it('reads after the last seq received, at most three at a time, and keeps what is unacknowledged', () => {
    const store = new ChunkStore()
    for (let i = 0; i < 5; i++) {
      const seq = store.reserve()
      store.add({ seq, startedAt: T0 + i * CHUNK_MS, durationMs: CHUNK_MS, data: Buffer.from([seq]) })
    }
    const first = store.read(0)
    expect(first.chunks.map((chunk) => chunk.seq)).toEqual([1, 2, 3])
    expect(first.more).toBe(true)
    // A lost reply is read again: nothing goes before a later read acknowledges it.
    expect(store.read(0).chunks.map((chunk) => chunk.seq)).toEqual([1, 2, 3])
    expect(store.read(3)).toMatchObject({ chunks: [{ seq: 4 }, { seq: 5 }], more: false })
    expect(store.read(5)).toEqual({ chunks: [], more: false })
    expect(store.size).toBe(0)
  })

  it('drops the oldest past ten minutes, so the reader sees a seq gap', () => {
    const store = new ChunkStore()
    let pushed = 0
    for (let i = 0; i < MAX_HELD_CHUNKS + 2; i++) {
      const seq = store.reserve()
      pushed += store.add({ seq, startedAt: T0, durationMs: CHUNK_MS, data: Buffer.alloc(1) })
    }
    expect(pushed).toBe(2)
    expect(store.dropped).toBe(2)
    expect(store.read(0).chunks.map((chunk) => chunk.seq)).toEqual([3, 4, 5])
  })
})

// A recorder over a capture process the test feeds, with an encoder that tags each piece.
function recorder(options: { encodeFails?: (n: number) => boolean } = {}) {
  const procs: FakeProcess[] = []
  const store = new ChunkStore()
  const lines: string[] = []
  let now = T0
  let encoded = 0
  const rec = new Recorder({
    start: () => {
      const proc = new FakeProcess()
      procs.push(proc)
      return proc
    },
    encode: async (piece) => {
      encoded++
      if (options.encodeFails?.(encoded)) throw new Error('opusenc failed (1): bad input')
      return Buffer.from(`ogg:${piece.length}`)
    },
    store,
    now: () => now,
    log: (line) => lines.push(line)
  })
  return { rec, procs, store, lines, at: (ms: number) => (now = T0 + ms) }
}

describe('Recorder', () => {
  it('cuts the capture into 10 s chunks however it arrives, timed from the first byte', async () => {
    const { rec, procs, store, at } = recorder()
    rec.start()
    at(1000)
    procs[0]!.write(pcm(1000))
    at(15_000)
    // 14 s in one write: one whole chunk, 5 s held.
    procs[0]!.write(pcm(14_000))
    at(21_000)
    procs[0]!.write(pcm(6000))
    await flush()
    const { chunks } = store.read(0)
    expect(chunks).toEqual([
      { seq: 1, startedAt: T0, durationMs: 10_000, data: Buffer.from(`ogg:${10_000 * 32}`) },
      { seq: 2, startedAt: T0 + 10_000, durationMs: 10_000, data: Buffer.from(`ogg:${10_000 * 32}`) }
    ])
    // Stopping keeps the 1 s tail as a short last chunk, encoded before stop resolves.
    await rec.stop()
    expect(procs[0]!.killed).toBe(1)
    expect(store.read(2).chunks).toEqual([
      { seq: 3, startedAt: T0 + 20_000, durationMs: 1000, data: Buffer.from(`ogg:${1000 * 32}`) }
    ])
  })

  it('drops a tail under half a second', async () => {
    const { rec, procs, store } = recorder()
    rec.start()
    procs[0]!.write(pcm(400))
    await rec.stop()
    expect(store.read(0).chunks).toEqual([])
  })

  it('leaves a gap for a chunk that fails to encode', async () => {
    const { rec, procs, store, lines } = recorder({ encodeFails: (n) => n === 2 })
    rec.start()
    procs[0]!.write(pcm(30_000))
    await rec.stop()
    expect(store.read(0).chunks.map((chunk) => chunk.seq)).toEqual([1, 3])
    expect(lines).toEqual([expect.stringMatching(/chunk 2 not encoded, a gap: opusenc failed/)])
  })

  it('restarts a capture that dies, marking the break as a gap, and gives up after three', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { rec, procs, store, lines, at } = recorder()
    rec.start()
    procs[0]!.write(pcm(12_000))
    procs[0]!.exit(1)
    await flush()
    await flush()
    // The 2 s tail is kept as chunk 2; chunk 3 is the time the capture was down.
    expect(procs).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(procs).toHaveLength(2)
    at(20_000)
    procs[1]!.write(pcm(10_000))
    await flush()
    expect(store.read(0).chunks.map((chunk) => [chunk.seq, chunk.startedAt, chunk.durationMs])).toEqual([
      [1, T0 - 12_000, 10_000],
      [2, T0 - 2000, 2000],
      [4, T0 + 10_000, 10_000]
    ])
    for (let i = 1; i < 4; i++) {
      procs[i]!.exit(1)
      await flush()
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(procs).toHaveLength(4)
    expect(lines.at(-1)).toMatch(/exited \(1\) 4 times; the rest of the meeting is not recorded/)
    await rec.stop()
  })

  it('does not restart once stopped', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { rec, procs } = recorder()
    rec.start()
    await rec.stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(procs).toHaveLength(1)
  })
})

// Commands as the fakes answer them: `pactl` replies by subcommand, `pulseaudio` and `parec` are fake processes.
function tools(answer: (args: string[]) => string | Error) {
  const runs: { command: string; args: string[]; input?: Buffer }[] = []
  const started: { command: string; args: string[]; env?: NodeJS.ProcessEnv; proc: FakeProcess }[] = []
  const fake: AudioTools = {
    run: async (command, args, input) => {
      runs.push({ command, args, ...(input ? { input } : {}) })
      const reply = answer(args)
      if (reply instanceof Error) throw reply
      return Buffer.from(reply)
    },
    start: (command, args, env) => {
      const proc = new FakeProcess(args)
      started.push({ command, args, ...(env ? { env } : {}), proc })
      return proc
    }
  }
  return { fake, runs, started }
}

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'pulse-test-'))
  dirs.push(dir)
  return join(dir, 'pulse')
}

// POSIX paths and directory modes; meetings are recorded on Linux only.
describe.skipIf(process.platform === 'win32')('PulseServer', () => {
  it('starts a private user-mode server when none answers, then loads and unloads meeting sinks', async () => {
    const dir = scratch()
    let up = false
    const t = tools((args) => {
      if (args[2] === 'info') return up ? 'Server Name: pulseaudio' : new Error('Connection refused')
      if (args[2] === 'load-module') return '23\n'
      return ''
    })
    const lines: string[] = []
    const server = new PulseServer({ dir, tools: t.fake, log: (line) => lines.push(line) })
    const loaded = server.loadSink('meeting_0000aaaa0000')
    await vi.waitFor(() => expect(t.started).toHaveLength(1))
    up = true
    expect(await loaded).toBe(23)
    const [pulse] = t.started
    expect(pulse!.command).toBe('pulseaudio')
    expect(pulse!.args).toEqual(
      expect.arrayContaining([
        '--daemonize=no',
        '--exit-idle-time=-1',
        '-n',
        `--load=module-native-protocol-unix socket=${join(dir, 'native')} auth-anonymous=1`
      ])
    )
    expect(pulse!.env).toEqual({ PULSE_RUNTIME_PATH: dir, PULSE_STATE_PATH: dir })
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    expect(server.address).toBe(`unix:${join(dir, 'native')}`)
    expect(t.runs.find((run) => run.args[2] === 'load-module')!.args).toEqual([
      '-s',
      server.address,
      'load-module',
      'module-null-sink',
      'sink_name=meeting_0000aaaa0000',
      'format=s16le',
      'rate=16000',
      'channels=1'
    ])
    // One server for every meeting.
    await server.loadSink('meeting_0000bbbb0000')
    expect(t.started).toHaveLength(1)
    await server.unload(23)
    expect(t.runs.at(-1)!.args.slice(2)).toEqual(['unload-module', '23'])
    expect(server.record('meeting_0000aaaa0000')).toBeInstanceOf(FakeProcess)
    expect(t.started[1]).toMatchObject({
      command: 'parec',
      args: [
        '-s',
        server.address,
        '-d',
        'meeting_0000aaaa0000.monitor',
        '--format=s16le',
        '--rate=16000',
        '--channels=1',
        '--raw'
      ]
    })
    await server.close()
    expect(t.runs.at(-1)!.args.slice(2)).toEqual(['exit'])
    expect(pulse!.proc.killed).toBe(1)
    expect(lines[0]).toMatch(/started a PulseAudio server/)
  })

  it("reuses a server an earlier run left on its socket, removing that run's meeting sinks", async () => {
    const t = tools((args) =>
      args[2] === 'list'
        ? '7\tmodule-native-protocol-unix\tsocket=/x\n9\tmodule-null-sink\tsink_name=meeting_00001111aaaa format=s16le\n'
        : ''
    )
    const server = new PulseServer({ dir: scratch(), tools: t.fake, log: () => undefined })
    await server.ensure()
    expect(t.started).toEqual([])
    expect(t.runs.map((run) => run.args.slice(2).join(' '))).toEqual(['info', 'list short modules', 'unload-module 9'])
  })

  it('fails a start whose server exits, and tries again for the next meeting', async () => {
    const t = tools((args) => (args[2] === 'info' ? new Error('Connection refused') : ''))
    const server = new PulseServer({ dir: scratch(), tools: t.fake, log: () => undefined })
    const first = server.ensure()
    await vi.waitFor(() => expect(t.started).toHaveLength(1))
    t.started[0]!.proc.exit(1)
    await expect(first).rejects.toThrow('the PulseAudio server exited at start')
    void server.ensure().catch(() => undefined)
    await vi.waitFor(() => expect(t.started).toHaveLength(2))
    t.started[1]!.proc.exit(1)
  })

  it('keeps the socket in the data dir unless that path is too long for one', () => {
    expect(pulseDir('/home/computer/.agentconnect/computer')).toBe('/home/computer/.agentconnect/computer/pulse')
    expect(pulseDir(`/home/${'x'.repeat(120)}`)).toMatch(/^.+agentconnect-pulse-/)
    expect(pulseDir(`/home/${'x'.repeat(120)}`, 'agentconnect-daemon-pulse')).toMatch(/^.+agentconnect-daemon-pulse-/)
  })

  it('names the audio commands missing from PATH', () => {
    const bin = scratch()
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'pactl'), '#!/bin/sh\n')
    chmodSync(join(bin, 'pactl'), 0o755)
    expect(missingAudioCommands({ PATH: bin })).toEqual(['pulseaudio', 'parec', 'opusenc'])
  })
})

describe('opusenc', () => {
  it('encodes raw 16 kHz mono PCM from stdin to a 32 kbit/s Ogg Opus file on stdout', async () => {
    const t = tools(() => 'OggS')
    expect((await opusenc(t.fake)(pcm(10))).toString()).toBe('OggS')
    expect(t.runs[0]).toEqual({
      command: 'opusenc',
      args: [
        '--quiet',
        '--raw',
        '--raw-bits',
        '16',
        '--raw-rate',
        '16000',
        '--raw-chan',
        '1',
        '--bitrate',
        '32',
        '-',
        '-'
      ],
      input: pcm(10)
    })
  })
})

describe('MeetingAudioCapture', () => {
  function meeting(options: { loadFails?: boolean } = {}) {
    const t = tools((args) => {
      if (args[2] === 'load-module') return options.loadFails ? new Error('Module initialization failed') : '31'
      return ''
    })
    const server = new PulseServer({ dir: scratch(), tools: t.fake, log: () => undefined })
    let now = T0
    const audio = new MeetingAudioCapture('0000aaaa-0000-4000-8000-00000000aaaa', {
      server,
      encode: async (piece) => Buffer.from(`ogg:${piece.length}`),
      log: () => undefined,
      now: () => now
    })
    return { audio, t, at: (ms: number) => (now = T0 + ms) }
  }

  it("names the meeting's sink for the browser, records it once in the call, and removes it on close", async () => {
    const { audio, t } = meeting()
    expect(audio.env).toEqual({
      PULSE_SERVER: expect.stringMatching(/^unix:.*native$/),
      PULSE_SINK: 'meeting_0000aaaa0000'
    })
    await audio.ready
    audio.startCapture()
    audio.startCapture()
    await flush()
    const parecs = t.started.filter((start) => start.command === 'parec')
    expect(parecs).toHaveLength(1)
    parecs[0]!.proc.write(pcm(10_000))
    await flush()
    expect(audio.read(0).chunks.map((chunk) => chunk.seq)).toEqual([1])
    await audio.close()
    await audio.close()
    expect(parecs[0]!.proc.killed).toBe(1)
    expect(t.runs.filter((run) => run.args[2] === 'unload-module').map((run) => run.args[3])).toEqual(['31'])
    // Closed is closed: no capture starts after.
    audio.startCapture()
    await flush()
    expect(t.started.filter((start) => start.command === 'parec')).toHaveLength(1)
  })

  it('closes cleanly when the sink never loaded', async () => {
    const { audio, t } = meeting({ loadFails: true })
    await expect(audio.ready).rejects.toThrow('Module initialization failed')
    audio.startCapture()
    await audio.close()
    expect(t.runs.some((run) => run.args[2] === 'unload-module')).toBe(false)
  })

  it('hands each caption over once, at most 200 a read, with the time before which all were returned', () => {
    const { audio } = meeting()
    const at = (s: number) => new Date(T0 + s * 1000).toISOString()
    audio.addCaptions({
      captions: Array.from({ length: 201 }, (_, i) => ({ at: at(i), speaker: 'Ada', text: `line ${i}` })),
      settledBefore: at(300)
    })
    const first = audio.read(0)
    expect(first.captions).toHaveLength(200)
    expect(first.more).toBe(true)
    expect(first.captionsAfter).toBe(at(200))
    const second = audio.read(0)
    expect(second.captions).toEqual([{ at: at(200), speaker: 'Ada', text: 'line 200' }])
    expect(second).toMatchObject({ captionsAfter: at(300), more: false })
    expect(audio.read(0).captions).toEqual([])
  })
})

describe('meetingAudioReply', () => {
  it('encodes chunks for the wire and is final only once the meeting is over and nothing is held', () => {
    const read = {
      chunks: [{ seq: 4, startedAt: T0, durationMs: CHUNK_MS, data: Buffer.from('ogg') }],
      captions: [{ at: new Date(T0).toISOString(), speaker: 'Ada', text: 'hi' }],
      captionsAfter: new Date(T0 + 1000).toISOString(),
      more: true
    }
    expect(meetingAudioReply('m-1', read, true)).toEqual({
      meetingId: 'm-1',
      chunks: [
        {
          seq: 4,
          startedAt: new Date(T0).toISOString(),
          durationMs: CHUNK_MS,
          mime: 'audio/ogg',
          data: Buffer.from('ogg').toString('base64')
        }
      ],
      captions: read.captions,
      captionsAfter: read.captionsAfter,
      final: false
    })
    expect(meetingAudioReply('m-1', { ...read, more: false }, true).final).toBe(true)
    expect(meetingAudioReply('m-1', undefined, false)).toEqual({
      meetingId: 'm-1',
      chunks: [],
      captions: [],
      final: false
    })
  })
})
