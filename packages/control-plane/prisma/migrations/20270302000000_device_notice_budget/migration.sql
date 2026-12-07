-- mobile-devices-qr-login.md §4.5: at most five new-device emails per member per 24 hours.
-- AlterTable
ALTER TABLE "app_user" ADD COLUMN     "deviceNoticeCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "deviceNoticeWindowAt" TIMESTAMPTZ(6);
