import { Prisma } from '../../generated/prisma/client.js'

// Every path segment must be public through its own live source; a private intermediate folder hides its subtree.
export function publicFolderTree(orgId: string, rootId: string): Prisma.Sql {
  return Prisma.sql`WITH RECURSIVE public_folders AS (
    SELECT f."id", f."id" AS source_id FROM "artifact_folder" f
    WHERE f."id" = ${rootId}::uuid AND f."orgId" = ${orgId} AND f."publicBlockedAt" IS NULL
      AND f."generalAccess" = 'link' AND f."generalAccessOverride"
      AND EXISTS (SELECT 1 FROM "artifact_share" s WHERE s."folderId" = f."id"
        AND s."orgId" = f."orgId" AND s."kind" = 'latest' AND s."audience" = 'public'
        AND NOT s."legacy" AND s."revokedAt" IS NULL)
    UNION ALL
    SELECT f."id", CASE WHEN f."generalAccessOverride" THEN f."id" ELSE p.source_id END
    FROM "artifact_folder" f JOIN public_folders p ON f."parentId" = p."id"
    WHERE f."orgId" = ${orgId} AND f."publicBlockedAt" IS NULL AND f."generalAccess" = 'link' AND (
      (NOT f."generalAccessOverride" AND f."generalAccessSourceId" = p.source_id) OR
      (f."generalAccessOverride" AND EXISTS (SELECT 1 FROM "artifact_share" s WHERE s."folderId" = f."id"
        AND s."orgId" = f."orgId" AND s."kind" = 'latest' AND s."audience" = 'public'
        AND NOT s."legacy" AND s."revokedAt" IS NULL)))
  )`
}

// Listing, opening and signing use the same current link/source predicate, including explicit public children.
export function publicArtifacts(orgId: string, rootId: string): Prisma.Sql {
  return Prisma.sql`${publicFolderTree(orgId, rootId)}, public_artifacts AS (
    SELECT a."id", a."folderId", a."updatedAt" FROM "artifact" a
    JOIN public_folders p ON a."folderId" = p."id"
    WHERE a."orgId" = ${orgId} AND a."publicBlockedAt" IS NULL AND a."latestRevision" > 0 AND a."generalAccess" = 'link' AND (
      (NOT a."generalAccessOverride" AND a."generalAccessSourceId" = p.source_id) OR
      (a."generalAccessOverride" AND EXISTS (SELECT 1 FROM "artifact_share" s WHERE s."artifactId" = a."id"
        AND s."orgId" = a."orgId" AND s."kind" = 'latest' AND s."audience" = 'public'
        AND NOT s."legacy" AND s."revokedAt" IS NULL)))
  )`
}
