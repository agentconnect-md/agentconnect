-- A hook pauses itself after a streak of session-start failures (#4197); deliveries withheld while paused are counted here, not written as runs.
ALTER TABLE "hook_def"
  ADD COLUMN "pausedAt" TIMESTAMPTZ(6),
  ADD COLUMN "pausedReason" TEXT,
  ADD COLUMN "pausedStreak" INTEGER,
  ADD COLUMN "pausedDeliveries" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "resumedAt" TIMESTAMPTZ(6);
