'use client'

import useSWR from 'swr'
import { fetchMeetingRecording } from '@/lib/api'
import type { ArtifactDto } from '@/lib/artifact'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

/** Who asked for the notetaker of a meeting's notes, once known. */
export function useInvitedBy({ notesSource }: Pick<ArtifactDto, 'notesSource'>): string | undefined {
  const { activeOrg } = useOrgs()
  const meetingId =
    notesSource?.kind === 'meeting' && featureFlagEnabled('meetings') ? notesSource.meetingId : undefined
  const { data } = useSWR(
    meetingId ? consoleKeys.meetingRecording(activeOrg?.id, meetingId) : null,
    ([, orgId, , id]: readonly [string, string, string, string]) => fetchMeetingRecording(id, orgId),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  return data?.invitedBy ?? undefined
}
