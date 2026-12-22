-- The daemon offer is for organizations created from here on, so every existing one counts as already shown.
UPDATE "org" SET "daemonOfferShown" = true WHERE NOT "daemonOfferShown";
