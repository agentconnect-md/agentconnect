-- artifacts.md §4.1: general access and People with access; the data moves over with the decisions (§16.1), not here.
CREATE TYPE "ArtifactGeneralAccess" AS ENUM ('restricted', 'conversation', 'organization', 'link');
CREATE TYPE "ArtifactRole" AS ENUM ('viewer', 'editor');
CREATE TYPE "ArtifactAccessPrincipal" AS ENUM ('identity', 'organization', 'conversation', 'agent_editors');

ALTER TABLE "artifact"
  ADD COLUMN "generalAccess" "ArtifactGeneralAccess" NOT NULL DEFAULT 'restricted',
  ADD COLUMN "generalAccessRole" "ArtifactRole" NOT NULL DEFAULT 'viewer',
  ADD COLUMN "listed" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "editorsCanShare" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE "artifact_access" (
  "id" UUID NOT NULL,
  "orgId" TEXT NOT NULL,
  "artifactId" UUID NOT NULL,
  "principal" "ArtifactAccessPrincipal" NOT NULL,
  "identity" TEXT,
  "externalProvider" TEXT,
  "externalScopeId" UUID,
  "agentId" UUID,
  "principalKey" TEXT NOT NULL,
  "role" "ArtifactRole" NOT NULL,
  "createdByIdentity" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "artifact_access_pkey" PRIMARY KEY ("id"),
  -- Each principal carries exactly its own columns.
  CONSTRAINT "artifact_access_principal_check" CHECK (
    ("principal" = 'identity') = ("identity" IS NOT NULL)
    AND ("principal" = 'conversation') = ("externalProvider" IS NOT NULL AND "externalScopeId" IS NOT NULL)
    AND ("principal" = 'conversation' OR ("externalProvider" IS NULL AND "externalScopeId" IS NULL))
    AND ("principal" = 'agent_editors') = ("agentId" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "artifact_access_artifactId_principalKey_key" ON "artifact_access"("artifactId", "principalKey");
CREATE INDEX "artifact_access_orgId_identity_idx" ON "artifact_access"("orgId", "identity");
CREATE INDEX "artifact_access_orgId_externalProvider_externalScopeId_idx" ON "artifact_access"("orgId", "externalProvider", "externalScopeId");
CREATE INDEX "artifact_access_orgId_agentId_idx" ON "artifact_access"("orgId", "agentId");

ALTER TABLE "artifact_access" ADD CONSTRAINT "artifact_access_artifactId_fkey"
  FOREIGN KEY ("artifactId") REFERENCES "artifact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
