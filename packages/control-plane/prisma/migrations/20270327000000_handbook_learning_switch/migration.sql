-- organization-handbook.md §6.4: the organization's Handbook learning switch; every organization that exists now starts off, and one created afterwards starts on, also when an older replica creates it.
ALTER TABLE "org" ADD COLUMN "handbookLearning" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "org" ALTER COLUMN "handbookLearning" SET DEFAULT true;
ALTER TABLE "org" ADD COLUMN "handbookLearningChangedAt" TIMESTAMPTZ(6);
ALTER TABLE "org" ADD COLUMN "handbookLearningChangedByUserId" TEXT;
