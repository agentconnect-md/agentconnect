-- Where a segment's speaker name came from; null on rows written before.
CREATE TYPE "speaker_named_by" AS ENUM ('meet', 'captions');
ALTER TABLE "transcript_segment" ADD COLUMN "named_by" "speaker_named_by";
