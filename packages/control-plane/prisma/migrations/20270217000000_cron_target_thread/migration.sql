-- A cron may post each run inside a thread of its target channel instead of a new post at the channel root.
ALTER TABLE "cron_def" ADD COLUMN "targetThread" TEXT;
