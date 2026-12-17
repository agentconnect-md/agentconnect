// Builds the AuthnRequest Google's legacy SSO profile sends, encoded for the HTTP-Redirect binding.
import { deflateRawSync } from 'node:zlib'

export function encodeAuthnRequest(input: { id?: string; issuer?: string; acsUrl?: string; extra?: string }): string {
  const xml =
    `${input.extra ?? ''}<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="${input.id ?? 'req_123abc'}" Version="2.0"` +
    ` IssueInstant="2026-12-17T10:00:00Z" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"` +
    ` AssertionConsumerServiceURL="${input.acsUrl ?? 'https://www.google.com/a/bots.example.test/acs'}">` +
    `<saml:Issuer xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion">${input.issuer ?? 'google.com'}</saml:Issuer>` +
    `<samlp:NameIDPolicy AllowCreate="true" Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified"/>` +
    `</samlp:AuthnRequest>`
  return deflateRawSync(Buffer.from(xml)).toString('base64')
}
