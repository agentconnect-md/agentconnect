-- Webchat voice input per organization and UTC day (webchat-voice-input.md §5.2): calls served and seconds billed, never audio or text.
-- CreateTable
CREATE TABLE "webchat_voice_usage" (
    "orgId" TEXT NOT NULL,
    "day" DATE NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "billedSeconds" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "webchat_voice_usage_pkey" PRIMARY KEY ("orgId","day")
);

-- The daemon reports already added, so one sent twice is added once; a row goes after a day.
-- CreateTable
CREATE TABLE "webchat_voice_usage_report" (
    "id" UUID NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "webchat_voice_usage_report_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "webchat_voice_usage_report_receivedAt_idx" ON "webchat_voice_usage_report"("receivedAt");
