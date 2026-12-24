-- CreateTable
CREATE TABLE "deployment_license" (
    "id" INTEGER NOT NULL,
    "deploymentId" UUID NOT NULL,
    "sourceId" UUID,
    "contractId" UUID,
    "generation" INTEGER NOT NULL,
    "certificate" TEXT,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "issuedAt" TIMESTAMPTZ(3),
    "state" TEXT NOT NULL,
    "firstDay" DATE,
    "endsAt" DATE,
    "completeThrough" DATE,
    "sentThrough" DATE,
    "nextRenew" TIMESTAMPTZ(3) NOT NULL,
    "nextSync" TIMESTAMPTZ(3) NOT NULL,
    "leaseId" UUID,
    "leaseUntil" TIMESTAMPTZ(3),
    "lastError" TEXT,
    "closing" JSONB,

    CONSTRAINT "deployment_license_pkey" PRIMARY KEY ("id"),
    CHECK ("id" = 1)
);

-- CreateTable
CREATE TABLE "deployment_usage_day" (
    "sourceId" UUID NOT NULL,
    "generation" INTEGER NOT NULL,
    "day" DATE NOT NULL,
    "used" INTEGER NOT NULL,
    "acknowledged" INTEGER NOT NULL DEFAULT 0,
    "rejected" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "deployment_usage_day_pkey" PRIMARY KEY ("sourceId","generation","day")
);

-- Count only a committed increase, including the first milestone on older daemons.
CREATE FUNCTION record_deployment_usage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    delta integer := NEW.used - COALESCE(OLD.used, 0);
    today date := (now() AT TIME ZONE 'UTC')::date;
BEGIN
    IF delta > 0 THEN
        INSERT INTO deployment_usage_day AS d ("sourceId", generation, day, used)
        SELECT "sourceId", generation, today, delta FROM deployment_license
        WHERE id = 1 AND state = 'active' AND today >= "firstDay" AND today < "endsAt"
        FOR SHARE
        ON CONFLICT ("sourceId", generation, day) DO UPDATE SET used = d.used + EXCLUDED.used;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER deployment_usage AFTER INSERT OR UPDATE OF used ON org_session_month
FOR EACH ROW EXECUTE FUNCTION record_deployment_usage();
