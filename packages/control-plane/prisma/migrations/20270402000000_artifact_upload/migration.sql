-- A file a person uploads (artifacts.md §5.3): no agent produced its revision 1, whose name column then holds the person's.
-- The partial unique index on keys with no publishing session already keeps an upload's key to one artifact.
ALTER TABLE "artifact_revision" ALTER COLUMN "producedByAgentId" DROP NOT NULL;
