// A WeCom bot's app credential (wecom-integration.md §6): the status its daemon reports, and the routes that set it.
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { WECOM_PLATFORM, type IntegrationAppStatus } from '@agentconnect.md/protocol'
import type { HttpDeps } from '../../http/deps.js'
import type { ZodTypeProvider } from '../../http/plugins/zod.js'
import { Tag } from '../../http/plugins/openapi.js'
import { ErrorDto, IdParam } from '../../http/dto/index.js'
import { denyNonOwner, orgOf } from '../../http/rbac.js'
import { pushBotConfig } from '../../http/bot-config-push.js'
import { BotId } from '../../domain/ids.js'
import type { BotAppCredential, BotRecord, BotRepo, BotSecretStore } from '../../persistence/ports.js'
import type { AppStatusRecorder } from '../../ws/deps.js'

/** The `platformConfig` entry a bot's last app status report lands in; an object, so it never reads as public metadata. */
export const APP_STATUS_KEY = 'weComAppStatus'

type StoredStatus = Omit<IntegrationAppStatus, 'integrationIds'>

/** The last check as the console reads it: `ok`, or a bounded failure code. */
export const WeComAppStatusDto = z.object({ checkedAt: z.string(), status: z.string() })

export const WeComAppDto = z.object({
  corpId: z.string().nullable(),
  secretSet: z.boolean(),
  status: WeComAppStatusDto.nullable()
})
export type WeComAppDto = z.infer<typeof WeComAppDto>

const SaveWeComAppBody = z.object({
  corpId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,128}$/),
  secret: z.string().trim().min(1).max(512).optional()
})

const EMPTY: WeComAppDto = { corpId: null, secretSet: false, status: null }

export function createWeComAppStatusRecorder(deps: {
  bots: Pick<BotRepo, 'setPlatformConfigEntry'>
  botSecrets: Pick<BotSecretStore, 'get'>
}): AppStatusRecorder {
  return {
    async record(bot: BotRecord, report: IntegrationAppStatus): Promise<boolean> {
      // Only the credential the bot holds now: a report about a replaced or cleared one is dropped.
      if (bot.platform !== WECOM_PLATFORM) return false
      const app = (await deps.botSecrets.get(bot.orgId, bot.id))?.app
      if (!app || app.corpId !== report.appId) return false
      const { appId, checkedAt, result } = report
      await deps.bots.setPlatformConfigEntry(bot.orgId, bot.id, APP_STATUS_KEY, { appId, checkedAt, result })
      return true
    }
  }
}

/** The bot's last recorded status for `corpId`, or null when none was recorded for it. */
export function weComAppStatusView(
  bot: Pick<BotRecord, 'platformConfig'>,
  corpId: string
): z.infer<typeof WeComAppStatusDto> | null {
  const stored = bot.platformConfig?.[APP_STATUS_KEY] as StoredStatus | undefined
  if (!stored || typeof stored !== 'object' || stored.appId !== corpId || !stored.result) return null
  return { checkedAt: stored.checkedAt, status: stored.result.ok ? 'ok' : stored.result.failure }
}

const notFound = (reply: FastifyReply) =>
  reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'WeCom bot not found.' })

async function weComBot(deps: HttpDeps, req: FastifyRequest<{ Params: { id: string } }>): Promise<BotRecord | null> {
  const bot = await deps.repos.bot.get(orgOf(req), BotId(req.params.id))
  return bot && bot.platform === WECOM_PLATFORM ? bot : null
}

async function storedApp(deps: HttpDeps, bot: BotRecord): Promise<BotAppCredential | null> {
  return (await deps.repos.botSecret.get(bot.orgId, bot.id))?.app ?? null
}

function appDto(bot: BotRecord, app: BotAppCredential | null): WeComAppDto {
  if (!app) return EMPTY
  return { corpId: app.corpId, secretSet: true, status: weComAppStatusView(bot, app.corpId) }
}

/** Store the change, drop the bot's last status, and push its config to its daemons; false when the bot has no secrets row. */
async function applyApp(
  deps: HttpDeps,
  log: FastifyBaseLogger,
  bot: BotRecord,
  app: BotAppCredential | null
): Promise<BotRecord | null> {
  if (!(await deps.repos.botSecret.setApp(bot.orgId, bot.id, app))) return null
  await deps.repos.bot.setPlatformConfigEntry(bot.orgId, bot.id, APP_STATUS_KEY, null)
  const updated = (await deps.repos.bot.get(bot.orgId, bot.id)) ?? bot
  await pushBotConfig(deps, log, updated)
  return updated
}

const DESCRIBED =
  'The WeCom self-built app this bot’s daemons use only to look up the names of members and outside contacts.'

export function weComAppRoutes(deps: HttpDeps) {
  return async function weComAppRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    r.get(
      '/bots/:id/wecom/app',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Read a WeCom bot’s app credential',
          description: `Owners only. ${DESCRIBED} Returns the enterprise ID, whether a secret is stored (never the secret), and the check the serving daemon last reported: \`ok\` or a bounded code such as \`secret_rejected\`, \`ip_not_allowed\`, \`unreachable\` or \`wecom_<errcode>\`.`,
          operationId: 'getWeComApp',
          params: IdParam,
          response: { 200: WeComAppDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const bot = await weComBot(deps, req)
        if (!bot) return notFound(reply)
        return appDto(bot, await storedApp(deps, bot))
      }
    )

    r.put(
      '/bots/:id/wecom/app',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Set a WeCom bot’s app credential',
          description: `Owners only. ${DESCRIBED} Stores the enterprise ID and app secret for this bot and pushes them to its serving daemons, which check them at once. The secret is write-only and bound to the enterprise ID it was entered with: a different enterprise ID requires the secret again.`,
          operationId: 'setWeComApp',
          params: IdParam,
          body: SaveWeComAppBody,
          response: { 200: WeComAppDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const bot = await weComBot(deps, req)
        if (!bot) return notFound(reply)
        const current = await storedApp(deps, bot)
        // A stored secret goes only with the enterprise id it was entered with.
        const secret = req.body.secret ?? (current?.corpId === req.body.corpId ? current.secret : undefined)
        if (!secret)
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            code: 'WECOM_APP_SECRET_REQUIRED',
            message: 'Enter the app secret: a stored secret is used only with the enterprise ID it was entered with.'
          })
        // The same credential again changes nothing a daemon would check anew, so its last status stays.
        if (current?.corpId === req.body.corpId && current.secret === secret) return appDto(bot, current)
        const next = { corpId: req.body.corpId, secret }
        const updated = await applyApp(deps, req.log, bot, next)
        if (!updated) return notFound(reply)
        return appDto(updated, next)
      }
    )

    r.delete(
      '/bots/:id/wecom/app',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Clear a WeCom bot’s app credential',
          description: `Owners only. ${DESCRIBED} Removes it; the bot stops asking WeCom for names once its daemons have the change.`,
          operationId: 'clearWeComApp',
          params: IdParam,
          response: { 200: WeComAppDto, 403: ErrorDto, 404: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const bot = await weComBot(deps, req)
        if (!bot) return notFound(reply)
        if (await storedApp(deps, bot)) await applyApp(deps, req.log, bot, null)
        return EMPTY
      }
    )
  }
}
