// The deployment Teams app's ticketed image download (teams-integration.md §4.8): Microsoft's bytes pass through, bounded, and are never kept.
import type { FastifyInstance } from 'fastify'
import { MSTEAMS_MEDIA_PATH } from '@agentconnect.md/protocol'
import type { Logger } from '../../log.js'
import { sendMedia } from '../media-stream.js'
import type { MsTeamsRelayEgress } from './egress.js'

export interface MsTeamsMediaRouteDeps {
  egress: () => MsTeamsRelayEgress | undefined
  log: Logger
}

/** Mount `GET /msteams/media/<ticket>`, a wildcard since a ticket outgrows a path parameter; the ticket is the only credential, so the route logs no URL. */
export function registerMsTeamsMediaRoute(app: FastifyInstance, deps: MsTeamsMediaRouteDeps): void {
  app.get<{ Params: { '*': string } }>(`${MSTEAMS_MEDIA_PATH}/*`, { logLevel: 'warn' }, async (req, reply) => {
    const opened = (await deps.egress()?.openMedia(req.params['*'])) ?? { status: 404 }
    return await sendMedia(reply, opened, 'msteams', deps.log)
  })
}
