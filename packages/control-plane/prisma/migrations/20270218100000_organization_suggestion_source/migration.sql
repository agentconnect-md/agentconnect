-- organization-knowledge.md §16.1: a suggestion an agent writes in a turn, its session standing in "dreamId".
CREATE TYPE "OrganizationSuggestionSource" AS ENUM ('dream', 'agent');

ALTER TABLE "organization_suggestion"
  ADD COLUMN "source" "OrganizationSuggestionSource" NOT NULL DEFAULT 'dream';
