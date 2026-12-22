-- Why the last transcription call of a meeting failed; null once one succeeds (§7.2).
ALTER TABLE "meeting" ADD COLUMN "transcript_issue" TEXT;
