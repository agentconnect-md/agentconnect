// The Turnstile secret key's check (email-link-sign-in.md §5): one verification of a token that cannot pass, which Cloudflare answers differently for a secret it does not know.

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/** `ok` Cloudflare knows the secret; `refused` it does not; `unavailable` nothing was learned. */
export interface TurnstileProbeResult {
  status: 'ok' | 'refused' | 'unavailable'
  message: string
}

/** Give up on a silent provider rather than hold the save request open. */
const PROBE_TIMEOUT_MS = 10_000

export async function probeTurnstileSecret(secretKey: string, fetchImpl: typeof fetch): Promise<TurnstileProbeResult> {
  let codes: unknown
  try {
    const response = await fetchImpl(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: secretKey, response: 'setup-probe' }).toString(),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS)
    })
    if (!response.ok) return unavailable()
    codes = ((await response.json()) as { 'error-codes'?: unknown })['error-codes']
  } catch {
    return unavailable()
  }
  const refused =
    Array.isArray(codes) && codes.some((code) => code === 'invalid-input-secret' || code === 'missing-input-secret')
  return refused
    ? {
        status: 'refused',
        message: 'Cloudflare does not know this Turnstile secret key. Copy it from the site’s settings again.'
      }
    : { status: 'ok', message: 'Cloudflare knows this Turnstile secret key' }
}

function unavailable(): TurnstileProbeResult {
  return {
    status: 'unavailable',
    message:
      'Setup could not reach Cloudflare to check the Turnstile secret key. Nothing was saved; try again in a moment.'
  }
}
