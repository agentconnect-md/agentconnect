-- wecom-integration.md §6: an organization's WeCom app credential, its secret sealed under the organization's key.
CREATE TABLE "wecom_org_app" (
    "orgId" TEXT NOT NULL,
    "corpId" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "updatedBy" TEXT,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "wecom_org_app_pkey" PRIMARY KEY ("orgId")
);

ALTER TABLE "wecom_org_app" ADD CONSTRAINT "wecom_org_app_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;
