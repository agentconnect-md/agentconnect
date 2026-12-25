// An attempt's audio plumbing (google-meeting-service.md §5.1): its own PulseAudio server and null sink in a directory removed with it.
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PulseServer, opusenc, systemTools, type AudioChunk, type AudioTools, type Span } from '../audio.js'
import { SlotRecording, startStreamEncoder, type EncoderProcess } from './recording.js'
import type { UtteranceLimits } from './utterance.js'

/** What the slot records with; tests pass fakes. */
export interface RecordingHooks {
  chunkMs: number
  utterances?: UtteranceLimits
  holdMs?: number
  onChunk: (chunk: AudioChunk) => void
  onFile: (data: Buffer) => void
  // Whether the file gets the sound now, or silence in its place.
  sound: () => boolean
  onLevel: (at: number, db: number) => void
  onCrash: (detail: string) => void
}

export interface Recording {
  start(): void
  // Hands over the held mixed audio but for the stretches already sent, and later audio at once.
  release(sent: Span[]): void
  // Holds the mixed audio again from here on; false, and nothing changed, in the middle of a sound.
  hold(): boolean
  level(): number
  stop(): Promise<void>
}

export interface SlotMedia {
  // The browser's environment: the server and the attempt's sink.
  readonly env: NodeJS.ProcessEnv
  // The attempt's directory, deleted when this closes.
  readonly dir: string
  recording(hooks: RecordingHooks): Recording
  // Encodes one utterance's PCM as Ogg Opus.
  encode(pcm: Buffer): Promise<Buffer>
  // Removes the sink, stops the server and deletes the attempt's directory; safe to call more than once.
  close(): Promise<void>
}

export type OpenMedia = (attemptId: string) => Promise<SlotMedia>

/** The runner's own directory under the container's private /tmp. */
export const runnerRoot = (): string => join(tmpdir(), 'meeting-runner')

export function systemMedia(options: {
  root?: string
  tools?: AudioTools
  encoder?: () => EncoderProcess
  log: (line: string) => void
}): OpenMedia {
  const tools = options.tools ?? systemTools
  return async (attemptId) => {
    const short = attemptId.replace(/-/g, '').slice(0, 12)
    const dir = join(options.root ?? runnerRoot(), short)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const server = new PulseServer({ dir: join(dir, 'pulse'), tools, log: options.log })
    const sink = `meeting_${short}`
    let closing: Promise<void> | undefined
    const close = (): Promise<void> => {
      closing ??= (async () => {
        await server.close().catch((error: Error) => options.log(`audio: server not stopped: ${error.message}`))
        rmSync(dir, { recursive: true, force: true })
      })()
      return closing
    }
    try {
      await server.loadSink(sink)
    } catch (error) {
      await close()
      throw error
    }
    return {
      dir,
      env: { PULSE_SERVER: server.address, PULSE_SINK: sink },
      recording: (hooks) =>
        new SlotRecording({
          capture: () => server.record(sink),
          encoder: options.encoder ?? startStreamEncoder,
          encodeChunk: opusenc(tools),
          now: Date.now,
          log: options.log,
          ...hooks
        }),
      encode: opusenc(tools),
      close
    }
  }
}

// What the join library leaves in the temporary directories: profiles, private HOMEs and short TMPDIRs.
const LEFTOVER = /^(ac-meeting-profile-|ac-meeting-home-|acm-)/

/** Deletes what an earlier attempt or process of this container left: the runner's directory and the browser's temporary ones. */
export function sweepLeftovers(log: (line: string) => void, root = runnerRoot(), temp = [tmpdir(), '/tmp']): void {
  rmSync(root, { recursive: true, force: true })
  for (const dir of new Set(temp)) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!LEFTOVER.test(name)) continue
      try {
        rmSync(join(dir, name), { recursive: true, force: true })
      } catch (error) {
        log(`sweep: ${name} not removed: ${(error as Error).message}`)
      }
    }
  }
}
