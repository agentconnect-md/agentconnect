-- The trial chat card that offers connecting a daemon was shown in this organization; set once by the console.
ALTER TABLE "org" ADD COLUMN "daemonOfferShown" BOOLEAN NOT NULL DEFAULT false;
