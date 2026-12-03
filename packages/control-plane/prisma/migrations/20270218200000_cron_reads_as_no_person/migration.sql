-- capability-requests.md §4.13: an agent's save from a turn no one person is behind leaves its cron reading as no one.
ALTER TABLE "cron_def"
  ADD COLUMN "readsAsNoPerson" BOOLEAN NOT NULL DEFAULT false;
