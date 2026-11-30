'use client'

// "Fork of" a source artifact (artifacts.md §7.4): its title links to it only when the viewer can open it.
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { useOrgs } from '@/lib/org-context'
import { artifactPath, type ArtifactDto } from '@/lib/artifact'

/** `link={false}` where the line sits inside another link, such as an Artifacts page row. */
export function ArtifactForkOf({
  forkedFrom,
  link = true,
  lead = false
}: {
  forkedFrom: ArtifactDto['forkedFrom']
  link?: boolean
  lead?: boolean
}) {
  const t = useTranslations('Artifacts.fork')
  const { orgPath } = useOrgs()
  if (!forkedFrom) return null
  const { title } = forkedFrom
  return (
    <>
      {lead ? <span aria-hidden>·</span> : null}
      <span
        data-artifact-fork-of={title === null ? 'hidden' : 'visible'}
        className="inline-flex min-w-0 items-center gap-1"
      >
        <Icon name="git-fork" size={12} className="flex-none" />
        <span className="truncate">
          {title === null
            ? t('ofHidden')
            : t.rich('of', {
                title,
                source: (chunks) =>
                  link ? (
                    <Link className="lnk" href={orgPath(artifactPath(forkedFrom.artifactId))}>
                      {chunks}
                    </Link>
                  ) : (
                    <span className="font-medium">{chunks}</span>
                  )
              })}
        </span>
      </span>
    </>
  )
}
