// The files of a recorded share (google-meeting-service.md §7.6): ffmpeg cuts the page's WebM into parts at full pictures, then adds the sound of the same time. Nothing is encoded again.
import { spawn } from 'node:child_process'
import { open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { EncoderProcess } from './recording.js'

/** A part is cut at the first full picture after this long. */
export const PART_SECONDS = 600

/** A finished part before its sound: its file, and its start and end in seconds from the recording's first picture. */
export interface Segment {
  path: string
  start: number
  end: number
}

export type StartFfmpeg = (args: readonly string[]) => EncoderProcess

export const startFfmpeg: StartFfmpeg = (args) => {
  const child = spawn('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { stdio: ['pipe', 'pipe', 'ignore'] })
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', (code) => resolve(code))
  })
  child.stdin.on('error', () => undefined)
  return { stdin: child.stdin, stdout: child.stdout, exited, kill: () => void child.kill('SIGKILL') }
}

/** Cuts one WebM stream into parts, telling each as soon as it is complete. */
export class PartCutter {
  private readonly process: EncoderProcess
  private rest = ''
  private bytes = 0
  private ending = false
  readonly done: Promise<void>

  constructor(options: {
    dir: string
    name: string
    ffmpeg: StartFfmpeg
    partSeconds?: number
    onSegment: (segment: Segment) => void
    // ffmpeg ended before it was told to.
    onCrash: (detail: string) => void
  }) {
    this.process = options.ffmpeg([
      ...['-f', 'matroska', '-i', 'pipe:0', '-map', '0:v:0', '-c', 'copy', '-f', 'segment'],
      ...['-segment_time', String(options.partSeconds ?? PART_SECONDS), '-reset_timestamps', '1'],
      ...['-segment_format', 'webm', '-segment_list', 'pipe:1', '-segment_list_type', 'csv'],
      join(options.dir, `${options.name}-%d.webm`)
    ])
    this.process.stdout.on('data', (data: Buffer) => {
      const lines = (this.rest + data.toString()).split('\n')
      this.rest = lines.pop()!
      for (const line of lines) {
        const [file, start, end] = line.trim().split(',')
        if (file && Number(end) > Number(start))
          options.onSegment({ path: join(options.dir, basename(file)), start: Number(start), end: Number(end) })
      }
    })
    this.done = this.process.exited.then((code) => {
      if (!this.ending) options.onCrash(`the cutter exited (${code})`)
    })
  }

  /** Bytes given to the cutter so far. */
  get written(): number {
    return this.bytes
  }

  write(data: Buffer): void {
    if (this.ending) return
    this.bytes += data.length
    this.process.stdin.write(data)
  }

  /** Completes the last part; resolves once it has been told. */
  end(): Promise<void> {
    this.ending = true
    this.process.stdin.end()
    const timer = setTimeout(() => this.process.kill(), 30_000)
    timer.unref()
    return this.done.finally(() => clearTimeout(timer))
  }
}

/** Joins a part with the audio from `audioFrom` seconds on, with an index at its front so a player can seek; false when ffmpeg failed. */
export async function addSound(
  ffmpeg: StartFfmpeg,
  part: { video: string; audio: string; audioFrom: number; seconds: number; out: string }
): Promise<boolean> {
  const process = ffmpeg([
    ...['-i', part.video, '-ss', part.audioFrom.toFixed(3), '-t', part.seconds.toFixed(3), '-i', part.audio],
    ...['-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-cues_to_front', '1', '-f', 'webm', part.out]
  ])
  process.stdout.resume()
  process.stdin.end()
  return (await process.exited) === 0
}

/** Writes the largest picture size of a part into its header: a WebM declares its first picture's, and players shrink the rest to it. */
export async function declareSize(path: string, w: number, h: number): Promise<void> {
  if (w < 256 || h < 256 || w > 0xffff || h > 0xffff) return
  const file = await open(path, 'r+')
  try {
    const head = Buffer.alloc(4096)
    const { bytesRead } = await file.read(head, 0, head.length, 0)
    // PixelWidth (0xB0) and PixelHeight (0xBA), each of two bytes.
    for (let i = 0; i + 8 <= bytesRead; i++) {
      if (head[i] !== 0xb0 || head[i + 1] !== 0x82 || head[i + 4] !== 0xba || head[i + 5] !== 0x82) continue
      head.writeUInt16BE(w, i + 2)
      head.writeUInt16BE(h, i + 6)
      await file.write(head, i, 8, i)
      return
    }
  } finally {
    await file.close()
  }
}
