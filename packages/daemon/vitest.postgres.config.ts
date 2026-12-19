import { defineConfig } from 'vitest/config'
import { storePostgresWorkerCount } from './test/store-postgres/workers.js'
import { githubActionsReporters } from '../../scripts/vitest-github-reporters.js'

/**
 * The `store-postgres` project: the daemon's store suites re-run with `LocalStore` opened
 * over `PostgresAsyncDatabase` instead of `node:sqlite`, against a Testcontainers
 * `postgres:16-alpine`. The pool runs this SQL for real, so SQLite-only constructs
 * (two-arg `MAX`/`MIN`, `IFNULL`, `datetime()`, …) fail here instead of on a cluster.
 *
 * A separate config file, not a second project in `vitest.config.ts`, so `vitest run` and
 * every targeted `vitest run <file>` in CI stay Docker-free.
 */
export default defineConfig({
  test: {
    name: 'store-postgres',
    environment: 'node',
    include: [
      'test/local-store.test.ts',
      'test/message-provenance.test.ts',
      'test/ahp/checkpoint-store.test.ts',
      'test/session-executor-store.test.ts',
      'test/memory-entries.test.ts',
      'test/store-concurrency.test.ts',
      'test/memory-capture-outbox.test.ts',
      'test/store-retention.test.ts',
      'test/decision-verdict-store.test.ts',
      'test/decision-evaluations.test.ts',
      'test/decision-model-evaluations.test.ts',
      'test/source-cache-store.test.ts',
      'test/assistant-items.test.ts',
      'test/assistant-drafts.test.ts',
      'test/assistant-subsessions.test.ts',
      'test/assistant-watch-tasks.test.ts',
      'test/session-messages-store.test.ts',
      'test/assistant-checks.test.ts',
      'test/assistant-proposals.test.ts',
      'test/assistant-activity.test.ts',
      'test/assistant-widened.test.ts',
      'test/assistant-reminders.test.ts',
      'test/place-time-zones.test.ts',
      'test/meeting-records.test.ts',
      'test/knowledge-suggestions-store.test.ts',
      'test/email-messages-store.test.ts',
      'test/session-metadata-last-reply.test.ts',
      'test/postgres-async-database.int.test.ts',
      'test/postgres-pool-store.int.test.ts',
      'test/postgres-transcript-org.int.test.ts',
      'test/postgres-intake-migration.int.test.ts',
      'test/postgres-display-name-cleanup.int.test.ts'
    ],
    globalSetup: ['./test/tmpdir-global-setup.ts', './test/store-postgres/global-setup.ts'],
    setupFiles: ['./test/store-postgres/setup.ts'],
    maxWorkers: storePostgresWorkerCount(),
    fileParallelism: true,
    hookTimeout: 120_000,
    // Every statement is a round trip to a Dockerized Postgres, so Vitest's 5s unit budget
    // would time out on runner weather, not on the code.
    testTimeout: 30_000,
    reporters: githubActionsReporters('daemon-store-postgres.md')
  }
})
