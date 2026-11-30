-- Retire the unmodified preset `agentconnect` Git skill source; daemons since v2.19.0 serve it via `readSkill` (skill-over-mcp.md §7.2).
-- "Unmodified" checks every column a user could repoint (§7.2.2); a forked, branched, renamed or credentialed row stays.
-- Explicit transaction: Prisma 7 `migrate deploy` does not wrap files, and no reader may see removed skills at a pre-bump revision.
-- The bump mirrors `bumpAgentsReferencingSkillSource`: a resolved-skills change at an unchanged revision is refused by the daemon.
-- Idempotent: a re-run finds no unmodified preset row, so it updates and deletes nothing.
BEGIN;

WITH unmodified_preset_source AS (
  SELECT s."id", s."orgId"
  FROM "skill_source" AS s
  WHERE s."name" = 'agentconnect'
    AND s."githubRepoId" = 1322557433
    AND s."source" = 'agentconnect-md/agentconnect-skill'
    AND COALESCE(s."ref", 'main') = 'main'
    AND COALESCE(s."subDir", 'skills') = 'skills'
    AND s."private" = false
    AND s."credentialProvider" IS NULL
    AND s."skills" <@ ARRAY[
      'agentconnect-platform',
      'agentconnect-create-agent',
      'agentconnect-create-team'
    ]::text[]
),
-- Strip `agentconnect`, `agentconnect/*` and `agentconnect/<skill>` from those orgs' enable-lists, keeping order, and bump.
updated_agents AS (
  UPDATE "agent" AS a
  SET
    "runtimeOverrides" = jsonb_set(
      a."runtimeOverrides",
      '{skills}',
      COALESCE(
        (
          SELECT jsonb_agg(entry ORDER BY ord)
          FROM jsonb_array_elements(a."runtimeOverrides" -> 'skills') WITH ORDINALITY AS t(entry, ord)
          WHERE split_part(entry #>> '{}', '/', 1) <> 'agentconnect'
        ),
        '[]'::jsonb
      ),
      true
    ),
    "configRevision" = a."configRevision" + 1
  FROM unmodified_preset_source AS ups
  WHERE a."orgId" = ups."orgId"
    AND jsonb_typeof(a."runtimeOverrides" -> 'skills') = 'array'
    AND EXISTS (
      SELECT 1
      FROM jsonb_array_elements(a."runtimeOverrides" -> 'skills') AS e
      WHERE split_part(e #>> '{}', '/', 1) = 'agentconnect'
    )
  RETURNING a."id"
)
-- A data-modifying CTE runs to completion even unread; the DELETE shares its snapshot.
DELETE FROM "skill_source" AS s
USING unmodified_preset_source AS ups
WHERE s."id" = ups."id";

COMMIT;
