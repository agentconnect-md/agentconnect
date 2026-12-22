-- organization-handbook.md §7: a fact's identity and history, where it sits in each revision, and reads by day; new tables only, so an older replica is unaffected.
CREATE TYPE "HandbookFactStatus" AS ENUM ('active', 'disputed', 'stale', 'retired');

CREATE TABLE "handbook_fact" (
    "id" UUID NOT NULL,
    "pageId" UUID NOT NULL,
    "subject" TEXT NOT NULL DEFAULT '',
    "key" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "takesEvidence" BOOLEAN NOT NULL,
    "status" "HandbookFactStatus" NOT NULL DEFAULT 'active',
    "protectedBy" TEXT,
    "retiredAt" TIMESTAMPTZ(6),
    "retiredBy" TEXT,
    "firstSeenAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastConfirmedAt" TIMESTAMPTZ(6),
    "lastReadAt" TIMESTAMPTZ(6),

    CONSTRAINT "handbook_fact_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "handbook_fact_location" (
    "factId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "line" INTEGER NOT NULL,

    CONSTRAINT "handbook_fact_location_pkey" PRIMARY KEY ("factId","revision","line")
);

CREATE TABLE "handbook_use" (
    "pageId" UUID NOT NULL,
    "agentId" UUID NOT NULL,
    "day" DATE NOT NULL,
    "reads" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "handbook_use_pkey" PRIMARY KEY ("pageId","agentId","day")
);

CREATE UNIQUE INDEX "handbook_fact_pageId_subject_key_key" ON "handbook_fact"("pageId", "subject", "key");

CREATE INDEX "handbook_use_agentId_day_idx" ON "handbook_use"("agentId", "day");

ALTER TABLE "handbook_fact" ADD CONSTRAINT "handbook_fact_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "organization_knowledge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "handbook_fact_location" ADD CONSTRAINT "handbook_fact_location_factId_fkey" FOREIGN KEY ("factId") REFERENCES "handbook_fact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "handbook_use" ADD CONSTRAINT "handbook_use_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "organization_knowledge"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "handbook_use" ADD CONSTRAINT "handbook_use_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
