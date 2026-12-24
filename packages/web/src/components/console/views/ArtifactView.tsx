'use client'

// The standalone artifact page (artifacts.md §8.2, §11.2–§11.3), laid out like a session: `?revision=` pins what is shown and `?path=` the site page.
import { useCallback, useEffect } from 'react'
import useSWR from 'swr'
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import Link from 'next/link'
import { ApiError, getArtifact } from '@/lib/api'
import { ARTIFACTS_NOT_ENABLED, artifactsContentDomain, requestedRevision, shownRevision } from '@/lib/artifact'
import { useOrgs } from '@/lib/org-context'
import { consoleKeys } from '@/lib/swr-keys'
import { useCrumbSlot } from '@/components/console/Shell'
import { NotFound } from '@/components/console/NotFound'
import { LoadingState } from '@/components/marks'
import { Icon } from '@/components/ui'
import { ArtifactViewer, type ArtifactViewerParts } from '@/components/console/artifact/ArtifactViewer'
import { ArtifactEditHeaderButton } from '@/components/console/artifact/ArtifactEdit'
import { ArtifactDetails } from '@/components/console/artifact/ArtifactDetails'
import { ArtifactForkOf } from '@/components/console/artifact/ArtifactForkOf'
import { type ArtifactCrumb, ArtifactPageColumn, HEADER_CHIP } from '@/components/console/artifact/ArtifactPageColumn'
import { useArtifactFolder } from '@/components/console/artifact/useArtifactFolder'
import { NotesPage } from '@/components/console/notes/NotesPage'
import { useFollowLatest } from '@/components/console/artifact/useFollowLatest'
import { useArtifactRename } from '@/components/console/artifact/useArtifactRename'
import { artifactFolderPath, artifactLocation, artifactsPageQuery, clearedArtifactFilters } from '@/lib/artifacts-page'
import { readViewerPath, VIEWER_PATH_PARAM } from '@/lib/artifact-content/viewer-path'

/** One page for a file, opened from the Artifacts page or, for notes, from the Notes list; `from` decides the way back. */
export default function ArtifactView({ from = 'artifacts' }: { from?: 'artifacts' | 'notes' } = {}) {
  const t = useTranslations('Artifacts.page')
  const tm = useTranslations('Artifacts.manage')
  const { id } = useParams<{ id: string }>()
  const search = useSearchParams()
  const pathname = usePathname()
  const router = useRouter()
  const { activeOrg, orgPath } = useOrgs()
  // A deployment without artifacts reads nothing (artifacts.md §12).
  const enabled = artifactsContentDomain() !== undefined
  const read = useSWR(
    enabled ? consoleKeys.artifact(activeOrg?.id, id) : null,
    ([, , , artifactId]) => getArtifact(artifactId),
    { shouldRetryOnError: (err) => !(err instanceof ApiError && (err.status === 404 || err.status === 409)) }
  )
  const artifact = read.data
  const fromNotes = from === 'notes'
  // The folder's path for the header's crumbs, which lead back to the Artifacts list.
  const folder = useArtifactFolder(fromNotes ? null : (artifact?.folder?.id ?? null))
  const requested = requestedRevision(search.get('revision'))
  const select = useCallback(
    (revision: number) => {
      const next = new URLSearchParams(search.toString())
      next.set('revision', String(revision))
      next.delete(VIEWER_PATH_PARAM)
      router.replace(`${pathname}?${next.toString()}`, { scroll: false })
    },
    [pathname, router, search]
  )
  // A newer revision read on a later refresh replaces the latest shown here too (§11.4).
  const follow = useFollowLatest(artifact, requested, select)
  // The native history call updates useSearchParams without a server round trip per page the site visits.
  const syncPath = useCallback((path: string | null) => {
    const next = new URLSearchParams(window.location.search)
    if (path === null) next.delete(VIEWER_PATH_PARAM)
    else next.set(VIEWER_PATH_PARAM, path)
    const query = next.toString()
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`)
  }, [])

  // The mobile push bar reads the title, and the rename, from this slot.
  const { register: registerCrumb } = useCrumbSlot()
  const title = artifact?.title ?? ''
  const rename = useArtifactRename(artifact)
  useEffect(() => {
    if (!title) return
    registerCrumb({ id, title, status: '', statusLabel: '', ...(rename ? { rename } : {}) })
    return () => registerCrumb(null)
  }, [registerCrumb, id, title, rename])

  if (!enabled || (read.error instanceof ApiError && read.error.code === ARTIFACTS_NOT_ENABLED))
    return (
      <div className="wrap max-desktop:p-4">
        <div
          data-testid="artifacts-not-enabled"
          className="card flex flex-col items-center gap-2 px-5 py-10 text-center font-sans text-[13px] leading-normal text-(--text-tertiary)"
        >
          <Icon name="info" size={18} color="var(--text-secondary)" />
          <div className="font-sans text-[14px] font-semibold leading-normal text-(--text-primary)">
            {t('notEnabledTitle')}
          </div>
          <p className="m-0">{t('notEnabledBody')}</p>
          <Link className="mt-2 font-medium text-(--text-link)" href={orgPath('/home')}>
            {t('backHome')}
          </Link>
        </div>
      </div>
    )

  if (!artifact) {
    // SWR retains the previous error during a retry; only a settled read should display it.
    if (read.isValidating) return <LoadingState fill />
    // A deleted artifact and one outside the viewer's audience answer the same 404, so the copy names neither.
    if (read.error instanceof ApiError && read.error.status === 404)
      return (
        <div className="wrap max-desktop:p-4">
          <NotFound
            icon="file-x"
            kind={t('kind')}
            title={t('unavailableTitle')}
            pre={t('unavailablePre')}
            chip={id}
            post={t('unavailablePost')}
            actionLabel={t('backHome')}
            actionHref={orgPath('/home')}
            searchLabel={t('search')}
          />
        </div>
      )
    if (read.error)
      return (
        <div className="wrap max-desktop:p-4">
          <div
            role="alert"
            className="card flex items-center justify-center gap-2 px-5 py-10 font-sans text-[13px] text-(--text-tertiary)"
          >
            <Icon name="triangle-exclamation-point" size={16} />
            {t('loadFailed')}
          </div>
        </div>
      )
    return <LoadingState fill />
  }

  const { shown, missing } = shownRevision(artifact, requested)
  const producer = artifact.revisions.find((r) => r.number === shown)?.producedBy.agentId
  const location = artifactLocation(artifact, folder.data)
  const placeQuery = artifactsPageQuery(clearedArtifactFilters(location.place))
  const crumbs: ArtifactCrumb[] = [
    {
      id: 'place',
      label: tm(`places.${location.place}`),
      href: orgPath(placeQuery ? `/artifacts?${placeQuery}` : '/artifacts')
    },
    ...location.folders.map((f) => ({ id: f.id, label: f.name, href: orgPath(artifactFolderPath(f.id)) }))
  ]
  const page = (parts: ArtifactViewerParts) =>
    fromNotes || artifact.notesSource ? (
      <NotesPage artifact={artifact} parts={parts} {...(fromNotes ? {} : { crumbs })} />
    ) : (
      <ArtifactPageColumn
        title={artifact.title}
        crumbs={crumbs}
        chip={
          artifact.forkedFrom ? (
            <span className={HEADER_CHIP}>
              <ArtifactForkOf forkedFrom={artifact.forkedFrom} />
            </span>
          ) : null
        }
        {...(producer ? { agentId: producer } : {})}
        parts={parts}
        docked={false}
        rename={rename}
      />
    )

  return (
    <div className="flex h-full w-full flex-col">
      <ArtifactViewer
        artifact={artifact}
        revision={shown}
        {...(missing !== undefined ? { missing } : {})}
        onRevision={(revision) => {
          follow.dismiss()
          select(revision)
        }}
        path={readViewerPath(search.get(VIEWER_PATH_PARAM))}
        onPath={syncPath}
        updatedTo={follow.updatedTo}
        onDismissUpdated={follow.dismiss}
        edit={<ArtifactEditHeaderButton artifact={artifact} revision={shown} />}
        {...(fromNotes ? {} : { details: <ArtifactDetails artifact={artifact} revision={shown} /> })}
        frame={page}
      />
    </div>
  )
}
