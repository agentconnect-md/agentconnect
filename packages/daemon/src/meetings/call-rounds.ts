// Following a call (google-meeting-service.md §8.5): one round at a time per meeting, each a turn of the meeting's session, which stays silent unless it is meant and whose reply is posted in the chat.
import type { ReadTranscriptOutput, SessionMeetingEvent } from '@agentconnect.md/protocol'
import { isNoResponseBody } from '../session/no-response.js'
import type { MeetingApprovalRow } from '../store/meeting-approvals.js'
import type { MeetingCallState, MeetingServiceState, MeetingSession } from '../store/meeting-service.js'
import type { MeetingAsk } from './approvals.js'
import type { AskedAt } from './call-controls.js'
import {
  askedOf,
  callRoundPrompt,
  chatMessageMs,
  isSpeech,
  markedSegments,
  OTHER_ANSWER,
  spokenSegments,
  type CallSegment,
  type CallState,
  type SpeechSegment
} from './call-prompt.js'

/** Speech older than this starts no round: its moment has passed. */
export const CALL_SPEECH_FRESH_MS = 2 * 60_000
/** The most answers and requests for approval one meeting gets, together. */
export const CALL_ANSWERS_MAX = 30
/** Rounds after which only a name starts one. */
export const CALL_OPEN_ROUNDS_MAX = 600
/** The most rounds one meeting costs, whatever the service sends or marks. */
export const CALL_ROUNDS_MAX = 700
/** Failed rounds in a row after which only a name starts one, until one succeeds. */
export const CALL_FAILURES_MAX = 3
/** A model that is not measured to judge gets a round without a name this long after its last one, so that the notes go on. */
export const CALL_NOTES_ROUND_MS = 5 * 60_000
/** How long the last answer is something people may go on from. */
export const CALL_ANSWER_RECENT_MS = 60_000
/** The longest one round takes. */
export const CALL_ROUND_TIMEOUT_MS = 5 * 60_000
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
  ticketId: string
  /** The outward id the service knows the session by. */
  sessionId: string
  session: MeetingSession
}

export type CallRead = { ok: true; page: ReadTranscriptOutput } | { ok: false; gone: boolean; message: string }
export type CallAnswer =
  /** `judges`: its model may answer without its name said. */
  | { kind: 'reply'; text: string; judges?: boolean }
  | { kind: 'timeout' }
  /** Something else ended the turn after it began. */
  | { kind: 'stopped' }
  | { kind: 'failed'; reason: string }
  /** The session could not be opened, so nothing ran. */
  | { kind: 'closed'; reason: string }
export type CallPost = { ok: true } | { ok: false; code: string; message: string }

export interface CallAsk {
  timeoutMs: number
  /** What the conversation shows as asked, once the round answers it. */
  shown: string
  /** What of a reply is an answer for the call; undefined for none. */
  answer(text: string, judges: boolean): string | undefined
  onStarted(): void
}

export interface CallRoundsHost {
  state(): MeetingServiceState
  now(): number
  sleep(ms: number): Promise<void>
  /** This daemon serves the agent and is not draining. */
  mayRun(agentId: string): boolean
  /** The meeting's own session, unless it is gone. */
  session(agentId: string, meetingId: string): Promise<MeetingSession | undefined>
  /** The runtime's id of the session, which changes when the runtime could not go on with it. */
  runtimeSession(session: MeetingSession): Promise<string | undefined>
  read(round: CallRound, after: number | undefined): Promise<CallRead>
  /** Run one turn of the session, which `timeoutMs` stops. */
  ask(round: CallRound, prompt: string, ask: CallAsk): Promise<CallAnswer>
  /** Stop the running turn, once no tool call in it may be changing something. */
  stop(session: MeetingSession): Promise<void>
  post(round: CallRound, text: string): Promise<CallPost>
  /** The most characters one post may hold beside its signature. */
  postLimit(agentId: string): number
  /** Whether an answer has to be approved, read anew at each call. */
  needsApproval(session: MeetingSession): Promise<boolean>
  /** Put an answer before the members; undefined while there is no page to approve it on. */
  requestApproval(session: MeetingSession, text: string): Promise<string | undefined>
  /** What became of the requests the agent was not told of yet. */
  outcomes(session: MeetingSession): Promise<{ rows: MeetingApprovalRow[]; told(): Promise<void> }>
  /** How the meeting stands at this moment; undefined when that cannot be read soon enough. */
  callState(round: CallRound): Promise<CallState | undefined>
  /** See that the notes page is there, trying again when it could not be made. */
  notes(round: CallRound): void
  /** One line in the meeting's own conversation, starting no turn. */
  record(session: MeetingSession, text: string): Promise<void>
  /** One line in the conversation that asked for the join. */
  tellAsker(session: MeetingSession, text: string): Promise<void>
  log: { info(message: string): void; warn(message: string): void }
}

/** What a session is being asked: for the box of the notes page, and for the tools that go by when it was said. */
export interface AskedNow extends MeetingAsk {
  at?: AskedAt
}

/** A round whose turn runs. */
interface LiveRound {
  round: CallRound
  named: boolean
  /** The last segment looked through for a name said since. */
  after: number | undefined
  stopped: boolean
  /** An action was put before the members in it. */
  requested?: true
  looking?: Promise<void>
}

export class CallRounds {
  private readonly running = new Map<string, Promise<void>>()
  /** Tickets whose call is over, so a round it cut says nothing. */
  private readonly over = new Set<string>()
  private readonly live = new Map<string, LiveRound>()
  /** What each meeting session is being asked, by its key. */
  private readonly asked = new Map<string, AskedNow>()
  /** Who was in the call and shared when each ticket's session was last told. */
  private readonly toldPeople = new Map<string, string>()

  constructor(private readonly host: CallRoundsHost) {}

  /** What this session's round is asked now; undefined outside one. */
  askedIn(sessionKey: string): AskedNow | undefined {
    return this.asked.get(sessionKey)
  }

  /** Keep on the ticket's row that a round is due for speech; false when its moment has passed. */
  async note(event: SessionMeetingEvent): Promise<boolean> {
    const at = Date.parse(event.at)
    if (!Number.isFinite(at) || this.host.now() - at > CALL_SPEECH_FRESH_MS || this.over.has(event.ticketId))
      return false
    const { meetingId, sessionId, requesterUserId } = event
    const fresh = { meetingId, sessionId, requesterUserId, dueAt: null, after: null, rounds: 0, told: [] }
    return (await this.host.state().updateCall(event.ticketId, dueFrom(at), fresh)) !== undefined
  }

  /** Run what is due for a ticket, one round at a time; speech meanwhile makes one more, and a name in it comes first. */
  start(ticketId: string): Promise<void> {
    const current = this.running.get(ticketId)
    if (current) {
      this.interrupt(ticketId)
      return current
    }
    const run = this.drain(ticketId)
      .catch((error: unknown) => this.host.log.warn(`meetings: a call is not followed: ${messageOf(error)}`))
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

  /** An approved tool was done or could not be: the agent is told in a round that starts now. */
  async settled({ agentId, meetingId }: MeetingSession): Promise<void> {
    const ticketId = await this.host.state().callTicketOf(agentId, meetingId)
    if (ticketId === undefined || this.over.has(ticketId)) return
    await this.host.state().updateCall(ticketId, dueFrom(this.host.now()))
    await this.start(ticketId)
  }

  /** A tool was put before the members, which counts as an answer does. */
  async counted({ agentId, meetingId, sessionKey }: MeetingSession): Promise<void> {
    for (const live of this.live.values()) if (live.round.session.sessionKey === sessionKey) live.requested = true
    const ticketId = await this.host.state().callTicketOf(agentId, meetingId)
    if (ticketId !== undefined)
      await this.host.state().updateCall(ticketId, (call) => ({ ...call, rounds: call.rounds + 1 }))
  }

  /** The call is over: no more rounds, and what a running one still answers is not posted. */
  async end(ticketId: string): Promise<void> {
    this.over.add(ticketId)
    await this.host.state().updateCall(ticketId, (call) => ({ ...call, dueAt: null }))
  }

  /** End what still runs, and say up to which segment the session was given the call; undefined when it was given nothing, or its runtime no longer has it. */
  async finish(ticketId: string): Promise<number | undefined> {
    await this.end(ticketId)
    const live = this.live.get(ticketId)
    if (live) await this.host.stop(live.round.session).catch(() => undefined)
    await this.running.get(ticketId)
    this.toldPeople.delete(ticketId)
    const row = await this.host.state().ticket(ticketId)
    if (!row?.call) return undefined
    const session = await this.host.session(row.agentId, row.call.meetingId)
    const heard = session && heardStill(row.call, await this.host.runtimeSession(session))
    return heard ? (row.call.after ?? undefined) : undefined
  }

  /** A name comes first (§8.5): a round nobody's name started is stopped for a question that names the agent. */
  private interrupt(ticketId: string): void {
    const live = this.live.get(ticketId)
    if (!live || live.named || live.stopped) return
    // One look at a time; what comes during one is seen by the next.
    live.looking = (live.looking ?? Promise.resolve())
      .then(async () => {
        if (live.stopped || this.live.get(ticketId) !== live) return
        const read = await this.readOn(live.round, live.after)
        if (typeof read !== 'object') return
        live.after = read.after
        if (markedSegments(read.segments).length === 0 || this.live.get(ticketId) !== live) return
        live.stopped = true
        await this.host.stop(live.round.session)
      })
      .catch((error: unknown) => this.host.log.warn(`meetings: a round was not stopped: ${messageOf(error)}`))
  }

  private async drain(ticketId: string): Promise<void> {
    for (;;) {
      const row = await this.host.state().ticket(ticketId)
      const due = row?.call?.dueAt
      if (!row?.call || due == null || this.over.has(ticketId) || !this.host.mayRun(row.agentId)) return
      const session = await this.host.session(row.agentId, row.call.meetingId)
      if (!session || this.host.now() - due > CALL_SPEECH_FRESH_MS) {
        await this.settle(ticketId, due)
        continue
      }
      const round: CallRound = { ticketId, sessionId: row.call.sessionId, session }
      const usedUp = row.call.rounds >= CALL_ANSWERS_MAX
      if (usedUp || (row.call.asks ?? 0) >= CALL_ROUNDS_MAX) {
        await this.settle(ticketId, due)
        const why = usedUp
          ? `${CALL_ANSWERS_MAX} answers and requests for approval were given, the most for one meeting`
          : 'this meeting reached the most the agent listens to'
        await this.once(
          round,
          'exhausted',
          `The agent answers no more in this call: ${why}. The notes are finished after it.`
        )
        continue
      }
      if (await this.round(round, row.call, due)) continue
      // The transcript could not be read: tried again while the speech is fresh.
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  /** One round; false when the transcript could not be read now. */
  private async round(round: CallRound, stored: MeetingCallState, due: number): Promise<boolean> {
    const { ticketId, session } = round
    const before = await this.host.runtimeSession(session)
    const call = heardStill(stored, before) ? stored : forgotten(stored)
    const asks = call.asks ?? 0
    const failures = call.failures ?? 0
    const outcomes = await this.host.outcomes(session)
    const namesOnly =
      asks >= CALL_OPEN_ROUNDS_MAX ||
      failures >= CALL_FAILURES_MAX ||
      (call.judges === false && this.host.now() - (call.askedAt ?? 0) < CALL_NOTES_ROUND_MS)
    const isNew = (segment: CallSegment) => segment.seq > (call.earlier ?? -1)
    if (namesOnly && outcomes.rows.length === 0) {
      const looked = await this.readOn(round, last(call.seen, call.earlier, call.after))
      if (looked === 'later') return false
      if (looked === 'over' || markedSegments(looked.segments.filter(isNew)).length === 0) {
        await this.settle(ticketId, due, looked === 'over' ? {} : { seen: looked.after ?? null })
        return true
      }
    }
    // The round itself reads everything since the last one, what was only looked through included.
    const read = await this.readOn(round, call.after ?? undefined)
    if (read === 'later') return false
    if (read === 'over') {
      await this.settle(ticketId, due)
      return true
    }
    const { segments } = read
    const after = last(read.after, call.earlier)
    const said = spokenSegments(segments.filter(isNew))
    const marks = markedSegments(said)
    const answeredMs = chatMessageMs(segments) ?? call.answeredMs
    if (said.length === 0 && outcomes.rows.length === 0) {
      // What the session has still to be shown again waits for the next round.
      await this.settle(ticketId, due, call.earlier == null ? { after: after ?? null, answeredMs } : {})
      return true
    }
    const named = marks.length > 0
    const question = named ? marks : said
    this.host.notes(round)
    const [approval, state] = await Promise.all([this.host.needsApproval(session), this.host.callState(round)])
    if (this.over.has(ticketId)) return true
    const sinceAnswer = call.answeredAt === undefined ? Infinity : this.host.now() - call.answeredAt
    // Who is there is told when it changed, and beside each name said, so a long call is not told it every time.
    const people = JSON.stringify([state?.call?.people, state?.call?.sharing])
    const tellPeople = named || call.earlier != null || this.toldPeople.get(ticketId) !== people
    const prompt = callRoundPrompt({
      segments,
      state,
      approval,
      outcomes: outcomes.rows,
      interrupted: call.interrupted === 'untold',
      people: tellPeople,
      earlier: call.earlier,
      answeredMs,
      ...(sinceAnswer < CALL_ANSWER_RECENT_MS ? { sinceAnswerMs: sinceAnswer } : {})
    })
    const live: LiveRound = { round, named, after, stopped: false }
    // Who asked for an action hears that it was done or failed, on a model that otherwise answers only to a name too.
    const settled = outcomes.rows.some((row) => row.content.kind === 'tool' && ['done', 'failed'].includes(row.state))
    const answerOf = (text: string, judges: boolean) =>
      named || settled || judges ? answerIn(text, live.requested === true) : undefined
    this.live.set(ticketId, live)
    const asked: AskedNow = { ...askedOf(question), ...(question.length > 0 ? { at: saidAt(question) } : {}) }
    this.asked.set(session.sessionKey, asked)
    try {
      const asking = this.host.ask(round, prompt, {
        timeoutMs: CALL_ROUND_TIMEOUT_MS,
        shown: question.map((segment) => `${segment.speaker ?? 'Unknown'}: ${segment.text}`).join('\n'),
        answer: answerOf,
        onStarted: () => (asked.endsAt = this.host.now() + CALL_ROUND_TIMEOUT_MS)
      })
      // Speech that came between the read and now is looked through as well.
      if ((await this.host.state().ticket(ticketId))?.call?.dueAt !== due) this.interrupt(ticketId)
      const answer = await asking
      this.live.delete(ticketId)
      // Cut by this daemon stopping or handing the agent over: the round stays due for whoever serves it next.
      if (answer.kind !== 'reply' && !this.host.mayRun(session.agentId)) return true
      const stopped = answer.kind === 'stopped' && live.stopped
      const failed = answer.kind !== 'reply' && !stopped
      const seen = answer.kind !== 'closed' && answer.kind !== 'failed'
      if (!seen) this.toldPeople.delete(ticketId)
      else if (tellPeople) this.toldPeople.set(ticketId, people)
      if (seen) await outcomes.told()
      const text = answer.kind === 'reply' ? answerOf(answer.text, answer.judges === true) : undefined
      const silent = stopped || (answer.kind === 'reply' ? text === undefined : !named)
      const now = await this.host.runtimeSession(session)
      // The runtime lost the session during the round, so all but this round is to be shown to it again.
      const lost = now !== before && before !== undefined && call.after != null
      // Counted and moved on before anything is posted, so a restart never answers the same question twice; silence is not an answer.
      await this.settle(ticketId, due, (current) => ({
        // A round the model never read is shown again with the next one, as handled.
        after: lost ? null : seen ? (after ?? null) : call.after,
        earlier: lost || !seen ? (after ?? null) : null,
        seen: null,
        ...(now !== undefined ? { heardBy: now } : {}),
        rounds: current.rounds + (silent || answer.kind === 'closed' ? 0 : 1),
        asks: asks + 1,
        askedAt: this.host.now(),
        answeredMs,
        failures: stopped ? failures : failed ? failures + 1 : 0,
        interrupted: stopped ? 'stopped' : call.interrupted === 'stopped' ? 'untold' : undefined,
        ...(answer.kind === 'reply' ? { judges: answer.judges === true } : {}),
        ...(answer.kind === 'reply' && !silent ? { answeredAt: this.host.now() } : {})
      }))
      if (this.over.has(ticketId)) return true
      if (!silent) await this.deliver(round, text === undefined ? answer : { kind: 'reply', text })
      if (failed && failures + 1 >= CALL_FAILURES_MAX)
        await this.once(round, 'failing', namesOnlyLine(failureOf(answer)), answer.kind === 'closed')
      else if (asks + 1 >= CALL_OPEN_ROUNDS_MAX)
        await this.once(round, 'names-only', namesOnlyLine('this is a long meeting.'))
      return true
    } finally {
      this.live.delete(ticketId)
      this.asked.delete(session.sessionKey)
    }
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

  private async deliver(round: CallRound, answer: CallAnswer): Promise<void> {
    const { session } = round
    if (answer.kind === 'reply') {
      const text = fit(answer.text, this.host.postLimit(session.agentId))
      const unposted = await this.answer(round, text)
      if (unposted) await this.write(session, `This answer was not posted in the meeting: ${unposted}\n\n> ${text}`)
      return
    }
    if (answer.kind === 'closed' && !(await this.tell(round.ticketId, 'closed'))) return
    await this.post(round, answer.kind === 'timeout' ? CALL_TIMED_OUT : CALL_CANNOT_ANSWER)
    const why = `A question in the meeting was not answered: ${failureOf(answer)}`
    if (answer.kind === 'closed') await this.tellAsker(session, why)
    else await this.write(session, why)
  }

  /** Post an answer or put it before the members, as the call is at that moment; why, when neither was possible. */
  private async answer(round: CallRound, text: string): Promise<string | undefined> {
    const { session } = round
    for (let tries = 1; ; tries++) {
      // Read again after each wait: somebody from outside may have come in meanwhile.
      if (await this.host.needsApproval(session))
        return (await this.host.requestApproval(session, text)) === undefined
          ? 'it needs approval by a member, and there is no notes page yet to approve it on.'
          : undefined
      const posted = await this.host.post(round, text)
      if (posted.ok) return undefined
      if (posted.code !== 'rate_limited' || tries >= POST_TRIES) return posted.message
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  /** Post the daemon's own words, waiting out the chat's interval when it refuses. */
  private async post(round: CallRound, text: string): Promise<void> {
    for (let tries = 1; ; tries++) {
      const posted = await this.host.post(round, text)
      if (posted.ok || posted.code !== 'rate_limited' || tries >= POST_TRIES) return
      await this.host.sleep(CALL_RETRY_MS)
    }
  }

  private async write(session: MeetingSession, text: string): Promise<void> {
    await this.host
      .record(session, text)
      .catch((error: unknown) => this.host.log.warn(`meetings: a line was not recorded: ${messageOf(error)}`))
  }

  private async tellAsker(session: MeetingSession, text: string): Promise<void> {
    await this.host
      .tellAsker(session, text)
      .catch((error: unknown) => this.host.log.warn(`meetings: a line was not delivered: ${messageOf(error)}`))
  }

  private async once(round: CallRound, what: string, text: string, toAsker = false): Promise<void> {
    if (!(await this.tell(round.ticketId, what))) return
    await (toAsker ? this.tellAsker(round.session, text) : this.write(round.session, text))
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
    done: Partial<MeetingCallState> | ((call: MeetingCallState) => Partial<MeetingCallState>) = {}
  ): Promise<void> {
    await this.host.state().updateCall(ticketId, (call) => ({
      ...call,
      ...(typeof done === 'function' ? done(call) : done),
      dueAt: call.dueAt === due ? null : call.dueAt
    }))
  }
}

/** Each stretch of speech moves the time on, so one that comes during a round is never taken for that round's own. */
const dueFrom =
  (at: number) =>
  (call: MeetingCallState): MeetingCallState => ({ ...call, dueAt: Math.max(at, (call.dueAt ?? 0) + 1) })

/** Whether the runtime session that was given the call is the one there now. */
const heardStill = (call: MeetingCallState, runtime: string | undefined): boolean =>
  call.heardBy === undefined || call.heardBy === runtime

/** The runtime could not go on with the session: the new one reads from the start, with all of it handled. */
const forgotten = (call: MeetingCallState): MeetingCallState => ({
  ...call,
  after: null,
  earlier: last(call.after, call.earlier) ?? null
})

/** The furthest of these positions. */
function last(...positions: (number | null | undefined)[]): number | undefined {
  const known = positions.filter((position) => position != null)
  return known.length > 0 ? Math.max(...known) : undefined
}

/** Speakers overlap and segments come in the order their text landed, so neither the first nor the last bounds the times. */
const saidAt = (said: readonly SpeechSegment[]): AskedAt => ({
  from: Math.min(...said.map((segment) => segment.startMs)),
  to: Math.max(...said.map((segment) => segment.endMs))
})

const failureOf = (answer: Exclude<CallAnswer, { kind: 'reply' }>): string =>
  answer.kind === 'timeout'
    ? 'it took more than 5 minutes.'
    : answer.kind === 'stopped'
      ? 'it was stopped.'
      : answer.reason

const namesOnlyLine = (why: string): string =>
  `From now on the agent answers in the meeting only when its name is said: ${why}`

interface ReadOn {
  segments: CallSegment[]
  after: number | undefined
}

/** Whether a segment is new to a session that was given the call up to the live segment `read` (§8.5). */
export function isUnread(segment: CallSegment, final: boolean, read: number | undefined): boolean {
  if (!final) return segment.seq > (read ?? -1)
  if (!isSpeech(segment)) return segment.gap === 'transcription_failed'
  // Speech without a live number was understood only after the call.
  return segment.liveSeq === undefined || segment.liveSeq > (read ?? -1)
}

/** The agent was not asked anything, so nothing is posted or counted. */
export const isSilence = (text: string): boolean => !text.trim() || isNoResponseBody(text.trim())

/** The answer in a reply: a round that put an action before the members posts only what is marked as about something else (§8.5). */
export function answerIn(reply: string, requested: boolean): string | undefined {
  const text = reply.trim()
  const marked = text.toUpperCase().startsWith(OTHER_ANSWER)
  const answer = marked ? text.slice(OTHER_ANSWER.length).trim() : text
  return isSilence(answer) || (requested && !marked) ? undefined : answer
}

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
