// Joining from a calendar invite sent to the agent's address (meeting-notetaker.md §7): read it, keep one row per event and what a recurring one says, join at each start.
import { createHash } from 'node:crypto'
import {
  MEETING_TITLE_MAX,
  MEETING_UPCOMING_MAX,
  meetUrl,
  type AgentMeetingsSpec,
  type MeetingUpcomingEvent
} from '@agentconnect.md/protocol'
import type { ReadAsker } from '../assistant/place-access.js'
import type { MeetingInviteConversation, MeetingInviteRow, MeetingInvites } from '../store/meeting-invites.js'
import type { MeetingSeries, MeetingSeriesEntry } from '../store/meeting-series.js'
import { readMeetingInvite, type InviteReading, type MeetingInvite } from './ics.js'
import { readableRecurrence } from './recurrence.js'
import {
  changedAfter,
  inviterOf,
  occurrenceKey,
  occurrenceOf,
  seriesOf,
  SeriesPlan,
  supersedes,
  type SeriesOccurrence
} from './series.js'
import type { MeetingHosted } from '../store/meeting-service.js'
import type { MeetingAsker } from './service-tools.js'
import type { MeetingJoinRequest, MeetingJoinResult } from './service.js'

/** How long before its start an invite's meeting is joined. */
export const INVITE_JOIN_LEAD_MS = 60_000
/** An invite is kept this long after its event ended. */
export const INVITE_RETENTION_MS = 24 * 60 * 60_000
/** An ended or deleted series is remembered this long, so an older mail that comes late does not bring it back. */
export const SERIES_RETENTION_MS = 30 * 24 * 60 * 60_000
/** The longest the sweep sleeps, so a pool member that takes an agent over joins its invites in time. */
export const INVITE_SWEEP_MAX_MS = 60_000
/** A join the meeting service could not answer is tried again until this long after the start, then refused (google-meeting-service.md §13). */
export const INVITE_SERVICE_RETRY_MS = 5 * 60_000

/** The meeting service's join for an invite (google-meeting-service.md §13): joined, refused with a reason, or worth asking again. */
export type InviteServiceJoin =
  { kind: 'joined'; meetingId: string } | { kind: 'refused'; message: string } | { kind: 'retry'; message: string }

export interface InviteServicePort {
  /** Whether the Control Plane advertises `meeting-service-v1`; while it does, invites join through the service. */
  served(): boolean
  join(req: {
    agentId: string
    /** The invite's conversation, which the meeting's own session is opened beside (google-meeting-service.md §8.5). */
    asker: MeetingAsker
    hosted: MeetingHosted
    requester: ReadAsker
    url: string
    idempotencyKey: string
  }): Promise<InviteServiceJoin>
}

/** The service's idempotency key for an invite's join: its event, meeting and start, so a moved event is a new join (§9.2). */
export function inviteIdempotencyKey(invite: Pick<MeetingInviteRow, 'uid' | 'code' | 'startAt'>): string {
  return createHash('sha256').update(`${invite.uid}\u0000${invite.code}\u0000${invite.startAt}`).digest('hex')
}

/** One calendar part of an admitted mail, with who sent it and where it arrived. */
export interface InviteMail {
  agentId: string
  calendar: { method?: string | undefined; text: string }
  /** An automatic mail, which may cancel an event and never schedule one (email-integration.md §4 step 1). */
  cancelOnly?: boolean | undefined
  /** The member who sent it; null for someone outside the organization under Anyone. */
  requester: ReadAsker | null
  requesterName?: string | undefined
  conversation: MeetingInviteConversation
  sessionKey: string
}

export interface MeetingInvitesDeps {
  invites(): MeetingInvites
  series(): MeetingSeries
  join(req: MeetingJoinRequest): Promise<MeetingJoinResult>
  /** Whether the Control Plane advertises `meetings-v1`. */
  served(): boolean
  /** The meeting service, which takes the joins over once it is advertised. */
  service?: InviteServicePort
  spec(agentId: string): AgentMeetingsSpec | undefined
  agents(): Iterable<{ id: string }>
  /** This daemon may run the agent's work now: it holds its duty and the agent is not paused or draining. */
  mayRun(agentId: string): boolean
  orgFor(agentId: string): string | undefined
  /** Whether the requester is a member of the agent's organization now; rejects when that cannot be asked. */
  isMember(agentId: string, requester: ReadAsker): Promise<boolean>
  /** Whether an address belongs to a member now; rejects when that cannot be asked. */
  isMemberAddress(agentId: string, address: string): Promise<boolean>
  /** The requester's time zone, for an invite's floating times. */
  zoneOf(agentId: string, requester: ReadAsker): Promise<string | undefined>
  /** The conversation's outward session id, minted before its session exists. */
  sessionId(sessionKey: string, agentId: string): Promise<string>
  /** Tell the invite's conversation, as a system turn, that its join was refused; false when it cannot take it now. */
  notify(invite: MeetingInviteRow, text: string): Promise<boolean>
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(timer: unknown): void
  log: { info(message: string): void; warn(message: string): void; debug(message: string): void }
}

const INVITE_MEMBERS_ONLY =
  'the invite came from someone outside the organization, and a meeting is joined only at a member’s request.'

const INVITE_SERIES_ENDED =
  'it goes to no later meeting of this recurring event either, until a member of the organization invites it again.'

/** The system turn an invite's refused join sends its conversation. */
export function inviteRefusalNotice(invite: MeetingInviteRow, message: string): string {
  const what = invite.title
    ? `"${invite.title}" (Google Meet ${invite.code})`
    : `the Google Meet meeting ${invite.code}`
  return [
    `[Meeting notetaker] The notetaker could not join ${what}, which a calendar invite to you scheduled: ${message}`,
    'Tell the people here in one or two sentences what happened and what to do next; do not call joinMeeting unless someone asks.'
  ].join('\n')
}

const theirs = ({ conversation, sessionKey }: InviteMail | MeetingInviteRow | MeetingSeriesEntry) => ({
  conversation,
  sessionKey
})

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The agent's invites: received from mail, kept durably, and joined by a sweep that survives restarts. */
export class MeetingInviteScheduler {
  private timer: unknown
  private sweeping: Promise<void> | undefined
  private again = false
  private stopped = true
  private calendar: Promise<unknown> = Promise.resolve()

  constructor(private readonly deps: MeetingInvitesDeps) {}

  /** Handle an invite: `consumed` when it scheduled, updated or cancelled a join, `ordinary` for mail as before (§7). */
  async receive(mail: InviteMail): Promise<'consumed' | 'ordinary'> {
    const { agentId } = mail
    const zone = mail.requester ? await this.deps.zoneOf(agentId, mail.requester).catch(() => undefined) : undefined
    const read = readMeetingInvite(mail.calendar.text, { method: mail.calendar.method, floatingZone: zone })
    if (read.kind === 'none') {
      this.deps.log.debug(`meetings: invite for ${agentId} not scheduled (${read.reason})`)
      return 'ordinary'
    }
    const method = read.kind === 'series' ? read.method : read.invite.method
    if (mail.cancelOnly && method !== 'CANCEL') return 'ordinary'
    if (!this.servedAny() || !this.deps.spec(agentId)) {
      // While Meetings are off a series still hears of its changes, so what was deleted meanwhile is not joined once they are on again.
      const uid = read.kind === 'series' ? read.uid : read.invite.uid
      if ((await this.deps.series().entries(agentId, uid)).length > 0)
        await this.oneAtATime(() => this.take(mail, read))
      return 'ordinary'
    }
    return await this.oneAtATime(() => this.take(mail, read))
  }

  // Only the mail of somebody who is a member now may change or cancel an invite; an unanswered member question defers the mail before this.
  private async take(
    mail: InviteMail,
    read: Exclude<InviteReading, { kind: 'none' }>
  ): Promise<'consumed' | 'ordinary'> {
    const { agentId } = mail
    const [uid, method] = read.kind === 'series' ? [read.uid, read.method] : [read.invite.uid, read.invite.method]
    const entries = await this.deps.series().entries(agentId, uid)
    const receive = async (gone = new Set<string>()) =>
      read.kind === 'series'
        ? await this.receiveSeries(mail, read, gone)
        : await this.receiveSingle(
            mail,
            read.invite,
            gone,
            entries.find((entry) => entry.event.occurrence === null)
          )
    if (method !== 'REQUEST' && method !== 'CANCEL') return await receive()
    const rows = (await this.deps.invites().ofAgent(agentId)).filter(
      (row) => row.uid === uid || occurrenceOf(uid, row.uid) !== undefined
    )
    if (!mail.requester) {
      if (entries.length > 0 || rows.length > 0) {
        this.deps.log.info(`meetings: a calendar mail to ${agentId} from no member left a stored invite as it is`)
        return 'consumed'
      }
      // Nor is its cancellation kept for an invitation still to come.
      if (method === 'CANCEL')
        return read.kind === 'series' && read.events.some((event) => event.code) ? 'consumed' : 'ordinary'
      return await receive()
    }
    // Asked before anything is written, so a mail that is deferred finds everything as it was.
    const gone = method === 'REQUEST' ? await this.gone(mail, [...entries, ...rows]) : undefined
    // A member's mail takes the place of what somebody else sent, whatever its sequence.
    const others = entries.filter((entry) => !entry.requester)
    const otherRows = rows.filter((row) => !row.requester && !row.meetingId)
    for (const entry of others) await this.deps.series().delete(entry)
    for (const row of otherRows) await this.deps.invites().delete(agentId, row.uid)
    const handled = await receive(gone)
    return method === 'CANCEL' && others.length + otherRows.length > 0 ? 'consumed' : handled
  }

  // A mail and the sweep both read and then write what is kept of a series, so they take turns; a join runs outside of it.
  private async oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const run = this.calendar.then(work)
    this.calendar = run.catch(() => undefined)
    return await run
  }

  // The people a stored invite is for who are no member now: a member's invitation takes their place. An unanswered question defers the mail.
  private async gone(mail: InviteMail, stored: readonly { requester: ReadAsker | null }[]): Promise<Set<string>> {
    const others = new Map(
      stored.flatMap(({ requester }) =>
        requester && requester.userId !== mail.requester?.userId ? [[requester.userId, requester] as const] : []
      )
    )
    const gone = new Set<string>()
    for (const [userId, requester] of others) if (!(await this.deps.isMember(mail.agentId, requester))) gone.add(userId)
    return gone
  }

  private async receiveSingle(
    mail: InviteMail,
    invite: MeetingInvite,
    gone: ReadonlySet<string>,
    series: MeetingSeriesEntry | undefined
  ): Promise<'consumed' | 'ordinary'> {
    const { agentId } = mail
    const invites = this.deps.invites()
    const ofSeries = await this.seriesBecomesSingle(mail, invite)
    if (ofSeries) return ofSeries
    const stored = await invites.get(agentId, invite.uid)
    const now = this.deps.now()
    if (invite.method === 'CANCEL') {
      if (!stored) return 'ordinary'
      // A live meeting is left running; its row says the event is off, so a join that fails after this is not told.
      if (invite.sequence >= stored.sequence && (stored.state === 'scheduled' || stored.state === 'joined')) {
        await invites.put({ ...stored, sequence: invite.sequence, state: 'cancelled', updatedAt: now })
        this.deps.log.info(`meetings: invite ${JSON.stringify(invite.uid)} of ${agentId} cancelled`)
      }
      return 'consumed'
    }
    if (invite.method !== 'REQUEST') return 'ordinary'
    if (!invite.code) return 'ordinary'
    if (stored && invite.sequence < stored.sequence) return 'consumed'
    if (stored?.state === 'cancelled' && invite.sequence === stored.sequence) return 'consumed'
    if (invite.end <= now) return stored ? 'consumed' : 'ordinary'
    // The same meeting at the same times stays joined, so a repeated invite never joins twice.
    const joined =
      stored?.state === 'joined' &&
      stored.code === invite.code &&
      stored.startAt === invite.start &&
      stored.endAt === invite.end
    // An event that was a series stays its inviter's, and a meeting that runs the person's it was joined for.
    const inviter = stored?.requester ? stored : series
    const first = joined ? stored : gone.has(inviter?.requester?.userId ?? '') ? undefined : inviter
    const row: MeetingInviteRow = {
      agentId,
      uid: invite.uid,
      code: invite.code,
      startAt: invite.start,
      endAt: invite.end,
      title: invite.title,
      organizer: invite.organizer,
      attendees: invite.attendees,
      sequence: invite.sequence,
      requester: first?.requester ?? mail.requester,
      requesterName: first?.requester ? first.requesterName : (mail.requesterName ?? null),
      // What is told goes to the person the meeting is for, also after somebody else moved the event.
      ...(!first?.requester || first.requester.userId === mail.requester?.userId ? theirs(mail) : theirs(first)),
      state: joined ? 'joined' : 'scheduled',
      meetingId: joined ? stored.meetingId : null,
      hosted: await this.hostedBy(agentId, invite),
      createdAt: stored?.createdAt ?? now,
      updatedAt: now
    }
    await invites.put(row)
    this.deps.log.info(
      `meetings: invite ${JSON.stringify(invite.uid)} of ${agentId} ${stored ? 'updated' : 'scheduled'} for ${invite.code}`
    )
    this.kick()
    return 'consumed'
  }

  // A mail without a rule about an event kept as a series: the whole series was cancelled, or it no longer repeats.
  private async seriesBecomesSingle(mail: InviteMail, invite: MeetingInvite): Promise<'consumed' | undefined> {
    const { agentId } = mail
    const { uid } = invite
    const entries = await this.deps.series().entries(agentId, uid)
    const known = entries.length > 0
    if (!known && (invite.method !== 'CANCEL' || (await this.deps.invites().get(agentId, uid)))) return undefined
    if (invite.method === 'CANCEL') {
      // Kept also when nothing is known of the event, whose invitation may come later than this and is then too old.
      const event = { ...invite, cancelled: true, occurrence: null, recurrence: null }
      await this.receiveSeries(mail, { method: 'CANCEL', uid, events: [event] })
      return known ? 'consumed' : undefined
    }
    if (invite.method !== 'REQUEST') return undefined
    const series = entries.find((entry) => entry.event.occurrence === null)
    if (series && !supersedes({ ...series.event, ...invite, cancelled: false }, series.event)) return 'consumed'
    const invites = this.deps.invites()
    // A newer change of an occurrence stays: the mail that makes the event a series is still to come.
    const kept = entries.filter((entry) => entry !== series && changedAfter(entry.event, invite))
    for (const entry of entries) if (!kept.includes(entry)) await this.deps.series().delete(entry)
    const keeps = new Set(kept.map((entry) => entry.event.occurrence))
    // The occurrence at the event's own start is the event from now on, so a meeting joined for it is not joined again.
    for (const row of await invites.ofAgent(agentId)) {
      const id = occurrenceOf(uid, row.uid)
      if (id === undefined) continue
      if (row.state === 'scheduled' && !keeps.has(id)) await invites.settle(row, 'cancelled', null, this.deps.now())
      if (id === invite.start && row.state === 'joined' && (await invites.rename(agentId, row.uid, uid)))
        await invites.describe({ ...row, uid, sequence: invite.sequence }, row.state)
    }
    return undefined
  }

  /** A mail about a series, or about occurrences of one: keep what it says, then bring the occurrences due now in line with it. */
  private async receiveSeries(
    mail: InviteMail,
    read: Pick<Extract<InviteReading, { kind: 'series' }>, 'method' | 'uid' | 'events'>,
    gone: ReadonlySet<string> = new Set()
  ): Promise<'consumed' | 'ordinary'> {
    const { agentId } = mail
    const { method, uid, events } = read
    if (method !== 'REQUEST' && method !== 'CANCEL') return 'ordinary'
    if (events.some((event) => event.recurrence && !readableRecurrence(event.recurrence))) {
      this.deps.log.info(`meetings: series ${JSON.stringify(uid)} of ${agentId} not scheduled: its rule cannot be read`)
      return 'ordinary'
    }
    const now = this.deps.now()
    const [series, invites] = [this.deps.series(), this.deps.invites()]
    const stored = await series.entries(agentId, uid)
    const single = await invites.get(agentId, uid)
    const known = stored.length > 0 || single !== undefined
    for (const event of events) {
      const before = stored.find((entry) => entry.event.occurrence === event.occurrence)
      if (before && !supersedes(event, before.event)) continue
      const prior = before ?? (event.occurrence === null ? single : undefined)
      if (event.occurrence === null) {
        if (single && event.sequence < single.sequence) continue
        // The first invitation arriving after its own cancellation.
        if (single?.state === 'cancelled' && !event.cancelled && event.sequence === single.sequence) continue
        // An event that starts to repeat: its row becomes that of the occurrence at its start.
        if (single && !(await invites.rename(agentId, uid, occurrenceKey(uid, single.startAt))))
          await invites.settle(single, 'cancelled', null, now)
      }
      const { requester, requesterName = null, conversation, sessionKey } = mail
      await series.put({
        agentId,
        uid,
        event,
        ...inviterOf(gone.has(prior?.requester?.userId ?? '') ? undefined : prior, {
          requester,
          requesterName,
          conversation,
          sessionKey
        }),
        keepUntil:
          event.occurrence === null
            ? now + SERIES_RETENTION_MS
            : Math.max(event.end, event.occurrence + (event.end - event.start)) + INVITE_RETENTION_MS,
        updatedAt: now
      })
    }
    const joins = await this.planSeries(agentId, uid)
    this.deps.log.info(`meetings: series ${JSON.stringify(uid)} of ${agentId} ${known ? 'updated' : 'received'}`)
    this.kick()
    // Without a meeting to join, now or before, it is mail for the agent.
    return known || joins || (method === 'CANCEL' && events.some((event) => event.code)) ? 'consumed' : 'ordinary'
  }

  /** Bring the rows of a series in line with it: one for each occurrence that is due, and none for one that is off. False when nothing is to come. */
  private async planSeries(agentId: string, uid: string): Promise<boolean> {
    const [series, invites] = [this.deps.series(), this.deps.invites()]
    const entries = await series.entries(agentId, uid)
    const now = this.deps.now()
    const plan = new SeriesPlan(entries)
    const { due, nextAt } = plan.look(now, now + INVITE_JOIN_LEAD_MS)
    const rows = await invites.ofAgent(agentId)
    const ids = new Set(due.map((occurrence) => occurrence.id))
    for (const row of rows) {
      const id = occurrenceOf(uid, row.uid)
      if (id === undefined) continue
      ids.delete(id)
      await this.alignRow(row, plan.at(id), plan.cancelled(id), now)
    }
    for (const occurrence of due) if (ids.has(occurrence.id)) await this.addRow(agentId, occurrence, rows, now)
    await series.setNext(agentId, uid, nextAt ?? null, now + SERIES_RETENTION_MS)
    return due.length > 0 || nextAt !== undefined
  }

  // A row that an occurrence has already: cancelled, changed to another meeting or time, or described anew.
  private async alignRow(
    row: MeetingInviteRow,
    wanted: SeriesOccurrence | undefined,
    cancelled: boolean,
    now: number
  ): Promise<void> {
    const invites = this.deps.invites()
    if (!wanted) {
      // A live meeting is left running; its row says the event is off, unless the series only ends before it and a new one goes on.
      if (cancelled) await invites.cancel(row.agentId, row.uid, now)
      else if (row.state === 'scheduled') await invites.settle(row, 'cancelled', null, now)
      return
    }
    if (wanted.event.end <= now && row.state !== 'scheduled') return
    const next = this.rowFor(row.agentId, wanted, now)
    const same = row.code === next.code && row.startAt === next.startAt
    // A join that ran stays the person's it ran for, with the mail it answers; one still to come takes both from the calendar.
    const kept = row.state === 'scheduled' ? next : { ...next, ...inviterOf(row, next) }
    if (same && row.state !== 'cancelled') {
      if (await invites.describe(kept, row.state)) return
      // Its join ended between the read and the write.
      const moved = await invites.get(row.agentId, row.uid)
      return moved && moved.state !== row.state ? await this.alignRow(moved, wanted, cancelled, now) : undefined
    }
    // Called off and on again while its meeting runs: the bot is there already.
    if (same && row.meetingId)
      return await invites.put({ ...kept, state: 'joined', meetingId: row.meetingId, hosted: row.hosted })
    // The meeting that was joined keeps its row, by which its one mail is answered.
    if (row.meetingId) await invites.rename(row.agentId, row.uid, `${row.uid}\n${row.meetingId}`)
    await invites.put({ ...next, hosted: await this.hostedBy(row.agentId, wanted.event) })
  }

  private async addRow(
    agentId: string,
    occurrence: SeriesOccurrence,
    rows: readonly MeetingInviteRow[],
    now: number
  ): Promise<void> {
    const row = this.rowFor(agentId, occurrence, now)
    // `This and following` changed during a meeting starts a new series with that same meeting in it.
    const there = rows.some(
      (other) =>
        (other.state === 'joined' || other.meetingId) && other.code === row.code && other.startAt === row.startAt
    )
    await this.deps.invites().put({
      ...row,
      state: there ? 'skipped' : 'scheduled',
      hosted: await this.hostedBy(agentId, occurrence.event)
    })
  }

  private rowFor(agentId: string, { id, event, entry }: SeriesOccurrence, now: number): MeetingInviteRow {
    return {
      agentId,
      uid: occurrenceKey(entry.uid, id),
      code: event.code,
      startAt: event.start,
      endAt: event.end,
      title: event.title,
      organizer: event.organizer,
      attendees: event.attendees,
      sequence: event.sequence,
      requester: entry.requester,
      requesterName: entry.requesterName,
      conversation: entry.conversation,
      sessionKey: entry.sessionKey,
      state: 'scheduled',
      meetingId: null,
      hosted: null,
      createdAt: now,
      updatedAt: now
    }
  }

  /** Whose meeting an event is: ours when a member organizes it and the link is its own conference (google-meeting-service.md §13). */
  private async hostedBy(agentId: string, invite: MeetingInvite): Promise<'ours' | 'other'> {
    const { organizer, ownConference } = invite
    if (!organizer || !ownConference) return 'other'
    return (await this.deps.isMemberAddress(agentId, organizer).catch(() => false)) ? 'ours' : 'other'
  }

  /** The invited events still to be joined, by next start, a series once: for the console's Upcoming (google-meeting-service.md §14.1). */
  async upcoming(agentId: string): Promise<MeetingUpcomingEvent[]> {
    if (!this.deps.spec(agentId)) return []
    const now = this.deps.now()
    const [rows, entries] = [await this.deps.invites().ofAgent(agentId), await this.deps.series().ofAgent(agentId)]
    const events: MeetingUpcomingEvent[] = []
    const add = (uid: string, startAt: number, title: string | null, repeats: boolean, inviter: ReadAsker | null) => {
      // Only a member's event is joined, and a member's mail always names their account.
      if (startAt <= now || inviter?.kind !== 'console') return
      events.push({
        id: createHash('sha256').update(uid).digest('hex').slice(0, 32),
        startsAt: new Date(startAt).toISOString(),
        ...(title ? { title: title.slice(0, MEETING_TITLE_MAX) } : {}),
        repeats,
        inviterUserId: inviter.userId
      })
    }
    // An occurrence's row is there only from a minute before its start, when the series has moved on to the next.
    for (const row of rows)
      if (row.state === 'scheduled' && seriesOf(row.uid) === undefined)
        add(row.uid, row.startAt, row.title, false, row.requester)
    for (const uid of new Set(entries.map((entry) => entry.uid))) {
      const plan = new SeriesPlan(entries.filter((entry) => entry.uid === uid))
      const { next } = plan.look(now, now + INVITE_JOIN_LEAD_MS)
      if (next) add(uid, next.event.start, next.event.title, plan.repeats, next.entry.requester)
    }
    return events.sort((a, b) => a.startsAt.localeCompare(b.startsAt)).slice(0, MEETING_UPCOMING_MAX)
  }

  /** Start the sweep: due joins now, then at each next start. */
  start(): void {
    this.stopped = false
    this.kick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    this.timer = undefined
  }

  /** Sweep now and re-arm for the next start. */
  kick(): void {
    if (this.stopped) return
    if (this.timer !== undefined) this.deps.clearTimer(this.timer)
    this.timer = undefined
    void this.sweep()
      .catch((error: unknown) => this.deps.log.warn(`meetings: invite sweep failed: ${messageOf(error)}`))
      .then(() => this.arm())
  }

  /** Join every invite whose start is a minute away or past, settle those that cannot be, and drop old rows. */
  async sweep(): Promise<void> {
    // A sweep asked for while one runs runs again after it, so a row written meanwhile is not missed.
    if (this.sweeping) {
      this.again = true
      return await this.sweeping
    }
    this.sweeping = (async () => {
      do {
        this.again = false
        await this.sweepOnce()
      } while (this.again)
    })().finally(() => (this.sweeping = undefined))
    await this.sweeping
  }

  private async sweepOnce(): Promise<void> {
    const invites = this.deps.invites()
    const now = this.deps.now()
    await invites.prune(now - INVITE_RETENTION_MS)
    await this.deps.series().prune(now)
    const agentIds = [...this.deps.agents()].map((agent) => agent.id).filter((id) => this.deps.mayRun(id))
    for (const { agentId, uid } of await this.deps.series().due(agentIds, now + INVITE_JOIN_LEAD_MS))
      await this.oneAtATime(() => this.planSeries(agentId, uid)).catch((error: unknown) =>
        this.deps.log.warn(`meetings: series ${JSON.stringify(uid)} of ${agentId} not read: ${messageOf(error)}`)
      )
    for (const invite of await invites.due(agentIds, now + INVITE_JOIN_LEAD_MS)) {
      await this.joinOne(invite).catch((error: unknown) =>
        this.deps.log.warn(
          `meetings: invite ${JSON.stringify(invite.uid)} of ${invite.agentId} not joined: ${messageOf(error)}`
        )
      )
    }
  }

  private async joinOne(invite: MeetingInviteRow): Promise<void> {
    const invites = this.deps.invites()
    const now = this.deps.now()
    const { agentId, uid } = invite
    if (invite.endAt <= now) {
      await invites.settle(invite, 'skipped', null, now)
      return
    }
    if (!this.deps.spec(agentId)) {
      await invites.settle(invite, 'skipped', null, now)
      this.deps.log.info(
        `meetings: invite ${JSON.stringify(uid)} of ${agentId} skipped: Meetings are off for the agent`
      )
      return
    }
    const { requester } = invite
    // Undefined while it cannot be asked: the service's grant asks again, and the first build waits.
    const member = requester ? await this.deps.isMember(agentId, requester).catch(() => undefined) : false
    if (!requester || member === false) {
      this.deps.log.info(`meetings: an invite's join for ${agentId} was refused (members_only)`)
      return await this.refuseNoMember(invite)
    }
    if (this.deps.service?.served()) return await this.joinThroughService(invite, requester, this.deps.service)
    // A Control Plane that does not answer now is waited for until the event ends.
    if (!this.deps.served() || member === undefined) return
    const result = await this.deps.join({
      agentId,
      orgId: this.deps.orgFor(agentId),
      code: invite.code,
      requester,
      requesterName: invite.requesterName ?? undefined,
      session: { key: invite.sessionKey, id: await this.deps.sessionId(invite.sessionKey, agentId) },
      ...(invite.title ? { title: invite.title } : {}),
      attendees: invite.attendees
    })
    if ('meetingId' in result) {
      await invites.settle(invite, 'joined', result.meetingId, this.deps.now())
      return
    }
    await this.refuse(invite, result.message)
  }

  // Settled in turn with the mails, so a member's invitation that comes meanwhile is taken either before this or after it.
  private async refuseNoMember(invite: MeetingInviteRow): Promise<void> {
    const invites = this.deps.invites()
    const uid = seriesOf(invite.uid)
    const refused = await this.oneAtATime(async () => {
      const row = await invites.get(invite.agentId, invite.uid)
      if (row?.requester?.userId !== invite.requester?.userId) return false
      if (!(await invites.settle(invite, 'failed', null, this.deps.now()))) return false
      if (uid !== undefined) await this.endSeries(invite, uid)
      return true
    })
    if (refused)
      await this.tell(invite, uid === undefined ? INVITE_MEMBERS_ONLY : `${INVITE_MEMBERS_ONLY} ${INVITE_SERIES_ENDED}`)
  }

  // Refused because its inviter is no member, a series is over; it belongs to nobody then, so the next mail of a member starts it anew.
  private async endSeries(refused: MeetingInviteRow, uid: string): Promise<void> {
    const { agentId } = refused
    const [series, invites, now] = [this.deps.series(), this.deps.invites(), this.deps.now()]
    const whose = refused.requester?.userId
    const entries = await series.entries(agentId, uid)
    const master = entries.find((entry) => entry.event.occurrence === null)
    // What another member invited the agent to holds.
    if (master && master.requester?.userId !== whose) return
    for (const entry of entries)
      if (master || entry.requester?.userId === whose)
        await series.put({ ...entry, requester: null, event: { ...entry.event, cancelled: true }, updatedAt: now })
    const row = await invites.get(agentId, refused.uid)
    if (row?.state === 'failed' && row.requester?.userId === whose) await invites.put({ ...row, requester: null })
    await this.planSeries(agentId, uid)
    this.deps.log.info(`meetings: a series of ${agentId} ended: its inviter is no member`)
  }

  /** Settle the invite as failed and tell its conversation why, once. */
  private async refuse(invite: MeetingInviteRow, reason: string): Promise<void> {
    if (await this.deps.invites().settle(invite, 'failed', null, this.deps.now())) await this.tell(invite, reason)
  }

  private async tell(invite: MeetingInviteRow, reason: string): Promise<void> {
    await this.deps
      .notify(invite, inviteRefusalNotice(invite, reason))
      .catch((error: unknown) =>
        this.deps.log.warn(`meetings: invite ${JSON.stringify(invite.uid)} notice failed: ${messageOf(error)}`)
      )
  }

  private servedAny(): boolean {
    return this.deps.served() || this.deps.service?.served() === true
  }

  // The start calls the service's joinMeeting with a key of its own; an unanswered grant is asked again until five minutes past the start.
  private async joinThroughService(
    invite: MeetingInviteRow,
    requester: ReadAsker,
    service: InviteServicePort
  ): Promise<void> {
    const { agentId, uid } = invite
    const result: InviteServiceJoin = await service.join({
      agentId,
      asker: { ...invite.conversation, key: invite.sessionKey },
      hosted: invite.hosted ?? 'unknown',
      requester,
      url: meetUrl(invite.code),
      idempotencyKey: inviteIdempotencyKey(invite)
    })
    if (result.kind === 'joined') {
      await this.deps.invites().settle(invite, 'joined', result.meetingId, this.deps.now())
      return
    }
    if (result.kind === 'retry' && this.deps.now() < invite.startAt + INVITE_SERVICE_RETRY_MS) {
      this.deps.log.info(`meetings: invite ${JSON.stringify(uid)} of ${agentId} not joined yet: ${result.message}`)
      return
    }
    await this.refuse(invite, result.message)
  }

  // Sleep until the next join is due, at most a minute also with nothing scheduled: another pool member may store an invite this one takes over.
  private arm(): void {
    if (this.stopped) return
    void Promise.all([this.deps.invites().nextStart(), this.deps.series().nextStart()])
      .then((starts) => starts.filter((at) => at !== undefined).sort((a, b) => a - b)[0])
      .catch(() => undefined)
      .then((start) => {
        if (this.stopped || this.timer !== undefined) return
        const due = start === undefined ? 0 : start - INVITE_JOIN_LEAD_MS - this.deps.now()
        // A due row still scheduled waits for its agent or the Control Plane, so it is looked at again in a minute.
        const ms = due <= 0 ? INVITE_SWEEP_MAX_MS : Math.max(1_000, Math.min(due, INVITE_SWEEP_MAX_MS))
        this.timer = this.deps.setTimer(() => {
          this.timer = undefined
          this.kick()
        }, ms)
      })
  }
}
