import type { AgentMemoryBinding, MemoryEntry } from '@agentconnect.md/protocol'
import type { RuntimeDef } from '../../config/config-schema.js'
import type { ToolDescriptor } from '../../tool-schema/descriptor.js'
import { MEMORY_TOOLS } from '../tools.js'
import type { MemoryWriteSource } from '../store.js'
import type { MemoryTextCheck } from '../organization-files.js'
import type { MemoryHomePorts } from '../home.js'
import {
  type MemoryAdminSurface,
  type MemoryExtractor,
  type MemoryProvider,
  type MemoryProviderKind,
  type MemoryNeighborsResult,
  type MemoryReadResult,
  type MemoryScope,
  type MemoryWriteGuard,
  type MemoryWriteResult,
  type TurnRecord,
  type MemoryStandingIndex
} from '../types.js'
import { ManagedMemoryProvider } from './managed.js'
import { NativeMemoryProvider } from './native.js'
import { NoMemoryProvider } from './none.js'

/** The daemon-side resolvers the dispatcher routes on. */
export interface MemoryProviderDeps {
  /** The ports over the agent's MANAGED memory home — the daemon's one placement decision. */
  memoryHomePortsFor: (agentId: string) => MemoryHomePorts | undefined
  providerKindFor: (agentId: string) => MemoryProviderKind
  autoDistillFor?: (agentId: string) => boolean
  extract?: MemoryExtractor
  /** The organization record of an assistant-mode agent whose Control Plane keeps it (assistant-mode.md §5.16). */
  organizationRecordFor?: (agentId: string) => import('../organization-record.js').OrganizationRecordPort | undefined
}

/**
 * `DispatchingMemoryProvider` — the daemon's single `MemoryProvider`. Routes every
 * scope-bearing call to the agent's configured concrete provider (managed | native),
 * built lazily and cached (both are stateless facades over the resolvers). `external`
 * throws `MemoryProviderUnavailableError` when first needed.
 *
 * `runtimeEnv` is NOT the dispatch path (it has no scope); it throws here to make the
 * misuse obvious — the spawn path uses `memoryProviderFor` directly.
 */
export class DispatchingMemoryProvider implements MemoryProvider {
  readonly kind = 'managed' as const // nominal; real kind is per-agent

  private managed: ManagedMemoryProvider
  private native: NativeMemoryProvider
  private none: NoMemoryProvider

  private readonly providerKindFor: (agentId: string) => MemoryProviderKind

  constructor(deps: MemoryProviderDeps) {
    this.providerKindFor = deps.providerKindFor
    this.managed = new ManagedMemoryProvider(
      deps.memoryHomePortsFor,
      deps.autoDistillFor ?? (() => false),
      deps.extract,
      deps.organizationRecordFor
    )
    this.native = new NativeMemoryProvider()
    this.none = new NoMemoryProvider()
  }

  private forKind(kind: MemoryProviderKind): MemoryProvider {
    if (kind === 'managed') return this.managed
    return kind === 'native' ? this.native : this.none
  }

  private forAgent(agentId: string): MemoryProvider {
    return this.forKind(this.providerKindFor(agentId))
  }

  runtimeEnv(_runtime: RuntimeDef): Record<string, string> {
    throw new Error('DispatchingMemoryProvider.runtimeEnv must not be called — use memoryProviderFor at spawn')
  }

  async entryView(
    scope: MemoryScope,
    writeSource?: MemoryWriteSource,
    check?: MemoryTextCheck,
    guard?: MemoryWriteGuard
  ) {
    const provider = scope.root ? this.managed : this.forAgent(scope.agentId)
    return (await provider.entryView?.(scope, writeSource, check, guard)) ?? null
  }

  ensure(scope: MemoryScope, agentName: string): Promise<void> {
    return this.forAgent(scope.agentId).ensure(scope, agentName)
  }
  standingContextAtSessionStart(scope: MemoryScope): Promise<MemoryStandingIndex> {
    return this.forAgent(scope.agentId).standingContextAtSessionStart(scope)
  }
  recordTurn(scope: MemoryScope, turn: TurnRecord): Promise<void> {
    return this.forAgent(scope.agentId).recordTurn(scope, turn)
  }
  /** Post-delivery work is routed through the binding captured at turn start, so a concurrent provider switch can never retarget an old turn. */
  recordTurnForBinding(scope: MemoryScope, turn: TurnRecord, binding: AgentMemoryBinding | undefined): Promise<void> {
    return this.forKind(binding?.provider ?? 'managed').recordTurn(scope, turn)
  }
  list(scope: MemoryScope): Promise<MemoryEntry[]> {
    return this.forAgent(scope.agentId).list(scope)
  }
  read(scope: MemoryScope, path: string): Promise<MemoryReadResult> {
    return this.forAgent(scope.agentId).read(scope, path)
  }

  /** Delegate the memory graph too — without this the tool layer only ever sees the
   *  dispatcher, so `readMemory` would silently never return links or backlinks. */
  async neighbors(scope: MemoryScope, path: string): Promise<MemoryNeighborsResult> {
    const provider = this.forAgent(scope.agentId)
    return (await provider.neighbors?.(scope, path)) ?? { links: [], backlinks: [] }
  }
  write(
    scope: MemoryScope,
    path: string,
    content: string,
    ifMatch?: string,
    source?: MemoryWriteSource
  ): Promise<MemoryWriteResult> {
    return this.forAgent(scope.agentId).write(scope, path, content, ifMatch, source)
  }

  /** The memory tools to inject for a specific agent (the daemon calls this in
   *  `mcpServersFor` — native contributes none). Scope-carrying, unlike the
   *  interface's scopeless `tools()`. */
  toolsForAgent(agentId: string): ToolDescriptor[] {
    return this.forAgent(agentId).toolsForAgent(agentId)
  }

  adminSurfaceForAgent(agentId: string): MemoryAdminSurface {
    return this.forAgent(agentId).adminSurface()
  }

  adminSurface(): null {
    // A dispatcher has no implicit agent scope; callers that know the agent use adminSurfaceForAgent().
    return null
  }

  /** Interface `tools()` has no scope; the daemon uses `toolsForAgent`. Return the
   *  managed set as a safe default (never the live injection path). */
  tools(): ToolDescriptor[] {
    return MEMORY_TOOLS
  }
}
