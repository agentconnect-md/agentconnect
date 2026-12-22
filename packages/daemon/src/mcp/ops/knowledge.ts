import { z } from 'zod'
import type { SessionContext } from './context.js'
import { coercedIntWithDefault, optionalString, parseArgs, requiredString } from './args.js'
import type {
  HandbookAudience,
  HandbookSearchOk,
  HandbookSearchReq,
  HandbookTopicOk,
  HandbookTopicReq,
  KnowledgeSearchOk,
  OrgSkillsOk
} from '@agentconnect.md/protocol'
import { HANDBOOK_LINES_UNAVAILABLE, handbookLineResult, handbookTopicResult } from '../../handbook/reads.js'
import {
  HANDBOOK_STATEMENT_ARGS,
  type HandbookStatementAnswer,
  type HandbookStatementInput
} from '../../handbook/statement.js'

/** The shared `tags` filter: absent, or an array of strings. */
const tags = z.array(z.string('tags must be an array of strings'), 'tags must be an array of strings').optional()

/** `findKnowledge` arguments. `limit` keeps its historical `Number()` coercion and default. */
export const FIND_KNOWLEDGE_ARGS = z.object({
  query: requiredString('query')
    .transform((query) => query.trim())
    .refine((query) => query.length > 0, 'query must not be blank'),
  limit: coercedIntWithDefault(1, 10, 5, 'limit must be an integer from 1 to 10'),
  tags
})

const QUERY_OR_TOPIC = 'pass `query` to search, or `topic` to read one topic page whole, not both'

/** `findKnowledge` arguments in a session that reads the Handbook (organization-handbook.md §5.3): a search by `query`, or one topic page by name. */
export const FIND_KNOWLEDGE_HANDBOOK_ARGS = z
  .object({
    query: optionalString('query').transform((query) => query?.trim() || undefined),
    topic: optionalString('topic')
      .transform((topic) => topic?.trim() || undefined)
      .refine((topic) => topic === undefined || topic.length <= 128, 'topic must be at most 128 characters'),
    limit: coercedIntWithDefault(1, 10, 5, 'limit must be an integer from 1 to 10'),
    tags
  })
  .refine((args) => (args.query === undefined) !== (args.topic === undefined), { message: QUERY_OR_TOPIC })

/** `listKnowledge` arguments — the query-less browse form of {@link FIND_KNOWLEDGE_ARGS}. */
export const LIST_KNOWLEDGE_ARGS = z.object({
  limit: coercedIntWithDefault(1, 20, 10, 'limit must be an integer from 1 to 20'),
  tags
})

/** `listOrgSkills` arguments: `query` present ⇒ filter, absent ⇒ list. */
export const LIST_ORG_SKILLS_ARGS = z.object({
  query: optionalString('query').transform((query) => query?.trim()),
  limit: coercedIntWithDefault(1, 50, 20, 'limit must be an integer from 1 to 50')
})

/** The organization-knowledge deps. All optional: a daemon whose CP does not advertise the
 *  feature carries no seam, and each tool then fails closed with its own message. */
export interface KnowledgeDeps {
  /** Owner-approved organization knowledge search; requester identity is bound
   * from the trusted session context. */
  findKnowledge?: (req: {
    requesterAgentId: string
    query: string
    limit: number
    maxBytes: number
    tags?: string[]
    withOutsiders?: boolean
  }) => Promise<KnowledgeSearchOk>
  /** Browse recent org knowledge (query-less); requester identity bound from the
   * trusted session context. */
  listKnowledge?: (req: {
    requesterAgentId: string
    limit: number
    maxBytes: number
    tags?: string[]
    withOutsiders?: boolean
  }) => Promise<KnowledgeSearchOk>
  /** The Handbook's reads (organization-handbook.md §5.3); `audience` answers undefined for a session that reads none, which keeps every answer as it is without them. */
  handbook?: {
    audience(ctx: SessionContext): Promise<HandbookAudience | undefined>
    /** Whether a search's lines carry their fact ids: only a Dream's Handbook pass, which names a fact to confirm or contradict it (§6.2). */
    factIds?(ctx: SessionContext): boolean
    search(req: HandbookSearchReq): Promise<HandbookSearchOk>
    topic(req: HandbookTopicReq): Promise<HandbookTopicOk>
  }
  /** Whether the session's conversation may hold people from outside the organization, which leaves People out; absent where the Control Plane cannot honour it. */
  outsiders?: (ctx: SessionContext) => Promise<boolean>
  /** List or search accepted org skills (metadata only); requester identity bound
   * from the trusted session context. `query` present ⇒ filter, absent ⇒ list. */
  orgSkills?: (req: { requesterAgentId: string; query?: string; limit: number }) => Promise<OrgSkillsOk>
  /** A turn's statement to the Handbook (organization-handbook.md §6.3); `on` answers false where the daemon writes none, and `suggestKnowledge` is then an error, never a success. */
  handbookStatement?: {
    on(): boolean
    state(ctx: SessionContext, input: HandbookStatementInput): Promise<HandbookStatementAnswer>
  }
}

export async function findKnowledge(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: KnowledgeDeps
): Promise<unknown> {
  if (!deps.findKnowledge) throw new Error('organization knowledge is not available in this session')
  const audience = await deps.handbook?.audience(ctx)
  if (audience !== undefined) return findWithHandbook(ctx, args, deps, audience)
  const { query, limit, tags } = parseArgs(FIND_KNOWLEDGE_ARGS, args)
  const result = await deps.findKnowledge({
    requesterAgentId: ctx.agentId,
    query,
    limit,
    maxBytes: 8192,
    ...(tags?.length ? { tags } : {}),
    ...((await deps.outsiders?.(ctx)) ? { withOutsiders: true } : {})
  })
  return { items: result.items }
}

/** `findKnowledge` where the session reads the Handbook: one topic page by name, or fact lines beside the documents a search finds today. */
async function findWithHandbook(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: KnowledgeDeps,
  audience: HandbookAudience
): Promise<unknown> {
  const { query, topic, limit, tags } = parseArgs(FIND_KNOWLEDGE_HANDBOOK_ARGS, args)
  if (topic !== undefined)
    return handbookTopicResult(topic, await deps.handbook!.topic({ agentId: ctx.agentId, audience, slug: topic }))
  const [documents, lines] = await Promise.all([
    (async () =>
      deps.findKnowledge!({
        requesterAgentId: ctx.agentId,
        query: query!,
        limit,
        maxBytes: 8192,
        ...(tags?.length ? { tags } : {}),
        ...((await deps.outsiders?.(ctx)) ? { withOutsiders: true } : {})
      }))(),
    // The documents are today's answer and stand without the lines; a line search that fails says so beside them.
    deps.handbook!.search({ agentId: ctx.agentId, audience, query: query!, limit }).catch(() => undefined)
  ])
  return {
    items: documents.items,
    lines: (lines?.lines ?? []).map((line) =>
      deps.handbook!.factIds?.(ctx) ? { factId: line.factId, ...handbookLineResult(line) } : handbookLineResult(line)
    ),
    ...(lines ? {} : { note: HANDBOOK_LINES_UNAVAILABLE })
  }
}

export async function listKnowledge(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: KnowledgeDeps
): Promise<unknown> {
  if (!deps.listKnowledge) throw new Error('organization knowledge is not available in this session')
  const { limit, tags } = parseArgs(LIST_KNOWLEDGE_ARGS, args)
  const result = await deps.listKnowledge({
    requesterAgentId: ctx.agentId,
    limit,
    maxBytes: 8192,
    ...(tags?.length ? { tags } : {}),
    ...((await deps.outsiders?.(ctx)) ? { withOutsiders: true } : {})
  })
  return { items: result.items }
}

export async function listOrgSkills(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: KnowledgeDeps
): Promise<unknown> {
  if (!deps.orgSkills) throw new Error('organization skills are not available in this session')
  const { query, limit } = parseArgs(LIST_ORG_SKILLS_ARGS, args)
  const result = await deps.orgSkills({
    requesterAgentId: ctx.agentId,
    ...(query ? { query } : {}),
    limit
  })
  return { items: result.items }
}

export async function suggestKnowledge(
  ctx: SessionContext,
  args: Record<string, unknown>,
  deps: KnowledgeDeps
): Promise<unknown> {
  if (!deps.handbookStatement?.on())
    throw new Error('suggesting organization knowledge is not available in this session')
  return await deps.handbookStatement.state(ctx, parseArgs(HANDBOOK_STATEMENT_ARGS, args))
}
