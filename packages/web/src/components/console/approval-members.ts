// Which other member sessions of a multi-agent conversation the session page reads approvals for, and through which route (mobile-multi-agent.md §5.7).
import { agentLabel, MOCK_PREFIX } from '@/lib/data'
import type { ApprovalMember } from '@/components/console/TurnApprovals'

/** A member session of the conversation, as its roster reads it. */
export interface RosterMember {
  sessionId: string
  agentId?: string | null
}

/** The viewer's standing toward a member's agent: its editor reads the agent's queue. */
export interface MemberAgent {
  id: string
  name: string
  displayName?: string
  canEdit?: boolean
}

/** Whether the conversation spans more than one agent, so each card names the agent that asks. */
export function isMultiAgent(roster: readonly RosterMember[]): boolean {
  return new Set(roster.map((member) => member.agentId)).size > 1
}

/** The members besides the representative the viewer may answer: an editor through the agent's queue, the conversation's owner through the member session; anyone else is skipped. */
export function approvalMembersOf(
  roster: readonly RosterMember[],
  opts: {
    representativeSessionId: string
    agentById: ReadonlyMap<string, MemberAgent>
    /** The viewer owns this conversation where its owner may answer requests in it; the CP narrows what each agent allows. */
    ownerApprovals: boolean
  }
): ApprovalMember[] {
  if (!isMultiAgent(roster)) return []
  return roster.flatMap((member) => {
    const agent = member.agentId ? opts.agentById.get(member.agentId) : undefined
    if (!agent || member.sessionId === opts.representativeSessionId || agent.name.startsWith(MOCK_PREFIX)) return []
    const canEdit = agent.canEdit === true
    if (!canEdit && !opts.ownerApprovals) return []
    return [{ agentId: agent.id, sessionId: member.sessionId, name: agentLabel(agent), conversation: !canEdit }]
  })
}
