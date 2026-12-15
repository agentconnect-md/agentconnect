// The agent daemon's meetings (meeting-notetaker.md §3, §5): the record, deduplication, the Computer join it drives, and its lifetime.
import { randomUUID } from 'node:crypto'
import { ProtocolErrorCode } from '@modelcontextprotocol/client'
import {
  COMPUTER_MEETING_LEAVE_TOOL,
  COMPUTER_MEETING_START_TOOL,
  COMPUTER_MEETING_STATE_TOOL,
  MEETING_CHAT_LINE_MAX,
  MEETING_DETAIL_MAX,
  MeetingFailureReason,
  MeetingStatus,
  meetUrl,
  type AgentMeetingsSpec,
  type MeetingState
} from '@agentconnect.md/protocol'
import type { ReadAsker } from '../assistant/place-access.js'
import { ComputerChannelError, type ComputerTarget } from '../computer/data-plane.js'
import { isLiveMeetingState, type MeetingProgress, type MeetingRecord, type MeetingRecords } from '../store/meetings.js'

/** How often a live meeting's status is read; each read also renews the meeting's grant before it lapses (§4.1). */
export const MEETING_POLL_MS = 5_000
/** A meeting whose Computer has not answered for this long ends; past the 120 s token, the desktop has left it anyway. */
export const MEETING_LOST_AFTER_MS = 150_000
/** How long a credential answer is trusted for listing the tools. */
export const MEETING_CREDENTIAL_TTL_MS = 5 * 60_000
/** A failure notice is retried this often, this many times, while its conversation cannot take it. */
const NOTICE_RETRY_MS = 60_000
const NOTICE_ATTEMPTS = 10
/** A failure older than this is no longer told at startup. */
const NOTICE_MAX_AGE_MS = 24 * 60 * 60_000
/** How long a leave waits for the poll it interrupts, and how long shutdown waits for every leave. */
const LEAVE_WAIT_MS = 15_000
const STOP_WAIT_MS = 10_000
/** The longest one call to the desktop may take. */
const CALL_TIMEOUT_MS = 60_000

/** One open MCP connection to a Computer for one meeting. */
export interface MeetingConnection {
  call(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown>
  close(): Promise<void>
}

/** The Computer side: wake a pool Computer, then open the meeting's channel to it. */
export interface MeetingComputerPort {
  wake(target: { agentId: string; sessionId: string; orgId: string | undefined }, computerId: string): Promise<void>
  connect(target: ComputerTarget): Promise<MeetingConnection>
}

export interface MeetingsDeps {
  records(): MeetingRecords
  /** The member holding a meeting on a pool store; undefined on a private store, where every record is this daemon's. */
  ownerId(): string | undefined
  /** Whether the Control Plane advertises `meetings-v1`. */
  served(): boolean
  spec(agentId: string): AgentMeetingsSpec | undefined
  agentName(agentId: string): string
  /** Whether a transcription credential resolves for the agent (D3); rejects when that cannot be answered. */
  hasCredential(agentId: string): Promise<boolean>
  computer: MeetingComputerPort
  /** Tell the session that started a meeting that it failed, as a system turn; false when it cannot take it now. */
  notify(record: MeetingRecord, text: string): Promise<boolean>
  now(): number
  sleep?(ms: number, signal: AbortSignal): Promise<void>
  pollMs?: number
  lostAfterMs?: number
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void }
}

export interface MeetingJoinRequest {
  agentId: string
  orgId: string | undefined
  code: string
  instructions?: string | undefined
  requester: ReadAsker
  requesterName?: string | undefined
  session: { key: string; id: string }
}

/** What the tools return for a meeting. */
export interface MeetingView {
  meetingId: string
  code: string
  link: string
  state: MeetingState
  reason?: MeetingFailureReason
  detail?: string
  attempts: number
  startedAt: string
  knockedAt?: string
  joinedAt?: string
  endedAt?: string
}

export type MeetingJoinResult =
  | (MeetingView & { existing: boolean; message: string })
  | { state: 'failed'; reason: 'unsupported' | 'no_credential'; message: string }

type Final = { state: 'ended'; detail?: string } | { state: 'failed'; reason: MeetingFailureReason; detail: string }

interface Run {
  record: MeetingRecord
  abort: AbortController
  conn?: MeetingConnection | undefined
  // Set once a leave or settlement owns the ending, so the poll loop neither closes the connection nor records a state.
  ending?: Promise<void>
  done: Promise<void>
}

type CallOutcome =
  | { ok: true; status: MeetingStatus }
  | { ok: false; definite: boolean; reason: MeetingFailureReason; detail: string; channel?: boolean }

const iso = (ms: number | null): string | undefined => (ms === null ? undefined : new Date(ms).toISOString())
const msOf = (value: string | undefined): number | undefined => (value === undefined ? undefined : Date.parse(value))
const clip = (text: string): string =>
  text.length > MEETING_DETAIL_MAX ? `${text.slice(0, MEETING_DETAIL_MAX - 1)}…` : text
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function channelError(error: unknown): ComputerChannelError | undefined {
  for (let cur: unknown = error, depth = 0; cur && depth < 4; cur = (cur as { cause?: unknown }).cause, depth++) {
    if (cur instanceof ComputerChannelError) return cur
  }
  return undefined
}

function toolMissing(error: unknown, name: string): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown }
  return (
    code === ProtocolErrorCode.InvalidParams && typeof message === 'string' && message.includes(`${name} not found`)
  )
}

/** A meeting as the tools show it. */
export function meetingView(record: MeetingRecord): MeetingView {
  const at = (key: 'knockedAt' | 'joinedAt' | 'endedAt') => {
    const value = iso(record[key])
    return value ? { [key]: value } : {}
  }
  return {
    meetingId: record.meetingId,
    code: record.code,
    link: meetUrl(record.code),
    state: record.state,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.detail ? { detail: record.detail } : {}),
    attempts: record.attempts,
    startedAt: new Date(record.createdAt).toISOString(),
    ...at('knockedAt'),
    ...at('joinedAt'),
    ...at('endedAt')
  }
}

/** The one line the notetaker posts in the meeting chat on joining (§3). */
export function meetingChatLine(requesterName: string | null | undefined, agentName: string): string {
  const name = (requesterName ?? '').trim().slice(0, 100)
  const line = name
    ? `I'm ${name}'s notetaker agent, transcribing this meeting`
    : `I'm ${agentName.trim().slice(0, 100) || 'an agent'}, a notetaker agent, transcribing this meeting`
  return line.slice(0, MEETING_CHAT_LINE_MAX)
}

const NEXT_STEP: Record<MeetingFailureReason, string> = {
  refused: 'Google Meet refused to let it ask to join, on every try. Suggest trying again in a few minutes.',
  denied: 'The host denied it or removed it before admitting it. Ask the host to admit it, then join again.',
  admit_timeout: 'Nobody admitted it from the waiting room in time. Ask the host to admit it, then join again.',
  no_guests:
    "The meeting does not let guests ask to join. Ask the host to allow guests in the meeting's host controls, then join again.",
  invalid_meeting: 'The meeting code is not valid, or the meeting has ended. Check the link.',
  browser_lost: "The meeting's browser on the Computer stopped. Suggest joining again.",
  unsupported: 'Joining is not possible from where the agent is set to join.',
  computer_unavailable:
    'The Computer the agent joins from could not be reached or refused the meeting. Check that it is online and that this agent may use it, then join again.',
  computer_stopped:
    "The Computer ended the meeting: it was paused, stopped or revoked, the agent's access was removed, or it stopped answering.",
  daemon_stopped:
    "The agent's daemon restarted or stopped, which ends its meetings. If the meeting is still going, join again.",
  no_credential: 'Meetings need an OpenAI key: an organization owner must add one under Infra → Provider keys.',
  transcription_failed:
    "The organization's OpenAI key or endpoint refused to transcribe the meeting. An organization owner should check it under Infra → Provider keys.",
  internal: 'Something went wrong on the agent’s side. Suggest joining again.'
}

/** The system turn a failed meeting sends its conversation (§3): the reason and the next step. */
export function meetingFailureNotice(record: MeetingRecord): string {
  const reason = record.reason ?? 'internal'
  return [
    `[Meeting notetaker] The notetaker for the Google Meet meeting ${record.code} (meetingId ${record.meetingId}) failed: ${reason}.`,
    NEXT_STEP[reason],
    ...(record.detail ? [`Detail: ${record.detail}`] : []),
    'Tell the people here in one or two sentences what happened and what to do next; do not call joinMeeting again unless someone asks.'
  ].join('\n')
}

/** The meetings this daemon holds, and the join each one runs. */
export class Meetings {
  private readonly runs = new Map<string, Run>()
  private readonly joining = new Map<string, Promise<unknown>>()
  private readonly credentials = new Map<string, { present: boolean; at: number }>()
  private readonly checking = new Map<string, Promise<boolean>>()
  private readonly noticeTimers = new Set<ReturnType<typeof setTimeout>>()
  private stopped = false

  constructor(private readonly deps: MeetingsDeps) {}

  /** Whether the agent's sessions are offered the tools: the CP serves meetings, its spec has them, and a credential resolved (§5). */
  offered(agentId: string): boolean {
    if (!this.deps.served() || !this.deps.spec(agentId)) return false
    const known = this.credentials.get(agentId)
    if (!known || this.deps.now() - known.at > MEETING_CREDENTIAL_TTL_MS) void this.credential(agentId)
    return known?.present === true
  }

  /** Ask whether the agent's transcription credential resolves, keeping the answer for listing; a failed ask keeps the last one. */
  async credential(agentId: string): Promise<boolean> {
    const inflight = this.checking.get(agentId)
    if (inflight) return await inflight
    const check = this.deps
      .hasCredential(agentId)
      .then((present) => {
        this.credentials.set(agentId, { present, at: this.deps.now() })
        return present
      })
      .catch((error: unknown) => {
        this.deps.log.debug(`meetings: credential check for ${agentId} failed: ${messageOf(error)}`)
        return this.credentials.get(agentId)?.present === true
      })
      .finally(() => this.checking.delete(agentId))
    this.checking.set(agentId, check)
    return await check
  }

  /** Start a join, or return the agent's live meeting with this code (§5). */
  async join(req: MeetingJoinRequest): Promise<MeetingJoinResult> {
    const spec = this.deps.served() ? this.deps.spec(req.agentId) : undefined
    if (!spec) throw new Error('Meetings are not available to this agent')
    if (spec.location.kind !== 'computer')
      return {
        state: 'failed',
        reason: 'unsupported',
        message:
          "This agent is set to join meetings from its own daemon, which is not available yet. An owner can pick a Computer in the agent's Meetings settings."
      }
    if (!(await this.credential(req.agentId)))
      return {
        state: 'failed',
        reason: 'no_credential',
        message:
          'Meetings need an OpenAI key to transcribe. An organization owner must add one under Infra → Provider keys; nothing was joined.'
      }
    const location = spec.location
    return await this.serialized(req.agentId, async () => {
      const live = await this.deps.records().liveByCode(req.agentId, req.code)
      if (live)
        return {
          ...meetingView(live),
          existing: true,
          message:
            'The agent already has a notetaker in this meeting, so this returns that one; you did not become its requester. Poll getMeeting for its state.'
        }
      const now = this.deps.now()
      const record: MeetingRecord = {
        meetingId: randomUUID(),
        agentId: req.agentId,
        orgId: req.orgId ?? null,
        code: req.code,
        requester: req.requester,
        requesterName: req.requesterName ?? null,
        sessionKey: req.session.key,
        sessionId: req.session.id,
        location,
        displayName: spec.displayName,
        instructions: req.instructions ?? null,
        state: 'joining',
        reason: null,
        detail: null,
        attempts: 0,
        knockedAt: null,
        joinedAt: null,
        endedAt: null,
        notifiedAt: null,
        ownerId: this.deps.ownerId() ?? null,
        createdAt: now,
        updatedAt: now
      }
      await this.deps.records().insert(record)
      this.start(record)
      this.deps.log.info(`meetings: ${record.meetingId} joining for agent ${req.agentId}`)
      return {
        ...meetingView(record),
        existing: false,
        message:
          `The notetaker is joining as "${spec.displayName}" from the agent's Computer. It asks to join as a guest, so the host must admit it from the waiting room. ` +
          'Tell the person it is on its way and that organization owners and the members who attended can read its notes; then poll getMeeting with this meetingId every minute or so until it reads in_call, ended or failed.'
      }
    })
  }

  /** The agent's meeting, from any of its sessions. */
  async get(agentId: string, meetingId: string): Promise<MeetingRecord | undefined> {
    return await this.deps.records().get(agentId, meetingId)
  }

  /** Leave a meeting the caller may leave; the caller has checked who asks. */
  async leave(record: MeetingRecord): Promise<MeetingRecord> {
    if (!isLiveMeetingState(record.state)) return record
    const run = this.runs.get(record.meetingId)
    const owner = this.deps.ownerId()
    if (!run && owner !== undefined && record.ownerId !== null && record.ownerId !== owner)
      throw new Error('This meeting is held by another member of the daemon pool; try again in a minute.')
    await this.end(record, run, { state: 'ended' })
    return (await this.deps.records().get(record.agentId, record.meetingId)) ?? record
  }

  /** The agent's spec dropped Meetings: its tools go and its live meetings end (§8.1). */
  async specChanged(agentId: string, before: AgentMeetingsSpec | undefined, after: AgentMeetingsSpec | undefined) {
    if (after) {
      void this.credential(agentId)
      return
    }
    this.credentials.delete(agentId)
    if (before) await this.endAgent(agentId, 'unsupported', 'Meetings were turned off for this agent.', true)
  }

  /** The agent left this daemon: its meetings end here, since a meeting never moves with the agent (§5). */
  async agentGone(agentId: string): Promise<void> {
    this.credentials.delete(agentId)
    await this.endAgent(agentId, 'daemon_stopped', 'The agent moved off this daemon.', false)
  }

  /** Startup: this daemon's leftover live meetings failed with it, and their conversations are told (§5 "Lifetime"). */
  async recover(): Promise<void> {
    const owner = this.deps.ownerId()
    const leftovers = await this.deps.records().live(owner === undefined ? {} : { ownerId: owner })
    for (const record of leftovers) {
      if (this.runs.has(record.meetingId)) continue
      await this.settle(record, { state: 'failed', reason: 'daemon_stopped', detail: 'The daemon restarted.' }, false)
    }
    await this.notifyOwed()
  }

  /** A pool duty takeover: the lapsed member's live meetings of these agents failed with it (§5, k8s-daemon-pool.md §5). */
  async reclaim(agentIds: readonly string[]): Promise<void> {
    const owner = this.deps.ownerId()
    if (owner === undefined || agentIds.length === 0) return
    for (const record of await this.deps.records().live({ notOwnerId: owner, agentIds })) {
      const detail = 'The daemon pool member holding it stopped.'
      await this.settle(record, { state: 'failed', reason: 'daemon_stopped', detail }, true)
    }
  }

  /** Clean stop: leave live meetings best-effort and record them failed; the next start tells their conversations. */
  async stop(): Promise<void> {
    this.stopped = true
    for (const timer of this.noticeTimers) clearTimeout(timer)
    this.noticeTimers.clear()
    const final: Final = { state: 'failed', reason: 'daemon_stopped', detail: 'The daemon stopped.' }
    await within(
      Promise.allSettled([...this.runs.values()].map((run) => this.end(run.record, run, final, false))),
      STOP_WAIT_MS
    )
    try {
      const owner = this.deps.ownerId()
      const left = await this.deps.records().live(owner === undefined ? {} : { ownerId: owner })
      for (const record of left) await this.settle(record, final, false)
    } catch (error) {
      // A daemon that never opened its store has nothing to settle; a later start settles what is left.
      this.deps.log.debug(`meetings: settling at stop failed: ${messageOf(error)}`)
    }
  }

  /** How many joins run now; for tests. */
  get running(): number {
    return this.runs.size
  }

  private async serialized<T>(agentId: string, work: () => Promise<T>): Promise<T> {
    const before = this.joining.get(agentId) ?? Promise.resolve()
    const next = before.then(work, work)
    const tail = next.catch(() => undefined)
    this.joining.set(agentId, tail)
    void tail.finally(() => {
      if (this.joining.get(agentId) === tail) this.joining.delete(agentId)
    })
    return await next
  }

  private async endAgent(agentId: string, reason: MeetingFailureReason, detail: string, notify: boolean) {
    const final: Final = { state: 'failed', reason, detail }
    for (const run of [...this.runs.values()].filter((r) => r.record.agentId === agentId))
      await this.end(run.record, run, final, notify)
    const owner = this.deps.ownerId()
    const live = await this.deps
      .records()
      .live({ ...(owner === undefined ? {} : { ownerId: owner }), agentIds: [agentId] })
    for (const record of live) await this.settle(record, final, notify)
  }

  private start(record: MeetingRecord): void {
    const run: Run = { record, abort: new AbortController(), done: Promise.resolve() }
    this.runs.set(record.meetingId, run)
    run.done = this.drive(run)
      .catch((error: unknown) => {
        this.deps.log.warn(`meetings: ${record.meetingId} join failed: ${messageOf(error)}`)
        if (!run.ending)
          return this.settle(record, { state: 'failed', reason: 'internal', detail: messageOf(error) }, true)
      })
      .then(() => undefined)
      .finally(async () => {
        if (!run.ending) await run.conn?.close().catch(() => undefined)
        if (this.runs.get(record.meetingId) === run) this.runs.delete(record.meetingId)
      })
  }

  // The Computer location (§4.1): wake it, open the meeting's channel, start the join and read its state until it is final.
  private async drive(run: Run): Promise<void> {
    const { record } = run
    if (record.location.kind !== 'computer') return
    const computerId = record.location.computerId
    const who = { agentId: record.agentId, sessionId: record.sessionId, orgId: record.orgId ?? undefined }
    try {
      await this.deps.computer.wake(who, computerId)
    } catch (error) {
      if (run.ending) return
      const detail = `The Computer could not be woken: ${messageOf(error)}`
      return await this.settle(record, { state: 'failed', reason: 'computer_unavailable', detail }, true)
    }
    if (run.ending) return
    const sleep = this.deps.sleep ?? abortableSleep
    const lostAfter = this.deps.lostAfterMs ?? MEETING_LOST_AFTER_MS
    const startArgs = {
      meetingId: record.meetingId,
      code: record.code,
      displayName: record.displayName,
      chatLine: meetingChatLine(record.requesterName, this.deps.agentName(record.agentId))
    }
    let answeredAt = this.deps.now()
    // A start is idempotent per meeting, so one that may not have arrived is sent again until the Computer answers.
    for (;;) {
      const started = await this.call(run, COMPUTER_MEETING_START_TOOL, startArgs)
      if (run.ending) return
      if (started.ok) {
        if (!(await this.apply(run, started.status))) return
        break
      }
      if (started.definite || this.deps.now() - answeredAt > lostAfter) {
        const reason = started.channel || !started.definite ? 'computer_unavailable' : started.reason
        return await this.settle(record, { state: 'failed', reason, detail: started.detail }, true)
      }
      await sleep(this.deps.pollMs ?? MEETING_POLL_MS, run.abort.signal)
      if (run.ending) return
    }
    answeredAt = this.deps.now()
    while (!run.ending) {
      await sleep(this.deps.pollMs ?? MEETING_POLL_MS, run.abort.signal)
      if (run.ending) return
      const polled = await this.call(run, COMPUTER_MEETING_STATE_TOOL, { meetingId: record.meetingId })
      if (run.ending) return
      if (polled.ok) {
        answeredAt = this.deps.now()
        if (!(await this.apply(run, polled.status))) return
        continue
      }
      // A refused renewal is the grant lapsing: the Computer's controls or the agent's access ended it.
      if (polled.definite) {
        const reason = polled.channel ? 'computer_stopped' : polled.reason
        return await this.settle(record, { state: 'failed', reason, detail: polled.detail }, true)
      }
      if (this.deps.now() - answeredAt > lostAfter) {
        const detail = `The Computer stopped answering: ${polled.detail}`
        return await this.settle(record, { state: 'failed', reason: 'computer_stopped', detail }, true)
      }
    }
  }

  // One call to the desktop's meeting tools; the connection is opened on first use and dropped after a failed call.
  private async call(run: Run, name: string, args: Record<string, unknown>): Promise<CallOutcome> {
    const { record } = run
    let conn = run.conn
    try {
      if (!conn) {
        const { location } = record
        if (location.kind !== 'computer') throw new Error('not a Computer meeting')
        conn = await this.deps.computer.connect({
          computerId: location.computerId,
          agentId: record.agentId,
          sessionId: record.sessionId,
          meetingId: record.meetingId,
          ...(record.orgId ? { orgId: record.orgId } : {})
        })
        run.conn = conn
      }
      return outcomeOf(await conn.call(name, args, CALL_TIMEOUT_MS), record.meetingId)
    } catch (error) {
      if (conn && run.conn === conn) {
        run.conn = undefined
        void conn.close().catch(() => undefined)
      }
      // No relay holding the desktop is transient; a refused grant is definite.
      const channel = channelError(error)
      if (channel)
        return {
          ok: false,
          definite: channel.code !== 'not_attached',
          channel: true,
          reason: 'computer_unavailable',
          detail: clip(channel.message)
        }
      if (toolMissing(error, name))
        return {
          ok: false,
          definite: true,
          reason: 'unsupported',
          detail: 'This Computer cannot join meetings; its desktop app may need an update, or pick another Computer.'
        }
      return { ok: false, definite: false, reason: 'computer_unavailable', detail: clip(messageOf(error)) }
    }
  }

  // Record a status from the desktop; false once the meeting is final, here or in the store.
  private async apply(run: Run, status: MeetingStatus): Promise<boolean> {
    const { record } = run
    const progress = progressOf(status)
    const updated = await this.deps.records().progress(record.meetingId, progress, this.deps.now())
    if (!updated) {
      // Settled elsewhere (a pool takeover) or deleted with its session or agent: nothing follows it, so it is left.
      await this.leaveDesktop(run)
      return false
    }
    Object.assign(record, progress)
    if (status.state === 'failed') await this.told(record)
    return isLiveMeetingState(status.state)
  }

  // Leave or settle a meeting this daemon may be running, then record how it ended.
  private async end(record: MeetingRecord, run: Run | undefined, final: Final, notify = true): Promise<void> {
    if (!run) return await this.settle(record, final, notify)
    if (run.ending) return await run.ending
    run.ending = (async () => {
      run.abort.abort()
      await within(run.done, LEAVE_WAIT_MS)
      const left = await this.leaveDesktop(run)
      const ended: Final =
        final.state === 'ended' && left && !left.ok
          ? { state: 'ended', detail: `The Computer did not confirm leaving: ${left.detail}` }
          : final
      await this.settle(record, ended, notify, left?.ok ? left.status : undefined)
    })()
    await run.ending
  }

  // Ask the desktop to leave; undefined when the join never reached it.
  private async leaveDesktop(run: Run): Promise<CallOutcome | undefined> {
    const outcome = await this.call(run, COMPUTER_MEETING_LEAVE_TOOL, { meetingId: run.record.meetingId })
    await run.conn?.close().catch(() => undefined)
    run.conn = undefined
    return outcome
  }

  // Record a final state on a live row; a failure that took is told to its conversation.
  private async settle(record: MeetingRecord, final: Final, notify: boolean, status?: MeetingStatus): Promise<void> {
    const now = this.deps.now()
    const progress: MeetingProgress = {
      ...(status ? progressOf(status) : {}),
      state: final.state,
      reason: final.state === 'failed' ? final.reason : null,
      detail: final.detail !== undefined ? clip(final.detail) : null,
      endedAt: msOf(status?.endedAt) ?? now
    }
    if (!(await this.deps.records().progress(record.meetingId, progress, now))) return
    Object.assign(record, progress)
    this.deps.log.info(
      `meetings: ${record.meetingId} ${final.state}${final.state === 'failed' ? ` (${final.reason})` : ''}`
    )
    if (final.state === 'failed' && notify) await this.told(record)
  }

  // Tell the starting session once; a session that cannot take it now is retried for a while.
  private async told(record: MeetingRecord, attempt = 1): Promise<void> {
    if (this.stopped) return
    let accepted = false
    try {
      accepted = await this.deps.notify(record, meetingFailureNotice(record))
    } catch (error) {
      this.deps.log.warn(`meetings: ${record.meetingId} failure notice failed: ${messageOf(error)}`)
    }
    if (accepted) {
      await this.deps.records().notified(record.meetingId, this.deps.now())
      return
    }
    if (attempt >= NOTICE_ATTEMPTS) return
    const timer = setTimeout(() => {
      this.noticeTimers.delete(timer)
      void this.told(record, attempt + 1)
    }, NOTICE_RETRY_MS)
    timer.unref()
    this.noticeTimers.add(timer)
  }

  // Failures whose conversation was never told, such as those a stop recorded.
  private async notifyOwed(): Promise<void> {
    const owner = this.deps.ownerId()
    const since = this.deps.now() - NOTICE_MAX_AGE_MS
    const owed = await this.deps.records().unnotified(owner === undefined ? { since } : { ownerId: owner, since })
    for (const record of owed) await this.told(record)
  }
}

function progressOf(status: MeetingStatus): MeetingProgress {
  return {
    state: status.state,
    reason: status.reason ?? null,
    detail: status.detail ?? null,
    attempts: status.attempts,
    ...(status.knockedAt ? { knockedAt: Date.parse(status.knockedAt) } : {}),
    ...(status.joinedAt ? { joinedAt: Date.parse(status.joinedAt) } : {}),
    ...(status.endedAt ? { endedAt: Date.parse(status.endedAt) } : {})
  }
}

// A tool result: its structured content, else its first text block, read as a status or as the desktop's refusal.
function outcomeOf(raw: unknown, meetingId: string): CallOutcome {
  const result = (raw ?? {}) as { isError?: unknown; structuredContent?: unknown; content?: unknown }
  const first = Array.isArray(result.content) ? (result.content[0] as { type?: unknown; text?: unknown }) : undefined
  const text = first?.type === 'text' && typeof first.text === 'string' ? first.text : undefined
  let body: unknown = result.structuredContent
  if (body === undefined && text !== undefined) {
    try {
      body = JSON.parse(text)
    } catch {
      body = undefined
    }
  }
  if (result.isError === true) {
    const refusal = (body ?? {}) as { error?: unknown; reason?: unknown; message?: unknown }
    const named = [refusal.reason, refusal.error].map((v) => MeetingFailureReason.safeParse(v)).find((p) => p.success)
    const reason: MeetingFailureReason = named?.success
      ? named.data
      : refusal.error === 'denied' || refusal.error === 'unavailable'
        ? 'computer_unavailable'
        : 'internal'
    const detail = typeof refusal.message === 'string' ? refusal.message : (text ?? 'The Computer refused the meeting.')
    return { ok: false, definite: true, reason, detail: clip(detail) }
  }
  const parsed = MeetingStatus.safeParse(body)
  if (!parsed.success || parsed.data.meetingId !== meetingId)
    return {
      ok: false,
      definite: true,
      reason: 'internal',
      detail: 'The Computer answered with a status this daemon cannot read.'
    }
  return { ok: true, status: parsed.data }
}

// Wait for the work, or no longer than `ms`.
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))])
  clearTimeout(timer)
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}
