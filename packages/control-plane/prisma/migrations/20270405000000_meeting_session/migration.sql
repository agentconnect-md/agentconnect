-- A conversation opened for a Google Meeting (google-meeting-service.md §14); every row so far stays unmarked.
ALTER TABLE "session_meta" ADD COLUMN "meeting" BOOLEAN NOT NULL DEFAULT false;
