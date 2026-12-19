// The Handbook's read side (organization-handbook.md §5, §7): topic pages, the fact index kept beside each revision, and reads by day.
import { createHash, randomUUID } from 'node:crypto'
import type { HandbookFact } from '../../generated/prisma/client.js'
import { Prisma } from '../../generated/prisma/client.js'
import type { OrgId } from '../../domain/ids.js'
import {
  HANDBOOK_PAGE_KINDS,
  handbookRevisionKey,
  parseFactLines,
  planFactIndex,
  planFactRebuild,
  TOPIC_PAGE_MAX_BYTES,
  writerOfRevision,
  type HandbookPageKind,
  type IndexedFact
} from '../../organization-knowledge/handbook-facts.js'
import type {
  HandbookFactHit,
  HandbookFactRecord,
  HandbookPageRow,
  HandbookRepo,
  HandbookTopicInput,
  HandbookTopicRow,
  OrganizationArtifactProvenance,
  OrganizationKnowledgeRecord
} from '../ports.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { currentKnowledgeInclude, toKnowledge } from './organization-knowledge.repo.js'

type Tx = Prisma.TransactionClient

const sha256 = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`
const day = (at: Date) => at.toISOString().slice(0, 10)
const asDate = (date: string) => new Date(`${date}T00:00:00Z`)
const isHandbookKind = (kind: string): kind is HandbookPageKind =>
  (HANDBOOK_PAGE_KINDS as readonly string[]).includes(kind)

/** A topic page's text is over its cap; nothing was written. */
export class TopicPageTooLargeError extends Error {
  constructor(readonly bytes: number) {
    super(`a topic page holds at most ${TOPIC_PAGE_MAX_BYTES} bytes; this one is ${bytes}`)
    this.name = 'TopicPageTooLargeError'
  }
}

/** Serializes every index write of one page. */
export async function lockPage(tx: Tx, pageId: string): Promise<void> {
  await tx.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`handbook-page:${pageId}`}, 0)) IS NULL AS "locked"`
  )
}

function toIndexed(row: HandbookFact): IndexedFact {
  return {
    id: row.id,
    subject: row.subject,
    key: row.key,
    text: row.text,
    source: row.source,
    date: day(row.date),
    status: row.status,
    protectedBy: row.protectedBy,
    retiredAt: row.retiredAt,
    retiredBy: row.retiredBy,
    firstSeenAt: row.firstSeenAt
  }
}

const factColumns = (fact: IndexedFact) => ({
  text: fact.text,
  source: fact.source,
  date: asDate(fact.date),
  status: fact.status,
  protectedBy: fact.protectedBy,
  retiredAt: fact.retiredAt,
  retiredBy: fact.retiredBy
})

async function applyFacts(
  tx: Tx,
  pageId: string,
  takesEvidence: boolean,
  plan: { create: IndexedFact[]; update: IndexedFact[]; remove: string[] }
): Promise<void> {
  if (plan.remove.length) await tx.handbookFact.deleteMany({ where: { pageId, id: { in: plan.remove } } })
  for (const fact of plan.update) await tx.handbookFact.update({ where: { id: fact.id }, data: factColumns(fact) })
  if (plan.create.length)
    await tx.handbookFact.createMany({
      data: plan.create.map((fact) => ({
        id: fact.id,
        pageId,
        subject: fact.subject,
        key: fact.key,
        takesEvidence,
        firstSeenAt: fact.firstSeenAt,
        ...factColumns(fact)
      }))
    })
}

/** Bring a page's facts in step with its current revision, inside the write that made it (§7); a page that is no core entry or topic is left alone. */
export async function indexPageFacts(tx: Tx, pageId: string, now: Date): Promise<void> {
  await lockPage(tx, pageId)
  const page = await tx.organizationKnowledge.findUnique({ where: { id: pageId }, include: currentKnowledgeInclude })
  const revision = page?.revisions[0]
  if (!page || !revision || !isHandbookKind(page.kind)) return
  const takesEvidence = page.kind === 'topic'
  const plan = planFactIndex({
    takesEvidence,
    existing: (await tx.handbookFact.findMany({ where: { pageId } })).map(toIndexed),
    lines: parseFactLines(page.kind, revision.content),
    writer: writerOfRevision(revision),
    now,
    newId: randomUUID
  })
  await applyFacts(tx, pageId, takesEvidence, plan)
  await tx.handbookFactLocation.deleteMany({ where: { revision: revision.revision, fact: { pageId } } })
  if (plan.locations.length)
    await tx.handbookFactLocation.createMany({
      data: plan.locations.map((at) => ({ ...at, revision: revision.revision })),
      skipDuplicates: true
    })
}

/** Derive a page's whole location table again from its revisions (§7); no fact the index holds changes its id, protection or history. */
export async function rebuildPageFacts(
  tx: Tx,
  pageId: string,
  now: Date
): Promise<{ facts: number; locations: number }> {
  await lockPage(tx, pageId)
  const page = await tx.organizationKnowledge.findUnique({ where: { id: pageId }, select: { kind: true } })
  if (!page || !isHandbookKind(page.kind)) return { facts: 0, locations: 0 }
  const revisions = await tx.organizationKnowledgeRevision.findMany({
    where: { knowledgeId: pageId },
    orderBy: { revision: 'asc' },
    select: { revision: true, content: true, createdAt: true, source: true, createdByUserId: true }
  })
  const existing = (await tx.handbookFact.findMany({ where: { pageId } })).map(toIndexed)
  const plan = planFactRebuild({ kind: page.kind, existing, revisions, now, newId: randomUUID })
  await applyFacts(tx, pageId, page.kind === 'topic', plan)
  await tx.handbookFactLocation.deleteMany({ where: { fact: { pageId } } })
  for (let i = 0; i < plan.locations.length; i += 1000)
    await tx.handbookFactLocation.createMany({ data: plan.locations.slice(i, i + 1000), skipDuplicates: true })
  return { facts: existing.length - plan.remove.length + plan.create.length, locations: plan.locations.length }
}

type FactRow = {
  id: string
  pageId: string
  subject: string
  text: string
  source: string
  date: Date
  status: HandbookFactRecord['status']
  takesEvidence: boolean
  protectedBy: string | null
  firstSeenAt: Date
  lastConfirmedAt: Date | null
  line: number
}

type HitRow = FactRow &
  Pick<HandbookPageRow, 'kind' | 'title' | 'slug' | 'visibility' | 'readers'> & { revision: number }

function toFact(row: FactRow): HandbookFactRecord {
  return {
    id: row.id,
    pageId: row.pageId,
    subject: row.subject,
    text: row.text,
    source: row.source,
    date: day(row.date),
    status: row.status,
    takesEvidence: row.takesEvidence,
    protectedBy: row.protectedBy,
    firstSeenAt: row.firstSeenAt,
    lastConfirmedAt: row.lastConfirmedAt,
    line: row.line
  }
}

const FACT_COLUMNS = Prisma.sql`f."id", f."pageId", f."subject", f."text", f."source", f."date", f."status"::text AS "status",
         f."takesEvidence", f."protectedBy", f."firstSeenAt", f."lastConfirmedAt", min(l."line")::int AS "line"`

// A fact is read through its place in one revision of its page, the current one unless another is named, so a revision the index has not caught up with shows no line rather than an old one.
const factsAt = (revision: Prisma.Sql, columns = FACT_COLUMNS) => Prisma.sql`
  SELECT ${columns}
  FROM "handbook_fact" f
  JOIN "organization_knowledge" k ON k."id" = f."pageId"
  JOIN "handbook_fact_location" l ON l."factId" = f."id" AND l."revision" = ${revision}`
const CURRENT_REVISION = Prisma.sql`k."currentRevision"`

export class PgHandbookRepo implements HandbookRepo {
  constructor(private readonly db: PrismaLike) {}

  async putTopicPage(
    orgId: OrgId,
    input: HandbookTopicInput,
    provenance: OrganizationArtifactProvenance,
    now = new Date()
  ): Promise<OrganizationKnowledgeRecord | null> {
    const bytes = Buffer.byteLength(input.content, 'utf8')
    if (bytes > TOPIC_PAGE_MAX_BYTES) throw new TopicPageTooLargeError(bytes)
    return withAmbientTx(this.db, async (tx) => {
      const existing = await tx.organizationKnowledge.findFirst({
        where: { orgId, kind: 'topic', slug: input.slug },
        select: { id: true, currentRevision: true }
      })
      const revision = {
        content: input.content,
        digest: sha256(input.content),
        source: provenance.source,
        // A person's own write is `manual`; who stands behind a promotion is the write side's to say (§7.1).
        publication: input.publication ?? (provenance.source === 'manual' ? ('manual' as const) : ('unknown' as const)),
        sourceAgentId: provenance.sourceAgentId ?? null,
        sourceSessionIds: provenance.sourceSessionIds ?? [],
        createdByUserId: provenance.createdByUserId ?? null,
        createdAt: now
      }
      const visibility = input.visibility
        ? {
            visibility: input.visibility.visibility,
            readers: input.visibility.visibility === 'selected' ? input.visibility.readers : []
          }
        : {}
      let id: string
      if (!existing) {
        const created = await tx.organizationKnowledge.create({
          data: {
            orgId,
            kind: 'topic',
            slug: input.slug,
            title: input.title,
            description: input.description ?? null,
            ...visibility,
            revisions: { create: { revision: 1, ...revision } }
          }
        })
        id = created.id
      } else {
        if (input.expectedRevision !== undefined && input.expectedRevision !== existing.currentRevision) return null
        const next = existing.currentRevision + 1
        const advanced = await tx.organizationKnowledge.updateMany({
          where: { id: existing.id, orgId, currentRevision: existing.currentRevision },
          data: {
            title: input.title,
            currentRevision: next,
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...visibility
          }
        })
        if (advanced.count === 0) return null
        await tx.organizationKnowledgeRevision.create({
          data: { knowledgeId: existing.id, revision: next, ...revision }
        })
        id = existing.id
      }
      await indexPageFacts(tx, id, now)
      return toKnowledge(
        await tx.organizationKnowledge.findUniqueOrThrow({ where: { id, orgId }, include: currentKnowledgeInclude })
      )
    })
  }

  async listTopics(orgId: OrgId, input: { since: Date; agentId?: string }): Promise<HandbookTopicRow[]> {
    const since = day(input.since)
    const count = (status: Prisma.Sql) => Prisma.sql`(
      SELECT count(*)::int FROM "handbook_fact" f
      WHERE f."pageId" = k."id" AND f."status" IN (${status})
        AND EXISTS (SELECT 1 FROM "handbook_fact_location" l WHERE l."factId" = f."id" AND l."revision" = k."currentRevision"))`
    const reads = (agent: Prisma.Sql) => Prisma.sql`COALESCE((
      SELECT sum(u."reads") FROM "handbook_use" u
      WHERE u."pageId" = k."id" AND u."day" >= ${since}::date ${agent}), 0)::int`
    return this.db.$queryRaw<HandbookTopicRow[]>(Prisma.sql`
      SELECT k."id", k."slug", k."title", k."description", k."visibility"::text AS "visibility", k."readers",
             k."currentRevision", r."createdAt" AS "changedAt",
             ${count(Prisma.sql`'active', 'disputed'`)} AS "factCount",
             ${count(Prisma.sql`'disputed'`)} AS "disputedCount",
             ${count(Prisma.sql`'stale'`)} AS "staleCount",
             ${reads(Prisma.empty)} AS "orgReads",
             ${input.agentId ? reads(Prisma.sql`AND u."agentId" = ${input.agentId}::uuid`) : Prisma.sql`0`} AS "readerReads"
      FROM "organization_knowledge" k
      JOIN "organization_knowledge_revision" r ON r."knowledgeId" = k."id" AND r."revision" = k."currentRevision"
      WHERE k."orgId" = ${orgId} AND k."kind" = 'topic' AND k."archivedAt" IS NULL AND k."slug" IS NOT NULL
      ORDER BY k."slug"`)
  }

  async listPages(orgId: OrgId): Promise<HandbookPageRow[]> {
    return this.db.organizationKnowledge.findMany({
      where: { orgId, kind: { in: [...HANDBOOK_PAGE_KINDS] }, archivedAt: null },
      select: { id: true, kind: true, title: true, slug: true, visibility: true, readers: true },
      orderBy: { createdAt: 'asc' }
    })
  }

  async getTopic(orgId: OrgId, ref: { id: string } | { slug: string }): Promise<OrganizationKnowledgeRecord | null> {
    const page = await this.db.organizationKnowledge.findFirst({
      where: { orgId, kind: 'topic', archivedAt: null, ...ref }
    })
    if (!page) return null
    // The text is the revision this row names, never the latest: an edit that lands between the two reads may also have changed who reads the page.
    const revision = await this.db.organizationKnowledgeRevision.findUnique({
      where: { knowledgeId_revision: { knowledgeId: page.id, revision: page.currentRevision } }
    })
    return revision ? toKnowledge({ ...page, revisions: [revision] }) : null
  }

  async listFacts(orgId: OrgId, pageId: string, revision?: number): Promise<HandbookFactRecord[]> {
    const rows = await this.db.$queryRaw<FactRow[]>(Prisma.sql`
      ${factsAt(revision === undefined ? CURRENT_REVISION : Prisma.sql`${revision}`)}
      WHERE k."orgId" = ${orgId} AND f."pageId" = ${pageId}::uuid
        ${revision === undefined ? Prisma.sql`AND f."status" <> 'retired'` : Prisma.empty}
      GROUP BY f."id"
      ORDER BY "line"`)
    return rows.map(toFact)
  }

  async searchFacts(
    orgId: OrgId,
    input: { pageIds: readonly string[]; patterns: readonly string[]; limit: number }
  ): Promise<HandbookFactHit[]> {
    if (input.pageIds.length === 0 || input.patterns.length === 0) return []
    // One statement, so each line comes with the revision it stands in and the reader rule that revision's page row carries.
    const rows = await this.db.$queryRaw<HitRow[]>(Prisma.sql`
      ${factsAt(
        CURRENT_REVISION,
        Prisma.sql`${FACT_COLUMNS}, k."currentRevision" AS "revision", k."kind"::text AS "kind", k."title", k."slug",
         k."visibility"::text AS "visibility", k."readers"`
      )}
      WHERE k."orgId" = ${orgId} AND k."archivedAt" IS NULL
        AND f."pageId" = ANY(${[...input.pageIds]}::uuid[])
        AND f."status" <> 'retired'
        AND f."text" ILIKE ANY(${[...input.patterns]}::text[])
      GROUP BY f."id", k."id"
      ORDER BY f."date" DESC, f."id"
      LIMIT ${input.limit}`)
    return rows.map((row) => ({
      ...toFact(row),
      revision: row.revision,
      page: {
        id: row.pageId,
        kind: row.kind,
        title: row.title,
        slug: row.slug,
        visibility: row.visibility,
        readers: row.readers
      }
    }))
  }

  async revisionContents(
    orgId: OrgId,
    refs: readonly { pageId: string; revision: number }[]
  ): Promise<Map<string, string>> {
    if (refs.length === 0) return new Map()
    const rows = await this.db.organizationKnowledgeRevision.findMany({
      where: {
        knowledge: { orgId },
        OR: refs.map((ref) => ({ knowledgeId: ref.pageId, revision: ref.revision }))
      },
      select: { knowledgeId: true, revision: true, content: true }
    })
    return new Map(rows.map((row) => [handbookRevisionKey(row.knowledgeId, row.revision), row.content]))
  }

  async recordRead(orgId: OrgId, pageId: string, agentId: string, at: Date): Promise<void> {
    // Both rows are fenced on the organization in the statement, so a foreign page or agent counts nothing.
    await this.db.$executeRaw(Prisma.sql`
      INSERT INTO "handbook_use" ("pageId", "agentId", "day", "reads")
      SELECT k."id", a."id", ${day(at)}::date, 1
      FROM "organization_knowledge" k, "agent" a
      WHERE k."id" = ${pageId}::uuid AND k."orgId" = ${orgId} AND a."id" = ${agentId}::uuid AND a."orgId" = ${orgId}
      ON CONFLICT ("pageId", "agentId", "day") DO UPDATE SET "reads" = "handbook_use"."reads" + 1`)
  }

  async rebuild(
    orgId: OrgId,
    pageId?: string,
    now = new Date()
  ): Promise<{ pages: number; facts: number; locations: number }> {
    const pages = await this.db.organizationKnowledge.findMany({
      where: { orgId, kind: { in: [...HANDBOOK_PAGE_KINDS] }, ...(pageId ? { id: pageId } : {}) },
      select: { id: true },
      orderBy: { id: 'asc' }
    })
    const total = { pages: pages.length, facts: 0, locations: 0 }
    for (const page of pages) {
      const done = await withAmbientTx(this.db, (tx) => rebuildPageFacts(tx, page.id, now), { timeout: 60_000 })
      total.facts += done.facts
      total.locations += done.locations
    }
    return total
  }

  async indexStalePages(
    input: { since?: Date; after?: string; limit?: number; now?: Date } = {}
  ): Promise<{ pages: number; last: string | null }> {
    const stale = await this.db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT k."id" FROM "organization_knowledge" k
      WHERE k."kind" IN ('organization', 'channels', 'people', 'topic')
        ${input.since ? Prisma.sql`AND k."updatedAt" >= ${input.since}` : Prisma.empty}
        ${input.after ? Prisma.sql`AND k."id" > ${input.after}::uuid` : Prisma.empty}
        AND NOT EXISTS (
          SELECT 1 FROM "handbook_fact" f
          JOIN "handbook_fact_location" l ON l."factId" = f."id"
          WHERE f."pageId" = k."id" AND l."revision" = k."currentRevision")
      ORDER BY k."id"
      LIMIT ${input.limit ?? 500}`)
    for (const page of stale) await withAmbientTx(this.db, (tx) => indexPageFacts(tx, page.id, input.now ?? new Date()))
    return { pages: stale.length, last: stale[stale.length - 1]?.id ?? null }
  }
}
