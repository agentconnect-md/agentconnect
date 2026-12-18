-- How the bot joins (google-meeting-service.md §14): an anonymous join takes no account.
CREATE TYPE "join_mode" AS ENUM ('account', 'anonymous');

ALTER TABLE "meeting" ADD COLUMN "join_mode" "join_mode" NOT NULL DEFAULT 'account';

ALTER TABLE "meeting_attempt" ALTER COLUMN "account_id" DROP NOT NULL;
