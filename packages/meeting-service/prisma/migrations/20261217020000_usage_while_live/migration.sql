-- Transcription is counted as it is made, so a meeting's usage row exists before it ends (google-meeting-service.md §10.1).
ALTER TABLE "meeting_usage" ALTER COLUMN "ended_at" DROP NOT NULL;
