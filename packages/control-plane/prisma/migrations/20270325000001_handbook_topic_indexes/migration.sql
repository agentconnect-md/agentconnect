-- organization-handbook.md §7: an organization may hold many topic pages, so the one-row-per-kind rule narrows to the three record kinds.
ALTER TABLE "organization_knowledge"
  ADD COLUMN "slug" TEXT,
  ADD COLUMN "description" TEXT;

CREATE UNIQUE INDEX "organization_knowledge_core_kind_key" ON "organization_knowledge" ("orgId", "kind") WHERE "kind" IN ('organization', 'channels', 'people');

-- The replacement is checked before the broad index goes; a failure rolls the whole migration back.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname = 'organization_knowledge_core_kind_key'
      AND c.relnamespace = current_schema()::regnamespace
      AND i.indisunique AND i.indisvalid AND i.indisready
  ) THEN
    RAISE EXCEPTION 'organization_knowledge_core_kind_key is not a valid unique index; the broad index stays';
  END IF;
END
$$;

-- Rollback floor: the release that reads `topic`, which carries this migration; the broad index cannot be recreated once an organization has two topics, so the new indexes stay.
DROP INDEX "organization_knowledge_record_kind_key";

-- A topic's name is unique in its organization; Prisma cannot express the partial predicate.
CREATE UNIQUE INDEX "organization_knowledge_topic_slug_key" ON "organization_knowledge" ("orgId", "slug") WHERE "kind" = 'topic';
