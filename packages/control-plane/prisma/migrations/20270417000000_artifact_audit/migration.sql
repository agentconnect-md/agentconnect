ALTER TYPE "AuditKind" ADD VALUE 'artifact_upload';
ALTER TYPE "AuditKind" ADD VALUE 'artifact_access_change';
ALTER TYPE "AuditKind" ADD VALUE 'artifact_link_change';
ALTER TYPE "AuditKind" ADD VALUE 'artifact_delete';

-- Preserve view grants. An artifact's name is free text, so it is shown for artifact events only.
CREATE OR REPLACE VIEW org_audit_entry WITH (security_barrier = true) AS
SELECT e.id, e."orgId", e."writeTx", e."createdAt", e.kind::text AS kind,
       e."actorUserId", u."displayName" AS "actorName", e."agentId", e."daemonId", e."sessionId",
       CASE WHEN e."frameType" ~ '^[A-Za-z0-9_./-]{1,96}$' THEN e."frameType" END AS "frameType",
       (SELECT COALESCE(jsonb_object_agg(k, v), '{}'::jsonb)
          FROM jsonb_each(CASE WHEN jsonb_typeof(e.details) = 'object' THEN e.details ELSE '{}'::jsonb END) AS d(k, v)
         WHERE k IN ('action', 'operation', 'source', 'status', 'role', 'previousRole', 'principalType',
                     'agentName', 'fields', 'launchId', 'runtime', 'parentSessionId', 'triggeredBy', 'hookKind',
                     'authenticatedAt', 'startedAt', 'endedAt', 'mcpProviderId', 'tool', 'protocol', 'method', 'enabled', 'access', 'memberSource', 'platform',
                     'repoFullName', 'pullNumber', 'provider', 'previousAccess', 'materialize', 'previousMaterialize', 'installationAuthId',
                     'userId', 'targetId', 'connectionId', 'domainId', 'inviteLinkId', 'agentId', 'sessionId',
                     'artifactId', 'folderId', 'objectType', 'name', 'mediaType', 'bytes',
                     'apiKeyId', 'deviceId', 'computerId', 'hookId', 'cronId', 'repoAuthId', 'operationId', 'knowledgeId')
           AND jsonb_typeof(v) IN ('string', 'boolean', 'number')
           AND CASE WHEN k = 'fields' THEN length(v #>> '{}') <= 1024 AND v #>> '{}' ~ '^[A-Za-z0-9_,]+$'
                    WHEN k IN ('sessionId', 'parentSessionId') THEN length(v #>> '{}') <= 512 AND v #>> '{}' ~ '^[A-Za-z0-9_./:-]+$'
                    WHEN k = 'repoFullName'
                    THEN length(v #>> '{}') <= 255 AND v #>> '{}' ~ '^[[:alnum:]_. +()&-]+(/[[:alnum:]_. +()&-]+)+$'
                    WHEN k = 'name' THEN e.kind::text LIKE 'artifact\_%' AND length(v #>> '{}') <= 1024 AND v #>> '{}' !~ '[[:cntrl:]]'
                    WHEN k = 'mediaType' THEN length(v #>> '{}') <= 255 AND v #>> '{}' ~ '^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$'
                    WHEN k = 'targetId' AND e.kind::text = 'artifact_access_change'
                    THEN length(v #>> '{}') <= 600 AND v #>> '{}' !~ '[[:cntrl:][:space:]]'
                    ELSE v #>> '{}' ~ '^[A-Za-z0-9_.:-]{1,128}$' END) AS metadata,
       e.changes,
       CASE WHEN e.kind::text IN ('web_sign_in', 'device_sign_in') THEN host(e."ipAddress") END AS "ipAddress"
  FROM audit_event e
  LEFT JOIN membership m ON m."orgId" = e."orgId" AND m."userId" = e."actorUserId"
  LEFT JOIN app_user u ON u.id = m."userId"
 WHERE e."orgId" IS NOT NULL;
