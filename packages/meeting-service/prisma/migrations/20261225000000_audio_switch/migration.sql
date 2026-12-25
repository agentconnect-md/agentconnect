-- The switch for audio during the call (google-meeting-service.md §7.5).
ALTER TABLE "meeting"
  ADD COLUMN "audio_on" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "audio_ons" INTEGER NOT NULL DEFAULT 0;
UPDATE "meeting" SET "audio_on" = true WHERE "record" <> 'none' AND "state" NOT IN ('ended', 'failed');

-- Null on attempts from before the switch, whose file has sound throughout unless the join asked for none.
ALTER TABLE "meeting_attempt" ADD COLUMN "audio_spans" JSONB;
