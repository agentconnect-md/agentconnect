// Who is shown what (mobile-push.md §2.2, §2.4): the one routed approval recipient, who may answer, and the badge.
import { canEdit } from '../authorization/policy.js'
import { chatApprovalsAllowed } from '../domain/chat-actions.js'
import type { AgentRecord } from '../persistence/ports.js'
import type { PgPushRepo, PushMemberRow, PushSessionRow } from '../persistence/repositories/push.repo.js'

export type PushAgent = Pick<AgentRecord, 'visibility' | 'sharedWith' | 'createdByUserId' | 'chatActions'>

/** The console user a `user:<id>` owner identity names. */
export function ownerUserId(ownerIdentity: string | null): string | null {
  if (!ownerIdentity?.startsWith('user:')) return null
  const id = ownerIdentity.slice('user:'.length)
  return id.length > 0 && !id.includes(':') ? id : null
}

/** An editor of the agent, or the webchat owner where people in chat may approve (§2.2). */
export function mayAnswer(session: PushSessionRow, agent: PushAgent, member: PushMemberRow): boolean {
  if (canEdit(agent, { userId: member.userId, role: member.role })) return true
  return (
    session.platform === 'webchat' &&
    ownerUserId(session.ownerIdentity) === member.userId &&
    chatApprovalsAllowed(agent)
  )
}

/** The one member an approval is pushed to: the owner who may answer, else the console rungs of approvalRoute.ts. */
export async function routedApprovalRecipient(
  session: PushSessionRow,
  agent: PushAgent,
  repo: Pick<PgPushRepo, 'members' | 'firstOwner'>
): Promise<string | null> {
  const owner = ownerUserId(session.ownerIdentity)
  const restricted = agent.visibility === 'restricted' ? agent.sharedWith : []
  const candidates = [...new Set([owner, ...restricted, agent.createdByUserId].filter((id): id is string => !!id))]
  const members = new Map((await repo.members(session.orgId, candidates)).map((m) => [m.userId, m]))
  const ownerMember = owner ? members.get(owner) : undefined
  if (ownerMember && mayAnswer(session, agent, ownerMember)) return ownerMember.userId
  const editor = (userId: string | null): boolean => {
    const member = userId ? members.get(userId) : undefined
    return member !== undefined && canEdit(agent, { userId: member.userId, role: member.role })
  }
  for (const userId of restricted) if (editor(userId)) return userId
  if (editor(agent.createdByUserId)) return agent.createdByUserId
  return (await repo.firstOwner(session.orgId))?.userId ?? null
}

export interface Attention {
  unreadMyChats: number
  pendingApprovals: number
  pendingConfirmations: number
  badge: number
}

/** Counts the badge for several members of one organization over one read of its awaiting sessions. */
export async function attentionFor(
  deps: {
    repo: Pick<PgPushRepo, 'unreadMyChats' | 'awaitingSessions' | 'pendingConfirmations' | 'members'>
    agent(id: string): Promise<PushAgent | null>
  },
  orgId: string,
  userIds: readonly string[],
  now: Date
): Promise<Map<string, Attention>> {
  const result = new Map<string, Attention>()
  if (userIds.length === 0) return result
  const [awaiting, members] = await Promise.all([deps.repo.awaitingSessions(orgId), deps.repo.members(orgId, userIds)])
  const agents = new Map<string, PushAgent | null>()
  for (const session of awaiting) {
    if (!agents.has(session.agentId)) agents.set(session.agentId, await deps.agent(session.agentId))
  }
  const byUser = new Map(members.map((m) => [m.userId, m]))
  for (const userId of userIds) {
    const member = byUser.get(userId)
    const [unreadMyChats, pendingConfirmations] = member
      ? await Promise.all([deps.repo.unreadMyChats(orgId, userId), deps.repo.pendingConfirmations(orgId, userId, now)])
      : [0, 0]
    const pendingApprovals = member
      ? awaiting.filter((session) => {
          const agent = agents.get(session.agentId)
          return agent ? mayAnswer(session, agent, member) : false
        }).length
      : 0
    result.set(userId, {
      unreadMyChats,
      pendingApprovals,
      pendingConfirmations,
      badge: unreadMyChats + pendingApprovals + pendingConfirmations
    })
  }
  return result
}
