-- What others type in the chat, and the numbers segments had during the call (google-meeting-service.md §8.2, §8.5).
ALTER TABLE "meeting" ADD COLUMN "chat_kept" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "transcript_segment"
  ADD COLUMN "own" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "message_id" TEXT,
  ADD COLUMN "live_seq" INTEGER;
-- Until now only the agent's own messages were stored.
UPDATE "transcript_segment" SET "own" = true WHERE "kind" = 'chat';
CREATE UNIQUE INDEX "transcript_segment_meeting_id_version_message_id_key" ON "transcript_segment"("meeting_id", "version", "message_id");
