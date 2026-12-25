// How often one person uploads and one client source reads share links (artifacts.md §10.2), counted per replica as the MCP limiter is.
import type { FastifyReply } from 'fastify'
import type { Clock } from '../domain/clock.js'
import { McpRateLimiter } from './mcp/rate-limit.js'

const WINDOW_MS = 60_000

export interface ArtifactRateLimits {
  /** Per person: every start and finish counts, and a start is the `write` that has the lower limit. */
  uploads: McpRateLimiter
  /** Per client source: every read of a share link counts, and signing many files at once is the `write`. */
  shares: McpRateLimiter
}

/** One instance per composition root, so the two mounts of a route share a budget. */
export const createArtifactRateLimits = (clock: Clock): ArtifactRateLimits => ({
  uploads: new McpRateLimiter(clock, { total: 240, write: 120, windowMs: WINDOW_MS }),
  shares: new McpRateLimiter(clock, { total: 600, write: 120, windowMs: WINDOW_MS })
})

export function refuseRateLimited(reply: FastifyReply, retryAfterSec: number): FastifyReply {
  return reply
    .code(429)
    .header('retry-after', String(retryAfterSec))
    .send({
      error: 'Too Many Requests',
      statusCode: 429,
      code: 'ARTIFACT_RATE_LIMITED',
      message: `too many requests; try again in ${retryAfterSec} s`,
      details: { retryAfterSec }
    })
}
