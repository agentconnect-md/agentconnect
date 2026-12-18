-- Google Meeting becomes an integration of an agent (google-meeting-service.md §10.2, §14); the organization switch goes away.
CREATE TYPE "MeetingJoinMode" AS ENUM ('account', 'anonymous');

CREATE TABLE "agent_meeting_integration" (
    "agentId" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "joinMode" "MeetingJoinMode" NOT NULL DEFAULT 'account',
    "noticeAcceptedAt" TIMESTAMPTZ(6) NOT NULL,
    "addedByUserId" TEXT,
    "addedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "agent_meeting_integration_pkey" PRIMARY KEY ("agentId")
);

CREATE INDEX "agent_meeting_integration_orgId_idx" ON "agent_meeting_integration"("orgId");

ALTER TABLE "agent_meeting_integration" ADD CONSTRAINT "agent_meeting_integration_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "agent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- No organization switch is carried over: an agent's notice is confirmed when the integration is added to it.
DROP TABLE "meeting_integration";
