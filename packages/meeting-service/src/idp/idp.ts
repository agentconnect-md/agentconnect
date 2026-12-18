// The IdP's sign-in decision (§6.1, §9.5): it signs only its own bots' sign-ins, in the order of §9.5, and audits every answer.
import { randomBytes } from 'node:crypto'
import type { Clock } from '../clock.js'
import type { Db } from '../persistence/prisma.js'
import { googleServiceProvider, type GoogleSsoProfile } from './google.js'
import { autoPostPage, buildResponse } from './response.js'
import { SamlRequestError, parseAuthnRequest, type AuthnRequest } from './saml-request.js'
import type { SamlSigner } from './signer.js'
import { ticketHash } from './tickets.js'

export const REFUSE_REASONS = ['ticket', 'source', 'request', 'consumer_url', 'issuer', 'replay'] as const
export type RefuseReason = (typeof REFUSE_REASONS)[number]

export interface SsoRequest {
  ticket: string | undefined
  sourceIp: string
  samlRequest: string | undefined
  relayState: string | undefined
}

/** `formAction` is the origin the page may post to, Google's ACS origin. */
export type SsoAnswer =
  { ok: true; html: string; nonce: string; formAction: string } | { ok: false; reason: RefuseReason }

export interface IdpOptions {
  entityId: string
  assertionTtlSec: number
  /** A per-profile SSO profile assigned to the bots; unset, each domain's legacy profile. */
  googleProfile?: GoogleSsoProfile
}

/** Compares addresses as the socket and inet print them: an IPv4-mapped IPv6 address equals its IPv4 form. */
export function sameAddress(a: string, b: string): boolean {
  const plain = (ip: string) => ip.replace(/^::ffff:/i, '').toLowerCase()
  return plain(a) === plain(b)
}

export class Idp {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly signer: SamlSigner,
    private readonly options: IdpOptions
  ) {}

  async sso(req: SsoRequest): Promise<SsoAnswer> {
    const now = this.clock.now()
    // 1. A live, unconsumed ticket.
    const ticket = req.ticket
      ? await this.db.signInTicket.findUnique({
          where: { tokenHash: ticketHash(req.ticket) },
          include: { account: true }
        })
      : null
    if (!ticket || ticket.consumedAt || ticket.expiresAt <= now) return this.refuse('ticket', req.sourceIp)
    const ids = { ticketId: ticket.id, attemptId: ticket.attemptId, accountId: ticket.accountId }
    // 2. From the pod the ticket names.
    if (!sameAddress(ticket.podIp, req.sourceIp)) return this.refuse('source', req.sourceIp, ids)
    // 3. A well-formed AuthnRequest.
    let request: AuthnRequest
    try {
      request = parseAuthnRequest(req.samlRequest ?? '')
    } catch (error) {
      if (!(error instanceof SamlRequestError)) throw error
      return this.refuse('request', req.sourceIp, ids)
    }
    const seen = { ...ids, requestId: request.id, acsUrl: request.acsUrl.slice(0, 2048) }
    // 4. Google's pinned values for the configured profile or the account's domain, never the request's own.
    const sp = googleServiceProvider(ticket.account.domain, this.options.googleProfile)
    if (request.acsUrl !== sp.acsUrl) return this.refuse('consumer_url', req.sourceIp, seen)
    if (!sp.issuers.includes(request.issuer)) return this.refuse('issuer', req.sourceIp, seen)
    // 5. Consumed in the statement that reads it again, so a replay finds none.
    const consumed = await this.db.signInTicket.updateMany({
      where: { id: ticket.id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now }
    })
    if (consumed.count !== 1) return this.refuse('replay', req.sourceIp, seen)
    const { xml, assertionId } = buildResponse({
      acsUrl: sp.acsUrl,
      audience: request.issuer,
      inResponseTo: request.id,
      issuer: this.options.entityId,
      email: ticket.account.email,
      now,
      ttlSec: this.options.assertionTtlSec
    })
    const signed = this.signer.signResponse(xml)
    await this.db.samlAudit.create({
      data: { at: now, outcome: 'signed', sourceIp: validIp(req.sourceIp), ...seen, assertionId }
    })
    const nonce = randomBytes(16).toString('base64')
    return {
      ok: true,
      nonce,
      formAction: new URL(sp.acsUrl).origin,
      html: autoPostPage({ acsUrl: sp.acsUrl, samlResponse: signed, relayState: req.relayState, nonce })
    }
  }

  private async refuse(
    reason: RefuseReason,
    sourceIp: string,
    ids: { ticketId?: string; attemptId?: string; accountId?: string; requestId?: string; acsUrl?: string } = {}
  ): Promise<SsoAnswer> {
    await this.db.samlAudit.create({
      data: { at: this.clock.now(), outcome: 'refused', refuseReason: reason, sourceIp: validIp(sourceIp), ...ids }
    })
    return { ok: false, reason }
  }
}

// An inet column refuses anything else; the socket always gives an address, so this guards only odd test input.
const validIp = (ip: string): string => (/^[\d.]+$|:/.test(ip) ? ip.replace(/^::ffff:(?=\d)/i, '') : '0.0.0.0')
