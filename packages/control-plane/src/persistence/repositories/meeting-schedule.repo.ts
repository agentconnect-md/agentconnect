// PgMeetingScheduleRepo: joins scheduled in the console and their occurrences until they are sent (google-meeting-service.md §14.1).
import { randomUUID } from 'node:crypto'
import { meetingInstant, nextMeetingDate } from '@agentconnect.md/protocol/meeting-schedule'
import {
  Prisma,
  type MeetingSchedule as ScheduleRow,
  type MeetingScheduleRun as RunRow
} from '../../generated/prisma/client.js'
import { ACTIVE_MEMBERSHIP } from '../active-membership.js'
import type {
  MeetingScheduleAsk,
  MeetingScheduleRecord,
  MeetingScheduleRepo,
  MeetingScheduleRunRecord,
  MeetingScheduleRunState,
  MeetingScheduleTimes
} from '../ports.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'

// The settings are plain text columns, written only through the routes' schemas.
const asSchedule = (row: ScheduleRow): MeetingScheduleRecord => row as unknown as MeetingScheduleRecord
const asRun = (row: RunRow): MeetingScheduleRunRecord => row as unknown as MeetingScheduleRunRecord

/** The occurrence after the schedule's next one, or null when it does not repeat. */
function after(row: Pick<MeetingScheduleRecord, 'nextDate' | 'startTime' | 'timezone' | 'repeat'>) {
  const nextDate = nextMeetingDate(row.nextDate, row.repeat)
  return nextDate ? { nextDate, nextAt: new Date(meetingInstant(nextDate, row.startTime, row.timezone)) } : null
}

const held = ({ id, claim }: MeetingScheduleRunRecord) => ({ id, claim, state: 'sending' })

export class PgMeetingScheduleRepo implements MeetingScheduleRepo {
  constructor(private readonly db: PrismaLike) {}

  async list(agentId: string): Promise<MeetingScheduleRecord[]> {
    const rows = await this.db.meetingSchedule.findMany({
      where: { agentId, member: ACTIVE_MEMBERSHIP },
      orderBy: [{ nextAt: 'asc' }, { id: 'asc' }]
    })
    return rows.map(asSchedule)
  }

  async get(agentId: string, id: string): Promise<MeetingScheduleRecord | null> {
    const row = await this.db.meetingSchedule.findFirst({ where: { id, agentId } })
    return row && asSchedule(row)
  }

  create(row: Omit<MeetingScheduleRecord, 'id'>, max: number): Promise<MeetingScheduleRecord | null> {
    const { agentId } = row
    return withAmbientTx(this.db, async (tx) => {
      // The integration's row stands for the agent's list, so two at once do not both take the last place.
      await tx.$queryRaw(
        Prisma.sql`SELECT 1 FROM "agent_meeting_integration" WHERE "agentId" = ${agentId}::uuid FOR UPDATE`
      )
      if ((await tx.meetingSchedule.count({ where: { agentId } })) >= max) return null
      return asSchedule(await tx.meetingSchedule.create({ data: row }))
    })
  }

  async update(
    id: string,
    was: Date,
    row: MeetingScheduleAsk & MeetingScheduleTimes
  ): Promise<MeetingScheduleRecord | null> {
    const [updated] = await this.db.meetingSchedule.updateManyAndReturn({ where: { id, nextAt: was }, data: row })
    return updated ? asSchedule(updated) : null
  }

  async skip(agentId: string, id: string, nextAt: Date): Promise<MeetingScheduleRecord | null> {
    const row = await this.get(agentId, id)
    const next = row && after(row)
    if (!next) return null
    const [skipped] = await this.db.meetingSchedule.updateManyAndReturn({ where: { id, nextAt }, data: next })
    return skipped ? asSchedule(skipped) : null
  }

  async remove(agentId: string, id: string): Promise<boolean> {
    return (await this.db.meetingSchedule.deleteMany({ where: { id, agentId } })).count > 0
  }

  openDue(dueBy: Date, now: Date, limit: number): Promise<number> {
    return withAmbientTx(this.db, async (tx) => {
      const due = await tx.$queryRaw<(ScheduleRow & { suspended: boolean })[]>(Prisma.sql`
        SELECT s.*, m."suspendedAt" IS NOT NULL AS "suspended"
        FROM "meeting_schedule" s
        JOIN "membership" m ON m."orgId" = s."orgId" AND m."userId" = s."userId"
        WHERE s."nextAt" <= ${dueBy}
        ORDER BY s."nextAt"
        LIMIT ${limit}
        FOR UPDATE OF s SKIP LOCKED`)
      for (const row of due) {
        const { id, orgId, agentId, userId, meetingCode, record, joinMode, hosted, allowLookups } = row
        const ask = { meetingCode, record, joinMode, hosted, allowLookups }
        // An occurrence of a suspended member passes without a trace.
        if (!row.suspended)
          await tx.meetingScheduleRun.create({
            data: {
              id: randomUUID(),
              sessionId: randomUUID(),
              orgId,
              agentId,
              userId,
              ...ask,
              startsAt: row.nextAt,
              claimedUntil: now
            }
          })
        const next = after(asSchedule(row))
        if (next) await tx.meetingSchedule.update({ where: { id }, data: next })
        else await tx.meetingSchedule.delete({ where: { id } })
      }
      return due.length
    })
  }

  async claimRun(now: Date, until: Date): Promise<MeetingScheduleRunRecord | null> {
    const [row] = await this.db.$queryRaw<RunRow[]>(Prisma.sql`
      UPDATE "meeting_schedule_run" r
      SET "claim" = ${randomUUID()}::uuid, "claimedUntil" = ${until}, "tries" = r."tries" + 1
      FROM (
        SELECT "id" FROM "meeting_schedule_run"
        WHERE "state" = 'sending' AND "claimedUntil" <= ${now}
        ORDER BY "claimedUntil"
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      ) due
      WHERE r."id" = due."id"
      RETURNING r.*`)
    return row ? asRun(row) : null
  }

  async releaseRun(run: MeetingScheduleRunRecord, retryAt: Date): Promise<void> {
    await this.db.meetingScheduleRun.updateMany({ where: held(run), data: { claim: null, claimedUntil: retryAt } })
  }

  async settleRun(
    run: MeetingScheduleRunRecord,
    state: Exclude<MeetingScheduleRunState, 'sending'>,
    reason: string | null
  ): Promise<void> {
    await this.db.meetingScheduleRun.updateMany({ where: held(run), data: { state, reason, claim: null } })
  }

  async finishRun(run: MeetingScheduleRunRecord): Promise<void> {
    await this.db.meetingScheduleRun.deleteMany({ where: held(run) })
  }

  async unsent(agentId: string, userId: string, limit: number): Promise<MeetingScheduleRunRecord[]> {
    const rows = await this.db.meetingScheduleRun.findMany({
      where: { agentId, userId },
      orderBy: { startsAt: 'desc' },
      take: limit
    })
    return rows.map(asRun)
  }

  async nextWork(leadMs: number): Promise<Date | null> {
    const [schedule, run] = await Promise.all([
      this.db.meetingSchedule.aggregate({ _min: { nextAt: true } }),
      this.db.meetingScheduleRun.aggregate({ where: { state: 'sending' }, _min: { claimedUntil: true } })
    ])
    const times = [
      ...(schedule._min.nextAt ? [schedule._min.nextAt.getTime() - leadMs] : []),
      ...(run._min.claimedUntil ? [run._min.claimedUntil.getTime()] : [])
    ]
    return times.length > 0 ? new Date(Math.min(...times)) : null
  }

  async pruneRuns(before: Date): Promise<number> {
    const old = { state: { not: 'sending' }, startsAt: { lt: before } }
    return (await this.db.meetingScheduleRun.deleteMany({ where: old })).count
  }
}
