import { createHash } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { LRUCache } from 'lru-cache'
import { cacheOptions } from '../cache.js'
import type { WebSignIn } from '../persistence/ports.js'
import { signInIp } from './client-address.js'
import type { HttpDeps } from './deps.js'
import { isSignedInPerson } from './plugins/auth.js'

// Coalesce the initial console requests locally. PostgreSQL deduplicates retries across replicas and restarts.
export function webSignInAudit({ repos, clock, config }: HttpDeps) {
  const recorded = new LRUCache<string, true, WebSignIn>({
    ...cacheOptions(clock, 10_000),
    ttl: 60 * 60_000,
    fetchMethod: async (key, _previous, { context }) => {
      await repos.audit.recordWebSignIn(key, context)
      return true as const
    }
  })
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const session = req.oidcSignIn
    const org = req.orgCtx
    if (!org || !session || !isSignedInPerson(req) || reply.statusCode < 200 || reply.statusCode >= 300) return
    const { orgId, userId: actorUserId } = org
    const { sid, authenticatedAt, method } = session
    const key = createHash('sha256')
      .update(JSON.stringify([config.OIDC_ISSUER, orgId, actorUserId, req.oidcSubject, sid, authenticatedAt]))
      .digest('hex')
    try {
      await recorded.fetch(key, {
        context: {
          orgId,
          actorUserId,
          method,
          authenticatedAt,
          ipAddress: signInIp(req, config.TRUSTED_PROXY_HOPS ?? 0)
        }
      })
    } catch {
      // Leave the key uncached for the next request without failing an already successful operation.
      req.log.warn('Could not record organization sign-in')
    }
  }
}
