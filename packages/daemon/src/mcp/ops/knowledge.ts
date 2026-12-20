import { z } from 'zod'
import type { SessionContext } from './context.js'
import {
  coercedIntWithDefault,
  optionalPositiveInt,
  optionalString,
  parseArgs,
  requiredString,
  requiredStringAllowEmpty
} from './args.js'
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

const SUGGESTION_TAG = 'tags must be an array of up to 16 strings of 1 to 64 characters'

/** `suggestKnowledge` arguments (organization-knowledge.md §16.1): `id` and `revision` together revise an entry. */
export const SUGGEST_KNOWLEDGE_ARGS = z
  .object({
    title: requiredString('title')
      .transform((title) => title.trim())
      .refine((title) => title.length > 0 && title.length <= 128, 'title must be 1 to 128 characters'),
    content: requiredStringAllowEmpty('content').refine(
      (content) => content.trim().length > 0 && Buffer.byteLength(content) <= 262_144,
      'content must be non-blank Markdown of at most 256 KiB'
    ),
    summary: optionalString('summary')
      .transform((summary) => summary?.trim() || undefined)
      .refine((summary) => summary === undefined || summary.length <= 1024, 'summary must be at most 1024 characters'),
    tags: z
      .array(z.string(SUGGESTION_TAG), SUGGESTION_TAG)
      .optional()
      .transform((list) => [...new Set((list ?? []).map((tag) => tag.trim()).filter(Boolean))])
      .refine((list) => list.length <= 16 && list.every((tag) => tag.length <= 64), SUGGESTION_TAG),
    id: optionalString('id').refine(
      (id) => id === undefined || z.uuid().safeParse(id).success,
      'id must be an entry id findKnowledge returned'
    ),
    revision: optionalPositiveInt('revision')
  })
  .refine((args) => (args.id === undefined) === (args.revision === undefined), {
    message: 'to revise an entry, pass both id and revision as findKnowledge returned them; for a new entry, neither'
  })

/** A suggestion as the tool hands it to the daemon, which judges the turn and stages it. */
export type KnowledgeSuggestionInput = Omit<z.output<typeof SUGGEST_KNOWLEDGE_ARGS>, 'id' | 'revision'> & {
  target?: { id: string; revision: number }
}

/** At most this many of an agent's own suggestions wait for review at once (§16.1). */
export const MAX_PENDING_KNOWLEDGE_SUGGESTIONS = 50

/** Why a turn may not suggest (§16.1); each says what the agent may do instead. */
export const SUGGEST_KNOWLEDGE_REFUSALS = {
  check: 'Not suggested: a follow-up check only reads. Mention it in your report instead.',
  nobody:
    "Not suggested: no person is behind this turn (a schedule that records no one, a hook, a task's report or another agent's message). Keep the note in this conversation's memory instead.",
  external:
    "Not suggested: this conversation includes people from outside the organization, so nothing from it becomes knowledge. Keep the note in this conversation's memory instead.",
  person:
    'Not suggested: only a turn a person started may suggest knowledge from this conversation. Ask the person whether to share it, and suggest it on their turn if they say so.',
  cap: `Not suggested: you already have ${MAX_PENDING_KNOWLEDGE_SUGGESTIONS} suggestions waiting for an owner's review. Suggest more once an owner has reviewed them.`
} as const

/** What the agent is told at once: whether the suggestion waits for an owner's review or is published without one (§16.2). */
export interface KnowledgeSuggestionAnswer {
  status: 'pending_review' | 'publishing_without_review'
  message: string
}

/** The answer for each, by the agent's switch. */
export const SUGGEST_KNOWLEDGE_ANSWERS = {
  review: { status: 'pending_review', message: 'Suggested. It is published once an owner accepts it.' },
  automatic: {
    status: 'publishing_without_review',
    message:
      'Suggested. An owner lets you publish without review, so it is published shortly and every member can read it in the Library. A revision of an entry someone else wrote still waits for an owner.'
  }
} as const satisfies Record<string, KnowledgeSuggestionAnswer>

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
  /** Stage a suggestion from this turn, or reject with why the turn may not; resolves to whether it waits for review. */
  suggestKnowledge?: (ctx: SessionContext, input: KnowledgeSuggestionInput) => Promise<KnowledgeSuggestionAnswer>
  /** A turn's statement to the Handbook (organization-handbook.md §6.3); `on` answers false where the daemon writes none, which keeps `suggestKnowledge` as it is. */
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
  if (deps.handbookStatement?.on())
    return await deps.handbookStatement.state(ctx, parseArgs(HANDBOOK_STATEMENT_ARGS, args))
  if (!deps.suggestKnowledge) throw new Error('suggesting organization knowledge is not available in this session')
  const { id, revision, ...suggestion } = parseArgs(SUGGEST_KNOWLEDGE_ARGS, args)
  const target = id !== undefined && revision !== undefined ? { id, revision } : undefined
  return await deps.suggestKnowledge(ctx, { ...suggestion, ...(target ? { target } : {}) })
}
