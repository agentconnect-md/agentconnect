-- session-visibility.md §3: the members a private direct session is shared with beside its owner.
ALTER TABLE "session_meta" ADD COLUMN "sharedWith" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
