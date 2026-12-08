// The Edit with agent button (artifacts.md §11.7, D29): what the console offers on an artifact, and which session Edit reopens.
import { isSubsessionCoordinate } from '@agentconnect.md/protocol'

export type ArtifactEditAction = 'edit' | 'fork' | 'none'
/** Why `agentId` is null and the person picks an agent, for Edit and Fork alike; an older revision is always Fork, which the console decides. */
export type ArtifactEditReason = 'agent-deleted' | 'agent-unavailable'

/** What decides the button: the caller's view, their right to update, and whether they may use the producing agent. */
export interface ArtifactEditFacts {
  canView: boolean
  mayChange: boolean
  agent: 'usable' | 'deleted' | 'unavailable'
}

/** Neither button without a view; Edit for the owner and editors, Fork for viewers; a producing agent they cannot use only asks for a pick. */
export function artifactEditAction(facts: ArtifactEditFacts): {
  action: ArtifactEditAction
  reason: ArtifactEditReason | null
} {
  if (!facts.canView) return { action: 'none', reason: null }
  const reason =
    facts.agent === 'deleted' ? 'agent-deleted' : facts.agent === 'unavailable' ? 'agent-unavailable' : null
  return { action: facts.mayChange ? 'edit' : 'fork', reason }
}

/** The session fields that decide whether Edit reopens it. */
export interface EditSessionFacts {
  agentId: string
  platform: string | null
  channel: string | null
  thread: string | null
  parentSessionId: string | null
  taskParentSessionId?: string | null
  ownerIdentity: string | null
  contentPurgedAt: Date | null
}

/** P12: only the caller's own top-level web conversation with the producing agent; anything else opens a new web session. */
export function editReopensSession(
  session: EditSessionFacts,
  producerId: string,
  identitySet: ReadonlySet<string>
): boolean {
  return (
    session.platform === 'webchat' &&
    session.channel !== null &&
    session.agentId === producerId &&
    session.contentPurgedAt === null &&
    // A task, background work or a session between agents is not a conversation the person holds.
    session.parentSessionId === null &&
    !session.taskParentSessionId &&
    !isSubsessionCoordinate(session.thread) &&
    session.ownerIdentity !== null &&
    identitySet.has(session.ownerIdentity)
  )
}
