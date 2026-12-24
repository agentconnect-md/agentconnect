/** The headers the relay injects for one provider: stored ones, or the CP's current bearer token. SECURITY: never log them. */
import type { McpHeader, McpProviderRecord, McpProviderSecretStore } from '../persistence/ports.js'
import type { OrgId } from '../domain/ids.js'
import type { TokenResolution } from '../mcp-oauth/token-service.js'

/** The token source for non-`headers` providers. Absent ⇒ they never bind. */
export interface McpTokenResolver {
  resolve(orgId: OrgId, providerId: string, opts?: { allowNetwork?: boolean }): Promise<TokenResolution>
}

export interface McpUpstreamHeaderDeps {
  secrets: McpProviderSecretStore
  tokens?: McpTokenResolver
}

export async function resolveUpstreamHeaders(
  deps: McpUpstreamHeaderDeps,
  provider: Pick<McpProviderRecord, 'id' | 'auth'>,
  orgId: OrgId,
  // Relay replay passes `allowNetwork: false`: a third-party authorization server must not stall relay registration.
  opts: { allowNetwork?: boolean } = {}
): Promise<McpHeader[] | null> {
  if (provider.auth !== 'oauth2' && provider.auth !== 'google_id_token')
    return (await deps.secrets.get(orgId, provider.id)) ?? []
  if (deps.tokens === undefined) return null
  const resolved = await deps.tokens.resolve(orgId, provider.id, opts)
  if (!resolved.ok) return null
  return [{ name: 'Authorization', value: `Bearer ${resolved.accessToken}` }]
}
