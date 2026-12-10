-- Existing stored tiers become explicit overrides; no ownership or named access entries change.
ALTER TABLE "artifact" ADD COLUMN "generalAccessOverride" boolean NOT NULL DEFAULT true,
  ADD COLUMN "generalAccessProvider" text,
  ADD COLUMN "generalAccessScopeId" uuid,
  ADD COLUMN "generalAccessSourceId" uuid;
ALTER TABLE "artifact_folder" ADD COLUMN "generalAccessOverride" boolean NOT NULL DEFAULT true,
  ADD COLUMN "generalAccessProvider" text,
  ADD COLUMN "generalAccessScopeId" uuid,
  ADD COLUMN "generalAccessSourceId" uuid;
UPDATE "artifact" SET "generalAccessProvider" = "externalProvider", "generalAccessScopeId" = "externalScopeId";
UPDATE "artifact_folder" SET "generalAccessProvider" = "externalProvider", "generalAccessScopeId" = "externalScopeId";
