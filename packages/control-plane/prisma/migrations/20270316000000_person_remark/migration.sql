-- A name an organization owner set for a chat participant, per platform and person id.
CREATE TABLE "person_remark" (
    "orgId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "personId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "person_remark_pkey" PRIMARY KEY ("orgId","platform","personId")
);

ALTER TABLE "person_remark" ADD CONSTRAINT "person_remark_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;
