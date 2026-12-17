// `POST /internal/meeting-service/events` — the meeting service's events, relayed to owner sessions and stored nowhere (google-meeting-service.md §9.3).
import { MeetingServiceEventsBody, MeetingServiceEventsResult } from '@agentconnect.md/protocol'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { bearerOf, matchesSecret } from './internal-usage.js'

/** The fewest bytes the shared secret may have; a shorter one is never accepted. */
const MIN_SECRET_BYTES = 32

export function internalMeetingServiceRoutes(deps: HttpDeps) {
  return async function internalMeetingServiceRoutesPlugin(app: FastifyInstance): Promise<void> {
    const relay = deps.meetingEventRelay
    const secret = deps.meetingServiceSecret
    const serviceAccount = deps.config.MEETING_SERVICE_SERVICE_ACCOUNT
    const cluster = serviceAccount ? deps.clusterWorkloadIdentity : undefined
    // No relay, or neither credential mode configured ⇒ the route does not exist, so the path answers 404.
    if (!relay || (!secret && !cluster)) return
    const r = app.withTypeProvider<ZodTypeProvider>()

    const authenticate = async (credential: string): Promise<boolean> => {
      if (secret) {
        const expected = await secret()
        if (Buffer.byteLength(expected) >= MIN_SECRET_BYTES && matchesSecret(credential, expected)) return true
      }
      if (!cluster || !serviceAccount) return false
      return (await cluster.verify(credential, serviceAccount)) !== null
    }

    r.post(
      '/internal/meeting-service/events',
      {
        // Before the body is parsed; a review outage or an unreadable secret is retryable (503), not a verdict on the caller.
        onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
          const credential = bearerOf(req)
          try {
            if (credential && (await authenticate(credential))) return
          } catch (err) {
            req.log.error({ err }, 'meeting service events: credential check failed')
            return reply.code(503).send({
              error: 'Service Unavailable',
              statusCode: 503,
              message: 'could not verify the service credential'
            })
          }
          return reply.code(401).send({ error: 'Unauthorized', statusCode: 401, message: 'invalid service credential' })
        },
        schema: { hide: true, body: MeetingServiceEventsBody, response: { 200: MeetingServiceEventsResult } }
      },
      async (req) => ({ results: await relay.relay(req.body.events) })
    )
  }
}
