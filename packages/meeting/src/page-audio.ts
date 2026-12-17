// The call's audio recorded inside the meeting page (meeting-notetaker.md §4.3): the remote tracks of its RTCPeerConnections, mixed and cut into standalone webm/Opus files.
import type { MeetingCaption } from '@agentconnect.md/protocol'
import { CHUNK_MS, ChunkStore, HeldCaptions, type AudioRead, type MeetingAudioSession } from './audio.js'
import type { CaptionBatch } from './captions.js'
import type { MeetPage } from './page.js'

/** One recorded chunk: a standalone webm (Opus) file, `startedAt` in epoch ms of the page's clock. */
export interface PageAudioChunk {
  startedAt: number
  durationMs: number
  data: Buffer
  // The loudest sample the page measured while recording it, 0 to 1; absent when it could not measure.
  peak?: number
}

export const PAGE_AUDIO_MIME = 'audio/webm' as const
// Opus at 32 kbit/s: about 40 KB per chunk, plenty for speech.
const BITS_PER_SECOND = 32_000
// Chunks the page holds between reads; the oldest go first.
const QUEUE_MAX = 30
// A chunk larger than this is not audio the recorder made.
export const PAGE_AUDIO_CHUNK_MAX = 4 * 1024 * 1024

// How often the page's peer connections are looked up again for tracks added since.
export const PAGE_AUDIO_PEERS_MS = 10_000
// Samples the level meter reads each call: about 0.7 s of the call at 48 kHz.
const METER_SAMPLES = 32_768

// A function declaration as source text, for the same reason as page.ts; `this` is a holder the join keeps, `peers` the page's RTCPeerConnections or null.
export const PAGE_AUDIO_FUNCTION = String.raw`async function (peers, flush) {
  if (typeof AudioContext !== 'function' || typeof MediaRecorder !== 'function') return false;
  const CHUNK_MS = ${CHUNK_MS}, BITS = ${BITS_PER_SECOND}, QUEUE_MAX = ${QUEUE_MAX};
  const message = (e) => String((e && e.message) || e);
  if (!this.audio) {
    const ctx = new AudioContext();
    const mix = ctx.createMediaStreamDestination();
    // Tracks join a bus that feeds both the recorder and a level meter, so each chunk says how loud it was.
    const bus = ctx.createGain();
    bus.connect(mix);
    let meter = null;
    try { meter = ctx.createAnalyser(); meter.fftSize = ${METER_SAMPLES}; bus.connect(meter); } catch (e) { meter = null; }
    this.audio = { ctx, mix, bus, meter, samples: meter ? new Float32Array(meter.fftSize) : null, tracks: [], tapped: new Set(), players: [], queue: [], recorder: null, stopped: Promise.resolve(), error: '' };
  }
  const s = this.audio;
  // Every live remote audio track the call receives; Meet plays them without media elements.
  for (const pc of peers || []) {
    let receivers = [];
    try { receivers = pc.getReceivers(); } catch (e) { continue; }
    for (const r of receivers) {
      const track = r && r.track;
      if (!track || track.kind !== 'audio' || track.readyState !== 'live' || s.tapped.has(track.id)) continue;
      // Counted only once connected, so a failed one is tried again at the next lookup.
      let player = null;
      try {
        const stream = new MediaStream([track]);
        s.ctx.createMediaStreamSource(stream).connect(s.bus);
        // Chrome feeds a remote track to Web Audio only while a media element plays it: a muted one of our own, in no document.
        if (typeof Audio === 'function') {
          player = new Audio();
          player.muted = true;
          player.srcObject = stream;
          const played = player.play();
          if (played && played.catch) played.catch((e) => { s.error = message(e); });
          s.players.push(player);
        }
        s.tapped.add(track.id);
        s.tracks.push(track);
      } catch (e) {
        s.error = message(e);
        if (player) { try { player.srcObject = null; } catch (_) {} s.players = s.players.filter((p) => p !== player); }
      }
    }
  }
  if (s.ctx.state === 'suspended') s.ctx.resume().catch(() => {});
  // The loudest sample now, kept as the running recorder's peak.
  if (s.meter && s.recorder) {
    s.meter.getFloatTimeDomainData(s.samples);
    let peak = 0;
    for (let i = 0; i < s.samples.length; i++) { const v = Math.abs(s.samples[i]); if (v > peak) peak = v; }
    if (peak > s.recorder.peak) s.recorder.peak = peak;
  }
  const base64 = (bytes) => {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(out);
  };
  // A recorder per chunk, so every chunk is a whole file with its own header.
  const start = () => {
    const r = new MediaRecorder(s.mix.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: BITS });
    const parts = [];
    const at = Date.now();
    const rec = { r, at, done: null, peak: 0 };
    rec.done = new Promise((resolve) => {
      r.ondataavailable = (e) => { if (e.data && e.data.size) parts.push(e.data); };
      r.onstop = () => {
        const ms = Date.now() - at;
        new Blob(parts, { type: 'audio/webm' }).arrayBuffer().then(
          (buf) => resolve(buf.byteLength ? { startedAt: at, durationMs: ms, data: base64(new Uint8Array(buf)), peak: s.meter ? rec.peak : null } : null),
          (e) => { s.error = message(e); resolve(null); }
        );
      };
    });
    r.start();
    s.recorder = rec;
  };
  // Stopped chunks queue in recording order, and a flush waits for every stop before it.
  const stop = () => {
    const current = s.recorder;
    s.recorder = null;
    if (!current) return s.stopped;
    try { current.r.stop(); } catch (e) { return s.stopped; }
    s.stopped = s.stopped.then(() => current.done).then((chunk) => {
      if (chunk) s.queue.push(chunk);
      if (s.queue.length > QUEUE_MAX) s.queue.shift();
    });
    return s.stopped;
  };
  // Recording starts with the first track, so no chunk is a header without audio.
  if (flush) await stop();
  else if (!s.recorder) { if (s.tapped.size) start(); }
  else if (Date.now() - s.recorder.at >= CHUNK_MS) { stop(); start(); }
  const muted = s.tracks.filter((t) => t.muted || !t.enabled || t.readyState !== 'live').length;
  return { chunks: s.queue.splice(0), tracks: s.tapped.size, muted, state: s.ctx.state, error: s.error };
}`

interface Taken {
  chunks: { startedAt: number; durationMs: number; data: string; peak?: number | null }[]
  tracks: number
  muted: number
  state: string
  error: string
}

/** What one call answered: the chunks it handed over and the state of the recording. */
export interface AudioTaken {
  chunks: PageAudioChunk[]
  tracks: number
  // Tapped tracks that are muted, disabled or ended now.
  muted: number
  state: string
  error: string
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

/** What one call answered, checked; null when it failed, e.g. with a navigation. */
export function readAudioTaken(value: unknown): AudioTaken | null {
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
            data: Buffer.from(chunk.data, 'base64'),
            ...(typeof chunk.peak === 'number' && chunk.peak >= 0 && chunk.peak <= 64 ? { peak: chunk.peak } : {})
          }
        ]
      : []
  )
  return {
    chunks,
    tracks: typeof taken.tracks === 'number' ? taken.tracks : 0,
    muted: typeof taken.muted === 'number' ? taken.muted : 0,
    state: typeof taken.state === 'string' ? taken.state.slice(0, 20) : '',
    error: typeof taken.error === 'string' ? taken.error.slice(0, 200) : ''
  }
}

/** Records the call in the page from the first in-call tick and hands each chunk over; its failures are logged only. */
export class PageAudioWatch {
  private unsupported = false
  private heard = false
  private lastError = ''
  private peersAt: number | undefined

  constructor(
    private readonly page: MeetPage,
    private readonly options: {
      deliver: (chunk: PageAudioChunk) => void
      log: (event: string, fields?: Record<string, unknown>) => void
      now?: () => number
    }
  ) {}

  /** One in-call tick, inside the join's exclusive page work; a failure here never ends the call. */
  async tick(): Promise<void> {
    try {
      await this.take(false)
    } catch (error) {
      this.error(error instanceof Error ? error.message : String(error))
    }
  }

  /** The last read as the call ends: the recorder stops and its last chunk is handed over. */
  async finish(): Promise<void> {
    await this.take(true)
  }

  private async take(flush: boolean): Promise<void> {
    if (this.unsupported) return
    const now = (this.options.now ?? Date.now)()
    // The peers are looked up until a track is heard, then every PAGE_AUDIO_PEERS_MS for new ones.
    const peers = !this.heard || this.peersAt === undefined || now - this.peersAt >= PAGE_AUDIO_PEERS_MS
    if (peers) this.peersAt = now
    const value = await this.page.callWithPeers(PAGE_AUDIO_FUNCTION, [flush], peers)
    if (value === false) {
      this.unsupported = true
      this.options.log('page-audio-unavailable', { why: 'no AudioContext or MediaRecorder in the page' })
      return
    }
    const read = readAudioTaken(value)
    if (!read) {
      this.error('the page gave no answer')
      return
    }
    if (read.tracks > 0 && !this.heard) {
      this.heard = true
      this.options.log('page-audio-on', { tracks: read.tracks, state: read.state })
    }
    if (read.error) this.error(read.error)
    for (const chunk of read.chunks) {
      // Each chunk's size and level, kept so a silent transcript can be told from a silent recording.
      this.options.log('page-audio-chunk', {
        ms: chunk.durationMs,
        bytes: chunk.data.length,
        peakDb: chunk.peak === undefined ? null : decibels(chunk.peak),
        tracks: read.tracks,
        muted: read.muted,
        state: read.state
      })
      try {
        this.options.deliver(chunk)
      } catch {
        // A listener's failure is its own.
      }
    }
  }

  // Logged once for each new message, so a failure repeated every tick is one line.
  private error(message: string): void {
    if (message === this.lastError) return
    this.lastError = message
    this.options.log('page-audio-error', { message })
  }
}

/** A linear peak in dBFS to one decimal; silence is -100. */
export function decibels(peak: number): number {
  return peak > 0 ? Math.max(-100, Math.round(200 * Math.log10(peak)) / 10) : -100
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
