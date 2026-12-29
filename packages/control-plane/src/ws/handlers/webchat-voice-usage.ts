// `usage/webchat-voice` (D→C EVT): one agent's dictation calls and billed seconds for a UTC day, added once per report id (webchat-voice-input.md §5.2).
import { isFrame } from '@agentconnect.md/protocol'
import { AgentId, DaemonId } from '../../domain/ids.js'
import { frameOrgId } from './frame-org.js'
import type { Handler } from './index.js'
import { runForReportingAgent } from './reporting-agent.js'

export const handleWebchatVoiceUsage: Handler = async (frame, conn, deps) => {
  if (!isFrame('usage/webchat-voice')(frame)) return
  const store = deps.webchatVoiceUsage
  const orgId = frameOrgId(frame, conn)
  if (!store || !orgId) return
  const { reportId, agentId, day, calls, billedSeconds } = frame.payload
  // Only the daemon serving the agent may count for it, and the count goes to the organization of the agent's own record: a daemon's word for an organization is never taken.
  await runForReportingAgent(orgId, AgentId(agentId), DaemonId(conn.daemonId), deps, async (agent) => {
    await store.add({ reportId, orgId: agent.orgId, day, calls, billedSeconds }, new Date(deps.clock.now()))
  })
}
