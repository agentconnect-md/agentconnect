// Provider tool catalogs, fetched by a capable relay with its own binding and stored as snapshots (mcp-tool-permissions.md §4).
import {
  MCP_TOOL_POLICY_V1_FEATURE,
  type McpCatalogFailure,
  type McpServerIcon,
  type RcMcpCatalogOk
} from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import { advertises } from '../domain/daemon-features.js'
import type { McpToolCatalogRecord, McpToolCatalogRepo } from '../persistence/ports.js'
import { RequestTimeout } from '../ws/correlator.js'
import type { RelayChannel } from '../ws/relay-registry.js'

/** Why the last fetch failed: the relay's closed codes plus the CP's own two. */
export type McpCatalogFailureCode = McpCatalogFailure | 'relay_unavailable' | 'relay_timeout'

export interface McpToolCatalogDeps {
  relays: { all(): RelayChannel[] }
  catalogs: McpToolCatalogRepo
  clock: Pick<Clock, 'now'>
  log?: { warn: (obj: Record<string, unknown>, message: string) => void }
  /** Store or remove the server's own icon after a successful fetch (§4.1); absent without an icon store. */
  serverIcon?: (orgId: OrgId, providerId: string, icons: readonly McpServerIcon[]) => Promise<void>
}

export class McpToolCatalogService {
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly scheduled = new Set<Promise<void>>()

  constructor(private readonly deps: McpToolCatalogDeps) {}

  get(orgId: OrgId, providerId: string): Promise<McpToolCatalogRecord | null> {
    return this.deps.catalogs.get(orgId, providerId)
  }

  /** Fetch now and return the stored row; a failure keeps the previous tools and records its code. */
  refresh(orgId: OrgId, providerId: string): Promise<McpToolCatalogRecord | null> {
    const fetched = this.serialize(providerId, async () => {
      const icons = await this.fetchOnce(orgId, providerId)
      return { row: await this.deps.catalogs.get(orgId, providerId), icons }
    })
    // The icon syncs after the caller is answered, so a slow icon host never holds the tool list (§4.1).
    this.syncIcon(
      orgId,
      providerId,
      fetched.then(
        (r) => r.icons,
        () => undefined
      )
    )
    return fetched.then((r) => r.row)
  }

  /** Refresh without blocking the caller, after a provider's binding changed; a new address drops the old icon first. */
  schedule(orgId: OrgId, providerId: string, opts: { newAddress?: boolean } = {}): void {
    if (opts.newAddress) this.syncIcon(orgId, providerId, Promise.resolve([]))
    this.track(
      this.refresh(orgId, providerId).then(
        () => undefined,
        (err: unknown) => this.deps.log?.warn({ err, providerId }, 'mcp tool catalog: scheduled refresh failed')
      )
    )
  }

  /** Resolve once every scheduled refresh and icon sync has finished (tests, shutdown). */
  async settle(): Promise<void> {
    while (this.scheduled.size > 0) await Promise.allSettled([...this.scheduled])
  }

  // Resolves to the server's icons on success: undefined after a failure or from a relay that predates icons.
  private async fetchOnce(orgId: OrgId, providerId: string): Promise<readonly McpServerIcon[] | undefined> {
    const relay = this.deps.relays
      .all()
      .find((ch) => ch.request && advertises(ch.features, [MCP_TOOL_POLICY_V1_FEATURE]))
    if (!relay?.request) {
      await this.fail(orgId, providerId, 'relay_unavailable')
      return undefined
    }
    let reply: RcMcpCatalogOk
    try {
      reply = await relay.request('rc/mcp-catalog', { providerId })
    } catch (err) {
      // The relay's error text is never logged or stored: only the closed code leaves this function.
      await this.fail(
        orgId,
        providerId,
        err instanceof RequestTimeout ? 'relay_timeout' : 'relay_unavailable',
        relay.relayId
      )
      return undefined
    }
    if (!reply.tools) {
      await this.fail(orgId, providerId, reply.failure ?? 'invalid_response', relay.relayId)
      return undefined
    }
    await this.deps.catalogs.put(orgId, providerId, {
      tools: reply.tools,
      fetchedAt: new Date(this.deps.clock.now()),
      failure: null
    })
    return reply.icons
  }

  // Queued behind the fetch it follows and ahead of any later one; a failure never fails the catalog.
  private syncIcon(orgId: OrgId, providerId: string, icons: Promise<readonly McpServerIcon[] | undefined>): void {
    const sync = this.deps.serverIcon
    if (!sync) return
    this.track(
      this.serialize(providerId, async () => {
        const list = await icons
        // No list means the relay could not read the server's icons, so the stored one is kept, not removed.
        if (list) await sync(orgId, providerId, list)
      }).catch((err: unknown) => this.deps.log?.warn({ err, providerId }, 'mcp server icon: sync failed'))
    )
  }

  private track(run: Promise<void>): void {
    this.scheduled.add(run)
    void run.finally(() => this.scheduled.delete(run))
  }

  private async fail(orgId: OrgId, providerId: string, failure: McpCatalogFailureCode, relayId?: string) {
    this.deps.log?.warn({ providerId, failure, ...(relayId ? { relayId } : {}) }, 'mcp tool catalog: fetch failed')
    await this.deps.catalogs.recordFailure(orgId, providerId, failure)
  }

  /** One refresh per provider at a time, so an older fetch never overwrites a newer one. */
  private serialize<T>(providerId: string, run: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(providerId) ?? Promise.resolve()
    const result = prev.then(run, run)
    const settled = result.then(
      () => undefined,
      () => undefined
    )
    this.chains.set(providerId, settled)
    void settled.finally(() => {
      if (this.chains.get(providerId) === settled) this.chains.delete(providerId)
    })
    return result
  }
}
