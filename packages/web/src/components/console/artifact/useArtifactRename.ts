'use client'

// Renaming an artifact in place from its page header (artifacts.md §11.3); notes are renamed the same way (notes.md §7.3).
import { useMemo, useRef } from 'react'
import { useSWRConfig } from 'swr'
import { updateArtifact } from '@/lib/api'
import type { ArtifactDto } from '@/lib/artifact'
import { ARTIFACT_TITLE_MAX } from '@/lib/artifacts-page'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import type { TitleRename } from '@/components/console/EditableTitle'
import { useArtifactRefusal } from './ArtifactManageDialogs'

/** The header's rename for `artifact`, or undefined while it loads or when the viewer may not rename it. */
export function useArtifactRename(artifact: ArtifactDto | undefined): TitleRename | undefined {
  const { activeOrg } = useOrgs()
  const { mutate } = useSWRConfig()
  const refusal = useArtifactRefusal()
  // The page registers the rename with the shell, so it stays one object while the artifact and permission do.
  const refusalRef = useRef(refusal)
  refusalRef.current = refusal
  const orgId = activeOrg?.id
  const artifactId = artifact?.id
  const allowed = artifact?.permissions.rename === true
  return useMemo(() => {
    if (!artifactId || !allowed) return undefined
    return {
      maxLength: ARTIFACT_TITLE_MAX,
      refusal: (error: unknown) => refusalRef.current(error),
      onSave: async (title: string) => {
        const next = await updateArtifact(artifactId, { title })
        await mutate(consoleKeys.artifact(orgId, artifactId), next, { revalidate: false })
        // The lists that name it read the new title on their next look.
        void mutate((key) => Array.isArray(key) && (key[2] === 'org-artifacts' || key[2] === 'org-notes'))
      }
    }
  }, [artifactId, allowed, orgId, mutate])
}
