// `integration/app-status`: a daemon reports whether the organization's app credential gets a token, for the bots its connection serves.
import { isFrame } from '@agentconnect.md/protocol'
import { DaemonId, IntegrationId, type BotId } from '../../domain/ids.js'
import { PLACEMENT_ONLY } from '../../orchestrator/placementResolver.js'
import type { BotRecord } from '../../persistence/ports.js'
import { frameOrgId } from './frame-org.js'
import type { Handler } from './index.js'

export const handleIntegrationAppStatus: Handler = async (frame, conn, deps) => {
  if (!isFrame('integration/app-status')(frame)) return
  const recorder = deps.appStatus
  const orgId = frameOrgId(frame, conn)
  if (!recorder || !orgId) return
  const p = frame.payload
  const reporter = DaemonId(conn.daemonId)
  try {
    const bots = new Map<BotId, BotRecord>()
    for (const integrationId of new Set(p.integrationIds)) {
      const integration = await deps.integration.get(orgId, IntegrationId(integrationId))
      const agent = integration ? await deps.agent.get(orgId, integration.agentId) : null
      if (!integration || !agent || !(await (deps.placementResolver ?? PLACEMENT_ONLY).mayAct(agent, reporter)))
        continue
      const bot = await deps.bot?.get(orgId, integration.botId)
      if (bot) bots.set(bot.id, bot)
    }
    for (const bot of bots.values()) {
      if (!(await recorder.record(bot, p)))
        deps.log.warn?.({ botId: bot.id, daemonId: reporter }, 'integration/app-status: not the current credential')
    }
  } catch (err) {
    // Fire-and-forget: the daemon checks again when the credential next changes.
    deps.log.warn?.({ err, daemonId: reporter }, 'integration/app-status: not recorded')
  }
}
