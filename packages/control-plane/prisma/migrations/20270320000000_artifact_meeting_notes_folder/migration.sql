-- meeting-notetaker.md §6: meeting notes sit in a Meeting Notes folder, one per organization, beside its Notes folder (notes.md D12).
INSERT INTO "artifact_folder" ("id", "orgId", "name", "kind")
SELECT gen_random_uuid(), a."orgId", 'Meeting Notes', 'meeting-notes'
FROM "artifact" a JOIN "artifact_folder" f ON f."id" = a."folderId" AND f."orgId" = a."orgId" AND f."kind" = 'notes'
WHERE a."notesKind" = 'meeting'
GROUP BY a."orgId"
ON CONFLICT ("orgId", "kind") DO NOTHING;

INSERT INTO "artifact_folder_path" ("ancestorId", "descendantId", "depth")
SELECT "id", "id", 0 FROM "artifact_folder" WHERE "kind" = 'meeting-notes'
ON CONFLICT DO NOTHING;

-- Meeting notes still in the Notes folder move to Meeting Notes; notes a person moved elsewhere stay there.
UPDATE "artifact" a SET "folderId" = m."id"
FROM "artifact_folder" n, "artifact_folder" m
WHERE n."id" = a."folderId" AND n."orgId" = a."orgId" AND n."kind" = 'notes'
  AND m."orgId" = a."orgId" AND m."kind" = 'meeting-notes' AND a."notesKind" = 'meeting';
