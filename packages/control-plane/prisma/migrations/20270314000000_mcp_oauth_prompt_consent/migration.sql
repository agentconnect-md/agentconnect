-- Send `prompt=consent` with the authorization request: OIDC Core §11 requires it with an `offline_access` the server did not advertise.
ALTER TABLE "mcp_provider_oauth" ADD COLUMN "promptConsent" BOOLEAN NOT NULL DEFAULT false;
