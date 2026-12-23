// The shared screens of one attempt (google-meeting-service.md §7.6): every share recorded into files of its own while the switch is on, and all of it stopped before it can harm the sound.
import { createWriteStream, mkdirSync, rmSync, type WriteStream } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { Clock, TimerHandle } from '@agentconnect.md/connection'
import type { PageScript } from '../join.js'
import { screenDrain, screenScript, TRACKS_MAX, type ScreenCommand, type VideoTrack } from '../screen-script.js'
import { drainName, type ReceiverStats } from '../speaker-script.js'
import { diskFree, DISK_FREE_MIN, MEMORY_MAX, memoryUsed, PLAYED_MIN, PlayedSound } from './resources.js'
import { matchShares, SCREENSHARE, type Match, type Owner, type SeenTrack, type Share } from './share.js'
import type { VideoPart } from './upload.js'
import { addSound, declareSize, PartCutter, startFfmpeg, type Segment, type StartFfmpeg } from './video-file.js'

/** The page's size while a share is recorded: Meet sends a share no larger than its place in the page. */
export const LARGE_PAGE = { width: 2720, height: 1530 } as const
/** How long a share may wait for its sure stream before the most likely one is recorded. */
export const GUESS_AFTER_MS = 3000
/** How long a share may stay without any stream that could be it before that is told. */
export const MISSED_AFTER_MS = 10_000
/** A stream with no bytes for this long is not taken for a share it was not seen as. */
const RECEIVING_MS = 5000
/** The audio file is this far behind the call at most. */
const AUDIO_BEHIND_MS = 3000
/** How long the page may take to hand over a recording's end. */
const STOP_WAIT_MS = 5000
/** Finished parts that may wait for their upload, and the bytes of parts on disk. */
export const WAITING_MAX = 2
export const HELD_BYTES_MAX = 1024 ** 3
const TICK_MS = 1000

/** Why the switch went off by itself. */
export type ScreenFault = 'sound' | 'memory' | 'disk' | 'upload' | 'recorder'

export interface ScreensOptions {
  dir: string
  clock: Clock
  shares: () => Share[]
  // Whether somebody shares, by Meet's list; null while it is unknown.
  sharing: () => boolean | null
  owner: (streamId: number) => Owner | undefined
  receivers: () => ReceiverStats[]
  // Whether a share may be recorded yet: its presenter has to know (§7.6). Undefined is a stream of no known share.
  told?: (share: Share | undefined) => boolean
  resize: (size: { width: number; height: number } | null) => Promise<void>
  // Sends a finished file; it is read through the handle, so its path may be gone.
  upload: (n: number, file: FileHandle, part: VideoPart) => Promise<boolean>
  onFault: (fault: ScreenFault) => void
  // A share has no stream that could be it.
  onMissed: () => void
  ffmpeg?: StartFfmpeg
  memory?: () => number | undefined
  disk?: (dir: string) => Promise<number | undefined>
  log: (event: string, fields?: Record<string, unknown>) => void
}

/** A share as this attempt numbers it, kept when it pauses and comes back. */
interface Shared {
  n: number
  failures: number
  recorded: boolean
}

interface Rec {
  id: number
  track: number
  shared: Shared
  share?: Share
  sure: boolean
  cutter: PartCutter
  startedAt?: number
  // The track's largest picture, by when it was seen.
  sizes: { at: number; w: number; h: number }[]
  ending?: Promise<void>
  ended?: () => void
}

export class Screens {
  /** The page script that watches the video tracks and hands over the recorded ones. */
  readonly script: PageScript
  private readonly name = drainName()
  private commands: ScreenCommand[] = []
  private readonly tracks = new Map<number, VideoTrack & { bytesAt: number }>()
  private readonly recs = new Map<number, Rec>()
  private readonly known = new Map<string, Shared>()
  // Since when a share, or a marked stream of none, waits for a sure stream.
  private readonly waiting = new Map<string, number>()
  private readonly sound = new PlayedSound()
  private readonly ffmpeg: StartFfmpeg
  private audio: { file: WriteStream; startedAt: number } | undefined
  // Resolved once the audio file is closed, so that no part waits for more of it.
  private audioClosed!: () => void
  private readonly audioWhole = new Promise<void>((resolve) => (this.audioClosed = resolve))
  private on = false
  private large = false
  private done = false
  private timer: TimerHandle | undefined
  private nextRec = 1
  private nextFile = 1
  private heldBytes = 0
  private uploading = 0
  private incomplete = false
  // Parts are finished one after another.
  private finishing: Promise<void> = Promise.resolve()
  private readonly uploads = new Set<Promise<void>>()

  constructor(private readonly options: ScreensOptions) {
    mkdirSync(options.dir, { recursive: true, mode: 0o700 })
    this.ffmpeg = options.ffmpeg ?? startFfmpeg
    this.script = {
      source: screenScript(this.name),
      drain: () => screenDrain(this.name, this.commands.splice(0)),
      onDrain: (value) => this.take(value)
    }
  }

  /** Whether shared screens are recorded now. */
  get recording(): boolean {
    return this.on
  }

  /** Whether a part was lost. */
  get partial(): boolean {
    return this.incomplete
  }

  /** The call's audio file from its first byte, for the sound of the parts. */
  startAudio(startedAt: number): void {
    const file = createWriteStream(join(this.options.dir, 'audio.ogg'), { mode: 0o600 })
    file.on('error', (error) => this.options.log('screen-audio-failed', { error: error.message }))
    this.audio = { file, startedAt }
    this.tickLater()
  }

  writeAudio(data: Buffer): void {
    this.audio?.file.write(data)
  }

  /** The switch. Off ends every recording at once. */
  turn(on: boolean): void {
    if (this.on === on || this.done) return
    this.on = on
    this.waiting.clear()
    this.sound.reset()
    for (const shared of this.known.values()) shared.failures = 0
    this.options.log('screen-switch', { on })
    if (on) this.decide()
    else this.stopAll()
  }

  /** Ends the recordings after the call and its audio file; resolves once every part is finished and its upload has begun. */
  async finish(): Promise<void> {
    this.done = true
    this.on = false
    if (this.timer !== undefined) this.options.clock.clearTimeout(this.timer)
    // The page is gone, so nothing more comes from it.
    for (const rec of [...this.recs.values()]) {
      void this.end(rec)
      rec.ended?.()
    }
    await Promise.all([...this.recs.values()].map((rec) => rec.ending))
    const file = this.audio?.file
    if (file) await new Promise<void>((resolve) => (file.destroyed ? resolve() : file.end(() => resolve())))
    this.audioClosed()
    await this.finishing
    rmSync(this.options.dir, { recursive: true, force: true })
  }

  /** Resolves once every upload has ended. */
  async uploaded(): Promise<void> {
    await Promise.all([...this.uploads])
  }

  private take(answer: unknown): void {
    if (typeof answer !== 'string') return
    let parsed: { items?: unknown; tracks?: unknown }
    try {
      parsed = JSON.parse(answer) as typeof parsed
    } catch {
      return
    }
    if (Array.isArray(parsed.tracks)) this.seen(parsed.tracks.slice(0, TRACKS_MAX).filter(isTrack))
    for (const item of Array.isArray(parsed.items) ? (parsed.items as Record<string, unknown>[]) : []) {
      const rec = this.recs.get(Number(item?.rec))
      if (!rec) continue
      if (item.k === 'start' && typeof item.at === 'number') rec.startedAt ??= item.at
      else if (item.k === 'data' && typeof item.b === 'string') {
        const data = Buffer.from(item.b, 'base64')
        this.heldBytes += data.length
        rec.cutter.write(data)
      } else if (item.k === 'stop') {
        // One that the page ended by itself is over; the next look starts another if its share is still on.
        void this.end(rec)
        rec.ended?.()
      } else if (item.k === 'error') this.failed(rec, String(item.e))
    }
  }

  private seen(tracks: VideoTrack[]): void {
    const now = this.options.clock.now()
    const gone = new Set(this.tracks.keys())
    for (const track of tracks) {
      gone.delete(track.i)
      const last = this.tracks.get(track.i)
      // The sources are kept while the stream pauses.
      const sources = track.sources.length ? track.sources : (last?.sources ?? [])
      const bytesAt = track.bytes > (last?.bytes ?? 0) ? now : (last?.bytesAt ?? -Infinity)
      this.tracks.set(track.i, { ...track, sources, bytesAt })
      for (const rec of this.recs.values()) {
        const size = rec.sizes.at(-1)
        if (rec.track === track.i && track.w && (size?.w !== track.w || size.h !== track.h))
          rec.sizes.push({ at: now, w: track.w, h: track.h })
      }
    }
    for (const i of gone) this.tracks.delete(i)
    this.decide()
  }

  private tickLater(): void {
    this.timer = this.options.clock.setTimeout(() => {
      this.timer = undefined
      if (this.done) return
      this.decide()
      void this.check().finally(() => {
        if (!this.done) this.tickLater()
      })
    }, TICK_MS)
  }

  // Compares what should be recorded with what is, and starts and ends recordings.
  private decide(): void {
    if (!this.on || this.done) return
    const now = this.options.clock.now()
    const listed = this.options.sharing() === null ? null : this.options.shares()
    const tracks: SeenTrack[] = [...this.tracks.values()].map((t) => ({
      ...t,
      receiving: now - t.bytesAt < RECEIVING_MS
    }))
    const active = [...this.recs.values()].filter((r) => !r.ending)
    const recorded = new Set([...this.known].flatMap(([key, s]) => (s.recorded ? [key] : [])))
    const current = new Map(active.map((r) => [r.track, r.share]))
    // A share recorded from a guess keeps that stream; one that lost its stream is not guessed again.
    const wanted = matchShares(tracks, listed, this.options.owner, current, recorded)
    for (const rec of active) {
      const match = wanted.get(rec.track)
      // A stream first recorded without its share gets the share's name once Meet's list has it.
      if (match && (!rec.share || !match.share || match.share.deviceId === rec.share.deviceId)) this.keep(rec, match)
      // A pause is not an end: a stream that no list shows goes on while its track is there and still marked.
      else if (match || rec.share || listed?.length === 0 || this.tracks.get(rec.track)?.type !== SCREENSHARE)
        void this.end(rec)
    }
    const waits = new Set<string>()
    for (const [track, match] of wanted) {
      if ([...this.recs.values()].some((r) => r.track === track && (!r.ending || r.ended))) continue
      const key = keyOf(match.share, track)
      if (this.options.told && !this.options.told(match.share)) continue
      if (!match.sure) {
        waits.add(key)
        if (now - this.since(key, now) < GUESS_AFTER_MS) continue
      }
      this.begin(track, match, key)
    }
    const found = new Set([...wanted.values()].flatMap((m) => (m.share ? [m.share.deviceId] : [])))
    for (const share of listed ?? []) {
      if (found.has(share.deviceId) || recorded.has(share.deviceId)) continue
      waits.add(share.deviceId)
      if (now - this.since(share.deviceId, now) >= MISSED_AFTER_MS) this.options.onMissed()
    }
    for (const key of this.waiting.keys()) if (!waits.has(key)) this.waiting.delete(key)
    void this.fit()
  }

  private since(key: string, now: number): number {
    if (!this.waiting.has(key)) this.waiting.set(key, now)
    return this.waiting.get(key)!
  }

  private keep(rec: Rec, match: Match): void {
    if (match.share && !rec.share) {
      rec.share = match.share
      this.known.set(match.share.deviceId, rec.shared)
    }
    if (match.sure && !rec.sure) this.options.log('screen-proven', { share: rec.shared.n })
    rec.sure ||= match.sure
  }

  private begin(track: number, match: Match, key: string): void {
    const shared = this.known.get(key) ?? { n: this.known.size + 1, failures: 0, recorded: false }
    this.known.set(key, shared)
    shared.recorded = true
    const id = this.nextRec++
    const size = this.tracks.get(track)
    const rec: Rec = {
      id,
      track,
      shared,
      ...(match.share ? { share: match.share } : {}),
      sure: match.sure,
      sizes: size?.w ? [{ at: this.options.clock.now(), w: size.w, h: size.h }] : [],
      cutter: new PartCutter({
        dir: this.options.dir,
        name: `screen-${id}`,
        ffmpeg: this.ffmpeg,
        onSegment: (segment) => this.finishPart(rec, segment),
        onCrash: (detail) => this.failed(rec, detail)
      })
    }
    this.recs.set(id, rec)
    this.commands.push({ op: 'start', rec: id, track })
    this.options.log('screen-started', {
      share: shared.n,
      sure: match.sure,
      listed: !!match.share,
      w: size?.w,
      h: size?.h
    })
  }

  // Stops one recording in the page and completes its last part.
  private end(rec: Rec): Promise<void> {
    rec.ending ??= (async () => {
      this.commands.push({ op: 'stop', rec: rec.id })
      let timer: TimerHandle | undefined
      await new Promise<void>((resolve) => {
        rec.ended = resolve
        timer = this.options.clock.setTimeout(resolve, STOP_WAIT_MS)
      })
      if (timer !== undefined) this.options.clock.clearTimeout(timer)
      rec.ended = undefined
      await rec.cutter.end()
      this.recs.delete(rec.id)
      this.options.log('screen-ended', { share: rec.shared.n, sure: rec.sure, bytes: rec.cutter.written })
      void this.fit()
    })()
    return rec.ending
  }

  private stopAll(): void {
    for (const rec of this.recs.values()) void this.end(rec)
  }

  // A recorder starts again once by itself, as its share is still wanted; the second failure stops all video.
  private failed(rec: Rec, detail: string): void {
    if (rec.ending) return
    this.options.log('screen-recorder-failed', { share: rec.shared.n, detail })
    void this.end(rec)
    rec.ended?.()
    if (++rec.shared.failures > 1) this.fault('recorder')
  }

  private fault(fault: ScreenFault): void {
    if (!this.on) return
    this.options.log('screen-fault', { fault })
    this.turn(false)
    this.options.onFault(fault)
  }

  // The large page while something is recorded, the window's own size otherwise.
  private async fit(): Promise<void> {
    const large = !this.done && [...this.recs.values()].some((r) => !r.ending)
    if (large === this.large) return
    this.large = large
    await this.options
      .resize(large ? LARGE_PAGE : null)
      .catch((error: Error) => this.options.log('screen-resize-failed', { large, error: error.message }))
  }

  private async check(): Promise<void> {
    if (!this.on) return
    const played = this.sound.read(this.options.receivers())
    if (played !== undefined && played < PLAYED_MIN) return this.fault('sound')
    const memory = (this.options.memory ?? memoryUsed)()
    if (memory !== undefined && memory > MEMORY_MAX) return this.fault('memory')
    if (this.uploading > WAITING_MAX * Math.max(1, this.recs.size)) return this.fault('upload')
    const free = await (this.options.disk ?? diskFree)(this.options.dir)
    if (this.heldBytes > HELD_BYTES_MAX || (free !== undefined && free < DISK_FREE_MIN)) this.fault('disk')
  }

  private finishPart(rec: Rec, segment: Segment): void {
    this.finishing = this.finishing.then(() =>
      this.part(rec, segment).catch((error: Error) => {
        this.incomplete = true
        this.options.log('screen-part-failed', { share: rec.shared.n, error: error.message })
      })
    )
  }

  // Adds the sound once the audio file has it, then uploads the part.
  private async part(rec: Rec, segment: Segment): Promise<void> {
    const { dir, clock, log } = this.options
    const { audio } = this
    if (!audio || rec.startedAt === undefined) throw new Error('no start time')
    const from = rec.startedAt + segment.start * 1000
    const to = rec.startedAt + segment.end * 1000
    const wait = to + AUDIO_BEHIND_MS - clock.now()
    if (wait > 0) {
      let timer: TimerHandle | undefined
      await Promise.race([this.audioWhole, new Promise<void>((resolve) => (timer = clock.setTimeout(resolve, wait)))])
      clock.clearTimeout(timer!)
    }
    const n = this.nextFile++
    const out = join(dir, `video-${n}.webm`)
    const added = await addSound(this.ffmpeg, {
      video: segment.path,
      audio: join(dir, 'audio.ogg'),
      audioFrom: Math.max(0, from - audio.startedAt) / 1000,
      seconds: segment.end - segment.start,
      out
    })
    const raw = await stat(segment.path)
    rmSync(segment.path, { force: true })
    this.heldBytes -= raw.size
    if (!added) throw new Error('the sound could not be added')
    // The size in force when the part began counts too.
    const before = rec.sizes.filter((s) => s.at <= from).at(-1)
    const sizes = rec.sizes.filter((s) => s.at > from && s.at < to).concat(before ?? [])
    const [largest] = sizes.sort((a, b) => b.w * b.h - a.w * a.h)
    if (largest) await declareSize(out, largest.w, largest.h)
    const file = await open(out, 'r')
    const { size } = await file.stat()
    // Read through its handle from here on, so the attempt's directory can go while it is sent.
    rmSync(out, { force: true })
    this.heldBytes += size
    this.uploading++
    log('screen-part', { share: rec.shared.n, n, ms: Math.round(to - from), bytes: size, w: largest?.w, h: largest?.h })
    const upload = this.options
      .upload(n, file, {
        share: rec.shared.n,
        ...(rec.share?.presenter ? { presenter: rec.share.presenter } : {}),
        startMs: Math.max(0, Math.round(from - audio.startedAt)),
        endMs: Math.max(0, Math.round(to - audio.startedAt))
      })
      .catch(() => false)
      .then(async (stored) => {
        if (!stored) this.incomplete = true
        this.heldBytes -= size
        this.uploading--
        await file.close().catch(() => undefined)
        this.uploads.delete(upload)
      })
    this.uploads.add(upload)
  }
}

const keyOf = (share: Share | undefined, track: number): string => share?.deviceId ?? `track ${track}`

const isTrack = (value: unknown): value is VideoTrack => {
  const t = value as Record<string, unknown> | null
  return (
    !!t &&
    typeof t === 'object' &&
    typeof t.type === 'string' &&
    ['i', 'ssrc', 'w', 'h', 'bytes'].every((key) => Number.isFinite(t[key])) &&
    Array.isArray(t.sources) &&
    t.sources.every(Number.isFinite)
  )
}
