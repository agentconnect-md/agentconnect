// The Handbook's write side (organization-handbook.md §6.3–§6.5, §7, §8): the learning switch, the observation pool, evidence, promotion to a topic page, and the outcome feed.
import { randomUUID } from 'node:crypto'
import type { HandbookFact, HandbookObservation } from '../../generated/prisma/client.js'
import { Prisma } from '../../generated/prisma/client.js'
import type { OrgId } from '../../domain/ids.js'
import { factKey, TOPIC_PAGE_MAX_BYTES } from '../../organization-knowledge/handbook-facts.js'
import { handbookPageReadable } from '../../organization-knowledge/handbook-map.js'
import {
  appendFactLine,
  factLineReadsBack,
  markLinesDisputed,
  newTopicContent,
  newTopicNameOk,
  normalizeTopicName,
  removeLines,
  renderFactLine,
  topicTitleOf
} from '../../organization-knowledge/handbook-page-text.js'
import {
  againstVerdict,
  HANDBOOK_DAILY_FACT_LIMIT,
  HANDBOOK_DAILY_WINDOW_MS,
  HANDBOOK_EVIDENCE_NEEDED,
  HANDBOOK_POOL_MAX_PENDING_PER_AGENT,
  isShared,
  isStated,
  observationExpiry,
  poolServes,
  ruleMet,
  type EvidenceClass,
  type EvidencePiece
} from '../../organization-knowledge/handbook-rule.js'
import type {
  HandbookCountedEvidence,
  HandbookEvidenceCounts,
  HandbookFactStatus,
  HandbookLearning,
  HandbookNewObservation,
  HandbookObservationOrigin,
  HandbookObservationStatus,
  HandbookOutcomeRow,
  HandbookPoolEntry,
  HandbookPoolRepo,
  HandbookSessionFacts,
  HandbookSubmission,
  HandbookSubmitReason,
  HandbookSubmitResult
} from '../ports.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { indexPageFacts, PgHandbookRepo } from './handbook.repo.js'

type Tx = Prisma.TransactionClient

/** A page moved under the write; the item is applied again from the start. */
class RetrySubmission extends Error {}

const SUBMIT_ATTEMPTS = 3
const SUBMIT_TIMEOUT_MS = 15_000
const day = (at: Date) => at.toISOString().slice(0, 10)
const asDate = (date: string) => new Date(`${date}T00:00:00Z`)
// The prisma enums spell `private-share` as `private_share`.
const dbClass = (value: EvidenceClass) => (value === 'private-share' ? ('private_share' as const) : value)
const wireClass = (value: string) => (value === 'private_share' ? 'private-share' : value) as EvidenceClass
const dbOrigin = (value: HandbookObservationOrigin) => (value === 'private-share' ? ('private_share' as const) : value)
const TOUCH = Prisma.sql`((pg_current_xact_id())::text)::bigint`

const refused = (reason: HandbookSubmitReason, counted = 0): HandbookSubmitResult => ({
  outcome: 'refused',
  reason,
  counted
})

export async function advisory(tx: Tx, key: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL AS "locked"`)
}

/** Serializes every write-side decision about one topic of one organization, the page's creation included. */
export const lockTopic = (tx: Tx, orgId: OrgId, topic: string) => advisory(tx, `handbook-topic:${orgId}:${topic}`)

async function learningOn(tx: Tx, orgId: OrgId): Promise<boolean> {
  const org = await tx.org.findUnique({ where: { id: orgId }, select: { handbookLearning: true } })
  return org?.handbookLearning === true
}

export interface TopicPage {
  id: string
  kind: 'topic'
  slug: string
  title: string
  visibility: 'all' | 'selected'
  readers: string[]
  archivedAt: Date | null
  currentRevision: number
  content: string
}

/** A topic page by name, archived or not, with the text of the revision its row names. */
export async function topicPage(
  tx: Tx,
  orgId: OrgId,
  where: { slug: string } | { id: string }
): Promise<TopicPage | null> {
  const page = await tx.organizationKnowledge.findFirst({ where: { orgId, kind: 'topic', ...where } })
  if (!page || page.slug === null) return null
  const revision = await tx.organizationKnowledgeRevision.findUnique({
    where: { knowledgeId_revision: { knowledgeId: page.id, revision: page.currentRevision } },
    select: { content: true }
  })
  if (!revision) return null
  return {
    id: page.id,
    kind: 'topic',
    slug: page.slug,
    title: page.title,
    visibility: page.visibility,
    readers: page.readers,
    archivedAt: page.archivedAt,
    currentRevision: page.currentRevision,
    content: revision.content
  }
}

/** One observation with its row lock taken, so the sweep's expiry and a decision on the row cannot cross. */
async function lockObservation(tx: Tx, where: Prisma.Sql): Promise<HandbookObservation | null> {
  const [row] = await tx.$queryRaw<Array<{ id: string }>>(
    Prisma.sql`SELECT "id" FROM "handbook_observation" WHERE ${where} LIMIT 1 FOR UPDATE`
  )
  return row ? tx.handbookObservation.findUnique({ where: { id: row.id } }) : null
}

/** Delete one pending observation's sentence and evidence once it is past its expiry, as the sweep does (§6.4). */
async function expireOne(tx: Tx, id: string): Promise<void> {
  await tx.handbookEvidence.deleteMany({ where: { observationId: id } })
  await tx.$executeRaw(Prisma.sql`
    UPDATE "handbook_observation"
    SET "status" = 'expired', "text" = '', "key" = '', "source" = '', "topicDescription" = NULL, "changeTx" = ${TOUCH}
    WHERE "id" = ${id}::uuid AND "status" = 'pending'`)
}

const expired = (observation: HandbookObservation, now: Date) => observation.expiresAt.getTime() <= now.getTime()

type Reader = HandbookSubmission['reader']
const reads = (page: TopicPage, reader: Reader) =>
  page.archivedAt === null && handbookPageReadable(page, reader, 'members')

async function addEvidence(
  tx: Tx,
  orgId: OrgId,
  target: { observationId: string } | { factId: string },
  side: 'for' | 'against',
  agentId: string,
  pieces: readonly HandbookCountedEvidence[],
  now: Date
): Promise<number> {
  if (pieces.length === 0) return 0
  // One piece per target, side, agent and conversation: a duplicate is skipped by the partial unique index and counts nothing.
  const added = await tx.handbookEvidence.createMany({
    data: pieces.map((piece) => ({
      id: randomUUID(),
      orgId,
      ...target,
      side,
      class: dbClass(piece.class),
      agentId,
      at: now,
      sessionId: piece.sessionId,
      messageRef: piece.messageRef ?? null,
      conversation: piece.conversation
    })),
    skipDuplicates: true
  })
  // A person's statement takes over the weaker piece its conversation already holds, so it still takes effect; it counts nothing new.
  for (const piece of pieces.filter(isStated))
    await tx.handbookEvidence.updateMany({
      where: { ...target, side, agentId, conversation: piece.conversation, class: { not: 'stated' } },
      data: { class: 'stated', sessionId: piece.sessionId, messageRef: piece.messageRef ?? null }
    })
  return added.count
}

/** How many pieces of each class one change rested on, for Recent changes (§9.1). */
function countsOf(pieces: readonly Pick<EvidencePiece, 'class'>[]): HandbookEvidenceCounts {
  const count = (value: EvidenceClass) => pieces.filter((piece) => piece.class === value).length
  return {
    stated: count('stated'),
    witness: count('witness'),
    privateShare: count('private-share'),
    observed: count('observed'),
    lead: count('lead')
  }
}

async function evidenceOf(tx: Tx, where: Prisma.HandbookEvidenceWhereInput): Promise<EvidencePiece[]> {
  const rows = await tx.handbookEvidence.findMany({ where, select: { class: true, agentId: true, conversation: true } })
  return rows.map((row) => ({ class: wireClass(row.class), agentId: row.agentId, conversation: row.conversation }))
}

/** Write a topic page's next revision, or its first, as a promotion nobody reviewed; the fact index follows in the same transaction. */
async function writePage(
  tx: Tx,
  orgId: OrgId,
  page: TopicPage | { slug: string; title: string; description: string },
  content: string,
  agentId: string,
  sessionIds: readonly string[],
  evidence: HandbookEvidenceCounts,
  now: Date
): Promise<{ id: string; currentRevision: number }> {
  const existing = 'id' in page
  const written = await new PgHandbookRepo(tx).putTopicPage(
    orgId,
    {
      slug: page.slug,
      title: page.title,
      content,
      publication: 'automatic',
      change: { evidence },
      ...(existing ? { expectedRevision: page.currentRevision } : { description: page.description })
    },
    { source: 'promotion', sourceAgentId: agentId, sourceSessionIds: [...new Set(sessionIds)] },
    now
  )
  if (!written) throw new RetrySubmission()
  return { id: written.id, currentRevision: written.currentRevision }
}

/** The lines a fact stands on in its page's current revision; the index is brought up first when a replica that predates it wrote that revision. */
export async function linesOf(tx: Tx, page: TopicPage, factId: string, now: Date): Promise<number[]> {
  const read = () =>
    tx.handbookFactLocation.findMany({
      where: { factId, revision: page.currentRevision },
      select: { line: true },
      orderBy: { line: 'asc' }
    })
  let lines = await read()
  if (lines.length === 0) {
    await indexPageFacts(tx, page.id, now)
    lines = await read()
  }
  return lines.map((row) => row.line)
}

/** Apply the evidence against a fact (§6.5): mark its line disputed, or retire it when the rule is met and no person protects it. */
async function applyAgainst(
  tx: Tx,
  orgId: OrgId,
  factId: string,
  agentId: string,
  now: Date
): Promise<HandbookFactStatus> {
  const fact = await tx.handbookFact.findUniqueOrThrow({ where: { id: factId } })
  const pieces = await evidenceOf(tx, { factId, side: 'against', settledAt: null })
  const verdict = againstVerdict(fact, pieces)
  if (verdict === 'none') return fact.status
  const page = await topicPage(tx, orgId, { id: fact.pageId })
  if (!page) return fact.status
  const lines = await linesOf(tx, page, factId, now)
  const content = verdict === 'retire' ? removeLines(page.content, lines) : markLinesDisputed(page.content, lines)
  if (lines.length === 0 || content === page.content) return fact.status
  const sessions = await tx.handbookEvidence.findMany({
    where: { factId, side: 'against', settledAt: null },
    select: { sessionId: true }
  })
  await writePage(
    tx,
    orgId,
    page,
    content,
    agentId,
    sessions.flatMap((row) => (row.sessionId ? [row.sessionId] : [])),
    countsOf(pieces),
    now
  )
  if (verdict === 'dispute') return 'disputed'
  // The evidence is spent on this retirement, and the observations the fact came from are refuted.
  await tx.handbookEvidence.updateMany({
    where: { factId, side: 'against', settledAt: null },
    data: { settledAt: now }
  })
  await tx.$executeRaw(Prisma.sql`
    UPDATE "handbook_observation" SET "status" = 'refuted', "changeTx" = ${TOUCH}
    WHERE "factId" = ${factId}::uuid AND "status" = 'effective'`)
  return 'retired'
}

/** Make an observation the record of a fact: its status, its evidence behind the fact, and the fact's confirmation time. */
async function link(tx: Tx, observationId: string, factId: string, now: Date): Promise<void> {
  await tx.$executeRaw(Prisma.sql`
    UPDATE "handbook_observation"
    SET "status" = 'effective', "factId" = ${factId}::uuid, "effectiveAt" = ${now}, "changeTx" = ${TOUCH}
    WHERE "id" = ${observationId}::uuid`)
  // An agent's observation in a conversation already behind the fact is not put behind it twice.
  await tx.$executeRaw(Prisma.sql`
    UPDATE "handbook_evidence" e SET "factId" = ${factId}::uuid
    WHERE e."observationId" = ${observationId}::uuid AND e."side" = 'for' AND e."factId" IS NULL
      AND (e."conversation" IS NULL OR NOT EXISTS (
        SELECT 1 FROM "handbook_evidence" x
        WHERE x."factId" = ${factId}::uuid AND x."side" = 'for' AND x."agentId" = e."agentId"
          AND x."conversation" = e."conversation"))`)
  await tx.handbookFact.update({ where: { id: factId }, data: { lastConfirmedAt: now } })
}

type Considered = { outcome: 'effective'; factId: string } | { outcome: 'pending'; reason: HandbookSubmitReason }

/** Apply §6.4's rule to one pending observation under its topic's lock, and promote it when the rule is met and no limit holds it. */
async function consider(tx: Tx, orgId: OrgId, observation: HandbookObservation, now: Date): Promise<Considered> {
  await tx.handbookObservation.update({ where: { id: observation.id }, data: { consideredAt: now } })
  const evidence = await tx.handbookEvidence.findMany({
    where: { observationId: observation.id, side: 'for' },
    select: { class: true, agentId: true, conversation: true, sessionId: true }
  })
  const pieces = evidence.map((row) => ({
    class: wireClass(row.class),
    agentId: row.agentId,
    conversation: row.conversation
  }))
  if (!ruleMet(pieces)) return { outcome: 'pending', reason: 'needs_evidence' }
  const page = await topicPage(tx, orgId, { slug: observation.topic })
  if (page) {
    if (page.archivedAt) return { outcome: 'pending', reason: 'needs_person' }
    const same = await tx.handbookFact.findMany({ where: { pageId: page.id, key: observation.key } })
    const live = same.find((fact) => fact.status !== 'retired')
    if (live) {
      await link(tx, observation.id, live.id, now)
      return { outcome: 'effective', factId: live.id }
    }
    // A fact a person retired is not added back by automation (§7): the observation waits.
    if (same.some((fact) => fact.retiredBy?.startsWith('user:'))) return { outcome: 'pending', reason: 'needs_person' }
  } else if (!observation.topicDescription || !newTopicNameOk(observation.topic)) {
    return { outcome: 'pending', reason: 'needs_person' }
  }
  // The limit is counted under the agent's own lock, so two topics cannot both take its last place.
  await advisory(tx, `handbook-daily:${observation.sourceAgentId}`)
  const made = await tx.handbookObservation.count({
    where: {
      sourceAgentId: observation.sourceAgentId,
      effectiveAt: { gte: new Date(now.getTime() - HANDBOOK_DAILY_WINDOW_MS) }
    }
  })
  if (made >= HANDBOOK_DAILY_FACT_LIMIT) return { outcome: 'pending', reason: 'daily_limit' }
  const title = page?.title ?? topicTitleOf(observation.topic)
  const appended = appendFactLine(
    page?.content ?? newTopicContent(title),
    renderFactLine({ text: observation.text, source: observation.source, date: day(observation.date) })
  )
  if (Buffer.byteLength(appended.content, 'utf8') > TOPIC_PAGE_MAX_BYTES)
    return { outcome: 'pending', reason: 'topic_full' }
  const written = await writePage(
    tx,
    orgId,
    page ?? { slug: observation.topic, title, description: observation.topicDescription ?? '' },
    appended.content,
    observation.sourceAgentId,
    evidence.flatMap((row) => (row.sessionId ? [row.sessionId] : [])),
    countsOf(pieces),
    now
  )
  const at = await tx.handbookFactLocation.findFirst({
    where: { revision: written.currentRevision, line: appended.line, fact: { pageId: written.id } },
    select: { factId: true }
  })
  if (!at) throw new Error(`the promoted line of observation ${observation.id} was not indexed`)
  await link(tx, observation.id, at.factId, now)
  return { outcome: 'effective', factId: at.factId }
}

type FactWithPage = { fact: HandbookFact; page: TopicPage }

/** A fact an item names, when it stands on a topic page the agent reads; otherwise why it cannot be the target. */
async function namedFact(
  tx: Tx,
  orgId: OrgId,
  factId: string,
  reader: Reader
): Promise<FactWithPage | HandbookSubmitReason> {
  const fact = await tx.handbookFact.findFirst({ where: { id: factId, page: { orgId } }, include: { page: true } })
  if (!fact) return 'not_found'
  // A core entry takes no evidence (§6.5).
  if (fact.page.kind !== 'topic' || !fact.takesEvidence) return 'core_entry'
  const page = await topicPage(tx, orgId, { id: fact.pageId })
  if (!page || !reads(page, reader)) return 'not_found'
  return { fact, page }
}

/** An observation says what a fact says: evidence for it, and its confirmation time. */
async function confirmFact(
  tx: Tx,
  orgId: OrgId,
  s: HandbookSubmission,
  fact: HandbookFact
): Promise<{ counted: number; status: HandbookFactStatus }> {
  const counted = await addEvidence(tx, orgId, { factId: fact.id }, 'for', s.agentId, s.evidence, s.now)
  if (counted > 0) await tx.handbookFact.update({ where: { id: fact.id }, data: { lastConfirmedAt: s.now } })
  return { counted, status: fact.status }
}

/** One sentence into the pool, or onto the fact that already says it; `replaced` is the fact it would correct. */
async function observe(
  tx: Tx,
  orgId: OrgId,
  s: HandbookSubmission,
  input: HandbookNewObservation,
  slug: string,
  replaced: HandbookFact | null
): Promise<HandbookSubmitResult> {
  if (!factLineReadsBack({ text: input.text, source: input.source, date: input.date })) return refused('bad_shape')
  const page = await topicPage(tx, orgId, { slug })
  if (page) {
    if (!reads(page, s.reader)) return refused('topic_not_readable')
  } else {
    // A new topic is for an agent that reads every entry, as the pool's reader rule has it (§8).
    if (s.reader.entryIds !== undefined) return refused('topic_not_readable')
    if (!newTopicNameOk(slug)) return refused('bad_shape')
    if (!input.topicDescription) return refused('topic_description_required')
  }
  const key = factKey(input.text)
  // A correction that says what its fact says corrects nothing.
  const corrects = replaced && replaced.key !== key && replaced.status !== 'retired' ? replaced : null
  const live = page
    ? (await tx.handbookFact.findMany({ where: { pageId: page.id, key } })).find((fact) => fact.status !== 'retired')
    : undefined

  let result: HandbookSubmitResult
  let observation: HandbookObservation | null = null
  if (live) {
    const own = await tx.handbookObservation.findFirst({
      where: { orgId, factId: live.id, sourceAgentId: s.agentId },
      select: { id: true }
    })
    const confirmed = await confirmFact(tx, orgId, s, live)
    result = {
      outcome: 'effective',
      factId: live.id,
      counted: confirmed.counted,
      ...(own ? { observationId: own.id } : {})
    }
  } else {
    observation = await lockObservation(
      tx,
      Prisma.sql`"orgId" = ${orgId} AND "topic" = ${slug} AND "key" = ${key} AND "status" = 'pending'`
    )
    // A row the sweep has not reached yet lends its evidence to nothing: it goes, and the sentence starts again.
    if (observation && expired(observation, s.now)) {
      await expireOne(tx, observation.id)
      observation = null
    }
    if (!observation) {
      const waiting = await tx.handbookObservation.count({
        where: { sourceAgentId: s.agentId, status: 'pending', expiresAt: { gt: s.now } }
      })
      if (waiting >= HANDBOOK_POOL_MAX_PENDING_PER_AGENT) return refused('pool_full')
      observation = await tx.handbookObservation.create({
        data: {
          id: randomUUID(),
          orgId,
          sourceAgentId: s.agentId,
          text: input.text,
          key,
          topic: slug,
          topicDescription: page ? null : (input.topicDescription ?? null),
          source: input.source,
          date: asDate(input.date),
          origin: dbOrigin(input.origin),
          replaces: corrects?.id ?? null,
          expiresAt: observationExpiry(s.now),
          createdAt: s.now
        }
      })
    }
    const counted = await addEvidence(tx, orgId, { observationId: observation.id }, 'for', s.agentId, s.evidence, s.now)
    result = { outcome: 'pending', observationId: observation.id, counted }
  }

  if (corrects) {
    // A private share or a lead is counted against the fact but marks nothing alone (§6.5).
    await addEvidence(tx, orgId, { factId: corrects.id }, 'against', s.agentId, s.evidence, s.now)
    result.target = { factId: corrects.id, status: await applyAgainst(tx, orgId, corrects.id, s.agentId, s.now) }
  }
  if (observation) {
    const considered = await consider(tx, orgId, observation, s.now)
    result =
      considered.outcome === 'effective'
        ? { ...result, outcome: 'effective', factId: considered.factId }
        : { ...result, outcome: 'pending', reason: considered.reason }
  }
  return result
}

async function submitInTx(tx: Tx, orgId: OrgId, s: HandbookSubmission): Promise<HandbookSubmitResult> {
  const { target } = s
  // The topic is found first, so every item takes its one lock before it reads what it decides on.
  let slug: string
  if (target.kind === 'new') {
    slug = normalizeTopicName(target.topic)
  } else if (target.kind === 'observation') {
    const row = await tx.handbookObservation.findFirst({ where: { id: target.id, orgId }, select: { topic: true } })
    if (!row) return refused('not_found')
    slug = row.topic
  } else {
    const named = await namedFact(tx, orgId, target.kind === 'fact' ? target.id : target.factId, s.reader)
    if (typeof named === 'string') return refused(named)
    slug = named.page.slug
  }
  await lockTopic(tx, orgId, slug)
  if (!(await learningOn(tx, orgId))) return refused('learning_off')

  if (target.kind === 'new') {
    let replaced: HandbookFact | null = null
    if (target.replaces) {
      const named = await namedFact(tx, orgId, target.replaces, s.reader)
      if (typeof named === 'string') return refused(named)
      // A correction stands on its fact's own page.
      if (named.page.slug !== slug) return refused('not_found')
      replaced = named.fact
    }
    return observe(tx, orgId, s, target, slug, replaced)
  }

  if (target.kind === 'observation') {
    const observation = await lockObservation(tx, Prisma.sql`"id" = ${target.id}::uuid AND "orgId" = ${orgId}`)
    if (!observation) return refused('not_found')
    if (observation.status !== 'pending') {
      if (!observation.factId) return refused('gone')
      // An id kept from the pool opens no more than the fact's own id does now: the page and the agent's scope are read again.
      const named = await namedFact(tx, orgId, observation.factId, s.reader)
      if (typeof named === 'string') return refused(named)
      if (named.fact.status === 'retired') return refused('gone')
      const confirmed = await confirmFact(tx, orgId, s, named.fact)
      return { outcome: 'effective', observationId: observation.id, factId: named.fact.id, counted: confirmed.counted }
    }
    const page = await topicPage(tx, orgId, { slug })
    const shared = (await evidenceOf(tx, { observationId: observation.id, side: 'for' })).filter(isShared).length
    const served = poolServes({
      own: observation.sourceAgentId === s.agentId,
      shared,
      topic: page ? (reads(page, s.reader) ? 'readable' : 'unreadable') : 'new',
      scopeAll: s.reader.entryIds === undefined
    })
    // An entry the pool would not serve this agent answers as a missing one.
    if (!served) return refused('not_found')
    if (expired(observation, s.now)) {
      await expireOne(tx, observation.id)
      return refused('gone')
    }
    const counted = await addEvidence(tx, orgId, { observationId: observation.id }, 'for', s.agentId, s.evidence, s.now)
    const considered = await consider(tx, orgId, observation, s.now)
    return considered.outcome === 'effective'
      ? { outcome: 'effective', observationId: observation.id, factId: considered.factId, counted }
      : { outcome: 'pending', reason: considered.reason, observationId: observation.id, counted }
  }

  const named = await namedFact(tx, orgId, target.kind === 'fact' ? target.id : target.factId, s.reader)
  if (typeof named === 'string') return refused(named)
  if (named.fact.status === 'retired') return refused('gone')

  if (target.kind === 'fact') {
    const confirmed = await confirmFact(tx, orgId, s, named.fact)
    return {
      outcome: 'recorded',
      target: { factId: named.fact.id, status: confirmed.status },
      counted: confirmed.counted
    }
  }

  if (target.correction) {
    // The corrected sentence is its own observation, supported only by what this item cites (§6.4).
    return observe(tx, orgId, s, { ...target.correction, topic: slug, origin: 'dream' }, slug, named.fact)
  }
  const counted = await addEvidence(tx, orgId, { factId: named.fact.id }, 'against', s.agentId, s.evidence, s.now)
  return {
    outcome: 'recorded',
    target: { factId: named.fact.id, status: await applyAgainst(tx, orgId, named.fact.id, s.agentId, s.now) },
    counted
  }
}

export const retryable = (err: unknown) =>
  err instanceof RetrySubmission || ['P2002', 'P2034'].includes((err as { code?: string }).code ?? '')

export class PgHandbookPoolRepo implements HandbookPoolRepo {
  constructor(private readonly db: PrismaLike) {}

  async learning(orgId: OrgId): Promise<HandbookLearning | null> {
    const org = await this.db.org.findUnique({
      where: { id: orgId },
      select: { handbookLearning: true, handbookLearningChangedAt: true, handbookLearningChangedByUserId: true }
    })
    return org
      ? {
          enabled: org.handbookLearning,
          changedAt: org.handbookLearningChangedAt,
          changedByUserId: org.handbookLearningChangedByUserId
        }
      : null
  }

  async setLearning(
    orgId: OrgId,
    enabled: boolean,
    userId: string | null,
    now: Date
  ): Promise<HandbookLearning | null> {
    const changed = await this.db.org.updateMany({
      where: { id: orgId },
      data: { handbookLearning: enabled, handbookLearningChangedAt: now, handbookLearningChangedByUserId: userId }
    })
    return changed.count === 0 ? null : this.learning(orgId)
  }

  async sessions(orgId: OrgId, ids: readonly string[]): Promise<HandbookSessionFacts[]> {
    if (ids.length === 0) return []
    return this.db.sessionMeta.findMany({
      where: { orgId, id: { in: [...new Set(ids)] } },
      select: {
        id: true,
        agentId: true,
        orgId: true,
        platform: true,
        tenantScope: true,
        channel: true,
        thread: true,
        hookKind: true,
        triggeredBy: true,
        externalProvider: true
      }
    })
  }

  async submit(orgId: OrgId, submission: HandbookSubmission): Promise<HandbookSubmitResult> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withAmbientTx(this.db, (tx) => submitInTx(tx, orgId, submission), { timeout: SUBMIT_TIMEOUT_MS })
      } catch (err) {
        if (attempt >= SUBMIT_ATTEMPTS || !retryable(err)) throw err
      }
    }
  }

  async pending(
    orgId: OrgId,
    input: { agentId: string; topics?: readonly string[]; patterns?: readonly string[]; limit: number; now: Date }
  ): Promise<HandbookPoolEntry[]> {
    // Named for the witnesses it counted before phase 6: the observations another agent may be served on (§8).
    const witnesses = Prisma.sql`(
      SELECT count(*)::int FROM "handbook_evidence" e
      WHERE e."observationId" = o."id" AND e."side" = 'for' AND e."class" IN ('witness', 'stated', 'observed'))`
    type Row = Omit<HandbookPoolEntry, 'date' | 'page'> & {
      date: Date
      pageId: string | null
      pageVisibility: 'all' | 'selected' | null
      pageReaders: string[] | null
    }
    // The page comes from the statement that found the row; an archived topic's sentences are served to nobody.
    const rows = await this.db.$queryRaw<Row[]>(Prisma.sql`
      SELECT o."id", o."sourceAgentId", o."text", o."topic", o."topicDescription", o."source", o."date",
             o."origin"::text AS "origin", o."replaces", o."createdAt", o."expiresAt", ${witnesses} AS "witnesses",
             p."id" AS "pageId", p."visibility"::text AS "pageVisibility", p."readers" AS "pageReaders"
      FROM "handbook_observation" o
      LEFT JOIN "organization_knowledge" p ON p."orgId" = o."orgId" AND p."kind" = 'topic' AND p."slug" = o."topic"
      WHERE o."orgId" = ${orgId} AND o."status" = 'pending' AND o."expiresAt" > ${input.now}
        AND p."archivedAt" IS NULL
        ${input.topics?.length ? Prisma.sql`AND o."topic" = ANY(${[...input.topics]}::text[])` : Prisma.empty}
        ${input.patterns?.length ? Prisma.sql`AND o."text" ILIKE ANY(${[...input.patterns]}::text[])` : Prisma.empty}
        AND (o."sourceAgentId" = ${input.agentId}::uuid OR ${witnesses} > 0)
      ORDER BY o."createdAt", o."id"
      LIMIT ${input.limit}`)
    return rows.map(({ pageId, pageVisibility, pageReaders, ...row }) => ({
      ...row,
      date: day(row.date),
      page: pageId && pageVisibility ? { id: pageId, visibility: pageVisibility, readers: pageReaders ?? [] } : null
    }))
  }

  async outcomes(
    orgId: OrgId,
    input: { agentId: string; after?: { tx: bigint; id: string }; limit: number }
  ): Promise<HandbookOutcomeRow[]> {
    // A change is listed only once no open transaction can still commit one before it, so a cursor never passes a row it has not returned.
    const rows = await this.db.$queryRaw<
      Array<{
        id: string
        factId: string | null
        topic: string
        status: HandbookObservationStatus
        factStatus: HandbookFactStatus | null
        changeTx: bigint
      }>
    >(Prisma.sql`
      SELECT o."id", o."factId", o."topic", o."status"::text AS "status", f."status"::text AS "factStatus", o."changeTx"
      FROM "handbook_observation" o
      LEFT JOIN "handbook_fact" f ON f."id" = o."factId"
      WHERE o."orgId" = ${orgId} AND o."sourceAgentId" = ${input.agentId}::uuid
        AND o."changeTx" < ((pg_snapshot_xmin(pg_current_snapshot()))::text)::bigint
        ${input.after ? Prisma.sql`AND (o."changeTx", o."id") > (${input.after.tx}, ${input.after.id}::uuid)` : Prisma.empty}
      ORDER BY o."changeTx", o."id"
      LIMIT ${input.limit}`)
    return rows.map((row) => ({
      observationId: row.id,
      factId: row.factId,
      topic: row.topic,
      status: row.status,
      factStatus: row.factStatus,
      position: { tx: row.changeTx, id: row.id }
    }))
  }

  async expireDue(now: Date, limit = 500): Promise<number> {
    // The sentence, its source and its evidence go; the row stays so its agent's outcome feed can say `expired`.
    return this.db.$executeRaw(Prisma.sql`
      WITH due AS (
        SELECT "id" FROM "handbook_observation"
        WHERE "status" = 'pending' AND "expiresAt" <= ${now}
        ORDER BY "expiresAt" LIMIT ${limit} FOR UPDATE SKIP LOCKED),
      gone AS (DELETE FROM "handbook_evidence" e USING due WHERE e."observationId" = due."id")
      UPDATE "handbook_observation" o
      SET "status" = 'expired', "text" = '', "key" = '', "source" = '', "topicDescription" = NULL, "changeTx" = ${TOUCH}
      FROM due WHERE o."id" = due."id"`)
  }

  async reconsiderDue(now: Date, limit = 200): Promise<{ considered: number; promoted: number }> {
    const due = await this.db.$queryRaw<Array<{ id: string; orgId: string; topic: string }>>(Prisma.sql`
      SELECT o."id", o."orgId", o."topic"
      FROM "handbook_observation" o
      JOIN "org" g ON g."id" = o."orgId" AND g."handbookLearning"
      WHERE o."status" = 'pending' AND o."expiresAt" > ${now}
        AND (
          EXISTS (SELECT 1 FROM "handbook_evidence" e
                  WHERE e."observationId" = o."id" AND e."side" = 'for' AND e."class" = 'stated')
          OR (SELECT count(DISTINCT (e."agentId", e."conversation")) FROM "handbook_evidence" e
              WHERE e."observationId" = o."id" AND e."side" = 'for' AND e."class" <> 'imported'
                AND e."conversation" IS NOT NULL) >= ${HANDBOOK_EVIDENCE_NEEDED})
      ORDER BY o."consideredAt" NULLS FIRST, o."id"
      LIMIT ${limit}`)
    let promoted = 0
    for (const row of due) {
      const orgId = row.orgId as OrgId
      const outcome = await withAmbientTx(
        this.db,
        async (tx) => {
          await lockTopic(tx, orgId, row.topic)
          const observation = await lockObservation(
            tx,
            Prisma.sql`"id" = ${row.id}::uuid AND "status" = 'pending' AND "expiresAt" > ${now}`
          )
          if (!observation || !(await learningOn(tx, orgId))) return 'pending'
          return (await consider(tx, orgId, observation, now)).outcome
        },
        { timeout: SUBMIT_TIMEOUT_MS }
      ).catch((err: unknown) => {
        if (retryable(err)) return 'pending'
        throw err
      })
      if (outcome === 'effective') promoted += 1
    }
    return { considered: due.length, promoted }
  }
}
