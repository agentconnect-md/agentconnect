-- mobile-push.md §2.1 `request`: who each capability request was forwarded to, per generation.
-- CreateTable
CREATE TABLE "capability_request_forward" (
    "requestId" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "userId" TEXT NOT NULL,
    "forwardedAt" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "capability_request_forward_pkey" PRIMARY KEY ("requestId","generation","userId")
);

-- AddForeignKey
ALTER TABLE "capability_request_forward" ADD CONSTRAINT "capability_request_forward_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "capability_request"("id") ON DELETE CASCADE ON UPDATE CASCADE;
