-- notes.md D8: a conversation has one set of notes per agent and integration, not one per week.
ALTER TABLE "artifact" DROP CONSTRAINT "artifact_notes_check";
DROP INDEX "artifact_notes_source_key";

-- Where a conversation has several, the most recently updated stays its notes; the others become ordinary artifacts.
UPDATE "artifact" a
SET "notesAgentId" = NULL, "notesIntegrationId" = NULL, "notesConversationId" = NULL, "notesKind" = NULL
FROM (
  SELECT "id", row_number() OVER (
    PARTITION BY "orgId", "notesAgentId", "notesIntegrationId", "notesConversationId"
    ORDER BY "updatedAt" DESC, "id" DESC
  ) AS n
  FROM "artifact"
  WHERE "notesAgentId" IS NOT NULL
) ranked
WHERE a."id" = ranked."id" AND ranked.n > 1;

ALTER TABLE "artifact"
  DROP COLUMN "notesWeek",
  ADD CONSTRAINT "artifact_notes_check" CHECK (
    ("notesAgentId" IS NULL AND "notesIntegrationId" IS NULL AND "notesConversationId" IS NULL AND "notesKind" IS NULL)
    OR ("notesAgentId" IS NOT NULL AND "notesIntegrationId" IS NOT NULL AND "notesConversationId" IS NOT NULL
        AND "notesKind" IN ('group', 'direct'))
  );

CREATE UNIQUE INDEX "artifact_notes_source_key"
  ON "artifact"("orgId", "notesAgentId", "notesIntegrationId", "notesConversationId");
