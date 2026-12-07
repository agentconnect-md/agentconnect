-- mobile-devices-qr-login.md §7.3: a final "signed out" background push to registrations a revocation removed.
-- CreateTable
CREATE TABLE "push_farewell" (
    "id" UUID NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "apnsEnvironment" TEXT,
    "token" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(6) NOT NULL,
    "claimOwner" UUID,
    "claimUntil" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "push_farewell_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "push_farewell_nextAttemptAt_idx" ON "push_farewell"("nextAttemptAt");

-- AddForeignKey
ALTER TABLE "push_farewell" ADD CONSTRAINT "push_farewell_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "org"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_farewell" ADD CONSTRAINT "push_farewell_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
