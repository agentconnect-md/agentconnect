-- mobile-push.md §7.3: each push provider's health as the Control Plane last saw it, for the Setup Server.
-- CreateTable
CREATE TABLE "push_provider_status" (
    "provider" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "detail" TEXT,
    "lastSentAt" TIMESTAMPTZ(6),
    "lastFailureAt" TIMESTAMPTZ(6),
    "updatedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "push_provider_status_pkey" PRIMARY KEY ("provider")
);
