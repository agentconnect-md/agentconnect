// PgArtifactShareRepo — an artifact's links (artifacts.md §4, §8.3): one row per artifact, kind and revision, its token sealed beside its peppered hash.
import { randomUUID } from 'node:crypto'
import type { ArtifactShare, Prisma } from '../../generated/prisma/client.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import type {
  ArtifactRecord,
  ArtifactShareAudience,
  ArtifactSharePageQuery,
  ArtifactShareRecord,
  ArtifactShareRepo,
  ArtifactShareTarget,
  ArtifactShareToken,
  ArtifactShareTurnOn,
  ArtifactShareTurnOnResult
} from '../ports.js'
import { WITH_ACCESS, toArtifact } from './artifact.repo.js'

function toShare(row: ArtifactShare): ArtifactShareRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    artifactId: row.artifactId,
    kind: row.kind,
    revisionNumber: row.revisionNumber,
    displayTail: row.displayTail,
    audience: row.audience,
    legacy: row.legacy,
    sealedToken: row.sealedToken,
    createdByIdentity: row.createdByIdentity,
    enabledByIdentity: row.enabledByIdentity,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revokedAt: row.revokedAt
  }
}

const targetWhere = (artifactId: string, target: ArtifactShareTarget): Prisma.ArtifactShareWhereInput => ({
  artifactId,
  legacy: false,
  kind: target.kind,
  revisionNumber: target.kind === 'latest' ? null : target.revisionNumber
})

export class PgArtifactShareRepo implements ArtifactShareRepo {
  constructor(private readonly db: PrismaLike) {}

  async turnOn(input: ArtifactShareTurnOn): Promise<ArtifactShareTurnOnResult> {
    return withAmbientTx(this.db, async (tx) => {
      // The share lock waits out a retention sweep holding the row, so the revision read below sees its outcome.
      const locked = await tx.$queryRaw<Array<{ latestRevision: number; generalAccess: string }>>`
        SELECT "latestRevision", "generalAccess"::text AS "generalAccess" FROM "artifact"
        WHERE "id" = ${input.artifactId}::uuid AND "orgId" = ${input.orgId} FOR SHARE`
      const latestRevision = locked[0]?.latestRevision
      // A sharing change that chose the link acts only while general access still says so, so racing changes agree (§8.3).
      const linkTier = locked[0]?.generalAccess === 'link'
      const mayTurnOn = input.forLinkTier ? linkTier : input.mayTurnOn
      if (latestRevision === undefined || latestRevision === 0) return { state: 'gone' }
      if (input.target.kind === 'revision') {
        const ready = await tx.artifactRevision.count({
          where: { artifactId: input.artifactId, number: input.target.revisionNumber, state: 'ready' }
        })
        if (ready === 0) return { state: 'gone' }
      }
      const where = { ...targetWhere(input.artifactId, input.target), orgId: input.orgId }
      const current = await tx.artifactShare.findFirst({ where })
      if (current?.revokedAt === null) {
        if (!input.forLinkTier || !linkTier || current.audience === 'public') {
          return { state: 'live', share: toShare(current), turnedOn: false }
        }
        // An older client's `org` link becomes the public one, in the same lock as the check.
        const switched = await tx.artifactShare.update({
          where: { id: current.id },
          data: { audience: 'public', enabledByIdentity: input.enabledByIdentity, updatedAt: new Date() }
        })
        return { state: 'live', share: toShare(switched), turnedOn: false }
      }
      if (!mayTurnOn) return { state: 'forbidden' }
      const at = new Date()
      if (current) {
        // A concurrent turn-on that got there first wins, and its audience stands.
        const [turned] = await tx.artifactShare.updateManyAndReturn({
          where: { id: current.id, revokedAt: { not: null } },
          data: { revokedAt: null, audience: input.audience, enabledByIdentity: input.enabledByIdentity, updatedAt: at }
        })
        if (turned) return { state: 'live', share: toShare(turned), turnedOn: true }
        const now = await tx.artifactShare.findUnique({ where: { id: current.id } })
        // Turned off again meanwhile: the caller starts over.
        return now?.revokedAt === null
          ? { state: 'live', share: toShare(now), turnedOn: false }
          : { state: 'needs-token' }
      }
      if (!input.fresh) return { state: 'needs-token' }
      const id = randomUUID()
      const revisionNumber = input.target.kind === 'latest' ? null : input.target.revisionNumber
      // The partial unique indexes settle a concurrent creation without aborting this transaction.
      const inserted = await tx.$executeRaw`
        INSERT INTO "artifact_share" ("id", "orgId", "artifactId", "kind", "revisionNumber", "tokenHash", "sealedToken",
          "displayTail", "audience", "legacy", "createdByIdentity", "enabledByIdentity", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${input.orgId}, ${input.artifactId}::uuid, ${input.target.kind}::"ArtifactShareKind",
          ${revisionNumber}::int, ${input.fresh.tokenHash}, ${input.fresh.sealedToken}, ${input.fresh.displayTail},
          ${input.audience}::"ArtifactShareAudience", false, ${input.enabledByIdentity}, ${input.enabledByIdentity},
          ${at}, ${at})
        ON CONFLICT DO NOTHING`
      const row = await tx.artifactShare.findFirst({ where })
      if (!row) return { state: 'gone' }
      if (row.revokedAt !== null) return { state: 'needs-token' }
      return { state: 'live', share: toShare(row), turnedOn: inserted === 1 && row.id === id }
    })
  }

  async find(orgId: string, artifactId: string, target: ArtifactShareTarget): Promise<ArtifactShareRecord | null> {
    const row = await this.db.artifactShare.findFirst({ where: { ...targetWhere(artifactId, target), orgId } })
    return row ? toShare(row) : null
  }

  async listActive(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]> {
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, artifactId, revokedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    })
    return rows.map(toShare)
  }

  async listForArtifact(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]> {
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, artifactId, OR: [{ legacy: false }, { revokedAt: null }] },
      orderBy: [
        { legacy: 'asc' },
        { kind: 'asc' },
        { revisionNumber: { sort: 'desc', nulls: 'first' } },
        { createdAt: 'desc' },
        { id: 'desc' }
      ]
    })
    return rows.map(toShare)
  }

  async get(orgId: string, artifactId: string, id: string): Promise<ArtifactShareRecord | null> {
    const row = await this.db.artifactShare.findFirst({ where: { id, orgId, artifactId } })
    return row ? toShare(row) : null
  }

  async setAudience(
    orgId: string,
    artifactId: string,
    id: string,
    audience: ArtifactShareAudience,
    enabledByIdentity: string
  ): Promise<ArtifactShareRecord | null> {
    const updated = await this.db.artifactShare.updateManyAndReturn({
      where: { id, orgId, artifactId, revokedAt: null },
      data: { audience, enabledByIdentity, updatedAt: new Date() }
    })
    return updated[0] ? toShare(updated[0]) : null
  }

  async revoke(orgId: string, artifactId: string, id: string, at: Date): Promise<ArtifactShareRecord | null> {
    await this.db.artifactShare.updateMany({
      where: { id, orgId, artifactId, revokedAt: null },
      data: { revokedAt: at, updatedAt: at }
    })
    return this.get(orgId, artifactId, id)
  }

  async revokeLatestForTier(orgId: string, artifactId: string, at: Date): Promise<number> {
    return withAmbientTx(this.db, async (tx) => {
      const locked = await tx.$queryRaw<Array<{ generalAccess: string }>>`
        SELECT "generalAccess"::text AS "generalAccess" FROM "artifact"
        WHERE "id" = ${artifactId}::uuid AND "orgId" = ${orgId} FOR SHARE`
      const tier = locked[0]?.generalAccess
      if (tier === undefined || tier === 'link') return 0
      const keep = tier === 'organization' ? { audience: { not: 'org' as const } } : {}
      const { count } = await tx.artifactShare.updateMany({
        where: { orgId, artifactId, kind: 'latest', revokedAt: null, ...keep },
        data: { revokedAt: at, updatedAt: at }
      })
      return count
    })
  }

  async reset(
    orgId: string,
    artifactId: string,
    id: string,
    token: ArtifactShareToken,
    at: Date
  ): Promise<ArtifactShareRecord | 'legacy' | null> {
    return withAmbientTx(this.db, async (tx) => {
      const locked = await tx.$queryRaw<Array<{ tokenHash: string; legacy: boolean }>>`
        SELECT "tokenHash", "legacy" FROM "artifact_share"
        WHERE "id" = ${id}::uuid AND "orgId" = ${orgId} AND "artifactId" = ${artifactId}::uuid FOR UPDATE`
      const current = locked[0]
      if (!current) return null
      if (current.legacy) return 'legacy'
      await tx.artifactShareRetiredToken.create({ data: { tokenHash: current.tokenHash, shareId: id, retiredAt: at } })
      const row = await tx.artifactShare.update({
        where: { id },
        data: {
          tokenHash: token.tokenHash,
          sealedToken: token.sealedToken,
          displayTail: token.displayTail,
          updatedAt: at
        }
      })
      return toShare(row)
    })
  }

  async activeAudiences(
    orgId: string,
    artifactIds: readonly string[]
  ): Promise<Array<{ artifactId: string; audience: ArtifactShareAudience }>> {
    if (artifactIds.length === 0) return []
    return this.db.artifactShare.findMany({
      where: { orgId, artifactId: { in: [...artifactIds] }, revokedAt: null },
      select: { artifactId: true, audience: true },
      distinct: ['artifactId', 'audience']
    })
  }

  async listActiveInOrg(
    orgId: string,
    audience: ArtifactShareAudience,
    page: ArtifactSharePageQuery
  ): Promise<Array<{ share: ArtifactShareRecord; artifact: ArtifactRecord }>> {
    const cursor = page.cursor
    const rows = await this.db.artifactShare.findMany({
      where: {
        orgId,
        audience,
        revokedAt: null,
        ...(cursor
          ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
          : {})
      },
      include: { artifact: { include: WITH_ACCESS } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit
    })
    return rows.map(({ artifact, ...share }) => ({ share: toShare(share), artifact: toArtifact(artifact) }))
  }

  async findByTokenHash(tokenHash: string): Promise<{ share: ArtifactShareRecord; artifact: ArtifactRecord } | null> {
    const row = await this.db.artifactShare.findUnique({
      where: { tokenHash },
      include: { artifact: { include: WITH_ACCESS } }
    })
    if (!row) return null
    const { artifact, ...share } = row
    return { share: toShare(share), artifact: toArtifact(artifact) }
  }

  async isRetiredToken(tokenHash: string): Promise<boolean> {
    return (await this.db.artifactShareRetiredToken.count({ where: { tokenHash } })) > 0
  }
}
