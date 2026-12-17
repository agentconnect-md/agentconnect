// Reads a SAML 2.0 AuthnRequest from the HTTP-Redirect binding (google-meeting-service.md §9.5 check 3): no DOCTYPE, no entities.
import { inflateRawSync } from 'node:zlib'
import { DOMParser, type Element } from '@xmldom/xmldom'

const PROTOCOL_NS = 'urn:oasis:names:tc:SAML:2.0:protocol'
const ASSERTION_NS = 'urn:oasis:names:tc:SAML:2.0:assertion'
const MAX_ENCODED = 16 * 1024
const MAX_XML = 64 * 1024

export interface AuthnRequest {
  id: string
  issuer: string
  acsUrl: string
}

export class SamlRequestError extends Error {
  override name = 'SamlRequestError'
}

/** Inflates and parses the `SAMLRequest` query value; throws a SamlRequestError for anything else. */
export function parseAuthnRequest(encoded: string): AuthnRequest {
  if (!encoded || encoded.length > MAX_ENCODED) throw new SamlRequestError('size')
  let xml: string
  try {
    xml = inflateRawSync(Buffer.from(encoded, 'base64'), { maxOutputLength: MAX_XML }).toString('utf8')
  } catch {
    throw new SamlRequestError('inflate')
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new SamlRequestError('doctype')
  let failed = false
  let root: Element | null
  try {
    root = new DOMParser({
      onError: () => {
        failed = true
      }
    }).parseFromString(xml, 'text/xml').documentElement
  } catch {
    throw new SamlRequestError('parse')
  }
  if (failed || !root || root.namespaceURI !== PROTOCOL_NS || root.localName !== 'AuthnRequest')
    throw new SamlRequestError('not_authn_request')
  if (root.getAttribute('Version') !== '2.0') throw new SamlRequestError('version')
  const id = root.getAttribute('ID') ?? ''
  const acsUrl = root.getAttribute('AssertionConsumerServiceURL') ?? ''
  const issuers = root.getElementsByTagNameNS(ASSERTION_NS, 'Issuer')
  const issuer = issuers.length === 1 ? (issuers[0]!.textContent ?? '').trim() : ''
  if (!/^[A-Za-z_][\w.-]{0,255}$/.test(id) || !acsUrl || !issuer) throw new SamlRequestError('fields')
  return { id, issuer, acsUrl }
}
