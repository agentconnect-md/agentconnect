// The deployment app's ticketed attachment download (google-chat-integration.md §5): Google's bytes pass through, bounded, and are never kept.
import type { FastifyInstance } from 'fastify'
import { GOOGLE_CHAT_MEDIA_PATH } from '@agentconnect.md/protocol'
import type { Logger } from '../../log.js'
import { sendMedia } from '../media-stream.js'
import type { GoogleChatRelayEgress } from './egress.js'

export interface GoogleChatMediaRouteDeps {
  egress: () => GoogleChatRelayEgress | undefined
  log: Logger
}

/** Mount `GET /googlechat/media/<ticket>`, a wildcard since a ticket outgrows a path parameter; the ticket is the only credential, so the route logs no URL. */
export function registerGoogleChatMediaRoute(app: FastifyInstance, deps: GoogleChatMediaRouteDeps): void {
  app.get<{ Params: { '*': string } }>(`${GOOGLE_CHAT_MEDIA_PATH}/*`, { logLevel: 'warn' }, async (req, reply) => {
    const opened = (await deps.egress()?.openMedia(req.params['*'])) ?? { status: 404 }
    return await sendMedia(reply, opened, 'googlechat', deps.log)
  })
}
