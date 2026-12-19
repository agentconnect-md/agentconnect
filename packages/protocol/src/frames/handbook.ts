import { z } from 'zod'

/** Handbook read wire contracts (organization-handbook.md §5, §8). */

/** Both sides read the Handbook: the topic map, a topic page by name, and line search. Every `handbook/*` frame is sent only when the peer advertises it. */
export const HANDBOOK_FEATURE = 'handbook-v1'

/** The topic map's standing-context budget (§5.1). */
export const HANDBOOK_MAP_MAX_BYTES = 4 * 1024
/** A topic page's size cap (§4.4). */
export const HANDBOOK_TOPIC_MAX_BYTES = 16 * 1024

/** A conversation's audience as its daemon knows it; `unknown` is served as `outsiders` (§5.1). */
export const HandbookAudience = z.enum(['members', 'outsiders', 'unknown'])
export type HandbookAudience = z.infer<typeof HandbookAudience>

/** A topic page's name, unique in its organization. */
export const HandbookTopicSlug = z.string().min(1).max(128)

/** A fact's state; a retired fact is never sent to an agent. */
export const HandbookFactStatus = z.enum(['active', 'disputed', 'stale', 'retired'])
export type HandbookFactStatus = z.infer<typeof HandbookFactStatus>

/** D→C: the topic map rendered for one agent. */
export const HandbookMapReq = z.object({ agentId: z.string().uuid(), audience: HandbookAudience }).strict()
export type HandbookMapReq = z.infer<typeof HandbookMapReq>

/** C→D: the map's text, whole lines within the budget; empty when withheld or when the agent reads no topic. */
export const HandbookMapOk = z
  .object({
    withheld: z.boolean(),
    text: z.string().max(HANDBOOK_MAP_MAX_BYTES),
    /** Topics with a line in `text`. */
    shown: z.number().int().nonnegative(),
    /** Topics the agent may read. */
    total: z.number().int().nonnegative()
  })
  .strict()
export type HandbookMapOk = z.infer<typeof HandbookMapOk>

/** D→C: one topic page, whole, by name; a read that returns the page is counted for the agent. */
export const HandbookTopicReq = z
  .object({ agentId: z.string().uuid(), audience: HandbookAudience, slug: HandbookTopicSlug })
  .strict()
export type HandbookTopicReq = z.infer<typeof HandbookTopicReq>

export const HandbookTopicPage = z
  .object({
    id: z.string().uuid(),
    slug: HandbookTopicSlug,
    title: z.string(),
    description: z.string().nullable(),
    revision: z.number().int().positive(),
    updatedAt: z.string().datetime(),
    content: z.string().max(HANDBOOK_TOPIC_MAX_BYTES)
  })
  .strict()
export type HandbookTopicPage = z.infer<typeof HandbookTopicPage>

/** C→D: the page, or why there is none: `withheld` for the audience, `not_found` for a name the agent does not read. */
export const HandbookTopicOk = z
  .object({ status: z.enum(['ok', 'not_found', 'withheld']), page: HandbookTopicPage.optional() })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.status === 'ok') !== (value.page !== undefined))
      ctx.addIssue({ code: 'custom', message: 'page must be present exactly when status is ok' })
  })
export type HandbookTopicOk = z.infer<typeof HandbookTopicOk>

/** D→C: fact lines that answer a query, across the core entries and topic pages the agent reads. */
export const HandbookSearchReq = z
  .object({
    agentId: z.string().uuid(),
    audience: HandbookAudience,
    query: z.string().trim().min(1).max(4096),
    limit: z.number().int().min(1).max(20).default(8)
  })
  .strict()
export type HandbookSearchReq = z.infer<typeof HandbookSearchReq>

/** One matching line with its page; `slug` is set on a topic page, `section` is the heading the line stands under. */
export const HandbookSearchLine = z
  .object({
    factId: z.string().uuid(),
    pageId: z.string().uuid(),
    kind: z.enum(['organization', 'channels', 'people', 'topic']),
    title: z.string(),
    slug: HandbookTopicSlug.nullable(),
    section: z.string().max(512).nullable(),
    text: z.string().max(4096),
    source: z.string().max(1024),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    status: z.enum(['active', 'disputed', 'stale'])
  })
  .strict()
export type HandbookSearchLine = z.infer<typeof HandbookSearchLine>

/** C→D: the matching lines, best first. */
export const HandbookSearchOk = z.object({ lines: z.array(HandbookSearchLine).max(20) }).strict()
export type HandbookSearchOk = z.infer<typeof HandbookSearchOk>
