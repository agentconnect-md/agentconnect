import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/*.integration.ts'],
    globalSetup: ['../control-plane/test/global-setup.ts'],
    setupFiles: ['../control-plane/test/setup.db.ts'],
    pool: 'forks',
    maxWorkers: 1,
    hookTimeout: 120000,
    testTimeout: 30000
  }
})
