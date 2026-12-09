-- artifacts.md §4.1, §15: a folder's public address is a link row of the same shape as an artifact's `latest` one.
ALTER TABLE "artifact_share" ADD COLUMN "folderId" UUID, ALTER COLUMN "artifactId" DROP NOT NULL;
ALTER TABLE "artifact_share" ADD CONSTRAINT "artifact_share_object_check" CHECK (num_nonnulls("artifactId", "folderId") = 1);
-- A folder has one link, its public address: `latest`, `public`, never legacy.
ALTER TABLE "artifact_share" ADD CONSTRAINT "artifact_share_folder_shape"
  CHECK ("folderId" IS NULL OR ("kind" = 'latest' AND "audience" = 'public' AND NOT "legacy"));
CREATE UNIQUE INDEX "artifact_share_folderId_key" ON "artifact_share"("folderId");
ALTER TABLE "artifact_share" ADD CONSTRAINT "artifact_share_folderId_fkey"
  FOREIGN KEY ("folderId") REFERENCES "artifact_folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
