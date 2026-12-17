-- The organization's Google Meeting switch (google-meeting-service.md §10.2); no meeting record lives in this database.
CREATE TABLE "meeting_integration" (
    "orgId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "enabledAt" TIMESTAMPTZ(6),
    "enabledByUserId" TEXT,
    "noticeAcceptedAt" TIMESTAMPTZ(6),

    CONSTRAINT "meeting_integration_pkey" PRIMARY KEY ("orgId")
);

ALTER TABLE "meeting_integration" ADD CONSTRAINT "meeting_integration_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;
