import { defineConfig } from 'vitest/config'
import { githubActionsReporters } from '../../scripts/vitest-github-reporters.js'

// Two projects, as the Control Plane's: `unit` is pure logic next to the source; `integration` runs against a real Postgres.
export default defineConfig({
  test: {
    reporters: githubActionsReporters('meeting-service.md'),
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['src/**/*.test.ts'], environment: 'node' }
      },
      {
        extends: true,
        test: {
          name: 'integration',
          pool: 'forks',
          include: ['test/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['./test/global-setup.ts'],
          setupFiles: ['./test/setup.db.ts'],
          fileParallelism: false,
          hookTimeout: 120_000,
          testTimeout: 30_000
        }
      }
    ]
  }
})
