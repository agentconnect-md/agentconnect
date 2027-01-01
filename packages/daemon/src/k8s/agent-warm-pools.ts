import { z } from 'zod'

/** Which warm pool each agent's sandboxes are claimed from; an unassigned agent uses the shared one. */
export interface AgentWarmPools {
  poolFor(agentId: string): string
  /** Throws when a claim's pool is not the agent's: a pod keeps the service account of the pool that made it. */
  assertClaimPool(agentId: string, claimPool: string | undefined, claimName: string): void
}

/** Operator-owned JSON, `{"<warm pool>": ["<agent id>"]}`; an empty list keeps a pool dedicated after its last agent leaves. */
export const K8S_AGENT_WARM_POOLS_ENV = 'AC_K8S_AGENT_WARM_POOLS'

export type DedicatedWarmPools = Record<string, string[]>

const DedicatedWarmPoolsSchema = z.record(
  z.string().regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/),
  z.array(z.string().uuid().toLowerCase())
)

/** Parse the setting, refusing to start on anything malformed rather than running an agent under the wrong identity. */
export function parseDedicatedWarmPools(raw: string | undefined): DedicatedWarmPools | undefined {
  if (!raw?.trim()) return undefined
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new Error(`${K8S_AGENT_WARM_POOLS_ENV} is not valid JSON`)
  }
  const parsed = DedicatedWarmPoolsSchema.safeParse(json)
  if (!parsed.success) {
    throw new Error(`${K8S_AGENT_WARM_POOLS_ENV} must map warm pool names to lists of agent ids`)
  }
  return parsed.data
}

export function agentWarmPools(sharedPool: string, dedicated: DedicatedWarmPools = {}): AgentWarmPools {
  const assigned = new Map<string, string>()
  const dedicatedPools = new Set(Object.keys(dedicated))
  if (dedicatedPools.has(sharedPool)) throw new Error(`the shared warm pool ${sharedPool} cannot also be dedicated`)
  for (const [pool, agentIds] of Object.entries(dedicated)) {
    for (const agentId of agentIds) {
      const other = assigned.get(agentId)
      if (other && other !== pool) throw new Error(`agent ${agentId} is assigned to warm pools ${other} and ${pool}`)
      assigned.set(agentId, pool)
    }
  }
  const poolFor = (agentId: string): string => assigned.get(agentId) ?? sharedPool
  return {
    poolFor,
    assertClaimPool(agentId, claimPool, claimName) {
      const expected = poolFor(agentId)
      if (claimPool === expected) return
      // Neither side dedicated is a renamed shared pool, whose existing sandboxes stay usable.
      if (!dedicatedPools.has(expected) && !(claimPool && dedicatedPools.has(claimPool))) return
      throw new Error(
        `sandbox claim ${claimName} came from warm pool ${claimPool ?? '(unknown)'}, but agent ${agentId} is assigned to ` +
          `${expected} — an operator must delete the claim, and its workspace, before the agent can run`
      )
    }
  }
}
