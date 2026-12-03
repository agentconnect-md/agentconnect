-- mobile-push.md §3.1: device registrations, coalesced triggers, delivered notices and the outbox; §5.3 the organization's hide-titles switch.
-- AlterTable
ALTER TABLE "org" ADD COLUMN     "pushHideTitles" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "push_device" (
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "installationId" UUID NOT NULL,
    "oauthGrantId" TEXT,
    "provider" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "apnsEnvironment" TEXT,
    "token" TEXT NOT NULL,
    "tokenDigest" TEXT NOT NULL,
    "events" JSONB NOT NULL,
    "appVersion" TEXT,
    "alertWindowAt" TIMESTAMPTZ(6),
    "alertWindowCount" INTEGER NOT NULL DEFAULT 0,
    "lastSeenAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_device_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_trigger" (
    "subject" TEXT NOT NULL,
    "dueAt" TIMESTAMPTZ(6) NOT NULL,
    "claimOwner" UUID,
    "claimUntil" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "rev" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "push_trigger_pkey" PRIMARY KEY ("subject")
);

-- CreateTable
CREATE TABLE "push_notice" (
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "notifiedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "push_notice_pkey" PRIMARY KEY ("userId","orgId","key")
);

-- CreateTable
CREATE TABLE "push_delivery" (
    "id" UUID NOT NULL,
    "deviceId" UUID NOT NULL,
    "pushType" TEXT NOT NULL,
    "collapseId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(6) NOT NULL,
    "claimOwner" UUID,
    "claimUntil" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_delivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "push_device_tokenDigest_idx" ON "push_device"("tokenDigest");

-- CreateIndex
CREATE INDEX "push_device_oauthGrantId_idx" ON "push_device"("oauthGrantId");

-- CreateIndex
CREATE INDEX "push_device_lastSeenAt_idx" ON "push_device"("lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "push_device_orgId_userId_installationId_key" ON "push_device"("orgId", "userId", "installationId");

-- CreateIndex
CREATE INDEX "push_trigger_dueAt_idx" ON "push_trigger"("dueAt");

-- CreateIndex
CREATE INDEX "push_notice_sessionId_idx" ON "push_notice"("sessionId");

-- CreateIndex
CREATE INDEX "push_notice_orgId_idx" ON "push_notice"("orgId");

-- CreateIndex
CREATE INDEX "push_delivery_nextAttemptAt_idx" ON "push_delivery"("nextAttemptAt");

-- CreateIndex
CREATE INDEX "push_delivery_deviceId_idx" ON "push_delivery"("deviceId");

-- AddForeignKey
ALTER TABLE "push_device" ADD CONSTRAINT "push_device_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_device" ADD CONSTRAINT "push_device_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_notice" ADD CONSTRAINT "push_notice_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_notice" ADD CONSTRAINT "push_notice_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_delivery" ADD CONSTRAINT "push_delivery_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "push_device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

