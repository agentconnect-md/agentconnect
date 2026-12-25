// PgArtifactShareRepo — latest artifact links and public folder addresses; revision links stay off (D45).
import { randomUUID } from 'node:crypto'
import { Prisma, type ArtifactShare } from '../../generated/prisma/client.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import type {
  ArtifactFolderRecord,
  ArtifactFolderShareRecord,
  ArtifactLinkByToken,
  ArtifactLinkRecord,
  ArtifactRecord,
  ArtifactShareAudience,
  ArtifactShareObject,
  ArtifactSharePageQuery,
  ArtifactShareRecord,
  ArtifactShareRepo,
  ArtifactShareTarget,
  ArtifactShareToken,
  ArtifactShareTurnOn,
  ArtifactShareTurnOnResult
} from '../ports.js'
import { holdArtifactTree, refreshArtifactGeneralAccess, refreshGeneralAccess } from './artifact-general-access.js'
import { WITH_ACCESS, toArtifact } from './artifact.repo.js'
import { WITH_FOLDER, toFolder } from './artifact-folder.repo.js'

function toLink(row: ArtifactShare): ArtifactLinkRecord {
  return {
    id: row.id,
    orgId: row.orgId,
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

function toShare(row: ArtifactShare): ArtifactShareRecord {
  if (row.artifactId === null) throw new Error('a folder link read as an artifact link')
  return { ...toLink(row), artifactId: row.artifactId, kind: row.kind, revisionNumber: row.revisionNumber }
}

function toFolderShare(row: ArtifactShare): ArtifactFolderShareRecord {
  if (row.folderId === null) throw new Error('an artifact link read as a folder link')
  return { ...toLink(row), folderId: row.folderId }
}

const targetWhere = (artifactId: string, target: ArtifactShareTarget): Prisma.ArtifactShareWhereInput => ({
  artifactId,
  legacy: false,
  kind: target.kind,
  revisionNumber: target.kind === 'latest' ? null : target.revisionNumber
})

interface LockedTier {
  latestRevision: number
  generalAccess: string
  generalAccessOverride: boolean
  publicBlocked: boolean
}

/** The object a link row belongs to, under a share lock, with its general access then; undefined when it is gone. */
async function lockedTier(
  tx: PrismaLike,
  object: { artifactId: string } | { folderId: string },
  orgId: string
): Promise<LockedTier | undefined> {
  const rows =
    'artifactId' in object
      ? await tx.$queryRaw<Array<LockedTier>>`
          SELECT "latestRevision", "generalAccess"::text AS "generalAccess", "generalAccessOverride",
            "publicBlockedAt" IS NOT NULL AS "publicBlocked" FROM "artifact"
          WHERE "id" = ${object.artifactId}::uuid AND "orgId" = ${orgId} FOR SHARE`
      : await tx.$queryRaw<Array<LockedTier>>`
          SELECT 0 AS "latestRevision", "generalAccess"::text AS "generalAccess", "generalAccessOverride",
            "publicBlockedAt" IS NOT NULL AS "publicBlocked" FROM "artifact_folder"
          WHERE "id" = ${object.folderId}::uuid AND "orgId" = ${orgId} FOR SHARE`
  return rows[0]
}

type Settled =
  { state: 'forbidden' | 'needs-token' | 'gone' } | { state: 'live'; row: ArtifactShare; turnedOn: boolean }

/** The part of turning a link on that artifact links and folder addresses share, inside the caller's lock (§8.3). */
async function settleTurnOn(
  tx: PrismaLike,
  where: Prisma.ArtifactShareWhereInput,
  input: {
    mayTurnOn: boolean
    audience: ArtifactShareAudience
    enabledByIdentity: string
    fresh?: ArtifactShareToken
    /** A live `org` link becomes `public`: general access chose Anyone with the link. */
    switchToPublic: boolean
    insert: (id: string, fresh: ArtifactShareToken, at: Date) => Promise<number>
  }
): Promise<Settled> {
  const current = await tx.artifactShare.findFirst({ where })
  if (current?.revokedAt === null) {
    if (!input.switchToPublic || current.audience === 'public') return { state: 'live', row: current, turnedOn: false }
    // An older client's `org` link becomes the public one, in the same lock as the check.
    const switched = await tx.artifactShare.update({
      where: { id: current.id },
      data: { audience: 'public', enabledByIdentity: input.enabledByIdentity, updatedAt: new Date() }
    })
    return { state: 'live', row: switched, turnedOn: false }
  }
  if (!input.mayTurnOn) return { state: 'forbidden' }
  const at = new Date()
  if (current) {
    // A concurrent turn-on that got there first wins, and its audience stands.
    const [turned] = await tx.artifactShare.updateManyAndReturn({
      where: { id: current.id, revokedAt: { not: null } },
      data: { revokedAt: null, audience: input.audience, enabledByIdentity: input.enabledByIdentity, updatedAt: at }
    })
    if (turned) return { state: 'live', row: turned, turnedOn: true }
    const now = await tx.artifactShare.findUnique({ where: { id: current.id } })
    // Turned off again meanwhile: the caller starts over.
    return now?.revokedAt === null ? { state: 'live', row: now, turnedOn: false } : { state: 'needs-token' }
  }
  if (!input.fresh) return { state: 'needs-token' }
  const id = randomUUID()
  // The unique indexes settle a concurrent creation without aborting this transaction.
  const inserted = await input.insert(id, input.fresh, at)
  const row = await tx.artifactShare.findFirst({ where })
  if (!row) return { state: 'gone' }
  if (row.revokedAt !== null) return { state: 'needs-token' }
  return { state: 'live', row, turnedOn: inserted === 1 && row.id === id }
}

/** Give the row a new token under its lock, retiring the old one's hash; `legacy` for a legacy link, null when there is none. */
async function resetRow(
  tx: PrismaLike,
  owner: Prisma.Sql,
  orgId: string,
  id: string,
  token: ArtifactShareToken,
  at: Date
): Promise<ArtifactShare | 'legacy' | null> {
  const locked = await tx.$queryRaw<Array<{ tokenHash: string; legacy: boolean }>>`
    SELECT "tokenHash", "legacy" FROM "artifact_share"
    WHERE "id" = ${id}::uuid AND "orgId" = ${orgId} AND ${owner} FOR UPDATE`
  const current = locked[0]
  if (!current) return null
  if (current.legacy) return 'legacy'
  await tx.artifactShareRetiredToken.create({ data: { tokenHash: current.tokenHash, shareId: id, retiredAt: at } })
  return tx.artifactShare.update({
    where: { id },
    data: { tokenHash: token.tokenHash, sealedToken: token.sealedToken, displayTail: token.displayTail, updatedAt: at }
  })
}

const pageWhere = (cursor: ArtifactSharePageQuery['cursor']): Prisma.ArtifactShareWhereInput =>
  cursor
    ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
    : {}

export class PgArtifactShareRepo implements ArtifactShareRepo {
  constructor(private readonly db: PrismaLike) {}

  async turnOn(input: ArtifactShareTurnOn): Promise<ArtifactShareTurnOnResult> {
    return withAmbientTx(this.db, async (tx) => {
      // The share lock waits out a retention sweep holding the row, so the revision read below sees its outcome.
      const locked = await lockedTier(tx, { artifactId: input.artifactId }, input.orgId)
      const latestRevision = locked?.latestRevision
      // A sharing change that chose the link acts only while general access still says so, so racing changes agree (§8.3).
      const linkTier = locked?.generalAccess === 'link' && locked.generalAccessOverride
      const mayTurnOn = input.forLinkTier ? linkTier : input.mayTurnOn
      if (latestRevision === undefined || latestRevision === 0) return { state: 'gone' }
      if (locked?.publicBlocked && input.audience === 'public') return { state: 'public-blocked' }
      if (input.target.kind === 'revision') {
        const ready = await tx.artifactRevision.count({
          where: { artifactId: input.artifactId, number: input.target.revisionNumber, state: 'ready' }
        })
        if (ready === 0) return { state: 'gone' }
      }
      const revisionNumber = input.target.kind === 'latest' ? null : input.target.revisionNumber
      const settled = await settleTurnOn(
        tx,
        { ...targetWhere(input.artifactId, input.target), orgId: input.orgId },
        {
          mayTurnOn,
          audience: input.audience,
          enabledByIdentity: input.enabledByIdentity,
          ...(input.fresh ? { fresh: input.fresh } : {}),
          switchToPublic: !!input.forLinkTier && linkTier,
          insert: (id, fresh, at) => tx.$executeRaw`
          INSERT INTO "artifact_share" ("id", "orgId", "artifactId", "kind", "revisionNumber", "tokenHash", "sealedToken",
            "displayTail", "audience", "legacy", "createdByIdentity", "enabledByIdentity", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${input.orgId}, ${input.artifactId}::uuid, ${input.target.kind}::"ArtifactShareKind",
            ${revisionNumber}::int, ${fresh.tokenHash}, ${fresh.sealedToken}, ${fresh.displayTail},
            ${input.audience}::"ArtifactShareAudience", false, ${input.enabledByIdentity}, ${input.enabledByIdentity},
            ${at}, ${at})
          ON CONFLICT DO NOTHING`
        }
      )
      return settled.state === 'live'
        ? { state: 'live', share: toShare(settled.row), turnedOn: settled.turnedOn }
        : { state: settled.state }
    })
  }

  async turnOnFolder(input: {
    orgId: string
    folderId: string
    enabledByIdentity: string
    fresh?: ArtifactShareToken
  }): Promise<
    | { state: 'gone' | 'forbidden' | 'public-blocked' | 'needs-token' }
    | { state: 'live'; share: ArtifactFolderShareRecord; turnedOn: boolean }
  > {
    return withAmbientTx(this.db, async (tx) => {
      // As an artifact's `latest` link chosen by general access: only while the folder still says Anyone with the link.
      const locked = await lockedTier(tx, { folderId: input.folderId }, input.orgId)
      if (!locked) return { state: 'gone' }
      if (locked.publicBlocked) return { state: 'public-blocked' }
      const settled = await settleTurnOn(
        tx,
        { folderId: input.folderId, orgId: input.orgId },
        {
          mayTurnOn: locked.generalAccess === 'link' && locked.generalAccessOverride,
          audience: 'public',
          enabledByIdentity: input.enabledByIdentity,
          ...(input.fresh ? { fresh: input.fresh } : {}),
          switchToPublic: false,
          insert: (id, fresh, at) => tx.$executeRaw`
          INSERT INTO "artifact_share" ("id", "orgId", "folderId", "kind", "revisionNumber", "tokenHash", "sealedToken",
            "displayTail", "audience", "legacy", "createdByIdentity", "enabledByIdentity", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${input.orgId}, ${input.folderId}::uuid, 'latest'::"ArtifactShareKind", NULL,
            ${fresh.tokenHash}, ${fresh.sealedToken}, ${fresh.displayTail}, 'public'::"ArtifactShareAudience", false,
            ${input.enabledByIdentity}, ${input.enabledByIdentity}, ${at}, ${at})
          ON CONFLICT DO NOTHING`
        }
      )
      return settled.state === 'live'
        ? { state: 'live', share: toFolderShare(settled.row), turnedOn: settled.turnedOn }
        : { state: settled.state }
    })
  }

  async findFolder(orgId: string, folderId: string): Promise<ArtifactFolderShareRecord | null> {
    const row = await this.db.artifactShare.findFirst({ where: { orgId, folderId } })
    return row ? toFolderShare(row) : null
  }

  async getFolder(orgId: string, folderId: string, id: string): Promise<ArtifactFolderShareRecord | null> {
    const row = await this.db.artifactShare.findFirst({ where: { id, orgId, folderId } })
    return row ? toFolderShare(row) : null
  }

  async revokeFolder(orgId: string, folderId: string, id: string, at: Date): Promise<ArtifactFolderShareRecord | null> {
    await this.db.artifactShare.updateMany({
      where: { id, orgId, folderId, revokedAt: null },
      data: { revokedAt: at, updatedAt: at }
    })
    return this.getFolder(orgId, folderId, id)
  }

  async revokeFolderForTier(orgId: string, folderId: string, at: Date): Promise<number> {
    return withAmbientTx(this.db, async (tx) => {
      const tier = (await lockedTier(tx, { folderId }, orgId))?.generalAccess
      if (tier === undefined || tier === 'link') return 0
      const { count } = await tx.artifactShare.updateMany({
        where: { orgId, folderId, revokedAt: null },
        data: { revokedAt: at, updatedAt: at }
      })
      return count
    })
  }

  async resetFolder(
    orgId: string,
    folderId: string,
    id: string,
    token: ArtifactShareToken,
    at: Date
  ): Promise<ArtifactFolderShareRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      const row = await resetRow(tx, Prisma.sql`"folderId" = ${folderId}::uuid`, orgId, id, token, at)
      return row && row !== 'legacy' ? toFolderShare(row) : null
    })
  }

  async listActiveFoldersInOrg(
    orgId: string,
    page: ArtifactSharePageQuery
  ): Promise<Array<{ share: ArtifactFolderShareRecord; folder: ArtifactFolderRecord }>> {
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, folderId: { not: null }, revokedAt: null, ...pageWhere(page.cursor) },
      include: { folder: { include: WITH_FOLDER } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit
    })
    return rows.flatMap(({ folder, ...share }) =>
      folder ? [{ share: toFolderShare(share as ArtifactShare), folder: toFolder(folder) }] : []
    )
  }

  async find(orgId: string, artifactId: string, target: ArtifactShareTarget): Promise<ArtifactShareRecord | null> {
    const row = await this.db.artifactShare.findFirst({ where: { ...targetWhere(artifactId, target), orgId } })
    return row ? toShare(row) : null
  }

  async listActive(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]> {
    // D45: only the `latest` link opens, so a revision link an older control plane made is never shown.
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, artifactId, kind: 'latest', revokedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
    })
    return rows.map(toShare)
  }

  async listForArtifact(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]> {
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, artifactId, kind: 'latest', legacy: false },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }]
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
      where: {
        id,
        orgId,
        artifactId,
        kind: 'latest',
        revokedAt: null,
        ...(audience === 'public' ? { artifact: { publicBlockedAt: null } } : {})
      },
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
      const tier = (await lockedTier(tx, { artifactId }, orgId))?.generalAccess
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
      const row = await resetRow(tx, Prisma.sql`"artifactId" = ${artifactId}::uuid`, orgId, id, token, at)
      return row === null || row === 'legacy' ? row : toShare(row)
    })
  }

  async activeAudiences(
    orgId: string,
    artifactIds: readonly string[]
  ): Promise<Array<{ artifactId: string; audience: ArtifactShareAudience }>> {
    if (artifactIds.length === 0) return []
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, artifactId: { in: [...artifactIds] }, kind: 'latest', revokedAt: null },
      select: { artifactId: true, audience: true },
      distinct: ['artifactId', 'audience']
    })
    return rows.flatMap((row) => (row.artifactId ? [{ artifactId: row.artifactId, audience: row.audience }] : []))
  }

  async listActiveInOrg(
    orgId: string,
    audience: ArtifactShareAudience,
    page: ArtifactSharePageQuery
  ): Promise<Array<{ share: ArtifactShareRecord; artifact: ArtifactRecord }>> {
    const rows = await this.db.artifactShare.findMany({
      where: { orgId, audience, artifactId: { not: null }, kind: 'latest', revokedAt: null, ...pageWhere(page.cursor) },
      include: { artifact: { include: WITH_ACCESS } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: page.limit
    })
    return rows.flatMap(({ artifact, ...share }) =>
      artifact ? [{ share: toShare(share as ArtifactShare), artifact: toArtifact(artifact) }] : []
    )
  }

  async findByTokenHash(tokenHash: string): Promise<ArtifactLinkByToken | null> {
    const row = await this.db.artifactShare.findUnique({
      where: { tokenHash },
      include: { artifact: { include: WITH_ACCESS }, folder: { include: WITH_FOLDER } }
    })
    if (!row) return null
    const { artifact, folder, ...share } = row
    if (artifact) return { object: 'artifact', share: toShare(share as ArtifactShare), artifact: toArtifact(artifact) }
    return folder ? { object: 'folder', share: toFolderShare(share as ArtifactShare), folder: toFolder(folder) } : null
  }

  async isRetiredToken(tokenHash: string): Promise<boolean> {
    return (await this.db.artifactShareRetiredToken.count({ where: { tokenHash } })) > 0
  }

  async objectOfToken(tokenHash: string): Promise<ArtifactShareObject | null> {
    const select = { orgId: true, artifactId: true, folderId: true } as const
    const row =
      (await this.db.artifactShare.findUnique({ where: { tokenHash }, select })) ??
      (await this.db.artifactShareRetiredToken.findUnique({ where: { tokenHash }, select: { share: { select } } }))
        ?.share
    if (row?.artifactId) return { orgId: row.orgId, artifactId: row.artifactId }
    return row?.folderId ? { orgId: row.orgId, folderId: row.folderId } : null
  }

  async setPublicBlock(
    object: ArtifactShareObject,
    at: Date | null
  ): Promise<{ name: string; blockedAt: Date | null } | null> {
    return withAmbientTx(this.db, async (tx) => {
      await holdArtifactTree(tx, object.orgId)
      // The object's row lock orders this against a link being turned on, which reads the block under a share lock.
      const [row] =
        'artifactId' in object
          ? await tx.$queryRaw<Array<{ name: string; blockedAt: Date | null }>>`
              UPDATE "artifact" SET "publicBlockedAt" = CASE WHEN ${at}::timestamptz IS NULL THEN NULL
                ELSE COALESCE("publicBlockedAt", ${at}::timestamptz) END
              WHERE "id" = ${object.artifactId}::uuid AND "orgId" = ${object.orgId}
              RETURNING "title" AS "name", "publicBlockedAt" AS "blockedAt"`
          : await tx.$queryRaw<Array<{ name: string; blockedAt: Date | null }>>`
              UPDATE "artifact_folder" SET "publicBlockedAt" = CASE WHEN ${at}::timestamptz IS NULL THEN NULL
                ELSE COALESCE("publicBlockedAt", ${at}::timestamptz) END
              WHERE "id" = ${object.folderId}::uuid AND "orgId" = ${object.orgId}
              RETURNING "name", "publicBlockedAt" AS "blockedAt"`
      if (!row) return null
      if (!at) return row
      await tx.artifactShare.updateMany({
        where: { ...object, audience: 'public', revokedAt: null },
        data: { revokedAt: at, updatedAt: at }
      })
      // Anyone with the link becomes Restricted, whether it was the object's own or its folder's.
      if ('artifactId' in object) await refreshArtifactGeneralAccess(tx, object.orgId, object.artifactId)
      else await refreshGeneralAccess(tx, object.orgId)
      return row
    })
  }
}
