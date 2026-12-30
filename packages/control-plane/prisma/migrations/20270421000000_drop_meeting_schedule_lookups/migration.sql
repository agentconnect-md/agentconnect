-- The switch "Allow internal information" is gone (google-meeting-service.md §20 item 9): no release since v2.25.0-rc.22 reads or writes it.
ALTER TABLE "meeting_schedule" DROP COLUMN "allowLookups";
ALTER TABLE "meeting_schedule_run" DROP COLUMN "allowLookups";
