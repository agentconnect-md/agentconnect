// Following a call (google-meeting-service.md §8.5): one round at a time per meeting, each reading what was said, asking the in-call session, which stays silent unless it is meant, and posting its reply.
import type { ReadTranscriptOutput, SessionMeetingEvent } from '@agentconnect.md/protocol'
import { isNoResponseBody } from '../session/no-response.js'
import type { MeetingCallState, MeetingServiceState } from '../store/meeting-service.js'
import type { AskedAt } from './call-controls.js'
import { workspaceLine, type CallPlace } from './call-workspace.js'
import {
  callRecord,
  callRoundPrompt,
  chatMessageMs,
  markedSegments,
  spokenSegments,
  type CallSegment,
  type CallState,
  type SpeechSegment
} from './call-prompt.js'

/** Speech older than this is dropped: its moment has passed. */
export const CALL_SPEECH_FRESH_MS = 2 * 60_000
/** The most answers one meeting gets. */
export const CALL_ANSWERS_MAX = 30
/** Rounds after which only a name starts one. */
export const CALL_OPEN_ROUNDS_MAX = 600
/** The most rounds one meeting costs, whatever the service sends or marks. */
export const CALL_ROUNDS_MAX = 700
/** How long a round waits to learn how the meeting stands, before it goes on without. */
export const CALL_STATE_WAIT_MS = 2_000
/** Failed rounds in a row after which only a name starts one, until one succeeds. */
export const CALL_FAILURES_MAX = 3
/** How long the last answer is something people may go on from. */
export const CALL_ANSWER_RECENT_MS = 60_000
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
  /** `judges`: its model may answer without its name said. */
  | { kind: 'reply'; text: string; sources: string[]; judges?: boolean }
  | { kind: 'timeout'; sources: string[] }
  | { kind: 'failed'; reason: string }
  /** The in-call session was not opened, so nothing ran. */
  | { kind: 'closed'; reason: string }
export type CallPost = { ok: true } | { ok: false; code: string; message: string }

/** What one round is asked with. */
export interface CallAsk {
  /** In a new session, which knows nothing of the one before. */
  anew: boolean
  lookups: boolean
  /** The directory it works in. */
  place: CallPlace
  asked: AskedAt
}

export interface CallRoundsHost {
  state(): MeetingServiceState
  now(): number
  sleep(ms: number): Promise<void>
  /** This daemon serves the agent and is not draining. */
  mayRun(agentId: string): boolean
  /** Whether the owner session is still there to answer for. */
  ownerAlive(round: CallRound): Promise<boolean>
  read(round: CallRound, after: number | undefined): Promise<CallRead>
  /** Ask the in-call session, which `timeoutMs` stops. */
  ask(round: CallRound, prompt: string, timeoutMs: number, ask: CallAsk): Promise<CallAnswer>
  post(round: CallRound, text: string): Promise<CallPost>
  /** The most characters one post may hold beside its signature. */
  postLimit(agentId: string): number
  /** Whether the requester turned lookups on for this meeting. */
  lookups(round: CallRound): Promise<boolean>
  /** Where a round works now; nothing is prepared for one that is no longer `current`. */
  place(round: CallRound, lookups: boolean, current: () => boolean): Promise<CallPlace>
  /** How the meeting stands at this moment; undefined when that cannot be read soon enough. */
  callState(round: CallRound): Promise<CallState | undefined>
  /** One line in the owner conversation, starting no turn. */
  record(round: CallRound, text: string): Promise<void>
  timeZone(round: CallRound): Promise<string | undefined>
  /** End the meeting's in-call session and its process; `moving` keeps the workspace its next one opens in. */
  close(round: Pick<CallRound, 'agentId' | 'meetingId' | 'sessionId'>, moving?: CallPlace): Promise<void>
  log: { info(message: string): void; warn(message: string): void }
}

/** Why an answer that was ready is not posted. */
const CALL_WITHDRAWN = 'internal information was turned off before the answer was posted.'

/** {@link MeetingCallState.earlier} of a session begun again before it was shown anything: segments count from 0. */
const NOTHING_BEFORE = -1

export class CallRounds {
  private readonly running = new Map<string, Promise<void>>()
  /** Tickets whose call is over, so a round it cut says nothing. */
  private readonly over = new Set<string>()
  /** How often each ticket's session was begun again, so a round of the one before is dropped. */
  private readonly begun = new Map<string, number>()
  /** Sessions being closed to begin again, which the next round waits for. */
  private readonly closing = new Map<string, Promise<unknown>>()
  /** The question each ticket's session is being asked. */
  private readonly asking = new Map<string, Promise<unknown>>()
  /** Who was in the call and shared when each ticket's session was last told. */
  private readonly toldPeople = new Map<string, string>()

  constructor(private readonly host: CallRoundsHost) {}

  /** Keep on the ticket's row that a round is due for speech; false when its moment has passed. */
  async note(event: SessionMeetingEvent): Promise<boolean> {
    const at = Date.parse(event.at)
    if (!Number.isFinite(at) || this.host.now() - at > CALL_SPEECH_FRESH_MS) return false
    const { meetingId, sessionId, requesterUserId } = event
    const fresh = {
      meetingId,
      sessionId,
      requesterUserId,
      dueAt: null,
      after: null,
      rounds: 0,
      told: []
    }
    // Each stretch of speech moves the time on, so one that comes during a round is never taken for that round's own.
    const due = (call: MeetingCallState) => ({ ...call, dueAt: Math.max(at, (call.dueAt ?? 0) + 1) })
    return (await this.host.state().updateCall(event.ticketId, due, fresh)) !== undefined
  }

  /** Run what is due for a ticket, one round at a time; speech meanwhile makes one more. */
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
    for (const row of await this.host.state().dueCalls(this.host.now() - CALL_SPEECH_FRESH_MS))
      if (this.host.mayRun(row.agentId)) void this.start(row.ticketId)
  }

  /** The call is over: nothing more is due, and the in-call session closes. */
  async end(event: Pick<SessionMeetingEvent, 'ticketId' | 'agentId' | 'meetingId' | 'sessionId'>): Promise<void> {
    this.over.add(event.ticketId)
    try {
      const asked = await this.host.state().updateCall(event.ticketId, (call) => ({ ...call, dueAt: null }))
      // Also when nothing was asked: its workspace may be there.
      await this.host.close(event)
      if (!asked) return
      const running = this.running.get(event.ticketId)
      if (!running) return
      await running
      // Again, for a session the round was still opening.
      await this.host.close(event)
    } finally {
      this.over.delete(event.ticketId)
      this.begun.delete(event.ticketId)
      this.toldPeople.delete(event.ticketId)
    }
  }

  /** Close a meeting's session so that nothing it looked up is left to repeat; the next round opens a new one, which reads the transcript again. */
  async beginAgain(meeting: Pick<CallRound, 'agentId' | 'meetingId' | 'sessionId'>, moving?: CallPlace): Promise<void> {
    const ticketId = await this.host.state().callTicketOf(meeting.agentId, meeting.meetingId)
    // Nothing was asked yet, but its workspace may be there.
    if (ticketId === undefined) return await this.host.close(meeting, moving)
    this.begun.set(ticketId, (this.begun.get(ticketId) ?? 0) + 1)
    const before = this.closing.get(ticketId) ?? Promise.resolve()
    const closing = before
      .catch(() => undefined)
      .then(async () => {
        await this.host.state().updateCall(ticketId, (call) => ({
          ...call,
          after: null,
          earlier: call.after ?? call.earlier ?? NOTHING_BEFORE,
          place: moving?.at ?? 'empty'
        }))
        await this.host.close(meeting, moving)
        // Again, for a session the round was still opening.
        const asking = this.asking.get(ticketId)
        if (!asking) return
        await asking.catch(() => undefined)
        await this.host.close(meeting, moving)
      })
    this.closing.set(ticketId, closing)
    try {
      await closing
    } finally {
      if (this.closing.get(ticketId) === closing) this.closing.delete(ticketId)
    }
  }

  private async drain(ticketId: string): Promise<void> {
    for (;;) {
      while (this.closing.has(ticketId)) await this.closing.get(ticketId)!.catch(() => undefined)
      const begun = this.begun.get(ticketId)
      const row = await this.host.state().ticket(ticketId)
      const due = row?.call?.dueAt
      if (!row?.call || due === null || due === undefined || !this.host.mayRun(row.agentId)) return
      const { meetingId, sessionId, requesterUserId } = row.call
      const round: CallRound = { agentId: row.agentId, ticketId, meetingId, sessionId, requesterUserId }
      if (this.host.now() - due > CALL_SPEECH_FRESH_MS || !(await this.host.ownerAlive(round))) {
        await this.settle(ticketId, due)
        continue
      }
      if (row.call.rounds >= CALL_ANSWERS_MAX || (row.call.asks ?? 0) >= CALL_ROUNDS_MAX) {
        await this.settle(ticketId, due)
        const why =
          row.call.rounds >= CALL_ANSWERS_MAX
            ? `${CALL_ANSWERS_MAX} answers were given, the most for one meeting`
            : 'this meeting reached the most the agent listens to'
        await this.once(
          round,
          'exhausted',
          `**Questions in the meeting** · No more questions are answered in this one: ${why}.`
        )
        continue
      }
      if (await this.round(round, row.call, due, begun)) continue
      // The transcript could not be read: tried again while the speech is fresh.
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  /** One round; false when the transcript could not be read now. */
  private async round(
    round: CallRound,
    call: MeetingCallState,
    due: number,
    begun: number | undefined
  ): Promise<boolean> {
    const asks = call.asks ?? 0
    const failures = call.failures ?? 0
    const namesOnly = call.judges === false || asks >= CALL_OPEN_ROUNDS_MAX || failures >= CALL_FAILURES_MAX
    const again = () => this.begun.get(round.ticketId) !== begun
    const fresh = <T extends { seq: number }>(segments: readonly T[]) =>
      segments.filter((segment) => segment.seq > (call.earlier ?? -1))
    const before = call.earlier === NOTHING_BEFORE ? null : call.earlier
    const from = namesOnly ? (call.seen ?? call.after ?? before) : call.after
    let read = await this.readOn(round, from ?? undefined)
    if (namesOnly && typeof read === 'object') {
      if (markedSegments(fresh(read.segments)).length === 0) {
        await this.settle(round.ticketId, due, { seen: read.after ?? null })
        return true
      }
      // The round itself reads everything since the last one, what was only looked through included.
      if (from !== call.after) read = await this.readOn(round, call.after ?? undefined)
    }
    if (read === 'later') return false
    if (read === 'over') {
      await this.settle(round.ticketId, due)
      return true
    }
    const { segments, after } = read
    const marks = markedSegments(fresh(segments))
    const said = spokenSegments(fresh(segments))
    const answeredMs = chatMessageMs(segments) ?? call.answeredMs
    if (said.length === 0) {
      // A session begun again has still to be shown what was said before.
      await this.settle(round.ticketId, due, call.earlier == null ? { after: after ?? null, answeredMs } : {})
      return true
    }
    const named = marks.length > 0
    const [lookups, state] = await Promise.all([this.host.lookups(round), this.host.callState(round)])
    if (this.over.has(round.ticketId) || again()) return true
    const current = () => !this.over.has(round.ticketId) && !again()
    const place = await this.host.place(round, lookups, current)
    if (!current()) return true
    if (place.at === 'empty' && place.failed !== undefined)
      await this.once(
        round,
        'workspace',
        `**Questions in the meeting** · The workspace could not be read: ${place.failed}`
      )
    // A session keeps the directory it was opened in, so another one is opened for this same round.
    if (place.at !== (call.place ?? 'empty')) {
      await this.beginAgain(round, place)
      return true
    }
    const sinceAnswer = call.answeredAt === undefined ? Infinity : this.host.now() - call.answeredAt
    // Who is there is told when it changed, and beside each name said, so a long call is not told it every time.
    const people = JSON.stringify([state?.call?.people, state?.call?.sharing])
    const tellPeople = named || call.earlier != null || this.toldPeople.get(round.ticketId) !== people
    // Speakers overlap and segments come in the order their text landed, so neither the first nor the last bounds the times.
    const asked = { from: Math.min(...said.map((s) => s.startMs)), to: Math.max(...said.map((s) => s.endMs)) }
    const asking = this.host.ask(
      round,
      callRoundPrompt({
        segments,
        lookups,
        workspace: workspaceLine(place),
        state,
        people: tellPeople,
        earlier: call.earlier,
        answeredMs,
        ...(sinceAnswer < CALL_ANSWER_RECENT_MS ? { sinceAnswerMs: sinceAnswer } : {})
      }),
      CALL_ROUND_TIMEOUT_MS,
      { anew: call.earlier != null, lookups, place, asked }
    )
    this.asking.set(round.ticketId, asking)
    const answer = await asking.finally(() => this.asking.delete(round.ticketId))
    // Asked of a session that is gone, so what it said is dropped and the round runs again.
    if (this.over.has(round.ticketId) || again()) return true
    const failed = answer.kind !== 'reply'
    if (failed) this.toldPeople.delete(round.ticketId)
    else if (tellPeople) this.toldPeople.set(round.ticketId, people)
    // Cut by this daemon stopping or handing the agent over: the round stays due for whoever serves it next.
    if (failed && !this.host.mayRun(round.agentId)) return true
    // An answer nobody asked for by name stands only on a model measured to judge that.
    const silent = failed ? !named : isSilence(answer) || (!named && answer.judges !== true)
    // Counted and moved on before anything is posted, so a restart never answers the same question twice; silence is not an answer.
    let dropped = false
    await this.settle(
      round.ticketId,
      due,
      {
        after: after ?? null,
        seen: null,
        earlier: null,
        rounds: call.rounds + (silent ? 0 : 1),
        asks: asks + 1,
        answeredMs,
        failures: failed ? failures + 1 : 0,
        ...(failed ? {} : { judges: answer.judges === true }),
        ...(failed || silent ? {} : { answeredAt: this.host.now() })
      },
      () => !(dropped = again())
    )
    if (dropped) return true
    if (!silent) await this.deliver(round, { segments: named ? marks : said, named }, answer, again)
    if (namesOnly) return true
    if (failed && failures + 1 >= CALL_FAILURES_MAX) await this.once(round, 'failing', namesOnlyLine(failureOf(answer)))
    else if (asks + 1 >= CALL_OPEN_ROUNDS_MAX)
      await this.once(round, 'names-only', namesOnlyLine('this is a long meeting.'))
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

  private async deliver(
    round: CallRound,
    question: CallQuestion,
    answer: CallAnswer,
    withdrawn: () => boolean
  ): Promise<void> {
    if (answer.kind === 'reply') {
      const fitted = fit(answer.text, this.host.postLimit(round.agentId))
      const posted = await this.post(round, fitted, withdrawn)
      if (!posted) return await this.recordRound(round, question, answer.sources, { failed: CALL_WITHDRAWN })
      return await this.recordRound(round, question, answer.sources, {
        answer: fitted,
        posted: posted.ok,
        ...(posted.ok ? {} : { why: posted.message })
      })
    }
    if (answer.kind === 'closed' && !(await this.tell(round.ticketId, 'closed'))) return
    await this.post(round, answer.kind === 'timeout' ? CALL_TIMED_OUT : CALL_CANNOT_ANSWER, withdrawn)
    await this.recordRound(round, question, answer.kind === 'timeout' ? answer.sources : [], {
      failed: failureOf(answer)
    })
  }

  /** Post, waiting out the chat's interval when it refuses; undefined when lookups were turned off before it was posted. */
  private async post(round: CallRound, text: string, withdrawn: () => boolean): Promise<CallPost | undefined> {
    for (let tries = 1; ; tries++) {
      if (withdrawn()) return undefined
      const posted = await this.host.post(round, text)
      if (posted.ok || posted.code !== 'rate_limited' || tries >= POST_TRIES) return posted
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  private async recordRound(
    round: CallRound,
    question: CallQuestion,
    sources: string[],
    outcome: Parameters<typeof callRecord>[0]['outcome']
  ): Promise<void> {
    const timeZone = await this.host.timeZone(round).catch(() => undefined)
    await this.write(
      round,
      callRecord({
        question: question.segments,
        named: question.named,
        at: this.host.now(),
        timeZone,
        sources,
        outcome
      })
    )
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

  /** The round that was due at `due` is done; speech that came meanwhile stays due. */
  private async settle(
    ticketId: string,
    due: number,
    done: Partial<MeetingCallState> = {},
    // Asked as the row is written; false leaves it as it is.
    still: () => boolean = () => true
  ): Promise<void> {
    await this.host
      .state()
      .updateCall(ticketId, (call) =>
        still() ? { ...call, ...done, dueAt: call.dueAt === due ? null : call.dueAt } : call
      )
  }
}

/** What the record shows of a round: the segments with a name in them, or all of it when no name was said. */
interface CallQuestion {
  segments: SpeechSegment[]
  named: boolean
}

const failureOf = (answer: Exclude<CallAnswer, { kind: 'reply' }>): string =>
  answer.kind === 'timeout' ? 'it took more than a minute.' : answer.reason

const namesOnlyLine = (why: string): string =>
  `**Questions in the meeting** · From now on the agent answers only when its name is said: ${why}`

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
