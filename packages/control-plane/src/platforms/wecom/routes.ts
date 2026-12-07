// A WeCom smart bot's scan-to-create connect (wecom-integration.md), Secret replacement, and archive (wecom-conversation-archive.md §3).
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ArchiveCheckFailure, ArchiveServerStatus, NotesSetting, WECOM_PLATFORM } from '@agentconnect.md/protocol'
import type { HttpDeps } from '../../http/deps.js'
import type { ZodTypeProvider } from '../../http/plugins/zod.js'
import { Tag } from '../../http/plugins/openapi.js'
import { BotDto, ErrorDto, IdParam } from '../../http/dto/index.js'
import { ctxOf, denyNonOwner, denyViewerWrite, orgOf } from '../../http/rbac.js'
import { canEdit, canView } from '../../authorization/policy.js'
import { integrationPlatformAvailability, noInstallDaemonMessage } from '../../http/daemon-platform-capability.js'
import { installNewBot } from '../../http/install-bot.js'
import { toBotDto } from '../../http/routes/bots.js'
import { pushBotConfig } from '../../http/bot-config-push.js'
import { randomUUID } from 'node:crypto'
import { AgentId, BotId, IntegrationId } from '../../domain/ids.js'
import type { AgentRecord, BotRecord } from '../../persistence/ports.js'
import { ARCHIVE_STATUS_KEY } from '../../orchestrator/archiveStatus.js'
import { ARCHIVE_NOTES_KEY, archiveNotesSetting, archiveStatusView, normalizeArchiveServerUrl } from './archive.js'
import { WeComBotName, WeComCreateCredentials, weComBotName } from './provider.js'
import { WECOM_SCAN_CODE_TTL_MS, WeComScanError, isWeComScanCode, type WeComScanClient } from './scan.js'

const ReplaceWeComSecretBody = WeComCreateCredentials.pick({ secret: true })

const SaveWeComArchiveBody = z.object({
  serverUrl: z.string().trim().min(1).max(1024),
  token: z.string().trim().min(1).max(1024).optional(),
  notes: NotesSetting.optional() // the archive's Notes setting (notes.md §6); absent ⇒ the stored one is kept
})

/** What the console reads: the address, whether a token is stored (never the token), and the last status for that address. */
export const WeComArchiveDto = z.object({
  serverUrl: z.string().nullable(),
  tokenSet: z.boolean(),
  /** Whether notes are written of the archive's conversations, and after how long quiet; null while no archive is set. */
  notes: NotesSetting.nullable(),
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
  if (!archive) return { serverUrl: null, tokenSet: false, notes: null, status: null }
  return {
    serverUrl: archive.serverUrl,
    tokenSet: true,
    notes: archiveNotesSetting(bot),
    status: archiveStatusView(bot, archive.serverUrl)
  }
}

/** Store the change, drop the status of the address it replaced, keep or clear its Notes setting, and push the bot's config to its daemons. */
async function applyArchive(
  deps: HttpDeps,
  log: FastifyBaseLogger,
  bot: BotRecord,
  archive: { serverUrl: string; token: string; notes?: NotesSetting } | null
): Promise<boolean> {
  const sealed = archive ? { serverUrl: archive.serverUrl, token: archive.token } : null
  if (!(await deps.repos.botSecret.setArchive(bot.orgId, bot.id, sealed))) return false
  await deps.repos.bot.setPlatformConfigEntry(bot.orgId, bot.id, ARCHIVE_STATUS_KEY, null)
  // A removed archive takes its Notes setting with it.
  if (!archive || archive.notes)
    await deps.repos.bot.setPlatformConfigEntry(bot.orgId, bot.id, ARCHIVE_NOTES_KEY, archive?.notes ?? null)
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
            'The conversation archive server this WeCom bot’s agents read, whether its access token is stored, its Notes setting, and the server status the serving daemon last reported for that address: the last successful pull or a bounded error code, any gap, and the egress addresses to list in WeCom. The token itself is never returned.',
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
            'Owners only. Store the archive server address and its access token for this WeCom bot, with its Notes setting, and push them to its serving daemons, which then ask the server for its status. The token is write-only and bound to the address it was entered with: saving a different address requires the token again. `notes` sets whether notes are written of the archive’s conversations and after how many quiet minutes (10, 30, 60, 240 or 1440); left out, the stored setting is kept, on after thirty minutes by default.',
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
        const archive = { serverUrl: normalized.serverUrl, token, ...(req.body.notes ? { notes: req.body.notes } : {}) }
        if (!(await applyArchive(deps, req.log, bot, archive)))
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
            'Owners only. Remove the archive server address, its access token and its Notes setting from this WeCom bot; its agents stop reading the archive once the serving daemons have the change.',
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
        return { serverUrl: null, tokenSet: false, notes: null, status: null }
      }
    )
  }
}

export const WeComScanStartBody = z.object({ agentId: z.string().uuid() })

export const WeComScanStartDto = z.object({
  /** The code WeCom issued; whoever reads its result first gets the bot's credentials. */
  scode: z.string(),
  /** The WeCom link to render as the QR code. */
  qrUrl: z.string(),
  expiresAt: z.string()
})

export const WeComScanClaimBody = z.object({
  agentId: z.string().uuid(),
  scode: z.string().refine(isWeComScanCode, 'invalid scan code'),
  name: WeComBotName.optional()
})

export const WeComScanClaimDto = z.discriminatedUnion('status', [
  z.object({ status: z.literal('waiting') }),
  z.object({ status: z.literal('completed'), integrationId: z.string(), botId: z.string() })
])

/** A bot WeCom created whose install failed (or whose outcome is unknown) after the single read; the BotID, never the Secret. */
export const WeComScanInstallFailedDto = ErrorDto.extend({
  code: z.enum(['WECOM_SCAN_INSTALL_FAILED', 'WECOM_SCAN_INSTALL_UNKNOWN']),
  botId: z.string()
})

const SCAN_UNAVAILABLE = {
  error: 'Service Unavailable',
  statusCode: 503,
  code: 'WECOM_SCAN_UNAVAILABLE',
  message: 'AgentConnect could not reach WeCom to create the bot. Try again in a moment.'
}

interface Refusal {
  status: 403 | 404 | 409
  body: { error: string; statusCode: number; message: string }
}

const refusal = (status: 403 | 404 | 409, message: string): Refusal => ({
  status,
  body: { error: { 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' }[status], statusCode: status, message }
})

/** Every check that can refuse a WeCom install for this caller and agent, run before WeCom is asked anything. */
async function scanInstallable(
  deps: HttpDeps,
  req: FastifyRequest,
  agentId: string
): Promise<{ ok: true; agent: AgentRecord } | { ok: false; refusal: Refusal }> {
  const agent = await deps.repos.agent.get(orgOf(req), AgentId(agentId))
  if (!agent || !canView(agent, ctxOf(req))) return { ok: false, refusal: refusal(404, 'agent not found') }
  if (!canEdit(agent, ctxOf(req))) return { ok: false, refusal: refusal(403, 'cannot edit this agent') }
  const daemonId = await deps.placementResolver.installDaemon(agent)
  if (!daemonId) return { ok: false, refusal: refusal(409, noInstallDaemonMessage(agent)) }
  const availability = await integrationPlatformAvailability(deps, {
    daemonId,
    orgId: orgOf(req),
    viewer: ctxOf(req),
    platform: WECOM_PLATFORM
  })
  if (availability === 'not_found') return { ok: false, refusal: refusal(404, 'daemon not found') }
  if (availability === 'unsupported')
    return { ok: false, refusal: refusal(409, `daemon does not support ${WECOM_PLATFORM} integrations`) }
  return { ok: true, agent }
}

/** Install attempts within one claim; reserved ids make each retry resume the rows an earlier one wrote. */
export const WECOM_SCAN_INSTALL_ATTEMPTS = 3

/** Installs a scanned bot: done once the integration row exists; on a final failure no bot row is left, so pasting works. */
async function installScanned(
  deps: HttpDeps,
  req: FastifyRequest,
  input: { agent: AgentRecord; botId: string; secret: string; name: string; createdByUserId: string }
): Promise<{ ok: true; integrationId: string; botId: string } | { ok: false; outcome: 'not_connected' | 'unknown' }> {
  const orgId = orgOf(req)
  const reservedIds = { botId: BotId(randomUUID()), integrationId: IntegrationId(randomUUID()) }
  // WeCom just issued these credentials, so they skip the long-connection check a pasted pair gets.
  const install = deps.platforms.get(WECOM_PLATFORM)!.buildNewBotInstall({
    credentials: { botId: input.botId, secret: input.secret },
    identity: { name: input.name, botName: input.name, externalAppId: input.botId },
    transport: 'socket',
    shareable: false
  })
  const done = { ok: true as const, integrationId: reservedIds.integrationId, botId: reservedIds.botId }
  // A failed lookup is 'unknown', never taken as absence.
  const integrationRow = async (): Promise<'present' | 'absent' | 'unknown'> => {
    try {
      return (await deps.repos.integration.get(orgId, reservedIds.integrationId)) ? 'present' : 'absent'
    } catch {
      return 'unknown'
    }
  }
  for (let attempt = 1; attempt <= WECOM_SCAN_INSTALL_ATTEMPTS; attempt++) {
    try {
      await installNewBot(deps, req.log, {
        ...install,
        orgId,
        reservedIds,
        agent: input.agent,
        platform: WECOM_PLATFORM,
        name: input.name,
        botName: input.name,
        transport: 'socket',
        createdByUserId: input.createdByUserId
      })
      return done
    } catch {
      req.log.warn({ provider: WECOM_PLATFORM, stage: 'scan_install', attempt }, 'wecom scanned bot install failed')
      // The integration row is the install; a later step (the daemon push) is reconciled like any install's.
      if ((await integrationRow()) === 'present') return done
    }
  }
  const row = await integrationRow()
  if (row === 'present') return done
  if (row === 'unknown') return { ok: false, outcome: 'unknown' }
  // Confirmed absent: remove the bot row alone; its Secret cascades, and an integration's RESTRICT key would refuse it.
  try {
    if (await deps.repos.bot.get(orgId, reservedIds.botId)) await deps.repos.bot.delete(orgId, reservedIds.botId)
  } catch {
    req.log.warn({ provider: WECOM_PLATFORM, stage: 'scan_cleanup' }, 'wecom scanned bot cleanup failed')
    return { ok: false, outcome: 'unknown' }
  }
  return { ok: false, outcome: 'not_connected' }
}

function scanErrorCode(error: unknown): string {
  return error instanceof WeComScanError ? error.code : 'unexpected'
}

export function weComScanRoutes(deps: HttpDeps, scan: WeComScanClient) {
  // Codes this process is claiming now, so a concurrent claim of one code never reads or installs it twice.
  const claiming = new Set<string>()
  return async function weComScanRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()

    r.post(
      '/integrations/wecom/scan',
      {
        // A scan hands this server a bot credential, so only a signed-in member may run it.
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Integrations],
          summary: 'Start creating a WeCom smart bot by QR scan',
          description:
            'Ask WeCom for a code that creates a smart bot when scanned with the WeCom app, and return the link to show as a QR code. The code is valid for about five minutes. Claim it to install the new bot on the agent.',
          operationId: 'startWeComScan',
          body: WeComScanStartBody,
          response: {
            201: WeComScanStartDto,
            401: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!req.principal) {
          return reply.code(401).send({ error: 'Unauthorized', statusCode: 401, message: 'authentication required' })
        }
        const checked = await scanInstallable(deps, req, req.body.agentId)
        if (!checked.ok) return reply.code(checked.refusal.status).send(checked.refusal.body)
        try {
          const code = await scan.generate()
          const expiresAt = new Date(deps.clock.now() + WECOM_SCAN_CODE_TTL_MS).toISOString()
          return reply.code(201).send({ scode: code.scode, qrUrl: code.qrUrl, expiresAt })
        } catch (error) {
          req.log.warn(
            { provider: WECOM_PLATFORM, stage: 'scan_generate', reason: scanErrorCode(error) },
            'wecom scan unavailable'
          )
          return reply.code(503).send(SCAN_UNAVAILABLE)
        }
      }
    )

    r.post(
      '/integrations/wecom/scan/claim',
      {
        config: { interactiveOnly: true },
        schema: {
          tags: [Tag.Integrations],
          summary: 'Claim a scanned WeCom smart bot',
          description:
            'Check once whether the code was scanned; until then the answer is `waiting`, so poll every few seconds. Once WeCom has created the bot, the Control Plane installs it on the agent in this same request under the given name and answers `completed`. WeCom gives a code’s result only once, so if the install fails or its outcome is unknown, the answer is `WECOM_SCAN_INSTALL_FAILED` or `WECOM_SCAN_INSTALL_UNKNOWN` with the BotID, and the bot can still be connected by pasting its BotID and Secret. The Secret is never returned.',
          operationId: 'claimWeComScan',
          body: WeComScanClaimBody,
          response: {
            200: WeComScanClaimDto,
            401: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            502: WeComScanInstallFailedDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const principal = req.principal
        if (!principal) {
          return reply.code(401).send({ error: 'Unauthorized', statusCode: 401, message: 'authentication required' })
        }
        const checked = await scanInstallable(deps, req, req.body.agentId)
        if (!checked.ok) return reply.code(checked.refusal.status).send(checked.refusal.body)
        const { scode } = req.body
        if (claiming.has(scode)) return { status: 'waiting' as const }
        claiming.add(scode)
        let release: (() => void) | null = null
        try {
          release = deps.agentMutations.tryBeginMutation(checked.agent.id)
          if (!release) return reply.code(409).send(refusal(409, 'agent move is in progress; try again').body)
          // Re-read under the move gate, so the install lands on the agent's current placement.
          const current = await scanInstallable(deps, req, checked.agent.id)
          if (!current.ok) return reply.code(current.refusal.status).send(current.refusal.body)
          let result
          try {
            result = await scan.queryResult(scode)
          } catch (error) {
            req.log.warn(
              { provider: WECOM_PLATFORM, stage: 'scan_query', reason: scanErrorCode(error) },
              'wecom scan unavailable'
            )
            return reply.code(503).send(SCAN_UNAVAILABLE)
          }
          if (result.status !== 'success') return { status: 'waiting' as const }
          const name = weComBotName(result.botId, req.body.name)
          const installed = await installScanned(deps, req, {
            agent: current.agent,
            botId: result.botId,
            secret: result.secret,
            name,
            createdByUserId: principal.userId
          })
          if (installed.ok) {
            return { status: 'completed' as const, integrationId: installed.integrationId, botId: installed.botId }
          }
          if (installed.outcome === 'unknown') {
            return reply.code(502).send({
              error: 'Bad Gateway',
              statusCode: 502,
              code: 'WECOM_SCAN_INSTALL_UNKNOWN' as const,
              botId: result.botId,
              message: `The bot was created in WeCom, but AgentConnect could not tell whether it was connected. Reload this agent's integrations: if the bot is listed, it is connected. Otherwise, connect it by pasting its BotID (${result.botId}) and Secret from the WeCom admin console.`
            })
          }
          return reply.code(502).send({
            error: 'Bad Gateway',
            statusCode: 502,
            code: 'WECOM_SCAN_INSTALL_FAILED' as const,
            botId: result.botId,
            message: `The bot was created in WeCom but could not be connected. Connect it by pasting its BotID (${result.botId}) and Secret from the WeCom admin console.`
          })
        } finally {
          release?.()
          claiming.delete(scode)
        }
      }
    )
  }
}
