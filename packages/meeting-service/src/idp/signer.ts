// Signing behind one small interface, XML in and signed XML out, so a later KMS key changes only this file (§6.1).
import { SignedXml } from 'xml-crypto'

const RSA_SHA256 = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256'
const SHA256 = 'http://www.w3.org/2001/04/xmlenc#sha256'
const EXC_C14N = 'http://www.w3.org/2001/10/xml-exc-c14n#'
const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature'

export interface SamlSigner {
  /** Signs the Assertion, then the Response around it, each signature placed after its Issuer. */
  signResponse(xml: string): string
  /** The PEM certificate the SSO profile holds. */
  readonly certificatePem: string
}

function signElement(xml: string, element: 'Assertion' | 'Response', keyPem: string, certPem: string): string {
  const xpath = element === 'Response' ? "/*[local-name(.)='Response']" : "//*[local-name(.)='Assertion']"
  const sig = new SignedXml({
    privateKey: keyPem,
    publicCert: certPem,
    signatureAlgorithm: RSA_SHA256,
    canonicalizationAlgorithm: EXC_C14N
  })
  sig.addReference({ xpath, digestAlgorithm: SHA256, transforms: [ENVELOPED, EXC_C14N] })
  sig.computeSignature(xml, {
    prefix: 'ds',
    location: { reference: `${xpath}/*[local-name(.)='Issuer']`, action: 'after' }
  })
  return sig.getSignedXml()
}

/** A signer over a key held in memory, read from the Secret at start. */
export function pemSigner(keyPem: string, certificatePem: string): SamlSigner {
  return {
    certificatePem,
    signResponse(xml) {
      return signElement(signElement(xml, 'Assertion', keyPem, certificatePem), 'Response', keyPem, certificatePem)
    }
  }
}
