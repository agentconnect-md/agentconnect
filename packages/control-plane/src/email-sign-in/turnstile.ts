/** Cloudflare Turnstile check for an anonymous sign-in link request (email-link-sign-in.md §5). */

export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const VERIFY_TIMEOUT_MS = 10_000

/** True when the token passes, false when it does not; throws when the answer could not be read. */
export type VerifyCaptcha = (token: string, clientAddress: string) => Promise<boolean>

/** The check a deployment's settings ask for: none without a site, and `null` for a site with no secret, where nothing may be sent. */
export function turnstileFor(siteKey?: string | null, secretKey?: string | null): VerifyCaptcha | null | undefined {
  if (!siteKey) return undefined
  return secretKey ? turnstileVerifier(secretKey) : null
}

export function turnstileVerifier(secretKey: string, opts: { fetch?: typeof fetch; url?: string } = {}): VerifyCaptcha {
  return async (token, clientAddress) => {
    const res = await (opts.fetch ?? fetch)(opts.url ?? TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: secretKey, response: token, remoteip: clientAddress }).toString(),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    })
    if (!res.ok) throw new Error(`turnstile verify failed: HTTP ${res.status}`)
    return ((await res.json()) as { success?: unknown }).success === true
  }
}
