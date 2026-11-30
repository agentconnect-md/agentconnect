-- D27 links (artifacts.md §4, §8.3): one `latest` link per artifact and one link per revision, with a token that can be shown again.
-- CreateEnum
CREATE TYPE "ArtifactShareKind" AS ENUM ('latest', 'revision');

-- AlterTable
ALTER TABLE "artifact_share"
    ADD COLUMN "kind" "ArtifactShareKind",
    ADD COLUMN "sealedToken" TEXT,
    ADD COLUMN "legacy" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "enabledByIdentity" TEXT,
    ALTER COLUMN "revisionNumber" DROP NOT NULL;

-- Every existing link predates D27: a revision link whose token was never stored.
UPDATE "artifact_share" SET "kind" = 'revision', "legacy" = true, "enabledByIdentity" = "createdByIdentity";

ALTER TABLE "artifact_share"
    ALTER COLUMN "kind" SET NOT NULL,
    ALTER COLUMN "enabledByIdentity" SET NOT NULL,
    ADD CONSTRAINT "artifact_share_kind_revision" CHECK (("kind" = 'latest') = ("revisionNumber" IS NULL)),
    ADD CONSTRAINT "artifact_share_legacy_token" CHECK ("legacy" = ("sealedToken" IS NULL)),
    ADD CONSTRAINT "artifact_share_legacy_revision" CHECK (NOT "legacy" OR "kind" = 'revision');

-- One link per artifact, kind and revision, live or off; legacy links stand apart.
CREATE UNIQUE INDEX "artifact_share_latest_key" ON "artifact_share"("artifactId") WHERE "kind" = 'latest' AND NOT "legacy";
CREATE UNIQUE INDEX "artifact_share_revision_key" ON "artifact_share"("artifactId", "revisionNumber") WHERE "kind" = 'revision' AND NOT "legacy";

-- CreateTable: tokens a reset replaced, so their addresses answer 410.
CREATE TABLE "artifact_share_retired_token" (
    "tokenHash" TEXT NOT NULL,
    "shareId" UUID NOT NULL,
    "retiredAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "artifact_share_retired_token_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateIndex
CREATE INDEX "artifact_share_retired_token_shareId_idx" ON "artifact_share_retired_token"("shareId");

-- AddForeignKey: deleting an artifact removes its links and their retired tokens (artifacts.md §10.1).
ALTER TABLE "artifact_share_retired_token" ADD CONSTRAINT "artifact_share_retired_token_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "artifact_share"("id") ON DELETE CASCADE ON UPDATE CASCADE;
