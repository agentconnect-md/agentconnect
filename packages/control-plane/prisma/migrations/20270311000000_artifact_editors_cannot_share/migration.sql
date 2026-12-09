-- artifacts.md D42–D44 (2026-12-09): editors never share, nothing is unlisted, and General access is one choice.
UPDATE "artifact" SET "editorsCanShare" = false WHERE "editorsCanShare";
UPDATE "artifact_folder" SET "editorsCanShare" = false WHERE "editorsCanShare";
ALTER TABLE "artifact" ALTER COLUMN "editorsCanShare" SET DEFAULT false;
ALTER TABLE "artifact_folder" ALTER COLUMN "editorsCanShare" SET DEFAULT false;
UPDATE "artifact" SET "listed" = ("generalAccess" = 'organization');
UPDATE "artifact_folder" SET "listed" = ("generalAccess" = 'organization');
-- The organization and the conversation are General access choices; list rows for them go, and General access stays.
DELETE FROM "artifact_access" WHERE "principal" IN ('organization', 'conversation');
