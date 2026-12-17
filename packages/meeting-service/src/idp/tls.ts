// The IdP's serving certificate: self-signed per replica and pinned by its SPKI hash in the runner's browser (§4.5).
import { createHash, createPublicKey } from 'node:crypto'
import forge from 'node-forge'

export interface ServingCertificate {
  keyPem: string
  certPem: string
  /** base64 SHA-256 of the DER SubjectPublicKeyInfo, as Chrome's --ignore-certificate-errors-spki-list takes it. */
  spki: string
}

export function spkiHash(certPem: string): string {
  const der = createPublicKey(certPem).export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('base64')
}

/** A fresh key and a certificate for the IdP's host, valid for 30 days; the IdP makes a new one at every start. */
export function selfSignedCertificate(host: string, now = new Date()): ServingCertificate {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048 })
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = `01${forge.util.bytesToHex(forge.random.getBytesSync(15))}`
  cert.validity.notBefore = new Date(now.getTime() - 60_000)
  cert.validity.notAfter = new Date(now.getTime() + 30 * 86_400_000)
  const subject = [{ name: 'commonName', value: host.slice(0, 64) }]
  cert.setSubject(subject)
  cert.setIssuer(subject)
  const ip = /^[\d.]+$/.test(host) || host.includes(':')
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: [ip ? { type: 7, ip: host } : { type: 2, value: host }] }
  ])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  const certPem = forge.pki.certificateToPem(cert)
  return { keyPem: forge.pki.privateKeyToPem(keys.privateKey), certPem, spki: spkiHash(certPem) }
}
