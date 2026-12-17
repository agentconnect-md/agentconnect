-- A leave asked of an attempt, delivered to its runner until the attempt ends (google-meeting-service.md §5.4).
ALTER TABLE "meeting_attempt" ADD COLUMN "leave_reason" TEXT;
