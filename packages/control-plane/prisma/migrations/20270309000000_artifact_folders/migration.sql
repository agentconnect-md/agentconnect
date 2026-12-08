-- artifacts.md §4.1, §15: folders with their own sharing, the tree's closure, and People-with-access entries for folders.
CREATE TABLE "artifact_folder" (
  "id" UUID NOT NULL,
  "orgId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "ownerIdentity" TEXT,
  "parentId" UUID,
  "generalAccess" "ArtifactGeneralAccess" NOT NULL DEFAULT 'restricted',
  "generalAccessRole" "ArtifactRole" NOT NULL DEFAULT 'viewer',
  "listed" BOOLEAN NOT NULL DEFAULT false,
  "editorsCanShare" BOOLEAN NOT NULL DEFAULT true,
  "externalProvider" TEXT,
  "externalScopeId" UUID,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "artifact_folder_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "artifact_folder_parent_check" CHECK ("parentId" IS NULL OR "parentId" <> "id"),
  -- A conversation is both columns or neither.
  CONSTRAINT "artifact_folder_conversation_check" CHECK (("externalProvider" IS NULL) = ("externalScopeId" IS NULL))
);

CREATE INDEX "artifact_folder_orgId_parentId_idx" ON "artifact_folder"("orgId", "parentId");
CREATE INDEX "artifact_folder_orgId_ownerIdentity_idx" ON "artifact_folder"("orgId", "ownerIdentity");
CREATE INDEX "artifact_folder_orgId_externalProvider_externalScopeId_idx" ON "artifact_folder"("orgId", "externalProvider", "externalScopeId");

ALTER TABLE "artifact_folder" ADD CONSTRAINT "artifact_folder_parentId_fkey"
  FOREIGN KEY ("parentId") REFERENCES "artifact_folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "artifact_folder_path" (
  "ancestorId" UUID NOT NULL,
  "descendantId" UUID NOT NULL,
  "depth" INTEGER NOT NULL,
  CONSTRAINT "artifact_folder_path_pkey" PRIMARY KEY ("ancestorId", "descendantId"),
  CONSTRAINT "artifact_folder_path_depth_check" CHECK ("depth" >= 0 AND ("depth" = 0) = ("ancestorId" = "descendantId"))
);

CREATE INDEX "artifact_folder_path_descendantId_depth_idx" ON "artifact_folder_path"("descendantId", "depth");

ALTER TABLE "artifact_folder_path" ADD CONSTRAINT "artifact_folder_path_ancestorId_fkey"
  FOREIGN KEY ("ancestorId") REFERENCES "artifact_folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "artifact_folder_path" ADD CONSTRAINT "artifact_folder_path_descendantId_fkey"
  FOREIGN KEY ("descendantId") REFERENCES "artifact_folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "artifact" ADD COLUMN "folderId" UUID;
CREATE INDEX "artifact_folderId_idx" ON "artifact"("folderId");
ALTER TABLE "artifact" ADD CONSTRAINT "artifact_folderId_fkey"
  FOREIGN KEY ("folderId") REFERENCES "artifact_folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- An entry belongs to exactly one artifact or one folder.
ALTER TABLE "artifact_access" ADD COLUMN "folderId" UUID, ALTER COLUMN "artifactId" DROP NOT NULL;
ALTER TABLE "artifact_access" ADD CONSTRAINT "artifact_access_object_check" CHECK (num_nonnulls("artifactId", "folderId") = 1);
CREATE UNIQUE INDEX "artifact_access_folderId_principalKey_key" ON "artifact_access"("folderId", "principalKey");
ALTER TABLE "artifact_access" ADD CONSTRAINT "artifact_access_folderId_fkey"
  FOREIGN KEY ("folderId") REFERENCES "artifact_folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
