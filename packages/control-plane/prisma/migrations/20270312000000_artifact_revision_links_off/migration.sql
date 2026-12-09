-- artifacts.md D45 (2026-12-09): no link stays on one revision, so every live revision link, legacy ones included, turns off.
UPDATE "artifact_share" SET "revokedAt" = now(), "updatedAt" = now() WHERE "kind" = 'revision' AND "revokedAt" IS NULL;
