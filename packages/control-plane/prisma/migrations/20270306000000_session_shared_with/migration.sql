-- session-visibility.md §3: the members a private direct session is shared with beside its owner.
ALTER TABLE "session_meta" ADD COLUMN "sharedWith" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- The prune and the account merge search by member; almost every list is empty, so only non-empty ones are indexed.
CREATE INDEX "session_meta_sharedWith_gin_idx" ON "session_meta" USING GIN ("sharedWith") WHERE "sharedWith" <> '{}';
