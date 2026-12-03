// A WeCom smart bot's Secret replacement, and its conversation archive's two fields and status (wecom-conversation-archive.md §3).
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ArchiveCheckFailure, ArchiveServerStatus, WECOM_PLATFORM } from '@agentconnect.md/protocol'
import type { HttpDeps } from '../../http/deps.js'
import type { ZodTypeProvider } from '../../http/plugins/zod.js'
import { Tag } from '../../http/plugins/openapi.js'
import { BotDto, ErrorDto, IdParam } from '../../http/dto/index.js'
import { denyNonOwner, denyViewerWrite, orgOf } from '../../http/rbac.js'
import { toBotDto } from '../../http/routes/bots.js'
import { pushBotConfig } from '../../http/bot-config-push.js'
import { BotId } from '../../domain/ids.js'
import type { BotRecord } from '../../persistence/ports.js'
import { ARCHIVE_STATUS_KEY } from '../../orchestrator/archiveStatus.js'
import { archiveStatusView, normalizeArchiveServerUrl } from './archive.js'
import { WeComCreateCredentials } from './provider.js'

const ReplaceWeComSecretBody = WeComCreateCredentials.pick({ secret: true })

const SaveWeComArchiveBody = z.object({
  serverUrl: z.string().trim().min(1).max(1024),
  token: z.string().trim().min(1).max(1024).optional()
})

/** What the console reads: the address, whether a token is stored (never the token), and the last status for that address. */
export const WeComArchiveDto = z.object({
  serverUrl: z.string().nullable(),
  tokenSet: z.boolean(),
  status: z
    .object({
      checkedAt: z.string(),
      /** Why the daemon got no status; null when the server answered. */
      failure: ArchiveCheckFailure.nullable(),
      state: ArchiveServerStatus.shape.state.nullable(),
      lastPulledAt: z.string().nullable(),
      errorCode: z.string().nullable(),
      gap: z.object({ from: z.string(), to: z.string() }).nullable(),
      egressAddresses: z.array(z.string())
    })
    .nullable()
})
export type WeComArchiveDto = z.infer<typeof WeComArchiveDto>

const notFound = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'WeCom bot not found.' })

async function weComBot(deps: HttpDeps, req: FastifyRequest<{ Params: { id: string } }>): Promise<BotRecord | null> {
  const bot = await deps.repos.bot.get(orgOf(req), BotId(req.params.id))
  return bot && bot.platform === WECOM_PLATFORM ? bot : null
}

async function archiveDto(deps: HttpDeps, bot: BotRecord): Promise<WeComArchiveDto> {
  const archive = (await deps.repos.botSecret.get(bot.orgId, bot.id))?.archive ?? null
  if (!archive) return { serverUrl: null, tokenSet: false, status: null }
  return { serverUrl: archive.serverUrl, tokenSet: true, status: archiveStatusView(bot, archive.serverUrl) }
}

/** Store the change, drop the status of the address it replaced, and push the bot's config to its daemons. */
async function applyArchive(
  deps: HttpDeps,
  log: FastifyBaseLogger,
  bot: BotRecord,
  archive: { serverUrl: string; token: string } | null
): Promise<boolean> {
  if (!(await deps.repos.botSecret.setArchive(bot.orgId, bot.id, archive))) return false
  await deps.repos.bot.setPlatformConfigEntry(bot.orgId, bot.id, ARCHIVE_STATUS_KEY, null)
  const updated = (await deps.repos.bot.get(bot.orgId, bot.id)) ?? bot
  await pushBotConfig(deps, log, updated)
  return true
}

export function weComCredentialRoutes(deps: HttpDeps) {
  return async function weComCredentialRoutesPlugin(app: FastifyInstance): Promise<void> {
    app.withTypeProvider<ZodTypeProvider>().put(
      '/bots/:id/wecom/credentials',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Replace a WeCom smart bot secret',
          description:
            'Store a new long-connection Secret for this WeCom smart bot in place of the current one and push it to every serving daemon. WeCom allows one connection per bot and a check would evict the running one, so the Control Plane does not test the Secret here; the daemon reports whether it connects. The BotID stays the bot’s identity; the secret is write-only.',
          operationId: 'replaceWeComBotSecret',
          params: IdParam,
          body: ReplaceWeComSecretBody,
          response: { 200: BotDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const bot = await deps.repos.bot.get(orgOf(req), BotId(req.params.id))
        if (!bot || bot.platform !== WECOM_PLATFORM || !bot.externalAppId) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'WeCom bot not found.' })
        }
        const material = { botToken: req.body.secret, appToken: bot.externalAppId, signingSecret: null }
        await deps.repos.botCredential.install(bot.orgId, bot.id, material, new Date(deps.clock.now()))
        const updated = (await deps.repos.bot.get(bot.orgId, bot.id)) ?? bot
        await pushBotConfig(deps, req.log, updated)
        return toBotDto(updated, deps.platforms)
      }
    )
  }
}

export function weComArchiveRoutes(deps: HttpDeps) {
  return async function weComArchiveRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    r.get(
      '/bots/:id/wecom/archive',
      {
        schema: {
          tags: [Tag.Bots],
          summary: 'Read a WeCom bot’s conversation archive settings',
          description:
            'The conversation archive server this WeCom bot’s agents read, whether its access token is stored, and the server status the serving daemon last reported for that address: the last successful pull or a bounded error code, any gap, and the egress addresses to list in WeCom. The token itself is never returned.',
          operationId: 'getWeComArchive',
          params: IdParam,
          response: { 200: WeComArchiveDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        const bot = await weComBot(deps, req)
        if (!bot) return notFound(reply)
        return archiveDto(deps, bot)
      }
    )

    r.put(
      '/bots/:id/wecom/archive',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Set a WeCom bot’s conversation archive server',
          description:
            'Owners only. Store the archive server address and its access token for this WeCom bot and push them to its serving daemons, which then ask the server for its status. The token is write-only and bound to the address it was entered with: saving a different address requires the token again.',
          operationId: 'setWeComArchive',
          params: IdParam,
          body: SaveWeComArchiveBody,
          response: { 200: WeComArchiveDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const bot = await weComBot(deps, req)
        if (!bot) return notFound(reply)
        const normalized = normalizeArchiveServerUrl(req.body.serverUrl)
        if (!normalized.ok)
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            code: 'WECOM_ARCHIVE_SERVER_URL_INVALID',
            message: normalized.reason
          })
        const current = (await deps.repos.botSecret.get(bot.orgId, bot.id))?.archive ?? null
        // A stored token goes only to the address it was entered with.
        const token = req.body.token ?? (current?.serverUrl === normalized.serverUrl ? current.token : undefined)
        if (!token)
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            code: 'WECOM_ARCHIVE_TOKEN_REQUIRED',
            message: 'Enter the access token: a stored token is sent only to the address it was entered with.'
          })
        if (!(await applyArchive(deps, req.log, bot, { serverUrl: normalized.serverUrl, token })))
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            message: 'This WeCom bot has no stored credential. Connect it again first.'
          })
        return archiveDto(deps, (await deps.repos.bot.get(bot.orgId, bot.id)) ?? bot)
      }
    )

    r.delete(
      '/bots/:id/wecom/archive',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Clear a WeCom bot’s conversation archive server',
          description:
            'Owners only. Remove the archive server address and its access token from this WeCom bot; its agents stop reading the archive once the serving daemons have the change.',
          operationId: 'clearWeComArchive',
          params: IdParam,
          response: { 200: WeComArchiveDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const bot = await weComBot(deps, req)
        if (!bot) return notFound(reply)
        await applyArchive(deps, req.log, bot, null)
        return { serverUrl: null, tokenSet: false, status: null }
      }
    )
  }
}
