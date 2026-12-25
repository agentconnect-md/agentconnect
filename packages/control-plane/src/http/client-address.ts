import { isIP } from 'node:net'
import type { FastifyRequest } from 'fastify'

type Request = Pick<FastifyRequest, 'headers' | 'ip'>

// Count from the trusted end. An empty hop must not shift a caller-supplied entry into its place.
function sourceAddress(req: Request, hops: number) {
  if (!hops) return req.ip
  const forwarded = req.headers['x-forwarded-for']
  return (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').at(-hops)?.trim()
}

// Rate limiting still groups requests without a complete forwarding chain by their peer.
export function clientAddress(req: Request, hops: number) {
  return sourceAddress(req, hops) || req.ip
}

// Never attribute the proxy address to a user when a forwarding hop is missing.
export function signInIp(req: Request, hops: number) {
  const source = sourceAddress(req, hops)
  if (!source || source.includes('%')) return
  const ip = source
    .trim()
    .replace(/^\[([^\]]+)\](?::\d+)?$/, '$1')
    .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1')
    .replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1')
  return isIP(ip) ? ip : undefined
}
