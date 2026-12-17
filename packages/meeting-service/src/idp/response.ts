// The SAMLResponse the IdP posts back to Google (§9.5), and the page that posts it.
import { randomBytes } from 'node:crypto'

export interface ResponseInput {
  acsUrl: string
  audience: string
  inResponseTo: string
  issuer: string
  email: string
  now: Date
  ttlSec: number
}

const esc = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!)

const iso = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

/** A SAML ID: an NCName that starts with a letter or underscore. */
export const samlId = (): string => `_${randomBytes(20).toString('hex')}`

/** The unsigned Response with one Assertion naming the account's email; returns its ids too. */
export function buildResponse(input: ResponseInput): { xml: string; responseId: string; assertionId: string } {
  const responseId = samlId()
  const assertionId = samlId()
  const issued = iso(input.now)
  const notBefore = iso(new Date(input.now.getTime() - 30_000))
  const notOnOrAfter = iso(new Date(input.now.getTime() + input.ttlSec * 1000))
  const xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"` +
    ` ID="${responseId}" Version="2.0" IssueInstant="${issued}" Destination="${esc(input.acsUrl)}" InResponseTo="${esc(input.inResponseTo)}">` +
    `<saml:Issuer>${esc(input.issuer)}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    `<saml:Assertion ID="${assertionId}" Version="2.0" IssueInstant="${issued}">` +
    `<saml:Issuer>${esc(input.issuer)}</saml:Issuer>` +
    `<saml:Subject>` +
    `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${esc(input.email)}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData InResponseTo="${esc(input.inResponseTo)}" NotOnOrAfter="${notOnOrAfter}" Recipient="${esc(input.acsUrl)}"/>` +
    `</saml:SubjectConfirmation>` +
    `</saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
    `<saml:AudienceRestriction><saml:Audience>${esc(input.audience)}</saml:Audience></saml:AudienceRestriction>` +
    `</saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${issued}" SessionIndex="${assertionId}">` +
    `<saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:unspecified</saml:AuthnContextClassRef></saml:AuthnContext>` +
    `</saml:AuthnStatement>` +
    `</saml:Assertion>` +
    `</samlp:Response>`
  return { xml, responseId, assertionId }
}

/** The page that posts the signed response to Google at once; the inline script carries the CSP nonce. */
export function autoPostPage(input: {
  acsUrl: string
  samlResponse: string
  relayState?: string
  nonce: string
}): string {
  const relay =
    input.relayState === undefined ? '' : `<input type="hidden" name="RelayState" value="${esc(input.relayState)}">`
  return (
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Signing in</title></head><body>` +
    `<form id="f" method="post" action="${esc(input.acsUrl)}">` +
    `<input type="hidden" name="SAMLResponse" value="${esc(Buffer.from(input.samlResponse).toString('base64'))}">` +
    relay +
    `<noscript><button type="submit">Continue</button></noscript></form>` +
    `<script nonce="${input.nonce}">document.getElementById('f').submit()</script>` +
    `</body></html>`
  )
}
