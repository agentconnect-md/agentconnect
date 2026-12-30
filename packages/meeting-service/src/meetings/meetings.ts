// Meeting records: placement at a join (§5.2), the transitions runners report (§11), leaving, and restarts (§5.5).
import {
  MEETING_LIVE_STATES,
  parseMeetCode,
  type AttemptReason,
  type MeetingEventKind,
  type MeetingJoinMode,
  type MeetingRecord,
  type MeetingEndReason,
  type RecordingSwitchBy
} from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'
import { turnedSpans } from '../files/sound.js'
import { Prisma, type Db, type PrismaClient } from '../persistence/prisma.js'
import type { Meeting, MeetingAttempt } from '../generated/prisma/client.js'
import { joinFailureReason, LOST_AGAIN_MS, step, type AttemptReport } from './state.js'
import { recordEnd } from './usage.js'

export interface JoinRequest {
  orgId: string
  agentId: string
  sessionId: string
  requesterUserId: string
  agentName: string
  /** The name that asks a question in the call; absent where none can be answered (§8.5). */
  spokenName?: string
  /** What others type in the chat is kept (§8.2). */
  chatKept?: boolean
  routeTicket: string
  url: string
  idempotencyKey?: string
  /** Absent reads as `account`; an anonymous join takes no account (§14). */
  joinMode?: MeetingJoinMode
  /** Absent keeps the audio (§7.5). */
  record?: MeetingRecord
  /** Shared screens may be recorded (§7.6); without it `screen` keeps the audio alone. */
  screenAllowed?: boolean
}

export type JoinAnswer =
  | { ok: true; meeting: Meeting; created: boolean }
  | { ok: false; code: 'invalid_url' | 'already_joined' | 'busy' | 'no_account' }

export interface MeetingsOptions {
  accountMaxMeetings: number
  rejoinMax: number
  unreachableSec: number
  retentionDays: number
  /** When set, only pods the scheduler saw on this runner image take a meeting. */
  runnerImage?: string
}

/** Work for the replica that holds a slot's runner socket: it reads what is pending when kicked. */
export type Kick = (podId: string, slot: number) => Promise<void>

const LIVE_ATTEMPT = Prisma.sql`state NOT IN ('ended', 'failed')`
const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
const rawUnique = (error: unknown): boolean => /23505|unique/i.test(error instanceof Error ? error.message : '')

/** When the runner says a move happened, kept between the attempt's placement and now against clock skew. */
const reportedAt = (at: number | undefined, from: Date, now: Date): Date =>
  at === undefined ? now : new Date(Math.min(now.getTime(), Math.max(from.getTime(), at)))

/** How many browsers each meeting that never got in has tried so far, each its own attempt (§12.8). */
export async function joinTries(db: Db, meetingIds: string[]): Promise<Map<string, number>> {
  if (!meetingIds.length) return new Map()
  const counts = await db.meetingAttempt.groupBy({
    by: ['meetingId'],
    where: { meetingId: { in: meetingIds } },
    _count: { _all: true }
  })
  return new Map(counts.map((row) => [row.meetingId, row._count._all]))
}

export class Meetings {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly clock: Clock,
    private readonly options: MeetingsOptions,
    private readonly kick: Kick
  ) {}

  /** Places a join in one transaction; a lost race re-reads once and answers as the steps would (§5.2). */
  async join(request: JoinRequest): Promise<JoinAnswer> {
    const code = parseMeetCode(request.url)
    if (!code) return { ok: false, code: 'invalid_url' }
    for (let round = 0; ; round++) {
      try {
        const answer = await this.prisma.$transaction((tx) => this.place(tx, request, code))
        if (answer.ok && answer.created) await this.kickAttempt(answer.meeting.currentAttemptId)
        return answer
      } catch (error) {
        if (round === 0 && (isUniqueViolation(error) || rawUnique(error))) continue
        throw error
      }
    }
  }

  private async place(tx: Prisma.TransactionClient, request: JoinRequest, code: string): Promise<JoinAnswer> {
    if (request.idempotencyKey) {
      const repeat = await tx.meeting.findFirst({
        where: { sessionId: request.sessionId, idempotencyKey: request.idempotencyKey }
      })
      if (repeat) return { ok: true, meeting: repeat, created: false }
    }
    const live = await tx.meeting.findFirst({
      where: { orgId: request.orgId, meetingCode: code, state: { in: [...MEETING_LIVE_STATES] } }
    })
    if (live) {
      return live.sessionId === request.sessionId
        ? { ok: true, meeting: live, created: false }
        : { ok: false, code: 'already_joined' }
    }
    const joinMode = request.joinMode ?? 'account'
    const account = joinMode === 'anonymous' ? null : await this.pickAccount(tx, code, [])
    if (typeof account === 'string') return { ok: false, code: account }
    const slot = await this.pickSlot(tx)
    if (!slot) return { ok: false, code: 'busy' }
    const record = request.record === 'screen' && !request.screenAllowed ? 'audio' : (request.record ?? 'audio')
    const meeting = await tx.meeting.create({
      data: {
        orgId: request.orgId,
        agentId: request.agentId,
        sessionId: request.sessionId,
        requesterUserId: request.requesterUserId,
        joinMode,
        record,
        audioOn: record !== 'none',
        screenAllowed: !!request.screenAllowed,
        agentName: request.agentName,
        spokenName: request.spokenName ?? null,
        chatKept: !!request.chatKept,
        routeTicket: request.routeTicket,
        meetingCode: code,
        idempotencyKey: request.idempotencyKey ?? null,
        state: 'joining',
        createdAt: this.clock.now()
      }
    })
    const attempt = await tx.meetingAttempt.create({
      data: {
        meetingId: meeting.id,
        part: 1,
        meetingCode: code,
        podId: slot.podId,
        slot: slot.slot,
        accountId: account?.id ?? null,
        state: 'assigned',
        audioSpans: [],
        createdAt: this.clock.now()
      }
    })
    await tx.pod.update({ where: { id: slot.podId }, data: { meetingsServed: { increment: 1 } } })
    await this.history(tx, meeting.id, null, null, 'joining', null, 'agent')
    const placed = await tx.meeting.update({ where: { id: meeting.id }, data: { currentAttemptId: attempt.id } })
    return { ok: true, meeting: placed, created: true }
  }

  /** The least loaded healthy account below its cap and not already in this meeting, locked (§5.2 step 3). */
  private async pickAccount(
    tx: Prisma.TransactionClient,
    code: string,
    exclude: string[]
  ): Promise<{ id: string } | 'busy' | 'no_account'> {
    const excluded =
      exclude.length > 0
        ? Prisma.sql`AND a.id NOT IN (${Prisma.join(exclude.map((id) => Prisma.sql`${id}::uuid`))})`
        : Prisma.empty
    const healthy = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*)::bigint AS n FROM bot_account a WHERE a.state = 'healthy' ${excluded}`
    if (Number(healthy[0]?.n ?? 0) === 0) return 'no_account'
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT a.id FROM bot_account a
      WHERE a.state = 'healthy' ${excluded}
        AND NOT EXISTS (SELECT 1 FROM meeting_attempt t WHERE t.account_id = a.id AND t.meeting_code = ${code} AND t.${LIVE_ATTEMPT})
        AND (SELECT count(*) FROM meeting_attempt t WHERE t.account_id = a.id AND t.${LIVE_ATTEMPT})
            < coalesce(a.max_meetings, ${this.options.accountMaxMeetings})
      ORDER BY (SELECT count(*) FROM meeting_attempt t WHERE t.account_id = a.id AND t.${LIVE_ATTEMPT}), a.created_at
      LIMIT 1
      FOR UPDATE OF a SKIP LOCKED`
    return rows[0] ?? 'busy'
  }

  /** The ready pod with the fewest live attempts and a free, reachable slot, locked; its lowest free slot (§5.2 step 4). */
  private async pickSlot(
    tx: Prisma.TransactionClient,
    exclude?: { podId: string; slot: number }
  ): Promise<{ podId: string; slot: number } | null> {
    const seen = new Date(this.clock.now().getTime() - this.options.unreachableSec * 1000)
    const only = exclude
      ? Prisma.sql`AND NOT (p.id = ${exclude.podId}::uuid AND s.slot = ${exclude.slot})`
      : Prisma.empty
    // A runner of another image may not read this service's frames, so it is refused here rather than lose the attempt.
    const image = this.options.runnerImage ? Prisma.sql`AND p.image = ${this.options.runnerImage}` : Prisma.empty
    const rows = await tx.$queryRaw<{ pod_id: string; slot: number }[]>`
      SELECT p.id AS pod_id, s.slot
      FROM pod p
      JOIN pod_slot s ON s.pod_id = p.id
      WHERE p.state = 'ready' ${only} ${image}
        AND s.connected_at IS NOT NULL AND s.last_seen_at >= ${seen}
        AND NOT EXISTS (SELECT 1 FROM meeting_attempt t WHERE t.pod_id = p.id AND t.slot = s.slot AND t.${LIVE_ATTEMPT})
      ORDER BY (SELECT count(*) FROM meeting_attempt t WHERE t.pod_id = p.id AND t.${LIVE_ATTEMPT}), p.created_at, s.slot
      LIMIT 1
      FOR UPDATE OF p SKIP LOCKED`
    const row = rows[0]
    return row ? { podId: row.pod_id, slot: row.slot } : null
  }

  /** Applies what a runner reported about its attempt; a stale attempt's report changes nothing. */
  async report(
    attemptId: string,
    report: AttemptReport & { egressIp?: string },
    actor: 'runner' | 'service' = 'runner'
  ): Promise<void> {
    const follow = await this.prisma.$transaction(async (tx) => {
      const owner = await tx.meetingAttempt.findUnique({ where: { id: attemptId }, select: { meetingId: true } })
      if (!owner) return null
      await this.lockMeeting(tx, owner.meetingId)
      const attempt = await tx.meetingAttempt.findUnique({ where: { id: attemptId }, include: { meeting: true } })
      if (!attempt || attempt.state === 'ended' || attempt.state === 'failed') return null
      // A leave the runner had not confirmed wins over a crash, so the meeting ends instead of restarting.
      if (attempt.leaveReason && (report.state === 'ended' || report.state === 'failed'))
        report = { ...report, state: 'ended', reason: attempt.leaveReason as AttemptReason }
      const now = this.clock.now()
      await this.moveAttempt(tx, attempt, report, now)
      if (report.state === 'in_call' && !attempt.inCallAt && attempt.meeting.admittedAt)
        await this.placeRejoin(tx, attempt, attempt.meeting.admittedAt, reportedAt(report.at, attempt.createdAt, now))
      const meeting = attempt.meeting
      if (meeting.currentAttemptId !== attempt.id) return null
      const final = report.state === 'ended' || report.state === 'failed'
      // Only a join that has not got in yet looks back at its earlier tries (§12.8).
      const earlier =
        final && !meeting.admittedAt
          ? await tx.meetingAttempt.findMany({
              where: { meetingId: meeting.id, id: { not: attempt.id } },
              orderBy: { part: 'asc' },
              select: { accountId: true, reason: true }
            })
          : []
      const knocked =
        final && !meeting.admittedAt
          ? (await tx.meetingStateHistory.count({ where: { meetingId: meeting.id, toState: 'waiting' } })) > 0
          : false
      const next = step(
        {
          state: meeting.state,
          admitted: meeting.admittedAt !== null,
          restarts: meeting.restarts,
          account: attempt.accountId,
          knocked,
          ...(final && meeting.admittedAt ? await this.losses(tx, attempt, now) : {}),
          earlier
        },
        report,
        { rejoinMax: this.options.rejoinMax }
      )
      switch (next.kind) {
        case 'none':
          return null
        case 'move':
          if (next.markAccount && attempt.accountId)
            await this.markAccountUnhealthy(tx, attempt.accountId, report.reason ?? 'sign_in_failed', now)
          await this.moveMeeting(tx, meeting, next.to, next.reason ?? null, next.event, actor, attempt.id, now)
          return null
        case 'retry':
          if (next.markAccount && attempt.accountId)
            await this.markAccountUnhealthy(tx, attempt.accountId, report.reason ?? 'sign_in_failed', now)
          return this.retryWithNextAccount(tx, meeting, attempt, now)
        case 'again':
          return this.tryAgain(tx, meeting, attempt, joinFailureReason(report.reason, knocked), now)
        case 'restart':
          return this.restart(tx, meeting, attempt, report.reason, now)
      }
    })
    if (follow) await this.kickAttempt(follow)
  }

  /** Whether the browser last in the call lost it to Google's sign-in page, and whether it had come back from such a loss shortly before, with its account in another meeting too (§5.5). */
  private async losses(
    tx: Prisma.TransactionClient,
    attempt: MeetingAttempt,
    now: Date
  ): Promise<{ lost: boolean; lostAgain: boolean }> {
    const [last, before] = await tx.meetingAttempt.findMany({
      where: { meetingId: attempt.meetingId, inCallAt: { not: null } },
      orderBy: { part: 'desc' },
      take: 2
    })
    const lost = last?.reason === 'call_lost'
    if (!lost || last.id !== attempt.id || before?.reason !== 'call_lost') return { lost, lostAgain: false }
    const soon = now.getTime() - last.inCallAt!.getTime() < LOST_AGAIN_MS
    const others =
      soon && attempt.accountId
        ? await tx.meetingAttempt.count({
            where: {
              accountId: attempt.accountId,
              meetingId: { not: attempt.meetingId },
              state: { notIn: ['ended', 'failed'] }
            }
          })
        : 0
    return { lost, lostAgain: others > 0 }
  }

  private async moveAttempt(
    tx: Prisma.TransactionClient,
    attempt: MeetingAttempt,
    report: AttemptReport & { egressIp?: string },
    now: Date
  ): Promise<void> {
    const step = report.step ?? null
    if (attempt.state === report.state && attempt.step === step && !report.egressIp) return
    const final = report.state === 'ended' || report.state === 'failed'
    await tx.meetingAttempt.update({
      where: { id: attempt.id },
      data: {
        state: report.state,
        step,
        ...(report.reason ? { reason: report.reason } : {}),
        ...(report.egressIp ? { egressIp: report.egressIp } : {}),
        ...(report.state === 'joining' && !attempt.signedInAt ? { signedInAt: now } : {}),
        ...(report.state === 'in_call' && !attempt.inCallAt ? { inCallAt: now } : {}),
        ...(final ? { endedAt: now, callNow: Prisma.DbNull } : {})
      }
    })
    if (report.state === 'in_call' && !attempt.inCallAt)
      await tx.pod.update({ where: { id: attempt.podId }, data: { consecutiveCrashes: 0 } })
    if (report.state === 'joining' && !attempt.signedInAt && attempt.accountId)
      await tx.botAccount.update({
        where: { id: attempt.accountId },
        data: { lastSignInAt: now, consecutiveFailures: 0 }
      })
    if (attempt.state !== report.state)
      await this.history(
        tx,
        attempt.meetingId,
        attempt.id,
        attempt.state,
        report.state,
        report.reason ?? null,
        'runner'
      )
    // A browser that is gone records nothing, and the next one starts with the switch off (§7.6).
    if (final)
      await tx.meeting.updateMany({
        where: { id: attempt.meetingId, currentAttemptId: attempt.id, screenOn: true },
        data: { screenOn: false, screenStopped: true }
      })
    if (final && attempt.inCallAt) {
      const seconds = Math.max(0, Math.round((now.getTime() - attempt.inCallAt.getTime()) / 1000))
      await tx.meeting.update({ where: { id: attempt.meetingId }, data: { inCallSeconds: { increment: seconds } } })
    }
  }

  private async moveMeeting(
    tx: Prisma.TransactionClient,
    meeting: Meeting,
    to: Meeting['state'],
    reason: string | null,
    event: MeetingEventKind | undefined,
    actor: 'runner' | 'service' | 'agent' | 'control_plane',
    attemptId: string | null,
    now: Date
  ): Promise<void> {
    const final = to === 'ended' || to === 'failed'
    const seq = event ? meeting.lastEventSeq + 1 : meeting.lastEventSeq
    const updated = await tx.meeting.update({
      where: { id: meeting.id },
      data: {
        state: to,
        reason,
        lastEventSeq: seq,
        ...(to === 'in_call' && !meeting.admittedAt ? { admittedAt: now } : {}),
        ...(final
          ? {
              audioOn: false,
              endedAt: now,
              expiresAt: new Date(now.getTime() + this.options.retentionDays * 86_400_000)
            }
          : {})
      }
    })
    await this.history(tx, meeting.id, attemptId, meeting.state, to, reason, actor)
    if (event)
      await tx.eventOutbox.create({
        data: { meetingId: meeting.id, seq, kind: event, createdAt: now, nextAttemptAt: now }
      })
    if (to === 'failed' && updated.admittedAt) await this.markLost(tx, meeting, updated.admittedAt, now)
    if (final && updated.admittedAt)
      await recordEnd(tx, { ...meeting, admittedAt: updated.admittedAt }, now, updated.inCallSeconds)
  }

  /** The transcript of a call the bot could not come back to says where it lost it: the gap still open, or a new one (§5.5). */
  private async markLost(tx: Prisma.TransactionClient, meeting: Meeting, admittedAt: Date, now: Date): Promise<void> {
    const at = Math.max(0, now.getTime() - admittedAt.getTime())
    const live = { where: { meetingId: meeting.id, version: 'live' as const }, orderBy: { seq: 'desc' as const } }
    const open =
      meeting.state === 'rejoining'
        ? await tx.transcriptSegment.findFirst({ ...live, where: { ...live.where, kind: 'gap' } })
        : null
    if (open) await tx.transcriptSegment.update({ where: { id: open.id }, data: { gapReason: 'call_lost' } })
    else {
      const last = await tx.transcriptSegment.findFirst(live)
      await this.gap(tx, meeting.id, (last?.seq ?? 0) + 1, at, 'call_lost', now)
    }
  }

  private async gap(
    tx: Prisma.TransactionClient,
    meetingId: string,
    seq: number,
    at: number,
    gapReason: string,
    createdAt: Date
  ): Promise<void> {
    await tx.transcriptSegment.create({
      data: { meetingId, version: 'live', seq, kind: 'gap', startMs: at, endMs: at, gapReason, createdAt }
    })
  }

  private async markAccountUnhealthy(
    tx: Prisma.TransactionClient,
    accountId: string,
    reason: string,
    now: Date
  ): Promise<void> {
    await tx.botAccount.update({
      where: { id: accountId },
      data: { state: 'unhealthy', unhealthyReason: reason, unhealthyAt: now, consecutiveFailures: { increment: 1 } }
    })
  }

  /** A join that failed in a way another browser may pass: the same account, or a guest again, in a new attempt the runner starts after the wait (§12.8). */
  private async tryAgain(
    tx: Prisma.TransactionClient,
    meeting: Meeting,
    attempt: MeetingAttempt,
    failure: MeetingEndReason,
    now: Date
  ): Promise<string | null> {
    const account = attempt.accountId ? await tx.botAccount.findUnique({ where: { id: attempt.accountId } }) : null
    const slot = attempt.accountId && account?.state !== 'healthy' ? null : await this.pickSlot(tx)
    if (!slot) {
      await this.moveMeeting(tx, meeting, 'failed', failure, 'failed', 'service', attempt.id, now)
      return null
    }
    const next = await tx.meetingAttempt.create({
      data: {
        meetingId: meeting.id,
        part: attempt.part + 1,
        meetingCode: meeting.meetingCode,
        podId: slot.podId,
        slot: slot.slot,
        accountId: attempt.accountId,
        state: 'assigned',
        audioSpans: [],
        createdAt: now
      }
    })
    await tx.meeting.update({ where: { id: meeting.id }, data: { currentAttemptId: next.id } })
    // The failed browser had knocked: the meeting is joining again until the next one does.
    if (meeting.state === 'waiting')
      await this.moveMeeting(tx, meeting, 'joining', null, undefined, 'service', attempt.id, now)
    return next.id
  }

  /** A sign-in failed at its account's last try goes on with the next account in a new slot; with two accounts tried, the join fails as `no_account` (§12.8). */
  private async retryWithNextAccount(
    tx: Prisma.TransactionClient,
    meeting: Meeting,
    attempt: MeetingAttempt,
    now: Date
  ): Promise<string | null> {
    const tried = await tx.meetingAttempt.findMany({ where: { meetingId: meeting.id }, select: { accountId: true } })
    const accounts = [...new Set(tried.flatMap((t) => (t.accountId ? [t.accountId] : [])))]
    // A guest has no account to try next.
    const account =
      accounts.length >= 2 || meeting.joinMode === 'anonymous'
        ? 'no_account'
        : await this.pickAccount(tx, meeting.meetingCode, accounts)
    const slot = typeof account === 'string' ? null : await this.pickSlot(tx)
    if (typeof account === 'string' || !slot) {
      await this.moveMeeting(tx, meeting, 'failed', 'no_account', 'failed', 'service', attempt.id, now)
      return null
    }
    const next = await tx.meetingAttempt.create({
      data: {
        meetingId: meeting.id,
        part: attempt.part + 1,
        meetingCode: meeting.meetingCode,
        podId: slot.podId,
        slot: slot.slot,
        accountId: account.id,
        state: 'assigned',
        audioSpans: [],
        createdAt: this.clock.now()
      }
    })
    await tx.meeting.update({ where: { id: meeting.id }, data: { currentAttemptId: next.id } })
    return next.id
  }

  /** A browser that died in the call, or lost it, restarts in place, or on another slot once its own is gone (§5.5). */
  private async restart(
    tx: Prisma.TransactionClient,
    meeting: Meeting,
    attempt: MeetingAttempt,
    reason: AttemptReason | undefined,
    now: Date
  ): Promise<string | null> {
    const elsewhere = reason === 'pod_lost'
    const slot = elsewhere
      ? await this.pickSlot(tx, { podId: attempt.podId, slot: attempt.slot })
      : { podId: attempt.podId, slot: attempt.slot }
    const account = attempt.accountId ? await tx.botAccount.findUnique({ where: { id: attempt.accountId } }) : null
    if (!slot || (attempt.accountId && account?.state !== 'healthy')) {
      await this.moveMeeting(
        tx,
        meeting,
        'failed',
        elsewhere ? 'pod_lost' : reason === 'call_lost' ? 'call_lost' : 'browser_crashed',
        'failed',
        'service',
        attempt.id,
        now
      )
      return null
    }
    const clockOffsetMs = meeting.admittedAt ? Math.max(0, now.getTime() - meeting.admittedAt.getTime()) : 0
    const next = await tx.meetingAttempt.create({
      data: {
        meetingId: meeting.id,
        part: attempt.part + 1,
        meetingCode: meeting.meetingCode,
        podId: slot.podId,
        slot: slot.slot,
        accountId: attempt.accountId,
        state: 'assigned',
        audioSpans: [],
        createdAt: now,
        clockOffsetMs
      }
    })
    await tx.meeting.update({
      where: { id: meeting.id },
      data: { currentAttemptId: next.id, restarts: { increment: 1 } }
    })
    if (meeting.state !== 'rejoining')
      await this.moveMeeting(tx, meeting, 'rejoining', null, undefined, 'service', attempt.id, now)
    // A call lost to Google's sign-in page says nothing about the pod.
    if (reason !== 'call_lost')
      await tx.pod.update({ where: { id: attempt.podId }, data: { consecutiveCrashes: { increment: 1 } } })
    // One absence is one gap, open until the bot is back, however many restarts it takes.
    if (meeting.admittedAt && meeting.state !== 'rejoining') {
      const last = await tx.transcriptSegment.findFirst({
        where: { meetingId: meeting.id, version: 'live' },
        orderBy: { seq: 'desc' }
      })
      const gapReason = elsewhere ? 'pod_lost' : 'browser_restarted'
      await this.gap(tx, meeting.id, (last?.seq ?? 0) + 1, clockOffsetMs, gapReason, now)
    }
    return next.id
  }

  /** A rejoin's files and audio count from when it got back in, so its offset and the gap before it end there (§5.5). */
  private async placeRejoin(
    tx: Prisma.TransactionClient,
    attempt: MeetingAttempt,
    admittedAt: Date,
    now: Date
  ): Promise<void> {
    const offset = Math.max(0, now.getTime() - admittedAt.getTime())
    await tx.meetingAttempt.update({ where: { id: attempt.id }, data: { clockOffsetMs: offset } })
    // A part uploaded before this report was placed by the earlier offset, which its segments never use.
    await tx.recordingFile.updateMany({ where: { attemptId: attempt.id, kind: 'audio' }, data: { startMs: offset } })
    const gap = await tx.transcriptSegment.findFirst({
      where: { meetingId: attempt.meetingId, version: 'live', kind: 'gap' },
      orderBy: { seq: 'desc' }
    })
    if (gap && gap.endMs <= offset)
      await tx.transcriptSegment.update({ where: { id: gap.id }, data: { endMs: offset } })
  }

  /** `leaveMeeting` or the operator: marks the attempt to leave and tells its runner; a meeting not admitted yet ends too (§11). */
  async leave(
    meetingId: string,
    reason: Extract<MeetingEndReason, 'left' | 'operator_ended'>
  ): Promise<Meeting | null> {
    const result = await this.prisma.$transaction(async (tx) => {
      await this.lockMeeting(tx, meetingId)
      const meeting = await tx.meeting.findUnique({ where: { id: meetingId } })
      if (!meeting || !MEETING_LIVE_STATES.includes(meeting.state as (typeof MEETING_LIVE_STATES)[number]))
        return { meeting, kick: null }
      if (meeting.currentAttemptId)
        await tx.meetingAttempt.update({ where: { id: meeting.currentAttemptId }, data: { leaveReason: reason } })
      return { meeting, kick: meeting.currentAttemptId }
    })
    if (result.kick) await this.kickAttempt(result.kick)
    return result.meeting
  }

  /** The runner's switch for shared screens as it now stands (§7.6); a report from a browser that is gone changes nothing. */
  async screenTurned(attemptId: string, on: boolean): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const owner = await tx.meetingAttempt.findUnique({ where: { id: attemptId }, select: { meetingId: true } })
      if (!owner) return
      await this.lockMeeting(tx, owner.meetingId)
      const attempt = await tx.meetingAttempt.findUniqueOrThrow({
        where: { id: attemptId },
        include: { meeting: true }
      })
      const { meeting } = attempt
      if (attempt.state === 'ended' || attempt.state === 'failed' || meeting.currentAttemptId !== attemptId) return
      if (!meeting.screenAllowed || (meeting.screenOn === on && !meeting.screenStopped)) return
      await tx.meeting.update({
        where: { id: meeting.id },
        data: {
          screenOn: on,
          screenStopped: false,
          ...(on && !meeting.screenOn ? { screenOns: { increment: 1 } } : {})
        }
      })
    })
  }

  /** The runner's switch for audio after somebody used it (§7.5): its stretch of the file, and for the browser that is in the call how the switch stands. */
  async audioTurned(attemptId: string, turn: { on: boolean; by: RecordingSwitchBy; at: number }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const owner = await tx.meetingAttempt.findUnique({ where: { id: attemptId }, select: { meetingId: true } })
      if (!owner) return
      await this.lockMeeting(tx, owner.meetingId)
      const attempt = await tx.meetingAttempt.findUniqueOrThrow({
        where: { id: attemptId },
        include: { meeting: true }
      })
      const { meeting } = attempt
      const { on, by, at } = turn
      const over = attempt.state === 'ended' || attempt.state === 'failed'
      const spans = over ? undefined : turnedSpans(attempt, on, at)
      if (spans)
        await tx.meetingAttempt.update({
          where: { id: attemptId },
          data: { audioSpans: spans as unknown as Prisma.InputJsonValue }
        })
      if (over || meeting.currentAttemptId !== attemptId) return
      // The start of the call, and going on after a restart, are nobody's use of the switch.
      const used = on && by !== 'join' && !!spans
      if (meeting.audioOn === on && !used) return
      await tx.meeting.update({
        where: { id: meeting.id },
        data: { audioOn: on, ...(used ? { audioOns: { increment: 1 } } : {}) }
      })
    })
  }

  /** The bot asked whether to record shared screens; the first time counts (§7.6). */
  async screenAsked(attemptId: string): Promise<void> {
    await this.prisma.meeting.updateMany({
      where: { attempts: { some: { id: attemptId } }, screenAskedAt: null },
      data: { screenAskedAt: this.clock.now() }
    })
  }

  /** Attempts still `assigned` at `cutoff` never reached their runner: each fails with its meeting as `pod_lost`, and none is placed again (§5.2). */
  async expireAssigned(cutoff: Date): Promise<number> {
    const stale = await this.prisma.meetingAttempt.findMany({ where: { state: 'assigned', createdAt: { lt: cutoff } } })
    for (const attempt of stale) {
      await this.prisma.$transaction(async (tx) => {
        await this.lockMeeting(tx, attempt.meetingId)
        const fresh = await tx.meetingAttempt.findUnique({ where: { id: attempt.id }, include: { meeting: true } })
        if (fresh?.state !== 'assigned') return
        const now = this.clock.now()
        await this.moveAttempt(tx, fresh, { state: 'failed', reason: 'pod_lost' }, now)
        const meeting = fresh.meeting
        if (
          meeting.currentAttemptId !== fresh.id ||
          !MEETING_LIVE_STATES.includes(meeting.state as (typeof MEETING_LIVE_STATES)[number])
        )
          return
        if (fresh.leaveReason)
          await this.moveMeeting(tx, meeting, 'ended', fresh.leaveReason, 'ended', 'service', fresh.id, now)
        else await this.moveMeeting(tx, meeting, 'failed', 'pod_lost', 'failed', 'service', fresh.id, now)
      })
      await this.kick(attempt.podId, attempt.slot)
    }
    return stale.length
  }

  /** The cluster reports a slot's container, or with no slot the whole pod, gone: attempts placed before `since` end, and their meetings restart elsewhere or end (§5.3). */
  async slotLost(podId: string, slot?: number, since?: Date): Promise<void> {
    // The slot takes nothing new until a runner started after the loss connects again.
    if (slot !== undefined)
      await this.prisma.podSlot.updateMany({
        where: { podId, slot, ...(since ? { connectedAt: { lt: since } } : {}) },
        data: { connectedAt: null }
      })
    const live = await this.prisma.meetingAttempt.findMany({
      where: {
        podId,
        ...(slot === undefined ? {} : { slot }),
        ...(since ? { createdAt: { lt: since } } : {}),
        state: { notIn: ['ended', 'failed'] }
      }
    })
    for (const attempt of live) await this.report(attempt.id, { state: 'failed', reason: 'pod_lost' }, 'service')
  }

  /** The attempt still assigned to a slot, the one a connecting runner is sent (§5.2). */
  async pendingFor(podId: string, slot: number): Promise<MeetingAttempt[]> {
    return this.prisma.meetingAttempt.findMany({
      where: { podId, slot, state: { notIn: ['ended', 'failed'] } },
      orderBy: { createdAt: 'asc' }
    })
  }

  get(meetingId: string): Promise<Meeting | null> {
    return this.prisma.meeting.findUnique({ where: { id: meetingId } })
  }

  /** Serializes a meeting's leave, its reports and its replacement attempts. */
  private async lockMeeting(tx: Prisma.TransactionClient, meetingId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM meeting WHERE id = ${meetingId}::uuid FOR UPDATE`
  }

  private async kickAttempt(attemptId: string | null): Promise<void> {
    if (!attemptId) return
    const attempt = await this.prisma.meetingAttempt.findUnique({ where: { id: attemptId } })
    if (attempt) await this.kick(attempt.podId, attempt.slot)
  }

  private async history(
    db: Db,
    meetingId: string,
    attemptId: string | null,
    from: string | null,
    to: string,
    reason: string | null,
    actor: 'service' | 'runner' | 'agent' | 'control_plane'
  ): Promise<void> {
    await db.meetingStateHistory.create({
      data: { meetingId, attemptId, fromState: from, toState: to, reason, actor, at: this.clock.now() }
    })
  }
}

export type { AttemptReason }
