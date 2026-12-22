/**
 * Per-worker harness for the `store-postgres` project.
 *
 * One `PostgresAsyncDatabase` per Vitest pool, on that pool's own database from
 * `global-setup.ts`. The first `LocalStore` materializes the schema through the very
 * SQLite→PostgreSQL rewrite the daemon pool uses, then the advisory lock is released so
 * a suite may open its own `PostgresDataPlane` on the same database. Per-test isolation
 * is a schema-wide sweep, the way the control-plane integration project does it.
 */
import { afterAll, beforeEach, inject } from 'vitest'
import { PostgresAsyncDatabase } from '../../src/store/postgres-async-database.js'
import { armPostgresStoreBackend, openTestStore } from '../store-support.js'

const poolId = Number(process.env.VITEST_POOL_ID ?? '1')
const databaseUrl = inject('storeDatabaseUrls')[poolId - 1]
if (!databaseUrl) throw new Error(`No store database provisioned for Vitest pool ${poolId}`)

// The gated pool-store suites read this; in this project they are no longer gated out.
process.env.DATA_PLANE_TEST_DATABASE_URL = databaseUrl

const database = await PostgresAsyncDatabase.open({ version: 1, databaseUrl, maxConnections: 2 })
armPostgresStoreBackend(database)
await (await openTestStore()).close()
await database.finishSchemaInitialization()

// Empties the tables that hold rows and rewinds every sequence, so a test sees a blank store; TRUNCATE rewrites each table even when it is empty.
const SWEEP_SQL = `DO $sweep$
DECLARE t text; found int;
BEGIN
  PERFORM set_config('session_replication_role', 'replica', true);
  FOR t IN SELECT c.relname FROM pg_class c
           WHERE c.relnamespace = 'agentconnect_cloud_store'::regnamespace AND c.relkind = 'r'
             AND c.relname <> '_local_store_schema_version'
  LOOP
    EXECUTE format('SELECT 1 FROM %I LIMIT 1', t) INTO found;
    IF found IS NOT NULL THEN EXECUTE format('DELETE FROM %I', t); END IF;
  END LOOP;
  PERFORM setval(s.seqrelid, s.seqstart, false) FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
    WHERE c.relnamespace = 'agentconnect_cloud_store'::regnamespace;
END $sweep$;`

beforeEach(async () => {
  await database.exec(SWEEP_SQL)
})

afterAll(async () => {
  await database.close()
})
