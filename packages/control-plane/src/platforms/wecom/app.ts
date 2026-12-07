// An organization's WeCom app credential (wecom-integration.md §6): the status its bots' daemons report, and the routes that set it.
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import { z } from 'zod'
import { WECOM_PLATFORM, type IntegrationAppStatus } from '@agentconnect.md/protocol'
import type { HttpDeps } from '../../http/deps.js'
import type { ZodTypeProvider } from '../../http/plugins/zod.js'
import { Tag } from '../../http/plugins/openapi.js'
import { ErrorDto } from '../../http/dto/index.js'
import { ctxOf, denyNonOwner, orgOf } from '../../http/rbac.js'
import { pushBotConfig } from '../../http/bot-config-push.js'
import type { OrgId } from '../../domain/ids.js'
import type { BotRecord, BotRepo } from '../../persistence/ports.js'
import type { WeComOrgAppStore } from '../../persistence/repositories/wecom-app.repo.js'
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

export function createWeComAppStatusRecorder(deps: {
  bots: Pick<BotRepo, 'setPlatformConfigEntry'>
  apps: Pick<WeComOrgAppStore, 'get'>
}): AppStatusRecorder {
  return {
    async record(bot: BotRecord, report: IntegrationAppStatus): Promise<boolean> {
      // Only the credential the organization holds now: a report about a replaced or cleared one is dropped.
      if (bot.platform !== WECOM_PLATFORM) return false
      const app = await deps.apps.get(bot.orgId)
      if (!app || app.corpId !== report.appId) return false
      const { appId, checkedAt, result } = report
      await deps.bots.setPlatformConfigEntry(bot.orgId, bot.id, APP_STATUS_KEY, { appId, checkedAt, result })
      return true
    }
  }
}

/** The most recent status any of the organization's WeCom bots reported for `corpId`. */
export function weComAppStatusView(
  bots: readonly BotRecord[],
  corpId: string
): z.infer<typeof WeComAppStatusDto> | null {
  let latest: StoredStatus | undefined
  for (const bot of bots) {
    const stored = bot.platformConfig?.[APP_STATUS_KEY] as StoredStatus | undefined
    if (!stored || typeof stored !== 'object' || stored.appId !== corpId || !stored.result) continue
    if (!latest || stored.checkedAt > latest.checkedAt) latest = stored
  }
  if (!latest) return null
  return { checkedAt: latest.checkedAt, status: latest.result.ok ? 'ok' : latest.result.failure }
}

async function weComBots(deps: HttpDeps, orgId: OrgId): Promise<BotRecord[]> {
  return (await deps.repos.bot.listForOrg(orgId)).filter((bot) => bot.platform === WECOM_PLATFORM)
}

async function appDto(deps: HttpDeps, store: WeComOrgAppStore, orgId: OrgId): Promise<WeComAppDto> {
  const app = await store.get(orgId)
  if (!app) return { corpId: null, secretSet: false, status: null }
  return { corpId: app.corpId, secretSet: true, status: weComAppStatusView(await weComBots(deps, orgId), app.corpId) }
}

/** Drop every bot's last status and push the organization's WeCom bots their new config. */
async function pushApp(deps: HttpDeps, log: FastifyBaseLogger, orgId: OrgId): Promise<void> {
  for (const bot of await weComBots(deps, orgId)) {
    await deps.repos.bot.setPlatformConfigEntry(orgId, bot.id, APP_STATUS_KEY, null)
    await pushBotConfig(deps, log, (await deps.repos.bot.get(orgId, bot.id)) ?? bot)
  }
}

const DESCRIBED =
  'The organization’s WeCom self-built app, which its WeCom bots’ daemons use only to look up the names of members and outside contacts.'

export function weComAppRoutes(deps: HttpDeps, store: WeComOrgAppStore) {
  return async function weComAppRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    r.get(
      '/wecom/app',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Read the organization’s WeCom app credential',
          description: `Owners only. ${DESCRIBED} Returns the enterprise id, whether a secret is stored (never the secret), and the most recent check a serving daemon reported: \`ok\` or a bounded code such as \`secret_rejected\`, \`ip_not_allowed\`, \`unreachable\` or \`wecom_<errcode>\`.`,
          operationId: 'getWeComApp',
          response: { 200: WeComAppDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        return appDto(deps, store, orgOf(req))
      }
    )

    r.put(
      '/wecom/app',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Set the organization’s WeCom app credential',
          description: `Owners only. ${DESCRIBED} Stores the enterprise id and app secret and pushes them to every WeCom bot’s serving daemons, which check them at once. The secret is write-only and bound to the enterprise id it was entered with: a different enterprise id requires the secret again.`,
          operationId: 'setWeComApp',
          body: SaveWeComAppBody,
          response: { 200: WeComAppDto, 400: ErrorDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const orgId = orgOf(req)
        const current = await store.get(orgId)
        // A stored secret goes only with the enterprise id it was entered with.
        const secret = req.body.secret ?? (current?.corpId === req.body.corpId ? current.secret : undefined)
        if (!secret)
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            code: 'WECOM_APP_SECRET_REQUIRED',
            message: 'Enter the app secret: a stored secret is used only with the enterprise id it was entered with.'
          })
        // The same credential again changes nothing a daemon would check anew, so its last status stays.
        if (current?.corpId === req.body.corpId && current.secret === secret) return appDto(deps, store, orgId)
        await store.set(orgId, { corpId: req.body.corpId, secret }, ctxOf(req).userId ?? null)
        await pushApp(deps, req.log, orgId)
        return appDto(deps, store, orgId)
      }
    )

    r.delete(
      '/wecom/app',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Bots],
          summary: 'Clear the organization’s WeCom app credential',
          description: `Owners only. ${DESCRIBED} Removes it; the organization’s WeCom bots stop asking WeCom for names once their daemons have the change.`,
          operationId: 'clearWeComApp',
          response: { 200: WeComAppDto, 403: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyNonOwner(req, reply)) return
        const orgId = orgOf(req)
        if (await store.clear(orgId)) await pushApp(deps, req.log, orgId)
        return { corpId: null, secretSet: false, status: null }
      }
    )
  }
}
