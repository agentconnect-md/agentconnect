/** The headers the relay injects for one provider: stored ones, or the CP's current bearer token. SECURITY: never log them. */
import type { McpHeader, McpProviderRecord, McpProviderSecretStore } from '../persistence/ports.js'
import type { OrgId } from '../domain/ids.js'
import type { TokenResolution } from '../mcp-oauth/token-service.js'

/** The token source for non-`headers` providers. Absent ⇒ they never bind. */
export interface McpTokenResolver {
  /** Takes the record being bound, never its id: a re-read could pair one server's url with another's token. */
  resolve(
    orgId: OrgId,
    provider: Pick<McpProviderRecord, 'id' | 'auth' | 'url'>,
    opts?: { allowNetwork?: boolean }
  ): Promise<TokenResolution>
}

export interface McpUpstreamHeaderDeps {
  secrets: McpProviderSecretStore
  tokens?: McpTokenResolver
}

export async function resolveUpstreamHeaders(
  deps: McpUpstreamHeaderDeps,
  provider: Pick<McpProviderRecord, 'id' | 'auth' | 'url'>,
  orgId: OrgId,
  // Relay replay passes `allowNetwork: false`: a third-party authorization server must not stall relay registration.
  // It also passes `throwUnreachable`, to tell a token it could not get from a provider with none.
  opts: { allowNetwork?: boolean; throwUnreachable?: boolean } = {}
): Promise<McpHeader[] | null> {
  if (provider.auth !== 'oauth2' && provider.auth !== 'google_id_token')
    return (await deps.secrets.get(orgId, provider.id)) ?? []
  if (deps.tokens === undefined) return null
  const resolved = await deps.tokens.resolve(orgId, provider, opts)
  if (!resolved.ok) {
    if (opts.throwUnreachable && resolved.reason === 'unreachable') throw new Error('upstream token unavailable')
    return null
  }
  return [{ name: 'Authorization', value: `Bearer ${resolved.accessToken}` }]
}
