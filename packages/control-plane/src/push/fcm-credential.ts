// The Firebase service-account key FCM HTTP v1 sends with (mobile-push.md §7.1), shared by the Control Plane and the Setup Server.
import { createPrivateKey, type KeyObject } from 'node:crypto'
import { SignJWT } from 'jose'

/** Google's fixed OAuth token endpoint; the key's own `token_uri` is never followed. */
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging'

export interface FcmServiceAccount {
  projectId: string
  clientEmail: string
  privateKeyId?: string
  signingKey: KeyObject
  /** The canonical JSON stored as the write-only secret. */
  json: string
}

export type FcmServiceAccountCheck =
  { status: 'ok'; key: FcmServiceAccount } | { status: 'invalid_key'; message: string }

/** Accept a service-account JSON key of the named Firebase project only. */
export function checkFcmServiceAccount(raw: string, projectId: string): FcmServiceAccountCheck {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      status: 'invalid_key',
      message: 'the service-account key is not valid JSON; paste the whole downloaded file'
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { status: 'invalid_key', message: 'the service-account key must be a JSON object' }
  }
  const fields = parsed as Record<string, unknown>
  const text = (name: string): string | undefined => {
    const value = fields[name]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }
  if (fields.type !== 'service_account') {
    return { status: 'invalid_key', message: 'only a service-account JSON key is accepted' }
  }
  const keyProjectId = text('project_id')
  const clientEmail = text('client_email')
  const privateKey = text('private_key')
  if (!keyProjectId || !clientEmail || !privateKey) {
    return {
      status: 'invalid_key',
      message: 'the service-account key is missing project_id, client_email, or private_key'
    }
  }
  if (keyProjectId !== projectId) {
    return {
      status: 'invalid_key',
      message: `the key belongs to project ${keyProjectId}, not the Firebase project ${projectId}`
    }
  }
  let signingKey: KeyObject
  try {
    signingKey = createPrivateKey({ key: privateKey, format: 'pem' })
  } catch {
    return { status: 'invalid_key', message: 'the private_key in the service-account key could not be read' }
  }
  if (signingKey.asymmetricKeyType !== 'rsa') {
    return { status: 'invalid_key', message: 'the private_key in the service-account key is not an RSA key' }
  }
  const privateKeyId = text('private_key_id')
  return {
    status: 'ok',
    key: {
      projectId: keyProjectId,
      clientEmail,
      ...(privateKeyId ? { privateKeyId } : {}),
      signingKey,
      json: JSON.stringify(parsed)
    }
  }
}

export type FcmTokenResult =
  | { status: 'ok'; accessToken: string; expiresInSec: number }
  | { status: 'key_rejected' | 'unreachable' | 'google_unavailable'; message: string }

/** Exchange a signed assertion for an access token with the `firebase.messaging` scope. */
export async function mintFcmAccessToken(
  key: FcmServiceAccount,
  fetchImpl: typeof fetch,
  nowMs: number,
  tokenUrl: string = GOOGLE_OAUTH_TOKEN_URL,
  timeoutMs = 10_000
): Promise<FcmTokenResult> {
  const issuedAt = Math.floor(nowMs / 1000)
  const assertion = await new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...(key.privateKeyId ? { kid: key.privateKeyId } : {}) })
    .setIssuer(key.clientEmail)
    .setAudience(GOOGLE_OAUTH_TOKEN_URL)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 3_600)
    .sign(key.signingKey)
  let response: Response
  try {
    response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch {
    return { status: 'unreachable', message: "Google's token endpoint could not be reached" }
  }
  const body = await readJsonObject(response)
  if (response.status >= 500 || response.status === 429) {
    return { status: 'google_unavailable', message: `Google's token endpoint answered HTTP ${response.status}` }
  }
  if (!response.ok) {
    const error = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`
    return {
      status: 'key_rejected',
      message: `Google rejected the service-account key for ${key.clientEmail} (${error})`
    }
  }
  const accessToken = typeof body?.access_token === 'string' ? body.access_token : undefined
  if (!accessToken) return { status: 'google_unavailable', message: "Google's token endpoint returned no access token" }
  const expiresIn = typeof body?.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3_600
  return { status: 'ok', accessToken, expiresInSec: expiresIn }
}

export async function readJsonObject(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await response.json()
    return typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}
