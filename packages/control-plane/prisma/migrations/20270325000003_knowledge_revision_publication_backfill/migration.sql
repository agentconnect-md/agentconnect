-- organization-handbook.md §7.1: classify each revision still `unknown`; one statement that changes nothing on a second run, so it runs again before "organization_suggestion" is dropped.
WITH "classified" AS (
  SELECT r."knowledgeId", r."revision",
    CASE
      -- A person wrote it, and no suggestion says it produced this revision.
      WHEN r."source" = 'manual' AND c."claims" = 0 THEN 'manual'
      -- The mark decides, never a missing reviewer (organization-knowledge.md §16.3).
      WHEN r."source" IN ('dream', 'agent') AND c."claims" = 1 AND c."agrees" AND c."automatic" THEN 'automatic'
      WHEN r."source" IN ('dream', 'agent') AND c."claims" = 1 AND c."agrees" THEN 'reviewed'
      -- Nothing matches, or the revision and the suggestions disagree.
      ELSE 'unknown'
    END::"OrganizationKnowledgePublication" AS "publication"
  FROM "organization_knowledge_revision" r
  JOIN "organization_knowledge" k ON k."id" = r."knowledgeId"
  -- The accepted suggestions of the entry's organization that name this entry and revision, and whether each carries the revision's source ids and source.
  CROSS JOIN LATERAL (
    SELECT count(*) AS "claims",
      coalesce(bool_and(
        s."sourceAgentId" = r."sourceAgentId"
        AND s."dreamId" = r."sourceDreamId"
        AND s."candidateId" = r."sourceCandidateId"
        AND s."source"::text = r."source"::text
      ), false) AS "agrees",
      coalesce(bool_and(s."autoPublish"), false) AS "automatic"
    FROM "organization_suggestion" s
    WHERE s."orgId" = k."orgId"
      AND s."kind" = 'knowledge'
      AND s."state" = 'accepted'
      AND s."acceptedArtifactId" = r."knowledgeId"
      AND s."acceptedArtifactRevision" = r."revision"
  ) c
  WHERE r."publication" = 'unknown'
)
UPDATE "organization_knowledge_revision" r
SET "publication" = c."publication"
FROM "classified" c
WHERE r."knowledgeId" = c."knowledgeId"
  AND r."revision" = c."revision"
  AND c."publication" <> 'unknown';
