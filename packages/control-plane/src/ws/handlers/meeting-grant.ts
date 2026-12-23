// `meeting/grant`: a daemon asks for a meeting service token for one session's calls (google-meeting-service.md §9.1).
import { isFrame, type MeetingGrantResult } from '@agentconnect.md/protocol'
import type { Handler } from './index.js'
import { frameOrgId } from './frame-org.js'
import { servedAgent } from './computer-lease.js'
import { AgentId } from '../../domain/ids.js'
import { meetingGrantRefusal } from '../../meeting-service/grants.js'

export const handleMeetingGrant: Handler = async (frame, conn, deps) => {
  if (!isFrame('meeting/grant')(frame)) return
  const orgId = frameOrgId(frame, conn)
  if (!orgId) {
    conn.sendError(frame.id, 'SCOPE_DENIED', 'meeting grants need an organization', false)
    return
  }
  const p = frame.payload
  const reply = (result: MeetingGrantResult) => conn.replyTo(frame, 'meeting/grant/result', result)
  const grants = deps.meetingGrants
  if (!grants) {
    reply(meetingGrantRefusal('not_enabled', 'Google Meeting is not enabled on this deployment'))
    return
  }
  try {
    // The owner rule rests on the session this daemon names, so only a daemon serving the agent gets an answer.
    const agent = await servedAgent(orgId, p.agentId, conn, deps)
    if (!agent) {
      const exists = await deps.agent.get(orgId, AgentId(p.agentId))
      reply(
        exists
          ? meetingGrantRefusal('unavailable', 'this daemon does not serve the agent')
          : meetingGrantRefusal('not_enabled', 'the agent no longer exists')
      )
      return
    }
    // The reply carries a bearer token and is never logged.
    reply(await grants.grant(orgId, agent, conn.daemonId, p, deps.connReg.get(conn.daemonId)?.capabilities?.features))
  } catch (err) {
    deps.log.error({ err, agentId: p.agentId, sessionId: p.sessionId, scope: p.scope }, 'meeting/grant failed')
    reply(meetingGrantRefusal('unavailable', 'the Control Plane could not decide; try again shortly'))
  }
}
