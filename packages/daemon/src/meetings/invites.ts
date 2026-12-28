// Joining from a calendar invite sent to the agent's address (meeting-notetaker.md §7): read it, keep one row per event, join at its start.
import { createHash } from 'node:crypto'
import { meetUrl, type AgentMeetingsSpec } from '@agentconnect.md/protocol'
import type { ReadAsker } from '../assistant/place-access.js'
import type { MeetingInviteConversation, MeetingInviteRow, MeetingInvites } from '../store/meeting-invites.js'
import { readMeetingInvite, type MeetingInvite } from './ics.js'
import type { MeetingHosted } from '../store/meeting-service.js'
import type { MeetingAsker } from './service-tools.js'
import type { MeetingJoinRequest, MeetingJoinResult } from './service.js'

/** How long before its start an invite's meeting is joined. */
export const INVITE_JOIN_LEAD_MS = 60_000
/** An invite is kept this long after its event ended. */
export const INVITE_RETENTION_MS = 24 * 60 * 60_000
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

const theirs = ({ conversation, sessionKey }: InviteMail | MeetingInviteRow) => ({ conversation, sessionKey })

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The agent's invites: received from mail, kept durably, and joined by a sweep that survives restarts. */
export class MeetingInviteScheduler {
  private timer: unknown
  private sweeping: Promise<void> | undefined
  private again = false
  private stopped = true

  constructor(private readonly deps: MeetingInvitesDeps) {}

  /** Handle an invite: `consumed` when it scheduled, updated or cancelled a join, `ordinary` for mail as before (§7). */
  async receive(mail: InviteMail): Promise<'consumed' | 'ordinary'> {
    const { agentId } = mail
    if (!this.servedAny() || !this.deps.spec(agentId)) return 'ordinary'
    const zone = mail.requester ? await this.deps.zoneOf(agentId, mail.requester).catch(() => undefined) : undefined
    const read = readMeetingInvite(mail.calendar.text, { method: mail.calendar.method, floatingZone: zone })
    if (read.kind !== 'invite') {
      this.deps.log.debug(`meetings: invite for ${agentId} not scheduled (${read.reason})`)
      return 'ordinary'
    }
    const { invite } = read
    if (mail.cancelOnly && invite.method !== 'CANCEL') return 'ordinary'
    const invites = this.deps.invites()
    const stored = await invites.get(agentId, invite.uid)
    const now = this.deps.now()
    if (invite.method === 'CANCEL') {
      if (!stored) return 'ordinary'
      // A live meeting is left running; its row says the event is off, so a join that fails after this is not told.
      if (invite.sequence >= stored.sequence && (stored.state === 'scheduled' || stored.state === 'joined')) {
        await invites.put({ ...stored, sequence: invite.sequence, state: 'cancelled', updatedAt: now })
        this.deps.log.info(`meetings: invite ${invite.uid} of ${agentId} cancelled`)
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
      requester: stored?.requester ?? mail.requester,
      requesterName: stored?.requester ? stored.requesterName : (mail.requesterName ?? null),
      // What is told goes to the person the meeting is for, also after somebody else moved the event.
      ...(!stored?.requester || stored.requester.userId === mail.requester?.userId ? theirs(mail) : theirs(stored)),
      state: joined ? 'joined' : 'scheduled',
      meetingId: joined ? stored.meetingId : null,
      hosted: await this.hostedBy(agentId, invite),
      createdAt: stored?.createdAt ?? now,
      updatedAt: now
    }
    await invites.put(row)
    this.deps.log.info(
      `meetings: invite ${invite.uid} of ${agentId} ${stored ? 'updated' : 'scheduled'} for ${invite.code}`
    )
    this.kick()
    return 'consumed'
  }

  /** Whose meeting an event is: ours when a member organizes it and the link is its own conference (google-meeting-service.md §13). */
  private async hostedBy(agentId: string, invite: MeetingInvite): Promise<'ours' | 'other'> {
    const { organizer, ownConference } = invite
    if (!organizer || !ownConference) return 'other'
    return (await this.deps.isMemberAddress(agentId, organizer).catch(() => false)) ? 'ours' : 'other'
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
    const agentIds = [...this.deps.agents()].map((agent) => agent.id).filter((id) => this.deps.mayRun(id))
    for (const invite of await invites.due(agentIds, now + INVITE_JOIN_LEAD_MS)) {
      await this.joinOne(invite).catch((error: unknown) =>
        this.deps.log.warn(`meetings: invite ${invite.uid} of ${invite.agentId} not joined: ${messageOf(error)}`)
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
      this.deps.log.info(`meetings: invite ${uid} of ${agentId} skipped: Meetings are off for the agent`)
      return
    }
    const { requester } = invite
    // Undefined while it cannot be asked: the service's grant asks again, and the first build waits.
    const member = requester ? await this.deps.isMember(agentId, requester).catch(() => undefined) : false
    if (!requester || member === false) {
      this.deps.log.info(`meetings: an invite's join for ${agentId} was refused (members_only)`)
      return await this.refuse(invite, INVITE_MEMBERS_ONLY)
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

  /** Settle the invite as failed and tell its conversation why, once. */
  private async refuse(invite: MeetingInviteRow, reason: string): Promise<void> {
    if (!(await this.deps.invites().settle(invite, 'failed', null, this.deps.now()))) return
    await this.deps
      .notify(invite, inviteRefusalNotice(invite, reason))
      .catch((error: unknown) =>
        this.deps.log.warn(`meetings: invite ${invite.uid} notice failed: ${messageOf(error)}`)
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
      this.deps.log.info(`meetings: invite ${uid} of ${agentId} not joined yet: ${result.message}`)
      return
    }
    await this.refuse(invite, result.message)
  }

  // Sleep until the next join is due, at most a minute; with nothing scheduled, until an invite arrives.
  private arm(): void {
    if (this.stopped) return
    void this.deps
      .invites()
      .nextStart()
      .catch(() => undefined)
      .then((start) => {
        if (this.stopped || this.timer !== undefined || start === undefined) return
        const due = start - INVITE_JOIN_LEAD_MS - this.deps.now()
        // A due row still scheduled waits for its agent or the Control Plane, so it is looked at again in a minute.
        const ms = due <= 0 ? INVITE_SWEEP_MAX_MS : Math.max(1_000, Math.min(due, INVITE_SWEEP_MAX_MS))
        this.timer = this.deps.setTimer(() => {
          this.timer = undefined
          this.kick()
        }, ms)
      })
  }
}
