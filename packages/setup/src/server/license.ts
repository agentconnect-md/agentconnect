import { existsSync } from 'node:fs'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { z } from 'zod'

export interface SetupLicense {
  read(): Promise<unknown>
  directory?(orgId: string, body?: unknown): Promise<unknown>
  activate(key: string): Promise<void>
  renew(): Promise<void>
  close(): Promise<void>
}

// Only a distribution-installed adapter may contact the license authority.
export async function loadLicense(env: NodeJS.ProcessEnv, databaseUrl: string): Promise<SetupLicense | undefined> {
  const path = new URL('./license-adapter.js', import.meta.url)
  if (!env.EE_LICENSE_IDENTITY_FILE || (env.EE_EDITION_MODE ?? 'self-hosted') !== 'self-hosted' || !existsSync(path))
    return
  const adapter = await import(path.href)
  return adapter.openLicense(databaseUrl, env.EE_LICENSE_IDENTITY_FILE)
}

const messages = {
  invalid_activation_key: 'The activation key is invalid, expired or revoked.',
  contract_inactive: 'The contract is not active. Check its start and end dates.',
  identity_mismatch: 'Setup and the Control Plane must use the same deployment identity.',
  deployment_conflict: 'This deployment is already bound to a different activation.',
  deployment_unavailable: 'Another operation is in progress or the license state changed. Refresh and try again.',
  invalid_deployment: 'The deployment credential was rejected. Check the mounted identity.',
  deployment_revoked: 'This deployment has been revoked.',
  contract_terminated: 'The contract has been terminated.',
  reporting_closed: 'The contract reporting window has closed.',
  generation_conflict: 'The deployment generation has changed. Check the recovery configuration.',
  usage_rejected: 'Some usage reports need reconciliation.',
  not_activated: 'Activate this deployment first.'
}

function failure(code: string) {
  return Object.hasOwn(messages, code)
    ? messages[code as keyof typeof messages]
    : 'License synchronization failed. Check connectivity and try again.'
}

const status = z.object({
  state: z.enum(['unconfigured', 'pending', 'active', 'expired', 'invalid', 'revoked', 'closing', 'closed']),
  deploymentId: z.uuid(),
  contractId: z.uuid().nullish(),
  sourceId: z.uuid().nullish(),
  issuedAt: z.date().optional(),
  expiresAt: z.date().optional(),
  contractEndsAt: z.iso.date().optional(),
  nextRenew: z.date().optional(),
  nextSync: z.date().optional(),
  completeThrough: z.date().nullish(),
  directoryConfigured: z.boolean().optional(),
  capabilities: z.record(z.string(), z.enum(['active', 'read_only'])).optional(),
  lastError: z
    .string()
    .nullish()
    .transform((value) => (value ? failure(value) : null)),
  rejected: z
    .array(z.unknown())
    .optional()
    .transform((rows) => rows?.length ?? 0)
})
const activation = z.strictObject({
  activationKey: z
    .string()
    .trim()
    .regex(/^aclk_[\w-]{43}$/)
})

export function registerLicense(
  app: FastifyInstance,
  license: SetupLicense,
  access: (req: FastifyRequest, reply: FastifyReply) => Promise<void>
) {
  app.addHook('onClose', async () => license.close())
  const preHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store')
    await access(req, reply)
    if (!reply.sent && !req.setupPrincipal)
      return reply.code(403).send({ message: 'Sign in as a deployment administrator.' })
  }
  const send = async (reply: FastifyReply, action?: () => Promise<void>) => {
    try {
      await action?.()
      return reply.send(status.parse(await license.read()))
    } catch (error) {
      // Do not log or relay an upstream error body, request, certificate or credential.
      const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : ''
      if (Object.hasOwn(messages, code)) return reply.code(409).send({ message: failure(code) })
      return reply.code(503).send({ message: action ? failure(code) : 'License status is unavailable.' })
    }
  }
  app.get('/api/v1/license', { preHandler }, async (_req, reply) => send(reply))
  // Reject malformed input without logging parser errors that may include part of a submitted key.
  const write = {
    preHandler,
    bodyLimit: 1024,
    errorHandler: (_error: unknown, _req: FastifyRequest, reply: FastifyReply) =>
      reply.header('cache-control', 'no-store').code(400).send({ message: 'Invalid license request.' })
  }
  if (license.directory) {
    for (const method of ['GET', 'POST'] as const) {
      app.route({
        ...write,
        method,
        url: '/api/v1/license/directory/:orgId',
        async handler(req, reply) {
          const { orgId } = req.params as { orgId: string }
          try {
            return reply.send(await license.directory!(orgId, method === 'POST' ? (req.body ?? null) : undefined))
          } catch (err) {
            if (
              err instanceof Error &&
              err.name === 'DirectoryError' &&
              'status' in err &&
              typeof err.status === 'number' &&
              err.status < 500
            )
              return reply.code(err.status).send({ message: err.message })
            return reply.code(503).send({ message: 'Directory management is unavailable.' })
          }
        }
      })
    }
  }
  app.post('/api/v1/license/activate', write, async (req, reply) => {
    const parsed = activation.safeParse(req.body)
    if (!parsed.success) return reply.code(400).send({ message: 'Enter a valid activation key.' })
    return send(reply, () => license.activate(parsed.data.activationKey))
  })
  app.post('/api/v1/license/renew', write, async (_req, reply) => send(reply, () => license.renew()))
}
