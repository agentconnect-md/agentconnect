-- mobile-push.md §2.1: a webchat session is unread for its agent's reply, not for a turn that posted nothing.
ALTER TABLE "session_meta" ADD COLUMN "lastReplyAt" TIMESTAMPTZ(3);
