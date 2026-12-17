// buildApp: the factory both production and tests call (google-meeting-service.md §4.1).
import Fastify, { type FastifyInstance } from 'fastify'
import { pathOnlyRequestLog } from '@agentconnect.md/observability'
import { systemClock, type Clock } from './clock.js'
import type { MeetingServiceConfig } from './config/env.js'
import { buildContainer, type Container } from './container.js'
import { registerIdpRoutes } from './http/idp-routes.js'
import { Idp } from './idp/idp.js'
import type { SamlSigner } from './idp/signer.js'
import type { PrismaClient } from './persistence/prisma.js'

export interface BuildAppDeps {
  config: MeetingServiceConfig
  prisma: PrismaClient
  clock?: Clock
  logger?: boolean
  /** The idp role's signer over the key read from its Secret. */
  signer?: SamlSigner
  /** The idp role serves HTTPS with its own certificate. */
  https?: { key: string; cert: string }
}

export interface MeetingServiceApp {
  http: FastifyInstance
  container: Container
  shutdown(): Promise<void>
}

export async function buildApp(deps: BuildAppDeps): Promise<MeetingServiceApp> {
  const container = buildContainer({ config: deps.config, prisma: deps.prisma, clock: deps.clock ?? systemClock })
  // Request logs and 404 answers carry the path only: a query may hold a SAML request or a download signature (§16).
  const requestLog = pathOnlyRequestLog()
  const options = requestLog.serverOptions({ logger: deps.logger ?? false })
  const http = (deps.https
    ? Fastify({ logger: options.logger, https: deps.https })
    : Fastify(options)) as unknown as FastifyInstance
  http.setNotFoundHandler(requestLog.notFound)
  const log = (event: string, fields: object): void => {
    if (deps.logger) http.log.info({ event, ...fields })
  }
  http.get('/healthz', async () => ({ ok: true }))
  http.get('/readyz', async (_req, reply) => {
    try {
      await deps.prisma.$queryRaw`SELECT 1`
      return { ok: true }
    } catch {
      return reply.code(503).send({ ok: false })
    }
  })
  if (deps.config.role === 'idp') {
    if (!deps.signer) throw new Error('the idp role needs its signer')
    const idp = new Idp(deps.prisma, container.clock, deps.signer, {
      entityId: deps.config.MEETING_IDP_ENTITY_ID!,
      assertionTtlSec: deps.config.MEETING_ASSERTION_TTL_SEC
    })
    registerIdpRoutes(http, idp, log)
  }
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
