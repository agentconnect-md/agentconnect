// The agent daemon's meetings (meeting-notetaker.md §3, §5): the record, deduplication, the join it drives where it runs, and its lifetime.
import { randomUUID } from 'node:crypto'
import {
  MEETING_AUDIO_CHUNKS_MAX,
  MEETING_CHAT_LINE_MAX,
  MEETING_DETAIL_MAX,
  meetUrl,
  type AgentMeetingsSpec,
  type MeetingFailureReason,
  type MeetingState,
  type MeetingStatus,
  type ProviderCredential
} from '@agentconnect.md/protocol'
import type { ReadAsker } from '../assistant/place-access.js'
import {
  MEETING_NOTES_MAX_ATTEMPTS,
  isLiveMeetingState,
  type MeetingNotesRow,
  type MeetingProgress,
  type MeetingRecord,
  type MeetingRecords
} from '../store/meetings.js'
import { ComputerMeetingSource, type MeetingComputerPort } from './computer-source.js'
import type { MeetingSource, SourceReply } from './source.js'
import { MeetingTranscriber, type TranscribedAudio } from './transcript.js'

export type { MeetingComputerPort, MeetingConnection } from './computer-source.js'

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
/** How often audio is pulled while in the call (§4.1). */
export const MEETING_AUDIO_MS = 10_000
/** How long the audio left after a meeting ends is read for, and how often while the desktop still encodes it. */
const TAIL_MS = 60_000
const TAIL_POLL_MS = 2_000
/** Reads in one pull while the desktop holds more than one reply's chunks. */
const CATCH_UP_READS = 4
/** How long a transcription credential is reused before it is asked for again. */
const TRANSCRIPTION_CREDENTIAL_TTL_MS = 5 * 60_000
/** The longest glossary given to the transcription model. */
const GLOSSARY_MAX = 500
/** A meeting that ended longer ago than this no longer gets notes. */
export const MEETING_NOTES_MAX_AGE_MS = 24 * 60 * 60_000

/** Transcription (§4.3): the organization's `openai` connection, and one chunk's request. */
export interface MeetingTranscriptionPort {
  /** The connection, or null when no key is configured; rejects when that cannot be answered. */
  credentials(agentId: string): Promise<ProviderCredential | null>
  transcribe(
    credentials: ProviderCredential,
    audio: TranscribedAudio,
    prompt: string | undefined,
    signal: AbortSignal
  ): Promise<string>
}

/** This daemon's own joins (§4.2): why it cannot join, and the source of one meeting it runs. */
export interface MeetingLocalPort {
  /** Why this daemon cannot join meetings itself, or undefined when it can. */
  unavailable(): string | undefined
  /** `record` also records the whole call for its notes. */
  source(record: MeetingRecord, options?: { record?: boolean }): MeetingSource
}

export interface MeetingsDeps {
  records(): MeetingRecords
  /** The member holding a meeting on a pool store; undefined on a private store, where every record is this daemon's. */
  ownerId(): string | undefined
  /** Whether the Control Plane advertises `meetings-v1`. */
  served(): boolean
  /** Whether it files a meeting's recording with its notes (`notes-meeting-recording-v1`); absent, nothing is recorded. */
  recordingServed?(): boolean
  spec(agentId: string): AgentMeetingsSpec | undefined
  agentName(agentId: string): string
  /** Whether a transcription credential resolves for the agent (D3); rejects when that cannot be answered. */
  hasCredential(agentId: string): Promise<boolean>
  computer: MeetingComputerPort
  /** This daemon's own joins; absent, an agent set to join from its daemon is refused. */
  local?: MeetingLocalPort
  /** Tell the session that started a meeting that it failed, as a system turn; false when it cannot take it now. */
  notify(record: MeetingRecord, text: string): Promise<boolean>
  /** Transcribes a meeting's audio; absent, meetings join without pulling audio. */
  transcription?: MeetingTranscriptionPort
  /** A meeting's transcript is complete, so its notes are owed. */
  transcriptDone?(record: MeetingRecord): void
  /** The console link to a meeting's notes. */
  notesLink?(agentId: string, artifactId: string): string
  now(): number
  sleep?(ms: number, signal: AbortSignal): Promise<void>
  pollMs?: number
  audioMs?: number
  lostAfterMs?: number
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void }
}

export interface MeetingJoinRequest {
  agentId: string
  orgId: string | undefined
  code: string
  instructions?: string | undefined
  /** Null only for an invite from someone outside the organization (§7). */
  requester: ReadAsker | null
  requesterName?: string | undefined
  session: { key: string; id: string }
  /** A calendar invite's event title and its organizer and attendee addresses (§6, §7). */
  title?: string | undefined
  attendees?: readonly string[] | undefined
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
  /** Once the meeting ended after reaching the call: whether its notes are being written, written (with their link) or given up. */
  notes?: { state: 'writing' | 'written' | 'none'; link?: string }
}

export type MeetingJoinResult =
  | (MeetingView & { existing: boolean; message: string })
  | { state: 'failed'; reason: 'unsupported' | 'no_credential'; message: string }

type Final = { state: 'ended'; detail?: string } | { state: 'failed'; reason: MeetingFailureReason; detail: string }

interface Run {
  record: MeetingRecord
  // Whether the whole call is recorded for its notes, decided once as the meeting starts.
  recording: boolean
  abort: AbortController
  source: MeetingSource
  // Set once a leave or settlement owns the ending, so the poll loop neither closes the connection nor records a state.
  ending?: Promise<void>
  done: Promise<void>
  transcript?: MeetingTranscriber
  audioAt: number
  audioFinal: boolean
  completing?: Promise<void>
}

const iso = (ms: number | null): string | undefined => (ms === null ? undefined : new Date(ms).toISOString())
const msOf = (value: string | undefined): number | undefined => (value === undefined ? undefined : Date.parse(value))
const clip = (text: string): string =>
  text.length > MEETING_DETAIL_MAX ? `${text.slice(0, MEETING_DETAIL_MAX - 1)}…` : text
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** What the tools say of a meeting's notes: none before it ends or when it never reached the call. */
export function meetingNotesView(
  record: MeetingRecord,
  notes: MeetingNotesRow | undefined,
  link: ((artifactId: string) => string) | undefined
): MeetingView['notes'] {
  if (isLiveMeetingState(record.state) || record.joinedAt === null) return undefined
  if (notes?.artifactId && link) return { state: 'written', link: link(notes.artifactId) }
  if (notes && (notes.coveredAt !== null || notes.attempts >= MEETING_NOTES_MAX_ATTEMPTS)) return { state: 'none' }
  return { state: 'writing' }
}

/** A meeting as the tools show it. */
export function meetingView(record: MeetingRecord, notes?: MeetingView['notes']): MeetingView {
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
    ...at('endedAt'),
    ...(notes ? { notes } : {})
  }
}

/** The one line the notetaker posts in the meeting chat on joining (§3); it names the recording when the call is recorded. */
export function meetingChatLine(
  requesterName: string | null | undefined,
  agentName: string,
  recording = false
): string {
  const name = (requesterName ?? '').trim().slice(0, 100)
  const doing = recording ? 'recording and transcribing this meeting' : 'transcribing this meeting'
  const line = name
    ? `I'm ${name}'s notetaker agent, ${doing}`
    : `I'm ${agentName.trim().slice(0, 100) || 'an agent'}, a notetaker agent, ${doing}`
  return line.slice(0, MEETING_CHAT_LINE_MAX)
}

const NEXT_STEP: Record<MeetingFailureReason, string> = {
  refused: 'Google Meet refused to let it ask to join, on every try. Suggest trying again in a few minutes.',
  denied: 'The host denied it or removed it before admitting it. Ask the host to admit it, then join again.',
  admit_timeout: 'Nobody admitted it from the waiting room in time. Ask the host to admit it, then join again.',
  no_guests:
    "The meeting does not let guests ask to join. Ask the host to allow guests in the meeting's host controls, then join again.",
  invalid_meeting: 'The meeting code is not valid, or the meeting has ended. Check the link.',
  browser_lost: "The meeting's browser stopped. Suggest joining again.",
  unsupported: 'Joining is not possible from where the agent is set to join.',
  computer_unavailable:
    'The Computer the agent joins from could not be reached or refused the meeting. Check that it is online and that this agent may use it, then join again.',
  computer_stopped:
    "The Computer ended the meeting: it was paused, stopped or revoked, the agent's access was removed, or it stopped answering.",
  daemon_stopped:
    "The agent's daemon restarted or stopped, which ends its meetings. If the meeting is still going, join again.",
  no_credential: 'Meetings need an OpenAI key: an organization owner must add one under Infra → Provider keys.',
  transcription_failed:
    "The organization's OpenAI key or endpoint could not transcribe the meeting, so the notetaker left; notes cover what was transcribed before. An organization owner should check the key under Infra → Provider keys.",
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

/** The system turn that gives the requester's conversation the link to a meeting's notes (D5). */
export function meetingNotesNotice(record: MeetingRecord, link: string): string {
  return [
    `[Meeting notetaker] The notes of the Google Meet meeting ${record.code} (meetingId ${record.meetingId}) are written: ${link}`,
    'Organization owners and the members who attended can read them in Notes.',
    'Tell the people here in one sentence that the notes are ready, with the link; do not summarize the meeting here.'
  ].join('\n')
}

/** The glossary the transcription model is given: the names the notetaker goes by and the meeting's asks. */
export function transcriptionGlossary(record: MeetingRecord, agentName: string): string | undefined {
  const names = [...new Set([record.displayName, agentName].map((name) => name.trim()).filter(Boolean))]
  const parts = [
    ...(names.length ? [`Names: ${names.join(', ')}.`] : []),
    ...(record.instructions ? [record.instructions] : [])
  ]
  const text = parts.join(' ').replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, GLOSSARY_MAX) : undefined
}

/** The meetings this daemon holds, and the join each one runs. */
export class Meetings {
  private readonly runs = new Map<string, Run>()
  private readonly joining = new Map<string, Promise<unknown>>()
  private readonly credentials = new Map<string, { present: boolean; at: number }>()
  private readonly checking = new Map<string, Promise<boolean>>()
  private readonly noticeTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly transcriptionKeys = new Map<string, { credentials: ProviderCredential | null; at: number }>()
  // Aborted on stop, so a tail's waits end with the daemon.
  private readonly stopping = new AbortController()
  private stopped = false

  constructor(private readonly deps: MeetingsDeps) {}

  /** Whether the agent's sessions are offered the tools: the CP serves meetings, its spec has them, and no answered check found the credential absent (§5). */
  offered(agentId: string): boolean {
    if (!this.available(agentId)) return false
    const known = this.credentials.get(agentId)
    if (!known || this.deps.now() - known.at > MEETING_CREDENTIAL_TTL_MS) void this.credential(agentId)
    return known === undefined || known.present
  }

  /** Whether the agent's sessions may call the tools: the CP serves meetings and its spec has them; join checks the credential. */
  available(agentId: string): boolean {
    return this.deps.served() && this.deps.spec(agentId) !== undefined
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
    const cannot =
      spec.location.kind === 'daemon'
        ? this.deps.local
          ? this.deps.local.unavailable()
          : 'this daemon does not join meetings itself'
        : undefined
    if (cannot !== undefined)
      return {
        state: 'failed',
        reason: 'unsupported',
        message: `This agent is set to join meetings from its own daemon, which cannot join: ${cannot}. An owner can install what is missing or pick a Computer in the agent's Meetings settings.`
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
        title: req.title ?? null,
        attendees: req.attendees ? [...req.attendees] : null,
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
          `The notetaker is joining as "${spec.displayName}" from the agent's ${location.kind === 'daemon' ? 'own daemon' : 'Computer'}. It asks to join as a guest, so the host must admit it from the waiting room. ` +
          'Tell the person it is on its way and that organization owners and the members who attended can read its notes; then poll getMeeting with this meetingId every minute or so until it reads in_call, ended or failed.'
      }
    })
  }

  /** The agent's meeting, from any of its sessions. */
  async get(agentId: string, meetingId: string): Promise<MeetingRecord | undefined> {
    return await this.deps.records().get(agentId, meetingId)
  }

  /** What the tools say of a meeting's notes. */
  async notesOf(record: MeetingRecord): Promise<MeetingView['notes']> {
    if (isLiveMeetingState(record.state) || record.joinedAt === null) return undefined
    const notes = await this.deps.records().notes(record.meetingId)
    const link = this.deps.notesLink
    return meetingNotesView(record, notes, link ? (artifactId) => link(record.agentId, artifactId) : undefined)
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
    // Their notes run over the transcript so far (§5 "Lifetime").
    await this.completeUnfinished(owner === undefined ? {} : { ownerId: owner })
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
    await this.completeUnfinished({ notOwnerId: owner, agentIds })
  }

  /** Clean stop: leave live meetings best-effort and record them failed; the next start tells their conversations. */
  async stop(): Promise<void> {
    this.stopped = true
    this.stopping.abort()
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
      await this.completeUnfinished(owner === undefined ? {} : { ownerId: owner })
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
    const recording = this.records(record)
    const run: Run = {
      record,
      recording,
      abort: new AbortController(),
      source: this.sourceFor(record, recording),
      done: Promise.resolve(),
      audioAt: 0,
      audioFinal: false
    }
    run.transcript = this.transcriberFor(run)
    this.runs.set(record.meetingId, run)
    run.done = this.drive(run)
      .catch((error: unknown) => {
        this.deps.log.warn(`meetings: ${record.meetingId} join failed: ${messageOf(error)}`)
        if (!run.ending)
          return this.settle(record, { state: 'failed', reason: 'internal', detail: messageOf(error) }, true)
      })
      .then(() => undefined)
      .finally(async () => {
        if (!run.ending) await run.source.close().catch(() => undefined)
        if (!run.ending) await this.completeTranscript(run, { discard: false })
        if (this.runs.get(record.meetingId) === run) this.runs.delete(record.meetingId)
      })
  }

  // Whether the whole call is recorded: joined here, its notes on, and a Control Plane that files the recording with them.
  private records(record: MeetingRecord): boolean {
    return (
      record.location.kind === 'daemon' &&
      this.deps.spec(record.agentId)?.notes === true &&
      this.deps.recordingServed?.() === true
    )
  }

  // Where the meeting runs: a Computer (§4.1) or this daemon's own browser (§4.2).
  private sourceFor(record: MeetingRecord, recording: boolean): MeetingSource {
    const { location } = record
    if (location.kind === 'computer') return new ComputerMeetingSource(record, location.computerId, this.deps.computer)
    if (!this.deps.local) throw new Error('this daemon does not join meetings itself')
    return this.deps.local.source(record, { record: recording })
  }

  // Ready the place, start the join and read its state until it is final.
  private async drive(run: Run): Promise<void> {
    const { record, source } = run
    const prepared = await source.prepare()
    if (run.ending) return
    if (!prepared.ok)
      return await this.settle(record, { state: 'failed', reason: prepared.reason, detail: prepared.detail }, true)
    const sleep = this.deps.sleep ?? abortableSleep
    const lostAfter = this.deps.lostAfterMs ?? MEETING_LOST_AFTER_MS
    const startArgs = {
      meetingId: record.meetingId,
      code: record.code,
      displayName: record.displayName,
      chatLine: meetingChatLine(record.requesterName, this.deps.agentName(record.agentId), run.recording)
    }
    let answeredAt = this.deps.now()
    // A start is idempotent per meeting, so one that may not have arrived is sent again until the place answers.
    for (;;) {
      const started = await source.start(startArgs)
      if (run.ending) return
      if (started.ok) {
        if ((await this.apply(run, started.value)) !== 'live') return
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
      const polled = await source.state()
      if (run.ending) return
      if (polled.ok) {
        answeredAt = this.deps.now()
        const live = await this.apply(run, polled.value)
        if (live === 'gone') return
        // Audio is read while in the call, and once it ends the rest of it, until the place says there is no more.
        if (record.joinedAt !== null) await this.pullAudio(run, live === 'final' ? 'tail' : 'live', () => !!run.ending)
        if (live === 'final') return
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

  // Record a status from where it runs: `final` once it ended, `gone` when the store no longer holds it live.
  private async apply(run: Run, status: MeetingStatus): Promise<'live' | 'final' | 'gone'> {
    const { record } = run
    const progress = progressOf(status)
    const updated = await this.deps.records().progress(record.meetingId, progress, this.deps.now())
    if (!updated) {
      // Settled elsewhere (a pool takeover) or deleted with its session or agent: nothing follows it, so it is left.
      run.transcript?.abandon()
      await this.leavePlace(run, false)
      return 'gone'
    }
    Object.assign(record, progress)
    if (status.state === 'failed') await this.told(record)
    return isLiveMeetingState(status.state) ? 'live' : 'final'
  }

  // A transcriber for a meeting this daemon transcribes; undefined without transcription.
  private transcriberFor(run: Run): MeetingTranscriber | undefined {
    const port = this.deps.transcription
    if (!port) return undefined
    const { record } = run
    const glossary = transcriptionGlossary(record, this.deps.agentName(record.agentId))
    return new MeetingTranscriber({
      meetingId: record.meetingId,
      append: (row) => this.deps.records().appendTranscript(row),
      credentials: (fresh) => this.transcriptionCredentials(record.agentId, fresh),
      transcribe: (credentials, audio, signal) => port.transcribe(credentials, audio, glossary, signal),
      joinedAt: () => record.joinedAt,
      // A missing or refused key ends the meeting; its notes cover what was transcribed (§8).
      fatal: (detail) =>
        void this.end(record, run, { state: 'failed', reason: 'transcription_failed', detail }).catch(
          (error: unknown) => this.deps.log.warn(`meetings: ${record.meetingId} ending failed: ${messageOf(error)}`)
        ),
      now: () => this.deps.now(),
      sleep: (ms, signal) => (this.deps.sleep ?? abortableSleep)(ms, signal),
      log: this.deps.log
    })
  }

  // The agent's transcription key, kept a few minutes so a Control Plane outage does not stop a meeting's transcript.
  private async transcriptionCredentials(agentId: string, fresh: boolean): Promise<ProviderCredential | null> {
    const port = this.deps.transcription
    if (!port) return null
    const known = this.transcriptionKeys.get(agentId)
    if (known && !fresh && this.deps.now() - known.at < TRANSCRIPTION_CREDENTIAL_TTL_MS) return known.credentials
    try {
      const credentials = await port.credentials(agentId)
      this.transcriptionKeys.set(agentId, { credentials, at: this.deps.now() })
      return credentials
    } catch (error) {
      if (known?.credentials) return known.credentials
      throw error
    }
  }

  // Read the meeting's audio for its transcript: every 10 s while live, or after it ended until the desktop has no more.
  private async pullAudio(run: Run, mode: 'live' | 'tail', interrupted: () => boolean = () => false): Promise<void> {
    const transcript = run.transcript
    if (!transcript || run.audioFinal) return
    const now = this.deps.now()
    if (mode === 'live' && now - run.audioAt < (this.deps.audioMs ?? MEETING_AUDIO_MS)) return
    run.audioAt = now
    const deadline = now + TAIL_MS
    const sleep = this.deps.sleep ?? abortableSleep
    for (let reads = 1; ; reads++) {
      // The poll loop's reads stop once a leave takes over; the leave reads the tail itself.
      if (interrupted()) return
      const read = await run.source.audio(transcript.lastSeq)
      const audio = read.ok ? read.value : undefined
      if (audio) {
        transcript.receive(audio)
        if (audio.final) {
          run.audioFinal = true
          return
        }
      }
      const full = audio?.chunks.length === MEETING_AUDIO_CHUNKS_MAX
      if (mode === 'live') {
        if (!full || reads >= CATCH_UP_READS) return
        continue
      }
      if ((!read.ok && read.definite) || this.deps.now() >= deadline || this.stopping.signal.aborted) return
      // The desktop still encodes the last chunk, or holds more than one reply.
      if (!full) await sleep(TAIL_POLL_MS, this.stopping.signal)
    }
  }

  // The meeting is over here: its transcript is finished, and if it reached the call its notes are owed (§6).
  private async completeTranscript(run: Run, opts: { discard: boolean }): Promise<void> {
    run.completing ??= (async () => {
      await run.transcript?.finish(opts)
      if (!run.transcript) return
      // The stored record decides: a leave settles its own copy, and a record gone or still live owes nothing.
      const record = await this.deps.records().get(run.record.agentId, run.record.meetingId)
      if (!record || record.joinedAt === null || isLiveMeetingState(record.state)) return
      await this.deps.records().transcriptComplete(record, this.deps.now())
      this.deps.transcriptDone?.(record)
    })().catch((error: unknown) =>
      this.deps.log.warn(`meetings: ${run.record.meetingId} transcript not completed: ${messageOf(error)}`)
    )
    await run.completing
  }

  // Meetings that ended without this daemon finishing their transcript: their notes run over what was stored.
  private async completeUnfinished(filter: { ownerId?: string; notOwnerId?: string; agentIds?: readonly string[] }) {
    const since = this.deps.now() - MEETING_NOTES_MAX_AGE_MS
    for (const record of await this.deps.records().uncompleted({ ...filter, since })) {
      if (this.runs.has(record.meetingId)) continue
      await this.deps.records().transcriptComplete(record, this.deps.now())
      this.deps.transcriptDone?.(record)
    }
  }

  // Leave or settle a meeting this daemon may be running, then record how it ended.
  private async end(record: MeetingRecord, run: Run | undefined, final: Final, notify = true): Promise<void> {
    if (!run) return await this.settle(record, final, notify)
    if (run.ending) return await run.ending
    run.ending = (async () => {
      run.abort.abort()
      // A meeting whose transcription failed, or a daemon stopping, reads no more audio.
      const tail = !this.stopped && !(final.state === 'failed' && final.reason === 'transcription_failed')
      if (!tail) run.transcript?.stop()
      await within(run.done, LEAVE_WAIT_MS)
      const left = await this.leavePlace(run, tail)
      const ended: Final =
        final.state === 'ended' && !left.ok
          ? { state: 'ended', detail: `The Computer did not confirm leaving: ${left.detail}` }
          : final
      await this.settle(record, ended, notify, left.ok ? left.value : undefined)
      await this.completeTranscript(run, { discard: !tail })
    })()
    await run.ending
  }

  // Ask where it runs to leave, then with `tail` read the audio it still holds.
  private async leavePlace(run: Run, tail: boolean): Promise<SourceReply<MeetingStatus>> {
    const outcome = await run.source.leave()
    if (tail && run.record.joinedAt !== null) await this.pullAudio(run, 'tail')
    await run.source.close().catch(() => undefined)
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
