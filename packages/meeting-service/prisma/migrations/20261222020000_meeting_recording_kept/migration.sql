-- Set while the meeting's notes link its recording, which then outlives retention (§8.4).
ALTER TABLE "meeting" ADD COLUMN "recording_kept_at" TIMESTAMPTZ(3);
