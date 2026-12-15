-- webhook-triggers-and-github-events.md, Pausing a hook that cannot start: why and since when the Control Plane paused it.
ALTER TABLE "hook_def" ADD COLUMN "pausedReason" TEXT;
ALTER TABLE "hook_def" ADD COLUMN "pausedAt" TIMESTAMPTZ(6);
ALTER TABLE "hook_def" ADD COLUMN "resumedAt" TIMESTAMPTZ(6);
