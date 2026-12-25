/** Google ID tokens for `auth: google_id_token` MCP providers (docs/designs/mcp-provider-oauth.md). SECURITY: never log a token. */
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import { refreshMarginMs, type McpProviderTokenService, type TokenResolution } from '../mcp-oauth/token-service.js'
import type { McpTokenResolver } from '../orchestrator/mcpUpstreamHeaders.js'
import type { McpProviderRecord, McpProviderRepo } from '../persistence/ports.js'

/** One upstream the deployment lets one organization call with the Control Plane's own Google identity. */
export interface GoogleIdTokenTarget {
  orgId: string
  host: string
  audience: string
}

// Fixed, so no tenant input reaches this unguarded dial.
const IDENTITY_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity'
// Relay replay waits on this, so a missing metadata server must fail fast.
const METADATA_TIMEOUT_MS = 5_000
// Keeps one replay or sweep from dialing a failing audience for each of its providers.
const FAILURE_BACKOFF_MS = 30_000

interface CachedToken {
  token: string
  issuedAt: number
  expiresAt: Date
}

export interface McpGoogleIdTokenServiceDeps {
  targets: readonly GoogleIdTokenTarget[]
  providers: McpProviderRepo
  /** Re-bind on the relay pool, inside the provider's serialization chain. */
  pushBinding: (orgId: OrgId, providerId: string, providerName: string) => Promise<void>
  clock: Clock
  fetch?: typeof fetch
  log?: { warn(obj: object, msg: string): void }
}

export class McpGoogleIdTokenService {
  private readonly cache = new Map<string, CachedToken>()
  private readonly inFlight = new Map<string, Promise<CachedToken | null>>()
  /** When an audience whose last fetch failed may be asked for again. */
  private readonly retryAt = new Map<string, number>()
  /** The token last pushed per provider by this process. */
  private readonly pushed = new Map<string, string>()
  private sweeping = false

  constructor(private readonly deps: McpGoogleIdTokenServiceDeps) {}

  hostsFor(orgId: OrgId): string[] {
    return this.deps.targets.filter((t) => t.orgId === orgId).map((t) => t.host)
  }

  /** The token for `url`, or `not_connected` when the deployment does not allow this org to send one there. */
  async resolve(orgId: OrgId, url: string): Promise<TokenResolution> {
    const target = this.target(orgId, url)
    if (!target) return { ok: false, reason: 'not_connected' }
    const cached = await this.tokenFor(target.audience)
    if (!cached) return { ok: false, reason: 'unreachable' }
    return { ok: true, accessToken: cached.token, expiresAt: cached.expiresAt, rotated: false }
  }

  /** Re-bind each provider whose token changed since this process last pushed it. A call during a pass does nothing. */
  async sweep(): Promise<void> {
    if (this.deps.targets.length === 0 || this.sweeping) return
    this.sweeping = true
    // Every sweep retries, even the first one after a restart whose replay just failed.
    this.retryAt.clear()
    try {
      for (const provider of await this.deps.providers.listAll('google_id_token')) await this.rebind(provider)
    } finally {
      this.sweeping = false
    }
  }

  private async rebind(provider: McpProviderRecord): Promise<void> {
    try {
      const resolved = await this.resolve(provider.orgId, provider.url)
      if (!resolved.ok || this.pushed.get(provider.id) === resolved.accessToken) return
      await this.deps.pushBinding(provider.orgId, provider.id, provider.name)
      this.pushed.set(provider.id, resolved.accessToken)
    } catch (err) {
      this.deps.log?.warn({ providerId: provider.id, err }, 'mcp google id token: re-bind failed — skipped')
    }
  }

  private target(orgId: OrgId, url: string): GoogleIdTokenTarget | undefined {
    if (!URL.canParse(url)) return undefined
    const { protocol, host } = new URL(url)
    if (protocol !== 'https:') return undefined
    return this.deps.targets.find((t) => t.orgId === orgId && t.host === host)
  }

  private async tokenFor(audience: string): Promise<CachedToken | null> {
    const now = this.deps.clock.now()
    const cached = this.cache.get(audience)
    if (cached && cached.expiresAt.getTime() - now > refreshMarginMs(cached.issuedAt, cached.expiresAt)) return cached
    let flight = this.inFlight.get(audience)
    if (!flight && now >= (this.retryAt.get(audience) ?? 0)) {
      flight = this.fetchToken(audience).finally(() => this.inFlight.delete(audience))
      this.inFlight.set(audience, flight)
    }
    const fresh = await flight
    if (fresh) return fresh
    // A metadata blip must not unbind a token that still works; the clock is read again because the wait can outlive it.
    return cached && cached.expiresAt.getTime() > this.deps.clock.now() ? cached : null
  }

  private async fetchToken(audience: string): Promise<CachedToken | null> {
    try {
      // `format=full` puts the service account's email in the token, which IAP authorizes on.
      const response = await (this.deps.fetch ?? fetch)(
        `${IDENTITY_URL}?${new URLSearchParams({ audience, format: 'full' })}`,
        {
          headers: { 'Metadata-Flavor': 'Google' },
          redirect: 'error',
          signal: AbortSignal.timeout(METADATA_TIMEOUT_MS)
        }
      )
      if (!response.ok) throw new Error(`metadata server answered ${response.status}`)
      const token = (await response.text()).trim()
      const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { exp?: unknown }
      if (typeof payload.exp !== 'number') throw new Error('metadata server returned no usable token')
      const fresh = { token, issuedAt: this.deps.clock.now(), expiresAt: new Date(payload.exp * 1000) }
      // Some GKE versions can answer with an expired token from their own cache.
      if (fresh.expiresAt.getTime() <= fresh.issuedAt) throw new Error('metadata server returned an expired token')
      this.cache.set(audience, fresh)
      return fresh
    } catch (err) {
      // A parse error quotes its input, so only the message of our own errors is safe to log.
      const reason = err instanceof SyntaxError ? 'unreadable token' : err instanceof Error ? err.message : 'unknown'
      this.retryAt.set(audience, this.deps.clock.now() + FAILURE_BACKOFF_MS)
      this.deps.log?.warn({ reason }, 'mcp google id token: fetch failed')
      return null
    }
  }
}

/** Google-token providers resolve from the Control Plane's identity; every other one from its OAuth grant. */
export function withGoogleIdTokens(
  oauth: Pick<McpProviderTokenService, 'resolve'>,
  google: Pick<McpGoogleIdTokenService, 'resolve'>
): McpTokenResolver {
  return {
    // `allowNetwork: false` guards third-party authorization servers; the metadata server is local and its failures are remembered.
    resolve: (orgId, provider, opts) =>
      provider.auth === 'google_id_token'
        ? google.resolve(orgId, provider.url)
        : oauth.resolve(orgId, provider.id, opts)
  }
}
