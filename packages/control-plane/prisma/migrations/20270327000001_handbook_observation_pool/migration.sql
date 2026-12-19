-- organization-handbook.md §7: the observation pool and the evidence behind observations and facts; new tables only, so an older replica is unaffected.
CREATE TYPE "HandbookObservationStatus" AS ENUM ('pending', 'effective', 'expired', 'refuted');
CREATE TYPE "HandbookObservationOrigin" AS ENUM ('dream', 'stated', 'private-share', 'lead', 'import');
CREATE TYPE "HandbookEvidenceSide" AS ENUM ('for', 'against');
CREATE TYPE "HandbookEvidenceClass" AS ENUM ('stated', 'witness', 'private-share', 'imported');

CREATE TABLE "handbook_observation" (
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "sourceAgentId" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "topicDescription" TEXT,
    "source" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "status" "HandbookObservationStatus" NOT NULL DEFAULT 'pending',
    "origin" "HandbookObservationOrigin" NOT NULL,
    "factId" UUID,
    "replaces" UUID,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "effectiveAt" TIMESTAMPTZ(6),
    "consideredAt" TIMESTAMPTZ(6),
    "changeTx" BIGINT NOT NULL DEFAULT ((pg_current_xact_id())::text)::bigint,

    CONSTRAINT "handbook_observation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "handbook_evidence" (
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "observationId" UUID,
    "factId" UUID,
    "side" "HandbookEvidenceSide" NOT NULL,
    "class" "HandbookEvidenceClass" NOT NULL,
    "agentId" UUID NOT NULL,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sessionId" TEXT,
    "messageRef" TEXT,
    "conversation" TEXT,
    "documentId" UUID,
    "revision" INTEGER,
    "settledAt" TIMESTAMPTZ(6),

    CONSTRAINT "handbook_evidence_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "handbook_evidence_target_check" CHECK ("observationId" IS NOT NULL OR "factId" IS NOT NULL)
);

-- One pending observation per sentence and topic, so the same statement from two agents, or sent again after a retry, is counted on one row.
CREATE UNIQUE INDEX "handbook_observation_pending_key" ON "handbook_observation"("orgId", "topic", "key") WHERE "status" = 'pending';
CREATE INDEX "handbook_observation_outcomes_idx" ON "handbook_observation"("sourceAgentId", "changeTx", "id");
CREATE INDEX "handbook_observation_pool_idx" ON "handbook_observation"("orgId", "status", "topic");
CREATE INDEX "handbook_observation_expiry_idx" ON "handbook_observation"("status", "expiresAt");
CREATE INDEX "handbook_observation_daily_idx" ON "handbook_observation"("sourceAgentId", "effectiveAt");
CREATE INDEX "handbook_observation_factId_idx" ON "handbook_observation"("factId");

-- One piece of evidence per target and message reference (§7): a message cited by two agents, or sent again after a retry, counts once.
CREATE UNIQUE INDEX "handbook_evidence_observation_message_key" ON "handbook_evidence"("observationId", "messageRef") WHERE "observationId" IS NOT NULL AND "messageRef" IS NOT NULL;
CREATE UNIQUE INDEX "handbook_evidence_fact_message_key" ON "handbook_evidence"("factId", "messageRef") WHERE "factId" IS NOT NULL AND "messageRef" IS NOT NULL;
CREATE INDEX "handbook_evidence_observationId_idx" ON "handbook_evidence"("observationId");
CREATE INDEX "handbook_evidence_factId_idx" ON "handbook_evidence"("factId");
CREATE INDEX "handbook_evidence_agentId_idx" ON "handbook_evidence"("agentId");

ALTER TABLE "handbook_observation" ADD CONSTRAINT "handbook_observation_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_observation" ADD CONSTRAINT "handbook_observation_sourceAgentId_fkey" FOREIGN KEY ("sourceAgentId") REFERENCES "agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_observation" ADD CONSTRAINT "handbook_observation_factId_fkey" FOREIGN KEY ("factId") REFERENCES "handbook_fact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "handbook_observation" ADD CONSTRAINT "handbook_observation_replaces_fkey" FOREIGN KEY ("replaces") REFERENCES "handbook_fact"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "handbook_evidence" ADD CONSTRAINT "handbook_evidence_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_evidence" ADD CONSTRAINT "handbook_evidence_observationId_fkey" FOREIGN KEY ("observationId") REFERENCES "handbook_observation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_evidence" ADD CONSTRAINT "handbook_evidence_factId_fkey" FOREIGN KEY ("factId") REFERENCES "handbook_fact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_evidence" ADD CONSTRAINT "handbook_evidence_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- An observation's outcome follows its fact (§8): any writer that changes a fact's status, or removes the fact, moves the observations it came from to the head of their agents' outcome feeds.
CREATE FUNCTION "handbook_fact_touch_observations"() RETURNS trigger AS $$
BEGIN
  UPDATE "handbook_observation" SET "changeTx" = ((pg_current_xact_id())::text)::bigint WHERE "factId" = OLD."id";
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

CREATE TRIGGER "handbook_fact_status_outcomes" AFTER UPDATE OF "status" ON "handbook_fact"
  FOR EACH ROW WHEN (OLD."status" IS DISTINCT FROM NEW."status") EXECUTE FUNCTION "handbook_fact_touch_observations"();

CREATE TRIGGER "handbook_fact_delete_outcomes" BEFORE DELETE ON "handbook_fact"
  FOR EACH ROW EXECUTE FUNCTION "handbook_fact_touch_observations"();
