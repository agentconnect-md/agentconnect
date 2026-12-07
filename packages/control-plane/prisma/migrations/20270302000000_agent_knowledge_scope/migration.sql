-- organization-knowledge.md §17: an agent reads all the knowledge it may, or only the entries chosen for it.
CREATE TYPE "AgentKnowledgeScope" AS ENUM ('all', 'selected');

ALTER TABLE "agent"
  ADD COLUMN "knowledgeScope" "AgentKnowledgeScope" NOT NULL DEFAULT 'all',
  ADD COLUMN "knowledgeEntryIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
