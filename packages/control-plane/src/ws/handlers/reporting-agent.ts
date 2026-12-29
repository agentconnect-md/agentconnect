import { PLACEMENT_ONLY } from '../../orchestrator/placementResolver.js'
import type { AgentId, DaemonId, OrgId } from '../../domain/ids.js'
import type { AgentRecord } from '../../persistence/ports.js'
import type { DaemonWsDeps } from '../deps.js'

/** Run one daemon write for an agent only while the reporting daemon serves it (its placement or a held duty), under the mutation lease and with the agent read fenced on the frame's org (M4). */
export async function runForReportingAgent(
  orgId: OrgId,
  agentId: AgentId,
  daemonId: DaemonId,
  deps: Pick<DaemonWsDeps, 'agent' | 'agentMutations' | 'placementResolver'>,
  // The write is handed the Control Plane's own record of the agent, for a report that takes its organization from it.
  write: (agent: AgentRecord) => Promise<void>
): Promise<boolean> {
  const release = deps.agentMutations.tryBeginMutation(agentId)
  if (!release) return false
  try {
    const agent = await deps.agent.get(orgId, agentId)
    if (!agent || !(await (deps.placementResolver ?? PLACEMENT_ONLY).mayAct(agent, daemonId))) return false
    await write(agent)
    return true
  } finally {
    release()
  }
}
