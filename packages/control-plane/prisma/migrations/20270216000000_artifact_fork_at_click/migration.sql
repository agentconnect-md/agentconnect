-- Forks made at the click (artifacts.md §11.7): revision 1 is copied by the CP, so it has no publishing session.
ALTER TABLE "artifact_revision" ALTER COLUMN "producedInSessionId" DROP NOT NULL;
-- The retention pass looks up pending forks of a revision it would remove.
CREATE INDEX "artifact_forkedFromArtifactId_idx" ON "artifact"("forkedFromArtifactId");
