// The deployment's meeting service and the organization's Google Meeting switch (google-meeting-service.md §14).
import useSWR from 'swr'
import { fetchMeetingIntegration } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

/** Whether the deployment has a meeting service; fixed for the page lifetime, like feature flags. */
export function meetingServiceEnabled(): boolean {
  const raw = typeof window === 'undefined' ? process.env.MEETING_SERVICE : window.__AC_ENV?.MEETING_SERVICE
  return raw === 'true'
}

/** The organization's switch; never fetched on a deployment without a meeting service. */
export function useMeetingIntegration() {
  const { activeOrg } = useOrgs()
  return useSWR(meetingServiceEnabled() ? consoleKeys.meetingIntegration(activeOrg?.id) : null, ([, orgId]) =>
    fetchMeetingIntegration(orgId)
  )
}
