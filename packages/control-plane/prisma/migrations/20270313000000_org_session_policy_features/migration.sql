-- org-session-policy.md: the features an organization's policy includes; null leaves features ungoverned.
ALTER TABLE "org_session_policy" ADD COLUMN "features" JSONB;
