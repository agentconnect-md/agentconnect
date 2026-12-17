// buildApp: the factory both production and tests call (google-meeting-service.md §4.1).
import Fastify, { type FastifyInstance } from 'fastify'
import { systemClock, type Clock } from './clock.js'
import type { MeetingServiceConfig } from './config/env.js'
import { buildContainer, type Container } from './container.js'
import type { PrismaClient } from './persistence/prisma.js'

export interface BuildAppDeps {
  config: MeetingServiceConfig
  prisma: PrismaClient
  clock?: Clock
  logger?: boolean
}

export interface MeetingServiceApp {
  http: FastifyInstance
  container: Container
  shutdown(): Promise<void>
}

export async function buildApp(deps: BuildAppDeps): Promise<MeetingServiceApp> {
  const container = buildContainer({ config: deps.config, prisma: deps.prisma, clock: deps.clock ?? systemClock })
  // Request logs carry the path only: a query may hold a download signature (§16).
  const http = Fastify({
    logger: deps.logger
      ? { serializers: { req: (req) => ({ method: req.method, url: req.url.split('?')[0] }) } }
      : false
  })
  http.get('/healthz', async () => ({ ok: true }))
  http.get('/readyz', async (_req, reply) => {
    try {
      await deps.prisma.$queryRaw`SELECT 1`
      return { ok: true }
    } catch {
      return reply.code(503).send({ ok: false })
    }
  })
  await http.ready()
  return {
    http,
    container,
    async shutdown() {
      await http.close()
    }
  }
}

export { loadConfig, type MeetingServiceConfig, type Role } from './config/env.js'
