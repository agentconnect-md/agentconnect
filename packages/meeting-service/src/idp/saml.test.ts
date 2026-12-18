import { X509Certificate as X509 } from 'node:crypto'
import { DOMParser, type Element } from '@xmldom/xmldom'
import { SignedXml } from 'xml-crypto'
import { describe, expect, it } from 'vitest'
import { encodeAuthnRequest } from '../../test/saml-fixtures.js'
import { cookieValue } from '../http/idp-routes.js'
import { googleAcsUrl, googleIssuers, googleServiceProvider } from './google.js'
import { buildResponse } from './response.js'
import { SamlRequestError, parseAuthnRequest } from './saml-request.js'
import { pemSigner } from './signer.js'
import { selfSignedCertificate, spkiHash } from './tls.js'

const signingKey = selfSignedCertificate('idp-signing.example.test')

describe('parseAuthnRequest', () => {
  it("reads Google's request", () => {
    expect(parseAuthnRequest(encodeAuthnRequest({}))).toEqual({
      id: 'req_123abc',
      issuer: 'google.com',
      acsUrl: 'https://www.google.com/a/bots.example.test/acs'
    })
  })

  it('refuses a DOCTYPE, another root, a bad id, garbage and an oversized value', () => {
    const doctype = encodeAuthnRequest({ extra: '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>' })
    expect(() => parseAuthnRequest(doctype)).toThrow(SamlRequestError)
    const other = Buffer.from('<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol"/>').toString(
      'base64'
    )
    expect(() => parseAuthnRequest(other)).toThrow(SamlRequestError)
    expect(() => parseAuthnRequest(encodeAuthnRequest({ id: '1"bad' }))).toThrow(SamlRequestError)
    expect(() => parseAuthnRequest('not base64 deflate')).toThrow(SamlRequestError)
    expect(() => parseAuthnRequest('A'.repeat(20_000))).toThrow(SamlRequestError)
  })
})

describe("Google's pinned values", () => {
  it('derive from the account domain alone', () => {
    expect(googleAcsUrl('bots.example.test')).toBe('https://www.google.com/a/bots.example.test/acs')
    expect(googleIssuers('bots.example.test')).toEqual(['google.com', 'google.com/a/bots.example.test'])
  })

  it("are a per-profile profile's own values when one is configured, whatever the domain", () => {
    const profile = {
      acsUrl: 'https://accounts.google.com/samlrp/C01example/acs',
      entityId: 'https://accounts.google.com/samlrp/metadata?rpid=C01example'
    }
    expect(googleServiceProvider('bots.example.test', profile)).toEqual({
      acsUrl: profile.acsUrl,
      issuers: [profile.entityId]
    })
    expect(googleServiceProvider('bots.example.test')).toEqual({
      acsUrl: googleAcsUrl('bots.example.test'),
      issuers: googleIssuers('bots.example.test')
    })
  })
})

describe('the signed response', () => {
  const now = new Date('2026-12-17T10:00:00Z')
  const { xml, assertionId, responseId } = buildResponse({
    acsUrl: googleAcsUrl('bots.example.test'),
    audience: 'google.com',
    inResponseTo: 'req_123abc',
    issuer: 'https://idp.example.test',
    email: 'notetaker@bots.example.test',
    now,
    ttlSec: 120
  })
  const signed = pemSigner(signingKey.keyPem, signingKey.certPem).signResponse(xml)
  const doc = new DOMParser().parseFromString(signed, 'text/xml')

  function verify(element: 'Assertion' | 'Response', id: string): boolean {
    const signatures = Array.from(doc.getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature'))
    const own = signatures.find((node) => (node.parentNode as Element | null)?.localName === element)
    if (!own) return false
    const check = new SignedXml({ publicCert: signingKey.certPem })
    check.loadSignature(own)
    return check.checkSignature(signed) && check.getSignedReferences().length === 1 && own.toString().includes(`#${id}`)
  }

  it('signs both the assertion and the response with the key', () => {
    expect(verify('Assertion', assertionId)).toBe(true)
    expect(verify('Response', responseId)).toBe(true)
  })

  it('places each signature right after its Issuer', () => {
    for (const name of ['Assertion', 'Response']) {
      const element = doc.getElementsByTagNameNS('*', name)[0]!
      const children = Array.from(element.childNodes).filter((node) => node.nodeType === 1) as Element[]
      expect(children[0]!.localName).toBe('Issuer')
      expect(children[1]!.localName).toBe('Signature')
    }
  })

  it('names the account, the request and the audience, valid for the assertion lifetime', () => {
    expect(signed).toContain('>notetaker@bots.example.test</saml:NameID>')
    expect(signed).toContain('InResponseTo="req_123abc"')
    expect(signed).toContain('<saml:Audience>google.com</saml:Audience>')
    expect(signed).toContain('NotOnOrAfter="2026-12-17T10:02:00Z"')
  })

  it('fails verification once the signed content changes', () => {
    const tampered = signed.replace('notetaker@bots.example.test', 'admin@bots.example.test')
    const node = new DOMParser()
      .parseFromString(tampered, 'text/xml')
      .getElementsByTagNameNS('http://www.w3.org/2000/09/xmldsig#', 'Signature')[0]!
    const check = new SignedXml({ publicCert: signingKey.certPem })
    check.loadSignature(node)
    let valid: boolean
    try {
      valid = check.checkSignature(tampered)
    } catch {
      valid = false
    }
    expect(valid).toBe(false)
  })
})

describe('the serving certificate', () => {
  it('names its host and reports the SPKI hash Chrome pins', () => {
    const serving = selfSignedCertificate('meeting-idp.example.test')
    expect(serving.spki).toBe(spkiHash(serving.certPem))
    expect(serving.spki).toMatch(/^[A-Za-z0-9+/]{43}=$/)
    expect(new X509(serving.certPem).subjectAltName).toBe('DNS:meeting-idp.example.test')
  })
})

describe('cookieValue', () => {
  it('finds one cookie among several', () => {
    expect(cookieValue('a=1; ac_meeting_ticket=abc_-; b=2', 'ac_meeting_ticket')).toBe('abc_-')
    expect(cookieValue(undefined, 'ac_meeting_ticket')).toBeUndefined()
  })
})
