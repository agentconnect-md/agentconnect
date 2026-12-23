import { defineConfig } from 'vitest/config'
import { githubActionsReporters } from '../../scripts/vitest-github-reporters.js'

// The `call-lock` project: a meeting's locked session on the real pinned adapters, npm-installed under $AC_TEST_ACP_PREFIX, kept apart from `vitest run`.
if (!process.env.AC_TEST_ACP_PREFIX) throw new Error('AC_TEST_ACP_PREFIX must name the npm prefix with the adapters')

export default defineConfig({
  test: {
    name: 'call-lock',
    environment: 'node',
    include: ['test/meeting-call-lock.int.test.ts'],
    globalSetup: ['./test/tmpdir-global-setup.ts'],
    // The test moves the daemon's own working directory, which a worker thread cannot do.
    pool: 'forks',
    testTimeout: 120_000,
    reporters: githubActionsReporters('daemon-call-lock.md')
  }
})
