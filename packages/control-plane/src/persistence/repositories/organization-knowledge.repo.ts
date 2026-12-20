import { createHash } from 'node:crypto'
import type {
  ManagedSkill,
  ManagedSkillRevision,
  OrganizationKnowledge,
  OrganizationKnowledgeRevision,
  OrganizationSuggestion
} from '../../generated/prisma/client.js'
import { Prisma } from '../../generated/prisma/client.js'
import type {
  ManagedSkillRecord,
  ManagedSkillRevisionRecord,
  OrganizationArtifactProvenance,
  OrganizationKnowledgeRecord,
  OrganizationKnowledgeRepo,
  OrganizationRecordKind,
  OrganizationKnowledgeRevisionRecord,
  OrganizationSuggestionRecord,
  OrganizationSuggestionState,
  SuggestionRef,
  KnowledgeReader,
  KnowledgeVisibilityInput
} from '../ports.js'
import { OrgId } from '../../domain/ids.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import { bumpAgentsReferencingManagedSkill } from './organization-environment-fence.js'

/** Why a suggestion still pending was rejected (organization-handbook.md §8). */
export const SUGGESTIONS_CLOSED_REASON = 'organization knowledge no longer takes suggestions'

/** The organization record's kinds; every other kind, `topic` included, is no record entry. */
export const RECORD_KINDS = ['organization', 'channels', 'people'] as const satisfies readonly OrganizationRecordKind[]

type KnowledgeWithRevision = OrganizationKnowledge & { revisions: OrganizationKnowledgeRevision[] }
type SkillWithRevision = ManagedSkill & { revisions: ManagedSkillRevision[] }

/** The agents' read filter: entries visible to `agentId` within its own scope; People left out with outsiders (§15.1, §15.3, §17), topic pages always, since only the `handbook/*` frames state an audience (organization-handbook.md §5.1). */
function readerWhere(reader: KnowledgeReader | undefined) {
  if (!reader) return {}
  return {
    OR: [
      { visibility: 'selected' as const, readers: { has: reader.agentId } },
      { visibility: 'all' as const, ...(reader.entryIds ? { id: { in: [...reader.entryIds] } } : {}) }
    ],
    kind: { notIn: reader.withOutsiders ? ['people' as const, 'topic' as const] : ['topic' as const] }
  }
}

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

const writerKindOf = (value: OrganizationKnowledgeRevision['writerKind']) =>
  value === 'getting_to_know' ? ('getting-to-know' as const) : value

function toKnowledgeRevision(row: OrganizationKnowledgeRevision): OrganizationKnowledgeRevisionRecord {
  return {
    knowledgeId: row.knowledgeId,
    revision: row.revision,
    content: row.content,
    summary: row.summary,
    tags: row.tags,
    digest: row.digest,
    source: row.source,
    publication: row.publication,
    sourceAgentId: row.sourceAgentId,
    sourceDreamId: row.sourceDreamId,
    sourceCandidateId: row.sourceCandidateId,
    sourceSessionIds: row.sourceSessionIds,
    createdByUserId: row.createdByUserId,
    reviewedByUserId: row.reviewedByUserId,
    writerKind: writerKindOf(row.writerKind),
    createdAt: row.createdAt
  }
}

export function toKnowledge(row: KnowledgeWithRevision): OrganizationKnowledgeRecord {
  const revision = row.revisions[0]
  if (!revision) throw new Error(`organization knowledge ${row.id} has no current revision`)
  return {
    id: row.id,
    orgId: OrgId(row.orgId),
    title: row.title,
    currentRevision: row.currentRevision,
    archivedAt: row.archivedAt,
    archivedByUserId: row.archivedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    kind: row.kind,
    visibility: row.visibility,
    readers: row.readers,
    readersFollowAssistantMode: row.readersFollowAssistantMode,
    slug: row.slug,
    description: row.description,
    content: revision.content,
    summary: revision.summary,
    tags: revision.tags,
    digest: revision.digest,
    source: revision.source,
    publication: revision.publication,
    sourceAgentId: revision.sourceAgentId,
    sourceDreamId: revision.sourceDreamId,
    sourceCandidateId: revision.sourceCandidateId,
    sourceSessionIds: revision.sourceSessionIds,
    createdByUserId: revision.createdByUserId,
    reviewedByUserId: revision.reviewedByUserId,
    writerKind: writerKindOf(revision.writerKind),
    revisionCreatedAt: revision.createdAt
  }
}

function toSkillRevision(row: ManagedSkillRevision): ManagedSkillRevisionRecord {
  return {
    managedSkillId: row.managedSkillId,
    revision: row.revision,
    archive: new Uint8Array(row.archive),
    digest: row.digest,
    compressedBytes: row.compressedBytes,
    expandedBytes: row.expandedBytes,
    fileCount: row.fileCount,
    manifest: row.manifest as Record<string, unknown>,
    source: row.source,
    sourceAgentId: row.sourceAgentId,
    sourceDreamId: row.sourceDreamId,
    sourceCandidateId: row.sourceCandidateId,
    sourceSessionIds: row.sourceSessionIds,
    createdByUserId: row.createdByUserId,
    reviewedByUserId: row.reviewedByUserId,
    createdAt: row.createdAt
  }
}

function toSkill(row: SkillWithRevision): ManagedSkillRecord {
  const revision = row.revisions[0]
  if (!revision) throw new Error(`managed skill ${row.id} has no current revision`)
  return {
    id: row.id,
    orgId: OrgId(row.orgId),
    name: row.name,
    description: row.description,
    currentRevision: row.currentRevision,
    archivedAt: row.archivedAt,
    archivedByUserId: row.archivedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    digest: revision.digest,
    compressedBytes: revision.compressedBytes,
    expandedBytes: revision.expandedBytes,
    fileCount: revision.fileCount,
    manifest: revision.manifest as Record<string, unknown>
  }
}

function toSuggestion(row: OrganizationSuggestion): OrganizationSuggestionRecord {
  return {
    id: row.id,
    orgId: OrgId(row.orgId),
    sourceAgentId: row.sourceAgentId,
    sourceDaemonId: row.sourceDaemonId,
    dreamId: row.dreamId,
    candidateId: row.candidateId,
    source: row.source,
    autoPublish: row.autoPublish,
    kind: row.kind,
    operation: row.operation,
    targetArtifactId: row.targetArtifactId,
    targetRevision: row.targetRevision,
    title: row.title,
    summary: row.summary,
    tags: row.tags,
    digest: row.digest,
    contentBytes: row.contentBytes,
    sessionIds: row.sessionIds,
    state: row.state,
    reviewedByUserId: row.reviewedByUserId,
    reviewedAt: row.reviewedAt,
    reviewReason: row.reviewReason,
    acceptedArtifactId: row.acceptedArtifactId,
    acceptedArtifactRevision: row.acceptedArtifactRevision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

function provenanceData(provenance: OrganizationArtifactProvenance) {
  return {
    source: provenance.source,
    // A person's own write, a restore included, is `manual`; nothing else is vouched for here (organization-handbook.md §7.1).
    publication: provenance.source === 'manual' ? ('manual' as const) : ('unknown' as const),
    sourceAgentId: provenance.sourceAgentId ?? null,
    sourceDreamId: provenance.sourceDreamId ?? null,
    sourceCandidateId: provenance.sourceCandidateId ?? null,
    sourceSessionIds: provenance.sourceSessionIds ?? [],
    createdByUserId: provenance.createdByUserId ?? null,
    reviewedByUserId: provenance.reviewedByUserId ?? null
  }
}

export const currentKnowledgeInclude = {
  revisions: { orderBy: { revision: 'desc' as const }, take: 1 }
}

const currentSkillInclude = {
  revisions: { orderBy: { revision: 'desc' as const }, take: 1 }
}

type RevisionSource = Pick<OrganizationKnowledgeRevisionRecord, 'sourceAgentId' | 'sourceDreamId' | 'sourceCandidateId'>
const revisionSourceKey = (agentId: string, dreamId: string, candidateId: string) =>
  `${agentId}:${dreamId}:${candidateId}`

/** Which of these revisions an accepted marked suggestion produced, found through their source ids (§16.3). */
async function autoPublishedKeys(db: PrismaLike, orgId: string, rows: RevisionSource[]): Promise<Set<string>> {
  const refs = rows.flatMap((row) =>
    row.sourceAgentId && row.sourceDreamId && row.sourceCandidateId
      ? [{ sourceAgentId: row.sourceAgentId, dreamId: row.sourceDreamId, candidateId: row.sourceCandidateId }]
      : []
  )
  if (refs.length === 0) return new Set()
  const marked = await db.organizationSuggestion.findMany({
    where: { orgId, kind: 'knowledge', state: 'accepted', autoPublish: true, OR: refs },
    select: { sourceAgentId: true, dreamId: true, candidateId: true }
  })
  return new Set(marked.map((row) => revisionSourceKey(row.sourceAgentId, row.dreamId, row.candidateId)))
}

function isAutoPublished(keys: Set<string>, row: RevisionSource): boolean {
  return (
    row.sourceAgentId !== null &&
    row.sourceDreamId !== null &&
    row.sourceCandidateId !== null &&
    keys.has(revisionSourceKey(row.sourceAgentId, row.sourceDreamId, row.sourceCandidateId))
  )
}

async function withAutoPublished<T extends RevisionSource>(
  db: PrismaLike,
  orgId: string,
  rows: T[]
): Promise<(T & { autoPublished: boolean })[]> {
  const keys = await autoPublishedKeys(db, orgId, rows)
  return rows.map((row) => ({ ...row, autoPublished: isAutoPublished(keys, row) }))
}

export class PgOrganizationKnowledgeRepo implements OrganizationKnowledgeRepo {
  constructor(private readonly db: PrismaLike) {}

  async listKnowledge(
    orgId: OrgId,
    includeArchived = false,
    reader?: KnowledgeReader
  ): Promise<OrganizationKnowledgeRecord[]> {
    const rows = await this.db.organizationKnowledge.findMany({
      where: { orgId, ...(includeArchived ? {} : { archivedAt: null }), ...readerWhere(reader) },
      include: currentKnowledgeInclude,
      orderBy: { updatedAt: 'desc' }
    })
    return withAutoPublished(this.db, orgId, rows.map(toKnowledge))
  }

  async getKnowledge(orgId: OrgId, id: string): Promise<OrganizationKnowledgeRecord | null> {
    // The org filter rides the unique lookup (extended where): a cross-org id
    // is indistinguishable from a missing row (org-scoped-data-layer.md §3).
    const row = await this.db.organizationKnowledge.findUnique({
      where: { id, orgId },
      include: currentKnowledgeInclude
    })
    if (!row) return null
    const [record] = await withAutoPublished(this.db, orgId, [toKnowledge(row)])
    return record ?? null
  }

  async listKnowledgeRevisions(id: string): Promise<OrganizationKnowledgeRevisionRecord[]> {
    const parent = await this.db.organizationKnowledge.findUnique({ where: { id }, select: { orgId: true } })
    if (!parent) return []
    const rows = (
      await this.db.organizationKnowledgeRevision.findMany({
        where: { knowledgeId: id },
        orderBy: { revision: 'desc' }
      })
    ).map(toKnowledgeRevision)
    return withAutoPublished(this.db, parent.orgId, rows)
  }

  async searchKnowledge(
    orgId: OrgId,
    input: { query: string; tags?: string[]; limit: number; reader?: KnowledgeReader }
  ): Promise<OrganizationKnowledgeRecord[]> {
    const query = input.query.trim()
    const reader = input.reader
    const like = `%${query}%`
    const tags = input.tags ?? []
    const rows = await this.db.$queryRaw<
      Array<
        OrganizationKnowledge & {
          content: string
          summary: string | null
          tags: string[]
          digest: string
          source: OrganizationKnowledgeRecord['source']
          publication: OrganizationKnowledgeRecord['publication']
          writerKind: OrganizationKnowledgeRevision['writerKind']
          sourceAgentId: string | null
          sourceDreamId: string | null
          sourceCandidateId: string | null
          sourceSessionIds: string[]
          createdByUserId: string | null
          reviewedByUserId: string | null
          revisionCreatedAt: Date
        }
      >
    >(Prisma.sql`
      SELECT k.*,
             r."content", r."summary", r."tags", r."digest", r."source", r."publication",
             r."sourceAgentId", r."sourceDreamId", r."sourceCandidateId",
             r."sourceSessionIds", r."createdByUserId", r."reviewedByUserId", r."writerKind",
             r."createdAt" AS "revisionCreatedAt"
      FROM "organization_knowledge" k
      JOIN "organization_knowledge_revision" r
        ON r."knowledgeId" = k."id" AND r."revision" = k."currentRevision"
      WHERE k."orgId" = ${orgId}
        AND k."archivedAt" IS NULL
        AND (${tags.length === 0} OR r."tags" @> ${tags}::text[])
        AND (
          ${reader === undefined}
          OR (k."visibility" = 'selected' AND k."readers" @> ARRAY[${reader?.agentId ?? ''}]::text[])
          OR (k."visibility" = 'all' AND (${reader?.entryIds === undefined} OR k."id"::text = ANY(${[...(reader?.entryIds ?? [])]}::text[])))
        )
        AND NOT (${reader !== undefined} AND k."kind" = 'topic')
        AND NOT (${reader?.withOutsiders === true} AND k."kind" = 'people')
        AND (
          k."title" ILIKE ${like}
          OR r."content" ILIKE ${like}
          OR coalesce(r."summary", '') ILIKE ${like}
          OR to_tsvector('simple', coalesce(r."content", '') || ' ' || coalesce(r."summary", ''))
             @@ websearch_to_tsquery('simple', ${query})
        )
      ORDER BY
        CASE WHEN lower(k."title") = lower(${query}) THEN 0
             WHEN k."title" ILIKE ${`${query}%`} THEN 1 ELSE 2 END,
        ts_rank(
          to_tsvector('simple', k."title" || ' ' || coalesce(r."summary", '') || ' ' || r."content"),
          websearch_to_tsquery('simple', ${query})
        ) DESC,
        k."updatedAt" DESC
      LIMIT ${input.limit}
    `)
    return rows.map((row) => ({
      id: row.id,
      orgId: OrgId(row.orgId),
      title: row.title,
      currentRevision: row.currentRevision,
      archivedAt: row.archivedAt,
      archivedByUserId: row.archivedByUserId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      kind: row.kind,
      visibility: row.visibility,
      readers: row.readers,
      readersFollowAssistantMode: row.readersFollowAssistantMode,
      slug: row.slug,
      description: row.description,
      content: row.content,
      summary: row.summary,
      tags: row.tags,
      digest: row.digest,
      source: row.source,
      publication: row.publication,
      sourceAgentId: row.sourceAgentId,
      sourceDreamId: row.sourceDreamId,
      sourceCandidateId: row.sourceCandidateId,
      sourceSessionIds: row.sourceSessionIds,
      createdByUserId: row.createdByUserId,
      reviewedByUserId: row.reviewedByUserId,
      writerKind: writerKindOf(row.writerKind),
      revisionCreatedAt: row.revisionCreatedAt
    }))
  }

  async createKnowledge(
    orgId: OrgId,
    input: { title: string; content: string; summary?: string; tags?: string[]; visibility?: KnowledgeVisibilityInput },
    provenance: OrganizationArtifactProvenance
  ): Promise<OrganizationKnowledgeRecord> {
    const row = await this.db.organizationKnowledge.create({
      data: {
        orgId,
        title: input.title,
        ...(input.visibility
          ? {
              visibility: input.visibility.visibility,
              readers: input.visibility.visibility === 'selected' ? input.visibility.readers : []
            }
          : {}),
        revisions: {
          create: {
            revision: 1,
            content: input.content,
            summary: input.summary ?? null,
            tags: input.tags ?? [],
            digest: sha256(input.content),
            ...provenanceData(provenance)
          }
        }
      },
      include: currentKnowledgeInclude
    })
    return toKnowledge(row)
  }

  async updateKnowledge(
    orgId: OrgId,
    id: string,
    expectedRevision: number,
    input: { title: string; content: string; summary?: string; tags?: string[] },
    provenance: OrganizationArtifactProvenance
  ): Promise<OrganizationKnowledgeRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      const nextRevision = expectedRevision + 1
      // The org fence rides the revision CAS: a cross-org id misses it exactly
      // like a stale `expectedRevision` (null), before any revision row is written.
      const updated = await tx.organizationKnowledge.updateMany({
        where: { id, orgId, currentRevision: expectedRevision },
        data: { title: input.title, currentRevision: nextRevision }
      })
      if (updated.count === 0) return null
      await tx.organizationKnowledgeRevision.create({
        data: {
          knowledgeId: id,
          revision: nextRevision,
          content: input.content,
          summary: input.summary ?? null,
          tags: input.tags ?? [],
          digest: sha256(input.content),
          ...provenanceData(provenance)
        }
      })
      const row = await tx.organizationKnowledge.findUniqueOrThrow({
        where: { id, orgId },
        include: currentKnowledgeInclude
      })
      return toKnowledge(row)
    })
  }

  async setKnowledgeArchived(
    orgId: OrgId,
    id: string,
    archived: boolean,
    byUserId?: string
  ): Promise<OrganizationKnowledgeRecord> {
    // Org-fenced update: a cross-org id throws the same P2025 as a missing row.
    const row = await this.db.organizationKnowledge.update({
      where: { id, orgId },
      data: archived
        ? { archivedAt: new Date(), archivedByUserId: byUserId ?? null }
        : { archivedAt: null, archivedByUserId: null },
      include: currentKnowledgeInclude
    })
    const [record] = await withAutoPublished(this.db, orgId, [toKnowledge(row)])
    return record!
  }

  async setKnowledgeVisibility(
    orgId: OrgId,
    id: string,
    input: KnowledgeVisibilityInput
  ): Promise<OrganizationKnowledgeRecord | null> {
    // A hand edit makes People's list the person's: the switch no longer touches it (§5.16).
    const updated = await this.db.organizationKnowledge.updateMany({
      where: { id, orgId },
      data: {
        visibility: input.visibility,
        readers: input.visibility === 'selected' ? input.readers : [],
        readersFollowAssistantMode: false
      }
    })
    if (updated.count === 0) return null
    return this.getKnowledge(orgId, id)
  }

  async existingKnowledgeIds(orgId: OrgId, ids: readonly string[]): Promise<string[]> {
    const unique = [...new Set(ids)]
    if (unique.length === 0) return []
    const rows = await this.db.organizationKnowledge.findMany({
      where: { orgId, id: { in: unique } },
      select: { id: true }
    })
    const found = new Set(rows.map((row) => row.id))
    return unique.filter((id) => found.has(id))
  }

  async listManagedSkills(orgId: OrgId, includeArchived = false): Promise<ManagedSkillRecord[]> {
    return (
      await this.db.managedSkill.findMany({
        where: { orgId, ...(includeArchived ? {} : { archivedAt: null }) },
        include: currentSkillInclude,
        orderBy: { updatedAt: 'desc' }
      })
    ).map(toSkill)
  }

  async getManagedSkill(orgId: OrgId, id: string): Promise<ManagedSkillRecord | null> {
    // Org-fenced point read; every caller's `row.orgId !== …` post-filter moves here.
    const row = await this.db.managedSkill.findUnique({ where: { id, orgId }, include: currentSkillInclude })
    return row ? toSkill(row) : null
  }

  async getManagedSkillRevision(id: string, revision: number): Promise<ManagedSkillRevisionRecord | null> {
    const row = await this.db.managedSkillRevision.findUnique({
      where: { managedSkillId_revision: { managedSkillId: id, revision } }
    })
    return row ? toSkillRevision(row) : null
  }

  async listManagedSkillRevisions(id: string): Promise<ManagedSkillRevisionRecord[]> {
    return (
      await this.db.managedSkillRevision.findMany({
        where: { managedSkillId: id },
        orderBy: { revision: 'desc' }
      })
    ).map(toSkillRevision)
  }

  async setManagedSkillArchived(
    orgId: OrgId,
    id: string,
    archived: boolean,
    byUserId?: string
  ): Promise<ManagedSkillRecord> {
    return withAmbientTx(this.db, async (tx) => {
      // Org-fenced update: a cross-org id throws the same P2025 as a missing row.
      const row = await tx.managedSkill.update({
        where: { id, orgId },
        data: archived
          ? { archivedAt: new Date(), archivedByUserId: byUserId ?? null }
          : { archivedAt: null, archivedByUserId: null },
        include: currentSkillInclude
      })
      // The assembler DROPS an archived bundle from `AgentSpec.managedSkills` and
      // puts it back on restore, so both directions change the resolved spec of
      // every agent that enabled it. Bump them in this transaction, or the daemon
      // refuses the new content at the unchanged revision and keeps refusing it
      // (organization-secrets-and-variables.md §7).
      await bumpAgentsReferencingManagedSkill(tx, row.orgId, row.id)
      return toSkill(row)
    })
  }

  async closePendingSuggestions(now: Date): Promise<number> {
    const { count } = await this.db.organizationSuggestion.updateMany({
      where: { state: 'pending' },
      data: { state: 'rejected', reviewedAt: now, reviewReason: SUGGESTIONS_CLOSED_REASON }
    })
    return count
  }

  async settleSuggestions(
    orgId: OrgId,
    candidates: readonly SuggestionRef[],
    now: Date
  ): Promise<(SuggestionRef & { state: 'accepted' | 'rejected' })[]> {
    if (candidates.length === 0) return []
    const refs = candidates.map(({ sourceAgentId, dreamId, candidateId }) => ({ sourceAgentId, dreamId, candidateId }))
    // Closed before it is read, so an acceptance an older replica is committing is waited for and then reported.
    await this.db.organizationSuggestion.updateMany({
      where: { orgId, state: 'pending', OR: refs },
      data: { state: 'rejected', reviewedAt: now, reviewReason: SUGGESTIONS_CLOSED_REASON }
    })
    const accepted = await this.db.organizationSuggestion.findMany({
      where: { orgId, state: 'accepted', OR: refs },
      select: { sourceAgentId: true, dreamId: true, candidateId: true }
    })
    const keys = new Set(accepted.map((row) => revisionSourceKey(row.sourceAgentId, row.dreamId, row.candidateId)))
    return candidates.map(({ sourceAgentId, dreamId, candidateId, source }) => ({
      sourceAgentId,
      dreamId,
      candidateId,
      ...(source !== undefined ? { source } : {}),
      state: keys.has(revisionSourceKey(sourceAgentId, dreamId, candidateId)) ? 'accepted' : 'rejected'
    }))
  }

  async listSuggestions(
    orgId: OrgId,
    filters: { kind?: 'knowledge' | 'skill'; state?: OrganizationSuggestionState; query?: string } = {}
  ): Promise<OrganizationSuggestionRecord[]> {
    const query = filters.query?.trim()
    return (
      await this.db.organizationSuggestion.findMany({
        where: {
          orgId,
          ...(filters.kind ? { kind: filters.kind } : {}),
          ...(filters.state ? { state: filters.state } : {}),
          ...(query
            ? {
                OR: [
                  { title: { contains: query, mode: 'insensitive' as const } },
                  { summary: { contains: query, mode: 'insensitive' as const } }
                ]
              }
            : {})
        },
        orderBy: { createdAt: 'desc' },
        take: 200
      })
    ).map(toSuggestion)
  }

  async getSuggestion(orgId: OrgId, id: string): Promise<OrganizationSuggestionRecord | null> {
    // Org-fenced point read: a cross-org id is indistinguishable from a missing row.
    const row = await this.db.organizationSuggestion.findUnique({ where: { id, orgId } })
    return row ? toSuggestion(row) : null
  }

  async rejectSuggestion(
    orgId: OrgId,
    id: string,
    reviewedByUserId: string | undefined,
    reason?: string
  ): Promise<OrganizationSuggestionRecord> {
    // Org fence on the write AND on the read-back below: a cross-org id writes
    // nothing and then throws the same P2025 as a missing row.
    await this.db.organizationSuggestion.updateMany({
      where: { id, orgId, state: 'pending' },
      data: {
        state: 'rejected',
        reviewedByUserId: reviewedByUserId ?? null,
        reviewedAt: new Date(),
        reviewReason: reason ?? null
      }
    })
    return toSuggestion(await this.db.organizationSuggestion.findUniqueOrThrow({ where: { id, orgId } }))
  }
}
