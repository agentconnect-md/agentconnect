-- Shared screens (google-meeting-service.md §7.6): what a join may record, the switch as the runner last reported it, and the video files.
ALTER TYPE "meeting_record" ADD VALUE 'screen';
ALTER TYPE "file_kind" ADD VALUE 'video';

ALTER TABLE "meeting"
  ADD COLUMN "screen_allowed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "screen_on" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "screen_ons" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "screen_asked_at" TIMESTAMPTZ(3);

ALTER TABLE "recording_file"
  ADD COLUMN "seq" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "share" INTEGER,
  ADD COLUMN "presenter" TEXT;
DROP INDEX "recording_file_meeting_id_kind_part_key";
CREATE UNIQUE INDEX "recording_file_meeting_id_kind_part_seq_key" ON "recording_file"("meeting_id", "kind", "part", "seq");

ALTER TABLE "meeting_usage"
  ADD COLUMN "screen_seconds" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "screen_bytes" BIGINT NOT NULL DEFAULT 0;
