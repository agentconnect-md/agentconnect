-- A generic webhook may show its run's final reply in its channel anchor instead of only in the anchor's thread.
-- AlterTable
ALTER TABLE "hook_def" ADD COLUMN     "replyInAnchor" BOOLEAN NOT NULL DEFAULT false;
