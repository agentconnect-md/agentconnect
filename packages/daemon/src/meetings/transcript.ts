// One meeting's transcript as it arrives (meeting-notetaker.md §4.3): chunks transcribed in order, speakers from captions, gaps recorded.
import {
  MEETING_TRANSCRIPT_TEXT_MAX,
  type MeetingAudio,
  type MeetingAudioChunk,
  type ProviderCredential
} from '@agentconnect.md/protocol'
import type { MeetingTranscriptRow } from '../store/meetings.js'
import { TranscriptionError } from '../speech/transcription.js'

/** Waits before each retry of a chunk; past the last, the chunk is a gap. */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000]
/** How long a transcribed chunk waits for the captions that name its speaker. */
export const SPEAKER_WAIT_MS = 60_000
/** Chunks waiting to be transcribed; past this, the oldest becomes a gap. */
const MAX_QUEUED = 90
/** Captions kept for naming, newest kept. */
const MAX_CAPTIONS = 2_000
/** How long a caption block is taken to last, at least and at most, where the next block does not end it. */
const BLOCK_MIN_MS = 3_000
const BLOCK_MAX_MS = 60_000
/** About how long one character of a caption takes to say. */
const MS_PER_CHAR = 70

export interface TranscriberDeps {
  meetingId: string
  append(row: MeetingTranscriptRow): Promise<void>
  /** The organization's `openai` connection; `fresh` asks again past any cache; null when no key is configured. */
  credentials(fresh: boolean): Promise<ProviderCredential | null>
  transcribe(credentials: ProviderCredential, audio: TranscribedAudio, signal: AbortSignal): Promise<string>
  /** When the agent entered the call, the start of a gap before the first chunk. */
  joinedAt(): number | null
  /** Transcription cannot go on: no key, or the key or endpoint refuses it. */
  fatal(detail: string): void
  now(): number
  sleep(ms: number, signal: AbortSignal): Promise<void>
  log: { info(message: string): void; warn(message: string): void }
}

/** One chunk's file and its type, as the desktop sent it. */
export interface TranscribedAudio {
  data: Buffer
  mime: MeetingAudioChunk['mime']
}

interface Chunk {
  seq: number
  startedAt: number
  endedAt: number
  data: string
  mime: MeetingAudioChunk['mime']
}

interface Caption {
  at: number
  speaker: string
  chars: number
}

/** The speaker whose caption blocks overlap `[start, end)` most, or null when none does. */
export function speakerOf(captions: readonly Caption[], start: number, end: number): string | null {
  const overlap = new Map<string, number>()
  for (let i = 0; i < captions.length; i++) {
    const block = captions[i]!
    const said = Math.min(BLOCK_MAX_MS, Math.max(BLOCK_MIN_MS, block.chars * MS_PER_CHAR))
    const next = captions[i + 1]?.at
    const blockEnd = Math.min(block.at + said, next !== undefined && next > block.at ? next : Infinity)
    const shared = Math.min(end, blockEnd) - Math.max(start, block.at)
    if (shared > 0 && block.speaker) overlap.set(block.speaker, (overlap.get(block.speaker) ?? 0) + shared)
  }
  let best: string | null = null
  let most = 0
  for (const [speaker, ms] of overlap) {
    if (ms > most) {
      best = speaker
      most = ms
    }
  }
  return best
}

/** Transcribes a meeting's chunks one at a time and appends them, named by the captions that overlap them. */
export class MeetingTranscriber {
  private received = 0
  private lastEnd: number | undefined
  private queue: Chunk[] = []
  private captions: Caption[] = []
  private captionsAfter: number | undefined
  private observed = false
  private waiting: { row: MeetingTranscriptRow; readyBy: number }[] = []
  private working: Promise<void> | undefined
  private stopped = false
  private abandoned = false
  private failed = false
  private readonly abort = new AbortController()

  constructor(private readonly deps: TranscriberDeps) {}

  /** The last chunk seq received, the `after` of the next read. */
  get lastSeq(): number {
    return this.received
  }

  /** Take one `meeting_audio` reply: its chunks queue for transcription, a seq jump is a gap, its captions name speakers. */
  receive(audio: MeetingAudio): void {
    for (const caption of audio.captions) {
      const at = Date.parse(caption.at)
      if (Number.isFinite(at)) this.captions.push({ at, speaker: caption.speaker.trim(), chars: caption.text.length })
    }
    if (audio.captions.length) this.captions.sort((a, b) => a.at - b.at)
    this.captions.splice(0, Math.max(0, this.captions.length - MAX_CAPTIONS))
    if (audio.captionsAfter !== undefined) {
      this.observed = true
      const after = Date.parse(audio.captionsAfter)
      if (Number.isFinite(after)) this.captionsAfter = Math.max(this.captionsAfter ?? after, after)
    }
    for (const raw of [...audio.chunks].sort((a, b) => a.seq - b.seq)) {
      if (raw.seq <= this.received) continue
      const startedAt = Date.parse(raw.startedAt)
      const chunk: Chunk = {
        seq: raw.seq,
        startedAt,
        endedAt: startedAt + raw.durationMs,
        data: raw.data,
        mime: raw.mime
      }
      // Seqs the desktop skipped are audio it lost: a gap from the last chunk's end to this one's start.
      if (raw.seq > this.received + 1) this.gap(this.received + 1, this.lastEnd ?? this.deps.joinedAt(), startedAt)
      this.received = raw.seq
      this.lastEnd = chunk.endedAt
      if (this.stopped) continue
      this.queue.push(chunk)
      if (this.queue.length > MAX_QUEUED) {
        const dropped = this.queue.shift()!
        this.gap(dropped.seq, dropped.startedAt, dropped.endedAt)
      }
    }
    this.kick()
    void this.flush(false)
  }

  /** Transcribe what is queued, or with `discard` drop it, then append every waiting chunk with the speakers known now. */
  async finish(opts: { discard: boolean }): Promise<void> {
    if (opts.discard) this.stop()
    while (this.working) await this.working
    await this.flush(true)
  }

  /** The meeting is gone from the store: nothing more of it is written. */
  abandon(): void {
    this.stop()
    this.abandoned = true
    this.waiting = []
  }

  /** Stop transcribing: queued chunks are dropped and a request under way is abandoned. */
  stop(): void {
    this.stopped = true
    this.queue = []
    this.abort.abort()
  }

  private gap(seq: number, from: number | null | undefined, to: number): void {
    if (this.abandoned) return
    const start = from ?? to
    this.waiting.push({
      row: {
        meetingId: this.deps.meetingId,
        seq,
        startedAt: start,
        endedAt: Math.max(start, to),
        speaker: null,
        text: null
      },
      readyBy: 0
    })
  }

  private kick(): void {
    if (this.working || this.stopped || this.queue.length === 0) return
    this.working = this.work().finally(() => {
      this.working = undefined
      this.kick()
    })
  }

  private async work(): Promise<void> {
    while (!this.stopped && this.queue.length) {
      const chunk = this.queue[0]!
      const text = await this.transcribe(chunk)
      if (this.queue[0] === chunk) this.queue.shift()
      // Each outcome's size only, never its words, so an empty transcript can be explained from the log.
      if (text !== undefined)
        this.deps.log.info(`meetings: ${this.deps.meetingId} chunk ${chunk.seq} transcribed: ${text.length} chars`)
      if (text === undefined) {
        if (!this.stopped) this.gap(chunk.seq, chunk.startedAt, chunk.endedAt)
      } else if (text && !this.abandoned) {
        const clipped = text.length > MEETING_TRANSCRIPT_TEXT_MAX ? text.slice(0, MEETING_TRANSCRIPT_TEXT_MAX) : text
        this.waiting.push({
          row: {
            meetingId: this.deps.meetingId,
            seq: chunk.seq,
            startedAt: chunk.startedAt,
            endedAt: chunk.endedAt,
            speaker: null,
            text: clipped
          },
          readyBy: this.deps.now() + SPEAKER_WAIT_MS
        })
      }
      await this.flush(false)
    }
  }

  // One chunk's text, retried with backoff while the failure is transient; undefined when given up.
  private async transcribe(chunk: Chunk): Promise<string | undefined> {
    const audio = { data: Buffer.from(chunk.data, 'base64'), mime: chunk.mime }
    let refreshed = false
    for (let attempt = 0; ; attempt++) {
      if (this.stopped) return undefined
      try {
        const credentials = await this.deps.credentials(refreshed)
        if (!credentials) {
          this.fail('The organization has no OpenAI key to transcribe with; add one under Infra → Provider keys.')
          return undefined
        }
        return await this.deps.transcribe(credentials, audio, this.abort.signal)
      } catch (error) {
        if (this.stopped) return undefined
        const kind = error instanceof TranscriptionError ? error.kind : 'transient'
        const message = error instanceof Error ? error.message : String(error)
        // A refusal is checked once more with the key read afresh, in case it was just replaced.
        if (kind === 'refused' && !refreshed) {
          refreshed = true
          continue
        }
        if (kind === 'refused') {
          this.fail(message)
          return undefined
        }
        if (kind === 'chunk' || attempt >= RETRY_DELAYS_MS.length) {
          this.deps.log.warn(`meetings: ${this.deps.meetingId} chunk ${chunk.seq} not transcribed, a gap: ${message}`)
          return undefined
        }
        await this.deps.sleep(RETRY_DELAYS_MS[attempt]!, this.abort.signal)
      }
    }
  }

  private fail(detail: string): void {
    if (this.failed) return
    this.failed = true
    this.stop()
    this.deps.fatal(detail)
  }

  // Append each waiting row whose speaker the captions can settle now, or every one when forced.
  private async flush(force: boolean): Promise<void> {
    const now = this.deps.now()
    const ready = this.waiting.filter(
      ({ row, readyBy }) =>
        force ||
        row.text === null ||
        !this.observed ||
        (this.captionsAfter !== undefined && this.captionsAfter >= row.endedAt) ||
        now >= readyBy
    )
    if (ready.length === 0) return
    this.waiting = this.waiting.filter((entry) => !ready.includes(entry))
    for (const { row } of ready) {
      const speaker = row.text === null ? null : speakerOf(this.captions, row.startedAt, row.endedAt)
      try {
        await this.deps.append({ ...row, speaker })
      } catch (error) {
        this.deps.log.warn(
          `meetings: ${this.deps.meetingId} chunk ${row.seq} not stored: ${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    // Captions older than anything still to be named are no longer needed.
    const oldest = Math.min(
      ...this.waiting.map((entry) => entry.row.startedAt),
      ...this.queue.map((chunk) => chunk.startedAt),
      this.lastEnd ?? Infinity
    )
    const keepFrom = oldest - BLOCK_MAX_MS
    const firstKept = this.captions.findIndex((caption) => caption.at >= keepFrom)
    // Keep the one block before the window too: it may run into it.
    if (firstKept > 1) this.captions.splice(0, firstKept - 1)
  }
}
