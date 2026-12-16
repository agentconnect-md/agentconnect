// Who is shown what (mobile-push.md §2.2, §2.4): the one routed approval recipient, who may answer, and the badge.
import { canEdit } from '../authorization/policy.js'
import { chatApprovalsAllowed } from '../domain/chat-actions.js'
import type { AgentRecord } from '../persistence/ports.js'
import type { PgPushRepo, PushMemberRow, PushSessionRow } from '../persistence/repositories/push.repo.js'

export type PushAgent = Pick<
  AgentRecord,
  'visibility' | 'sharedWith' | 'chatOnly' | 'orgAccess' | 'createdByUserId' | 'chatActions'
>

/** The console user a `user:<id>` owner identity names. */
export function ownerUserId(ownerIdentity: string | null): string | null {
  if (!ownerIdentity?.startsWith('user:')) return null
  const id = ownerIdentity.slice('user:'.length)
  return id.length > 0 && !id.includes(':') ? id : null
}

/** Whether a member may open the session, conservatively: anything this cannot decide (external, schedule) is no (§2.2). */
export function mayView(session: PushSessionRow, agent: PushAgent, member: PushMemberRow): boolean {
  switch (session.visibility) {
    case 'org':
      // A row bound to an external provider is read through that provider's fence, which this cannot check.
      return session.externalProvider === null
    case 'private':
      return ownerUserId(session.ownerIdentity) === member.userId
    case 'editors':
      return canEdit(agent, { userId: member.userId, role: member.role })
    default:
      return false
  }
}

/** A member who can open the session and is an editor of the agent, or its webchat owner where people in chat may approve (§2.2). */
export function mayAnswer(session: PushSessionRow, agent: PushAgent, member: PushMemberRow): boolean {
  if (!mayView(session, agent, member)) return false
  if (canEdit(agent, { userId: member.userId, role: member.role })) return true
  return (
    session.platform === 'webchat' &&
    ownerUserId(session.ownerIdentity) === member.userId &&
    chatApprovalsAllowed(agent)
  )
}

/** The one member an approval is pushed to: the owner, a shared-with editor, the creator, then the first Owner, whoever first may answer. */
export async function routedApprovalRecipient(
  session: PushSessionRow,
  agent: PushAgent,
  repo: Pick<PgPushRepo, 'members' | 'firstOwner'>
): Promise<string | null> {
  const owner = ownerUserId(session.ownerIdentity)
  const restricted = agent.visibility === 'restricted' ? agent.sharedWith : []
  const chain = [...new Set([owner, ...restricted, agent.createdByUserId].filter((id): id is string => !!id))]
  const members = new Map((await repo.members(session.orgId, chain)).map((m) => [m.userId, m]))
  for (const userId of chain) {
    const member = members.get(userId)
    if (member && mayAnswer(session, agent, member)) return userId
  }
  const first = await repo.firstOwner(session.orgId)
  return first && mayAnswer(session, agent, first) ? first.userId : null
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
