// The integration project's client, and an empty database before each test.
import { PrismaPg } from '@prisma/adapter-pg'
import { afterAll, beforeEach, inject } from 'vitest'
import { PrismaClient } from '../src/generated/prisma/client.js'

const connectionString = inject('databaseUrl')
process.env.DATABASE_URL = connectionString

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) })

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ relname: string }[]>`
    SELECT c.relname FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'`
  if (tables.length > 0)
    await prisma.$executeRawUnsafe(
      `TRUNCATE ${tables.map((t) => `"${t.relname}"`).join(', ')} RESTART IDENTITY CASCADE`
    )
})

afterAll(async () => {
  await prisma.$disconnect()
})
