// Who may send a session's agent a message, without the I/O: the continuation mint's authorization (webchat-cross-integration-continuation.md §6.2).
import {
  continuationAudience,
  continuationParentId,
  type ContinuationSubject
} from '../domain/continuation-audience.js'
import type { SessionExternalAccessSnapshot } from '../persistence/ports.js'
import {
  canContinueSession,
  canView,
  type SessionAudienceGrants,
  type SessionViewable,
  type Shareable,
  type ViewCtx
} from './policy.js'

/** A session row the rule judges: its lineage, to find a task's owning session, and its audience. */
export type SendSubject = ContinuationSubject & SessionViewable & { id?: string }

/** The caller's identities and live audiences an audience is judged with. */
export interface SendAccess extends SessionAudienceGrants {
  identitySet: ReadonlySet<string>
  externalAccess?: SessionExternalAccessSnapshot
}

/** How each caller reads a task's owning session and its principal's access to an audience. */
export interface SendPorts<S extends SendSubject, A extends SendAccess> {
  parent(id: string): Promise<S | null>
  access(audience: S): Promise<A>
}

/** The session a continuation is judged by: a task's owning session, the session itself otherwise, null for a task without one (auto-session-mode.md §10). */
export async function loadContinuationAudience<S extends ContinuationSubject & { id?: string }>(
  session: S,
  parent: (id: string) => Promise<S | null>
): Promise<S | null> {
  const parentId = continuationParentId(session)
  return continuationAudience(session, parentId === null ? null : await parent(parentId))
}

/** The audience a send in this session is judged by and the access it was judged with, when the caller may continue it; null otherwise. */
export async function continuableAudience<S extends SendSubject, A extends SendAccess>(
  session: S,
  viewer: ViewCtx,
  ports: SendPorts<S, A>
): Promise<{ audience: S; access: A } | null> {
  const audience = await loadContinuationAudience(session, ports.parent)
  if (!audience) return null
  const access = await ports.access(audience)
  return canContinueSession(audience, viewer, access.identitySet, access.externalAccess, access)
    ? { audience, access }
    : null
}

/** The agent half of the rule: the session's own agent, visible to the caller. */
export function maySendToSessionAgent(
  agent: (Shareable & { id: string }) | null,
  session: { agentId: string },
  viewer: ViewCtx
): boolean {
  return agent !== null && agent.id === session.agentId && canView(agent, viewer)
}
