// Questions asked in a call (google-meeting-service.md §8.5): one round at a time per meeting, each reading what was said, asking the locked session and posting its reply.
import type { ReadTranscriptOutput, SessionMeetingEvent } from '@agentconnect.md/protocol'
import { isNoResponseBody } from '../session/no-response.js'
import type { MeetingCallState, MeetingServiceState } from '../store/meeting-service.js'
import {
  callRecord,
  callRoundPrompt,
  markedSegments,
  spokenSegments,
  type CallSegment,
  type SpeechSegment
} from './call-prompt.js'

/** A question older than this is dropped: its moment has passed. */
export const CALL_QUESTION_FRESH_MS = 2 * 60_000
/** The most answers one meeting gets. */
export const CALL_ROUNDS_MAX = 30
/** The longest one round takes to answer. */
export const CALL_ROUND_TIMEOUT_MS = 60_000
/** How long a round waits before it reads or posts again: the chat's own interval. */
export const CALL_RETRY_MS = 10_000
/** Chat posts tried while the chat's interval refuses them. */
const POST_TRIES = 3

/** What the service answers for a meeting that will never be read again. */
export const CALL_GONE_CODES: ReadonlySet<string> = new Set(['forbidden', 'not_found', 'expired'])

export const CALL_TIMED_OUT = "I couldn't find that in time."
export const CALL_CANNOT_ANSWER = "I can't answer right now."

/** One meeting's round, as every step needs it. */
export interface CallRound {
  agentId: string
  ticketId: string
  meetingId: string
  /** The owner session's outward id. */
  sessionId: string
  requesterUserId: string
}

export type CallRead = { ok: true; page: ReadTranscriptOutput } | { ok: false; gone: boolean; message: string }
export type CallAnswer =
  | { kind: 'reply'; text: string; sources: string[] }
  | { kind: 'timeout'; sources: string[] }
  | { kind: 'failed'; reason: string }
  /** The locked session was not opened, so nothing ran. */
  | { kind: 'closed'; reason: string }
export type CallPost = { ok: true } | { ok: false; code: string; message: string }

export interface CallRoundsHost {
  state(): MeetingServiceState
  now(): number
  sleep(ms: number): Promise<void>
  /** This daemon serves the agent and is not draining. */
  mayRun(agentId: string): boolean
  /** Whether the owner session is still there to answer for. */
  ownerAlive(round: CallRound): Promise<boolean>
  read(round: CallRound, after: number | undefined): Promise<CallRead>
  /** Ask the locked session, which `timeoutMs` stops. */
  ask(round: CallRound, prompt: string, timeoutMs: number): Promise<CallAnswer>
  post(round: CallRound, text: string): Promise<CallPost>
  /** The most characters one post may hold beside its signature. */
  postLimit(agentId: string): number
  /** Whether the requester turned lookups on for this meeting. */
  lookups(round: CallRound): Promise<boolean>
  /** One line in the owner conversation, starting no turn. */
  record(round: CallRound, text: string): Promise<void>
  timeZone(round: CallRound): Promise<string | undefined>
  /** End the meeting's locked session and its process. */
  close(round: Pick<CallRound, 'agentId' | 'meetingId' | 'sessionId'>): Promise<void>
  log: { info(message: string): void; warn(message: string): void }
}

export class CallRounds {
  private readonly running = new Map<string, Promise<void>>()
  /** Tickets whose call is over, so a round it cut says nothing. */
  private readonly over = new Set<string>()

  constructor(private readonly host: CallRoundsHost) {}

  /** Keep on the ticket's row that a round is due for a mention; false when its moment has passed. */
  async note(event: SessionMeetingEvent): Promise<boolean> {
    const at = Date.parse(event.at)
    if (!Number.isFinite(at) || this.host.now() - at > CALL_QUESTION_FRESH_MS) return false
    const { meetingId, sessionId, requesterUserId } = event
    const fresh = {
      meetingId,
      sessionId,
      requesterUserId,
      dueAt: null,
      after: null,
      rounds: 0,
      marked: false,
      told: []
    }
    // Each mention moves the time on, so one that comes during a round is never taken for that round's own.
    const due = (call: MeetingCallState) => ({ ...call, dueAt: Math.max(at, (call.dueAt ?? 0) + 1) })
    return (await this.host.state().updateCall(event.ticketId, due, fresh)) !== undefined
  }

  /** Run what is due for a ticket, one round at a time; a mention meanwhile makes one more. */
  start(ticketId: string): Promise<void> {
    const current = this.running.get(ticketId)
    if (current) return current
    const run = this.drain(ticketId)
      .catch((error: unknown) => this.host.log.warn(`meetings: questions stopped: ${messageOf(error)}`))
      .finally(() => {
        this.running.delete(ticketId)
      })
    this.running.set(ticketId, run)
    return run
  }

  /** After a restart: the rounds that were due and are still fresh. */
  async resume(): Promise<void> {
    for (const row of await this.host.state().dueCalls(this.host.now() - CALL_QUESTION_FRESH_MS))
      if (this.host.mayRun(row.agentId)) void this.start(row.ticketId)
  }

  /** The call is over: nothing more is due, and the locked session closes. */
  async end(event: Pick<SessionMeetingEvent, 'ticketId' | 'agentId' | 'meetingId' | 'sessionId'>): Promise<void> {
    this.over.add(event.ticketId)
    try {
      if (!(await this.host.state().updateCall(event.ticketId, (call) => ({ ...call, dueAt: null })))) return
      await this.host.close(event)
      const running = this.running.get(event.ticketId)
      if (!running) return
      await running
      // Again, for a session the round was still opening.
      await this.host.close(event)
    } finally {
      this.over.delete(event.ticketId)
    }
  }

  private async drain(ticketId: string): Promise<void> {
    for (;;) {
      const row = await this.host.state().ticket(ticketId)
      const due = row?.call?.dueAt
      if (!row?.call || due === null || due === undefined || !this.host.mayRun(row.agentId)) return
      const { meetingId, sessionId, requesterUserId } = row.call
      const round: CallRound = { agentId: row.agentId, ticketId, meetingId, sessionId, requesterUserId }
      if (this.host.now() - due > CALL_QUESTION_FRESH_MS || !(await this.host.ownerAlive(round))) {
        await this.settle(ticketId, due)
        continue
      }
      if (row.call.rounds >= CALL_ROUNDS_MAX) {
        await this.settle(ticketId, due)
        await this.once(
          round,
          'exhausted',
          `**Asked in the meeting** · ${CALL_ROUNDS_MAX} questions were answered, the most for one meeting, so no more are answered in this one.`
        )
        continue
      }
      if (await this.round(round, row.call, due)) continue
      // The transcript could not be read: tried again while the question is fresh.
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  /** One round; false when the transcript could not be read now. */
  private async round(round: CallRound, call: MeetingCallState, due: number): Promise<boolean> {
    const first = await this.readOn(round, call.after ?? undefined)
    if (first === 'later') return false
    if (first === 'over') {
      await this.settle(round.ticketId, due)
      return true
    }
    let { after } = first
    const marks = markedSegments(first.segments)
    const said = spokenSegments(first.segments)
    // Segments are marked where questions are listened for; there, a mention an earlier round already read asks nothing new.
    const question = marks.length > 0 ? marks : call.marked ? [] : said.slice(-1)
    if (question.length === 0) {
      await this.settle(round.ticketId, due, { after: after ?? null })
      return true
    }
    const lookups = await this.host.lookups(round)
    // One deadline for the whole round, a second ask included.
    const until = this.host.now() + CALL_ROUND_TIMEOUT_MS
    const ask = (segments: CallSegment[]) =>
      this.host.ask(round, callRoundPrompt({ segments, lookups }), until - this.host.now())
    if (this.over.has(round.ticketId)) return true
    let answer = await ask(first.segments)
    // A name and then a breath: the question comes as speech of its own, which nothing marks.
    if (isSilence(answer) && question.at(-1) === said.at(-1)) {
      const more = await this.saidNext(round, after, until)
      if (more && !this.over.has(round.ticketId)) {
        question.push(spokenSegments(more.segments)[0]!)
        after = more.after
        answer = await ask(more.segments)
      }
    }
    if (this.over.has(round.ticketId)) return true
    // Cut by this daemon stopping or handing the agent over: the round stays due for whoever serves it next.
    if (answer.kind !== 'reply' && !this.host.mayRun(round.agentId)) return true
    // Counted and moved on before anything is posted, so a restart never answers the same question twice; silence is not an answer.
    await this.settle(round.ticketId, due, {
      after: after ?? null,
      marked: call.marked || marks.length > 0,
      rounds: call.rounds + (isSilence(answer) ? 0 : 1)
    })
    await this.deliver(round, question, answer)
    return true
  }

  /** Everything after segment `after`; `over` once the meeting is, `later` when it cannot be read now. */
  private async readOn(round: CallRound, after: number | undefined): Promise<ReadOn | 'over' | 'later'> {
    const segments: CallSegment[] = []
    for (;;) {
      const read = await this.host.read(round, after)
      if (!read.ok) return read.gone ? 'over' : 'later'
      // The call is over once its transcript is final, and that one is numbered anew.
      if (read.page.version === 'final') return 'over'
      segments.push(...read.page.segments)
      after = segments.at(-1)?.seq ?? after
      if (read.page.next === undefined || read.page.segments.length === 0) return { segments, after }
      after = read.page.next
    }
  }

  /** What was said after segment `after` and before the next mention, which has a round of its own; waited for once, and undefined when nothing was or `until` has passed. */
  private async saidNext(round: CallRound, after: number | undefined, until: number): Promise<ReadOn | undefined> {
    for (let waited = false; ; waited = true) {
      const read = await this.readOn(round, after)
      const left = until - this.host.now()
      if (read === 'over' || left <= 0 || this.over.has(round.ticketId)) return undefined
      if (read !== 'later') {
        const marked = read.segments.indexOf(markedSegments(read.segments)[0]!)
        const segments = marked < 0 ? read.segments : read.segments.slice(0, marked)
        if (spokenSegments(segments).length > 0) return { segments, after: segments.at(-1)!.seq }
        if (marked >= 0) return undefined
      }
      if (waited) return undefined
      await this.host.sleep(Math.min(CALL_RETRY_MS, left))
    }
  }

  private async deliver(round: CallRound, question: SpeechSegment[], answer: CallAnswer): Promise<void> {
    if (answer.kind === 'reply') {
      if (isSilence(answer)) return
      const fitted = fit(answer.text, this.host.postLimit(round.agentId))
      const posted = await this.post(round, fitted)
      return await this.recordRound(round, question, answer.sources, {
        answer: fitted,
        posted: posted.ok,
        ...(posted.ok ? {} : { why: posted.message })
      })
    }
    if (answer.kind === 'timeout') {
      await this.post(round, CALL_TIMED_OUT)
      return await this.recordRound(round, question, answer.sources, { failed: 'it took more than a minute.' })
    }
    if (answer.kind === 'closed') {
      if (!(await this.tell(round.ticketId, 'closed'))) return
      await this.post(round, CALL_CANNOT_ANSWER)
      return await this.recordRound(round, question, [], { failed: answer.reason })
    }
    await this.post(round, CALL_CANNOT_ANSWER)
    await this.recordRound(round, question, [], { failed: answer.reason })
  }

  /** Post, waiting out the chat's interval when it refuses. */
  private async post(round: CallRound, text: string): Promise<CallPost> {
    for (let tries = 1; ; tries++) {
      const posted = await this.host.post(round, text)
      if (posted.ok || posted.code !== 'rate_limited' || tries >= POST_TRIES) return posted
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  private async recordRound(
    round: CallRound,
    question: SpeechSegment[],
    sources: string[],
    outcome: Parameters<typeof callRecord>[0]['outcome']
  ): Promise<void> {
    const timeZone = await this.host.timeZone(round).catch(() => undefined)
    await this.write(round, callRecord({ question, at: this.host.now(), timeZone, sources, outcome }))
  }

  private async write(round: CallRound, text: string): Promise<void> {
    await this.host
      .record(round, text)
      .catch((error: unknown) => this.host.log.warn(`meetings: a question was not recorded: ${messageOf(error)}`))
  }

  private async once(round: CallRound, what: string, text: string): Promise<void> {
    if (await this.tell(round.ticketId, what)) await this.write(round, text)
  }

  /** True the first time a meeting is told `what`. */
  private async tell(ticketId: string, what: string): Promise<boolean> {
    let first = false
    await this.host.state().updateCall(ticketId, (call) => {
      first = !call.told.includes(what)
      return first ? { ...call, told: [...call.told, what] } : call
    })
    return first
  }

  /** The round that was due at `due` is done; a mention that came meanwhile stays due. */
  private async settle(ticketId: string, due: number, done: Partial<MeetingCallState> = {}): Promise<void> {
    await this.host.state().updateCall(ticketId, (call) => ({
      ...call,
      ...done,
      dueAt: call.dueAt === due ? null : call.dueAt
    }))
  }
}

interface ReadOn {
  segments: CallSegment[]
  after: number | undefined
}

/** The agent was not asked anything, so nothing is posted, recorded or counted. */
const isSilence = (answer: CallAnswer): boolean =>
  answer.kind === 'reply' && (!answer.text.trim() || isNoResponseBody(answer.text.trim()))

/** A text cut to `limit` characters as a reader counts them, ending in "…". */
export function fit(text: string, limit: number): string {
  const chars = [...text.replace(/\s+/g, ' ').trim()]
  return chars.length <= limit
    ? chars.join('')
    : `${chars
        .slice(0, Math.max(0, limit - 1))
        .join('')
        .trimEnd()}…`
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
