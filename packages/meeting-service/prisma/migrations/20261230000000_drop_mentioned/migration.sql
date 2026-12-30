-- The end of the `mentioned` event (google-meeting-service.md §20 item 9): no release since v2.25.0-rc.22 writes the kind or reads the column.
-- Postgres cannot drop one value of an enum, so the type is replaced, in one transaction: a write beside it waits and then finds the new type.
BEGIN;
LOCK TABLE "event_outbox" IN ACCESS EXCLUSIVE MODE;
-- An event of the kind that an older release left waits for nobody.
DELETE FROM "event_outbox" WHERE "kind" = 'mentioned';
CREATE TYPE "event_kind_new" AS ENUM ('admitted', 'failed', 'ended', 'ready', 'speech');
ALTER TABLE "event_outbox" ALTER COLUMN "kind" TYPE "event_kind_new" USING ("kind"::text::"event_kind_new");
ALTER TYPE "event_kind" RENAME TO "event_kind_old";
ALTER TYPE "event_kind_new" RENAME TO "event_kind";
DROP TYPE "event_kind_old";
COMMIT;

-- After the commit, so that no lock on `meeting` is held beside the one above: a state change takes `meeting` first, then its event.
ALTER TABLE "meeting" DROP COLUMN "last_mention_at";
