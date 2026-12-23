// Utterances (google-meeting-service.md §7.2): one source's 16 kHz s16le PCM cut at pauses, with trailing silence trimmed and silence between never sent.
import { SAMPLE_RATE } from '../audio.js'
import { dbfs } from './level.js'

/** The voice-activity frame: each is speech or not by its level. */
export const FRAME_MS = 30
/** Sound kept before the first speech frame, so a soft onset is not clipped. */
export const LEAD_MS = 300
/** Silence kept after the last speech frame. */
export const TAIL_MS = 300
/** An utterance with less speech than this, such as a click, is dropped. */
export const MIN_SPEECH_MS = 150
/** A long utterance is cut at its quietest frame within this much of its end. */
export const CUT_WINDOW_MS = 2000

const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000
const FRAME_BYTES = FRAME_SAMPLES * 2

export interface UtteranceLimits {
  // Silence that ends an utterance.
  silenceMs: number
  // The longest utterance; a longer one goes on as the next.
  maxMs: number
  // A frame above this level is speech.
  thresholdDb: number
}

/** One cut: its first sample's index in the source's stream, and its PCM. */
export interface Utterance {
  startSample: number
  pcm: Buffer
}

interface Frame {
  pcm: Buffer
  db: number
}

/** Cuts one source's PCM into utterances as it arrives; `flush` ends the one in progress. */
export class UtteranceCutter {
  private carry = Buffer.alloc(0)
  // Frames consumed so far: the index of the next frame.
  private next = 0
  // The current utterance's frames and the index of its first; idle, the last few frames as its lead.
  private frames: Frame[] = []
  private first = 0
  private speaking = false
  private speech = 0
  // Frames since the last speech frame.
  private quiet = 0

  constructor(private readonly limits: UtteranceLimits) {}

  /** Takes PCM in any sizes; answers the utterances it ended. */
  push(pcm: Buffer): Utterance[] {
    const out: Utterance[] = []
    let data = this.carry.length ? Buffer.concat([this.carry, pcm]) : pcm
    let offset = 0
    for (; offset + FRAME_BYTES <= data.length; offset += FRAME_BYTES) {
      const frame = Buffer.from(data.subarray(offset, offset + FRAME_BYTES))
      this.frame({ pcm: frame, db: level(frame) }, out)
    }
    data = data.subarray(offset)
    this.carry = Buffer.from(data)
    return out
  }

  /** Ends the utterance in progress, as when its source goes or the capture stops. */
  flush(): Utterance[] {
    const out: Utterance[] = []
    // The part frame left over is the source's last sound.
    if (this.speaking && this.carry.length >= 2 && !this.quiet)
      this.frames.push({ pcm: this.carry.subarray(0, this.carry.length - (this.carry.length % 2)), db: 0 })
    this.carry = Buffer.alloc(0)
    if (this.speaking) this.end(out)
    this.frames = []
    this.first = this.next
    return out
  }

  /** Ends the utterance in progress at its quietest frame lately, so no word is split; what follows is dropped. */
  cutShort(): Utterance[] {
    const out: Utterance[] = []
    if (this.speaking && this.frames.length > 1) this.split(out)
    this.carry = Buffer.alloc(0)
    this.frames = []
    this.first = this.next
    this.speaking = false
    this.speech = 0
    this.quiet = 0
    return out
  }

  /** Whether an utterance is in progress. */
  get active(): boolean {
    return this.speaking
  }

  private frame(frame: Frame, out: Utterance[]): void {
    const voiced = frame.db > this.limits.thresholdDb
    this.frames.push(frame)
    this.next++
    if (!this.speaking) {
      if (voiced) {
        this.speaking = true
        this.speech = 1
        this.quiet = 0
        return
      }
      const lead = Math.round(LEAD_MS / FRAME_MS)
      if (this.frames.length > lead) this.frames.splice(0, this.frames.length - lead)
      this.first = this.next - this.frames.length
      return
    }
    if (voiced) {
      this.speech++
      this.quiet = 0
    } else this.quiet++
    if (this.quiet * FRAME_MS >= this.limits.silenceMs) {
      this.end(out)
      return
    }
    if (this.frames.length * FRAME_MS >= this.limits.maxMs) this.split(out)
  }

  // Ends at the silence: trailing silence beyond the tail is dropped, and what follows becomes the next lead.
  private end(out: Utterance[]): void {
    const keep = Math.min(this.frames.length, this.frames.length - this.quiet + Math.round(TAIL_MS / FRAME_MS))
    if (this.speech * FRAME_MS >= MIN_SPEECH_MS)
      out.push({
        startSample: this.first * FRAME_SAMPLES,
        pcm: Buffer.concat(this.frames.slice(0, keep).map((f) => f.pcm))
      })
    const lead = Math.round(LEAD_MS / FRAME_MS)
    this.frames = this.frames.slice(Math.max(keep, this.frames.length - lead))
    this.first = this.next - this.frames.length
    this.speaking = false
    this.speech = 0
    this.quiet = 0
  }

  // At the longest: cut after the quietest frame of the last two seconds, and the rest goes on as the next utterance.
  private split(out: Utterance[]): void {
    const window = Math.min(this.frames.length - 1, Math.round(CUT_WINDOW_MS / FRAME_MS))
    let cut = this.frames.length - 1
    for (let i = this.frames.length - window; i < this.frames.length; i++)
      if (this.frames[i]!.db < this.frames[cut]!.db) cut = i
    const head = this.frames.slice(0, cut + 1)
    if (head.filter((f) => f.db > this.limits.thresholdDb).length * FRAME_MS >= MIN_SPEECH_MS)
      out.push({ startSample: this.first * FRAME_SAMPLES, pcm: Buffer.concat(head.map((f) => f.pcm)) })
    this.frames = this.frames.slice(cut + 1)
    this.first += cut + 1
    this.speech = this.frames.filter((f) => f.db > this.limits.thresholdDb).length
    let quiet = 0
    for (let i = this.frames.length - 1; i >= 0 && !(this.frames[i]!.db > this.limits.thresholdDb); i--) quiet++
    this.quiet = quiet
    if (!this.speech) {
      this.speaking = false
      this.quiet = 0
    }
  }
}

/** A frame's RMS level in dBFS. */
export function level(frame: Buffer): number {
  let sum = 0
  for (let i = 0; i + 1 < frame.length; i += 2) {
    const v = frame.readInt16LE(i)
    sum += v * v
  }
  return dbfs(sum, frame.length / 2)
}
