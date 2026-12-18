// The deployment's meeting service and an agent's Google Meeting integration (google-meeting-service.md §14).
import useSWR from 'swr'
import { fetchAgentMeetingIntegration } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

/** The picker key of the Google Meeting integration, a workflow integration of an agent. */
export const GOOGLE_MEETING = 'google-meeting'

/** Adding Google Meeting to an agent answers 409 with this code until the notice is confirmed. */
export const MEETING_NOTICE_REQUIRED = 'MEETING_NOTICE_REQUIRED'

/** Whether the deployment has a meeting service; fixed for the page lifetime, like feature flags. */
export function meetingServiceEnabled(): boolean {
  const raw = typeof window === 'undefined' ? process.env.MEETING_SERVICE : window.__AC_ENV?.MEETING_SERVICE
  return raw === 'true'
}

/** The agent's integration; never fetched on a deployment without a meeting service. */
export function useAgentMeetingIntegration(agentId: string | null | undefined) {
  const { activeOrg } = useOrgs()
  return useSWR(
    meetingServiceEnabled() ? consoleKeys.agentMeetingIntegration(activeOrg?.id, agentId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchAgentMeetingIntegration(id, orgId)
  )
}
