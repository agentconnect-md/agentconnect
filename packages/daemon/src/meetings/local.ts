// Meetings joined from this daemon (meeting-notetaker.md §4.2, §4.3, §5): its own Chrome on a private Xvfb, outside the agent's sandbox, recorded from a sink of its own.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  MeetingAudioCapture,
  PulseServer,
  findChrome,
  findXvfb,
  joinMeeting,
  meetingAudioReply,
  missingAudioCommands,
  opusenc,
  pulseDir,
  systemTools,
  type JoinMeetingOptions,
  type JoinStatus,
  type MeetingAudioSession,
  type MeetingJoin
} from '@agentconnect.md/meeting'
import {
  MEETING_DETAIL_MAX,
  type MeetingAudio,
  type MeetingStartArgs,
  type MeetingStatus
} from '@agentconnect.md/protocol'
import type { MeetingRecord } from '../store/meetings.js'
import type { MeetingLocalPort } from './service.js'
import type { MeetingSource, SourceReply } from './source.js'

/** Meetings this daemon runs at once, each with its own Chrome and Xvfb; the Computer's cap. */
export const MAX_LOCAL_MEETINGS = 4

/** Whether this daemon can join meetings itself (§4.2): the browser it starts, or why it cannot. */
export type LocalMeetingSupport = { chrome: string; missing?: undefined } | { missing: string }

/** Linux outside the pool, with Chrome (or Chromium or Edge), Xvfb, the PulseAudio tools and opusenc. */
export function localMeetingSupport(options: {
  pool: boolean
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): LocalMeetingSupport {
  if (options.pool) return { missing: 'a daemon of the managed pool joins from a Computer' }
  const platform = options.platform ?? process.platform
  if (platform !== 'linux') return { missing: 'it joins meetings on Linux only' }
  const env = options.env ?? process.env
  const chrome = findChrome({ platform, env })
  const lacking = [
    ...(chrome ? [] : ['Chrome or Chromium']),
    ...(findXvfb(env) ? [] : ['Xvfb']),
    ...missingAudioCommands(env)
  ]
  if (!chrome || lacking.length)
    return {
      missing: `${lacking.join(', ')} ${lacking.length > 1 ? 'are' : 'is'} not installed (packages: google-chrome-stable or chromium, xvfb, pulseaudio, pulseaudio-utils, opus-tools)`
    }
  return { chrome }
}

/** The processes a meeting started, so a daemon that died before them can stop them at its next start. */
export interface ChildLedgerEntry {
  meetingId: string
  kind: 'display' | 'browser'
  pid: number
  // The process's start time since boot, so a reused pid is never taken for it.
  start: string
}

/** Reading and stopping processes by pid (Linux `/proc`); tests pass fakes. */
export interface ProcessPort {
  startTime(pid: number): string | undefined
  killGroup(pid: number): void
}

export const procPort: ProcessPort = {
  startTime: (pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // Field 22 (starttime), counted after the command name, which may hold spaces and parentheses.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
    } catch {
      return undefined
    }
  },
  killGroup: (pid) => {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
}

export interface LocalMeetingsDeps {
  /** The daemon's data dir: the audio server's socket and the ledger of the processes meetings started. */
  dataDir(): string
  pool(): boolean
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void }
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  max?: number
  // Test seams.
  join?: (options: JoinMeetingOptions) => MeetingJoin
  audio?: (meetingId: string) => MeetingAudioSession
  proc?: ProcessPort
  now?: () => number
}

interface Entry {
  meetingId: string
  join?: MeetingJoin
  audio?: MeetingAudioSession
  settled?: Promise<void>
  // Set once the browser, display and audio are closed, or when it was refused before any started.
  final?: JoinStatus
  chatSent?: boolean
}

const clip = (text: string): string => text.slice(0, MEETING_DETAIL_MAX)

/** The meetings this daemon joins itself: one browser, display and sink each, and one audio server for all. */
export class LocalMeetings implements MeetingLocalPort {
  private support: LocalMeetingSupport | undefined
  private pulse: PulseServer | undefined
  private readonly entries = new Map<string, Entry>()
  private ledger: ChildLedgerEntry[] = []

  constructor(private readonly deps: LocalMeetingsDeps) {}

  /** Why this daemon cannot join, or undefined when it can; probed once, on first ask. */
  unavailable(): string | undefined {
    if (!this.support) {
      this.support = localMeetingSupport({
        pool: this.deps.pool(),
        ...(this.deps.platform ? { platform: this.deps.platform } : {}),
        ...(this.deps.env ? { env: this.deps.env } : {})
      })
      this.deps.log.info(
        this.support.missing === undefined
          ? `meetings: this daemon can join meetings itself with ${this.support.chrome}`
          : `meetings: this daemon cannot join meetings itself: ${this.support.missing}`
      )
    }
    return this.support.missing
  }

  source(record: MeetingRecord): MeetingSource {
    return new LocalMeetingSource(this, record.meetingId)
  }

  /** How many meetings are joining or in a call here. */
  get live(): number {
    return [...this.entries.values()].filter((entry) => !entry.final).length
  }

  /** Startup: stop the browsers and displays of meetings a daemon that died left behind (§5 "Lifetime"). */
  sweep(): void {
    let leftovers: ChildLedgerEntry[]
    try {
      leftovers = JSON.parse(readFileSync(this.ledgerPath(), 'utf8')) as ChildLedgerEntry[]
    } catch {
      return
    }
    const proc = this.deps.proc ?? procPort
    for (const child of Array.isArray(leftovers) ? leftovers : []) {
      if (typeof child?.pid !== 'number' || proc.startTime(child.pid) !== child.start) continue
      proc.killGroup(child.pid)
      this.deps.log.warn(`meetings: stopped the ${child.kind} a stopped daemon left for meeting ${child.meetingId}`)
    }
    this.ledger = []
    this.writeLedger()
  }

  /** Start a join, or the status of the one this meetingId already names. */
  begin(args: MeetingStartArgs): MeetingStatus {
    const known = this.entries.get(args.meetingId)
    if (known) return this.statusOf(known)
    const max = this.deps.max ?? MAX_LOCAL_MEETINGS
    const busy = this.live >= max
    const entry: Entry = { meetingId: args.meetingId }
    this.entries.set(args.meetingId, entry)
    const cannot = this.unavailable()
    if (cannot !== undefined) return this.refuse(entry, `this daemon cannot join meetings: ${cannot}`)
    if (busy) return this.refuse(entry, `this daemon already runs ${max} meetings`)
    const log = (line: string) => this.deps.log.info(`meetings: ${args.meetingId} ${line}`)
    const audio =
      this.deps.audio?.(args.meetingId) ??
      new MeetingAudioCapture(args.meetingId, { server: this.server(), encode: opusenc(systemTools), log })
    entry.audio = audio
    const support = this.support as { chrome: string }
    const join = (this.deps.join ?? joinMeeting)({
      chrome: support.chrome,
      env: audio.env,
      beforeLaunch: () =>
        audio.ready.catch((error: Error) => {
          throw new Error(`the meeting's audio could not be set up: ${error.message}`)
        }),
      onCaptions: (batch) => audio.addCaptions(batch),
      onChild: (child) => this.track(args.meetingId, child),
      code: args.code,
      displayName: args.displayName,
      onStatus: (status) => this.onStatus(entry, status, args.chatLine),
      log: (event, fields) =>
        this.deps.log.debug(`meetings: ${args.meetingId} ${event} ${JSON.stringify(fields ?? {})}`)
    })
    entry.join = join
    // The sink and capture go on every end path before the meeting reads as over.
    entry.settled = join.ended.then(async (status) => {
      await audio.close().catch((error: Error) => log(`audio not closed: ${error.message}`))
      this.untrack(args.meetingId)
      entry.final = { ...status, endedAt: status.endedAt ?? new Date(this.now()).toISOString() }
    })
    return this.statusOf(entry)
  }

  status(meetingId: string): MeetingStatus {
    const entry = this.entries.get(meetingId)
    return entry ? this.statusOf(entry) : unknown(meetingId)
  }

  /** The audio after `after` (at most 3 chunks) and the captions settled since the last read; `final` once all is read. */
  read(meetingId: string, after: number): MeetingAudio {
    const entry = this.entries.get(meetingId)
    if (!entry) return { meetingId, chunks: [], captions: [], final: true }
    return meetingAudioReply(meetingId, entry.audio?.read(after), !!entry.final)
  }

  /** Leave; resolves once the browser, display and audio are closed. */
  async leave(meetingId: string): Promise<MeetingStatus> {
    const entry = this.entries.get(meetingId)
    if (!entry) return unknown(meetingId)
    if (entry.join && !entry.final) {
      await entry.join.leave()
      await entry.settled
    }
    return this.statusOf(entry)
  }

  /** The service is done with the meeting: it is left if still live, and what it held is let go. */
  async release(meetingId: string): Promise<void> {
    await this.leave(meetingId)
    this.entries.delete(meetingId)
  }

  /** The daemon is stopping: leave what is still live, then stop the audio server. */
  async close(waitMs = 10_000): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled([...this.entries.keys()].map((id) => this.release(id))),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))
    ])
    clearTimeout(timer)
    await this.pulse?.close().catch((error: Error) => this.deps.log.warn(`meetings: audio server: ${error.message}`))
  }

  private server(): PulseServer {
    this.pulse ??= new PulseServer({
      dir: pulseDir(join(this.deps.dataDir(), 'meetings'), 'agentconnect-daemon-pulse'),
      log: (line) => this.deps.log.info(`meetings: ${line}`)
    })
    return this.pulse
  }

  private refuse(entry: Entry, detail: string): MeetingStatus {
    entry.final = {
      state: 'failed',
      reason: 'unsupported',
      detail: clip(detail),
      attempts: 0,
      endedAt: new Date(this.now()).toISOString()
    }
    return this.statusOf(entry)
  }

  private onStatus(entry: Entry, status: JoinStatus, chatLine: string | undefined): void {
    this.deps.log.info(`meetings: ${entry.meetingId} ${status.state}${status.reason ? ` (${status.reason})` : ''}`)
    if (status.state === 'in_call') entry.audio?.startCapture()
    if (status.state !== 'in_call' || !chatLine || entry.chatSent || !entry.join) return
    entry.chatSent = true
    entry.join.sendChat(chatLine).catch((error: unknown) => {
      this.deps.log.warn(`meetings: ${entry.meetingId} chat line not posted: ${(error as Error).message}`)
    })
  }

  private statusOf(entry: Entry): MeetingStatus {
    const status = entry.final ?? entry.join?.status() ?? { state: 'joining' as const, attempts: 0 }
    return { meetingId: entry.meetingId, ...status }
  }

  private track(meetingId: string, child: { kind: 'display' | 'browser'; pid: number }): void {
    const start = (this.deps.proc ?? procPort).startTime(child.pid)
    if (start === undefined) return
    this.ledger.push({ meetingId, ...child, start })
    this.writeLedger()
  }

  private untrack(meetingId: string): void {
    const before = this.ledger.length
    this.ledger = this.ledger.filter((child) => child.meetingId !== meetingId)
    if (this.ledger.length !== before) this.writeLedger()
  }

  private ledgerPath(): string {
    return join(this.deps.dataDir(), 'meetings', 'children.json')
  }

  private writeLedger(): void {
    const path = this.ledgerPath()
    try {
      mkdirSync(join(this.deps.dataDir(), 'meetings'), { recursive: true, mode: 0o700 })
      writeFileSync(`${path}.tmp`, JSON.stringify(this.ledger), { mode: 0o600 })
      renameSync(`${path}.tmp`, path)
    } catch (error) {
      this.deps.log.warn(`meetings: the ledger of meeting processes was not written: ${(error as Error).message}`)
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }
}

/** One meeting run by this daemon, as the service drives it. */
class LocalMeetingSource implements MeetingSource {
  constructor(
    private readonly host: LocalMeetings,
    private readonly meetingId: string
  ) {}

  async prepare(): Promise<{ ok: true }> {
    return { ok: true }
  }

  async start(args: MeetingStartArgs): Promise<SourceReply<MeetingStatus>> {
    return { ok: true, value: this.host.begin(args) }
  }

  async state(): Promise<SourceReply<MeetingStatus>> {
    return { ok: true, value: this.host.status(this.meetingId) }
  }

  async audio(after: number): Promise<SourceReply<MeetingAudio>> {
    return { ok: true, value: this.host.read(this.meetingId, after) }
  }

  async leave(): Promise<SourceReply<MeetingStatus>> {
    return { ok: true, value: await this.host.leave(this.meetingId) }
  }

  async close(): Promise<void> {
    await this.host.release(this.meetingId)
  }
}

const unknown = (meetingId: string): MeetingStatus => ({
  meetingId,
  state: 'failed',
  reason: 'daemon_stopped',
  detail: 'this daemon holds no such meeting',
  attempts: 0
})
