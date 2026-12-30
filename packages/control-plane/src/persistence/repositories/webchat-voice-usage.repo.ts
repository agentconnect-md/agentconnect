// PgWebchatVoiceUsageRepo — webchat voice input per organization and UTC day (webchat-voice-input.md §5.2): two numbers, never audio or text.
import { Prisma } from '../../generated/prisma/client.js'
import type { PrismaLike } from '../prisma.js'
import type {
  WebchatVoiceBudget,
  WebchatVoiceUsageAddition,
  WebchatVoiceUsageRepo,
  WebchatVoiceUsageTotals
} from '../ports.js'

/** How long a report's id is remembered: a daemon sends one again within minutes, never days. */
export const WEBCHAT_VOICE_USAGE_REPORT_MEMORY_MS = 24 * 60 * 60 * 1000

const utcDay = (at: Date): Date => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()))

export class PgWebchatVoiceUsageRepo implements WebchatVoiceUsageRepo {
  constructor(private readonly db: PrismaLike) {}

  async add(addition: WebchatVoiceUsageAddition, at: Date): Promise<boolean> {
    const { reportId, orgId, day, calls, billedSeconds } = addition
    // One statement: the id is remembered with what the budget sums, and the day's row grows together; an id already there adds nothing.
    const added = await this.db.$executeRaw(Prisma.sql`
      WITH report AS (
        INSERT INTO "webchat_voice_usage_report" ("id", "receivedAt", "orgId", "billedSeconds")
        VALUES (${reportId}::uuid, ${at}, ${orgId}, ${billedSeconds}::double precision)
        ON CONFLICT ("id") DO NOTHING
        RETURNING 1
      )
      INSERT INTO "webchat_voice_usage" ("orgId", "day", "calls", "billedSeconds")
      SELECT ${orgId}, ${day}::date, ${calls}::int, ${billedSeconds}::double precision FROM report
      ON CONFLICT ("orgId", "day") DO UPDATE
      SET "calls" = "webchat_voice_usage"."calls" + EXCLUDED."calls",
          "billedSeconds" = "webchat_voice_usage"."billedSeconds" + EXCLUDED."billedSeconds"`)
    if (added === 0) return false
    await this.db.webchatVoiceUsageReport.deleteMany({
      where: { receivedAt: { lt: new Date(at.getTime() - WEBCHAT_VOICE_USAGE_REPORT_MEMORY_MS) } }
    })
    return true
  }

  async totals(orgId: string, window: { from: Date; to: Date }): Promise<WebchatVoiceUsageTotals> {
    const sum = await this.db.webchatVoiceUsage.aggregate({
      where: { orgId, day: { gte: utcDay(window.from), lt: window.to } },
      _sum: { calls: true, billedSeconds: true }
    })
    return { calls: sum._sum.calls ?? 0, billedSeconds: sum._sum.billedSeconds ?? 0 }
  }

  async budget(orgId: string, since: Date): Promise<WebchatVoiceBudget> {
    const [org, used] = await Promise.all([
      this.db.org.findUnique({ where: { id: orgId }, select: { voiceInputSecondsPerHour: true } }),
      this.db.webchatVoiceUsageReport.aggregate({
        where: { orgId, receivedAt: { gt: since } },
        _sum: { billedSeconds: true }
      })
    ])
    return { secondsPerHour: org?.voiceInputSecondsPerHour ?? null, usedSeconds: used._sum.billedSeconds ?? 0 }
  }
}
