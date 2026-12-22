-- organization-handbook.md §9: what the console manages. A pin keeps a topic above the map's cut-off, and every change to a topic page is listed under Recent changes. New nullable columns and a new table, so an older replica is unaffected; it lists none of its own changes.
ALTER TABLE "organization_knowledge" ADD COLUMN "pinnedAt" TIMESTAMPTZ(6);
ALTER TABLE "organization_knowledge" ADD COLUMN "pinnedByUserId" TEXT;

CREATE TYPE "HandbookChangeKind" AS ENUM (
  'topic_created', 'topic_edited', 'topic_archived', 'topic_unarchived',
  'fact_added', 'fact_changed', 'fact_disputed', 'fact_retired', 'fact_restored'
);

CREATE TABLE "handbook_change" (
    "seq" BIGSERIAL NOT NULL,
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "pageId" UUID NOT NULL,
    "kind" "HandbookChangeKind" NOT NULL,
    "factId" UUID,
    "text" TEXT,
    "source" TEXT,
    "date" DATE,
    "revision" INTEGER,
    "publication" "OrganizationKnowledgePublication" NOT NULL,
    "actorUserId" TEXT,
    "agentId" UUID,
    "evidenceStated" INTEGER NOT NULL DEFAULT 0,
    "evidenceWitness" INTEGER NOT NULL DEFAULT 0,
    "evidencePrivateShare" INTEGER NOT NULL DEFAULT 0,
    "undoes" UUID,
    "undoneAt" TIMESTAMPTZ(6),
    "undoneByUserId" TEXT,
    "at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "handbook_change_pkey" PRIMARY KEY ("seq")
);

CREATE UNIQUE INDEX "handbook_change_id_key" ON "handbook_change"("id");
CREATE INDEX "handbook_change_org_idx" ON "handbook_change"("orgId", "seq" DESC);
CREATE INDEX "handbook_change_page_idx" ON "handbook_change"("pageId", "seq" DESC);
CREATE INDEX "handbook_change_factId_idx" ON "handbook_change"("factId");

ALTER TABLE "handbook_change" ADD CONSTRAINT "handbook_change_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_change" ADD CONSTRAINT "handbook_change_pageId_fkey" FOREIGN KEY ("pageId") REFERENCES "organization_knowledge"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "handbook_change" ADD CONSTRAINT "handbook_change_factId_fkey" FOREIGN KEY ("factId") REFERENCES "handbook_fact"("id") ON DELETE SET NULL ON UPDATE CASCADE;
