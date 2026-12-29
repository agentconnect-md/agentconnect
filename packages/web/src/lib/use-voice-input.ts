'use client'

// Voice input's recorder: capture, the cut at pauses, the ordered queue and what a failed segment leaves (webchat-voice-input.md §6.2).

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  WEBCHAT_VOICE_MAX_BYTES,
  voiceRecorderType,
  type VoiceClip,
  type VoiceMimeType,
  type VoiceOutcome,
  type VoiceReason
} from './webchat-voice'

export const VOICE_PAUSE_MS = 600
export const VOICE_SEGMENT_MIN_MS = 1_500
export const VOICE_SEGMENT_MAX_MS = 15_000
export const VOICE_RECORDING_MAX_MS = 5 * 60_000
export const VOICE_QUEUE_MAX = 8
// The waveform's RMS at and above which the speaker is speaking; the measured runs used this value (§10.5).
export const VOICE_LEVEL_THRESHOLD = 0.01
const TICK_MS = 20
// A tick this late on a hidden page means its slowed timer: the level was not read often enough to find a pause.
export const VOICE_SLOW_TICK_MS = 250
// A tick this late means the page was paused, by a closed lid or a locked screen, and has come back.
export const VOICE_STALL_MS = 3_000

/** A level as a bar's share of the waveform's height: 0 below the speech threshold, then by the logarithm up to 1 near full scale. */
export function voiceBar(level: number): number {
  if (!(level >= VOICE_LEVEL_THRESHOLD)) return 0
  return Math.min(1, Math.max(0.15, (Math.log10(level) + 2) / 1.5))
}
const TIMESLICE_MS = 250
// A forced cut leaves this much of the byte budget for the chunk still to come.
export const VOICE_CUT_BYTES = WEBCHAT_VOICE_MAX_BYTES - 16 * 1024
const NOTICE_KEY = 'ac.voice-notice'

export type VoiceState = 'idle' | 'requesting' | 'recording' | 'finishing' | 'error'
export type VoiceError = 'denied' | 'no-microphone' | VoiceReason
/** Why a recording ended by itself, or what it left out. */
export type VoiceNote = 'limit' | 'behind' | 'too-long' | 'hidden' | 'lost'

export interface VoiceSnapshot {
  state: VoiceState
  error?: VoiceError
  note?: VoiceNote
  /** A failed segment and the ones behind it are held, and Retry sends them. */
  retry: boolean
  /** The notice before this browser's first recording is showing. */
  confirming: boolean
  /** Segments cut and not text yet. */
  pending: number
  /** Send was pressed over the open recording and leaves once its last phrases are text. */
  sendAfter: boolean
  startedAt?: number
}

const IDLE: VoiceSnapshot = { state: 'idle', retry: false, confirming: false, pending: 0, sendAfter: false }
const FAILED: VoiceOutcome = { ok: false, reason: 'failed' }

export interface VoiceStream {
  getTracks(): Array<{ stop(): void }>
}
export interface VoiceRecorder {
  mimeType: string
  ondataavailable: ((event: { data: Blob }) => void) | null
  onstop: (() => void) | null
  start(timeslice: number): void
  stop(): void
}
export interface VoiceMeter {
  attach(stream: VoiceStream): void
  level(): number
  close(): void
}
/** What the recorder takes from the browser, replaced in tests. */
export interface VoiceEnv {
  getStream(): Promise<VoiceStream>
  recorder(stream: VoiceStream): VoiceRecorder
  meter(): VoiceMeter
  hidden(): boolean
  onHidden(listener: () => void): () => void
  noticeSeen(): boolean
  markNoticeSeen(): void
  /** The one call at the provider, shared by every recorder of the page: the relay and the daemon take one at a time, so a second composer's clip waits its turn, and so does the next clip after a discarded one. */
  flight: { current: Promise<unknown> }
}
/** What a composer gives the recorder: where a clip goes and where its text lands. */
export interface VoiceBinding {
  /** `signal` aborts when the clip's audio is discarded; a clip not yet on the wire must then not be sent. */
  transcribe(clip: VoiceClip, signal: AbortSignal): Promise<VoiceOutcome>
  insert(text: string): void
  onUnavailable?(): void
}

interface Segment {
  recorder: VoiceRecorder
  chunks: Blob[]
  bytes: number
  startedAt: number
  lastLoud: number
  spoke: boolean
  /** The recorder stopped, by request or because the microphone went away. */
  ended: boolean
  /** The segment's file, there once the recorder has stopped. */
  cut: Promise<Blob>
  /** Make the file from the chunks so far; once. */
  finish(): void
}
interface Live {
  stream: VoiceStream
  meter: VoiceMeter
  timer: ReturnType<typeof setInterval>
  startedAt: number
  lastTick: number
  /** The loudest reading since the waveform last asked. */
  peak: number
  segment?: Segment
}

function browserMeter(): VoiceMeter {
  let context: AudioContext | undefined
  try {
    context = new AudioContext()
  } catch {
    context = undefined
  }
  let analyser: AnalyserNode | undefined
  let samples: Float32Array<ArrayBuffer> | undefined
  return {
    attach(stream) {
      if (!context) return
      void context.resume().catch(() => undefined)
      analyser = context.createAnalyser()
      analyser.fftSize = 1024
      context.createMediaStreamSource(stream as MediaStream).connect(analyser)
      samples = new Float32Array(analyser.fftSize)
    },
    level() {
      // ponytail: with no running audio context every moment reads as speech, so segments end at the time limit alone.
      if (!context || context.state !== 'running' || !analyser || !samples) return 1
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += sample * sample
      return Math.sqrt(sum / samples.length)
    },
    close() {
      void context?.close().catch(() => undefined)
    }
  }
}

const browserEnv: VoiceEnv = {
  flight: { current: Promise.resolve() },
  getStream: () =>
    navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
    }),
  recorder: (stream) =>
    new MediaRecorder(stream as MediaStream, {
      mimeType: voiceRecorderType(globalThis),
      audioBitsPerSecond: 16_000
    }) as unknown as VoiceRecorder,
  meter: browserMeter,
  hidden: () => document.hidden,
  onHidden(listener) {
    const onChange = (): void => {
      if (document.hidden) listener()
    }
    document.addEventListener('visibilitychange', onChange)
    return () => document.removeEventListener('visibilitychange', onChange)
  },
  noticeSeen() {
    try {
      return localStorage.getItem(NOTICE_KEY) === '1'
    } catch {
      return false
    }
  },
  markNoticeSeen() {
    try {
      localStorage.setItem(NOTICE_KEY, '1')
    } catch {
      // A browser that refuses storage shows the notice again next time.
    }
  }
}

async function clipOf(blob: Blob): Promise<VoiceClip> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return { mimeType: blob.type.split(';')[0] as VoiceMimeType, data: btoa(binary) }
}

// One recording runs at a time on a page, whichever composer started it.
let recording: VoiceInput | null = null
/** The recorder that holds the microphone or is asking for it; Escape is its before it is one's that is only finishing. */
export function capturingVoice(): VoiceInput | null {
  const state = recording?.getSnapshot().state
  return state === 'requesting' || state === 'recording' ? recording : null
}

export class VoiceInput {
  private snapshot: VoiceSnapshot = IDLE
  private readonly listeners = new Set<() => void>()
  private binding: VoiceBinding | undefined
  private live: Live | undefined
  private queue: Array<Promise<Blob>> = []
  private sending = false
  // Raised whenever held audio is dropped, so an answer that comes later is ignored.
  private generation = 0
  // Aborted with each raise of the generation, so a clip still waiting for its socket is never sent.
  private abort = new AbortController()
  private attempt = 0
  // Watches for the page being hidden while the microphone is being asked for; a recording that has begun goes on behind another tab.
  private unwatch: (() => void) | undefined

  constructor(private readonly env: VoiceEnv = browserEnv) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  readonly getSnapshot = (): VoiceSnapshot => this.snapshot
  /** A message does not leave while this is true; Send then ends the recording and waits (`sendAfter`). */
  readonly isOpen = (): boolean => this.snapshot.state === 'recording' || this.snapshot.state === 'finishing'

  bind(binding: VoiceBinding | undefined): void {
    this.binding = binding
  }

  /** Begin a recording, or show the notice first in a browser that has not recorded yet. */
  start(): void {
    if (this.snapshot.state === 'requesting' || this.isOpen()) return
    if (!this.env.noticeSeen()) return this.set({ confirming: true })
    this.begin()
  }

  confirm(): void {
    if (!this.snapshot.confirming) return
    this.env.markNoticeSeen()
    this.begin()
  }

  dismiss(): void {
    if (this.snapshot.confirming) this.set({ confirming: false })
  }

  /** End the recording and let what is queued become text. */
  stop(): void {
    this.end()
  }

  /** End the recording and discard everything that is not text yet. */
  cancel(): void {
    if (this.snapshot.state !== 'requesting' && !this.isOpen()) return
    this.attempt++
    this.discard()
    this.set({ state: 'idle', startedAt: undefined, pending: 0, sendAfter: false })
  }

  /** Send over an open recording: end it as Stop does, and say that a send waits for what is still on its way. */
  sendAfter(): void {
    if (!this.isOpen()) return
    this.set({ sendAfter: true })
    this.end()
  }

  /** The send that waited has left. */
  sent(): void {
    if (this.snapshot.sendAfter) this.set({ sendAfter: false })
  }

  retry(): void {
    if (!this.snapshot.retry) return
    this.set({ state: 'finishing', error: undefined, retry: false })
    void this.pump()
  }

  /** The draft was sent: Retry and its audio belong to that draft and go with it. */
  withdraw(): void {
    if (this.snapshot.state === 'requesting' || this.isOpen()) return
    if (this.snapshot === IDLE) return
    this.drop()
    this.set(IDLE)
  }

  /** The conversation or thread changed, or the composer went away. */
  reset(): void {
    this.attempt++
    this.discard()
    this.set(IDLE)
  }

  /** The loudest level since the last call, for the waveform; 0 with no recording. */
  level(): number {
    const peak = this.live?.peak ?? 0
    if (this.live) this.live.peak = 0
    return peak
  }

  private set(patch: Partial<VoiceSnapshot>): void {
    this.snapshot = patch === IDLE ? IDLE : { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  private begin(): void {
    if (recording && recording !== this) recording.end()
    recording = this
    // A new recording withdraws Retry and releases its audio.
    this.drop()
    // Made inside the click, where a browser lets an audio context start.
    const meter = this.env.meter()
    const attempt = ++this.attempt
    this.snapshot = IDLE
    this.set({ state: 'requesting' })
    // Watched before the microphone is asked for: a page hidden while the browser's prompt is open must not start recording behind it.
    this.stopWatching()
    this.unwatch = this.env.onHidden(() => this.end('hidden'))
    this.env.getStream().then(
      (stream) => {
        const hidden = attempt === this.attempt && this.env.hidden()
        if (attempt !== this.attempt || hidden) {
          meter.close()
          for (const track of stream.getTracks()) track.stop()
          if (hidden) this.end('hidden')
          return
        }
        this.stopWatching()
        const now = Date.now()
        this.live = {
          stream,
          meter,
          timer: setInterval(() => this.tick(), TICK_MS),
          startedAt: now,
          lastTick: now,
          peak: 0
        }
        // Held as the live recording first, so a meter or a recorder that refuses the stream still has its tracks stopped.
        try {
          meter.attach(stream)
          this.openSegment()
        } catch {
          this.release()
          return this.set({ state: 'error', error: 'no-microphone' })
        }
        this.set({ state: 'recording', startedAt: now })
      },
      (error: unknown) => {
        meter.close()
        if (attempt !== this.attempt) return
        this.stopWatching()
        const name = (error as { name?: unknown } | null)?.name
        const denied = name === 'NotAllowedError' || name === 'SecurityError'
        this.set({ state: 'error', error: denied ? 'denied' : 'no-microphone' })
      }
    )
  }

  private openSegment(): void {
    const live = this.live
    if (!live) return
    const recorder = this.env.recorder(live.stream)
    const now = Date.now()
    let settle!: (blob: Blob) => void
    const cut = new Promise<Blob>((resolve) => (settle = resolve))
    const segment: Segment = {
      recorder,
      chunks: [],
      bytes: 0,
      startedAt: now,
      lastLoud: now,
      spoke: false,
      ended: false,
      cut,
      finish: () => {
        segment.ended = true
        settle(new Blob(segment.chunks, { type: recorder.mimeType.split(';')[0] }))
      }
    }
    // Set when the recorder is made, not when it is asked to stop: a microphone that goes away stops it unasked, and that stop is the only one it sends.
    recorder.onstop = () => {
      if (segment.ended) return
      segment.finish()
      if (this.live?.segment === segment) this.end('lost')
    }
    recorder.ondataavailable = (event) => {
      if (!event.data.size) return
      segment.chunks.push(event.data)
      segment.bytes += event.data.size
      if (live.segment === segment && segment.bytes >= VOICE_CUT_BYTES) this.cut()
    }
    // Started before it becomes the segment in progress: a recorder that refuses to start leaves none behind.
    recorder.start(TIMESLICE_MS)
    live.segment = segment
  }

  /** Stop the segment in progress; a kept one that held speech joins the queue in the order it was cut. */
  private closeSegment(keep: boolean): void {
    const segment = this.live?.segment
    if (!this.live || !segment) return
    // Whatever closes it, a segment with a stretch nobody read the level in is not known to be silence.
    if (this.blind(this.unheard(this.live, segment, Date.now()))) segment.spoke = true
    this.live.segment = undefined
    // A recorder that already stopped refuses a second stop and sends no second event; one that refuses this stop sends none either.
    if (!segment.ended) {
      try {
        segment.recorder.stop()
      } catch {
        segment.finish()
      }
    }
    // A segment in which the level never reached the threshold is silence and is not sent.
    if (!keep || !segment.spoke) return
    this.queue.push(segment.cut)
    this.set({ pending: this.queue.length })
    void this.pump()
  }

  private cut(): void {
    this.closeSegment(true)
    // More than the limit waiting unsent means transcription is not keeping up.
    if (this.queue.length - (this.sending ? 1 : 0) > VOICE_QUEUE_MAX) return this.end('behind')
    try {
      this.openSegment()
    } catch {
      // No recorder for the next segment: the microphone is released and what was said so far still becomes text.
      this.end('lost')
    }
  }

  /** How long this segment has gone without a level reading. */
  private unheard(live: Live, segment: Segment, now: number): number {
    return now - Math.max(live.lastTick, segment.startedAt)
  }

  /** Whether a stretch that long without a reading is one the level cannot speak for: a pause of the page, or a hidden page's slowed timer; a busy visible page reads late and is neither. */
  private blind(late: number): boolean {
    return late >= VOICE_STALL_MS || (late >= VOICE_SLOW_TICK_MS && this.env.hidden())
  }

  private tick(): void {
    const live = this.live
    const segment = live?.segment
    if (!live || !segment) return
    const now = Date.now()
    // Counted within this segment: one opened by a cut that ran before this late reading has missed nothing.
    const late = this.unheard(live, segment, now)
    live.lastTick = now
    const level = live.meter.level()
    live.peak = Math.max(live.peak, level)
    // A background page reads the level too rarely to trust it: the segment is sent as speech and ends at the time limit alone.
    const slow = this.blind(late)
    if (slow || level >= VOICE_LEVEL_THRESHOLD) {
      segment.spoke = true
      segment.lastLoud = now
    }
    if (now - live.startedAt >= VOICE_RECORDING_MAX_MS) return this.end('limit')
    // A page that was paused goes on in a new segment; the one that spans the pause is sent if it fits the budget.
    if (late >= VOICE_STALL_MS) return this.cut()
    const length = now - segment.startedAt
    const paused = !slow && length >= VOICE_SEGMENT_MIN_MS && now - segment.lastLoud >= VOICE_PAUSE_MS
    if (paused || length >= VOICE_SEGMENT_MAX_MS) this.cut()
  }

  private end(note?: VoiceNote): void {
    if (this.snapshot.state === 'requesting') {
      this.attempt++
      this.stopWatching()
      return this.set({ state: 'idle', ...(note ? { note } : {}) })
    }
    if (this.snapshot.state !== 'recording') return
    this.closeSegment(true)
    this.release()
    this.set({
      state: this.queue.length ? 'finishing' : 'idle',
      startedAt: undefined,
      ...(note ? { note } : {})
    })
  }

  /** Every way out of a recording stops the tracks, so the browser's indicator never outlives it. */
  private release(): void {
    this.stopWatching()
    const live = this.live
    if (!live) return
    this.live = undefined
    clearInterval(live.timer)
    live.meter.close()
    for (const track of live.stream.getTracks()) track.stop()
    if (recording === this) recording = null
  }

  private stopWatching(): void {
    this.unwatch?.()
    this.unwatch = undefined
  }

  private discard(): void {
    this.closeSegment(false)
    this.release()
    this.drop()
  }

  /** Let go of every clip that is not text yet, the one in flight included. */
  private drop(): void {
    this.generation++
    this.queue = []
    this.abort.abort()
    this.abort = new AbortController()
  }

  private shift(): void {
    this.queue.shift()
    this.set({ pending: this.queue.length })
  }

  private async pump(): Promise<void> {
    if (this.sending) return
    this.sending = true
    try {
      while (this.queue.length) {
        const generation = this.generation
        const { signal } = this.abort
        const blob = await this.queue[0]!
        if (generation !== this.generation) continue
        if (!blob.size) {
          this.shift()
          continue
        }
        // A page the browser suspended can hand over one chunk far past its timeslice; the relay would refuse it.
        if (blob.size > WEBCHAT_VOICE_MAX_BYTES) {
          this.shift()
          // Why the recording ended is kept: this one only says that a part is missing, and a send that waited is forgotten with it.
          this.set({ note: this.snapshot.note ?? 'too-long', sendAfter: false })
          continue
        }
        const clip = await clipOf(blob)
        if (generation !== this.generation) continue
        const { flight } = this.env
        const call = flight.current.then(() => this.binding?.transcribe(clip, signal) ?? FAILED)
        flight.current = call.catch(() => undefined)
        const outcome = await call.catch(() => FAILED)
        if (generation !== this.generation) continue
        if (!outcome.ok) return this.fail(outcome.reason)
        this.shift()
        this.binding?.insert(outcome.text)
      }
    } finally {
      this.sending = false
    }
    if (this.snapshot.state === 'finishing') this.set({ state: 'idle' })
  }

  private fail(reason: VoiceReason): void {
    if (reason === 'failed') {
      // The failed segment and the queue stay for Retry, and the segment in progress joins them.
      this.closeSegment(true)
      this.release()
      return this.set({ state: 'error', error: 'failed', retry: true, startedAt: undefined, sendAfter: false })
    }
    this.discard()
    if (reason === 'unavailable') this.binding?.onUnavailable?.()
    this.set({ state: 'error', error: reason, retry: false, startedAt: undefined, pending: 0, sendAfter: false })
  }
}

/** One recorder for a composer, made once and touching no browser API until it starts. */
export function useVoiceInput(): VoiceInput {
  return useState(() => new VoiceInput())[0]
}

export function useVoiceSnapshot(voice: VoiceInput): VoiceSnapshot {
  return useSyncExternalStore(voice.subscribe, voice.getSnapshot, () => IDLE)
}

/** Whether a recording is open or its last phrases are still arriving. */
export function useVoiceOpen(voice: VoiceInput): boolean {
  return useSyncExternalStore(voice.subscribe, voice.isOpen, () => false)
}

/** Runs `send` once a send pressed over a recording has its last phrases in the draft; true while that send waits. */
export function useSendAfterVoice(voice: VoiceInput, send: () => void): boolean {
  const { sendAfter, state } = useVoiceSnapshot(voice)
  const latest = useRef(send)
  latest.current = send
  // An effect and not a callback from the recorder: the last phrase has rendered into the draft by the time it runs.
  useEffect(() => {
    if (!sendAfter || state !== 'idle') return
    voice.sent()
    latest.current()
  }, [sendAfter, state, voice])
  return sendAfter
}
