-- Phase 6 of the Handbook (organization-handbook.md §6.4, §7): a mined session and a schedule's lead are each one observation, counted once per agent and conversation.
ALTER TYPE "HandbookEvidenceClass" ADD VALUE IF NOT EXISTS 'observed';
ALTER TYPE "HandbookEvidenceClass" ADD VALUE IF NOT EXISTS 'lead';

ALTER TABLE "handbook_change" ADD COLUMN "evidenceObserved" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "handbook_change" ADD COLUMN "evidenceLead" INTEGER NOT NULL DEFAULT 0;

-- Two agents citing one message are two observations now, so a message no longer keys a piece.
DROP INDEX "handbook_evidence_observation_message_key";
DROP INDEX "handbook_evidence_fact_message_key";

-- A later piece from the same agent and conversation counted as one already; it goes before the key that refuses it.
DELETE FROM "handbook_evidence" e
USING "handbook_evidence" k
WHERE e."observationId" IS NOT NULL AND e."conversation" IS NOT NULL
  AND k."observationId" = e."observationId" AND k."side" = e."side" AND k."agentId" = e."agentId"
  AND k."conversation" = e."conversation" AND (k."at", k."id") < (e."at", e."id");

-- A promoted observation's piece that repeats one already behind its fact stays its observation's history alone.
UPDATE "handbook_evidence" e SET "factId" = NULL
FROM "handbook_evidence" k
WHERE e."factId" IS NOT NULL AND e."observationId" IS NOT NULL AND e."conversation" IS NOT NULL
  AND k."factId" = e."factId" AND k."side" = e."side" AND k."agentId" = e."agentId"
  AND k."conversation" = e."conversation" AND (k."at", k."id") < (e."at", e."id");

DELETE FROM "handbook_evidence" e
USING "handbook_evidence" k
WHERE e."factId" IS NOT NULL AND e."conversation" IS NOT NULL
  AND k."factId" = e."factId" AND k."side" = e."side" AND k."agentId" = e."agentId"
  AND k."conversation" = e."conversation" AND (k."at", k."id") < (e."at", e."id");

CREATE UNIQUE INDEX "handbook_evidence_observation_observer_key" ON "handbook_evidence"("observationId", "side", "agentId", "conversation") WHERE "observationId" IS NOT NULL AND "conversation" IS NOT NULL;
CREATE UNIQUE INDEX "handbook_evidence_fact_observer_key" ON "handbook_evidence"("factId", "side", "agentId", "conversation") WHERE "factId" IS NOT NULL AND "conversation" IS NOT NULL;
