-- External memory plugins are gone: an outside memory backend is attached as an ordinary MCP server (memory-evolution.md §1).
-- Explicit transaction: `migrate deploy` does not wrap files, and no agent may stay bound to a dropped connection.
BEGIN;

-- An agent that used one moves to managed memory, in the home its placement allows (memory-evolution.md §3.2.1).
-- The revision bump makes the owning daemon accept the changed definition.
UPDATE "agent"
SET
  "runtimeOverrides" = jsonb_set(
    "runtimeOverrides",
    '{memory}',
    jsonb_build_object(
      'provider', 'managed',
      'home', CASE WHEN "placementKind" = 'set' THEN 'control-plane' ELSE 'daemon' END
    )
  ),
  "configRevision" = "configRevision" + 1
WHERE "runtimeOverrides" -> 'memory' ->> 'provider' = 'external';

DROP TABLE "external_memory_grant";
DROP TABLE "external_memory_connection_secret";
DROP TABLE "external_memory_connection";
DROP TABLE "memory_plugin_installation";

DROP TYPE "ExternalMemoryConnectionStatus";
DROP TYPE "MemoryPluginTransport";

COMMIT;
