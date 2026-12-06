'use client'

// What the viewer can see now, for the navigation entries that show only once they hold something (notes.md §7.1).
import { useMemo } from 'react'
import useSWR from 'swr'
import { listNotes } from '@/lib/api'
import { artifactsContentDomain } from '@/lib/artifact'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import type { NavHolds } from './nav'

/** One row of the notes list answers it; unknown or unreadable counts as none. */
export function useNavHolds(): NavHolds {
  const { activeOrg } = useOrgs()
  const { data } = useSWR(
    artifactsContentDomain() === undefined ? null : consoleKeys.orgNotesAny(activeOrg?.id),
    async ([, orgId]: readonly [string, string, string]) => (await listNotes({}, { orgId, limit: 1 })).notes.length > 0,
    { shouldRetryOnError: false, focusThrottleInterval: 60_000 }
  )
  return useMemo(() => ({ notes: data === true }), [data])
}
