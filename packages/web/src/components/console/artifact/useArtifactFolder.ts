'use client'

// One folder's read (artifacts.md §15), for its path, actions and place; the Artifacts page and an artifact's header share its cache.
import useSWR from 'swr'
import { ApiError, getArtifactFolder } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'

export function useArtifactFolder(folderId: string | null) {
  const { activeOrg } = useOrgs()
  return useSWR(
    folderId ? consoleKeys.artifactFolder(activeOrg?.id, folderId) : null,
    ([, , , id]) => getArtifactFolder(id),
    {
      revalidateOnFocus: false,
      shouldRetryOnError: (err) => !(err instanceof ApiError && [403, 404, 409].includes(err.status))
    }
  )
}
