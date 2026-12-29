// The meeting service's events (google-meeting-service.md §8.3, §9.3): deduped and bounded for each ticket, then each handled as its kind asks (§8.5).
import type { MeetingEventKind, SessionMeetingEvent, SessionMeetingEventResult } from '@agentconnect.md/protocol'
import type { MeetingServiceState, MeetingTicketRow } from '../store/meeting-service.js'

/** A ticket's wake state is kept this long untouched: the ticket's 48 hours, with room. */
export const MEETING_TICKET_RETENTION_MS = 72 * 60 * 60_000
/** Kinds handled once per ticket each; `speech` runs rounds, and `mentioned` is no longer sent (§8.5). */
export type MeetingOnceKind = Exclude<MeetingEventKind, 'mentioned' | 'speech'>
export const MEETING_ONCE_KINDS: readonly MeetingOnceKind[] = ['admitted', 'failed', 'ended', 'ready']

/** What a conversation the console's join started is told first: nobody has written in it yet (§14). */
export const CONSOLE_JOIN =
  'A member of your organization sent the notetaker to this meeting from the console, and this conversation belongs to it.'

/** The turn a join that failed before the notetaker was in starts, in the conversation that asked for it. */
export const joinFailedText = (meetingId: string, console: boolean): string =>
  `[Google Meeting] Meeting ${meetingId}: ${console ? `${CONSOLE_JOIN} ` : ''}the notetaker could not join. ` +
  'Call getMeeting for the reason and tell the people here in a sentence or two what to do next. ' +
  'With the reason waiting_timeout it asked to join and nobody let it in: say that, and that they can invite it again or use Join in the console. Nothing is wrong with its account then.'

/** The daemon's own line where a join was asked for, once the notetaker is in the call and its notes exist (§8.5). */
export const notesLine = (link: string, console: boolean): string =>
  console
    ? `A member sent the notetaker to this meeting from the console, and it is in the call now. The notes: ${link}`
    : `The notetaker is in the call. The notes, live: ${link}`

/** The one mail a mail conversation gets, when the notes are finished. */
export const notesFinishedText = (meetingId: string, link: string): string =>
  `[Google Meeting] Meeting ${meetingId} is over and its notes are finished: ${link}\n` +
  'Send the person here this link in one sentence; do not call any tool.'

/** `wake` delivers it, `duplicate` was delivered already or is older than what was, `bounded` is over this ticket's allowance. */
export type MeetingWakeVerdict = 'wake' | 'duplicate' | 'bounded'

/** Judge one event against what its ticket has delivered; `next` is the ticket's row once it is handled. */
export function judgeMeetingEvent(
  row: MeetingTicketRow | undefined,
  event: Pick<SessionMeetingEvent, 'ticketId' | 'agentId' | 'seq' | 'kind'>,
  now: number
): { verdict: MeetingWakeVerdict; next: MeetingTicketRow } {
  const base: MeetingTicketRow = row ?? {
    ticketId: event.ticketId,
    agentId: event.agentId,
    highestSeq: 0,
    woken: [],
    updatedAt: now
  }
  if (event.seq <= base.highestSeq) return { verdict: 'duplicate', next: base }
  // Only a delivered wake moves the highest seq on, so an event dropped by the bound never hides an earlier one.
  const advanced = { ...base, highestSeq: event.seq, updatedAt: now }
  if (event.kind === 'speech') return { verdict: 'wake', next: advanced }
  if (base.woken.includes(event.kind)) return { verdict: 'bounded', next: base }
  return { verdict: 'wake', next: { ...advanced, woken: [...base.woken, event.kind] } }
}

/** Whether an event reached its session: `ok` once what it asks for is taken on. */
export type MeetingEventDelivery = 'ok' | 'session_gone' | 'unavailable'

/** What each kind does (§8.5). */
export interface MeetingEventsDeps {
  state(): MeetingServiceState
  /** Whether the meeting has a session here, giving a console join's conversation its meeting at the first event. */
  session(event: SessionMeetingEvent): Promise<MeetingEventDelivery>
  /** The bot is in the call: its session opens, and its notes. */
  admitted(event: SessionMeetingEvent): Promise<MeetingEventDelivery>
  /** The join failed before the bot was in, which the conversation that asked is told. */
  notAdmitted(event: SessionMeetingEvent): Promise<MeetingEventDelivery>
  /** The call is over: no more rounds, and what waits for approval is dropped. */
  over(event: SessionMeetingEvent): Promise<void>
  /** The final transcript is there: the session's last turn. */
  last(event: SessionMeetingEvent): Promise<MeetingEventDelivery>
  /** Keep that a round is due; false when its moment has passed. */
  note(event: SessionMeetingEvent): Promise<boolean>
  start(ticketId: string): void
  now(): number
  log: { info(message: string): void; warn(message: string): void }
}

/** Answers `session/meeting-event`: each new event within its ticket's bound, recorded only once it is taken on. */
export class MeetingEvents {
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: MeetingEventsDeps) {}

  async handle(event: SessionMeetingEvent): Promise<SessionMeetingEventResult> {
    // One ticket's events are judged one at a time, so two deliveries never pass the same bound.
    const previous = this.queues.get(event.ticketId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(() => this.handleOne(event))
    this.queues.set(event.ticketId, run)
    try {
      return await run
    } finally {
      if (this.queues.get(event.ticketId) === run) this.queues.delete(event.ticketId)
    }
  }

  private async handleOne(event: SessionMeetingEvent): Promise<SessionMeetingEventResult> {
    const { eventId } = event
    // Only a Control Plane of an older release still passes one on, and nothing waits for it (§20).
    if (event.kind === 'mentioned') return { eventId, ok: true }
    const state = this.deps.state()
    const row = await state.ticket(event.ticketId)
    // A ticket names one agent; a frame that disagrees is not this ticket's.
    if (row && row.agentId !== event.agentId) return { eventId, ok: false, code: 'session_gone' }
    const { verdict, next } = judgeMeetingEvent(row, event, this.deps.now())
    if (verdict === 'duplicate') return { eventId, ok: true }
    if (verdict === 'bounded') {
      this.deps.log.info(
        `meetings: ${event.kind} event ${event.seq} of meeting ${event.meetingId} dropped by its bound`
      )
      return { eventId, ok: true }
    }
    const found = await this.deps.session(event)
    if (found !== 'ok') return { eventId, ok: false, code: found }
    if (event.kind === 'speech') return await this.speech(event, row, next)
    const taken = await this.once(event, event.kind, row)
    if (taken !== 'ok') return { eventId, ok: false, code: taken }
    await state.putTicket(next)
    return { eventId, ok: true }
  }

  private async once(
    event: SessionMeetingEvent,
    kind: MeetingOnceKind,
    row: MeetingTicketRow | undefined
  ): Promise<MeetingEventDelivery> {
    if (kind === 'admitted') return await this.deps.admitted(event)
    if (kind === 'ready') return await this.deps.last(event)
    await this.deps.over(event)
    // A bot that was in the call leaves a transcript behind, which `ready` tells of.
    return kind === 'failed' && !row?.woken.includes('admitted') ? await this.deps.notAdmitted(event) : 'ok'
  }

  /** Something was said: a round is noted before the event is answered, so a restart still runs it. */
  private async speech(
    event: SessionMeetingEvent,
    row: MeetingTicketRow | undefined,
    next: MeetingTicketRow
  ): Promise<SessionMeetingEventResult> {
    // The round is kept on the ticket's row, whose seq moves on only once it is.
    if (!row) await this.deps.state().putTicket({ ...next, highestSeq: 0 })
    if (await this.deps.note(event)) {
      await this.deps.state().putTicket(next)
      this.deps.start(event.ticketId)
    } else this.deps.log.info(`meetings: speech in meeting ${event.meetingId} dropped, its moment has passed`)
    return { eventId: event.eventId, ok: true }
  }

  /** Forget tickets past their lifetime. */
  async prune(meetingsBefore: number): Promise<void> {
    await this.deps.state().prune(this.deps.now() - MEETING_TICKET_RETENTION_MS, meetingsBefore)
  }
}
