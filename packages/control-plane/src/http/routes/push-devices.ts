// The caller's own mobile push registrations in one organization, and the badge (mobile-push.md §4.1, §2.4).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { Tag } from '../plugins/openapi.js'
import { ErrorDto } from '../dto/index.js'
import { PUSH_PLATFORMS, PUSH_PROVIDERS, PushEventsSchema, pushEvents } from '../../push/model.js'
import type { PushCaller } from '../../push/service.js'
import { PushRegistrationRefused } from '../../persistence/repositories/push.repo.js'

const PushEventsDto = z.object({
  replies: z.boolean(),
  approvals: z.boolean(),
  allApprovals: z.boolean(),
  requests: z.boolean()
})

const InstallationParams = z.object({ installationId: z.string().uuid() })

export const PushDeviceBody = z
  .strictObject({
    provider: z.enum(PUSH_PROVIDERS),
    platform: z.enum(PUSH_PLATFORMS),
    appId: z.string().trim().min(1).max(255),
    apnsEnvironment: z.enum(['sandbox', 'production']).optional(),
    token: z.string().trim().min(1).max(4096),
    appVersion: z.string().trim().min(1).max(64).optional(),
    events: PushEventsSchema.optional()
  })
  .superRefine((body, ctx) => {
    if (body.provider === 'apns' && !body.apnsEnvironment) {
      ctx.addIssue({ code: 'custom', path: ['apnsEnvironment'], message: 'required for apns' })
    }
    if (body.provider === 'fcm' && body.apnsEnvironment) {
      ctx.addIssue({ code: 'custom', path: ['apnsEnvironment'], message: 'only for apns' })
    }
  })

const PushRegistrationDto = z.object({
  installationId: z.string(),
  delivery: z.enum(['on', 'off']),
  reason: z.enum(['not_configured', 'unsupported_app']).optional(),
  events: PushEventsDto
})

const PushDeviceDto = z.object({
  installationId: z.string(),
  provider: z.enum(PUSH_PROVIDERS),
  platform: z.enum(PUSH_PLATFORMS),
  appId: z.string(),
  appVersion: z.string().nullable(),
  events: PushEventsDto,
  lastSeenAt: z.string(),
  createdAt: z.string()
})

const AttentionDto = z.object({
  unreadMyChats: z.number().int(),
  pendingApprovals: z.number().int(),
  pendingConfirmations: z.number().int(),
  badge: z.number().int()
})

const notConfigured = { delivery: 'off' as const, reason: 'not_configured' as const }

const refused = (reply: FastifyReply) =>
  reply.code(403).send({
    error: 'Forbidden',
    statusCode: 403,
    message: 'register devices from the app’s sign-in or the console, not with a personal API key'
  })

export function pushDeviceRoutes(deps: HttpDeps) {
  return async function pushDeviceRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const caller = (req: FastifyRequest): PushCaller => ({
      orgId: req.orgCtx!.orgId,
      userId: req.orgCtx!.userId,
      ...(req.apiKeyId ? { apiKeyId: req.apiKeyId } : {})
    })

    r.put(
      '/me/push-devices/:installationId',
      {
        // A member's own registration changes no organization resource, so a read-only sign-in may make it (§4.1).
        config: { ownStateWrite: true },
        schema: {
          tags: [Tag.Notifications],
          summary: 'Register this device for push notifications',
          description:
            "Registers or refreshes one app installation's push token for the caller in this organization, from an OAuth sign-in (read-only is enough) or the console; a personal API key or an agent's delegated call gets 403. `installationId` is a UUID the app keeps per account on this install, so a token rotation updates the row. Answers `delivery: off` (not an error) when the deployment cannot push to this app, and then keeps nothing; the app keeps its own local notifications. The token is stored sealed and never returned.",
          operationId: 'registerPushDevice',
          params: InstallationParams,
          body: PushDeviceBody,
          response: { 200: PushRegistrationDto, 400: ErrorDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        const { installationId } = req.params
        // An agent's delegated call acts for the member but must not subscribe a phone on their behalf.
        if (req.delegatedInvocation) return refused(reply)
        if (!deps.push) return { installationId, ...notConfigured, events: pushEvents(req.body.events ?? {}) }
        try {
          return await deps.push.register(caller(req), installationId, req.body)
        } catch (err) {
          if (err instanceof PushRegistrationRefused) return refused(reply)
          throw err
        }
      }
    )

    r.delete(
      '/me/push-devices/:installationId',
      {
        config: { ownStateWrite: true },
        schema: {
          tags: [Tag.Notifications],
          summary: 'Remove a device from push notifications',
          description:
            'Removes one of the caller’s own registrations in this organization. Idempotent: an unknown installation answers 204 too.',
          operationId: 'removePushDevice',
          params: InstallationParams,
          response: { 204: z.null() }
        }
      },
      async (req, reply) => {
        await deps.push?.unregister(caller(req), req.params.installationId)
        return reply.code(204).send(null)
      }
    )

    r.get(
      '/me/push-devices',
      {
        schema: {
          tags: [Tag.Notifications],
          summary: 'List your push devices',
          description: 'The caller’s own registered app installations in this organization, without their tokens.',
          operationId: 'listPushDevices',
          response: { 200: z.object({ devices: z.array(PushDeviceDto) }) }
        }
      },
      async (req) => ({ devices: deps.push ? await deps.push.list(caller(req)) : [] })
    )

    r.get(
      '/me/attention',
      {
        schema: {
          tags: [Tag.Notifications],
          summary: 'Count what waits on you',
          description:
            'The badge a push carries: the caller’s unread own web chats without the sessions of meetings, the sessions awaiting an approval the caller may answer, and the MCP write confirmations waiting on them, over all of their sessions in this organization.',
          operationId: 'getMyAttention',
          response: { 200: AttentionDto }
        }
      },
      async (req) =>
        deps.push
          ? deps.push.attention(caller(req))
          : { unreadMyChats: 0, pendingApprovals: 0, pendingConfirmations: 0, badge: 0 }
    )
  }
}
