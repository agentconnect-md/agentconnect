// Speaker audio in the runner (google-meeting-service.md §7.2): the page's drained items checked and bounded, cut per source, and named from Meet's directory.
import { inflateRawSync, inflateSync } from 'node:zlib'
import { readCollectionsEvent, readSyncResponse, type MeetDevice } from '../meet-devices.js'
import { SPEAKER_RATE } from '../speaker-script.js'
import { FRAME_MS, level, UtteranceCutter, type UtteranceLimits } from './utterance.js'

/** Sources the runner follows in one attempt; more are dropped. */
export const SOURCES_MAX = 50
/** The most audio one item may carry: a second. */
export const ITEM_AUDIO_MAX_BYTES = SPEAKER_RATE * 2
/** Devices kept in the directory; Meet's own limit on a call is lower. */
const DEVICES_MAX = 1000
/** How long audible speaker audio is remembered for the fallback test. */
const AUDIBLE_KEEP_MS = 60_000

const SAMPLES_PER_MS = SPEAKER_RATE / 1000
const SOURCE = /^[cr]\d{1,12}$/

/** One speaker's utterance, before encoding; `name` is Meet's, absent when its source maps to no participant. */
export interface SpeakerUtterance {
  source: string
  startedAt: number
  durationMs: number
  pcm: Buffer
  name?: string
}

interface Source {
  cutter: UtteranceCutter
  // Wall time of the source's sample 0, and the samples given to its cutter.
  anchor: number
  written: number
}

export class SpeakerAudio {
  private readonly sources = new Map<string, Source>()
  private readonly devices = new Map<string, MeetDevice>()
  private readonly labels = new Map<string, string>()
  private readonly streams = new Map<string, string>()
  // Audible ms per wall-clock second.
  private readonly audible = new Map<number, number>()
  private dropped = false
  private stopped = false
  /** Whether the page script has answered a drain. */
  running = false
  /** Audio tracks the page reads now. */
  tracks = 0

  constructor(
    private readonly options: {
      limits: UtteranceLimits
      onUtterance: (utterance: SpeakerUtterance) => void
      log: (event: string, fields?: Record<string, unknown>) => void
    }
  ) {}

  /** Takes one drain's answer; anything malformed is skipped. */
  take(answer: unknown): void {
    if (this.stopped || typeof answer !== 'string') return
    let parsed: { tracks?: unknown; items?: unknown }
    try {
      parsed = JSON.parse(answer) as typeof parsed
    } catch {
      return
    }
    if (!this.running) this.options.log('speaker-script-answered', { tracks: parsed.tracks })
    this.running = true
    if (typeof parsed.tracks === 'number') this.tracks = parsed.tracks
    if (!Array.isArray(parsed.items)) return
    for (const item of parsed.items as Record<string, unknown>[]) {
      if (!item || typeof item !== 'object') continue
      try {
        if (item.k === 'a') this.audio(item.s, item.at, item.p)
        else if (item.k === 'c' && typeof item.b === 'string') this.collections(Buffer.from(item.b, 'base64'))
        else if (item.k === 's' && typeof item.t === 'string') this.add(readSyncResponse(Buffer.from(item.t, 'base64')))
      } catch (error) {
        this.options.log('speaker-item-skipped', { kind: String(item.k), error: (error as Error).name })
      }
    }
  }

  /** Ends the utterances of sources quiet for the silence limit. */
  tick(now: number): void {
    for (const [key, source] of this.sources) {
      if (!source.cutter.active) continue
      const end = source.anchor + source.written / SAMPLES_PER_MS
      if (now - end >= this.options.limits.silenceMs) this.emit(key, source, source.cutter.flush())
    }
  }

  /** Ends every utterance in progress, as the call ends. */
  flush(): void {
    for (const [key, source] of this.sources) this.emit(key, source, source.cutter.flush())
  }

  /** Stops for the rest of the attempt; what is in progress is dropped. */
  stop(): void {
    this.stopped = true
    this.sources.clear()
  }

  /** The audible speaker audio, in ms, within one wall-clock second. */
  audibleIn(second: number): number {
    return this.audible.get(second) ?? 0
  }

  /** The name Meet shows for a source's participant, numbered when another showed it first; undefined when unknown. */
  name(source: string): string | undefined {
    if (!source.startsWith('c')) return undefined
    const deviceId = this.streams.get(source.slice(1))
    let device = deviceId ? this.devices.get(deviceId) : undefined
    // A screen share speaks for its presenter.
    if (device?.parentDeviceId) device = this.devices.get(device.parentDeviceId) ?? device
    return device ? this.labels.get(device.deviceId) : undefined
  }

  private audio(s: unknown, at: unknown, p: unknown): void {
    if (typeof s !== 'string' || !SOURCE.test(s) || typeof at !== 'number' || !Number.isFinite(at)) return
    if (typeof p !== 'string' || p.length > Math.ceil(ITEM_AUDIO_MAX_BYTES / 3) * 4) return
    const pcm = Buffer.from(p, 'base64')
    if (pcm.length === 0 || pcm.length % 2 || pcm.length > ITEM_AUDIO_MAX_BYTES) return
    let source = this.sources.get(s)
    if (!source) {
      if (this.sources.size >= SOURCES_MAX) {
        if (!this.dropped) this.options.log('speaker-sources-full', { max: SOURCES_MAX })
        this.dropped = true
        return
      }
      source = this.fresh(at)
      this.sources.set(s, source)
    }
    this.audibleFrames(at, pcm)
    const gap = Math.round((at - source.anchor) * SAMPLES_PER_MS) - source.written
    // A pause longer than an utterance's silence starts the source afresh; a shorter one is silence the cutter hears.
    if (gap > (this.options.limits.silenceMs + 500) * SAMPLES_PER_MS) {
      this.emit(s, source, source.cutter.flush())
      source = this.fresh(at)
      this.sources.set(s, source)
    } else if (gap > 0) this.push(s, source, Buffer.alloc(gap * 2))
    this.push(s, source, pcm)
  }

  private fresh(at: number): Source {
    return { cutter: new UtteranceCutter(this.options.limits), anchor: at, written: 0 }
  }

  private push(key: string, source: Source, pcm: Buffer): void {
    source.written += pcm.length / 2
    this.emit(key, source, source.cutter.push(pcm))
  }

  private emit(key: string, source: Source, cuts: { startSample: number; pcm: Buffer }[]): void {
    for (const cut of cuts) {
      const name = this.name(key)
      this.options.onUtterance({
        source: key,
        startedAt: Math.round(source.anchor + cut.startSample / SAMPLES_PER_MS),
        durationMs: Math.round(cut.pcm.length / 2 / SAMPLES_PER_MS),
        pcm: cut.pcm,
        ...(name ? { name } : {})
      })
    }
  }

  // Only frames the cutter would hear as speech count toward coverage.
  private audibleFrames(at: number, pcm: Buffer): void {
    const frameBytes = FRAME_MS * SAMPLES_PER_MS * 2
    for (let offset = 0; offset < pcm.length; offset += frameBytes) {
      const frame = pcm.subarray(offset, offset + frameBytes)
      if (level(frame) > this.options.limits.thresholdDb)
        this.count(at + offset / 2 / SAMPLES_PER_MS, frame.length / 2 / SAMPLES_PER_MS)
    }
  }

  private count(at: number, ms: number): void {
    for (let t = at, left = ms; left > 0;) {
      const second = Math.floor(t / 1000)
      const part = Math.min(left, (second + 1) * 1000 - t)
      this.audible.set(second, (this.audible.get(second) ?? 0) + part)
      t += part
      left -= part
    }
    const oldest = Math.floor((at - AUDIBLE_KEEP_MS) / 1000)
    for (const second of this.audible.keys()) if (second < oldest) this.audible.delete(second)
  }

  private collections(data: Buffer): void {
    let plain: Buffer
    try {
      plain = inflateSync(data)
    } catch {
      plain = inflateRawSync(data)
    }
    const read = readCollectionsEvent(plain)
    for (const stream of read.streams)
      if (this.streams.has(stream.streamId) || this.streams.size < DEVICES_MAX)
        this.streams.set(stream.streamId, stream.deviceId)
    this.add(read.devices)
  }

  // A person keeps the label of their first sight; a later person showing the same name gets the next number.
  private add(devices: MeetDevice[]): void {
    for (const device of devices) {
      const known = this.devices.get(device.deviceId)
      if (!known && this.devices.size >= DEVICES_MAX) continue
      this.devices.set(device.deviceId, device)
      if (known?.name === device.name && this.labels.has(device.deviceId)) continue
      const person = (d: MeetDevice | undefined) => !!d && !d.self && !d.parentDeviceId
      const taken = person(device)
        ? [...this.labels.entries()].filter(
            ([id, label]) => id !== device.deviceId && person(this.devices.get(id)) && sameName(label, device.name)
          ).length
        : 0
      this.labels.set(device.deviceId, taken ? `${device.name} (${taken + 1})` : device.name)
    }
  }
}

const sameName = (label: string, name: string): boolean =>
  label === name || (label.startsWith(`${name} (`) && /^\(\d+\)$/.test(label.slice(name.length + 1)))
