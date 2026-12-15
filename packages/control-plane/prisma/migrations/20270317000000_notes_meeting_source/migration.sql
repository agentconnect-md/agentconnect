-- meeting-notetaker.md §6: a meeting is a notes source with no integration; the archive clause is unchanged.
ALTER TABLE "artifact" DROP CONSTRAINT "artifact_notes_check";
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_notes_check" CHECK (
  ("notesAgentId" IS NULL AND "notesIntegrationId" IS NULL AND "notesConversationId" IS NULL AND "notesKind" IS NULL)
  OR ("notesAgentId" IS NOT NULL AND "notesIntegrationId" IS NOT NULL AND "notesConversationId" IS NOT NULL
      AND "notesKind" IN ('group', 'direct'))
  OR ("notesAgentId" IS NOT NULL AND "notesIntegrationId" IS NULL AND "notesConversationId" IS NOT NULL
      AND "notesKind" IS NOT NULL AND "notesKind" = 'meeting')
);

-- One notes per agent and meeting: the source key treats the NULL integration as distinct, so meetings get their own.
CREATE UNIQUE INDEX "artifact_notes_meeting_key"
  ON "artifact"("orgId", "notesAgentId", "notesConversationId") WHERE "notesKind" = 'meeting';

-- D9: the members who read a meeting's notes beside organization owners.
CREATE TABLE "artifact_notes_member" (
  "artifactId" UUID NOT NULL,
  "userId" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "artifact_notes_member_pkey" PRIMARY KEY ("artifactId", "userId"),
  CONSTRAINT "artifact_notes_member_artifactId_fkey" FOREIGN KEY ("artifactId") REFERENCES "artifact"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "artifact_notes_member_userId_idx" ON "artifact_notes_member"("userId");
