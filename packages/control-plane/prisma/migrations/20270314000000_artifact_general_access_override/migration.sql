-- D53: reset old nested defaults to inheritance; preserve root settings, fixed notes and matching live latest links.
ALTER TABLE "artifact" ADD COLUMN "generalAccessOverride" boolean NOT NULL DEFAULT true,
  ADD COLUMN "generalAccessProvider" text,
  ADD COLUMN "generalAccessScopeId" uuid,
  ADD COLUMN "generalAccessSourceId" uuid;
ALTER TABLE "artifact_folder" ADD COLUMN "generalAccessOverride" boolean NOT NULL DEFAULT true,
  ADD COLUMN "generalAccessProvider" text,
  ADD COLUMN "generalAccessScopeId" uuid,
  ADD COLUMN "generalAccessSourceId" uuid;
UPDATE "artifact" SET "generalAccessProvider" = "externalProvider", "generalAccessScopeId" = "externalScopeId";
UPDATE "artifact_folder" SET "generalAccessProvider" = "externalProvider", "generalAccessScopeId" = "externalScopeId";

UPDATE "artifact_folder" f SET "generalAccessOverride" = false
WHERE f."parentId" IS NOT NULL AND f."kind" IS DISTINCT FROM 'notes'
  AND NOT EXISTS (
    SELECT 1 FROM "artifact_share" s WHERE s."folderId" = f."id" AND s."orgId" = f."orgId"
      AND s."kind" = 'latest' AND NOT s."legacy" AND s."revokedAt" IS NULL
      AND s."audience" = 'public' AND f."generalAccess" = 'link'
  );
UPDATE "artifact" a SET "generalAccessOverride" = false
WHERE a."folderId" IS NOT NULL AND a."notesAgentId" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "artifact_share" s WHERE s."artifactId" = a."id" AND s."orgId" = a."orgId"
      AND s."kind" = 'latest' AND NOT s."legacy" AND s."revokedAt" IS NULL
      AND ((s."audience" = 'public' AND a."generalAccess" = 'link')
        OR (s."audience" = 'org' AND a."generalAccess" = 'organization'))
  );

-- Every unconfigured folder takes the closest retained ancestor's exact audience, never a tier ranking.
WITH effective AS (
  SELECT f."id", source."id" AS source_id,
    COALESCE(source."generalAccess", 'restricted'::"ArtifactGeneralAccess") AS tier,
    COALESCE(source."generalAccessRole", 'viewer'::"ArtifactRole") AS role,
    source."generalAccessProvider" AS provider, source."generalAccessScopeId" AS scope
  FROM "artifact_folder" f LEFT JOIN LATERAL (
    SELECT a.* FROM "artifact_folder_path" p JOIN "artifact_folder" a ON a."id" = p."ancestorId"
    WHERE p."descendantId" = f."id" AND p."depth" > 0 AND a."generalAccessOverride" AND a."orgId" = f."orgId"
    ORDER BY p."depth" LIMIT 1
  ) source ON true WHERE NOT f."generalAccessOverride"
) UPDATE "artifact_folder" f SET "generalAccess" = e.tier, "generalAccessRole" = e.role,
  "generalAccessProvider" = e.provider, "generalAccessScopeId" = e.scope,
  "generalAccessSourceId" = e.source_id, "listed" = (e.tier = 'organization')
FROM effective e WHERE f."id" = e."id";

WITH effective AS (
  SELECT a."id", COALESCE(f."generalAccess", 'restricted'::"ArtifactGeneralAccess") AS tier,
    COALESCE(f."generalAccessRole", 'viewer'::"ArtifactRole") AS role,
    f."generalAccessProvider" AS provider, f."generalAccessScopeId" AS scope,
    CASE WHEN f."generalAccessOverride" THEN f."id" ELSE f."generalAccessSourceId" END AS source_id
  FROM "artifact" a LEFT JOIN "artifact_folder" f ON f."id" = a."folderId" AND f."orgId" = a."orgId"
  WHERE NOT a."generalAccessOverride"
) UPDATE "artifact" a SET "generalAccess" = e.tier, "generalAccessRole" = e.role,
  "generalAccessProvider" = e.provider, "generalAccessScopeId" = e.scope,
  "generalAccessSourceId" = e.source_id, "listed" = (e.tier = 'organization')
FROM effective e WHERE a."id" = e."id";

-- Inheriting items cannot keep an old standalone capability; retained explicit links are untouched.
UPDATE "artifact_share" s SET "revokedAt" = now()
WHERE s."revokedAt" IS NULL AND (
  EXISTS (SELECT 1 FROM "artifact" a WHERE a."id" = s."artifactId" AND NOT a."generalAccessOverride") OR
  EXISTS (SELECT 1 FROM "artifact_folder" f WHERE f."id" = s."folderId" AND NOT f."generalAccessOverride")
);
