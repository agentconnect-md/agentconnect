// The Open session button (artifacts.md §11.7, D29, D49): what the console offers on an artifact, and the session it returns to.
import { isSubsessionCoordinate } from '@agentconnect.md/protocol'

export type ArtifactEditAction = 'edit' | 'fork' | 'none'
/** Why `agentId` is null and the person picks an agent, for Edit and Fork alike, `no-agent` for a file a person uploaded; an older revision is always Fork, which the console decides. */
export type ArtifactEditReason = 'no-agent' | 'agent-deleted' | 'agent-unavailable'

/** What decides the button: the caller's view, their right to update, and whether they may use the producing agent. */
export interface ArtifactEditFacts {
  canView: boolean
  mayChange: boolean
  mayFork: boolean
  agent: 'usable' | 'none' | 'deleted' | 'unavailable'
}

const REASONS: Record<ArtifactEditFacts['agent'], ArtifactEditReason | null> = {
  usable: null,
  none: 'no-agent',
  deleted: 'agent-deleted',
  unavailable: 'agent-unavailable'
}

/** Neither button without a view; Edit for the owner and editors, Fork for viewers who may write in the organization; a producing agent they cannot use only asks for a pick. */
export function artifactEditAction(facts: ArtifactEditFacts): {
  action: ArtifactEditAction
  reason: ArtifactEditReason | null
} {
  if (!facts.canView) return { action: 'none', reason: null }
  if (!facts.mayChange && !facts.mayFork) return { action: 'none', reason: null }
  const reason = REASONS[facts.agent]
  return { action: facts.mayChange ? 'edit' : 'fork', reason }
}

/** The session fields that decide whether Open session returns to it. */
export interface ReturnSessionFacts {
  id: string
  agentId: string
  platform: string | null
  channel: string | null
  thread: string | null
  parentSessionId: string | null
  taskParentSessionId?: string | null
  ownerIdentity: string | null
  contentPurgedAt: Date | null
}

/** A revision as the walk reads it: who started the turn that published it, and in which session. */
export interface ReturnRevisionFacts {
  initiatedBy: string | null
  producedInSessionId: string | null
}

/** How the walk reads sessions, and whether the person may still use a session's agent. */
export interface ReturnSessionLoaders {
  session: (id: string) => Promise<ReturnSessionFacts | null>
  agentUsable: (agentId: string) => Promise<boolean>
}

/** Owning sessions climbed before giving up, well past any real nesting. */
const MAX_CLIMB = 8

/** A task thread, a sub-session or background work, which belongs to the conversation it was started from. */
function isNested(session: ReturnSessionFacts): boolean {
  return session.parentSessionId !== null || !!session.taskParentSessionId || isSubsessionCoordinate(session.thread)
}

/** The top-level conversation a session belongs to; null when a link on the way is gone. */
async function conversationOf(id: string, load: ReturnSessionLoaders): Promise<ReturnSessionFacts | null> {
  const climbed = new Set<string>()
  let session = await load.session(id)
  while (session && isNested(session)) {
    climbed.add(session.id)
    const parentId = session.taskParentSessionId ?? session.parentSessionId
    if (!parentId || climbed.has(parentId) || climbed.size > MAX_CLIMB) return null
    session = await load.session(parentId)
  }
  return session
}

/** The person's own top-level web conversation, content kept, so they can carry on in it; never a channel or thread through a bot. */
function continuable(session: ReturnSessionFacts, identitySet: ReadonlySet<string>): boolean {
  return (
    session.platform === 'webchat' &&
    session.channel !== null &&
    session.contentPurgedAt === null &&
    session.ownerIdentity !== null &&
    identitySet.has(session.ownerIdentity)
  )
}

/** D49: the conversation of the newest revision (newest first) the person started that they can continue; null starts a new one. */
export async function sessionToReturnTo(
  revisions: readonly ReturnRevisionFacts[],
  identitySet: ReadonlySet<string>,
  load: ReturnSessionLoaders
): Promise<{ id: string; conversationId: string } | null> {
  for (const { initiatedBy, producedInSessionId } of revisions) {
    if (initiatedBy === null || !identitySet.has(initiatedBy) || producedInSessionId === null) continue
    const session = await conversationOf(producedInSessionId, load)
    if (session && continuable(session, identitySet) && (await load.agentUsable(session.agentId))) {
      return { id: session.id, conversationId: session.channel! }
    }
  }
  return null
}
