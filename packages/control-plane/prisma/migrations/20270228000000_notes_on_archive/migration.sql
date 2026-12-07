-- notes.md §6: the Notes setting belongs to the bot's archive it reads, not to the agent.
ALTER TABLE "agent"
  DROP CONSTRAINT "agent_notesQuietMinutes_check",
  DROP COLUMN "notesEnabled",
  DROP COLUMN "notesQuietMinutes";
