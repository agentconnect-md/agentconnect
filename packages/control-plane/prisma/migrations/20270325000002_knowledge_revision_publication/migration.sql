-- organization-handbook.md §7.1: who stood behind a revision, kept on the revision so it outlives "organization_suggestion". A replica that predates the column writes the default.
CREATE TYPE "OrganizationKnowledgePublication" AS ENUM ('manual', 'reviewed', 'automatic', 'unknown');

ALTER TABLE "organization_knowledge_revision"
  ADD COLUMN "publication" "OrganizationKnowledgePublication" NOT NULL DEFAULT 'unknown';
