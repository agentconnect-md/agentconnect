'use client'

// An artifact's live links in a few words (artifacts.md §8.3): each link's kind and audience, never its address.
import useSWR from 'swr'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { ApiError, listArtifactShares } from '@/lib/api'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { liveShares } from '@/lib/artifact-share'

/** Read with the Share dialog's key, so a link turned on or off there shows here at once. */
export function useArtifactLinks(artifactId: string) {
  const { activeOrg } = useOrgs()
  const read = useSWR(consoleKeys.artifactShares(activeOrg?.id, artifactId), ([, , , id]) => listArtifactShares(id), {
    revalidateOnFocus: false,
    shouldRetryOnError: (err) => !(err instanceof ApiError && (err.status === 404 || err.status === 409))
  })
  return liveShares(read.data ?? [])
}

export function ArtifactLinksSummary({ artifactId, lead = false }: { artifactId: string; lead?: boolean }) {
  const t = useTranslations('Artifacts.links')
  const links = useArtifactLinks(artifactId)
  if (links.length === 0) return null
  return (
    <>
      {lead ? <span aria-hidden>·</span> : null}
      <span
        data-artifact-links=""
        role="group"
        aria-label={t('label')}
        className="inline-flex min-w-0 flex-wrap gap-x-2"
      >
        {links.map((link) => {
          const audience = link.audience === 'public' ? t('public') : t('org')
          return (
            <span key={link.id} data-artifact-link={link.kind} className="inline-flex items-center gap-1">
              <Icon name={link.audience === 'public' ? 'globe' : 'users'} size={12} />
              {link.revision === null ? t('latest', { audience }) : t('revision', { number: link.revision, audience })}
            </span>
          )
        })}
      </span>
    </>
  )
}
