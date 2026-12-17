// PgMeetingIntegrationRepo — the organization's Google Meeting switch (google-meeting-service.md §10.2, §14).
import type { PrismaClient } from '../../generated/prisma/client.js'
import type { PrismaLike } from '../prisma.js'
import type { MeetingIntegrationChange, MeetingIntegrationRecord, MeetingIntegrationRepo } from '../ports.js'
import { meetingsSettingOf } from '../../agents/meetings.js'
import {
  bumpAgentConfigRevisions,
  lockAgentsForConfigWrite,
  lockOrgForConfigWrite
} from './organization-environment-fence.js'

export class PgMeetingIntegrationRepo implements MeetingIntegrationRepo {
  constructor(private readonly db: PrismaLike) {}

  private inTransaction<T>(run: (tx: PrismaLike) => Promise<T>): Promise<T> {
    return '$transaction' in this.db ? (this.db as PrismaClient).$transaction((tx) => run(tx)) : run(this.db)
  }

  get(orgId: string): Promise<MeetingIntegrationRecord | null> {
    return this.db.meetingIntegration.findUnique({ where: { orgId } })
  }

  set(
    orgId: string,
    input: { enabled: boolean; userId: string; acceptNotice: boolean; now: Date }
  ): Promise<MeetingIntegrationChange | 'notice_required'> {
    return this.inTransaction(async (tx) => {
      // The org row serializes switch writers; the agent rows follow in the config writers' lock order.
      await lockOrgForConfigWrite(tx, orgId)
      const stored = await tx.meetingIntegration.findUnique({ where: { orgId } })
      const accepting = input.enabled && input.acceptNotice && !stored?.noticeAcceptedAt
      if (input.enabled && !stored?.noticeAcceptedAt && !accepting) return 'notice_required'
      const changed = (stored?.enabled === true) !== input.enabled
      // The notice time is only ever written once, so no later write clears it.
      const data = {
        enabled: input.enabled,
        ...(accepting ? { noticeAcceptedAt: input.now } : {}),
        ...(changed && input.enabled ? { enabledAt: input.now, enabledByUserId: input.userId } : {})
      }
      const record = await tx.meetingIntegration.upsert({ where: { orgId }, create: { orgId, ...data }, update: data })
      if (!changed) return { record, agentIds: [] }
      // The switch rides the spec of every agent with its own setting on, so each takes a new revision with it.
      const ids = (await tx.agent.findMany({ where: { orgId }, select: { id: true } })).map((agent) => agent.id)
      await lockAgentsForConfigWrite(tx, ids)
      const agents = await tx.agent.findMany({
        where: { id: { in: ids } },
        select: { id: true, runtimeOverrides: true }
      })
      const agentIds = agents
        .filter(
          (agent) => meetingsSettingOf((agent.runtimeOverrides as { meetings?: unknown } | null)?.meetings)?.enabled
        )
        .map((agent) => agent.id)
      await bumpAgentConfigRevisions(tx, agentIds)
      return { record, agentIds }
    })
  }
}
