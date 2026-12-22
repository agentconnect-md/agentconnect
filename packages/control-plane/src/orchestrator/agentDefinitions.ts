/** Which MCP proxy defs a set of agents needs, keyed on agents and never on a daemon, so a duty holder's install bundle and its reconnect snapshot agree. Every output carries a plaintext grant key: never log it. */
import {
  MCP_AGENT_DEFS_V1_FEATURE,
  RESERVED_MCP_SERVER_NAME,
  type McpServerSpec,
  type RelayRosterEntry
} from '@agentconnect.md/protocol'
import type {
  AgentMcpToolPolicyRepo,
  AgentRecord,
  McpGrantRepo,
  McpProviderRepo,
  McpToolCatalogRepo
} from '../persistence/ports.js'
import { OrgId } from '../domain/ids.js'
import { currentMcpGrant, mcpAgentDef, mcpProxyDef, relayProxyBase } from './mcpProvider.js'
import { grantCustodyFor, type McpAgentGrantMinter } from './mcpAgentGrants.js'

/** Minimal relay-roster view both projectors pick a proxy base from. */
export interface RelayRosterView {
  entries(): Promise<RelayRosterEntry[]>
}

/** All a projector reads off an agent — its id and the enable-list. */
export type AgentDefinitionRef = Pick<AgentRecord, 'id' | 'orgId' | 'mcpServers'>

/** MCP-proxy projection inputs (centralized-tool-management.md §7). */
export interface McpDefinitionDeps {
  providers: McpProviderRepo
  grants: McpGrantRepo
  relayRoster: RelayRosterView
  /** PUBLIC_RELAY_URL, whose path prefix the proxy URL keeps; absent ⇒ the dial URL's origin. */
  publicRelayUrl?: string | undefined
  /** Per-agent tool policies (mcp-tool-permissions.md §5.4); absent ⇒ every agent has Full access. */
  policies?: Pick<AgentMcpToolPolicyRepo, 'listForOrg'>
  /** Catalog snapshots, for the Blocked names a definition lists; absent ⇒ none. */
  catalogs?: Pick<McpToolCatalogRepo, 'get'>
  /** Mints a restricted agent's missing grant of the receiving daemon's custody (§5.6); absent ⇒ such an agent gets no definition. */
  mintAgentGrant?: McpAgentGrantMinter
}

/** The features for a bundle no daemon receives as projected; it mints nothing, and a bundle that is sent is projected for its peer instead. */
export const MCP_DEFS_ANY_PEER: readonly string[] = [MCP_AGENT_DEFS_V1_FEATURE]

/** The definitions one daemon may receive: agent-scoped ones only where it advertises `mcp-agent-defs-v1` (§8). */
export function mcpDefsForPeer(
  specs: readonly McpServerSpec[],
  features: readonly string[] | undefined
): McpServerSpec[] {
  return features?.includes(MCP_AGENT_DEFS_V1_FEATURE) ? [...specs] : specs.filter((spec) => spec.agentId === undefined)
}

export interface DefinitionLog {
  warn(obj: object, msg: string): void
}

/** orgId → the referenced names/ids in that org. Grouping by org is what stops a
 *  provider name shared across two orgs from bleeding between them. */
function groupByOrg(refs: Iterable<readonly [string, string]>): Map<string, Set<string>> {
  const byOrg = new Map<string, Set<string>>()
  for (const [orgId, value] of refs) {
    const bucket = byOrg.get(orgId) ?? new Set<string>()
    bucket.add(value)
    byOrg.set(orgId, bucket)
  }
  return byOrg
}

/** The relay-proxied MCP defs these agents enable, for a daemon advertising `features`: shared for unrestricted agents, agent-scoped for restricted ones where it reads them (mcp-tool-permissions.md §5.4, §8); none without a live relay. */
export async function mcpDefsForAgents(
  agents: readonly AgentDefinitionRef[],
  deps: McpDefinitionDeps | undefined,
  features: readonly string[] | undefined,
  log?: DefinitionLog,
  logCtx: object = {}
): Promise<McpServerSpec[]> {
  if (!deps) return []
  const enabling = agents.filter((agent) => agent.mcpServers.some((name) => name !== RESERVED_MCP_SERVER_NAME))
  const wanted = groupByOrg(
    enabling.flatMap((agent) =>
      agent.mcpServers.filter((name) => name !== RESERVED_MCP_SERVER_NAME).map((name) => [agent.orgId, name] as const)
    )
  )
  if (wanted.size === 0) return []
  const relay = (await deps.relayRoster.entries())[0]
  if (!relay) {
    log?.warn(logCtx, 'MCP providers enabled but no live relay — skipping MCP defs')
    return []
  }
  const relayBaseUrl = relayProxyBase(relay.url, deps.publicRelayUrl)
  const agentDefs = features?.includes(MCP_AGENT_DEFS_V1_FEATURE) === true
  const specs: McpServerSpec[] = []
  for (const [orgId, names] of wanted) {
    const providers = (await deps.providers.listForOrg(OrgId(orgId))).filter((provider) => names.has(provider.name))
    const policies = (await deps.policies?.listForOrg(OrgId(orgId))) ?? []
    for (const provider of providers) {
      const enablers = enabling.filter((agent) => agent.orgId === orgId && agent.mcpServers.includes(provider.name))
      const policyOf = new Map(
        policies.filter((policy) => policy.mcpProviderId === provider.id).map((policy) => [policy.agentId, policy])
      )
      // The NEWEST active grant, through the one shared selector: a bundle projected inside a rotation's overlap must never carry the retiring one.
      if (enablers.some((agent) => !policyOf.has(agent.id))) {
        const grant = currentMcpGrant(await deps.grants.activeForProvider(provider.orgId, provider.id))
        if (grant) specs.push(mcpProxyDef(provider, grant, relayBaseUrl))
      }
      // A restricted agent never receives the shared definition; a daemon that cannot layer its own gets neither.
      const restricted = agentDefs ? enablers.filter((agent) => policyOf.has(agent.id)) : []
      if (restricted.length === 0) continue
      const catalog = (await deps.catalogs?.get(OrgId(orgId), provider.id))?.tools ?? []
      // The receiving daemon's custody picks the grant; a missing one is minted only for a real peer (§5.6).
      const custody = grantCustodyFor(features)
      const mint = features === MCP_DEFS_ANY_PEER ? undefined : deps.mintAgentGrant
      for (const agent of restricted) {
        const active = await deps.grants.activeForAgent(OrgId(orgId), provider.id, agent.id)
        const grant =
          currentMcpGrant(active.filter((g) => g.custody === custody)) ?? (await mint?.(provider, agent.id, custody))
        if (grant) specs.push(mcpAgentDef(provider, grant, relayBaseUrl, agent.id, policyOf.get(agent.id)!, catalog))
      }
    }
  }
  return specs
}
