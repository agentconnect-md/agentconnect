// Who may message a session's agent from the console: the continuation mint's authorization (webchat-cross-integration-continuation.md §6.2) without its delivery checks.
import type { FastifyRequest } from 'fastify'
import { canContinueSession, canView } from '../authorization/policy.js'
import { continuationAudience, continuationParentId } from '../domain/continuation-audience.js'
import { SessionId } from '../domain/ids.js'
import type { AgentRecord, SessionMetaRecord } from '../persistence/ports.js'
import type { HttpDeps } from './deps.js'
import { ctxOf, orgOf } from './rbac.js'
import { makeSessionAccessResolver } from './session-access.js'

/** Rows a caller already read, so the check does not read them again; a mismatched parent is ignored. */
export interface KnownSendRows {
  parent?: SessionMetaRecord | null
  agent?: AgentRecord | null
}

/** Whether the caller may continue the audience this session is judged by: a task's owning session, the session itself otherwise (auto-session-mode.md §10). */
export async function mayContinueSessionAudience(
  deps: HttpDeps,
  req: FastifyRequest,
  session: SessionMetaRecord,
  known: KnownSendRows = {}
): Promise<boolean> {
  const parentId = continuationParentId(session)
  const parent =
    parentId === null
      ? null
      : known.parent?.id === parentId
        ? known.parent
        : await deps.repos.session.get(orgOf(req), SessionId(parentId))
  const audience = continuationAudience(session, parent)
  if (!audience) return false
  const access = await makeSessionAccessResolver(deps).forSessions(req, [audience])
  return canContinueSession(audience, ctxOf(req), access.identitySet, access.externalAccess, access)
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
  return agent !== null && agent.id === session.agentId && canView(agent, ctxOf(req))
}
