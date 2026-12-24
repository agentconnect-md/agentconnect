// The IdP's endpoints (§9.5), reachable from meeting pods only; every refusal reads the same.
import type { FastifyInstance } from 'fastify'
import type { Idp } from '../idp/idp.js'
import { TICKET_COOKIE } from '../idp/tickets.js'

const REFUSED = 'Could not sign in'

/** The value of one cookie, without a parser dependency. */
export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return undefined
}

const one = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

export function registerIdpRoutes(http: FastifyInstance, idp: Idp, log: (event: string, fields: object) => void): void {
  http.get('/saml/sso', async (req, reply) => {
    const query = req.query as Record<string, unknown>
    const answer = await idp.sso({
      ticket: cookieValue(req.headers.cookie, TICKET_COOKIE),
      sourceIp: req.socket.remoteAddress ?? '',
      samlRequest: one(query.SAMLRequest),
      relayState: one(query.RelayState)
    })
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
    if (!answer.ok) {
      log('idp-refused', { reason: answer.reason })
      return reply.code(400).type('text/plain; charset=utf-8').send(REFUSED)
    }
    log('idp-signed', {})
    // The ticket is spent: clearing its cookie tells the runner to set a fresh one before Google may come back here.
    return reply
      .header('set-cookie', `${TICKET_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`)
      .header(
        'content-security-policy',
        `default-src 'none'; script-src 'nonce-${answer.nonce}'; form-action ${answer.formAction}; base-uri 'none'`
      )
      .type('text/html; charset=utf-8')
      .send(answer.html)
  })
  // The profile's sign-out URL: Google may call it, and nothing is kept to sign out of.
  http.get('/saml/slo', async (_req, reply) => reply.code(200).type('text/plain; charset=utf-8').send('OK'))
}
