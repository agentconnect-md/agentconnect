-- How the notetaker joins is chosen for each meeting in the join dialog (docs/designs/google-meeting-service.md §14).
ALTER TABLE "agent_meeting_integration" DROP COLUMN "joinMode";
DROP TYPE "MeetingJoinMode";
