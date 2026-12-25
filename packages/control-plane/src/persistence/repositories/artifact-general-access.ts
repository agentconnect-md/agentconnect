import { Prisma } from '../../generated/prisma/client.js'
import { type PrismaLike } from '../prisma.js'

// Sharing and tree writes take this lock before row locks, so propagation and moves commit together.
export async function holdArtifactTree(tx: PrismaLike, orgId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['artifact-folder-tree', orgId])}, 0))`
}

// The closest explicit ancestor supplies one tier, role and scope; an unconfigured root is private.
export async function refreshGeneralAccess(tx: PrismaLike, orgId: string): Promise<void> {
  await tx.$executeRaw`
    WITH effective AS (
      SELECT f."id", source."id" AS source_id,
        COALESCE(source."generalAccess", 'restricted'::"ArtifactGeneralAccess") AS tier,
        COALESCE(source."generalAccessRole", 'viewer'::"ArtifactRole") AS role,
        source."generalAccessProvider" AS provider, source."generalAccessScopeId" AS scope
      FROM "artifact_folder" f LEFT JOIN LATERAL (
        SELECT a.* FROM "artifact_folder_path" p JOIN "artifact_folder" a ON a."id" = p."ancestorId"
        WHERE p."descendantId" = f."id" AND p."depth" > 0 AND a."generalAccessOverride" AND a."orgId" = f."orgId"
        ORDER BY p."depth" LIMIT 1
      ) source ON true WHERE f."orgId" = ${orgId} AND NOT f."generalAccessOverride"
    ) UPDATE "artifact_folder" f SET "generalAccess" = e.tier, "generalAccessRole" = e.role,
      "generalAccessProvider" = e.provider, "generalAccessScopeId" = e.scope,
      "generalAccessSourceId" = e.source_id, "listed" = (e.tier = 'organization')
    FROM effective e WHERE f."id" = e."id" AND
      (f."generalAccess", f."generalAccessRole", f."generalAccessProvider", f."generalAccessScopeId", f."generalAccessSourceId")
      IS DISTINCT FROM (e.tier, e.role, e.provider, e.scope, e.source_id)`
  // Folders in a blocked one inherit its new tier, so the effective tiers are worked out again.
  if ((await closeBlocked(tx, 'artifact_folder', orgId)) > 0) return refreshGeneralAccess(tx, orgId)
  await refreshArtifactGeneralAccess(tx, orgId)
  await tx.$executeRaw`
    UPDATE "artifact_share" s SET "revokedAt" = now() WHERE s."orgId" = ${orgId} AND s."revokedAt" IS NULL AND
      EXISTS (SELECT 1 FROM "artifact_folder" f WHERE f."id" = s."folderId" AND NOT f."generalAccessOverride")`
}

// What the operator blocked is Restricted by its own choice, never public through a folder, so lifting a block opens nothing (§8.5).
function closeBlocked(
  tx: PrismaLike,
  table: 'artifact' | 'artifact_folder',
  orgId: string,
  id: string | null = null
): Promise<number> {
  return tx.$executeRaw`
    UPDATE ${Prisma.raw(`"${table}"`)} SET "generalAccess" = 'restricted', "generalAccessRole" = 'viewer',
      "generalAccessOverride" = true, "generalAccessSourceId" = NULL, "listed" = false
    WHERE "orgId" = ${orgId} AND "publicBlockedAt" IS NOT NULL AND "generalAccess" = 'link'
      AND (${id}::uuid IS NULL OR "id" = ${id}::uuid)`
}

// A single publish or move touches only that artifact; folder propagation refreshes all inheriting artifacts.
export async function refreshArtifactGeneralAccess(
  tx: PrismaLike,
  orgId: string,
  artifactId: string | null = null
): Promise<void> {
  await tx.$executeRaw`
    WITH effective AS (
      SELECT a."id", COALESCE(f."generalAccess", 'restricted'::"ArtifactGeneralAccess") AS tier,
        COALESCE(f."generalAccessRole", 'viewer'::"ArtifactRole") AS role,
        f."generalAccessProvider" AS provider, f."generalAccessScopeId" AS scope,
        CASE WHEN f."generalAccessOverride" THEN f."id" ELSE f."generalAccessSourceId" END AS source_id
      FROM "artifact" a LEFT JOIN "artifact_folder" f ON f."id" = a."folderId" AND f."orgId" = a."orgId"
      WHERE a."orgId" = ${orgId} AND NOT a."generalAccessOverride" AND (${artifactId}::uuid IS NULL OR a."id" = ${artifactId}::uuid)
    ) UPDATE "artifact" a SET "generalAccess" = e.tier, "generalAccessRole" = e.role,
      "generalAccessProvider" = e.provider, "generalAccessScopeId" = e.scope,
      "generalAccessSourceId" = e.source_id, "listed" = (e.tier = 'organization')
    FROM effective e WHERE a."id" = e."id" AND
      (a."generalAccess", a."generalAccessRole", a."generalAccessProvider", a."generalAccessScopeId", a."generalAccessSourceId")
      IS DISTINCT FROM (e.tier, e.role, e.provider, e.scope, e.source_id)`
  await closeBlocked(tx, 'artifact', orgId, artifactId)
  // A move never carries the item's previous standalone link into its new audience.
  await tx.$executeRaw`
    UPDATE "artifact_share" s SET "revokedAt" = now() WHERE s."orgId" = ${orgId} AND s."revokedAt" IS NULL
      AND (${artifactId}::uuid IS NULL OR s."artifactId" = ${artifactId}::uuid)
      AND EXISTS (SELECT 1 FROM "artifact" a WHERE a."id" = s."artifactId" AND NOT a."generalAccessOverride")`
}
