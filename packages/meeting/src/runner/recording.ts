// One attempt's recording (google-meeting-service.md §7.1, §7.2): the sink's PCM cut into live Ogg Opus utterances or chunks, one continuous Ogg Opus file, and its level.
import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { ChunkStore, Recorder, SAMPLE_RATE, type AudioChunk, type RunningProcess, type Span } from '../audio.js'
import { LevelMeter } from './level.js'
import { UtteranceCutter, type UtteranceLimits } from './utterance.js'

/** A long-running encoder: PCM in on stdin, Ogg out on stdout. */
export interface EncoderProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly exited: Promise<number | null>
  kill(): void
}

/** The arguments of an opusenc that turns s16le mono PCM on stdin into one Ogg Opus stream on stdout, as the chunks are encoded. */
export const STREAM_OPUSENC_ARGS = [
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
  // Pages of 200 ms, so a retry after the call loses at most that much at each edge (§7.2).
  '--max-delay',
  '200',
  '-',
  '-'
]

export const startStreamEncoder = (): EncoderProcess => {
  const child = spawn('opusenc', STREAM_OPUSENC_ARGS, { stdio: ['pipe', 'pipe', 'ignore'] })
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', (code) => resolve(code))
  })
  child.stdin.on('error', () => undefined)
  return { stdin: child.stdin, stdout: child.stdout, exited, kill: () => void child.kill('SIGTERM') }
}

export interface RecordingOptions {
  // The sink monitor's PCM, e.g. parec.
  capture: () => RunningProcess
  encoder: () => EncoderProcess
  encodeChunk: (pcm: Buffer) => Promise<Buffer>
  chunkMs: number
  // Given, the live audio is cut at pauses instead of every `chunkMs` (§7.2).
  utterances?: UtteranceLimits
  // Given, the cuts are held this long unsent while speaker audio is used, until `release` (§7.2).
  holdMs?: number
  now: () => number
  onChunk: (chunk: AudioChunk) => void
  onFile: (data: Buffer) => void
  // Whether the file gets the sound now; while not, it gets digital silence of the same length (§7.5).
  sound: () => boolean
  onLevel: (at: number, db: number) => void
  // The capture or the encoder exited on its own.
  onCrash: (detail: string) => void
  log: (line: string) => void
}

/** Hands each encoded chunk over as it is added, instead of holding it for a reader. */
class Forward extends ChunkStore {
  constructor(private readonly deliver: (chunk: AudioChunk) => void) {
    super(Number.MAX_SAFE_INTEGER)
  }
  override add(chunk: AudioChunk): number {
    this.deliver(chunk)
    return 0
  }
}

export class SlotRecording {
  private recorder: Recorder | undefined
  private encoder: EncoderProcess | undefined
  private stopping = false
  private stopped: Promise<void> | undefined
  private readonly meter: LevelMeter

  constructor(private readonly options: RecordingOptions) {
    this.meter = new LevelMeter((db) => options.onLevel(options.now(), db))
  }

  start(): void {
    if (this.recorder || this.stopping) return
    const encoder = this.options.encoder()
    this.encoder = encoder
    encoder.stdout.on('data', this.options.onFile)
    void encoder.exited.then((code) => {
      if (!this.stopping) this.crash(`the encoder exited (${code})`)
    })
    this.recorder = new Recorder({
      start: () => {
        const capture = this.options.capture()
        capture.stdout.on('data', (data: Buffer) => {
          this.meter.add(data)
          if (!this.stopping) encoder.stdin.write(this.options.sound() ? data : Buffer.alloc(data.length))
        })
        // Registered before the recorder's own handler, so a dead capture is never restarted into a broken file.
        void capture.exited.then((code) => {
          if (!this.stopping) this.crash(`the capture exited (${code})`)
        })
        return capture
      },
      encode: this.options.encodeChunk,
      store: new Forward(this.options.onChunk),
      now: this.options.now,
      log: this.options.log,
      chunkMs: this.options.chunkMs,
      ...(this.options.utterances ? { cutter: () => new UtteranceCutter(this.options.utterances!) } : {}),
      ...(this.options.holdMs ? { holdMs: this.options.holdMs } : {})
    })
    this.recorder.start()
  }

  /** Sends the held mixed audio but for the stretches already `sent`, and all later audio at once. */
  release(sent: Span[]): void {
    this.recorder?.release(sent)
  }

  /** Holds the mixed audio again from here on; false while sound is being cut. */
  hold(): boolean {
    return this.recorder?.hold() ?? false
  }

  /** The level over the window since the last take. */
  level(): number {
    return this.meter.take()
  }

  /** Stops the capture, encodes its last chunk, and closes the file; resolves once every byte is handed over. */
  stop(): Promise<void> {
    this.stopping = true
    this.stopped ??= (async () => {
      await this.recorder?.stop()
      const encoder = this.encoder
      if (!encoder) return
      encoder.stdin.end()
      const done = await Promise.race([
        encoder.exited.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 10_000).unref())
      ])
      if (!done) {
        encoder.kill()
        await encoder.exited
      }
    })()
    return this.stopped
  }

  private crash(detail: string): void {
    if (this.stopping) return
    this.stopping = true
    // Stopped at once, before the recorder's own exit handler can schedule a restart.
    void this.recorder?.stop()
    this.options.log(`recording: ${detail}`)
    this.options.onCrash(detail)
  }
}
