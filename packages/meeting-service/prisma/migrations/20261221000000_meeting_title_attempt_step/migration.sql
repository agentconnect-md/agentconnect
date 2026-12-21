-- The name Meet showed for the call, and where an attempt's browser is within its state (§14).
ALTER TABLE "meeting" ADD COLUMN "title" TEXT;
ALTER TABLE "meeting_attempt" ADD COLUMN "step" TEXT;
