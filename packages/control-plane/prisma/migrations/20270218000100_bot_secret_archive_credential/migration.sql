-- A conversation archive's server address and access token, sealed together (wecom-conversation-archive.md §3).
ALTER TABLE "bot_secret" ADD COLUMN "archiveCredential" TEXT;
