-- mobile-devices-qr-login.md §5: app devices, device grants and their push rows; §4.4 audit kinds.
ALTER TYPE "AuditKind" ADD VALUE 'device_sign_in';
ALTER TYPE "AuditKind" ADD VALUE 'device_sign_out';

-- AlterTable
ALTER TABLE "oauth_code" ADD COLUMN     "device" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "signInSsoConnector" TEXT,
ADD COLUMN     "signInSubject" TEXT;

-- AlterTable
ALTER TABLE "oauth_grant" ADD COLUMN     "canSwitch" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "deviceId" UUID,
ADD COLUMN     "method" TEXT,
ADD COLUMN     "signInSsoConnector" TEXT,
ADD COLUMN     "signInSubject" TEXT;

-- AlterTable
ALTER TABLE "push_device" ADD COLUMN     "appDeviceId" UUID;

-- CreateTable
CREATE TABLE "app_device" (
    "id" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "installationId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "model" TEXT,
    "osVersion" TEXT,
    "appId" TEXT,
    "appVersion" TEXT,
    "clientId" TEXT NOT NULL,
    "signInMethod" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "app_device_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_device_userId_clientId_installationId_key" ON "app_device"("userId", "clientId", "installationId");

-- CreateIndex
CREATE INDEX "oauth_grant_deviceId_idx" ON "oauth_grant"("deviceId");

-- CreateIndex
CREATE INDEX "push_device_appDeviceId_idx" ON "push_device"("appDeviceId");

-- AddForeignKey
ALTER TABLE "oauth_grant" ADD CONSTRAINT "oauth_grant_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "app_device"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_device" ADD CONSTRAINT "app_device_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_device" ADD CONSTRAINT "push_device_appDeviceId_fkey" FOREIGN KEY ("appDeviceId") REFERENCES "app_device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

