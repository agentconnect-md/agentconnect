// The Computer's meetings (meeting-notetaker.md §4.1): each runs the join module on a browser and display of its own.
import { joinMeeting, type JoinMeetingOptions, type JoinStatus, type MeetingJoin } from '@agentconnect.md/meeting'
import {
  MEETING_DETAIL_MAX,
  type MeetingAudio,
  type MeetingAudioArgs,
  type MeetingFailureReason,
  type MeetingStartArgs,
  type MeetingStatus
} from '@agentconnect.md/protocol/meetings'
import type { AuditSink, CallContext } from '../audit.js'
import type { MeetingAudioSession } from './audio.js'

/** No authenticated call for a meeting this long ends it: the 120 s channel token plus slack (§9.1). */
export const MEETING_GRANT_LAPSE_MS = 150_000
// Meetings joining or in a call at once, each with its own Chrome and Xvfb beside the agent desktops.
export const MAX_LIVE_MEETINGS = 4
// How long a finished meeting's status stays readable, and how many are kept.
const FINISHED_KEEP_MS = 60 * 60_000
const FINISHED_MAX = 100
// Unread audio of a finished meeting is let go after this long; its reader's grant has lapsed by then.
const FINISHED_AUDIO_KEEP_MS = 10 * 60_000

/** Who started a meeting: its lease holder name and the agent session behind its token. */
export interface MeetingCaller {
  client: string
  agent?: { agentId: string; sessionId: string }
}

/** What a meeting's browser is started with; `unsupported` says why this Computer cannot join at all. */
export type MeetingLaunch =
  | { unsupported: string }
  | { unsupported?: undefined; options: Pick<JoinMeetingOptions, 'chrome' | 'chromeArgs' | 'env'> }

export interface MeetingManagerDeps {
  launch: () => MeetingLaunch
  // Why agents are stopped right now (an owner pause, a console Stop, lost authority), or undefined.
  halted: () => string | undefined
  audit: AuditSink
  log: (line: string) => void
  // A meeting's sink, capture and captions; absent, meetings run without audio.
  audio?: (meetingId: string) => MeetingAudioSession
  // Test seam: the join module.
  join?: (options: JoinMeetingOptions) => MeetingJoin
  lapseMs?: number
  now?: () => number
}

interface Entry {
  meetingId: string
  caller: MeetingCaller
  startedAt: number
  join?: MeetingJoin
  audio?: MeetingAudioSession
  // Resolves once the meeting is over and its audio closed.
  settled?: Promise<void>
  // Set once the meeting is over and its audio closed, or when it ended before a browser started.
  final?: JoinStatus
  // A control's reason, which the final status takes over whatever the join reports.
  stopped?: string
  endedAtMs?: number
  lapse?: NodeJS.Timeout
  chatSent?: boolean
}

const clip = (text: string): string => text.slice(0, MEETING_DETAIL_MAX)

export class MeetingManager {
  private readonly entries = new Map<string, Entry>()
  private readonly join: (options: JoinMeetingOptions) => MeetingJoin
  private readonly lapseMs: number
  private readonly now: () => number

  constructor(private readonly deps: MeetingManagerDeps) {
    this.join = deps.join ?? joinMeeting
    this.lapseMs = deps.lapseMs ?? MEETING_GRANT_LAPSE_MS
    this.now = deps.now ?? Date.now
  }

  /** Start a join, or return the status of the one this meetingId already names. */
  start(args: MeetingStartArgs, caller: MeetingCaller): MeetingStatus {
    const known = this.entries.get(args.meetingId)
    if (known) {
      this.touch(args.meetingId)
      return this.statusOf(known)
    }
    this.prune()
    const entry: Entry = { meetingId: args.meetingId, caller, startedAt: this.now() }
    this.entries.set(args.meetingId, entry)
    const joinArgs = { meetingId: args.meetingId, code: args.code, displayName: args.displayName }
    const launch = this.deps.launch()
    if (launch.unsupported !== undefined) return this.refuse(entry, joinArgs, 'unsupported', launch.unsupported)
    const halted = this.deps.halted()
    if (halted) return this.refuse(entry, joinArgs, 'computer_stopped', `this Computer is stopped: ${halted}`)
    if (this.live().length > MAX_LIVE_MEETINGS)
      return this.refuse(
        entry,
        joinArgs,
        'computer_unavailable',
        `this Computer already runs ${MAX_LIVE_MEETINGS} meetings`
      )
    this.deps.log(`meeting ${args.meetingId}: joining as ${caller.client}`)
    const audio = this.deps.audio?.(args.meetingId)
    entry.audio = audio
    const join = this.join({
      ...launch.options,
      ...(audio
        ? {
            env: { ...launch.options.env, ...audio.env },
            beforeLaunch: () =>
              audio.ready.catch((error: Error) => {
                throw new Error(`the meeting's audio could not be set up: ${error.message}`)
              }),
            onCaptions: (batch) => audio.addCaptions(batch)
          }
        : {}),
      code: args.code,
      displayName: args.displayName,
      onStatus: (status) => this.onStatus(entry, status, args.chatLine),
      log: (event, fields) => this.deps.log(`meeting ${args.meetingId}: ${event} ${JSON.stringify(fields ?? {})}`)
    })
    entry.join = join
    this.record(entry, 'meeting_join', joinArgs, { state: 'joining' })
    this.touch(args.meetingId)
    // The sink and capture go on every end path before the meeting reads as over.
    entry.settled = join.ended.then(async (status) => {
      await audio
        ?.close()
        .catch((error: Error) => this.deps.log(`meeting ${args.meetingId}: audio not closed: ${error.message}`))
      this.settle(entry, status)
    })
    return this.statusOf(entry)
  }

  private refuse(
    entry: Entry,
    joinArgs: Record<string, unknown>,
    reason: MeetingFailureReason,
    detail: string
  ): MeetingStatus {
    this.record(entry, 'meeting_join', joinArgs, { state: 'failed', reason })
    this.settle(entry, { state: 'failed', reason, detail: clip(detail), attempts: 0 })
    return this.statusOf(entry)
  }

  /** A meeting's status; one this Computer does not hold reads as stopped, as after a restart. */
  state(meetingId: string): MeetingStatus {
    const entry = this.entries.get(meetingId)
    if (!entry) return unknown(meetingId)
    this.touch(meetingId)
    return this.statusOf(entry)
  }

  /** Leave on the agent's request; resolves once the browser, display and audio are closed. */
  async leave(meetingId: string): Promise<MeetingStatus> {
    const entry = this.entries.get(meetingId)
    if (!entry) return unknown(meetingId)
    if (entry.join && !entry.final) {
      await entry.join.leave()
      await entry.settled
    }
    return this.statusOf(entry)
  }

  /** The audio after `after` (at most 3 chunks) and the captions settled since the last read; `final` once all is read. */
  audio(args: MeetingAudioArgs): MeetingAudio {
    this.prune()
    const entry = this.entries.get(args.meetingId)
    if (!entry) return { meetingId: args.meetingId, chunks: [], captions: [], final: true }
    this.touch(args.meetingId)
    const read = entry.audio?.read(args.after)
    return {
      meetingId: args.meetingId,
      chunks: (read?.chunks ?? []).map((chunk) => ({
        seq: chunk.seq,
        startedAt: new Date(chunk.startedAt).toISOString(),
        durationMs: chunk.durationMs,
        mime: 'audio/ogg' as const,
        data: chunk.data.toString('base64')
      })),
      captions: read?.captions ?? [],
      ...(read?.captionsAfter ? { captionsAfter: read.captionsAfter } : {}),
      final: !!entry.final && !read?.more
    }
  }

  /** An authenticated call for this meeting arrived: its grant is still renewed, so the lapse starts over. */
  touch(meetingId: string): void {
    const entry = this.entries.get(meetingId)
    if (!entry || entry.final) return
    if (entry.lapse) clearTimeout(entry.lapse)
    entry.lapse = setTimeout(() => {
      entry.lapse = undefined
      void this.stop(
        entry,
        `no call from the agent for ${Math.round(this.lapseMs / 1000)} s, so its grant lapsed (access removed or the agent's daemon stopped)`
      )
    }, this.lapseMs)
    entry.lapse.unref?.()
  }

  /** End every live meeting as failed `computer_stopped`: a pause, a Stop, a revoke or lost authority. */
  stopAll(reason: string): Promise<void> {
    return Promise.all(this.live().map((entry) => this.stop(entry, reason))).then(() => undefined)
  }

  /** The daemon is stopping: leave every meeting, waiting at most `waitMs` for their browsers to close. */
  async close(waitMs = 5000): Promise<void> {
    let timer: NodeJS.Timeout | undefined
    const waited = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs)
    })
    await Promise.race([this.stopAll('the desktop daemon is stopping'), waited])
    clearTimeout(timer)
  }

  /** The ids of the meetings joining or in a call. */
  liveIds(): string[] {
    return this.live().map((entry) => entry.meetingId)
  }

  private live(): Entry[] {
    return [...this.entries.values()].filter((entry) => !entry.final)
  }

  private async stop(entry: Entry, reason: string): Promise<void> {
    if (entry.final) return
    entry.stopped ??= reason
    this.deps.log(`meeting ${entry.meetingId}: leaving, ${reason}`)
    await entry.join?.leave()
    await entry.settled
  }

  private onStatus(entry: Entry, status: JoinStatus, chatLine: string | undefined): void {
    this.deps.log(`meeting ${entry.meetingId}: ${status.state}${status.reason ? ` (${status.reason})` : ''}`)
    if (status.state === 'in_call') entry.audio?.startCapture()
    if (status.state !== 'in_call' || !chatLine || entry.chatSent || !entry.join) return
    entry.chatSent = true
    entry.join.sendChat(chatLine).catch((error: unknown) => {
      this.deps.log(`meeting ${entry.meetingId}: chat line not posted: ${(error as Error).message}`)
    })
  }

  private settle(entry: Entry, status: JoinStatus): void {
    if (entry.final) return
    if (entry.lapse) clearTimeout(entry.lapse)
    entry.lapse = undefined
    entry.endedAtMs = this.now()
    const endedAt = status.endedAt ?? new Date(entry.endedAtMs).toISOString()
    entry.final = entry.stopped
      ? {
          ...status,
          state: 'failed',
          reason: 'computer_stopped',
          detail: clip(`the Computer ended the meeting: ${entry.stopped}`),
          endedAt
        }
      : { ...status, endedAt }
    this.deps.log(
      `meeting ${entry.meetingId}: ${entry.final.state}${entry.final.reason ? ` (${entry.final.reason})` : ''}`
    )
    if (entry.join) {
      const { state, reason, detail, attempts } = entry.final
      this.record(
        entry,
        'meeting_leave',
        { meetingId: entry.meetingId, state, ...(reason ? { reason } : {}), ...(detail ? { detail } : {}), attempts },
        { state, ...(reason ? { reason } : {}) },
        this.now() - entry.startedAt
      )
    }
  }

  private record(
    entry: Entry,
    tool: string,
    args: Record<string, unknown>,
    outcome: { state: string; reason?: MeetingFailureReason },
    ms = 0
  ): void {
    const context: CallContext = entry.caller.agent ? { ...entry.caller.agent } : {}
    this.deps.audit({
      ...context,
      client: entry.caller.client,
      tool,
      args,
      outcome: outcome.state === 'failed' ? 'error' : 'ok',
      ...(outcome.reason ? { code: outcome.reason } : {}),
      ms
    })
  }

  private statusOf(entry: Entry): MeetingStatus {
    const status = entry.final ?? entry.join?.status() ?? { state: 'joining' as const, attempts: 0 }
    return { meetingId: entry.meetingId, ...status }
  }

  private prune(): void {
    const finished = [...this.entries.values()].filter((entry) => entry.final)
    const cutoff = this.now() - FINISHED_KEEP_MS
    finished.forEach((entry, index) => {
      if ((entry.endedAtMs ?? 0) < cutoff || finished.length - index > FINISHED_MAX)
        this.entries.delete(entry.meetingId)
      else if ((entry.endedAtMs ?? 0) < this.now() - FINISHED_AUDIO_KEEP_MS) entry.audio = undefined
    })
  }
}

const unknown = (meetingId: string): MeetingStatus => ({
  meetingId,
  state: 'failed',
  reason: 'computer_stopped',
  detail: 'this Computer holds no such meeting; its desktop daemon may have restarted',
  attempts: 0
})
