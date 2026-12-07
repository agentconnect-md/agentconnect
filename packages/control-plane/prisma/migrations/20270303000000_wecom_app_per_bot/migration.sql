-- wecom-integration.md §6: a WeCom app credential belongs to the bot it serves, sealed beside its archive credential.
ALTER TABLE "bot_secret" ADD COLUMN "appCredential" TEXT;

DROP TABLE "wecom_org_app";
