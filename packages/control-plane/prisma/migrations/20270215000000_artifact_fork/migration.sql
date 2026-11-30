-- Forks (artifacts.md §7.4): an artifact made from another member's update records its source and the revision it was built on.
ALTER TABLE "artifact" ADD COLUMN "forkedFromArtifactId" UUID;
ALTER TABLE "artifact" ADD COLUMN "forkedFromRevision" INTEGER;
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_forked_from_pair"
  CHECK (("forkedFromArtifactId" IS NULL) = ("forkedFromRevision" IS NULL));
