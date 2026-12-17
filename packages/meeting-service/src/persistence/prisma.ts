// The process's PrismaClient over the pg driver adapter; the only place that constructs one.
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient, Prisma } from '../generated/prisma/client.js'

export { Prisma, PrismaClient }
/** A client or a transaction handle. */
export type Db = PrismaClient | Prisma.TransactionClient

export function createPrisma(databaseUrl: string, opts: { poolMax?: number } = {}): PrismaClient {
  const adapter = new PrismaPg({ connectionString: databaseUrl, ...(opts.poolMax ? { max: opts.poolMax } : {}) })
  return new PrismaClient({ adapter })
}
