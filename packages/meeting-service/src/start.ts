// Process bootstrap for the three roles: config, the database, listen, and a clean stop on SIGTERM.
import { buildApp } from './app.js'
import { loadConfig, type Role } from './config/env.js'
import { createPrisma } from './persistence/prisma.js'

export async function startRole(role: Exclude<Role, 'cli'>): Promise<void> {
  const config = loadConfig(role)
  const prisma = createPrisma(config.DATABASE_URL!)
  const app = await buildApp({ config, prisma, logger: true })
  await app.http.listen({ host: config.HOST, port: config.PORT })
  let stopping = false
  const stop = async (): Promise<void> => {
    if (stopping) return
    stopping = true
    await app.shutdown()
    await prisma.$disconnect()
    process.exit(0)
  }
  process.on('SIGTERM', () => void stop())
  process.on('SIGINT', () => void stop())
}
