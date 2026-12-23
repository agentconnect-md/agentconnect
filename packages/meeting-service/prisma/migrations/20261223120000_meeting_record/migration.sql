-- What a meeting keeps (google-meeting-service.md §7.5): its audio and transcript, or the transcript alone.
CREATE TYPE "meeting_record" AS ENUM ('audio', 'none');

ALTER TABLE "meeting" ADD COLUMN "record" "meeting_record" NOT NULL DEFAULT 'audio';
