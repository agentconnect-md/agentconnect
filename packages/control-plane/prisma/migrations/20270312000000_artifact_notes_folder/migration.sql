-- notes.md D12: one Notes folder per organization, which every notes artifact is filed into.
ALTER TABLE "artifact_folder" ADD COLUMN "kind" TEXT;
CREATE UNIQUE INDEX "artifact_folder_orgId_kind_key" ON "artifact_folder"("orgId", "kind");

-- Existing notes: a Notes folder for each organization that has notes, owned by its owners (D21) and restricted.
INSERT INTO "artifact_folder" ("id", "orgId", "name", "kind")
SELECT gen_random_uuid(), "orgId", 'Notes', 'notes'
FROM "artifact" WHERE "notesKind" IS NOT NULL
GROUP BY "orgId";

INSERT INTO "artifact_folder_path" ("ancestorId", "descendantId", "depth")
SELECT "id", "id", 0 FROM "artifact_folder" WHERE "kind" = 'notes';

-- Notes a person already moved somewhere stay there.
UPDATE "artifact" a SET "folderId" = f."id"
FROM "artifact_folder" f
WHERE f."orgId" = a."orgId" AND f."kind" = 'notes' AND a."notesKind" IS NOT NULL AND a."folderId" IS NULL;
