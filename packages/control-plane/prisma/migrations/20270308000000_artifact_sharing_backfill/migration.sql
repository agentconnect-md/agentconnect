-- artifacts.md §16.1: every artifact moves to general access and People with access once; `migratedSharing` is the same mapping in code.
WITH "link" AS (
  SELECT DISTINCT ON ("artifactId") "artifactId", "audience"
  FROM "artifact_share"
  WHERE "kind" = 'latest' AND "revokedAt" IS NULL
  ORDER BY "artifactId", "createdAt" DESC
)
UPDATE "artifact" a SET
  "generalAccess" = (CASE
    WHEN l."audience" = 'public' THEN 'link'
    WHEN l."audience" = 'org' OR a."visibility" = 'org' THEN 'organization'
    WHEN a."visibility" = 'external' AND a."externalScopeId" IS NOT NULL THEN 'conversation'
    ELSE 'restricted'
  END)::"ArtifactGeneralAccess",
  -- Organization-visible and channel-scoped members can change it today; a link alone gives viewing.
  "generalAccessRole" = (CASE
    WHEN l."audience" = 'public' THEN 'viewer'
    WHEN l."audience" = 'org' AND a."visibility" <> 'org' THEN 'viewer'
    WHEN a."visibility" = 'org' THEN 'editor'
    WHEN a."visibility" = 'external' AND a."externalScopeId" IS NOT NULL THEN 'editor'
    ELSE 'viewer'
  END)::"ArtifactRole",
  "listed" = (a."visibility" = 'org' AND (l."audience" IS NULL OR l."audience" = 'org')),
  -- Those members cannot make it public today, so editors may not share it.
  "editorsCanShare" = a."visibility" NOT IN ('org', 'external')
FROM "artifact" b
LEFT JOIN "link" l ON l."artifactId" = b."id"
WHERE a."id" = b."id";

-- An agent's editors keep editing an `editors` artifact.
INSERT INTO "artifact_access" ("id", "orgId", "artifactId", "principal", "agentId", "principalKey", "role")
SELECT gen_random_uuid(), "orgId", "id", 'agent_editors', "editorsAgentId", 'agent-editors:' || "editorsAgentId"::text, 'editor'
FROM "artifact"
WHERE "visibility" = 'editors' AND "editorsAgentId" IS NOT NULL
ON CONFLICT ("artifactId", "principalKey") DO NOTHING;

-- A wider link took general access, so the narrower audience with the higher role goes on the list.
INSERT INTO "artifact_access" ("id", "orgId", "artifactId", "principal", "principalKey", "role")
SELECT gen_random_uuid(), a."orgId", a."id", 'organization', 'organization', 'editor'
FROM "artifact" a
JOIN "artifact_share" s ON s."artifactId" = a."id" AND s."kind" = 'latest' AND s."revokedAt" IS NULL
WHERE a."visibility" = 'org' AND s."audience" = 'public'
ON CONFLICT ("artifactId", "principalKey") DO NOTHING;

INSERT INTO "artifact_access" ("id", "orgId", "artifactId", "principal", "externalProvider", "externalScopeId", "principalKey", "role")
SELECT gen_random_uuid(), a."orgId", a."id", 'conversation', a."externalProvider", a."externalScopeId",
       'conversation:' || a."externalProvider" || ':' || a."externalScopeId"::text, 'editor'
FROM "artifact" a
JOIN "artifact_share" s ON s."artifactId" = a."id" AND s."kind" = 'latest' AND s."revokedAt" IS NULL
WHERE a."visibility" = 'external' AND a."externalProvider" IS NOT NULL AND a."externalScopeId" IS NOT NULL
ON CONFLICT ("artifactId", "principalKey") DO NOTHING;
