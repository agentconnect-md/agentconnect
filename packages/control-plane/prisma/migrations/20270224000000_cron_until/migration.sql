-- capability-requests.md §4.13: a recurring schedule may end; null means it has no end.
-- AlterTable
ALTER TABLE "cron_def" ADD COLUMN     "until" TIMESTAMPTZ(6);
