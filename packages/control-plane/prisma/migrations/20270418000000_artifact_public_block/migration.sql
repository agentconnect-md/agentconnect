-- When the operator closed public access to an artifact or folder (artifacts.md §8.5); null is not blocked.
ALTER TABLE "artifact" ADD COLUMN "publicBlockedAt" TIMESTAMPTZ(3);
ALTER TABLE "artifact_folder" ADD COLUMN "publicBlockedAt" TIMESTAMPTZ(3);
