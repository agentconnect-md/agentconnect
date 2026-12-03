-- mobile-devices-qr-login.md §3.3: a link opened on the phone itself has no heartbeat rule.
-- AlterTable
ALTER TABLE "device_link" ADD COLUMN     "sameDevice" BOOLEAN NOT NULL DEFAULT false;

