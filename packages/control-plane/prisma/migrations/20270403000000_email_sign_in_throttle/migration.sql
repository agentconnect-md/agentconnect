-- Counters that cap how many sign-in links go to one address and out of the deployment (email-link-sign-in.md §5); the key holds a keyed hash, never an address.
CREATE TABLE "email_sign_in_throttle" (
    "key" TEXT NOT NULL,
    "windowAt" TIMESTAMPTZ(6) NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "email_sign_in_throttle_pkey" PRIMARY KEY ("key")
);

CREATE INDEX "email_sign_in_throttle_windowAt_idx" ON "email_sign_in_throttle"("windowAt");
