-- organization-knowledge.md §16.2: an owner lets one agent's knowledge suggestions be published without review.
ALTER TABLE "agent"
  ADD COLUMN "autoPublishKnowledge" BOOLEAN NOT NULL DEFAULT false;

-- §16.3: decided once, at a suggestion's first insert, from its agent's switch.
ALTER TABLE "organization_suggestion"
  ADD COLUMN "autoPublish" BOOLEAN NOT NULL DEFAULT false;
