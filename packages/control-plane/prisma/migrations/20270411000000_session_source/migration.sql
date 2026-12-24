ALTER TABLE org_session_policy ADD COLUMN entitlement JSONB;

CREATE TABLE session_source_day (
    "sourceId" UUID NOT NULL,
    day DATE NOT NULL,
    used INTEGER NOT NULL,
    PRIMARY KEY ("sourceId", day)
);

-- The policy row orders an organization switching sources against a concurrent count.
CREATE FUNCTION record_source_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    delta integer := NEW.used - COALESCE(OLD.used, 0);
BEGIN
    IF delta > 0 THEN
        INSERT INTO session_source_day AS d ("sourceId", day, used)
        SELECT (entitlement->>'sourceId')::uuid, (now() AT TIME ZONE 'UTC')::date, delta
          FROM org_session_policy
         WHERE "orgId" = NEW."orgId" AND entitlement IS NOT NULL
           AND now() >= (entitlement->>'startsAt')::timestamptz
           AND now() < (entitlement->>'endsAt')::timestamptz
        FOR SHARE
        ON CONFLICT ("sourceId", day) DO UPDATE SET used = d.used + EXCLUDED.used;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER source_usage AFTER INSERT OR UPDATE OF used ON org_session_month
FOR EACH ROW EXECUTE FUNCTION record_source_usage();
