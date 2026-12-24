/** Google ID tokens for `auth: google_id_token` MCP providers (docs/designs/mcp-provider-oauth.md). SECURITY: never log a token. */
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import { refreshMarginMs, type TokenResolution } from '../mcp-oauth/token-service.js'
import type { McpTokenResolver } from '../orchestrator/mcpUpstreamHeaders.js'
import type { McpProviderRepo } from '../persistence/ports.js'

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
  /** The token last pushed per provider by this process. */
  private readonly pushed = new Map<string, string>()

  constructor(private readonly deps: McpGoogleIdTokenServiceDeps) {}

  hostsFor(orgId: OrgId): string[] {
    return this.deps.targets.filter((t) => t.orgId === orgId).map((t) => t.host)
  }

  allows(orgId: OrgId, url: string): boolean {
    return this.target(orgId, url) !== undefined
  }

  /** The token for `url`, or `not_connected` when the deployment does not allow this org to send one there. */
  async resolve(orgId: OrgId, url: string): Promise<TokenResolution> {
    const target = this.target(orgId, url)
    if (!target) return { ok: false, reason: 'not_connected' }
    const cached = await this.tokenFor(target.audience)
    if (!cached) return { ok: false, reason: 'unreachable' }
    return { ok: true, accessToken: cached.token, expiresAt: cached.expiresAt, rotated: false }
  }

  /** Re-bind each provider whose token changed since this process last pushed it. */
  async sweep(): Promise<void> {
    if (this.deps.targets.length === 0) return
    for (const provider of await this.deps.providers.listAll()) {
      if (provider.auth !== 'google_id_token') continue
      try {
        const orgId = provider.orgId
        const resolved = await this.resolve(orgId, provider.url)
        if (!resolved.ok || this.pushed.get(provider.id) === resolved.accessToken) continue
        await this.deps.pushBinding(orgId, provider.id, provider.name)
        this.pushed.set(provider.id, resolved.accessToken)
      } catch (err) {
        this.deps.log?.warn({ providerId: provider.id, err }, 'mcp google id token: re-bind failed — skipped')
      }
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
    if (!flight) {
      flight = this.fetchToken(audience).finally(() => this.inFlight.delete(audience))
      this.inFlight.set(audience, flight)
    }
    const fresh = await flight
    if (fresh) return fresh
    // A metadata blip must not unbind a token that still works.
    return cached && cached.expiresAt.getTime() > now ? cached : null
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
      this.cache.set(audience, fresh)
      return fresh
    } catch (err) {
      // A parse error quotes its input, so only the message of our own errors is safe to log.
      const reason = err instanceof SyntaxError ? 'unreadable token' : err instanceof Error ? err.message : 'unknown'
      this.deps.log?.warn({ reason }, 'mcp google id token: fetch failed')
      return null
    }
  }
}

/** Google-token providers resolve from the Control Plane's identity; every other one from its OAuth grant. */
export function withGoogleIdTokens(
  oauth: McpTokenResolver,
  providers: Pick<McpProviderRepo, 'get'>,
  google: Pick<McpGoogleIdTokenService, 'resolve'>
): McpTokenResolver {
  return {
    resolve: async (orgId, providerId, opts) => {
      const provider = await providers.get(orgId, providerId)
      // `allowNetwork: false` guards third-party authorization servers; the metadata server is on this node.
      return provider?.auth === 'google_id_token'
        ? google.resolve(orgId, provider.url)
        : oauth.resolve(orgId, providerId, opts)
    }
  }
}
