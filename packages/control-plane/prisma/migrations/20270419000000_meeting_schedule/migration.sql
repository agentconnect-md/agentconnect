-- Joins scheduled in the console, and their occurrences until the meeting service has them (google-meeting-service.md §14.1).
-- CreateTable
CREATE TABLE "meeting_schedule" (
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "agentId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "meetingCode" TEXT NOT NULL,
    "record" TEXT NOT NULL,
    "joinMode" TEXT NOT NULL,
    "hosted" TEXT,
    "allowLookups" BOOLEAN NOT NULL DEFAULT false,
    "timezone" TEXT NOT NULL,
    "startTime" TEXT NOT NULL,
    "repeat" TEXT NOT NULL,
    "nextDate" TEXT NOT NULL,
    "nextAt" TIMESTAMPTZ(6) NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "meeting_schedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_schedule_run" (
    "id" UUID NOT NULL,
    "sessionId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "agentId" UUID NOT NULL,
    "userId" TEXT NOT NULL,
    "meetingCode" TEXT NOT NULL,
    "record" TEXT NOT NULL,
    "joinMode" TEXT NOT NULL,
    "hosted" TEXT,
    "allowLookups" BOOLEAN NOT NULL DEFAULT false,
    "startsAt" TIMESTAMPTZ(6) NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'sending',
    "reason" TEXT,
    "claim" UUID,
    "claimedUntil" TIMESTAMPTZ(6) NOT NULL,
    "tries" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_schedule_run_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "meeting_schedule_agentId_idx" ON "meeting_schedule"("agentId");

-- CreateIndex
CREATE INDEX "meeting_schedule_orgId_userId_idx" ON "meeting_schedule"("orgId", "userId");

-- CreateIndex
CREATE INDEX "meeting_schedule_nextAt_idx" ON "meeting_schedule"("nextAt");

-- CreateIndex
CREATE UNIQUE INDEX "meeting_schedule_run_sessionId_key" ON "meeting_schedule_run"("sessionId");

-- CreateIndex
CREATE INDEX "meeting_schedule_run_agentId_userId_startsAt_idx" ON "meeting_schedule_run"("agentId", "userId", "startsAt");

-- CreateIndex
CREATE INDEX "meeting_schedule_run_orgId_userId_idx" ON "meeting_schedule_run"("orgId", "userId");

-- CreateIndex
CREATE INDEX "meeting_schedule_run_state_claimedUntil_idx" ON "meeting_schedule_run"("state", "claimedUntil");

-- CreateIndex
CREATE INDEX "meeting_schedule_run_startsAt_idx" ON "meeting_schedule_run"("startsAt");

-- AddForeignKey
ALTER TABLE "meeting_schedule" ADD CONSTRAINT "meeting_schedule_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent_meeting_integration"("agentId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_schedule" ADD CONSTRAINT "meeting_schedule_orgId_userId_fkey" FOREIGN KEY ("orgId", "userId") REFERENCES "membership"("orgId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_schedule_run" ADD CONSTRAINT "meeting_schedule_run_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent_meeting_integration"("agentId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_schedule_run" ADD CONSTRAINT "meeting_schedule_run_orgId_userId_fkey" FOREIGN KEY ("orgId", "userId") REFERENCES "membership"("orgId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

