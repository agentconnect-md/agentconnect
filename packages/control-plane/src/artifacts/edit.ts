// The Edit with agent button (artifacts.md §11.7, D29): what the console offers on an artifact, and which session Edit reopens.
import { isSubsessionCoordinate } from '@agentconnect.md/protocol'

export type ArtifactEditAction = 'edit' | 'fork' | 'none'
/** Why the latest revision is offered as Fork; an older revision is always Fork, which the console decides. */
export type ArtifactEditReason = 'agent-deleted' | 'agent-unavailable'

/** What decides the button: the caller's view, D28's change right, and whether they may use the producing agent. */
export interface ArtifactEditFacts {
  canView: boolean
  mayChange: boolean
  agent: 'usable' | 'deleted' | 'unavailable'
}

/** Neither button without a view; Fork when the producing agent is gone or not the caller's to use, else Edit. */
export function artifactEditAction(facts: ArtifactEditFacts): {
  action: ArtifactEditAction
  reason: ArtifactEditReason | null
} {
  if (!facts.canView) return { action: 'none', reason: null }
  if (facts.agent === 'deleted') return { action: 'fork', reason: 'agent-deleted' }
  if (facts.agent === 'unavailable') return { action: 'fork', reason: 'agent-unavailable' }
  return { action: facts.mayChange ? 'edit' : 'fork', reason: null }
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
