// Prisma CLI configuration; the runtime client is built with the pg adapter in src/persistence/prisma.ts.
import { defineConfig } from 'prisma/config'

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // Read directly: `prisma generate` runs with no DATABASE_URL, and only migrate needs it.
  datasource: { url: process.env.DATABASE_URL ?? '' }
})
