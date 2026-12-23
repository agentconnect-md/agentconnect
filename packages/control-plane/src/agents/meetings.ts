// The agent's Meetings setting (meeting-notetaker.md §8): the acknowledgement rule, the stored read and the spec projection.
import {
  AgentMeetingsSetting,
  MEETING_DISPLAY_NAME_MAX,
  type AgentMeetingsSpec,
  type MeetingAcknowledgement
} from '@agentconnect.md/protocol'
import { featureNotIncluded, OrgFeature } from '../registry/orgFeatures.js'

/** The switch is off: the setting is refused and nothing of it is shown. */
export const MEETINGS_NOT_ENABLED = 'MEETINGS_NOT_ENABLED'
/** Turning Meetings on the first time takes the one-time notice, confirmed with `acknowledge: true`. */
export const MEETINGS_NOTICE_REQUIRED = 'MEETINGS_NOTICE_REQUIRED'

/** The plan leaves meetings out (org-session-policy.md, Features): what adding the integration or a console join answers. */
export const MEETINGS_NOT_INCLUDED = featureNotIncluded(
  OrgFeature.Meetings,
  "this organization's plan does not include meetings"
)

export class MeetingsNoticeRequired extends Error {
  readonly code = MEETINGS_NOTICE_REQUIRED
  constructor() {
    super('turning Meetings on needs the one-time notice confirmed: send acknowledge: true')
    this.name = 'MeetingsNoticeRequired'
  }
}

/** A stored setting that no longer parses reads as none, so a read never fails on it. */
export function meetingsSettingOf(value: unknown): AgentMeetingsSetting | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = AgentMeetingsSetting.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export type MeetingsChange = { kind: 'store'; setting: AgentMeetingsSetting } | { kind: 'clear' } | { kind: 'refused' }

/** The stored setting after a write, judged against the locked stored one; the acknowledgement is write-once and never the client's. */
export function resolveMeetingsSetting(
  stored: AgentMeetingsSetting | undefined,
  incoming: AgentMeetingsSetting | null,
  acknowledgement: MeetingAcknowledgement | undefined
): MeetingsChange {
  const kept = stored?.acknowledged
  if (incoming === null) {
    return kept
      ? { kind: 'store', setting: { enabled: false, location: null, notes: true, acknowledged: kept } }
      : { kind: 'clear' }
  }
  const { acknowledged: _ignored, ...rest } = incoming
  const acknowledged = kept ?? (incoming.enabled ? acknowledgement : undefined)
  if (incoming.enabled && !acknowledged) return { kind: 'refused' }
  return { kind: 'store', setting: { ...rest, ...(acknowledged ? { acknowledged } : {}) } }
}

/** The agent's name as a meeting display name: one line, at most the contract's length. */
export function meetingDisplayNameOf(name: string): string {
  let text = name.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
  while (text.length > MEETING_DISPLAY_NAME_MAX) text = Array.from(text).slice(0, -1).join('').trimEnd()
  return text.length > 0 ? text : 'Agent'
}

/** The spec's meetings: with a meeting service, whether the agent has the integration; else the first build's enabled setting with a location. */
export function agentMeetingsSpecOf(
  enabled: boolean,
  setting: AgentMeetingsSetting | undefined,
  agent: { name: string; displayName: string | null },
  // Set only where a meeting service is configured: whether the agent has the Google Meeting integration (google-meeting-service.md §8.1).
  integration?: boolean
): AgentMeetingsSpec | null {
  if (!enabled) return null
  if (integration !== undefined) {
    if (!integration) return null
    // The service picks where a bot joins; the placeholder keeps the wire's required field for daemons that still parse it.
    return {
      location: { kind: 'daemon' },
      displayName: meetingDisplayNameOf(agent.displayName ?? agent.name),
      notes: true
    }
  }
  if (!setting?.enabled || !setting.location) return null
  return {
    // The service picks where a bot joins; the placeholder keeps the wire's required field for daemons that still parse it.
    location: setting.location ?? { kind: 'daemon' },
    displayName: setting.displayName ?? meetingDisplayNameOf(agent.displayName ?? agent.name),
    notes: setting.notes
  }
}
