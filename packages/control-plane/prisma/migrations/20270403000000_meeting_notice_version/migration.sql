-- Which Google Meeting notice was confirmed (google-meeting-service.md §10.2, §14); every row so far confirmed the first.
ALTER TABLE "agent_meeting_integration" ADD COLUMN "noticeVersion" INTEGER NOT NULL DEFAULT 1;
