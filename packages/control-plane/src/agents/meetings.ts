// The Google Meeting integration as the agent spec ships it (google-meeting-service.md §8.1), and the refusals its routes share.
import { MEETING_DISPLAY_NAME_MAX, type AgentMeetingsSpec } from '@agentconnect.md/protocol'
import { featureNotIncluded, OrgFeature } from '../registry/orgFeatures.js'

/** The deployment has no meeting service, or its switch is off. */
export const MEETINGS_NOT_ENABLED = 'MEETINGS_NOT_ENABLED'
/** The plan leaves meetings out (org-session-policy.md, Features): what adding the integration or a console join answers. */
export const MEETINGS_NOT_INCLUDED = featureNotIncluded(
  OrgFeature.Meetings,
  "this organization's plan does not include meetings"
)

/** The agent's name as a meeting display name: one line, at most the contract's length. */
export function meetingDisplayNameOf(name: string): string {
  let text = name.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
  while (text.length > MEETING_DISPLAY_NAME_MAX) text = Array.from(text).slice(0, -1).join('').trimEnd()
  return text.length > 0 ? text : 'Agent'
}

/** The spec's meetings: null unless the agent has the integration. */
export function agentMeetingsSpecOf(
  integration: boolean,
  agent: { name: string; displayName: string | null }
): AgentMeetingsSpec | null {
  if (!integration) return null
  // The service picks where a bot joins; the placeholders keep the wire's required fields for daemons that still parse them.
  return {
    location: { kind: 'daemon' },
    displayName: meetingDisplayNameOf(agent.displayName ?? agent.name),
    notes: true
  }
}
