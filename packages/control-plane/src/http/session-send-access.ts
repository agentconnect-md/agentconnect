// Who may message a session's agent from the console: the continuation mint's authorization (webchat-cross-integration-continuation.md §6.2) without its delivery checks.
import type { FastifyRequest } from 'fastify'
import { continuableAudience, maySendToSessionAgent } from '../authorization/session-send.js'
import { SessionId } from '../domain/ids.js'
import type { AgentRecord, SessionMetaRecord } from '../persistence/ports.js'
import type { HttpDeps } from './deps.js'
import { ctxOf, orgOf } from './rbac.js'
import { makeSessionAccessResolver, type ResolvedSessionAccess } from './session-access.js'

/** Rows a caller already read, so the check does not read them again; a mismatched parent is ignored. */
export interface KnownSendRows {
  parent?: SessionMetaRecord | null
  agent?: AgentRecord | null
}

/** The audience the caller may continue for this session (a task's owning session, the session itself otherwise) and the access it was judged with; null when they may not. */
export function continuableSessionAudience(
  deps: HttpDeps,
  req: FastifyRequest,
  session: SessionMetaRecord,
  known: KnownSendRows = {}
): Promise<{ audience: SessionMetaRecord; access: ResolvedSessionAccess } | null> {
  return continuableAudience(session, ctxOf(req), {
    parent: async (id) =>
      known.parent?.id === id ? known.parent : await deps.repos.session.get(orgOf(req), SessionId(id)),
    access: (audience) => makeSessionAccessResolver(deps).forSessions(req, [audience])
  })
}

/** Whether the caller may continue the audience this session is judged by (auto-session-mode.md §10). */
export async function mayContinueSessionAudience(
  deps: HttpDeps,
  req: FastifyRequest,
  session: SessionMetaRecord,
  known: KnownSendRows = {}
): Promise<boolean> {
  return (await continuableSessionAudience(deps, req, session, known)) !== null
}

/** Whether the caller may send this session's agent a message: the continuation audience above, and the agent visible to them; viewers never may. */
export async function maySendInSession(
  deps: HttpDeps,
  req: FastifyRequest,
  session: SessionMetaRecord,
  known: KnownSendRows = {}
): Promise<boolean> {
  if (!(await mayContinueSessionAudience(deps, req, session, known))) return false
  const agent = known.agent !== undefined ? known.agent : await deps.repos.agent.get(orgOf(req), session.agentId)
  return maySendToSessionAgent(agent, session, ctxOf(req))
}
