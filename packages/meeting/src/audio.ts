// A meeting's audio (meeting-notetaker.md §4.3): a PulseAudio null sink per meeting, recorded into 10 s Ogg Opus chunks in memory.
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import {
  MEETING_AUDIO_CHUNKS_MAX,
  MEETING_CAPTIONS_MAX,
  type MeetingAudio,
  type MeetingCaption
} from '@agentconnect.md/protocol/meetings'
import type { CaptionBatch } from './captions.js'
import { findExecutable } from './process.js'

export const SAMPLE_RATE = 16_000
// s16le mono: two bytes a sample.
const BYTES_PER_MS = (SAMPLE_RATE * 2) / 1000
const SAMPLES_PER_MS = SAMPLE_RATE / 1000
export const CHUNK_MS = 10_000
// Ten minutes of unread audio; older chunks are dropped and the reader sees a seq gap.
export const MAX_HELD_CHUNKS = 60
// A shorter tail than this at the end of a capture is not worth a chunk.
const MIN_TAIL_MS = 500
const MAX_CAPTURE_RESTARTS = 3
const RESTART_DELAY_MS = 1000
const MAX_HELD_CAPTIONS = 1000
const SERVER_START_MS = 10_000
const RUN_TIMEOUT_MS = 15_000

/** The audio tools a meeting needs: the PulseAudio server and client, and the Opus encoder. */
export const AUDIO_COMMANDS = ['pulseaudio', 'pactl', 'parec', 'opusenc'] as const

/** The audio commands not on PATH. */
export const missingAudioCommands = (env: NodeJS.ProcessEnv = process.env): string[] =>
  AUDIO_COMMANDS.filter((command) => !findExecutable(command, env))

/** A long-running child: its output, and a promise of its exit once its output is closed. */
export interface RunningProcess {
  readonly stdout: Readable
  readonly exited: Promise<number | null>
  kill(): void
}

/** How audio commands run; tests pass fakes. */
export interface AudioTools {
  // Runs a short command to its end, feeding `input`; resolves with its output and rejects on a non-zero exit.
  run(command: string, args: string[], input?: Buffer): Promise<Buffer>
  start(command: string, args: string[], env?: NodeJS.ProcessEnv): RunningProcess
}

export const systemTools: AudioTools = {
  run: (command, args, input) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
      const out: Buffer[] = []
      let err = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), RUN_TIMEOUT_MS)
      child.stdout.on('data', (data: Buffer) => out.push(data))
      child.stderr.on('data', (data: Buffer) => (err = (err + data.toString()).slice(-500)))
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.once('close', (code, signal) => {
        clearTimeout(timer)
        if (code === 0) resolve(Buffer.concat(out))
        else
          reject(
            new Error(`${command} ${args[0] ?? ''} failed (${signal ?? code}): ${err.trim().split('\n').at(-1) ?? ''}`)
          )
      })
      child.stdin.on('error', () => undefined)
      child.stdin.end(input)
    }),
  start: (command, args, env) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } })
    const exited = new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null))
      child.once('close', (code) => resolve(code))
    })
    return { stdout: child.stdout, exited, kill: () => void child.kill('SIGTERM') }
  }
}

/** Encodes s16le mono PCM into one standalone Ogg Opus file of about 32 kbit/s, in memory. */
export const opusenc =
  (tools: AudioTools) =>
  (pcm: Buffer): Promise<Buffer> =>
    tools.run(
      'opusenc',
      [
        '--quiet',
        '--raw',
        '--raw-bits',
        '16',
        '--raw-rate',
        String(SAMPLE_RATE),
        '--raw-chan',
        '1',
        '--bitrate',
        '32',
        '-',
        '-'
      ],
      pcm
    )

/** One chunk as held: `startedAt` in epoch ms; an Ogg Opus file unless `mime` says webm. */
export interface AudioChunk {
  seq: number
  startedAt: number
  durationMs: number
  data: Buffer
  mime?: 'audio/ogg' | 'audio/webm'
}

/** The chunks not yet acknowledged, oldest first; a seq reserved but never added is a gap the reader sees. */
export class ChunkStore {
  private chunks: AudioChunk[] = []
  private next = 1
  dropped = 0

  constructor(private readonly max = MAX_HELD_CHUNKS) {}

  reserve(): number {
    return this.next++
  }

  /** Holds a chunk; returns how many old ones it pushed out. */
  add(chunk: AudioChunk): number {
    this.chunks.push(chunk)
    this.chunks.sort((a, b) => a.seq - b.seq)
    const over = Math.max(0, this.chunks.length - this.max)
    this.chunks.splice(0, over)
    this.dropped += over
    return over
  }

  /** Drops what `after` acknowledges and returns the next `limit` chunks, and whether more are held. */
  read(after: number, limit = MEETING_AUDIO_CHUNKS_MAX): { chunks: AudioChunk[]; more: boolean } {
    this.chunks = this.chunks.filter((chunk) => chunk.seq > after)
    return { chunks: this.chunks.slice(0, limit), more: this.chunks.length > limit }
  }

  get size(): number {
    return this.chunks.length
  }
}

/** Cuts PCM where it pauses; `startSample` counts from the capture's start. */
export interface PcmCutter {
  push(pcm: Buffer): { startSample: number; pcm: Buffer }[]
  flush(): { startSample: number; pcm: Buffer }[]
  // Whether sound is being cut.
  readonly active: boolean
}

/** A stretch of wall time, in epoch ms. */
export interface Span {
  from: number
  to: number
}

/** Records a sink's monitor and cuts it into chunks; a capture that dies is restarted a few times, each break a gap. */
export class Recorder {
  private pcm: Buffer[] = []
  private held = 0
  // Wall time of the first held byte.
  private anchor: number | undefined
  private encodes: Promise<void> = Promise.resolve()
  private proc: RunningProcess | undefined
  private stopping = false
  private restarts = 0
  private restartTimer: NodeJS.Timeout | undefined
  private overflowLogged = false

  constructor(
    private readonly options: {
      start: () => RunningProcess
      encode: (pcm: Buffer) => Promise<Buffer>
      store: ChunkStore
      now: () => number
      log: (line: string) => void
      chunkMs?: number
      // Given, cuts at pauses instead of every `chunkMs`; a new one per capture.
      cutter?: () => PcmCutter
      // Given, the cuts are kept unencoded for this long instead of handed over, until `release`.
      holdMs?: number
    }
  ) {
    this.holding = !!options.holdMs
  }
  private cutter: PcmCutter | undefined
  private holding: boolean
  private kept: { startedAt: number; pcm: Buffer }[] = []
  // Set by `release`: stretches already sent another way, left out of what is handed over.
  private sent: Span[] = []

  start(): void {
    if (this.stopping) return
    const proc = this.options.start()
    this.proc = proc
    this.cutter = this.options.cutter?.()
    proc.stdout.on('data', (data: Buffer) => this.take(data))
    void proc.exited.then((code) => this.exited(proc, code))
  }

  /** Stops recording, keeps the tail as a last chunk, and resolves once every chunk is encoded. */
  async stop(): Promise<void> {
    this.stopping = true
    clearTimeout(this.restartTimer)
    const proc = this.proc
    if (proc) {
      proc.kill()
      await proc.exited
    }
    await this.encodes
  }

  private take(data: Buffer): void {
    this.anchor ??= this.options.now() - data.length / BYTES_PER_MS
    if (this.cutter) {
      for (const piece of this.cutter.push(data)) this.cutAt(piece)
      return
    }
    this.pcm.push(data)
    this.held += data.length
    const chunkBytes = (this.options.chunkMs ?? CHUNK_MS) * BYTES_PER_MS
    while (this.held >= chunkBytes) this.cut(chunkBytes)
  }

  private cut(bytes: number): void {
    const all = Buffer.concat(this.pcm)
    const piece = all.subarray(0, bytes)
    const rest = all.subarray(bytes)
    this.pcm = rest.length ? [rest] : []
    this.held = rest.length
    const startedAt = Math.round(this.anchor!)
    this.anchor! += bytes / BYTES_PER_MS
    this.encode(startedAt, piece)
  }

  // A cut at a pause, placed by its first sample from the capture's start.
  private cutAt(piece: { startSample: number; pcm: Buffer }): void {
    const startedAt = Math.round(this.anchor! + (piece.startSample * 1000) / SAMPLE_RATE)
    if (!this.holding) return this.handOver(startedAt, piece.pcm)
    this.kept.push({ startedAt, pcm: piece.pcm })
    const oldest = this.options.now() - this.options.holdMs!
    while (this.kept[0] && this.kept[0].startedAt + this.kept[0].pcm.length / BYTES_PER_MS < oldest) this.kept.shift()
  }

  /** Stops holding: every cut, held or still being cut, is handed over but for the stretches `sent` another way. */
  release(sent: Span[]): void {
    if (!this.holding) return
    this.holding = false
    this.sent = [...sent].sort((a, b) => a.from - b.from)
    for (const { startedAt, pcm } of this.kept.splice(0)) this.handOver(startedAt, pcm)
  }

  /** Holds again from here on; false, and nothing changed, while sound is being cut, so no utterance is split. */
  hold(): boolean {
    if (this.holding) return true
    if (!this.options.holdMs || !this.cutter || this.cutter.active) return false
    this.holding = true
    this.sent = []
    return true
  }

  // What is left of a cut around the stretches already sent, cut again so that a part with no speech in it is dropped.
  private handOver(startedAt: number, pcm: Buffer): void {
    const end = startedAt + pcm.length / BYTES_PER_MS
    const sent = this.sent.filter((span) => span.to > startedAt && span.from < end)
    if (!sent.length) return this.encode(startedAt, pcm)
    let from = startedAt
    for (const span of [...sent, { from: end, to: end }]) {
      if (span.from > from) this.part(startedAt, pcm, from, span.from)
      from = Math.max(from, span.to)
    }
  }

  private part(startedAt: number, pcm: Buffer, from: number, to: number): void {
    const at = (ms: number) => Math.round((ms - startedAt) * SAMPLES_PER_MS) * 2
    const cutter = this.options.cutter!()
    const piece = pcm.subarray(at(from), at(to))
    for (const cut of [...cutter.push(piece), ...cutter.flush()])
      this.encode(Math.round(from + cut.startSample / SAMPLES_PER_MS), cut.pcm)
  }

  private encode(startedAt: number, piece: Buffer): void {
    const seq = this.options.store.reserve()
    const durationMs = Math.round(piece.length / BYTES_PER_MS)
    this.encodes = this.encodes.then(() =>
      this.options.encode(piece).then(
        (data) => {
          if (this.options.store.add({ seq, startedAt, durationMs, data }) && !this.overflowLogged) {
            this.overflowLogged = true
            this.options.log('audio: over 10 minutes unread, dropping the oldest chunks')
          }
        },
        (error: Error) => this.options.log(`audio: chunk ${seq} not encoded, a gap: ${error.message}`)
      )
    )
  }

  private exited(proc: RunningProcess, code: number | null): void {
    if (proc !== this.proc) return
    if (this.cutter) for (const piece of this.cutter.flush()) this.cutAt(piece)
    const tail = this.held - (this.held % 2)
    if (tail >= MIN_TAIL_MS * BYTES_PER_MS) this.cut(tail)
    this.pcm = []
    this.held = 0
    this.anchor = undefined
    this.proc = undefined
    if (this.stopping) return
    if (this.restarts >= MAX_CAPTURE_RESTARTS) {
      this.options.log(
        `audio: capture exited (${code}) ${this.restarts + 1} times; the rest of the meeting is not recorded`
      )
      return
    }
    this.restarts++
    // The time it was down is a gap the reader sees.
    this.options.store.reserve()
    this.options.log(`audio: capture exited (${code}); restarting`)
    this.restartTimer = setTimeout(() => this.start(), RESTART_DELAY_MS)
    this.restartTimer.unref?.()
  }
}

/** Where a daemon's PulseAudio server keeps its socket: the data dir, else a short private dir named by `fallback` when that path is too long. */
export function pulseDir(dataDir: string, fallback = 'agentconnect-pulse'): string {
  const dir = join(dataDir, 'pulse')
  return join(dir, 'native').length <= 100 && !/\s/.test(dir)
    ? dir
    : join(tmpdir(), `${fallback}-${process.getuid?.() ?? 'user'}`)
}

/** A user-mode PulseAudio server of the daemon's own on a private socket, started on first use (§4.3). */
export class PulseServer {
  readonly address: string
  private child: RunningProcess | undefined
  private ready: Promise<void> | undefined

  constructor(
    private readonly options: {
      dir: string
      tools?: AudioTools
      log: (line: string) => void
      startTimeoutMs?: number
    }
  ) {
    this.address = `unix:${join(options.dir, 'native')}`
  }

  private get tools(): AudioTools {
    return this.options.tools ?? systemTools
  }

  /** The server is running and answers; a failed start is tried again on the next call. */
  ensure(): Promise<void> {
    this.ready ??= this.start().catch((error: unknown) => {
      this.ready = undefined
      throw error
    })
    return this.ready
  }

  /** Loads a null sink at the rate the capture reads; resolves with its module index. */
  async loadSink(name: string): Promise<number> {
    await this.ensure()
    try {
      const out = await this.pactl(
        'load-module',
        'module-null-sink',
        `sink_name=${name}`,
        'format=s16le',
        `rate=${SAMPLE_RATE}`,
        'channels=1'
      )
      const index = Number.parseInt(out.trim(), 10)
      if (!Number.isInteger(index)) throw new Error(`pactl answered no module index: ${out.trim().slice(0, 80)}`)
      return index
    } catch (error) {
      // The server may have gone; the next meeting checks again.
      this.ready = undefined
      throw error
    }
  }

  async unload(index: number): Promise<void> {
    await this.pactl('unload-module', String(index))
  }

  /** The recorder of a sink's monitor, as s16le mono at the sink's rate. */
  record(sink: string): RunningProcess {
    return this.tools.start('parec', [
      '-s',
      this.address,
      '-d',
      `${sink}.monitor`,
      '--format=s16le',
      `--rate=${SAMPLE_RATE}`,
      '--channels=1',
      '--raw'
    ])
  }

  /** Stops the server, whether this daemon started it or found it running. */
  async close(): Promise<void> {
    const started = this.ready
    this.ready = undefined
    if (
      !started ||
      !(await started.then(
        () => true,
        () => false
      ))
    )
      return
    await this.pactl('exit').catch(() => undefined)
    if (this.child) {
      this.child.kill()
      await this.child.exited
    }
  }

  private async start(): Promise<void> {
    if (await this.answers()) {
      // A server an earlier run left: its meeting sinks belong to no meeting now.
      await this.sweep()
      this.options.log('audio: using the PulseAudio server already running on its socket')
      return
    }
    mkdirSync(this.options.dir, { recursive: true, mode: 0o700 })
    chmodSync(this.options.dir, 0o700)
    const socket = this.address.slice('unix:'.length)
    const child = this.tools.start(
      'pulseaudio',
      [
        '--daemonize=no',
        '--use-pid-file=no',
        '--system=no',
        '--exit-idle-time=-1',
        '--realtime=no',
        '--high-priority=no',
        '-n',
        '--log-target=stderr',
        `--load=module-native-protocol-unix socket=${socket} auth-anonymous=1`
      ],
      { PULSE_RUNTIME_PATH: this.options.dir, PULSE_STATE_PATH: this.options.dir }
    )
    this.child = child
    let exited = false
    void child.exited.then((code) => {
      exited = true
      if (this.child !== child) return
      this.child = undefined
      this.ready = undefined
      this.options.log(`audio: the PulseAudio server exited (${code})`)
    })
    const deadline = Date.now() + (this.options.startTimeoutMs ?? SERVER_START_MS)
    while (!(await this.answers())) {
      if (exited) throw new Error('the PulseAudio server exited at start')
      if (Date.now() > deadline) {
        child.kill()
        throw new Error('the PulseAudio server did not answer in time')
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    this.options.log(`audio: started a PulseAudio server on ${socket}`)
  }

  private async sweep(): Promise<void> {
    const modules = await this.pactl('list', 'short', 'modules').catch(() => '')
    for (const line of modules.split('\n')) {
      const [index, name, args] = line.split('\t')
      if (name === 'module-null-sink' && /\bsink_name=meeting_/.test(args ?? ''))
        await this.pactl('unload-module', index!).catch(() => undefined)
    }
  }

  private answers(): Promise<boolean> {
    return this.pactl('info').then(
      () => true,
      () => false
    )
  }

  private async pactl(...args: string[]): Promise<string> {
    return (await this.tools.run('pactl', ['-s', this.address, ...args])).toString()
  }
}

/** What one audio read returns before encoding: the chunks, the captions, and whether more are held. */
export interface AudioRead {
  chunks: AudioChunk[]
  captions: MeetingCaption[]
  captionsAfter?: string
  more: boolean
}

/** The captions a meeting holds until read, and where the next read may start. */
export class HeldCaptions {
  private captions: MeetingCaption[] = []
  private settledBefore: string | undefined

  add(batch: CaptionBatch): void {
    this.captions.push(...batch.captions)
    this.captions.splice(0, Math.max(0, this.captions.length - MAX_HELD_CAPTIONS))
    this.settledBefore = batch.settledBefore
  }

  /** At most one reply's captions, and the time before which all have been handed over. */
  take(): { captions: MeetingCaption[]; captionsAfter?: string; more: boolean } {
    const captions = this.captions.splice(0, MEETING_CAPTIONS_MAX)
    const left = this.captions.reduce<string | undefined>(
      (min, c) => (min === undefined || c.at < min ? c.at : min),
      undefined
    )
    const captionsAfter = left ?? this.settledBefore
    return { captions, ...(captionsAfter ? { captionsAfter } : {}), more: this.captions.length > 0 }
  }
}

/** One meeting's audio as its runner sees it. */
export interface MeetingAudioSession {
  // The browser's environment: the server and the meeting's sink.
  readonly env: NodeJS.ProcessEnv
  // Resolves once the sink exists.
  readonly ready: Promise<void>
  startCapture(): void
  addCaptions(batch: CaptionBatch): void
  read(after: number): AudioRead
  // Stops the capture with its last chunk encoded, then removes the sink; safe to call more than once.
  close(): Promise<void>
}

/** A meeting's null sink, its recorder and its captions. */
export class MeetingAudioCapture implements MeetingAudioSession {
  readonly sink: string
  readonly env: NodeJS.ProcessEnv
  readonly ready: Promise<void>
  private module: number | undefined
  private recorder: Recorder | undefined
  private closing: Promise<void> | undefined
  private readonly captions = new HeldCaptions()
  private readonly store = new ChunkStore()

  constructor(
    meetingId: string,
    private readonly options: {
      server: PulseServer
      encode: (pcm: Buffer) => Promise<Buffer>
      log: (line: string) => void
      now?: () => number
    }
  ) {
    this.sink = `meeting_${meetingId.replace(/-/g, '').slice(0, 12)}`
    this.env = { PULSE_SERVER: options.server.address, PULSE_SINK: this.sink }
    this.ready = options.server.loadSink(this.sink).then((index) => {
      this.module = index
    })
    this.ready.catch(() => undefined)
  }

  startCapture(): void {
    if (this.recorder || this.closing) return
    void this.ready.then(
      () => {
        if (this.recorder || this.closing) return
        this.recorder = new Recorder({
          start: () => this.options.server.record(this.sink),
          encode: this.options.encode,
          store: this.store,
          now: this.options.now ?? Date.now,
          log: this.options.log
        })
        this.recorder.start()
      },
      () => undefined
    )
  }

  addCaptions(batch: CaptionBatch): void {
    this.captions.add(batch)
  }

  read(after: number): AudioRead {
    const { chunks, more } = this.store.read(after)
    const held = this.captions.take()
    return { chunks, ...held, more: more || held.more }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.ready.catch(() => undefined)
      await this.recorder?.stop()
      if (this.module !== undefined)
        await this.options.server
          .unload(this.module)
          .catch((error: Error) => this.options.log(`audio: sink ${this.sink} not removed: ${error.message}`))
    })()
    return this.closing
  }
}

/** One audio read in the wire shape of `meeting_audio`; `final` once the meeting is over and nothing is held. */
export function meetingAudioReply(meetingId: string, read: AudioRead | undefined, over: boolean): MeetingAudio {
  return {
    meetingId,
    chunks: (read?.chunks ?? []).map((chunk) => ({
      seq: chunk.seq,
      startedAt: new Date(chunk.startedAt).toISOString(),
      durationMs: chunk.durationMs,
      mime: chunk.mime ?? 'audio/ogg',
      data: chunk.data.toString('base64')
    })),
    captions: read?.captions ?? [],
    ...(read?.captionsAfter ? { captionsAfter: read.captionsAfter } : {}),
    final: over && !read?.more
  }
}
