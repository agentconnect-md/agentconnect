// The member's phones and Macs signed in through the app, and the app's own device (mobile-devices-qr-login.md §5.4).
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { Tag } from '../plugins/openapi.js'
import { ErrorDto } from '../dto/index.js'
import type { AppDeviceListing, AppDeviceRecord } from '../../persistence/ports.js'
import { deviceText } from '../../registry/oauthService.js'

const DeviceOrgDto = z.object({
  orgId: z.string(),
  orgName: z.string().nullable(),
  scopes: z.array(z.string()),
  method: z.enum(['qr', 'browser', 'switch']),
  signedInAt: z.string(),
  lastUsedAt: z.string().nullable(),
  push: z.enum(['on', 'off'])
})

export const DeviceDto = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.enum(['ios', 'android', 'macos']),
  model: z.string().nullable(),
  osVersion: z.string().nullable(),
  appVersion: z.string().nullable(),
  signInMethod: z.enum(['qr', 'browser']),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  orgs: z.array(DeviceOrgDto)
})

const CurrentDeviceDto = DeviceDto.omit({ orgs: true }).extend({ orgId: z.string() })

const DeviceParams = z.object({ id: z.string().uuid() })
const DeviceOrgParams = z.object({ id: z.string().uuid(), orgId: z.string().min(1) })
const RenameBody = z.strictObject({ name: z.string().trim().min(1).max(64) })
const CurrentBody = z.strictObject({
  name: z.string().trim().min(1).max(64).optional(),
  appVersion: z.string().trim().min(1).max(32).optional(),
  osVersion: z.string().trim().min(1).max(32).optional()
})

const latest = (...dates: Array<Date | null>): Date | null =>
  dates.reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null)

function toDto(d: AppDeviceListing): z.infer<typeof DeviceDto> {
  const lastUsed = latest(d.lastSeenAt, ...d.grants.map((g) => g.lastUsedAt))
  return {
    id: d.id,
    name: d.name,
    platform: d.platform,
    model: d.model,
    osVersion: d.osVersion,
    appVersion: d.appVersion,
    signInMethod: d.signInMethod,
    createdAt: d.createdAt.toISOString(),
    lastUsedAt: lastUsed ? lastUsed.toISOString() : null,
    orgs: d.grants.map((g) => ({
      orgId: g.orgId,
      orgName: g.orgName,
      scopes: g.scopes,
      method: g.method,
      signedInAt: g.signedInAt.toISOString(),
      lastUsedAt: g.lastUsedAt ? g.lastUsedAt.toISOString() : null,
      push: g.push ? 'on' : 'off'
    }))
  }
}

function toCurrentDto(d: AppDeviceRecord, orgId: string, grantLastUsed: Date | null): z.infer<typeof CurrentDeviceDto> {
  const lastUsed = latest(d.lastSeenAt, grantLastUsed)
  return {
    id: d.id,
    name: d.name,
    platform: d.platform,
    model: d.model,
    osVersion: d.osVersion,
    appVersion: d.appVersion,
    signInMethod: d.signInMethod,
    createdAt: d.createdAt.toISOString(),
    lastUsedAt: lastUsed ? lastUsed.toISOString() : null,
    orgId
  }
}

const notFound = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'device not found' })
const notADevice = (reply: FastifyReply) =>
  reply.code(403).send({
    error: 'Forbidden',
    statusCode: 403,
    message: 'only the app’s own device sign-in can use this route'
  })

export function meDeviceRoutes(deps: HttpDeps) {
  return async function meDeviceRoutesPlugin(app: FastifyInstance): Promise<void> {
    app.addHook('preHandler', app.humanAuth)
    const r = app.withTypeProvider<ZodTypeProvider>()
    // Listing, renaming and signing out manage credentials, so only a signed-in person may (CLAUDE.md `interactiveOnly`).
    const interactive = { interactiveOnly: true }

    // The `current` routes take only a device grant's access token; a personal key, a service account or a delegated call gets 403.
    const current = async (req: FastifyRequest) => {
      if (!req.apiKeyId || req.delegatedInvocation) return null
      return deps.oauth.currentDevice(req.apiKeyId)
    }

    r.get(
      '/me/devices',
      {
        config: interactive,
        schema: {
          tags: [Tag.Profile],
          summary: 'List your devices',
          description:
            'The phones and Macs signed in to this server through the AgentConnect app, each with its organizations, scope, last use and whether push is on. Only devices with a live sign-in in an organization you still belong to are listed. Interactive sign-in only.',
          operationId: 'listMyDevices',
          response: { 200: z.object({ devices: z.array(DeviceDto) }) }
        }
      },
      async (req) => ({ devices: (await deps.oauth.listDevices(req.principal!.userId)).map(toDto) })
    )

    r.patch(
      '/me/devices/:id',
      {
        config: interactive,
        schema: {
          tags: [Tag.Profile],
          summary: 'Rename a device',
          description: 'Changes the name a device is listed under. Interactive sign-in only.',
          operationId: 'renameMyDevice',
          params: DeviceParams,
          body: RenameBody,
          response: { 200: DeviceDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const device = await deps.oauth.renameDevice(req.principal!.userId, req.params.id, req.body.name)
        return device ? toDto(device) : notFound(reply)
      }
    )

    r.delete(
      '/me/devices/:id',
      {
        config: interactive,
        schema: {
          tags: [Tag.Profile],
          summary: 'Sign a device out everywhere',
          description:
            'Revokes every sign-in of the device, with their access tokens and push registrations; the device leaves the list. Interactive sign-in only.',
          operationId: 'signOutMyDevice',
          params: DeviceParams,
          response: { 204: z.null(), 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const ok = await deps.oauth.signOutDevice({
          userId: req.principal!.userId,
          deviceId: req.params.id,
          by: 'console'
        })
        return ok ? reply.code(204).send(null) : notFound(reply)
      }
    )

    r.delete(
      '/me/devices/:id/orgs/:orgId',
      {
        config: interactive,
        schema: {
          tags: [Tag.Profile],
          summary: 'Sign a device out of one organization',
          description:
            'Revokes the device’s sign-in in one organization, with its access tokens and push registration. The device stays listed while it is signed in elsewhere. Interactive sign-in only.',
          operationId: 'signOutMyDeviceFromOrg',
          params: DeviceOrgParams,
          response: { 204: z.null(), 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const ok = await deps.oauth.signOutDevice({
          userId: req.principal!.userId,
          deviceId: req.params.id,
          orgId: req.params.orgId,
          by: 'console'
        })
        return ok ? reply.code(204).send(null) : notFound(reply)
      }
    )

    r.get(
      '/me/devices/current',
      {
        schema: {
          tags: [Tag.Profile],
          summary: 'This app’s device',
          description:
            'The device the calling access token belongs to. Accepts only an access token of the app’s device sign-in; any other credential gets 403.',
          operationId: 'getCurrentDevice',
          response: { 200: CurrentDeviceDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await current(req)
        if (!found) return notADevice(reply)
        return toCurrentDto(found.device, found.grant.orgId, found.grant.lastUsedAt)
      }
    )

    r.put(
      '/me/devices/current',
      {
        // No `ownStateWrite` mark: the `mcp:write` guard lives only in the org subtree, so a view-only sign-in may update it.
        schema: {
          tags: [Tag.Profile],
          summary: 'Update this app’s device',
          description:
            'The app reports its version and OS version at start, and may rename itself. Accepts only an access token of the app’s device sign-in (view-only is enough); any other credential gets 403.',
          operationId: 'updateCurrentDevice',
          body: CurrentBody,
          response: { 200: CurrentDeviceDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await current(req)
        if (!found) return notADevice(reply)
        const patch: { name?: string; appVersion?: string; osVersion?: string } = {}
        const name = deviceText(req.body.name, 64)
        if (name) patch.name = name
        const appVersion = deviceText(req.body.appVersion, 32)
        if (appVersion) patch.appVersion = appVersion
        const osVersion = deviceText(req.body.osVersion, 32)
        if (osVersion) patch.osVersion = osVersion
        const device = await deps.oauth.touchCurrentDevice(req.apiKeyId!, patch)
        if (!device) return notADevice(reply)
        return toCurrentDto(device, found.grant.orgId, found.grant.lastUsedAt)
      }
    )

    r.delete(
      '/me/devices/current',
      {
        // Only ever reduces access, and only its own device's: the one non-interactive revocation (threat model).
        schema: {
          tags: [Tag.Profile],
          summary: 'Sign this app’s device out',
          description:
            'The app’s "Sign out of this device": revokes every sign-in of the calling token’s device in every organization, with their access tokens and push registrations. Accepts only an access token of the app’s device sign-in; any other credential gets 403.',
          operationId: 'signOutCurrentDevice',
          response: { 204: z.null(), 403: ErrorDto }
        }
      },
      async (req, reply) => {
        const found = await current(req)
        if (!found) return notADevice(reply)
        await deps.oauth.signOutDevice({ userId: found.device.userId, deviceId: found.device.id, by: 'app' })
        return reply.code(204).send(null)
      }
    )
  }
}
