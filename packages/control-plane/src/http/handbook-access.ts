// What the Handbook's console routes share: which topic pages the calling member reads, and how a refused act is answered.
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { HttpDeps } from './deps.js'
import { ctxOf, orgOf } from './rbac.js'
import { viewerReadsTopic } from '../organization-knowledge/handbook-viewer.js'
import type { HandbookActResult, HandbookViewer } from '../persistence/ports.js'

/** Which topic pages the calling member reads in the console: the agents they can see decide for a page narrowed to chosen agents. */
export async function handbookViewerOf(deps: HttpDeps, req: FastifyRequest): Promise<HandbookViewer> {
  const ctx = ctxOf(req)
  if (ctx.role === 'owner') return { all: true }
  const agents = await deps.repos.agent.list(orgOf(req), ctx)
  return { all: false, agentIds: agents.map((agent) => String(agent.id)) }
}

/** Whether the calling member reads a knowledge row: a topic page by the Handbook's rule, any other entry as every member does. */
export async function memberReadsKnowledge(
  deps: HttpDeps,
  req: FastifyRequest,
  row: { kind: string; visibility: 'all' | 'selected'; readers: readonly string[] }
): Promise<boolean> {
  return row.kind !== 'topic' || viewerReadsTopic(await handbookViewerOf(deps, req), row)
}

/** A person's act that was not applied: a missing target is 404, a page over its cap 400, anything the page's state refuses 409. */
export function actRefused(reply: FastifyReply, result: Extract<HandbookActResult, { ok: false }>) {
  if (result.refusal === 'not_found')
    return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'Handbook topic or fact not found' })
  if (result.refusal === 'too_large')
    return reply.code(400).send({ error: 'Bad Request', statusCode: 400, message: result.message })
  return reply.code(409).send({ error: 'Conflict', statusCode: 409, message: result.message })
}
