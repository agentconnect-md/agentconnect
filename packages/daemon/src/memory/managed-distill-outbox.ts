// Managed distillation as a durable capture: a turn captured while its memory home is out of reach waits in the outbox and drains once the home is reachable again on the member holding the agent.
import type { CapturedTurn, EnqueueMemoryCapture, MemoryCaptureTargets } from './capture-outbox.js'

export const MANAGED_DISTILL_PLUGIN_ID = 'agentconnect.managed-distill'
const CONNECTION_PREFIX = 'managed-distill:'
const CONNECTION_REVISION = 1

export function managedDistillConnectionId(agentId: string): string {
  return `${CONNECTION_PREFIX}${agentId}`
}

/** The row for one deferred turn; the outbox bounds the texts and derives the operation id. */
export function managedDistillCapture(input: CapturedTurn & { agentId: string }): EnqueueMemoryCapture {
  return {
    ...input,
    connectionId: managedDistillConnectionId(input.agentId),
    connectionRevision: CONNECTION_REVISION,
    pluginId: MANAGED_DISTILL_PLUGIN_ID
  }
}

export interface ManagedDistillDeps {
  /** Agents whose deferred distillations this member may drain: held here, managed memory. */
  agentIds(): readonly string[]
  /** Whether the agent's memory home is reachable right now: this disk always, a sandbox volume while the pod is bound, a `control-plane` tree while the CP is READY with the feature and no migration copy pending. */
  reachable(agentId: string): boolean
  /** Run the distillation for one turn against the live tree; throws when it cannot. */
  distill(agentId: string, turn: CapturedTurn): Promise<void>
}

/** The targets the outbox pumps: one connection per agent this member holds. */
export function managedDistillTargets(deps: ManagedDistillDeps): MemoryCaptureTargets {
  return {
    connectionIds: () => deps.agentIds().map(managedDistillConnectionId),
    captureFor: (connectionId) => {
      const agentId = connectionId.slice(CONNECTION_PREFIX.length)
      return deps.reachable(agentId) ? (turn) => deps.distill(agentId, turn) : undefined
    }
  }
}
