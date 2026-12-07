// The console's "Add device" dialog: one QR sign-in link, its heartbeat poll, approval and cancel (mobile-devices-qr-login.md §3).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { Tag } from '../plugins/openapi.js'
import { ErrorDto } from '../dto/index.js'
import { refuseWithoutOrgSso } from '../org-scope.js'
import { publicBaseUrl } from '../oauth/base.js'
import { consentOrigin } from '../oauth/routes.js'

const CreateBody = z.strictObject({
  orgId: z.string().min(1),
  scopes: z.array(z.enum(['mcp:read', 'mcp:write'])).max(2),
  // The phone-width console opens the link on the phone itself; no heartbeat rule, approval still required (§3.3).
  sameDevice: z.boolean().optional()
})
const LinkParams = z.object({ id: z.string().uuid() })
// The number the member picked from `matchChoices`, as the phone showed it (§4.1).
const ApproveBody = z.strictObject({ number: z.number().int().min(10).max(99) })

const DeviceInfoDto = z.object({
  name: z.string(),
  platform: z.enum(['ios', 'android', 'macos']),
  model: z.string().nullable(),
  osVersion: z.string().nullable(),
  appVersion: z.string().nullable()
})

const LinkDto = z.object({
  status: z.enum(['waiting', 'claimed', 'approved', 'redeemed', 'denied', 'cancelled', 'expired']),
  expiresAt: z.string(),
  device: DeviceInfoDto.optional(),
  deviceId: z.string().optional(),
  orgId: z.string(),
  orgName: z.string().nullable(),
  matchChoices: z.array(z.number().int()).optional()
})

const notFound = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'sign-in link not found' })

/** `https://<console>/mobile/link#v=2&s=<API base without https://>&c=<code>`: the secret rides the fragment (§3.2); v2 means number matching. */
export function deviceLinkUrl(consoleOrigin: string, apiBase: string, code: string): string {
  const server = apiBase.startsWith('https://') ? apiBase.slice('https://'.length) : apiBase
  return `${consoleOrigin}/mobile/link#v=2&s=${encodeURIComponent(server)}&c=${code}`
}

export function deviceLinkRoutes(deps: HttpDeps) {
  return async function deviceLinkRoutesPlugin(app: FastifyInstance): Promise<void> {
    app.addHook('preHandler', app.humanAuth)
    const r = app.withTypeProvider<ZodTypeProvider>()
    // Issuing a sign-in for a phone manages credentials, so only a signed-in person may (CLAUDE.md `interactiveOnly`).
    const config = { interactiveOnly: true }

    // Membership and the organization's SSO rule, exactly as the consent page checks them.
    const admitted = async (req: FastifyRequest, reply: FastifyReply, orgId: string): Promise<boolean> => {
      if (!(await deps.repos.org.roleOf(orgId, req.principal!.userId))) {
        void reply.code(403).send({ error: 'Forbidden', statusCode: 403, message: 'not a member of that organization' })
        return false
      }
      return !(await refuseWithoutOrgSso(deps.orgSsoSession, req, reply, orgId))
    }

    r.post(
      '/me/device-links',
      {
        config,
        schema: {
          tags: [Tag.Profile],
          summary: 'Show a QR code to sign a phone in',
          description:
            'Creates a two-minute, single-use sign-in link for the AgentConnect app in one of your organizations. The returned URL carries the code in its fragment; the dialog must poll the link to keep it alive, except for a `sameDevice` link opened on the phone itself, which lives out its two minutes. Interactive sign-in only.',
          operationId: 'createDeviceLink',
          body: CreateBody,
          response: {
            201: z.object({ id: z.string(), url: z.string(), expiresAt: z.string() }),
            403: ErrorDto,
            429: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (!(await admitted(req, reply, req.body.orgId))) return reply
        const scopes = req.body.scopes.includes('mcp:write') ? ['mcp:read', 'mcp:write'] : ['mcp:read']
        const link = await deps.oauth.createDeviceLink({
          userId: req.principal!.userId,
          orgId: req.body.orgId,
          scopes,
          ...(req.body.sameDevice ? { sameDevice: true } : {})
        })
        if (!link)
          return reply.code(429).send({
            error: 'Too Many Requests',
            statusCode: 429,
            message: 'too many sign-in codes; close one and retry'
          })
        const apiBase = `${publicBaseUrl(req, deps.config)}/v1`
        return reply.code(201).send({
          id: link.id,
          url: deviceLinkUrl(consentOrigin(req, deps), apiBase, link.code),
          expiresAt: link.expiresAt.toISOString()
        })
      }
    )

    r.get(
      '/me/device-links/:id',
      {
        config,
        schema: {
          tags: [Tag.Profile],
          summary: 'Poll a QR sign-in link',
          description:
            'The dialog’s poll and heartbeat: a link not polled for ten seconds dies. Shows the claiming device and three numbers to pick the phone’s from once a phone scanned the code, and the new device’s id once it signed in. Interactive sign-in only.',
          operationId: 'getDeviceLink',
          params: LinkParams,
          response: { 200: LinkDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const view = await deps.oauth.pollDeviceLink(req.principal!.userId, req.params.id)
        if (!view) return notFound(reply)
        return {
          status: view.status,
          expiresAt: view.expiresAt.toISOString(),
          ...(view.device
            ? {
                device: {
                  name: view.device.name,
                  platform: view.device.platform,
                  model: view.device.model ?? null,
                  osVersion: view.device.osVersion ?? null,
                  appVersion: view.device.appVersion ?? null
                }
              }
            : {}),
          ...(view.deviceId ? { deviceId: view.deviceId } : {}),
          ...(view.matchChoices.length > 0 ? { matchChoices: view.matchChoices } : {}),
          orgId: view.orgId,
          orgName: await deps.repos.org.displayNameById(view.orgId)
        }
      }
    )

    r.post(
      '/me/device-links/:id/approve',
      {
        config,
        schema: {
          tags: [Tag.Profile],
          summary: 'Let the scanning phone sign in',
          description:
            'Approves the phone that claimed the code with the number it shows, within a minute of the claim; 409 once the link is no longer waiting for approval, 422 for a wrong number, which also refuses the phone. Interactive sign-in only.',
          operationId: 'approveDeviceLink',
          params: LinkParams,
          body: ApproveBody,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto, 422: ErrorDto }
        }
      },
      async (req, reply) => {
        const link = await deps.oauth.pollDeviceLink(req.principal!.userId, req.params.id)
        if (!link) return notFound(reply)
        if (!(await admitted(req, reply, link.orgId))) return reply
        // The approving session's sign-in bounds which organizations the device may later switch into (§6.2).
        const outcome = await deps.oauth.approveDeviceLink(req.principal!.userId, req.params.id, req.body.number, {
          signInSubject: req.oidcSubject ?? null,
          signInSsoConnector: req.signInSsoConnectorId ?? null
        })
        if (outcome === 'mismatch') {
          req.log.info({ linkId: req.params.id }, 'device-link: wrong number picked; phone refused')
          return reply.code(422).send({
            error: 'Unprocessable Entity',
            statusCode: 422,
            message: 'the number does not match the phone; the sign-in was refused'
          })
        }
        if (outcome === 'conflict')
          return reply
            .code(409)
            .send({ error: 'Conflict', statusCode: 409, message: 'the link is not waiting for approval' })
        return reply.code(204).send(null)
      }
    )

    r.post(
      '/me/device-links/:id/deny',
      {
        config,
        schema: {
          tags: [Tag.Profile],
          summary: 'Refuse the scanning phone',
          description:
            'Refuses the phone that claimed the code; it is told the sign-in was cancelled. Interactive sign-in only.',
          operationId: 'denyDeviceLink',
          params: LinkParams,
          response: { 204: z.null(), 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const ok = await deps.oauth.denyDeviceLink(req.principal!.userId, req.params.id)
        return ok ? reply.code(204).send(null) : notFound(reply)
      }
    )

    r.delete(
      '/me/device-links/:id',
      {
        config,
        schema: {
          tags: [Tag.Profile],
          summary: 'Close a QR sign-in link',
          description: 'Ends the link when its dialog closes (idempotent). Interactive sign-in only.',
          operationId: 'cancelDeviceLink',
          params: LinkParams,
          response: { 204: z.null(), 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const ok = await deps.oauth.cancelDeviceLink(req.principal!.userId, req.params.id)
        return ok ? reply.code(204).send(null) : notFound(reply)
      }
    )
  }
}
