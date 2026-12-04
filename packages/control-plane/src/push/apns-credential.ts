// The APNs token-auth signing key (mobile-push.md §7.1), shared by the Control Plane and the Setup Server.
import { createPrivateKey, type KeyObject } from 'node:crypto'
import { SignJWT } from 'jose'

/** Apple's 10-character Team ID and Key ID. */
export const APPLE_ID_PATTERN = /^[A-Z0-9]{10}$/

export interface ApnsSigningKey {
  teamId: string
  keyId: string
  signingKey: KeyObject
  /** The canonical PEM stored as the write-only secret. */
  pem: string
}

export type ApnsKeyCheck = { status: 'ok'; key: ApnsSigningKey } | { status: 'invalid_key'; message: string }

/** Accept an Apple `.p8` key (PKCS#8, EC P-256) even when pasting lost its line breaks. */
export function checkApnsKey(raw: string, teamId: string, keyId: string): ApnsKeyCheck {
  if (!APPLE_ID_PATTERN.test(teamId)) {
    return {
      status: 'invalid_key',
      message: 'the Team ID must be the 10-character ID from the Apple Developer account'
    }
  }
  if (!APPLE_ID_PATTERN.test(keyId)) {
    return { status: 'invalid_key', message: 'the Key ID must be the 10-character ID shown for the APNs key' }
  }
  const match = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/.exec(raw)
  if (!match) {
    return { status: 'invalid_key', message: 'paste the whole .p8 file, from BEGIN PRIVATE KEY to END PRIVATE KEY' }
  }
  const body = match[1]!.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) {
    return { status: 'invalid_key', message: 'the .p8 key is not valid base64' }
  }
  let signingKey: KeyObject
  try {
    signingKey = createPrivateKey({ key: Buffer.from(body, 'base64'), format: 'der', type: 'pkcs8' })
  } catch {
    return { status: 'invalid_key', message: 'the .p8 key could not be read' }
  }
  if (signingKey.asymmetricKeyType !== 'ec' || signingKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    return { status: 'invalid_key', message: 'the .p8 key is not an Apple APNs key (EC P-256)' }
  }
  const lines = body.match(/.{1,64}/g) ?? []
  const pem = ['-----BEGIN PRIVATE KEY-----', ...lines, '-----END PRIVATE KEY-----', ''].join('\n')
  return { status: 'ok', key: { teamId, keyId, signingKey, pem } }
}

/** The ES256 provider token APNs authenticates every request with. */
export function signApnsProviderToken(key: ApnsSigningKey, nowMs: number): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: key.keyId })
    .setIssuer(key.teamId)
    .setIssuedAt(Math.floor(nowMs / 1000))
    .sign(key.signingKey)
}
