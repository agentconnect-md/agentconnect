// A person's acts on the Handbook from the console (organization-handbook.md §6.5, §7, §9): edit, archive, pin, retire, restore and undo, each under the topic's lock, and the Recent changes feed.
import type { HandbookFact } from '../../generated/prisma/client.js'
import { Prisma } from '../../generated/prisma/client.js'
import type { OrgId } from '../../domain/ids.js'
import { parseFactLines } from '../../organization-knowledge/handbook-facts.js'
import { pinnedTopicsFit } from '../../organization-knowledge/handbook-map.js'
import {
  clearDisputedMarks,
  insertFactLine,
  removeLines,
  renderFactLine,
  returningFactLine
} from '../../organization-knowledge/handbook-page-text.js'
import type {
  HandbookActRefusal,
  HandbookActResult,
  HandbookActsRepo,
  HandbookChangeContext,
  HandbookChangeKind,
  HandbookChangeRecord,
  HandbookFactStatus,
  HandbookViewer,
  OrganizationKnowledgePublication,
  OrganizationKnowledgeVisibility
} from '../ports.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { advisory, linesOf, lockTopic, retryable, topicPage, type TopicPage } from './handbook-pool.repo.js'
import { PgHandbookRepo, recordChanges, TopicPageTooLargeError } from './handbook.repo.js'

type Tx = Prisma.TransactionClient

const ACT_ATTEMPTS = 3
const ACT_TIMEOUT_MS = 15_000
const day = (at: Date) => at.toISOString().slice(0, 10)

const MESSAGES: Record<HandbookActRefusal, string> = {
  not_found: 'not found',
  archived: 'the topic is archived; restore it first',
  stale: 'the topic changed since it was loaded; refresh before writing',
  too_large: 'a topic page holds at most 16 KB',
  conflict: 'the Handbook changed since this was loaded',
  pins_full: 'the pinned topics would no longer fit the map together; unpin one first'
}

const refuse = (refusal: HandbookActRefusal, message = MESSAGES[refusal]): HandbookActResult => ({
  ok: false,
  refusal,
  message
})

/** A topic page with its lock held, read after the lock was taken; the name never changes, so the lock found by it is the page's. */
async function lockedTopic(tx: Tx, orgId: OrgId, pageId: string): Promise<TopicPage | null> {
  const row = await tx.organizationKnowledge.findFirst({
    where: { id: pageId, orgId, kind: 'topic' },
    select: { slug: true }
  })
  if (!row?.slug) return null
  await lockTopic(tx, orgId, row.slug)
  return topicPage(tx, orgId, { id: pageId })
}

/** A topic page's fact, read once its topic's lock is held. */
async function lockedFact(
  tx: Tx,
  orgId: OrgId,
  factId: string
): Promise<{ page: TopicPage; fact: HandbookFact } | null> {
  const found = await tx.handbookFact.findFirst({
    where: { id: factId, takesEvidence: true, page: { orgId, kind: 'topic' } },
    select: { pageId: true }
  })
  if (!found) return null
  const page = await lockedTopic(tx, orgId, found.pageId)
  const fact = page ? await tx.handbookFact.findUnique({ where: { id: factId } }) : null
  return page && fact ? { page, fact } : null
}

/** Write a person's text as the page's next revision; the evidence that marked a line the write leaves undisputed is history from then on (§6.5). */
async function writeAsPerson(
  tx: Tx,
  orgId: OrgId,
  page: TopicPage,
  input: { content: string; title?: string; description?: string | null },
  userId: string,
  now: Date,
  change?: HandbookChangeContext
): Promise<HandbookActResult> {
  const written = await new PgHandbookRepo(tx).putTopicPage(
    orgId,
    {
      slug: page.slug,
      title: input.title ?? page.title,
      content: input.content,
      expectedRevision: page.currentRevision,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(change ? { change } : {})
    },
    { source: 'manual', createdByUserId: userId },
    now
  )
  if (!written) return refuse('stale')
  await tx.$executeRaw(Prisma.sql`
    UPDATE "handbook_evidence" e SET "settledAt" = ${now}
    FROM "handbook_fact" f
    WHERE e."factId" = f."id" AND f."pageId" = ${page.id}::uuid AND f."status" = 'active'
      AND e."side" = 'against' AND e."settledAt" IS NULL`)
  return { ok: true, pageId: page.id }
}

/** Take a fact's lines off its page as the person's act. */
async function retire(
  tx: Tx,
  orgId: OrgId,
  at: { page: TopicPage; fact: HandbookFact },
  userId: string,
  now: Date,
  change?: HandbookChangeContext
): Promise<HandbookActResult> {
  if (at.page.archivedAt) return refuse('archived')
  if (at.fact.status === 'retired') return refuse('conflict', 'the fact is already retired')
  const lines = await linesOf(tx, at.page, at.fact.id, now)
  if (lines.length === 0) return refuse('conflict', "the fact has no line in the topic's current revision")
  return writeAsPerson(tx, orgId, at.page, { content: removeLines(at.page.content, lines) }, userId, now, change)
}

/** The line a retired fact last stood on, as it was written; its fact line rendered again when no revision remembers it. */
async function lastLineOf(tx: Tx, fact: HandbookFact): Promise<string> {
  const rendered = renderFactLine({ text: fact.text, source: fact.source, date: day(fact.date) })
  const last = await tx.handbookFactLocation.findFirst({
    where: { factId: fact.id },
    orderBy: [{ revision: 'desc' }, { line: 'asc' }]
  })
  if (!last) return rendered
  const revision = await tx.organizationKnowledgeRevision.findUnique({
    where: { knowledgeId_revision: { knowledgeId: fact.pageId, revision: last.revision } },
    select: { content: true }
  })
  const stored = revision?.content.replace(/\r\n/g, '\n').split('\n')[last.line - 1]
  return stored !== undefined && parseFactLines('topic', stored)[0]?.key === fact.key
    ? returningFactLine(stored)
    : rendered
}

/** Bring a retired fact's line back under its section; the index matches it to its fact, active and protected as the person's (§7). */
async function restore(
  tx: Tx,
  orgId: OrgId,
  at: { page: TopicPage; fact: HandbookFact },
  userId: string,
  now: Date,
  change?: HandbookChangeContext
): Promise<HandbookActResult> {
  if (at.page.archivedAt) return refuse('archived')
  if (at.fact.status !== 'retired') return refuse('conflict', 'the fact is not retired')
  const back = insertFactLine(at.page.content, at.fact.subject, await lastLineOf(tx, at.fact))
  const placed = parseFactLines('topic', back.content).find((line) => line.line === back.line)
  if (placed?.subject !== at.fact.subject || placed.key !== at.fact.key)
    return refuse('conflict', 'the line no longer fits the page; edit the topic instead')
  return writeAsPerson(tx, orgId, at.page, { content: back.content }, userId, now, change)
}

type ChangeRow = {
  seq: bigint
  id: string
  at: Date
  kind: HandbookChangeKind
  pageId: string
  slug: string
  title: string
  pageArchivedAt: Date | null
  visibility: OrganizationKnowledgeVisibility
  readers: string[]
  factId: string | null
  text: string | null
  source: string | null
  date: Date | null
  factStatus: HandbookFactStatus | null
  retiredBy: string | null
  revision: number | null
  publication: OrganizationKnowledgePublication
  actorUserId: string | null
  agentId: string | null
  evidenceStated: number
  evidenceWitness: number
  evidencePrivateShare: number
  evidenceObserved: number
  evidenceLead: number
  undoes: string | null
  undoneAt: Date | null
  undoneByUserId: string | null
  latest: boolean
}

/** Whether an automatic change is still in place, so undoing it has a line to act on. */
function inPlace(kind: HandbookChangeKind, fact: { status: HandbookFactStatus; retiredBy: string | null }): boolean {
  // A retired line that evidence brought back is undone as a line it added is: taken off the page.
  if (kind === 'fact_added' || kind === 'fact_restored') return fact.status !== 'retired'
  if (kind === 'fact_disputed') return fact.status === 'disputed'
  return kind === 'fact_retired' && fact.status === 'retired' && fact.retiredBy === 'evidence'
}

function toChange(row: ChangeRow): HandbookChangeRecord {
  return {
    id: row.id,
    seq: row.seq,
    at: row.at,
    kind: row.kind,
    page: {
      id: row.pageId,
      slug: row.slug,
      title: row.title,
      archivedAt: row.pageArchivedAt,
      visibility: row.visibility,
      readers: row.readers
    },
    fact:
      row.text === null || row.source === null || row.date === null
        ? null
        : { id: row.factId, text: row.text, source: row.source, date: day(row.date), status: row.factStatus },
    revision: row.revision,
    publication: row.publication,
    actorUserId: row.actorUserId,
    agentId: row.agentId,
    evidence: {
      stated: row.evidenceStated,
      witness: row.evidenceWitness,
      privateShare: row.evidencePrivateShare,
      observed: row.evidenceObserved,
      lead: row.evidenceLead
    },
    undoes: row.undoes,
    undoneAt: row.undoneAt,
    undoneByUserId: row.undoneByUserId,
    undoable:
      row.actorUserId === null &&
      row.undoneAt === null &&
      row.pageArchivedAt === null &&
      row.latest &&
      row.factStatus !== null &&
      inPlace(row.kind, { status: row.factStatus, retiredBy: row.retiredBy })
  }
}

export class PgHandbookActsRepo implements HandbookActsRepo {
  constructor(private readonly db: PrismaLike) {}

  /** One act in one transaction; a write that lost a race on the page is tried again, and a page over its cap is a refusal. */
  private async act(run: (tx: Tx) => Promise<HandbookActResult>): Promise<HandbookActResult> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await withAmbientTx(this.db, run, { timeout: ACT_TIMEOUT_MS })
      } catch (err) {
        if (err instanceof TopicPageTooLargeError) return refuse('too_large')
        if (attempt >= ACT_ATTEMPTS || !retryable(err)) throw err
      }
    }
  }

  editTopic(
    orgId: OrgId,
    pageId: string,
    input: { expectedRevision: number; title?: string; description?: string | null; content: string },
    userId: string,
    now: Date
  ): Promise<HandbookActResult> {
    return this.act(async (tx) => {
      const page = await lockedTopic(tx, orgId, pageId)
      if (!page) return refuse('not_found')
      if (page.archivedAt) return refuse('archived')
      if (page.currentRevision !== input.expectedRevision) return refuse('stale')
      const text = {
        content: input.content.replace(/\r\n/g, '\n'),
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined ? { description: input.description } : {})
      }
      return writeAsPerson(tx, orgId, page, text, userId, now)
    })
  }

  setArchived(orgId: OrgId, pageId: string, archived: boolean, userId: string, now: Date): Promise<HandbookActResult> {
    return this.act(async (tx) => {
      const page = await lockedTopic(tx, orgId, pageId)
      if (!page) return refuse('not_found')
      if ((page.archivedAt !== null) === archived) return { ok: true, pageId }
      await tx.organizationKnowledge.update({
        where: { id: pageId, orgId },
        data: archived ? { archivedAt: now, archivedByUserId: userId } : { archivedAt: null, archivedByUserId: null }
      })
      await recordChanges(tx, {
        orgId,
        pageId,
        revision: null,
        publication: 'manual',
        actorUserId: userId,
        now,
        entries: [{ kind: archived ? 'topic_archived' : 'topic_unarchived' }]
      })
      return { ok: true, pageId }
    })
  }

  setPinned(orgId: OrgId, pageId: string, pinned: boolean, userId: string, now: Date): Promise<HandbookActResult> {
    return this.act(async (tx) => {
      const locked = await lockedTopic(tx, orgId, pageId)
      if (!locked) return refuse('not_found')
      if (locked.archivedAt) return refuse('archived')
      // One pin at a time in an organization, so two cannot both take the map's last room.
      await advisory(tx, `handbook-pins:${orgId}`)
      const topics = await new PgHandbookRepo(tx).listTopics(orgId, { since: now, now })
      const page = topics.find((topic) => topic.id === pageId)
      if (!page) return refuse('not_found')
      if ((page.pinnedAt !== null) === pinned) return { ok: true, pageId }
      if (
        pinned &&
        !pinnedTopicsFit(topics.map((topic) => (topic.id === pageId ? { ...topic, pinnedAt: now } : topic)))
      )
        return refuse('pins_full')
      // The row's own change time is left alone: a pin is no change to what the page says.
      await tx.$executeRaw(Prisma.sql`
        UPDATE "organization_knowledge"
        SET "pinnedAt" = ${pinned ? now : null}, "pinnedByUserId" = ${pinned ? userId : null}
        WHERE "id" = ${pageId}::uuid AND "orgId" = ${orgId}`)
      return { ok: true, pageId }
    })
  }

  retireFact(orgId: OrgId, factId: string, userId: string, now: Date): Promise<HandbookActResult> {
    return this.act(async (tx) => {
      const at = await lockedFact(tx, orgId, factId)
      return at ? retire(tx, orgId, at, userId, now) : refuse('not_found')
    })
  }

  restoreFact(orgId: OrgId, factId: string, userId: string, now: Date): Promise<HandbookActResult> {
    return this.act(async (tx) => {
      const at = await lockedFact(tx, orgId, factId)
      return at ? restore(tx, orgId, at, userId, now) : refuse('not_found')
    })
  }

  undoChange(orgId: OrgId, changeId: string, userId: string, now: Date): Promise<HandbookActResult> {
    return this.act(async (tx) => {
      const found = await tx.handbookChange.findFirst({ where: { id: changeId, orgId }, select: { pageId: true } })
      const page = found ? await lockedTopic(tx, orgId, found.pageId) : null
      // The change is read again under the topic's lock, where a second undo of it waits for the first.
      const change = page ? await tx.handbookChange.findFirst({ where: { id: changeId, orgId } }) : null
      if (!page || !change) return refuse('not_found')
      if (change.actorUserId !== null)
        return refuse('conflict', "only an automatic change is undone; a person's is reversed by an edit or a restore")
      if (change.undoneAt !== null) return refuse('conflict', 'the change was already undone')
      if (page.archivedAt) return refuse('archived')
      const fact = change.factId ? await tx.handbookFact.findUnique({ where: { id: change.factId } }) : null
      // Only the last thing that happened to a line is undone; what came after it made the line something else.
      const later = fact
        ? await tx.handbookChange.findFirst({
            where: { factId: fact.id, seq: { gt: change.seq } },
            select: { id: true }
          })
        : null
      if (!fact || later || !inPlace(change.kind, fact))
        return refuse('conflict', 'the line is no longer as this change left it')
      const context = { undoes: change.id }
      let done: HandbookActResult
      if (change.kind === 'fact_added' || change.kind === 'fact_restored')
        done = await retire(tx, orgId, { page, fact }, userId, now, context)
      else if (change.kind === 'fact_retired') done = await restore(tx, orgId, { page, fact }, userId, now, context)
      else {
        const content = clearDisputedMarks(page.content, await linesOf(tx, page, fact.id, now))
        if (content === page.content) return refuse('conflict', 'the line is no longer as this change left it')
        done = await writeAsPerson(tx, orgId, page, { content }, userId, now, context)
      }
      if (done.ok)
        await tx.handbookChange.update({
          where: { id: change.id },
          data: { undoneAt: now, undoneByUserId: userId }
        })
      return done
    })
  }

  async listChanges(
    orgId: OrgId,
    input: { viewer: HandbookViewer; before?: bigint; limit: number; pageId?: string; id?: string }
  ): Promise<HandbookChangeRecord[]> {
    // Who reads a change is decided on the page row this statement returns it with, as the page is now.
    const readable = input.viewer.all
      ? Prisma.empty
      : Prisma.sql`AND (k."visibility" = 'all' OR k."readers" && ${[...input.viewer.agentIds]}::text[])`
    const rows = await this.db.$queryRaw<ChangeRow[]>(Prisma.sql`
      SELECT c."seq", c."id", c."at", c."kind"::text AS "kind", c."pageId", k."slug", k."title",
             k."archivedAt" AS "pageArchivedAt", k."visibility"::text AS "visibility", k."readers",
             c."factId", c."text", c."source", c."date", f."status"::text AS "factStatus", f."retiredBy",
             c."revision", c."publication"::text AS "publication", c."actorUserId", c."agentId",
             c."evidenceStated", c."evidenceWitness", c."evidencePrivateShare", c."evidenceObserved", c."evidenceLead",
             c."undoes", c."undoneAt", c."undoneByUserId",
             NOT EXISTS (
               SELECT 1 FROM "handbook_change" n WHERE n."factId" = c."factId" AND n."seq" > c."seq"
             ) AS "latest"
      FROM "handbook_change" c
      JOIN "organization_knowledge" k ON k."id" = c."pageId" AND k."orgId" = c."orgId"
      LEFT JOIN "handbook_fact" f ON f."id" = c."factId"
      WHERE c."orgId" = ${orgId} ${readable}
        ${input.before !== undefined ? Prisma.sql`AND c."seq" < ${input.before}` : Prisma.empty}
        ${input.pageId ? Prisma.sql`AND c."pageId" = ${input.pageId}::uuid` : Prisma.empty}
        ${input.id ? Prisma.sql`AND c."id" = ${input.id}::uuid` : Prisma.empty}
      ORDER BY c."seq" DESC
      LIMIT ${input.limit}`)
    return rows.map(toChange)
  }
}
