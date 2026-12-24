import { z } from 'zod'

/** Handbook read wire contracts (organization-handbook.md §5, §8). */

/** Both sides read the Handbook: the topic map, a topic page by name, and line search. Each of those three frames is sent only when the peer advertises it. */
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
    total: z.number().int().nonnegative(),
    /** The organization's learning switch, said for a withheld map too; a session is offered the write tool only while it is on. */
    learning: z.boolean().optional()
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

/** Handbook write wire contracts (organization-handbook.md §6, §8). */

/** The Control Plane takes observations and evidence and serves the pool and outcomes; advertised apart from `handbook-v1`, whose reads may ship a release earlier. */
export const HANDBOOK_WRITE_FEATURE = 'handbook-write-v1'
/** The Control Plane counts a Dream's mined session as an observation with no message (§6.4, phase 6); a daemon cites sessions only toward one that advertises it. */
export const HANDBOOK_SESSION_EVIDENCE_FEATURE = 'handbook-sessions-v1'

/** An observation's sentence, in bytes (§6.2). */
export const HANDBOOK_OBSERVATION_MAX_BYTES = 400
/** A fact line's source, in bytes. */
export const HANDBOOK_FACT_SOURCE_MAX_BYTES = 200
/** The one line the map shows for a topic, in bytes. */
export const HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES = 200
/** Items in one `handbook/observe`. */
export const HANDBOOK_OBSERVE_MAX_ITEMS = 50
/** Sessions or messages one item may rest on. */
export const HANDBOOK_EVIDENCE_MAX_PER_ITEM = 8
/** Pending observations in one `handbook/pool/ok`. */
export const HANDBOOK_POOL_MAX_ITEMS = 100
/** Statuses in one `handbook/outcomes/ok`. */
export const HANDBOOK_OUTCOMES_MAX_ITEMS = 200

const bytes = (text: string) => new TextEncoder().encode(text).byteLength
/** One line of text with nothing a terminal or a parser would act on, inside a byte limit. */
const oneLine = (maxBytes: number) =>
  z
    .string()
    .min(1)
    .refine((text) => !/[\u0000-\u001f\u007f\u2028\u2029]/.test(text), 'must be one line without control characters')
    .refine((text) => text === text.trim(), 'must not start or end with a space')
    .refine((text) => bytes(text) <= maxBytes, `must be at most ${maxBytes} bytes`)

/** One sentence, never a file or a script (§6.4). */
export const HandbookObservationText = oneLine(HANDBOOK_OBSERVATION_MAX_BYTES)
/** A fact's source as its line shows it: a channel, a repository path, a title in quotes, `self`, or a web address (§4.4). */
export const HandbookFactSource = oneLine(HANDBOOK_FACT_SOURCE_MAX_BYTES).refine(
  (text) => /^"[^"]+"$/.test(text) || !/[()"]/.test(text),
  'must be a title in quotes, or hold no parenthesis and no quote'
)
export const HandbookTopicDescription = oneLine(HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES)
/** What a new topic page may be called: letters and digits joined by single hyphens, at most 64 characters. */
export const HANDBOOK_NEW_TOPIC_NAME = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u
export const HANDBOOK_NEW_TOPIC_NAME_MAX = 64
/** The topic an observation names: an existing page by its name, or a new one, which must fit `HANDBOOK_NEW_TOPIC_NAME`. */
export const HandbookObservedTopic = oneLine(128)
const HandbookFactDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
/** The daemon's opaque reference to one platform message; the Control Plane counts references and never holds a body (§6.2). */
export const HandbookMessageRef = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/)
const HandbookSessionId = z.string().min(1).max(256)
/** An item's name inside its batch, echoed in the reply. */
const HandbookItemKey = z.string().min(1).max(64)

/** What a citation supports: a verified witness, the agent's own person's private share, or a mined session observed with no message named (§6.4). */
export const HandbookEvidenceClass = z.enum(['witness', 'private-share', 'observed'])
export type HandbookEvidenceClass = z.infer<typeof HandbookEvidenceClass>

/** One session or message an item rests on; the session is the daemon's outward id, which the Control Plane checks against its own row. */
export const HandbookEvidenceRef = z
  .object({ sessionId: HandbookSessionId, messageRef: HandbookMessageRef.optional(), class: HandbookEvidenceClass })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.class === 'observed') !== (value.messageRef === undefined))
      ctx.addIssue({ code: 'custom', message: 'an `observed` session names no message; any other class names one' })
  })
export type HandbookEvidenceRef = z.infer<typeof HandbookEvidenceRef>

const evidenceList = (min: number) => z.array(HandbookEvidenceRef).min(min).max(HANDBOOK_EVIDENCE_MAX_PER_ITEM)

/** A new statement; `replaces` names the fact it would correct (§6.2, §6.5). */
export const HandbookObserveItem = z
  .object({
    kind: z.literal('observe'),
    key: HandbookItemKey,
    text: HandbookObservationText,
    topic: HandbookObservedTopic,
    /** Needed when the topic is new: the line the map will show. */
    topicDescription: HandbookTopicDescription.optional(),
    source: HandbookFactSource,
    /** The day the line carries; the Control Plane's own day when unsaid. */
    date: HandbookFactDate.optional(),
    evidence: evidenceList(0),
    replaces: z.string().uuid().optional()
  })
  .strict()
export type HandbookObserveItem = z.infer<typeof HandbookObserveItem>

/** A pool observation or a fact says the same thing (§6.2). */
export const HandbookConfirmItem = z
  .object({
    kind: z.literal('confirm'),
    key: HandbookItemKey,
    observationId: z.string().uuid().optional(),
    factId: z.string().uuid().optional(),
    evidence: evidenceList(1)
  })
  .strict()
  .superRefine((value, ctx) => {
    if ((value.observationId === undefined) === (value.factId === undefined))
      ctx.addIssue({ code: 'custom', message: 'name exactly one of observationId and factId' })
  })
export type HandbookConfirmItem = z.infer<typeof HandbookConfirmItem>

/** A fact on a topic page is wrong; the corrected sentence is counted as its own observation (§6.4, §6.5). */
export const HandbookContradictItem = z
  .object({
    kind: z.literal('contradict'),
    key: HandbookItemKey,
    factId: z.string().uuid(),
    evidence: evidenceList(1),
    correction: z
      .object({ text: HandbookObservationText, source: HandbookFactSource, date: HandbookFactDate.optional() })
      .strict()
      .optional()
  })
  .strict()
export type HandbookContradictItem = z.infer<typeof HandbookContradictItem>

export const HandbookObservationItem = z.union([HandbookObserveItem, HandbookConfirmItem, HandbookContradictItem])
export type HandbookObservationItem = z.infer<typeof HandbookObservationItem>

/** Who started a live turn, as its daemon knows it (§6.3). */
export const HandbookTurnStarter = z.enum([
  'person',
  // A scheduled run that reads as a person.
  'schedule-person',
  // A schedule that records no person.
  'schedule',
  'hook',
  'task-report',
  'agent',
  'follow-up'
])
export type HandbookTurnStarter = z.infer<typeof HandbookTurnStarter>

/** Where a live turn runs: the place's audience as the daemon's provenance names it, a code host's session, or no conversation at all (§6.3). */
export const HandbookTurnPlace = z.enum(['members', 'private', 'unconfirmed', 'external', 'code-host', 'none'])
export type HandbookTurnPlace = z.infer<typeof HandbookTurnPlace>

/** The live turn a `suggestKnowledge` call was made on; its evidence is the message that started it, never one the item names. */
export const HandbookTurn = z
  .object({
    sessionId: HandbookSessionId,
    starter: HandbookTurnStarter,
    place: HandbookTurnPlace,
    /** The person's message that started the turn, once the daemon verified it. */
    messageRef: HandbookMessageRef.optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.starter === 'person' && value.messageRef === undefined)
      ctx.addIssue({ code: 'custom', message: "a person's turn names the message that started it" })
  })
export type HandbookTurn = z.infer<typeof HandbookTurn>

/** D→C: a batch from a Dream's Handbook pass, or, with `turn`, from one live turn. */
export const HandbookObserveReq = z
  .object({
    agentId: z.string().uuid(),
    turn: HandbookTurn.optional(),
    items: z.array(HandbookObservationItem).min(1).max(HANDBOOK_OBSERVE_MAX_ITEMS)
  })
  .strict()
  .superRefine((value, ctx) => {
    const keys = new Set(value.items.map((item) => item.key))
    if (keys.size !== value.items.length) ctx.addIssue({ code: 'custom', message: 'item keys must differ' })
    for (const item of value.items) {
      // A turn states or shares a sentence on its own message; a Dream's `observe` rests on at least one cited session (§6.2).
      if (value.turn && (item.kind !== 'observe' || item.evidence.length > 0))
        ctx.addIssue({ code: 'custom', message: 'a turn submits `observe` items that cite nothing' })
      if (!value.turn && item.kind === 'observe' && item.evidence.length === 0)
        ctx.addIssue({ code: 'custom', message: 'an `observe` cites at least one session' })
    }
  })
export type HandbookObserveReq = z.infer<typeof HandbookObserveReq>

/** What became of an item: a fact now, waiting in the pool, evidence taken on a fact, or nothing. */
export const HandbookObserveOutcome = z.enum(['effective', 'pending', 'recorded', 'refused'])
export type HandbookObserveOutcome = z.infer<typeof HandbookObserveOutcome>

/** Why an item was refused, or what a pending one waits for. */
export const HandbookObserveReason = z.enum([
  // Refused.
  'learning_off',
  'turn_outsiders',
  'turn_code_host',
  'turn_no_person',
  'turn_follow_up',
  'unknown_session',
  'no_witness',
  'bad_shape',
  'topic_description_required',
  'topic_not_readable',
  'not_found',
  'core_entry',
  'gone',
  'pool_full',
  // Pending.
  'needs_evidence',
  'daily_limit',
  'needs_person',
  'topic_full'
])
export type HandbookObserveReason = z.infer<typeof HandbookObserveReason>

/** One item's outcome; `target` is the fact a `confirm` or `contradict` named, as the item left it. */
export const HandbookObserveResult = z
  .object({
    key: HandbookItemKey,
    outcome: HandbookObserveOutcome,
    reason: HandbookObserveReason.optional(),
    /** The observation the item made or reached, or the replacement a `contradict` proposed. */
    observationId: z.string().uuid().optional(),
    /** The fact that observation became. */
    factId: z.string().uuid().optional(),
    target: z.object({ factId: z.string().uuid(), status: HandbookFactStatus }).strict().optional(),
    /** Pieces of evidence this item added to the count. */
    counted: z.number().int().nonnegative()
  })
  .strict()
export type HandbookObserveResult = z.infer<typeof HandbookObserveResult>

/** C→D: each item's outcome, in the request's order; `learning: false` says the organization's switch is off and nothing was taken. */
export const HandbookObserveOk = z
  .object({ learning: z.boolean(), items: z.array(HandbookObserveResult).max(HANDBOOK_OBSERVE_MAX_ITEMS) })
  .strict()
export type HandbookObserveOk = z.infer<typeof HandbookObserveOk>

/** D→C: the pending observations an agent's Handbook pass may see, by topic or by words. */
export const HandbookPoolReq = z
  .object({
    agentId: z.string().uuid(),
    topics: z.array(HandbookObservedTopic).min(1).max(50).optional(),
    query: z.string().trim().min(1).max(400).optional(),
    limit: z.number().int().min(1).max(HANDBOOK_POOL_MAX_ITEMS).default(50)
  })
  .strict()
export type HandbookPoolReq = z.infer<typeof HandbookPoolReq>

export const HandbookObservationOrigin = z.enum(['dream', 'stated', 'private-share', 'lead', 'import'])
export type HandbookObservationOrigin = z.infer<typeof HandbookObservationOrigin>

/** One pending observation as the pool serves it to one agent (§8). */
export const HandbookPoolItem = z
  .object({
    id: z.string().uuid(),
    text: z.string().max(4096),
    topic: z.string().max(128),
    topicDescription: z.string().max(1024).nullable(),
    /** No topic page has this name yet. */
    newTopic: z.boolean(),
    source: z.string().max(1024),
    date: HandbookFactDate,
    origin: HandbookObservationOrigin,
    /** The asking agent submitted it. */
    own: z.boolean(),
    /** The fact it would correct. */
    replaces: z.string().uuid().nullable(),
    /** Observations behind it that are neither a private share nor a lead; named for the witnesses it counted before phase 6. */
    witnesses: z.number().int().nonnegative(),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime()
  })
  .strict()
export type HandbookPoolItem = z.infer<typeof HandbookPoolItem>

/** C→D: the entries served, oldest first; empty with `learning: false` while the organization's switch is off. */
export const HandbookPoolOk = z
  .object({ learning: z.boolean(), observations: z.array(HandbookPoolItem).max(HANDBOOK_POOL_MAX_ITEMS) })
  .strict()
export type HandbookPoolOk = z.infer<typeof HandbookPoolOk>

/** D→C: what changed for an agent's own observations since a cursor the daemon holds. */
export const HandbookOutcomesReq = z
  .object({
    agentId: z.string().uuid(),
    cursor: z.string().min(1).max(128).optional(),
    limit: z.number().int().min(1).max(HANDBOOK_OUTCOMES_MAX_ITEMS).default(100)
  })
  .strict()
export type HandbookOutcomesReq = z.infer<typeof HandbookOutcomesReq>

/** An observation's status and nothing else: no sentence, corrected or not, travels here (§4.3). */
export const HandbookOutcomeStatus = z.enum(['pending', 'effective', 'disputed', 'retired', 'expired'])
export type HandbookOutcomeStatus = z.infer<typeof HandbookOutcomeStatus>

export const HandbookOutcome = z
  .object({
    observationId: z.string().uuid(),
    factId: z.string().uuid().nullable(),
    topic: z.string().max(128),
    status: HandbookOutcomeStatus
  })
  .strict()
export type HandbookOutcome = z.infer<typeof HandbookOutcome>

/** C→D: the changes after the cursor, oldest first; `cursor` is the one to send next and is null only when there has never been an item. */
export const HandbookOutcomesOk = z
  .object({
    items: z.array(HandbookOutcome).max(HANDBOOK_OUTCOMES_MAX_ITEMS),
    cursor: z.string().min(1).max(128).nullable(),
    more: z.boolean()
  })
  .strict()
export type HandbookOutcomesOk = z.infer<typeof HandbookOutcomesOk>
