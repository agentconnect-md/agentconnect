-- resource-visibility.md §14.12: a person on an agent's list, and "Everyone in the organization", can edit it or only chat with it.
CREATE TYPE "AgentOrgAccess" AS ENUM ('edit', 'chat');

ALTER TABLE "agent"
  ADD COLUMN "chatOnly" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "orgAccess" "AgentOrgAccess" NOT NULL DEFAULT 'edit';
