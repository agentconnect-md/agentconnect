-- mobile-devices-qr-login.md §4.1: number matching on QR approval.
-- AlterTable
ALTER TABLE "device_link" ADD COLUMN     "matchNumber" INTEGER,
ADD COLUMN     "matchChoices" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
