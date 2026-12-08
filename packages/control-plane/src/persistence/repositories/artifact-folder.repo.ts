// PgArtifactFolderRepo — folders of artifacts and the tree's closure (artifacts.md §4.1, §15).
import { randomUUID } from 'node:crypto'
import { Prisma } from '../../generated/prisma/client.js'
import { MAX_FOLDER_DEPTH } from '../../authorization/artifact-roles.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import type { ArtifactFolderRecord, ArtifactFolderRepo, NewArtifactFolder } from '../ports.js'
import { CHAIN_ROWS, FOLDER_ACCESS, accessRowOf, chainOf, toFolderSharing } from './artifact.repo.js'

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
export async function holdFolderTree(tx: PrismaLike, orgId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['artifact-folder-tree', orgId])}, 0))`
}

/** A folder's level: 1 at the top, one more per folder above. */
async function levelOf(tx: PrismaLike, folderId: string): Promise<number> {
  return tx.artifactFolderPath.count({ where: { descendantId: folderId } })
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
      return toFolder(await tx.artifactFolder.findUniqueOrThrow({ where: { id }, include: WITH_FOLDER }))
    })
  }

  async get(orgId: string, id: string): Promise<ArtifactFolderRecord | null> {
    const row = await this.db.artifactFolder.findFirst({ where: { id, orgId }, include: WITH_FOLDER })
    return row ? toFolder(row) : null
  }
}
