'use client'

// The folder path on the Artifacts page and an artifact's page (artifacts.md §11.3, §11.5): a root, the folders with all but the last folded into one menu, then what is open.
import { Fragment, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { collapseFolderPath } from '@/lib/artifacts-page'
import { ArtifactRowMenu } from './ArtifactRowMenu'

/** A place or folder on the path, linking to its list. */
export interface ArtifactPathLink {
  id: string
  label: string
  href: string
}

/** `scroll` keeps each crumb whole in a bar that scrolls; `shrink` lets the crumbs give way before what follows the path. */
export type ArtifactPathFit = 'scroll' | 'shrink'

const LINK_SCROLL =
  'max-w-[180px] flex-none truncate text-(--text-secondary) no-underline transition-colors hover:text-(--text-primary)'
const LINK_SHRINK =
  'min-w-6 max-w-[180px] flex-[0_1000_auto] truncate text-(--text-secondary) no-underline transition-colors hover:text-(--text-primary)'

export function ArtifactPathSeparator() {
  return <Icon name="chevron-right" size={13} color="var(--text-tertiary)" className="flex-none" />
}

export function ArtifactPathCrumb({ link, fit }: { link: ArtifactPathLink; fit: ArtifactPathFit }) {
  return (
    <Link
      href={link.href}
      title={link.label}
      data-crumb={link.id}
      className={fit === 'scroll' ? LINK_SCROLL : LINK_SHRINK}
    >
      {link.label}
    </Link>
  )
}

export function ArtifactPath({
  root,
  folders,
  current,
  trailing = false,
  fit,
  className = ''
}: {
  /** The first crumb: a place's link or its switcher. */
  root: ReactNode
  /** The folders down to the last one shown as a link, top first. */
  folders: readonly ArtifactPathLink[]
  /** What is open, after the folders. */
  current?: ReactNode
  /** Ends the path with a separator, for a title drawn after it. */
  trailing?: boolean
  fit: ArtifactPathFit
  /** Sizing in the caller's row; a scrolling bar passes `min-w-0`. */
  className?: string
}) {
  const t = useTranslations('Artifacts.folders')
  const { hidden, shown } = collapseFolderPath(folders)
  const more = t('moreInPath', { count: hidden.length })
  return (
    <nav
      aria-label={t('breadcrumbs')}
      data-artifact-breadcrumbs=""
      className={`flex items-center gap-1 font-sans text-[13px] leading-normal ${className}`}
    >
      {root}
      {hidden.length > 0 ? (
        <>
          <ArtifactPathSeparator />
          <ArtifactRowMenu
            title={t('breadcrumbs')}
            label={more}
            items={hidden.map((folder) => ({ key: folder.id, label: folder.label, icon: 'folder', href: folder.href }))}
            trigger={(onClick, expanded) => (
              <button
                type="button"
                aria-label={more}
                title={more}
                aria-haspopup="menu"
                aria-expanded={expanded}
                data-crumb-more=""
                onClick={onClick}
                className="flex h-[22px] w-5 cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-(--text-secondary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none"
              >
                <Icon name="ellipsis" size={14} />
              </button>
            )}
          />
        </>
      ) : null}
      {shown.map((folder) => (
        <Fragment key={folder.id}>
          <ArtifactPathSeparator />
          <ArtifactPathCrumb link={folder} fit={fit} />
        </Fragment>
      ))}
      {current !== undefined ? (
        <>
          <ArtifactPathSeparator />
          {current}
        </>
      ) : null}
      {trailing ? <ArtifactPathSeparator /> : null}
    </nav>
  )
}
