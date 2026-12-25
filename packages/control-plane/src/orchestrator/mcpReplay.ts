/**
 * MCP binding replay to a (re)registering relay (centralized-tool-management.md §5.2).
 *
 * `rc/mcp-assign` bindings live in relay memory and are only BROADCAST at provider
 * mutation time — so a relay that connects or reconnects later holds nothing, yet the
 * daemon's relay roster can still pick it (`desiredMcpServers`), and requests through it
 * would 401. On every relay (re)register we replay the full persisted set to just that
 * relay — the exact analog of `HookService.replayTo` / `RelayIngressManager.replayTo`.
 *
 * The frame carries the upstream credential (headers) — NEVER logged. Per-provider
 * failures are swallowed + logged so one bad row can't starve the rest of the pool.
 */
import type {
  AgentMcpToolPolicyRepo,
  McpProviderRepo,
  McpProviderSecretStore,
  McpGrantRepo
} from '../persistence/ports.js'
import type { RelayChannel } from '../ws/relay-registry.js'
import { mcpBinding, mcpRcAssignFor } from './mcpProvider.js'
import { restrictedGrantsFor } from './mcpRestrictedGrants.js'
import { resolveUpstreamHeaders, type McpTokenResolver } from './mcpUpstreamHeaders.js'

export interface McpReplayDeps {
  providers: McpProviderRepo
  secrets: McpProviderSecretStore
  grants: McpGrantRepo
  /** Per-agent tool policies, so restricted grants replay with their tables; absent ⇒ none. */
  policies?: Pick<AgentMcpToolPolicyRepo, 'listForProvider'>
  /** OAuth token custody. Replay always resolves CACHED-ONLY — see below. */
  tokens?: McpTokenResolver
  log?: { warn(obj: object, msg: string): void }
}

/** Full replay of every provider's binding to ONE relay that just (re)registered. */
export async function replayMcpTo(
  ch: RelayChannel,
  deps: McpReplayDeps,
  withhold: (providerId: string) => void = () => {}
): Promise<void> {
  for (const p of await deps.providers.listAll()) {
    try {
      const keys = (await deps.grants.activeForProvider(p.orgId, p.id)).map((g) => g.key)
      if (keys.length === 0) continue // no active grant ⇒ nothing callable to bind
      // Cached-only: this replay is awaited inside relay registration, so a network
      // resolve here would couple relay convergence to third-party authorization servers.
      // A token that cannot be fetched now throws, so the relay keeps the binding it holds.
      const headers = await resolveUpstreamHeaders(deps, p, p.orgId, { allowNetwork: false, throwUnreachable: true })
      if (headers === null) continue // nothing callable to bind (never authorized, or swept)
      const restricted = await restrictedGrantsFor(p.orgId, p.id, deps)
      ch.send('rc/mcp-assign', mcpRcAssignFor(mcpBinding(p, headers, keys, restricted), ch.features))
    } catch (err) {
      deps.log?.warn({ providerId: p.id, err }, 'mcp replay: send failed — skipped')
      withhold(p.id)
    }
  }
}
