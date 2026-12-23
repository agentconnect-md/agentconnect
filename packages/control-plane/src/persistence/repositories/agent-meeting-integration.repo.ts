// PgAgentMeetingIntegrationRepo — an agent's Google Meeting integration (google-meeting-service.md §10.2, §14).
import type { MeetingJoinMode } from '@agentconnect.md/protocol'
import type { PrismaClient } from '../../generated/prisma/client.js'
import type { PrismaLike } from '../prisma.js'
import type { AgentMeetingIntegrationRecord, AgentMeetingIntegrationRepo } from '../ports.js'
import { bumpAgentConfigRevisions, lockAgentsForConfigWrite } from './organization-environment-fence.js'

export class PgAgentMeetingIntegrationRepo implements AgentMeetingIntegrationRepo {
  constructor(private readonly db: PrismaLike) {}

  private inTransaction<T>(run: (tx: PrismaLike) => Promise<T>): Promise<T> {
    return '$transaction' in this.db ? (this.db as PrismaClient).$transaction((tx) => run(tx)) : run(this.db)
  }

  get(agentId: string): Promise<AgentMeetingIntegrationRecord | null> {
    return this.db.agentMeetingIntegration.findUnique({ where: { agentId } })
  }

  put(
    orgId: string,
    agentId: string,
    input: {
      joinMode?: MeetingJoinMode
      spokenName?: string | null
      acceptNotice: boolean
      userId: string | null
      now: Date
    }
  ): Promise<{ record: AgentMeetingIntegrationRecord; created: boolean } | 'notice_required' | 'not_found'> {
    return this.inTransaction(async (tx) => {
      // The agent row serializes writers of its integration, and the spec it rides takes a new revision.
      const [locked] = await lockAgentsForConfigWrite(tx, [agentId])
      const agent = locked ? await tx.agent.findUnique({ where: { id: agentId }, select: { orgId: true } }) : null
      if (agent?.orgId !== orgId) return 'not_found'
      const stored = await tx.agentMeetingIntegration.findUnique({ where: { agentId } })
      if (stored) {
        const joinMode = input.joinMode ?? stored.joinMode
        const spokenName = input.spokenName === undefined ? stored.spokenName : input.spokenName
        if (joinMode === stored.joinMode && spokenName === stored.spokenName) return { record: stored, created: false }
        const record = await tx.agentMeetingIntegration.update({
          where: { agentId },
          data: { joinMode, spokenName }
        })
        return { record, created: false }
      }
      if (!input.acceptNotice) return 'notice_required'
      const record = await tx.agentMeetingIntegration.create({
        data: {
          agentId,
          orgId,
          joinMode: input.joinMode ?? 'account',
          spokenName: input.spokenName ?? null,
          noticeAcceptedAt: input.now,
          addedAt: input.now,
          addedByUserId: input.userId
        }
      })
      await bumpAgentConfigRevisions(tx, [agentId])
      return { record, created: true }
    })
  }

  remove(orgId: string, agentId: string): Promise<boolean> {
    return this.inTransaction(async (tx) => {
      await lockAgentsForConfigWrite(tx, [agentId])
      const { count } = await tx.agentMeetingIntegration.deleteMany({ where: { agentId, orgId } })
      if (count > 0) await bumpAgentConfigRevisions(tx, [agentId])
      return count > 0
    })
  }
}
