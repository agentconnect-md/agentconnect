// PgArtifactFolderRepo — folders of artifacts and the tree's closure (artifacts.md §4.1, §15).
import { randomUUID } from 'node:crypto'
import { holdArtifactTree, refreshGeneralAccess } from './artifact-general-access.js'
import { publicFolderTree } from './artifact-public-access.js'
import { Prisma } from '../../generated/prisma/client.js'
import type { ArtifactViewer } from '../../authorization/artifact-policy.js'
import {
  MAX_FOLDER_DEPTH,
  entriesAfterTransfer,
  principalKey,
  sameSharing,
  type SharingState
} from '../../authorization/artifact-roles.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import type {
  ArtifactFolderCursor,
  ArtifactFolderListQuery,
  ArtifactFolderRecord,
  ArtifactFolderRepo,
  ArtifactFolderTransferResult,
  NewArtifactFolder,
  SharingObserver
} from '../ports.js'
import {
  CHAIN_ROWS,
  FOLDER_ACCESS,
  accessRowOf,
  chainOf,
  entriesOf,
  folderPlaceWhere,
  folderRoleViewWhere,
  memberOwnerIdentity,
  sharingStateOf,
  toFolderSharing,
  writeEntries
} from './artifact.repo.js'

/** The relations every folder read includes: its own entries and the folders above it, depths 1 to the cap. */
export const WITH_FOLDER = {
  ...FOLDER_ACCESS,
  ancestry: { ...CHAIN_ROWS, where: { depth: { gte: 1, lte: MAX_FOLDER_DEPTH } } }
} as const satisfies Prisma.ArtifactFolderInclude

export type ArtifactFolderRow = Prisma.ArtifactFolderGetPayload<{ include: typeof WITH_FOLDER }>

export function toFolder(row: ArtifactFolderRow): ArtifactFolderRecord {
  return {
    ...toFolderSharing(row),
    parentId: row.parentId,
    folders: chainOf(row.ancestry),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/** Serializes the organization's tree changes, so a closure is never copied from a parent that is moving (§15). */
export const holdFolderTree = holdArtifactTree

/** A folder's level: 1 at the top, one more per folder above. */
async function levelOf(tx: PrismaLike, folderId: string): Promise<number> {
  return tx.artifactFolderPath.count({ where: { descendantId: folderId } })
}

/** The folder's row with its chain under its row lock; null when it is gone. */
async function lockedFolder(tx: PrismaLike, orgId: string, id: string): Promise<ArtifactFolderRow | null> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "artifact_folder" WHERE "id" = ${id}::uuid AND "orgId" = ${orgId} FOR UPDATE`
  if (locked.length === 0) return null
  return tx.artifactFolder.findUniqueOrThrow({ where: { id }, include: WITH_FOLDER })
}

/** Cut the folder and everything in it off from every folder above it, leaving the closure inside it whole. */
async function detachSubtree(tx: PrismaLike, id: string): Promise<void> {
  await tx.$executeRaw`
    DELETE FROM "artifact_folder_path"
    WHERE "descendantId" IN (SELECT "descendantId" FROM "artifact_folder_path" WHERE "ancestorId" = ${id}::uuid)
      AND "ancestorId" IN (SELECT "ancestorId" FROM "artifact_folder_path" WHERE "descendantId" = ${id}::uuid AND "depth" > 0)`
}

export class PgArtifactFolderRepo implements ArtifactFolderRepo {
  constructor(private readonly db: PrismaLike) {}

  async create(folder: NewArtifactFolder): Promise<ArtifactFolderRecord | 'parent-gone' | 'too-deep'> {
    return withAmbientTx(this.db, async (tx) => {
      await holdFolderTree(tx, folder.orgId)
      if (folder.parentId !== null) {
        const parent = await tx.artifactFolder.findFirst({
          where: { id: folder.parentId, orgId: folder.orgId },
          select: { id: true }
        })
        if (!parent) return 'parent-gone'
        if ((await levelOf(tx, parent.id)) >= MAX_FOLDER_DEPTH) return 'too-deep'
      }
      const id = randomUUID()
      const sharing = folder.sharing
      await tx.artifactFolder.create({
        data: {
          id,
          orgId: folder.orgId,
          name: folder.name,
          ownerIdentity: folder.ownerIdentity,
          parentId: folder.parentId,
          generalAccessOverride: folder.parentId === null,
          generalAccessProvider: folder.externalProvider,
          generalAccessScopeId: folder.externalScopeId,
          externalProvider: folder.externalProvider,
          externalScopeId: folder.externalScopeId,
          ...(sharing
            ? {
                generalAccess: sharing.generalAccess,
                generalAccessRole: sharing.generalAccessRole,
                listed: sharing.listed,
                editorsCanShare: sharing.editorsCanShare,
                access: { create: sharing.entries.map((entry) => accessRowOf(folder.orgId, entry)) }
              }
            : {})
        }
      })
      // Itself at depth 0, then each of the parent's rows one deeper.
      await tx.$executeRaw`
        INSERT INTO "artifact_folder_path" ("ancestorId", "descendantId", "depth")
        SELECT ${id}::uuid, ${id}::uuid, 0
        UNION ALL
        SELECT "ancestorId", ${id}::uuid, "depth" + 1 FROM "artifact_folder_path"
        WHERE "descendantId" = ${folder.parentId}::uuid`
      await refreshGeneralAccess(tx, folder.orgId)
      return toFolder(await tx.artifactFolder.findUniqueOrThrow({ where: { id }, include: WITH_FOLDER }))
    })
  }

  async get(orgId: string, id: string): Promise<ArtifactFolderRecord | null> {
    const row = await this.db.artifactFolder.findFirst({ where: { id, orgId }, include: WITH_FOLDER })
    return row ? toFolder(row) : null
  }

  async rename(orgId: string, id: string, name: string): Promise<ArtifactFolderRecord | null> {
    const updated = await this.db.artifactFolder.updateManyAndReturn({
      where: { id, orgId },
      data: { name, updatedAt: new Date() }
    })
    return updated[0] ? this.get(orgId, id) : null
  }

  async move(
    orgId: string,
    id: string,
    parentId: string | null,
    dryRun = false,
    observe?: SharingObserver<ArtifactFolderRecord>
  ): Promise<ArtifactFolderRecord | 'parent-gone' | 'cycle' | 'too-deep' | null> {
    return withAmbientTx(this.db, async (tx) => {
      await holdFolderTree(tx, orgId)
      const folder = await tx.artifactFolder.findFirst({ where: { id, orgId }, select: { parentId: true } })
      if (!folder) return null
      const current = async () =>
        toFolder(await tx.artifactFolder.findUniqueOrThrow({ where: { id }, include: WITH_FOLDER }))
      if (folder.parentId === parentId) return current()
      let parentLevel = 0
      if (parentId !== null) {
        const parent = await tx.artifactFolder.findFirst({ where: { id: parentId, orgId }, select: { id: true } })
        if (!parent) return 'parent-gone'
        // The destination is the folder itself or in it exactly when the folder is one of its ancestors.
        const inside = await tx.artifactFolderPath.count({ where: { ancestorId: id, descendantId: parentId } })
        if (inside > 0) return 'cycle'
        parentLevel = await levelOf(tx, parentId)
      }
      const below = await tx.artifactFolderPath.aggregate({ where: { ancestorId: id }, _max: { depth: true } })
      if (parentLevel + 1 + (below._max.depth ?? 0) > MAX_FOLDER_DEPTH) return 'too-deep'
      const before = await current()
      if (dryRun) return before
      await detachSubtree(tx, id)
      // Every folder above the destination becomes an ancestor of everything in the moved folder.
      await tx.$executeRaw`
        INSERT INTO "artifact_folder_path" ("ancestorId", "descendantId", "depth")
        SELECT above."ancestorId", inside."descendantId", above."depth" + inside."depth" + 1
        FROM "artifact_folder_path" above CROSS JOIN "artifact_folder_path" inside
        WHERE above."descendantId" = ${parentId}::uuid AND inside."ancestorId" = ${id}::uuid`
      await tx.artifactFolder.update({
        where: { id },
        data: { parentId, generalAccessOverride: false, updatedAt: new Date() }
      })
      await refreshGeneralAccess(tx, orgId)
      const after = await current()
      observe?.(before, after)
      return after
    })
  }

  async delete(orgId: string, id: string): Promise<{ artifacts: number; folders: number } | null> {
    return withAmbientTx(this.db, async (tx) => {
      await holdFolderTree(tx, orgId)
      const locked = await lockedFolder(tx, orgId, id)
      if (!locked) return null
      const [artifacts, folders] = await Promise.all([
        tx.artifact.count({ where: { folderId: id } }),
        tx.artifactFolder.count({ where: { parentId: id } })
      ])
      // What was in it keeps its own subtree; the foreign keys put its direct content at the top level, and its rows cascade.
      await tx.artifact.updateMany({ where: { folderId: id }, data: { generalAccessOverride: false } })
      await tx.artifactFolder.updateMany({ where: { parentId: id }, data: { generalAccessOverride: false } })
      await detachSubtree(tx, id)
      await tx.artifactFolder.delete({ where: { id } })
      await refreshGeneralAccess(tx, orgId)
      return { artifacts, folders }
    })
  }

  async list(
    viewer: ArtifactViewer,
    query: ArtifactFolderListQuery,
    page: { limit: number; cursor?: ArtifactFolderCursor }
  ): Promise<ArtifactFolderRecord[]> {
    const { cursor } = page
    const rows = await this.db.artifactFolder.findMany({
      where: {
        AND: [
          folderRoleViewWhere(viewer),
          ...(query.place ? [folderPlaceWhere(viewer, query.place)] : []),
          ...(query.parentId !== undefined ? [{ parentId: query.parentId }] : []),
          ...(cursor ? [{ OR: [{ name: { gt: cursor.name } }, { name: cursor.name, id: { gt: cursor.id } }] }] : [])
        ]
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: page.limit,
      include: WITH_FOLDER
    })
    return rows.map(toFolder)
  }

  async listChildren(
    orgId: string,
    parentId: string,
    page: { limit: number; cursor?: ArtifactFolderCursor },
    publicRootId: string
  ): Promise<ArtifactFolderRecord[]> {
    const { cursor } = page
    const allowed = await this.db.$queryRaw<Array<{ id: string }>>`${publicFolderTree(orgId, publicRootId)}
      SELECT f."id" FROM "artifact_folder" f JOIN public_folders p ON f."id" = p."id"
      WHERE f."parentId" = ${parentId}::uuid
      ${cursor ? Prisma.sql`AND (f."name", f."id") > (${cursor.name}, ${cursor.id}::uuid)` : Prisma.empty}
      ORDER BY f."name", f."id" LIMIT ${page.limit}`
    const rows = await this.db.artifactFolder.findMany({
      where: {
        orgId,
        parentId,
        id: { in: allowed.map((row) => row.id) },
        ...(cursor ? { OR: [{ name: { gt: cursor.name } }, { name: cursor.name, id: { gt: cursor.id } }] } : {})
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: page.limit,
      include: WITH_FOLDER
    })
    return rows.map(toFolder)
  }

  async isInside(orgId: string, ancestorId: string, id: string): Promise<boolean> {
    return (
      (await this.db.artifactFolderPath.count({
        where: { ancestorId, descendantId: id, depth: { gt: 0 }, descendant: { orgId } }
      })) > 0
    )
  }

  async getPublicDescendant(orgId: string, publicRootId: string, id: string): Promise<ArtifactFolderRecord | null> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`${publicFolderTree(orgId, publicRootId)}
      SELECT "id" FROM public_folders WHERE "id" = ${id}::uuid`
    return rows.length ? this.get(orgId, id) : null
  }

  async changeSharing(
    orgId: string,
    id: string,
    change: (state: SharingState, link: 'public' | null) => SharingState,
    byIdentity?: string,
    observe?: SharingObserver<ArtifactFolderRecord>
  ): Promise<ArtifactFolderRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      await holdArtifactTree(tx, orgId)
      const row = await lockedFolder(tx, orgId, id)
      if (!row) return null
      // The public address as it stands now, read under the lock, as an artifact's `latest` link is (§8.3).
      const link = await tx.artifactShare.findFirst({ where: { folderId: id }, select: { revokedAt: true } })
      const before = toFolder(row)
      const current = sharingStateOf(before)
      const next = change(current, link && link.revokedAt === null ? 'public' : null)
      if (sameSharing(current, next)) return before
      await writeEntries(tx, orgId, row, next.entries, byIdentity ?? null, 'folderId')
      const updated = await tx.artifactFolder.update({
        where: { id },
        include: WITH_FOLDER,
        data: {
          generalAccessOverride: next.generalAccessOverride ?? true,
          generalAccessProvider: next.externalProvider,
          generalAccessScopeId: next.externalScopeId,
          generalAccessSourceId: next.generalAccessOverride !== false ? null : row.generalAccessSourceId,
          generalAccess: next.generalAccess,
          generalAccessRole: next.generalAccessRole,
          listed: next.listed,
          editorsCanShare: next.editorsCanShare,
          updatedAt: new Date()
        }
      })
      await refreshGeneralAccess(tx, orgId)
      const after = toFolder(updated)
      observe?.(before, after)
      return after
    })
  }

  async transferOwnership(
    orgId: string,
    id: string,
    from: string | null,
    to: string,
    observe?: SharingObserver<ArtifactFolderRecord>
  ): Promise<ArtifactFolderTransferResult | null> {
    return withAmbientTx(this.db, async (tx) => {
      const row = await lockedFolder(tx, orgId, id)
      if (!row) return null
      if (row.ownerIdentity !== from) return { state: 'changed' }
      const key = principalKey({ kind: 'identity', identity: to })
      if (!row.access.some((entry) => entry.principalKey === key)) return { state: 'not-on-list' }
      if ((await memberOwnerIdentity(tx, orgId, to)) !== to) return { state: 'not-a-member' }
      // What is in it keeps its owners (§15): only the folder changes hands.
      await writeEntries(tx, orgId, row, entriesAfterTransfer(entriesOf(row.access), from, to), null, 'folderId')
      const updated = await tx.artifactFolder.update({
        where: { id },
        include: WITH_FOLDER,
        data: { ownerIdentity: to, updatedAt: new Date() }
      })
      const folder = toFolder(updated)
      observe?.(toFolder(row), folder)
      return { state: 'transferred', folder }
    })
  }
}
