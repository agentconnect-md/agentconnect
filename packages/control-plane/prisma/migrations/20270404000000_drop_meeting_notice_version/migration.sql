-- Google Meeting's notice is confirmed once, when it is added to an agent (docs/designs/google-meeting-service.md §14).
ALTER TABLE "agent_meeting_integration" DROP COLUMN "noticeVersion";
