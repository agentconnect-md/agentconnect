// Speaker audio in the runner (google-meeting-service.md §7.2): the page's drained items checked and bounded, cut per source, and named from Meet's directory.
import type { MeetingOutsiders } from '@agentconnect.md/protocol'
import { constants, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib'
import {
  changedSections,
  chatRecords,
  IN_CALL,
  LEFT,
  listedChat,
  listedSections,
  pathOf,
  readChatMessages,
  readCollectionsEvent,
  readSyncResponse,
  type ChatSent,
  type DeviceMarks,
  type MeetDevice,
  type MeetDirectory
} from '../meet-devices.js'
import { FRAME_SOURCES_MAX, RECEIVERS_MAX, SPEAKER_RATE, type ReceiverStats } from '../speaker-script.js'
import { ChatCount, type ChatRoute } from './chat-count.js'
import { typedCommand } from './chat-commands.js'
import type { Owner, Share } from './share.js'
import { FRAME_MS, level, UtteranceCutter, type UtteranceLimits } from './utterance.js'

/** Sources the runner follows in one attempt; more are dropped. */
export const SOURCES_MAX = 50
/** The most audio one item may carry: a second. */
export const ITEM_AUDIO_MAX_BYTES = SPEAKER_RATE * 2
/** Devices kept in the directory; Meet's own limit on a call is lower. */
const DEVICES_MAX = 1000
/** How long audible speaker audio is remembered for the fallback test. */
const AUDIBLE_KEEP_MS = 90_000
/** Skipped items logged per attempt; later ones are only counted. */
const SKIPS_LOGGED = 5
/** Track count changes logged per attempt. */
const TRACK_CHANGES_LOGGED = 20
// Meet flushes each message without ending its stream, as a browser's inflate accepts.
const PARTIAL = { finishFlush: constants.Z_SYNC_FLUSH }

const SAMPLES_PER_MS = SPEAKER_RATE / 1000
/** The fields that say somebody is from outside, whatever their value (§8.5). */
const OUTSIDE = ['guest', 'trust', 'anonymous'] as const
const SOURCE = /^[cr]\d{1,12}$/
/** The source of Meet's own mix, listed beside the speaker's own on every frame of a live call and at the same level. */
const MIX_SOURCE = 'c42'
/** Meet repeats its list call about every 20 s, changed or not; past this without one, the list is not trusted. */
export const LIST_STALE_MS = 90_000
/** Without Meet's list this long, two of its calls missed, the moment it stopped is logged; at most this many changes. */
const LIST_QUIET_MS = 45_000
const LIST_CHANGES_LOGGED = 20

/** Who is in the call by Meet's own list: the bot included in `count`, the others' names; both null until the list proves itself. */
export interface Presence {
  count: number | null
  names: string[] | null
}

/** A collections message as protobuf: gzip as Meet sends it now, zlib or raw deflate, each possibly cut at a flush, else the bytes as sent. */
export function collectionsBytes(data: Buffer): Buffer[] {
  const out: Buffer[] = []
  const zlib = data.length > 1 && (data[0]! & 0x0f) === 8 && ((data[0]! << 8) | data[1]!) % 31 === 0
  const gzip = data[0] === 0x1f && data[1] === 0x8b
  for (const inflate of [zlib && inflateSync, gzip && gunzipSync, !zlib && !gzip && inflateRawSync]) {
    if (!inflate) continue
    try {
      out.push(inflate(data, PARTIAL))
    } catch {
      // Not this encoding.
    }
  }
  out.push(data)
  return out
}

/** One speaker's utterance, before encoding; `name` is Meet's, absent when its source maps to no participant. */
export interface SpeakerUtterance {
  source: string
  startedAt: number
  durationMs: number
  pcm: Buffer
  name?: string
}

/** A message of the call's chat: `sender` is the name shown in the transcript, `own` marks the bot's. */
export interface CallChat extends ChatSent {
  sender?: string
  own: boolean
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
  // Whether each listed device is in the call, from the last full list and the changes since.
  private readonly present = new Map<string, boolean>()
  // Devices that left: Meet said so, or a later full list lacks them.
  private readonly away = new Set<string>()
  private listed = false
  // Somebody new was not recorded, so who is in the call is not fully known again.
  private devicesFull = false
  private anonymousLogged = false
  private listAt = -Infinity
  // For the log alone: since when the list is looked for, whether it stopped, and how often that changed.
  private watchedFrom: number | undefined
  private listStopped = false
  private listChanges = 0
  // Audible ms per wall-clock second.
  private readonly audible = new Map<number, number>()
  private dropped = false
  private skips = 0
  private trackChanges = 0
  private collectionsLogged = false
  private commandLogged = false
  // When each person in the call last came, by the changes to who is present.
  private readonly cameAt = new Map<string, number>()
  /** Whether the page script has answered a drain. */
  running = false
  /** Messages that came on Meet's data channel, and how many of them carried chat. */
  readonly channel = { messages: 0, chat: 0 }
  /** The chat by route, whose and with what, for the log. */
  readonly chatCount = new ChatCount()
  /** Audio tracks the page reads now. */
  tracks = 0
  /** The page's last reading of its audio receivers' counters. */
  receivers: ReceiverStats[] = []

  constructor(
    private readonly options: {
      limits: UtteranceLimits
      onUtterance: (utterance: SpeakerUtterance) => void
      // Given, the call's chat messages are handed over; without it they are never looked at.
      onChat?: (message: CallChat) => void
      log: (event: string, fields?: Record<string, unknown>) => void
    }
  ) {}

  /** Takes one drain's answer; anything malformed is skipped. */
  take(answer: unknown, now: number): void {
    if (typeof answer !== 'string') return
    let parsed: { tracks?: unknown; items?: unknown; stats?: unknown }
    try {
      parsed = JSON.parse(answer) as typeof parsed
    } catch {
      return
    }
    if (!this.running) this.options.log('speaker-script-answered', { tracks: parsed.tracks })
    this.running = true
    if (typeof parsed.tracks === 'number' && parsed.tracks !== this.tracks) {
      if (this.trackChanges++ < TRACK_CHANGES_LOGGED) this.options.log('speaker-tracks', { tracks: parsed.tracks })
      this.tracks = parsed.tracks
    }
    if (Array.isArray(parsed.stats)) this.receivers = parsed.stats.slice(0, RECEIVERS_MAX).filter(isReceiverStats)
    if (!Array.isArray(parsed.items)) return
    for (const item of parsed.items as Record<string, unknown>[]) {
      if (!item || typeof item !== 'object') continue
      try {
        if (item.k === 'a') this.audio(item.s, item.at, item.p)
        else if (item.k === 'c' && typeof item.b === 'string') this.collections(Buffer.from(item.b, 'base64'), now)
        else if (item.k === 's' && typeof item.t === 'string') {
          const answer = Buffer.from(item.t, 'base64')
          this.list(readSyncResponse(answer), now)
          this.countChat('list', answer, now)
        }
      } catch (error) {
        if (this.skips++ < SKIPS_LOGGED)
          this.options.log('speaker-item-skipped', {
            kind: String(item.k),
            error: (error as Error).name,
            ...((error as { code?: unknown }).code ? { code: String((error as { code?: unknown }).code) } : {})
          })
      }
    }
  }

  /** Meet's head count and the others' names, once a full list has named the bot in the call; unknown before, and when Meet's list calls stop. */
  presence(now: number): Presence {
    const others = this.others(now)
    if (!others) return { count: null, names: null }
    const names = others.flatMap((d) => {
      const label = this.labels.get(d.deviceId)
      return label ? [label] : []
    })
    return { count: others.length + 1, names }
  }

  /** How many people carry which of Meet's marks, and the bot's own; null while the list is unknown. */
  marks(now: number): { self: DeviceMarks | null; others: (DeviceMarks & { people: number })[] } | null {
    const others = this.others(now)
    if (!others) return null
    const groups = new Map<string, DeviceMarks & { people: number }>()
    for (const { marks } of others) {
      const key = JSON.stringify(marks ?? {})
      const group = groups.get(key)
      if (group) group.people++
      else groups.set(key, { people: 1, ...marks })
    }
    const self = [...this.devices.values()].find((d) => d.self && this.present.get(d.deviceId) === true)
    return { self: self?.marks ?? null, others: [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, g]) => g) }
  }

  /** Whether somebody else in the call is from outside, by the fields Meet gives them; unknown while the list is, or while somebody's fields were not read (§8.5). */
  outsiders(now: number): MeetingOutsiders {
    const others = this.others(now)
    if (this.devicesFull || !others || others.some(({ marks }) => !marks)) return 'unknown'
    return others.some(({ marks }) => OUTSIDE.some((field) => marks?.[field] !== undefined)) ? 'some' : 'none'
  }

  /** The others' names as Meet shows them, two of the same name twice; null while the list is unknown. */
  shownNames(now: number): string[] | null {
    return this.others(now)?.flatMap((d) => (d.name ? [d.name] : [])) ?? null
  }

  /** Whether somebody shares a screen; null while the list is unknown. */
  sharing(now: number): boolean | null {
    if (!this.others(now)) return null
    return [...this.devices.values()].some((d) => d.parentDeviceId && this.present.get(d.deviceId) === true)
  }

  /** The screen shares in the call. */
  shares(): Share[] {
    return [...this.devices.values()].flatMap((d) =>
      d.parentDeviceId && this.present.get(d.deviceId) === true ? [this.shareOf(d)] : []
    )
  }

  /** Whoever is in the middle of an utterance, null for a source Meet has not named. */
  speaking(): (string | null)[] {
    const names = [...this.sources].flatMap(([key, source]) => (source.cutter.active ? [this.name(key) ?? null] : []))
    return [...new Set(names)]
  }

  /** When the presenter of a share last came into the call; for a stream of no known share, when anybody else last did. */
  presenterCameAt(share: Share | undefined): number {
    const presenter = share && this.devices.get(share.deviceId)?.parentDeviceId
    if (presenter) return this.cameAt.get(presenter) ?? Infinity
    const people = [...this.devices.values()].filter(
      (d) => !d.self && !d.parentDeviceId && this.present.get(d.deviceId)
    )
    return Math.max(-Infinity, ...people.map((d) => this.cameAt.get(d.deviceId) ?? Infinity))
  }

  /** Whose stream this is by Meet's list: a share in the call or a person's camera; undefined when the list does not say, or the share is over. */
  owner(streamId: number): Owner | undefined {
    const device = this.devices.get(this.streams.get(String(streamId)) ?? '')
    if (!device) return undefined
    if (!device.parentDeviceId) return 'camera'
    return this.present.get(device.deviceId) === true ? this.shareOf(device) : undefined
  }

  private shareOf(device: MeetDevice): Share {
    const presenter = this.labels.get(device.parentDeviceId!) || device.name
    return { deviceId: device.deviceId, ...(presenter ? { presenter } : {}) }
  }

  // The people in the call but the bot, screen shares left out.
  private others(now: number): MeetDevice[] | undefined {
    const devices = [...this.devices.values()]
    // A reopened meeting gives the bot a new device, so any of its devices in the call counts, not the first seen.
    const inCall = devices.some((d) => d.self && this.present.get(d.deviceId) === true)
    if (!this.listed || now - this.listAt > LIST_STALE_MS || !inCall) return undefined
    return devices.filter((d) => !d.self && !d.parentDeviceId && this.present.get(d.deviceId) === true)
  }

  /** Ends the utterances of sources quiet for the silence limit. */
  tick(now: number): void {
    this.noteList(now)
    for (const [key, source] of this.sources) {
      if (!source.cutter.active) continue
      const end = source.anchor + source.written / SAMPLES_PER_MS
      if (now - end >= this.options.limits.silenceMs) this.emit(key, source, source.cutter.flush())
    }
  }

  // Logs when Meet's list stopped coming and when it came back; nothing acts on it.
  private noteList(now: number): void {
    this.watchedFrom ??= now
    const stopped = now - Math.max(this.listAt, this.watchedFrom) > LIST_QUIET_MS
    if (stopped === this.listStopped) return
    this.listStopped = stopped
    if (this.listChanges++ >= LIST_CHANGES_LOGGED) return
    const lastAt = Number.isFinite(this.listAt) ? new Date(this.listAt).toISOString() : null
    this.options.log(stopped ? 'people-list-stopped' : 'people-list-back', { lastAt })
  }

  /** Ends every utterance in progress, as the call ends. */
  flush(): void {
    for (const [key, source] of this.sources) this.emit(key, source, source.cutter.flush())
  }

  /** Ends every utterance in progress at a quiet moment, as the mixed audio takes over from there. */
  cutShort(): void {
    for (const [key, source] of this.sources) this.emit(key, source, source.cutter.cutShort())
  }

  /** Whether no source is in the middle of an utterance. */
  get idle(): boolean {
    return [...this.sources.values()].every((source) => !source.cutter.active)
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

  // The loudest source Meet has given a participant; with none, the loudest but Meet's own mix.
  private sourceOf(value: unknown): string | undefined {
    const ids = typeof value === 'string' ? value.split(',', FRAME_SOURCES_MAX + 1) : []
    if (ids.length > FRAME_SOURCES_MAX || !ids.every((id) => SOURCE.test(id))) return undefined
    return (
      ids.find((id) => id.startsWith('c') && this.streams.has(id.slice(1))) ??
      ids.find((id) => id !== MIX_SOURCE) ??
      ids[0]
    )
  }

  private audio(value: unknown, at: unknown, p: unknown): void {
    const s = this.sourceOf(value)
    if (!s || typeof at !== 'number' || !Number.isFinite(at)) return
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

  // Counts what an answer or a message carried, its chat only where the chat is looked at; a failure never costs the reading.
  private countChat(route: ChatRoute, data: Uint8Array, now: number): void {
    try {
      this.chatCount.carried(route, route === 'channel' ? changedSections(data) : listedSections(data))
      if (!this.options.onChat) return
      for (const sent of route === 'channel' ? chatRecords(data) : listedChat(data))
        this.chatCount.add(route, sent, now, (id) => this.devices.get(id))
    } catch (error) {
      if (this.skips++ < SKIPS_LOGGED) this.options.log('chat-not-counted', { route, error: (error as Error).name })
    }
  }

  // A message with its sender's label, as their speech has it, or the name that came along while their device is not known.
  private signed(message: ChatSent): CallChat {
    const { deviceId = '', name } = message
    const sender = this.labels.get(deviceId) ?? name
    return { ...message, ...(sender ? { sender } : {}), own: !!this.devices.get(deviceId)?.self }
  }

  private collections(data: Buffer, now: number): void {
    let read: MeetDirectory | undefined
    let chat = false
    const forms = collectionsBytes(data)
    this.channel.messages++
    this.countChat('channel', forms.find((bytes) => changedSections(bytes).length) ?? data, now)
    if (this.options.onChat)
      for (const bytes of forms) {
        const sent = readChatMessages(bytes)
        for (const message of sent) this.options.onChat(this.signed(message))
        if (sent.length) {
          chat = true
          this.channel.chat++
          break
        }
      }
    // A command that came some other way than chat is known to does nothing, but its place says how to read it.
    if (this.options.onChat && !chat && !this.commandLogged) {
      const path = forms.map((bytes) => pathOf(bytes, (text) => typedCommand(text) !== undefined)).find(Boolean)
      if (path) {
        this.commandLogged = true
        this.options.log('chat-command-elsewhere', { path })
      }
    }
    for (const bytes of forms) {
      const found = readCollectionsEvent(bytes)
      if (found.devices.length || found.streams.length) {
        read = found
        break
      }
    }
    if (!read) {
      // One that inflates carries something else, such as a setting of the call.
      if (chat || forms.length > 1) return
      if (this.skips++ < SKIPS_LOGGED)
        this.options.log('speaker-collections-unread', {
          bytes: data.length,
          head: data.subarray(0, 2).toString('hex')
        })
      return
    }
    if (!this.collectionsLogged) {
      this.collectionsLogged = true
      this.options.log('speaker-collections-read', { devices: read.devices.length, streams: read.streams.length })
    }
    for (const stream of read.streams)
      if (this.streams.has(stream.streamId) || this.streams.size < DEVICES_MAX)
        this.streams.set(stream.streamId, stream.deviceId)
    // A change names one device; one with no status is taken as joining.
    for (const device of read.devices) {
      const here = (device.status ?? IN_CALL) === IN_CALL
      if (here && this.present.get(device.deviceId) !== true) this.cameAt.set(device.deviceId, now)
      this.present.set(device.deviceId, here)
    }
    const back = this.back(read.devices)
    for (const device of read.devices) this.seen(device)
    this.add(read.devices, back)
  }

  // Meet's list call answers everyone listed for the call, so it replaces who is in it.
  private list(answer: MeetDevice[] | 'unchanged' | undefined, now: number): void {
    // An answer that cannot be read keeps no count alive.
    if (!answer) return
    this.listAt = now
    if (answer === 'unchanged') return
    const devices = answer
    const back = this.back(devices)
    for (const deviceId of this.devices.keys()) this.away.add(deviceId)
    for (const device of devices) this.seen(device)
    this.add(devices, back)
    const before = new Map(this.present)
    this.present.clear()
    for (const device of devices) {
      if (device.status === IN_CALL && before.get(device.deviceId) !== true) this.cameAt.set(device.deviceId, now)
      this.present.set(device.deviceId, device.status === IN_CALL)
    }
    if (!this.listed)
      this.options.log('speaker-list-read', {
        devices: devices.length,
        inCall: devices.filter((d) => d.status === IN_CALL).length,
        self: devices.some((d) => d.self)
      })
    this.listed = true
  }

  // The devices of a record that were away before it.
  private back(devices: MeetDevice[]): Set<string> {
    return new Set(devices.flatMap((d) => (this.away.has(d.deviceId) ? [d.deviceId] : [])))
  }

  private seen(device: MeetDevice): void {
    if (LEFT.has(device.status ?? IN_CALL)) this.away.add(device.deviceId)
    else this.away.delete(device.deviceId)
  }

  // A person keeps their label; one new to the call, or back on another device, takes the first of "Ana", "Ana (2)" that nobody there holds.
  private add(devices: MeetDevice[], back: Set<string>): void {
    for (const seen of devices) {
      const known = this.devices.get(seen.deviceId)
      if (!known && this.devices.size >= DEVICES_MAX) {
        this.devicesFull = true
        continue
      }
      // A later record keeps what an earlier one said and it leaves out: the name, and that the device is the bot's.
      const device = {
        ...seen,
        name: seen.name || known?.name || '',
        ...(seen.self || known?.self ? { self: true } : {}),
        ...(seen.marks || known?.marks ? { marks: { ...known?.marks, ...seen.marks } } : {})
      }
      // No call has shown yet what somebody who is not signed in carries (§8.5).
      if (!this.anonymousLogged && person(device) && device.marks?.anonymous !== undefined) {
        this.anonymousLogged = true
        this.options.log('anonymous-person-seen', { marks: device.marks })
      }
      this.devices.set(device.deviceId, device)
      if (!device.name) continue
      if (!person(device)) {
        this.labels.set(device.deviceId, device.name)
        continue
      }
      // One who stayed keeps the label, and so does one who left, for words still to be named; only one who is back can need another.
      const label = this.labels.get(device.deviceId)
      const returned = back.has(device.deviceId) && !this.away.has(device.deviceId)
      if (label && known?.name === device.name && (!returned || !this.held(label, device))) continue
      let next = device.name
      for (let n = 2; this.held(next, device); n++) next = `${device.name} (${n})`
      this.labels.set(device.deviceId, next)
    }
  }

  // Whether another person who has not left shows this label.
  private held(label: string, device: MeetDevice): boolean {
    for (const [id, other] of this.labels)
      if (other === label && id !== device.deviceId && !this.away.has(id) && person(this.devices.get(id))) return true
    return false
  }
}

const isReceiverStats = (value: unknown): value is ReceiverStats =>
  !!value &&
  typeof value === 'object' &&
  ['i', 'at', 'received', 'concealed', 'removed', 'inserted'].every((key) =>
    Number.isFinite((value as Record<string, unknown>)[key])
  )

const person = (device: MeetDevice | undefined): boolean => !!device && !device.self && !device.parentDeviceId
