-- Questions in the call (§8.5): the spoken name, the segments that say it, and the agent's chat messages in the transcript.
ALTER TYPE "segment_kind" ADD VALUE 'chat';
ALTER TABLE "meeting" ADD COLUMN "spoken_name" TEXT;
ALTER TABLE "transcript_segment" ADD COLUMN "mentioned" BOOLEAN NOT NULL DEFAULT false;
