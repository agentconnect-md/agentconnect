-- The name Meet showed for the call, and where an attempt's browser is within its state (§14).
ALTER TABLE "meeting" ADD COLUMN "title" TEXT;
-- When the session took the `ready` event; kept here because delivered outbox rows are pruned.
ALTER TABLE "meeting" ADD COLUMN "ready_delivered_at" TIMESTAMPTZ(3);
ALTER TABLE "meeting_attempt" ADD COLUMN "step" TEXT;
