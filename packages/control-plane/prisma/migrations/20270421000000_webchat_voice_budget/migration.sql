-- The organization's voice input budget in billed seconds an hour (webchat-voice-input.md §5.2): NULL takes the deployment's, 0 turns voice input off.
-- AlterTable
ALTER TABLE "org" ADD COLUMN "voiceInputSecondsPerHour" INTEGER;

-- Each report's organization and seconds, so the last hour can be summed; a row from before this has no organization and is counted for none.
-- AlterTable
ALTER TABLE "webchat_voice_usage_report" ADD COLUMN "orgId" TEXT,
ADD COLUMN "billedSeconds" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "webchat_voice_usage_report_orgId_receivedAt_idx" ON "webchat_voice_usage_report"("orgId", "receivedAt");
