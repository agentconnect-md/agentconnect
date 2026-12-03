-- mobile-devices-qr-login.md §3.4: QR sign-in attempts.
-- CreateTable
CREATE TABLE "device_link" (
    "id" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "scopes" TEXT[],
    "status" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "heartbeatAt" TIMESTAMPTZ(6) NOT NULL,
    "lastPolledAt" TIMESTAMPTZ(6),
    "pollInterval" INTEGER NOT NULL DEFAULT 2,
    "signInSubject" TEXT,
    "signInSsoConnector" TEXT,
    "clientId" TEXT,
    "codeChallenge" TEXT,
    "installationId" UUID,
    "device" JSONB,
    "deviceId" UUID,

    CONSTRAINT "device_link_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "device_link_codeHash_key" ON "device_link"("codeHash");

-- CreateIndex
CREATE INDEX "device_link_userId_createdAt_idx" ON "device_link"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "device_link_expiresAt_idx" ON "device_link"("expiresAt");

-- AddForeignKey
ALTER TABLE "device_link" ADD CONSTRAINT "device_link_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_link" ADD CONSTRAINT "device_link_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

