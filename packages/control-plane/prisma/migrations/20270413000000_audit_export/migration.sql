-- Existing rows sort before all live transactions without a table rewrite.
ALTER TABLE audit_event ADD COLUMN "writeTx" bigint NOT NULL DEFAULT 0;
ALTER TABLE audit_event ALTER COLUMN "writeTx" SET DEFAULT ((pg_current_xact_id())::text)::bigint;
CREATE INDEX audit_event_export_idx ON audit_event ("orgId", "writeTx", id);

-- The exporter can read this projection without access to raw messages, arguments or credentials.
CREATE VIEW org_audit_entry WITH (security_barrier = true) AS
SELECT e.id, e."orgId", e."writeTx", e."createdAt", e.kind::text AS kind,
       e."actorUserId", u."displayName" AS "actorName", e."agentId", e."daemonId", e."sessionId",
       CASE WHEN e."frameType" ~ '^[A-Za-z0-9_./-]{1,96}$' THEN e."frameType" END AS "frameType",
       (SELECT COALESCE(jsonb_object_agg(k, v), '{}'::jsonb)
          FROM jsonb_each(CASE WHEN jsonb_typeof(e.details) = 'object' THEN e.details ELSE '{}'::jsonb END) AS d(k, v)
         WHERE k IN ('action', 'operation', 'source', 'status', 'role', 'previousRole', 'principalType',
                     'tool', 'protocol', 'method', 'enabled', 'access', 'memberSource', 'platform',
                     'repoFullName', 'pullNumber', 'provider', 'previousAccess',
                     'userId', 'targetId', 'connectionId', 'domainId', 'inviteLinkId', 'agentId', 'sessionId',
                     'apiKeyId', 'deviceId', 'computerId', 'hookId', 'cronId', 'repoAuthId', 'operationId', 'knowledgeId')
           AND jsonb_typeof(v) IN ('string', 'boolean', 'number')
           AND CASE WHEN k = 'repoFullName'
                    THEN length(v #>> '{}') <= 255 AND v #>> '{}' ~ '^[[:alnum:]_. +()&-]+(/[[:alnum:]_. +()&-]+)+$'
                    ELSE v #>> '{}' ~ '^[A-Za-z0-9_.:-]{1,128}$' END) AS metadata
  FROM audit_event e
  LEFT JOIN membership m ON m."orgId" = e."orgId" AND m."userId" = e."actorUserId"
  LEFT JOIN app_user u ON u.id = m."userId"
 WHERE e."orgId" IS NOT NULL;
