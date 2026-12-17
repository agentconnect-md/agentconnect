// PgMeetingIntegrationRepo — the organization's Google Meeting switch (google-meeting-service.md §10.2, §14).
import type { PrismaLike } from '../prisma.js'
import type { MeetingIntegrationRecord, MeetingIntegrationRepo } from '../ports.js'

export class PgMeetingIntegrationRepo implements MeetingIntegrationRepo {
  constructor(private readonly db: PrismaLike) {}

  get(orgId: string): Promise<MeetingIntegrationRecord | null> {
    return this.db.meetingIntegration.findUnique({ where: { orgId } })
  }

  async set(
    orgId: string,
    input: { enabled: boolean; userId: string; acceptNotice: boolean; now: Date }
  ): Promise<MeetingIntegrationRecord | 'notice_required'> {
    const stored = await this.get(orgId)
    const accepting = input.enabled && input.acceptNotice && !stored?.noticeAcceptedAt
    if (input.enabled && !stored?.noticeAcceptedAt && !accepting) return 'notice_required'
    // Only ever written once, so no later write clears an accepted notice.
    const data = {
      enabled: input.enabled,
      ...(accepting ? { noticeAcceptedAt: input.now } : {}),
      ...(input.enabled && stored?.enabled !== true ? { enabledAt: input.now, enabledByUserId: input.userId } : {})
    }
    return this.db.meetingIntegration.upsert({ where: { orgId }, create: { orgId, ...data }, update: data })
  }
}
