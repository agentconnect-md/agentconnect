-- notes.md §6: the agent's Notes setting.
ALTER TABLE "agent"
  ADD COLUMN "notesEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "notesQuietMinutes" INTEGER NOT NULL DEFAULT 30,
  ADD CONSTRAINT "agent_notesQuietMinutes_check" CHECK ("notesQuietMinutes" IN (10, 30, 60, 240, 1440));

-- notes.md §4.5: the source conversation a notes run writes for.
ALTER TABLE "session_meta" ADD COLUMN "notesSource" JSONB;

-- notes.md §5: a notes artifact records its source, all set or all null; one per agent, integration, conversation and week.
ALTER TABLE "artifact"
  ADD COLUMN "notesAgentId" UUID,
  ADD COLUMN "notesIntegrationId" UUID,
  ADD COLUMN "notesConversationId" TEXT,
  ADD COLUMN "notesKind" TEXT,
  ADD COLUMN "notesWeek" TEXT,
  ADD CONSTRAINT "artifact_notes_check" CHECK (
    ("notesAgentId" IS NULL AND "notesIntegrationId" IS NULL AND "notesConversationId" IS NULL AND "notesKind" IS NULL AND "notesWeek" IS NULL)
    OR ("notesAgentId" IS NOT NULL AND "notesIntegrationId" IS NOT NULL AND "notesConversationId" IS NOT NULL
        AND "notesKind" IN ('group', 'direct') AND "notesWeek" IS NOT NULL)
  );

CREATE UNIQUE INDEX "artifact_notes_source_key"
  ON "artifact"("orgId", "notesAgentId", "notesIntegrationId", "notesConversationId", "notesWeek");
