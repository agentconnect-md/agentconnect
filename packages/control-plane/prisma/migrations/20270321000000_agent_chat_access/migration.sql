-- resource-visibility.md §14.11: an agent answers everyone in a conversation, or only people with access to it.
CREATE TYPE "AgentChatAccess" AS ENUM ('conversation', 'restricted');

ALTER TABLE "agent" ADD COLUMN "chatAccess" "AgentChatAccess" NOT NULL DEFAULT 'conversation';
