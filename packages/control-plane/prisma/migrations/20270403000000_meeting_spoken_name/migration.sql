-- What people in a call say to ask the agent something (google-meeting-service.md §8.5); null for its display name.
ALTER TABLE "agent_meeting_integration" ADD COLUMN "spokenName" TEXT;
