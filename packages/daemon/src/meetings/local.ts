// Meetings joined from this daemon (meeting-notetaker.md §4.2, §4.3, §5): its own Chrome on Xvfb or the desktop, outside the agent's sandbox, recorded in the page.
import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import {
  PageAudioSession,
  contractStatus,
  findChrome,
  joinMeeting,
  meetingAudioReply,
  meetingDisplay,
  type JoinMeetingOptions,
  type JoinStatus,
  type MeetingAudioSession,
  type MeetingJoin,
  type PageAudioChunk
} from '@agentconnect.md/meeting'
import {
  MEETING_DETAIL_MAX,
  type MeetingAudio,
  type MeetingStartArgs,
  type MeetingStatus
} from '@agentconnect.md/protocol'
import type { MeetingRecord } from '../store/meetings.js'
import type { MeetingRecordings } from './recording.js'
import type { MeetingLocalPort } from './service.js'
import type { MeetingSource, SourceReply } from './source.js'

/** Meetings this daemon runs at once, each with its own Chrome; the Computer's cap. */
export const MAX_LOCAL_MEETINGS = 4

/** Whether this daemon can join meetings itself (§4.2): the browser it starts, or why it cannot. */
export type LocalMeetingSupport = { chrome: string; missing?: undefined } | { missing: string }

/** Outside the pool, on Linux, macOS or Windows, with Chrome (or Chromium or Edge) and Xvfb or a desktop session. */
export function localMeetingSupport(options: {
  pool: boolean
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): LocalMeetingSupport {
  if (options.pool) return { missing: 'a daemon of the managed pool joins from a Computer' }
  const platform = options.platform ?? process.platform
  if (platform !== 'linux' && platform !== 'darwin' && platform !== 'win32')
    return { missing: 'it joins meetings on Linux, macOS and Windows only' }
  const env = options.env ?? process.env
  const chrome = findChrome({ platform, env })
  const display = meetingDisplay({ platform, env })
  const lacking = [
    ...(chrome ? [] : ['no Chrome or Chromium is installed']),
    ...(display ? [] : ['neither Xvfb nor a desktop session is available'])
  ]
  const packages = platform === 'linux' ? ' (packages: google-chrome-stable or chromium, xvfb)' : ''
  if (!chrome || !display) return { missing: `${lacking.join(', and ')}${packages}` }
  return { chrome }
}

/** A meeting's audio as this daemon holds it: chunks the join records in the page, and the captions. */
export type LocalMeetingAudio = Pick<MeetingAudioSession, 'addCaptions' | 'read' | 'close'> & {
  addChunk(chunk: PageAudioChunk): void
}

/** The processes a meeting started, so a daemon that died before them can stop them at its next start. */
export interface ChildLedgerEntry {
  meetingId: string
  kind: 'display' | 'browser'
  pid: number
  // The process's start time since boot, so a reused pid is never taken for it.
  start: string
}

/** Reading and stopping processes by pid; tests pass fakes. */
export interface ProcessPort {
  // When the process started, so a reused pid is never taken for it; undefined once it is gone.
  startTime(pid: number): Promise<string | undefined>
  // Stops the process and everything it started: its group on POSIX, its tree on Windows.
  killGroup(pid: number): Promise<void>
}

/** Runs a short command and answers its output. */
export type RunText = (file: string, args: readonly string[]) => Promise<string>

const runText: RunText = (file, args) =>
  new Promise((resolve, reject) =>
    execFile(file, args, { windowsHide: true, timeout: 15_000 }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout))
    )
  )

const killPosixGroup = async (pid: number): Promise<void> => {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

const procStartTime = (pid: number): string | undefined => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // Field 22 (starttime), counted after the command name, which may hold spaces and parentheses.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  } catch {
    return undefined
  }
}

/** The process port of a platform: `/proc` on Linux, `ps` on macOS, PowerShell and `taskkill /T` on Windows. */
export function processPort(
  platform: NodeJS.Platform = process.platform,
  run: RunText = runText,
  env: NodeJS.ProcessEnv = process.env
): ProcessPort {
  const answer = (output: Promise<string>) =>
    output.then(
      (text) => text.trim() || undefined,
      () => undefined
    )
  if (platform === 'win32') {
    const system = win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32')
    return {
      startTime: (pid) =>
        answer(
          run(win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`
          ])
        ),
      killGroup: (pid) =>
        run(win32.join(system, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F']).then(
          () => undefined,
          () => undefined
        )
    }
  }
  if (platform === 'darwin')
    return {
      startTime: (pid) => answer(run('/bin/ps', ['-o', 'lstart=', '-p', String(pid)])),
      killGroup: killPosixGroup
    }
  return { startTime: async (pid) => procStartTime(pid), killGroup: killPosixGroup }
}

export interface LocalMeetingsDeps {
  /** The daemon's data dir: the ledger of the processes meetings started. */
  dataDir(): string
  pool(): boolean
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void }
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  max?: number
  /** Where a meeting that records the whole call appends it. */
  recordings?: Pick<MeetingRecordings, 'append'>
  // Test seams.
  join?: (options: JoinMeetingOptions) => MeetingJoin
  audio?: (meetingId: string) => LocalMeetingAudio
  proc?: ProcessPort
  now?: () => number
}

interface Entry {
  meetingId: string
  join?: MeetingJoin
  audio?: LocalMeetingAudio
  settled?: Promise<void>
  // Set once the browser, display and audio are closed, or when it was refused before any started.
  final?: JoinStatus
  chatSent?: boolean
}

const clip = (text: string): string => text.slice(0, MEETING_DETAIL_MAX)

/** The meetings this daemon joins itself: one browser each, on a private Xvfb or the desktop. */
export class LocalMeetings implements MeetingLocalPort {
  private support: LocalMeetingSupport | undefined
  private readonly entries = new Map<string, Entry>()
  private ledger: ChildLedgerEntry[] = []
  private port: ProcessPort | undefined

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

  source(record: MeetingRecord, options: { record?: boolean } = {}): MeetingSource {
    return new LocalMeetingSource(this, record.meetingId, options.record === true)
  }

  /** How many meetings are joining or in a call here. */
  get live(): number {
    return [...this.entries.values()].filter((entry) => !entry.final).length
  }

  /** Startup: stop the browsers and displays of meetings a daemon that died left behind (§5 "Lifetime"). */
  async sweep(): Promise<void> {
    let leftovers: ChildLedgerEntry[]
    try {
      leftovers = JSON.parse(readFileSync(this.ledgerPath(), 'utf8')) as ChildLedgerEntry[]
    } catch {
      return
    }
    const proc = this.proc()
    for (const child of Array.isArray(leftovers) ? leftovers : []) {
      if (!Number.isSafeInteger(child?.pid) || child.pid <= 0) continue
      if ((await proc.startTime(child.pid)) !== child.start) continue
      await proc.killGroup(child.pid)
      this.deps.log.warn(`meetings: stopped the ${child.kind} a stopped daemon left for meeting ${child.meetingId}`)
    }
    this.ledger = []
    this.writeLedger()
  }

  /** Start a join, or the status of the one this meetingId already names; `record` also appends the whole call to its recording. */
  begin(args: MeetingStartArgs, record = false): MeetingStatus {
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
    const audio = this.deps.audio?.(args.meetingId) ?? new PageAudioSession()
    entry.audio = audio
    const support = this.support as { chrome: string }
    const recordings = record ? this.deps.recordings : undefined
    const join = (this.deps.join ?? joinMeeting)({
      chrome: support.chrome,
      onAudio: (chunk) => audio.addChunk(chunk),
      ...(recordings ? { onRecording: (data: Buffer) => recordings.append(args.meetingId, data) } : {}),
      onCaptions: (batch) => audio.addCaptions(batch),
      onChild: (child) => this.track(args.meetingId, child),
      code: args.code,
      displayName: args.displayName,
      onStatus: (status) => this.onStatus(entry, status, args.chatLine),
      // What the recording and captions found is kept at info, so a silent transcript can be explained.
      log: (event, fields) => {
        const line = `meetings: ${args.meetingId} ${event} ${JSON.stringify(fields ?? {})}`
        if (/^(page-audio|captions)-/.test(event)) this.deps.log.info(line)
        else this.deps.log.debug(line)
      }
    })
    entry.join = join
    // The audio is closed on every end path before the meeting reads as over.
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

  /** Leave; resolves once the browser, any display and the audio are closed. */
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

  /** The daemon is stopping: leave what is still live. */
  async close(waitMs = 10_000): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.allSettled([...this.entries.keys()].map((id) => this.release(id))),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))
    ])
    clearTimeout(timer)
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
    if (status.state !== 'in_call' || !chatLine || entry.chatSent || !entry.join) return
    entry.chatSent = true
    entry.join.sendChat(chatLine).catch((error: unknown) => {
      this.deps.log.warn(`meetings: ${entry.meetingId} chat line not posted: ${(error as Error).message}`)
    })
  }

  private statusOf(entry: Entry): MeetingStatus {
    const status = entry.final ?? entry.join?.status() ?? { state: 'joining' as const, attempts: 0 }
    return { meetingId: entry.meetingId, ...contractStatus(status) }
  }

  private track(meetingId: string, child: { kind: 'display' | 'browser'; pid: number }): void {
    void this.proc()
      .startTime(child.pid)
      .then((start) => {
        // A meeting that ended meanwhile has taken its entries out already.
        const entry = this.entries.get(meetingId)
        if (start === undefined || !entry || entry.final) return
        this.ledger.push({ meetingId, ...child, start })
        this.writeLedger()
      })
  }

  private proc(): ProcessPort {
    this.port ??= this.deps.proc ?? processPort(this.deps.platform ?? process.platform)
    return this.port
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
    private readonly meetingId: string,
    private readonly record: boolean
  ) {}

  async prepare(): Promise<{ ok: true }> {
    return { ok: true }
  }

  async start(args: MeetingStartArgs): Promise<SourceReply<MeetingStatus>> {
    return { ok: true, value: this.host.begin(args, this.record) }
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
