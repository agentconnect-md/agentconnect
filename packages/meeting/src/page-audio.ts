// The call's audio recorded inside the meeting page (meeting-notetaker.md §4.3): Meet's remote streams mixed and cut into standalone webm/Opus files.
import type { MeetingCaption } from '@agentconnect.md/protocol'
import { CHUNK_MS, ChunkStore, HeldCaptions, type AudioRead, type MeetingAudioSession } from './audio.js'
import type { CaptionBatch } from './captions.js'
import type { MeetPage } from './page.js'

/** One recorded chunk: a standalone webm (Opus) file, `startedAt` in epoch ms of the page's clock. */
export interface PageAudioChunk {
  startedAt: number
  durationMs: number
  data: Buffer
}

export const PAGE_AUDIO_MIME = 'audio/webm' as const
// Opus at 32 kbit/s: about 40 KB per chunk, plenty for speech.
const BITS_PER_SECOND = 32_000
// Chunks the page holds between reads; the oldest go first.
const QUEUE_MAX = 30
// A chunk larger than this is not audio the recorder made.
export const PAGE_AUDIO_CHUNK_MAX = 4 * 1024 * 1024

// In-page source text, not a serialised function, for the same reason as page.ts.
export const PAGE_AUDIO_SCRIPT = String.raw`(() => {
  if (globalThis.__acAudio) return true;
  if (typeof AudioContext !== 'function' || typeof MediaRecorder !== 'function') return false;
  const CHUNK_MS = ${CHUNK_MS}, BITS = ${BITS_PER_SECOND}, QUEUE_MAX = ${QUEUE_MAX};
  const ctx = new AudioContext();
  const mix = ctx.createMediaStreamDestination();
  const tapped = new Set();
  const queue = [];
  let recorder = null, error = '';
  // Every live remote audio track Meet plays, from its media elements; the fake microphone's track is never one of them.
  const tap = () => {
    for (const el of document.querySelectorAll('audio, video')) {
      const stream = el.srcObject;
      if (!stream || typeof stream.getAudioTracks !== 'function') continue;
      for (const track of stream.getAudioTracks()) {
        if (tapped.has(track.id) || track.readyState !== 'live' || /fake/i.test(track.label)) continue;
        tapped.add(track.id);
        try { ctx.createMediaStreamSource(new MediaStream([track])).connect(mix); } catch (e) { error = String((e && e.message) || e); }
      }
    }
  };
  const base64 = (bytes) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  // A recorder per chunk, so every chunk is a whole file with its own header.
  const start = () => {
    const r = new MediaRecorder(mix.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: BITS });
    const parts = [];
    const at = Date.now();
    const done = new Promise((resolve) => {
      r.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
      r.onstop = () => {
        const ms = Date.now() - at;
        new Blob(parts, { type: 'audio/webm' }).arrayBuffer().then(
          (buf) => resolve(buf.byteLength ? { startedAt: at, durationMs: ms, data: base64(new Uint8Array(buf)) } : null),
          (e) => { error = String((e && e.message) || e); resolve(null); }
        );
      };
    });
    r.start();
    recorder = { r, at, done };
  };
  // Stopped chunks queue in recording order, and a flush waits for every stop before it.
  let stopped = Promise.resolve();
  const stop = () => {
    const current = recorder;
    recorder = null;
    if (!current) return stopped;
    try { current.r.stop(); } catch (e) { return stopped; }
    stopped = stopped.then(() => current.done).then((chunk) => {
      if (chunk) queue.push(chunk);
      if (queue.length > QUEUE_MAX) queue.shift();
    });
    return stopped;
  };
  // Each read finds new tracks and cuts the chunk once it is long enough; a flush ends the recording with its last chunk.
  globalThis.__acAudio = {
    take(flush) {
      tap();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const out = () => ({ chunks: queue.splice(0), tracks: tapped.size, state: ctx.state, error });
      if (flush) return stop().then(out);
      if (!recorder) start();
      else if (Date.now() - recorder.at >= CHUNK_MS) { stop(); start(); }
      return out();
    }
  };
  return true;
})()`

/** The expression that reads the recorded chunks; `flush` stops the recorder and waits for its last chunk. */
export const pageAudioTake = (flush: boolean): string =>
  `globalThis.__acAudio ? globalThis.__acAudio.take(${flush ? 'true' : 'false'}) : null`

interface Taken {
  chunks: { startedAt: number; durationMs: number; data: string }[]
  tracks: number
  state: string
  error: string
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/** What one read answered, checked; null when the recorder is gone (the world went with a reload). */
export function readAudioTaken(value: unknown): { chunks: PageAudioChunk[]; tracks: number; error: string } | null {
  const taken = value as Partial<Taken> | null
  if (!taken || typeof taken !== 'object' || !Array.isArray(taken.chunks)) return null
  const chunks = taken.chunks.flatMap((chunk) =>
    chunk &&
    Number.isFinite(chunk.startedAt) &&
    Number.isFinite(chunk.durationMs) &&
    chunk.durationMs >= 0 &&
    typeof chunk.data === 'string' &&
    chunk.data.length > 0 &&
    chunk.data.length <= (PAGE_AUDIO_CHUNK_MAX * 4) / 3 + 4 &&
    BASE64.test(chunk.data)
      ? [
          {
            startedAt: chunk.startedAt,
            durationMs: Math.round(chunk.durationMs),
            data: Buffer.from(chunk.data, 'base64')
          }
        ]
      : []
  )
  return {
    chunks,
    tracks: typeof taken.tracks === 'number' ? taken.tracks : 0,
    error: typeof taken.error === 'string' ? taken.error.slice(0, 200) : ''
  }
}

/** Records the call in the page from the first in-call tick and hands each chunk over; its failures are logged only. */
export class PageAudioWatch {
  private injected = false
  private unsupported = false
  private heard = false
  private lastError = ''

  constructor(
    private readonly page: MeetPage,
    private readonly options: {
      deliver: (chunk: PageAudioChunk) => void
      log: (event: string, fields?: Record<string, unknown>) => void
    }
  ) {}

  /** One in-call tick, inside the join's exclusive page work; a failure here never ends the call. */
  async tick(): Promise<void> {
    try {
      if (!this.injected) {
        const installed = await this.page.evaluateIsolated(PAGE_AUDIO_SCRIPT)
        this.injected = installed === true
        if (installed === false && !this.unsupported) {
          this.unsupported = true
          this.options.log('page-audio-unavailable', { why: 'no AudioContext or MediaRecorder in the page' })
        }
        if (!this.injected) return
      }
      await this.take(false)
    } catch (error) {
      this.options.log('page-audio-error', { message: error instanceof Error ? error.message : String(error) })
    }
  }

  /** The last read as the call ends: the recorder stops and its last chunk is handed over. */
  async finish(): Promise<void> {
    if (this.injected) await this.take(true)
  }

  private async take(flush: boolean): Promise<void> {
    const read = readAudioTaken(await this.page.evaluateIsolated(pageAudioTake(flush)))
    if (!read) {
      // The world went with a reload; the next tick records again.
      this.injected = false
      return
    }
    if (read.tracks > 0 && !this.heard) {
      this.heard = true
      this.options.log('page-audio-on', { tracks: read.tracks })
    }
    if (read.error && read.error !== this.lastError) {
      this.lastError = read.error
      this.options.log('page-audio-error', { message: read.error })
    }
    for (const chunk of read.chunks) {
      try {
        this.options.deliver(chunk)
      } catch {
        // A listener's failure is its own.
      }
    }
  }
}

/** A meeting's audio recorded in its page: no sink, no server; chunks arrive from the join's watch. */
export class PageAudioSession implements MeetingAudioSession {
  readonly env: NodeJS.ProcessEnv = {}
  readonly ready: Promise<void> = Promise.resolve()
  private readonly store = new ChunkStore()
  private readonly captions = new HeldCaptions()

  startCapture(): void {
    // The join records from its first in-call tick.
  }

  addChunk(chunk: PageAudioChunk): void {
    this.store.add({ seq: this.store.reserve(), mime: PAGE_AUDIO_MIME, ...chunk })
  }

  addCaptions(batch: CaptionBatch): void {
    this.captions.add(batch)
  }

  read(after: number): AudioRead {
    const { chunks, more } = this.store.read(after)
    const held: { captions: MeetingCaption[]; captionsAfter?: string; more: boolean } = this.captions.take()
    return { chunks, ...held, more: more || held.more }
  }

  async close(): Promise<void> {
    // The join's last read already handed the final chunk over.
  }
}
