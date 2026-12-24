ALTER TYPE "AuditKind" ADD VALUE 'agent_create';
ALTER TYPE "AuditKind" ADD VALUE 'agent_update';
ALTER TYPE "AuditKind" ADD VALUE 'agent_delete';
ALTER TYPE "AuditKind" ADD VALUE 'agent_permission_change';
ALTER TYPE "AuditKind" ADD VALUE 'session_start';
ALTER TYPE "AuditKind" ADD VALUE 'session_end';
ALTER TYPE "AuditKind" ADD VALUE 'session_visibility_change';
ALTER TABLE audit_event ADD COLUMN changes jsonb;

-- A daemon reports an end after each turn. Idle sessions can still receive another turn.
CREATE FUNCTION audit_session_lifecycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    actor text;
    attrs jsonb;
    closed boolean := NEW."endedAt" IS NOT NULL AND (NEW.status IS NULL OR NEW.status = 'closed');
BEGIN
    IF TG_OP = 'UPDATE' AND (NOT closed OR (OLD."endedAt" IS NOT NULL AND (OLD.status IS NULL OR OLD.status = 'closed'))) THEN
        RETURN NULL;
    END IF;

    -- Inherited visibility on a child is not evidence that its parent's owner launched it.
    IF NEW."parentSessionId" IS NULL AND NEW."ownerIdentity" LIKE 'user:%' THEN
        actor := substr(NEW."ownerIdentity", 6);
    END IF;
    -- Outward session IDs are opaque strings. The older audit_event.sessionId accepts UUIDs only.
    attrs := jsonb_strip_nulls(jsonb_build_object(
        'sessionId', NEW.id, 'parentSessionId', NEW."parentSessionId", 'platform', NEW.platform,
        'hookKind', NEW."hookKind", 'cronId', NEW."cronId", 'runtime', NEW.runtime,
        'triggeredBy', CASE WHEN NEW.platform IS DISTINCT FROM 'webchat'
                             AND NEW."triggeredBy" ~ '^[A-Za-z0-9_.:-]{1,128}$' THEN NEW."triggeredBy" END,
        'startedAt', to_char(NEW."startedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ));
    IF TG_OP = 'INSERT' THEN
        INSERT INTO audit_event ("orgId", kind, "actorUserId", "agentId", "daemonId", details)
        VALUES (NEW."orgId", 'session_start', actor, NEW."agentId", NEW."daemonId", attrs);
    END IF;
    IF closed THEN
        -- A timeout is a daemon action. The initiator belongs to the start event only.
        INSERT INTO audit_event ("orgId", kind, "agentId", "daemonId", details)
        VALUES (NEW."orgId", 'session_end', NEW."agentId", NEW."daemonId",
                (attrs - 'triggeredBy') || jsonb_build_object('endedAt', to_char(NEW."endedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER session_lifecycle_audit AFTER INSERT OR UPDATE OF "endedAt" ON session_meta
FOR EACH ROW EXECUTE FUNCTION audit_session_lifecycle();

CREATE FUNCTION audit_launch_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.status = 'launching' OR (TG_OP = 'UPDATE' AND OLD.status = NEW.status) THEN
        RETURN NULL;
    END IF;
    INSERT INTO audit_event ("orgId", kind, "actorUserId", "agentId", "daemonId", details)
    SELECT a."orgId", (CASE WHEN NEW.status = 'running' THEN 'agent_launch' ELSE 'agent_stop' END)::"AuditKind",
           CASE WHEN NEW.status = 'running' THEN NEW."createdByUserId" END, a.id, NEW."daemonId",
           jsonb_build_object('launchId', NEW.id, 'agentName', a.name, 'runtime', NEW.runtime, 'status', NEW.status)
      FROM agent a WHERE a.id = NEW."agentId";
    RETURN NULL;
END;
$$;
CREATE TRIGGER launch_status_audit AFTER INSERT OR UPDATE OF status ON agent_launch
FOR EACH ROW EXECUTE FUNCTION audit_launch_status();

-- Preserve the existing view's grants. Only explicitly constructed permission comparisons live in changes.
CREATE OR REPLACE VIEW org_audit_entry WITH (security_barrier = true) AS
SELECT e.id, e."orgId", e."writeTx", e."createdAt", e.kind::text AS kind,
       e."actorUserId", u."displayName" AS "actorName", e."agentId", e."daemonId", e."sessionId",
       CASE WHEN e."frameType" ~ '^[A-Za-z0-9_./-]{1,96}$' THEN e."frameType" END AS "frameType",
       (SELECT COALESCE(jsonb_object_agg(k, v), '{}'::jsonb)
          FROM jsonb_each(CASE WHEN jsonb_typeof(e.details) = 'object' THEN e.details ELSE '{}'::jsonb END) AS d(k, v)
         WHERE k IN ('action', 'operation', 'source', 'status', 'role', 'previousRole', 'principalType',
                     'agentName', 'fields', 'launchId', 'runtime', 'parentSessionId', 'triggeredBy', 'hookKind',
                     'startedAt', 'endedAt', 'mcpProviderId', 'tool', 'protocol', 'method', 'enabled', 'access', 'memberSource', 'platform',
                     'repoFullName', 'pullNumber', 'provider', 'previousAccess', 'materialize', 'previousMaterialize', 'installationAuthId',
                     'userId', 'targetId', 'connectionId', 'domainId', 'inviteLinkId', 'agentId', 'sessionId',
                     'apiKeyId', 'deviceId', 'computerId', 'hookId', 'cronId', 'repoAuthId', 'operationId', 'knowledgeId')
           AND jsonb_typeof(v) IN ('string', 'boolean', 'number')
           AND CASE WHEN k = 'fields' THEN length(v #>> '{}') <= 1024 AND v #>> '{}' ~ '^[A-Za-z0-9_,]+$'
                    WHEN k IN ('sessionId', 'parentSessionId') THEN length(v #>> '{}') <= 512 AND v #>> '{}' ~ '^[A-Za-z0-9_./:-]+$'
                    WHEN k = 'repoFullName'
                    THEN length(v #>> '{}') <= 255 AND v #>> '{}' ~ '^[[:alnum:]_. +()&-]+(/[[:alnum:]_. +()&-]+)+$'
                    ELSE v #>> '{}' ~ '^[A-Za-z0-9_.:-]{1,128}$' END) AS metadata,
       e.changes
  FROM audit_event e
  LEFT JOIN membership m ON m."orgId" = e."orgId" AND m."userId" = e."actorUserId"
  LEFT JOIN app_user u ON u.id = m."userId"
 WHERE e."orgId" IS NOT NULL;
