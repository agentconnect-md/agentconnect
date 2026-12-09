'use client'

// A public folder's page (artifacts.md §15): its folders and artifacts, read through its address, each artifact in the share page's viewer, no Fork.
import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { useFormatter, useTranslations } from 'next-intl'
import { Icon } from '@/components/ui'
import { Spinner } from '@/components/marks'
import { readSharedArtifactFolder, readSharedFolderArtifact } from '@/lib/api'
import {
  ARTIFACT_KIND_ICON,
  artifactKind,
  artifactsContentDomain,
  type SharedArtifactFolderDto,
  type SharedFolderArtifactDto
} from '@/lib/artifact'
import { sharedFolderFileUrl } from '@/lib/artifact-download'
import { sharePageProblem, shareTokenOf, type SharePageProblem } from '@/lib/artifact-share'
import { ShareProblem, SharedArtifact, UgcBanner } from './SharedArtifactPage'

/** Where in the public folder the page is: a folder under it (absent: the shared one) and, opened, one artifact. */
interface Place {
  folderId?: string
  artifactId?: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function placeOf(search: string): Place {
  const query = new URLSearchParams(search)
  const id = (key: string) => {
    const value = query.get(key)
    return value && UUID_RE.test(value) ? value.toLowerCase() : undefined
  }
  const folderId = id('folder')
  const artifactId = id('artifact')
  return { ...(folderId ? { folderId } : {}), ...(artifactId ? { artifactId } : {}) }
}

function hrefOf(place: Place): string {
  const query = new URLSearchParams()
  if (place.folderId) query.set('folder', place.folderId)
  if (place.artifactId) query.set('artifact', place.artifactId)
  const text = query.toString()
  return `${window.location.pathname}${text ? `?${text}` : ''}`
}

type Loaded<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: SharePageProblem }

const Loading = () => (
  <div className="flex min-h-dvh items-center justify-center bg-(--surface-app)" aria-busy="true">
    <Spinner size={36} />
  </div>
)

export function SharedFolderPage({ token: segment }: { token: string }) {
  const token = shareTokenOf(segment)
  const enabled = artifactsContentDomain() !== undefined
  // Null until mounted: the server renders this page too and has no address bar, so the query is read in an effect.
  const [place, setPlace] = useState<Place | null>(null)

  // The browser's back and forward move between the folders and artifacts opened here.
  useEffect(() => {
    const read = () => setPlace(placeOf(window.location.search))
    read()
    window.addEventListener('popstate', read)
    return () => window.removeEventListener('popstate', read)
  }, [])
  const go = useCallback((next: Place) => {
    window.history.pushState(null, '', hrefOf(next))
    setPlace(next)
    window.scrollTo?.(0, 0)
  }, [])

  if (place === null) return <Loading />
  if (!enabled || !token) return <ShareProblem problem={enabled ? 'notFound' : 'notEnabled'} />
  if (place.artifactId)
    return <FolderArtifact key={place.artifactId} token={token} artifactId={place.artifactId} go={go} />
  return <FolderListing key={place.folderId ?? ''} token={token} folderId={place.folderId} go={go} />
}

/** A link inside the page: a real address for a new tab, a page change otherwise. */
function PlaceLink({
  place,
  go,
  className,
  children
}: {
  place: Place
  go: (next: Place) => void
  className?: string
  children: ReactNode
}) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return
    event.preventDefault()
    go(place)
  }
  return (
    <a href={hrefOf(place)} onClick={onClick} className={className}>
      {children}
    </a>
  )
}

function FolderListing({
  token,
  folderId,
  go
}: {
  token: string
  folderId: string | undefined
  go: (next: Place) => void
}) {
  const t = useTranslations('Artifacts.sharePage')
  const format = useFormatter()
  const [loaded, setLoaded] = useState<Loaded<SharedArtifactFolderDto>>({ status: 'loading' })
  const [more, setMore] = useState<{ busy: boolean; failed: boolean }>({ busy: false, failed: false })

  useEffect(() => {
    let live = true
    readSharedArtifactFolder(token, folderId ? { folderId } : {}).then(
      (value) => live && setLoaded({ status: 'ready', value }),
      (error: unknown) => live && setLoaded({ status: sharePageProblem(error) })
    )
    return () => {
      live = false
    }
  }, [token, folderId])

  const folder = loaded.status === 'ready' ? loaded.value : null
  useEffect(() => {
    if (!folder) return
    const previous = document.title
    document.title = folder.folder.name
    return () => {
      document.title = previous
    }
  }, [folder])

  if (loaded.status === 'loading') return <Loading />
  if (loaded.status !== 'ready') return <ShareProblem problem={loaded.status} />
  const shown = loaded.value

  const loadMore = async () => {
    if (!shown.nextCursor || more.busy) return
    setMore({ busy: true, failed: false })
    try {
      const page = await readSharedArtifactFolder(token, {
        ...(folderId ? { folderId } : {}),
        cursor: shown.nextCursor
      })
      setLoaded({
        status: 'ready',
        value: {
          ...page,
          folders: [...shown.folders, ...page.folders],
          artifacts: [...shown.artifacts, ...page.artifacts]
        }
      })
      setMore({ busy: false, failed: false })
    } catch {
      setMore({ busy: false, failed: true })
    }
  }

  // The shared folder is the address itself, so it carries no folder in the query.
  const placeIn = (id: string): Place => (id === shown.root.id ? {} : { folderId: id })
  const empty = shown.folders.length === 0 && shown.artifacts.length === 0
  const rowClass =
    'flex min-h-14 items-center gap-3 border-t border-(--border-subtle) px-4 py-2 text-(--text-primary) no-underline transition-colors first:border-t-0 hover:bg-(--surface-hover)'

  return (
    <div
      className="flex min-h-dvh flex-col bg-(--surface-app)"
      data-share-state="ready"
      data-share-folder={shown.folder.id}
    >
      <UgcBanner organization={shown.organization.name} />
      <header className="flex flex-none flex-col gap-1 px-4 py-3 desktop:px-6 desktop:py-4">
        {shown.path.length > 1 ? (
          <nav
            aria-label={t('folderPath')}
            className="flex min-w-0 flex-wrap items-center gap-1 font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)"
          >
            {shown.path.slice(0, -1).map((step) => (
              <span key={step.id} className="flex min-w-0 items-center gap-1">
                <PlaceLink place={placeIn(step.id)} go={go} className="lnk truncate">
                  {step.name}
                </PlaceLink>
                <Icon name="chevron-right" size={12} className="flex-none" />
              </span>
            ))}
          </nav>
        ) : null}
        <h1
          className="m-0 flex min-w-0 items-center gap-2 font-sans text-[17px] font-semibold leading-normal text-(--text-primary) desktop:text-[20px]"
          title={shown.folder.name}
        >
          <Icon name="folder" size={18} color="var(--text-tertiary)" className="flex-none" />
          <span className="truncate">{shown.folder.name}</span>
        </h1>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 font-sans text-[12.5px] font-normal leading-normal text-(--text-tertiary)">
          <span className="truncate">{shown.organization.name}</span>
          <span aria-hidden>·</span>
          <span>{t('sharedOn', { date: format.dateTime(new Date(shown.sharedAt), { dateStyle: 'medium' }) })}</span>
        </div>
      </header>
      <main className="flex-1 px-4 pb-6 desktop:px-6">
        {empty ? (
          <div
            className="rounded-md border border-(--border-subtle) bg-(--surface-card) px-4 py-8 text-center font-sans text-[13px] font-normal leading-normal text-(--text-secondary)"
            data-share-folder-empty=""
          >
            {t('folderEmpty')}
          </div>
        ) : (
          <div className="overflow-hidden rounded-md border border-(--border-subtle) bg-(--surface-card)">
            {shown.folders.map((child) => (
              <PlaceLink key={child.id} place={{ folderId: child.id }} go={go} className={rowClass}>
                <Icon name="folder" size={16} color="var(--text-tertiary)" className="flex-none" />
                <span
                  className="min-w-0 flex-1 truncate font-sans text-[13.5px] font-medium leading-normal"
                  data-share-folder-row={child.id}
                >
                  {child.name}
                </span>
              </PlaceLink>
            ))}
            {shown.artifacts.map((artifact) => (
              <PlaceLink
                key={artifact.id}
                place={{ ...placeIn(shown.folder.id), artifactId: artifact.id }}
                go={go}
                className={rowClass}
              >
                <Icon
                  name={ARTIFACT_KIND_ICON[artifactKind(artifact.revision.entryMediaType, artifact.revision.entry)]}
                  size={16}
                  color="var(--text-tertiary)"
                  className="flex-none"
                />
                <span
                  className="min-w-0 flex-1 truncate font-sans text-[13.5px] font-medium leading-normal"
                  data-share-artifact-row={artifact.id}
                >
                  {artifact.title}
                </span>
                <span className="flex-none font-sans text-[12px] font-normal leading-normal text-(--text-tertiary)">
                  {format.dateTime(new Date(artifact.updatedAt), { dateStyle: 'medium' })}
                </span>
              </PlaceLink>
            ))}
          </div>
        )}
        {shown.nextCursor ? (
          <div className="mt-3 flex flex-col items-center gap-1">
            <button type="button" className="lnk text-[12px]" disabled={more.busy} onClick={() => void loadMore()}>
              {more.busy ? t('loadingMore') : t('loadMore')}
            </button>
            {more.failed ? (
              <span role="alert" className="font-sans text-[12px] text-(--status-error)">
                {t('failedTitle')}
              </span>
            ) : null}
          </div>
        ) : null}
      </main>
    </div>
  )
}

function FolderArtifact({ token, artifactId, go }: { token: string; artifactId: string; go: (next: Place) => void }) {
  const t = useTranslations('Artifacts.sharePage')
  const [loaded, setLoaded] = useState<Loaded<SharedFolderArtifactDto>>({ status: 'loading' })
  // Bumped when a newer revision became ready mid-view, to read it again without a spinner in between.
  const [reads, setReads] = useState(0)

  useEffect(() => {
    let live = true
    readSharedFolderArtifact(token, artifactId).then(
      (value) => live && setLoaded({ status: 'ready', value }),
      (error: unknown) => live && setLoaded({ status: sharePageProblem(error) })
    )
    return () => {
      live = false
    }
  }, [token, artifactId, reads])
  const reread = useCallback(() => setReads((n) => n + 1), [])
  const fileUrlFor = useCallback(
    (revision: number, paths: string[]) => sharedFolderFileUrl(token, artifactId, revision, paths),
    [token, artifactId]
  )

  if (loaded.status === 'loading') return <Loading />
  if (loaded.status !== 'ready') return <ShareProblem problem={loaded.status} />
  const shared = loaded.value
  // Back to the folder it is in; the viewer's page path goes with the artifact.
  const back = (
    <PlaceLink
      place={{ folderId: shared.folder.id }}
      go={go}
      className="lnk mb-1 inline-flex max-w-full items-center gap-1 font-sans text-[12.5px] font-normal leading-normal"
    >
      <Icon name="arrow-left" size={13} className="flex-none" />
      <span className="truncate" data-share-back="">
        {t('backToFolder', { name: shared.folder.name })}
      </span>
    </PlaceLink>
  )
  return (
    <SharedArtifact key={shared.revision.number} shared={shared} fileUrlFor={fileUrlFor} onMoved={reread} back={back} />
  )
}
