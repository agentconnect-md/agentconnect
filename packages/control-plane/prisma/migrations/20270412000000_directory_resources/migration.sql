-- AlterEnum
ALTER TYPE "AuditKind" ADD VALUE 'directory_change';

-- CreateTable
CREATE TABLE "directory_connection" (
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "connectorId" TEXT NOT NULL,
    "source" TEXT NOT NULL,

    CONSTRAINT "directory_connection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "directory_token" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "digest" TEXT NOT NULL,
    "tail" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "directory_token_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "directory_profile" (
    "membershipId" TEXT NOT NULL,
    "connectionId" UUID NOT NULL,
    "userName" TEXT NOT NULL,
    "externalId" TEXT,
    "displayName" TEXT,
    "givenName" TEXT,
    "familyName" TEXT,
    "deletedAt" TIMESTAMPTZ(3),

    CONSTRAINT "directory_profile_pkey" PRIMARY KEY ("membershipId")
);

-- CreateTable
CREATE TABLE "directory_group" (
    "id" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "displayName" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "externalId" TEXT,

    CONSTRAINT "directory_group_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "directory_group_member" (
    "groupId" UUID NOT NULL,
    "membershipId" TEXT NOT NULL,

    CONSTRAINT "directory_group_member_pkey" PRIMARY KEY ("groupId","membershipId")
);

-- CreateIndex
CREATE UNIQUE INDEX "directory_connection_orgId_key" ON "directory_connection"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "directory_token_digest_key" ON "directory_token"("digest");

-- CreateIndex
CREATE INDEX "directory_token_connectionId_idx" ON "directory_token"("connectionId");

-- CreateIndex
CREATE UNIQUE INDEX "directory_profile_connectionId_userName_key" ON "directory_profile"("connectionId", "userName");

-- CreateIndex
CREATE UNIQUE INDEX "directory_profile_connectionId_externalId_key" ON "directory_profile"("connectionId", "externalId");

-- CreateIndex
CREATE UNIQUE INDEX "directory_group_connectionId_nameKey_key" ON "directory_group"("connectionId", "nameKey");

-- CreateIndex
CREATE UNIQUE INDEX "directory_group_connectionId_externalId_key" ON "directory_group"("connectionId", "externalId");

-- CreateIndex
CREATE INDEX "directory_group_member_membershipId_idx" ON "directory_group_member"("membershipId");

-- AddForeignKey
ALTER TABLE "directory_connection" ADD CONSTRAINT "directory_connection_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "directory_token" ADD CONSTRAINT "directory_token_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "directory_connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "directory_profile" ADD CONSTRAINT "directory_profile_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "membership"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "directory_profile" ADD CONSTRAINT "directory_profile_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "directory_connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "directory_group" ADD CONSTRAINT "directory_group_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "directory_connection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "directory_group_member" ADD CONSTRAINT "directory_group_member_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "directory_group"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "directory_group_member" ADD CONSTRAINT "directory_group_member_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "directory_profile"("membershipId") ON DELETE CASCADE ON UPDATE CASCADE;
