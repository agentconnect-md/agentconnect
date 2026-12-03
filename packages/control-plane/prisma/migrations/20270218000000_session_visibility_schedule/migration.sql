-- A schedule's run is seen by whoever can see its schedule, decided when it is read (session-visibility.md §4.6).
ALTER TYPE "SessionVisibility" ADD VALUE 'schedule';

ALTER TABLE "session_meta" ADD COLUMN "cronId" UUID;

CREATE INDEX "session_meta_cronId_idx" ON "session_meta"("cronId");
