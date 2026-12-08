'use client'

// The Artifacts page (`/artifacts`, artifacts.md §6.3, §11.5, §15): My artifacts as a folder tree, Shared with me, Organization, and organization owners' public links.
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import useSWR, { useSWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { LoadingState } from '@/components/marks'
import { AnchoredFlyout } from '@/components/ui/AnchoredFlyout'
import { useMobileFilterSlot } from '@/components/console/Shell'
import { formatFileSize } from '@/components/console/FileBrowser'
import { ArtifactForkOf } from '@/components/console/artifact/ArtifactForkOf'
import { ArtifactShareDialog, FolderShareDialog } from '@/components/console/artifact/ArtifactShareDialog'
import {
  CreateFolderDialog,
  DeleteFolderDialog,
  MoveDialog,
  RenameFolderDialog,
  type MoveSubject
} from '@/components/console/artifact/ArtifactFolderDialogs'
import { useAudienceLabel } from '@/components/console/artifact/ArtifactViewer'
import { ArtifactRowMenu, type RowMenuItem } from '@/components/console/artifact/ArtifactRowMenu'
import { useArtifactEdit, useArtifactEditLabel } from '@/components/console/artifact/ArtifactEdit'
import {
  ArtifactRevisionsDialog,
  DeleteArtifactDialog,
  RenameArtifactDialog,
  ResetPublicFolderDialog,
  ResetPublicShareDialog,
  RevokePublicFolderDialog,
  RevokePublicShareDialog
} from '@/components/console/artifact/ArtifactManageDialogs'
import {
  ApiError,
  getArtifactFolder,
  listArtifactFolders,
  listArtifacts,
  listOrgArtifactFolderShares,
  listOrgArtifactShares
} from '@/lib/api'
import {
  ARTIFACT_KIND_ICON,
  ARTIFACTS_NOT_ENABLED,
  artifactPath,
  artifactsContentDomain,
  type ArtifactDto,
  type ArtifactFolderDto,
  type ArtifactKind,
  type ArtifactPlace,
  type OrgArtifactDto,
  type OrgArtifactFolderShareDto,
  type OrgArtifactShareDto
} from '@/lib/artifact'
import {
  ARTIFACT_KINDS,
  ARTIFACT_MODERATION_FORBIDDEN,
  ARTIFACT_PLACES,
  ARTIFACTS_PAGE_SIZE,
  artifactFilterKey,
  artifactFiltersActive,
  artifactFolderListFilters,
  artifactOwnerLabel,
  artifactRowActions,
  artifactSharedState,
  artifactsPageQuery,
  clearedArtifactFilters,
  folderPlace,
  folderRowActions,
  folderSharedState,
  followNextPage,
  moderatedSharePath,
  moderationActions,
  parseArtifactFilterKey,
  readArtifactFilters,
  rowKind,
  readArtifactsTab,
  uniqueRows,
  type ArtifactsPageFilters,
  type ArtifactsPageTab
} from '@/lib/artifacts-page'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { useOrgs } from '@/lib/org-context'
import { platformLabel } from '@/lib/platform-labels'
import { consoleKeys } from '@/lib/swr-keys'

type Page<T> = { rows: T[]; nextCursor: string | null }
type Key = readonly [string, string, string, ...string[]]

/** Pages read with `useSWRInfinite`, following short pages until `target` rows are drawn or the list ends. */
function usePagedRows<T extends { id: string }>(
  keyOf: (cursor: string) => Key | null,
  fetchPage: (key: Key) => Promise<Page<T>>
) {
  const [target, setTarget] = useState(ARTIFACTS_PAGE_SIZE)
  const { data, error, isLoading, size, setSize, mutate } = useSWRInfinite<Page<T> & { cursor: string }>(
    // A cursor that names its own page again ends the list rather than looping on one key.
    (_index, previous: (Page<T> & { cursor: string }) | null) =>
      previous && (!previous.nextCursor || previous.nextCursor === previous.cursor)
        ? null
        : keyOf(previous?.nextCursor ?? ''),
    async (key) => ({ ...(await fetchPage(key as Key)), cursor: (key as Key).at(-1) ?? '' }),
    {
      // A further page fetches only itself; `mutate()` re-reads every page from the first, so cursors never go stale.
      revalidateFirstPage: false,
      revalidateOnFocus: false,
      persistSize: false,
      shouldRetryOnError: (err) => !(err instanceof ApiError && [403, 404, 409].includes(err.status))
    }
  )
  const pages = useMemo(() => data ?? [], [data])
  const rows = useMemo(() => uniqueRows(pages), [pages])
  const last = pages.at(-1)
  const nextCursor = last?.nextCursor && last.nextCursor !== last.cursor ? last.nextCursor : null
  const loadingMore = size > pages.length
  const failed = error !== undefined
  const following = followNextPage({ rows: rows.length, target, nextCursor, failed, loading: false })
  useEffect(() => {
    if (followNextPage({ rows: rows.length, target, nextCursor, failed, loading: isLoading || loadingMore }))
      void setSize(pages.length + 1)
  }, [failed, isLoading, loadingMore, nextCursor, pages.length, rows.length, setSize, target])
  return {
    rows,
    error: error as unknown,
    loading: (isLoading || following) && rows.length === 0 && !failed,
    loadingMore: loadingMore || (following && rows.length > 0),
    more: nextCursor !== null && !following,
    loadMore: () => setTarget(rows.length + ARTIFACTS_PAGE_SIZE),
    mutate
  }
}

/** The open folder's read, for its breadcrumbs, its actions and the place it belongs to. */
function useOpenFolder(folderId: string | null) {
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
type OpenFolder = ReturnType<typeof useOpenFolder>

export default function ArtifactsView() {
  const t = useTranslations('Artifacts.manage')
  const params = useSearchParams()
  const router = useRouter()
  const { myRole, orgPath } = useOrgs()
  // A deployment without artifacts reads nothing (artifacts.md §12).
  const enabled = artifactsContentDomain() !== undefined
  const isOrgOwner = myRole === 'owner'
  const tab: ArtifactsPageTab = isOrgOwner ? readArtifactsTab(params) : 'artifacts'
  const read = readArtifactFilters(params)
  // The open folder; a link without a place names the place from the folder (§15).
  const folder = useOpenFolder(tab === 'artifacts' && enabled ? read.folderId : null)
  const filters: ArtifactsPageFilters = {
    ...read,
    place: folderPlace(params.get('place') === null ? null : read.place, folder.data)
  }
  const navigate = useCallback(
    (next: ArtifactsPageFilters, nextTab: ArtifactsPageTab) => {
      const query = artifactsPageQuery(next, nextTab)
      router.replace(orgPath(query ? `/artifacts?${query}` : '/artifacts'), { scroll: false })
    },
    [orgPath, router]
  )

  if (!enabled) return <NotEnabled />

  return (
    <div className="wrap max-desktop:pt-3 max-desktop:pb-24">
      <div className="mb-4 flex min-h-[34px] items-center gap-4 max-desktop:hidden">
        <p className="psub mt-0 flex-1">{t('description')}</p>
      </div>
      <div className="desktop:grid desktop:grid-cols-[180px_minmax(0,1fr)] desktop:items-start desktop:gap-6">
        <ArtifactPlaces
          current={tab === 'public' ? 'public' : filters.place}
          withPublic={isOrgOwner}
          onPlace={(place) =>
            place === 'public'
              ? navigate({ ...filters, folderId: null }, 'public')
              : navigate({ ...filters, place, folderId: null }, 'artifacts')
          }
        />
        <div className="min-w-0">
          {tab === 'public' ? (
            <>
              <PublicShares />
              <PublicFolders />
            </>
          ) : (
            <ArtifactList filters={filters} folder={folder} onFilters={(next) => navigate(next, 'artifacts')} />
          )}
        </div>
      </div>
    </div>
  )
}

type PlaceNav = ArtifactPlace | 'public'

/** The page's places: a rail on the left on a desktop, a tab strip on a phone; organization owners also get Public links. */
function ArtifactPlaces({
  current,
  withPublic,
  onPlace
}: {
  current: PlaceNav
  withPublic: boolean
  onPlace: (place: PlaceNav) => void
}) {
  const t = useTranslations('Artifacts.manage.places')
  const icons: Record<PlaceNav, string> = { mine: 'user', shared: 'users', org: 'building', public: 'globe' }
  const places: PlaceNav[] = withPublic ? [...ARTIFACT_PLACES, 'public'] : [...ARTIFACT_PLACES]
  return (
    <>
      <nav aria-label={t('label')} className="hidden flex-col gap-[2px] desktop:flex" data-artifact-places="rail">
        {places.map((place) => (
          <Fragment key={place}>
            {place === 'public' && <div className="my-2 border-t border-(--border-subtle)" />}
            <button
              type="button"
              aria-current={current === place ? 'page' : undefined}
              data-artifact-place={place}
              className={current === place ? 'fopt on min-h-[34px]' : 'fopt min-h-[34px]'}
              onClick={() => onPlace(place)}
            >
              <Icon name={icons[place]} size={15} color="var(--text-tertiary)" />
              <span className="min-w-0 flex-1 truncate">{t(place)}</span>
            </button>
          </Fragment>
        ))}
      </nav>
      {/* Phone: the same strip as Settings' tabs, full-bleed and scrollable. */}
      <nav
        aria-label={t('label')}
        data-artifact-places="tabs"
        className="-mt-3 mb-3 flex gap-6 overflow-x-auto border-b border-(--border-default) bg-(--surface-card) px-4 [-webkit-overflow-scrolling:touch] desktop:hidden"
      >
        {places.map((place) => (
          <button
            key={place}
            type="button"
            aria-current={current === place ? 'page' : undefined}
            data-artifact-place={place}
            className={`${current === place ? 'tab on' : 'tab'} -mb-px mr-0 flex-none whitespace-nowrap border-solid border-b-2 px-0 pt-3 pb-[10px] text-[14px] ${
              current === place ? 'border-b-(--brand) after:hidden' : 'border-b-transparent text-(--text-tertiary)'
            }`}
            onClick={() => onPlace(place)}
          >
            {t(place)}
          </button>
        ))}
      </nav>
    </>
  )
}

function NotEnabled() {
  const t = useTranslations('Artifacts.manage')
  const { orgPath } = useOrgs()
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
}

function StateCard({
  icon,
  title,
  children,
  state,
  warn = false
}: {
  icon: string
  title: string
  children?: ReactNode
  state: string
  warn?: boolean
}) {
  return (
    <div
      data-artifacts-state={state}
      role={warn ? 'alert' : undefined}
      className="card flex flex-col items-center gap-3 px-6 py-[44px] text-center max-desktop:mx-4"
    >
      <span className="flex h-[46px] w-[46px] items-center justify-center rounded-[11px] border border-(--border-subtle) bg-(--surface-sunken)">
        <Icon name={icon} size={22} color={warn ? 'var(--amber-500)' : 'var(--text-tertiary)'} />
      </span>
      <div className="font-sans text-[15px] font-semibold leading-normal">{title}</div>
      {children}
    </div>
  )
}

function StateText({ children }: { children: ReactNode }) {
  return (
    <div className="max-w-[420px] font-sans text-[13px] font-normal leading-[1.55] text-(--text-secondary)">
      {children}
    </div>
  )
}

type Dialog =
  | { kind: 'rename' | 'delete' | 'revisions' | 'share'; row: OrgArtifactDto }
  | { kind: 'shareFolder' | 'renameFolder' | 'deleteFolder'; folder: ArtifactFolderDto }
  | { kind: 'move'; subject: MoveSubject }
  | { kind: 'createFolder' }
  | { kind: 'revoke' | 'reset'; share: OrgArtifactShareDto }
  | { kind: 'deleteModerated'; share: OrgArtifactShareDto }
  | null

const GRID = 'grid-cols-[minmax(0,2.4fr)_.8fr_1.1fr_1.1fr_.9fr_.7fr_.9fr_32px] gap-3'

function ArtifactList({
  filters,
  folder,
  onFilters
}: {
  filters: ArtifactsPageFilters
  folder: OpenFolder
  onFilters: (next: ArtifactsPageFilters) => void
}) {
  const filterKey = artifactFilterKey(filters)
  // A new filter set or folder starts over at one page.
  return (
    <ArtifactListBody key={filterKey} filters={filters} filterKey={filterKey} folder={folder} onFilters={onFilters} />
  )
}

const FOLDER_PAGE_SIZE = 100

function ArtifactListBody({
  filters,
  filterKey,
  folder,
  onFilters
}: {
  filters: ArtifactsPageFilters
  filterKey: string
  folder: OpenFolder
  onFilters: (next: ArtifactsPageFilters) => void
}) {
  const t = useTranslations('Artifacts.manage')
  const tf = useTranslations('Artifacts.folders')
  const { activeOrg, orgPath } = useOrgs()
  const { mutate } = useSWRConfig()
  const [dialog, setDialog] = useState<Dialog>(null)
  const editor = useArtifactEdit()
  const editLabel = useArtifactEditLabel()
  const list = usePagedRows<OrgArtifactDto>(
    (cursor) => consoleKeys.orgArtifacts(activeOrg?.id, filterKey, cursor),
    async ([, orgId, , key, cursor]) => {
      const page = await listArtifacts(parseArtifactFilterKey(key ?? ''), {
        orgId,
        limit: ARTIFACTS_PAGE_SIZE,
        ...(cursor ? { cursor } : {})
      })
      return { rows: page.artifacts, nextCursor: page.nextCursor }
    }
  )
  const active = artifactFiltersActive(filters)
  // Folders have no agent or type, so a filter shows only the artifacts it matches.
  const folderQuery = artifactFolderListFilters(filters)
  const folders = usePagedRows<ArtifactFolderDto>(
    (cursor) =>
      active
        ? null
        : consoleKeys.artifactFolders(activeOrg?.id, folderQuery.parentId ?? '', folderQuery.place ?? '', cursor),
    async ([, orgId, , parent, place, cursor]) => {
      const page = await listArtifactFolders(
        {
          ...(parent ? { parentId: parent } : {}),
          ...(place ? { place: place as ArtifactsPageFilters['place'] } : {})
        },
        { orgId, limit: FOLDER_PAGE_SIZE, ...(cursor ? { cursor } : {}) }
      )
      return { rows: page.folders, nextCursor: page.nextCursor }
    }
  )
  const open = filters.folderId ? folder.data : undefined
  const refresh = () => {
    void list.mutate()
    void folders.mutate()
    // A folder's name, place or sharing shows in its breadcrumbs and in what Share dialogs inherit.
    void mutate((key) => Array.isArray(key) && (key[2] === 'artifact-folder' || key[2] === 'artifact-folder-chain'))
  }
  const pageHref = (next: ArtifactsPageFilters) => {
    const query = artifactsPageQuery(next)
    return orgPath(query ? `/artifacts?${query}` : '/artifacts')
  }
  const folderHref = (id: string | null) => pageHref({ ...filters, folderId: id })

  if (list.error instanceof ApiError && list.error.code === ARTIFACTS_NOT_ENABLED) return <NotEnabled />
  if (filters.folderId && folder.error !== undefined)
    return (
      <StateCard icon="folder-x" title={tf('openFailed')} state="folder-failed" warn>
        <Link className="font-medium text-(--text-link)" href={pageHref(clearedArtifactFilters(filters.place))}>
          {tf('backTo', { place: t(`places.${filters.place}`) })}
        </Link>
      </StateCard>
    )

  // New folder: anyone at their own top level, and in a folder they can add to (rule 10).
  const canCreate = filters.folderId ? open?.permissions.addTo === true : filters.place === 'mine'
  // Only My artifacts' own top level is known to be the top level; elsewhere a hidden folder above reads as unknown.
  const atMineRoot = filters.place === 'mine' && !filters.folderId
  const moveSubjectOf = (row: OrgArtifactDto): MoveSubject => ({
    kind: 'artifact',
    id: row.id,
    folderId: row.folder?.id ?? filters.folderId ?? (atMineRoot ? null : undefined),
    title: row.title,
    viewerIsOwner: row.viewerIsOwner
  })
  const folderItems = (target: ArtifactFolderDto, here: boolean): RowMenuItem[] => {
    const can = folderRowActions(target)
    const items: RowMenuItem[] = here
      ? []
      : [{ key: 'open', label: t('actions.open'), icon: 'folder-open', href: folderHref(target.id) }]
    // The product keeps the Notes folder, so it offers only a link to it (notes.md D12).
    if (target.kind === 'notes') {
      items.push({
        key: 'copyLink',
        label: tf('actions.copyLink'),
        icon: 'link',
        onSelect: () => void navigator.clipboard?.writeText(`${window.location.origin}${folderHref(target.id)}`)
      })
      return items
    }
    items.push({
      key: 'share',
      label: t('actions.share'),
      icon: 'share',
      onSelect: () => setDialog({ kind: 'shareFolder', folder: target })
    })
    if (can.move)
      items.push({
        key: 'move',
        label: tf('actions.move'),
        icon: 'folder-input',
        onSelect: () =>
          setDialog({
            kind: 'move',
            subject: {
              kind: 'folder',
              id: target.id,
              parentId:
                target.path.at(-1)?.id ?? (here ? undefined : (filters.folderId ?? (atMineRoot ? null : undefined))),
              title: target.name,
              viewerIsOwner: target.viewerIsOwner
            }
          })
      })
    if (can.rename)
      items.push({
        key: 'rename',
        label: t('actions.rename'),
        icon: 'pencil',
        onSelect: () => setDialog({ kind: 'renameFolder', folder: target })
      })
    if (can.delete)
      items.push({
        key: 'delete',
        label: t('actions.delete'),
        icon: 'trash',
        danger: true,
        onSelect: () => setDialog({ kind: 'deleteFolder', folder: target })
      })
    return items
  }

  const itemsFor = (row: OrgArtifactDto): RowMenuItem[] => {
    const can = artifactRowActions(row)
    const show = (kind: 'rename' | 'delete' | 'revisions' | 'share') => () => setDialog({ kind, row })
    const items: RowMenuItem[] = [
      { key: 'open', label: t('actions.open'), icon: 'external-link', href: orgPath(artifactPath(row.id)) }
    ]
    // A row shows the latest revision, so it is Edit or the CP's Fork (§11.7).
    const chosen = editor.button(row, row.latest.number)
    const edit = editLabel(chosen)
    if (edit) items.push({ key: chosen.kind, ...edit, onSelect: () => editor.begin(row, row.latest.number) })
    items.push(
      { key: 'revisions', label: t('actions.revisions'), icon: 'clock-arrow-left', onSelect: show('revisions') },
      { key: 'share', label: t('actions.share'), icon: 'share', onSelect: show('share') }
    )
    if (can.session && row.originSessionId)
      items.push({
        key: 'session',
        label: t('actions.session'),
        icon: 'messages-square',
        href: orgPath(`/sessions/${encodeURIComponent(row.originSessionId)}`)
      })
    if (can.move)
      items.push({
        key: 'move',
        label: tf('actions.move'),
        icon: 'folder-input',
        onSelect: () => setDialog({ kind: 'move', subject: moveSubjectOf(row) })
      })
    if (can.rename) items.push({ key: 'rename', label: t('actions.rename'), icon: 'pencil', onSelect: show('rename') })
    if (can.delete)
      items.push({ key: 'delete', label: t('actions.delete'), icon: 'trash', danger: true, onSelect: show('delete') })
    return items
  }

  const loading = list.loading || folders.loading || (filters.folderId !== null && folder.data === undefined)
  const empty = list.rows.length === 0 && folders.rows.length === 0

  return (
    <>
      <FolderBar
        filters={filters}
        folder={open}
        rootHref={pageHref({ ...filters, folderId: null })}
        folderHref={folderHref}
        canCreate={canCreate}
        items={open ? folderItems(open, true) : []}
        onCreate={() => setDialog({ kind: 'createFolder' })}
      />
      <ArtifactFilters filters={filters} onFilters={onFilters} />
      {loading ? (
        <div className="card max-desktop:mx-4">
          <LoadingState size={22} padding={28} />
        </div>
      ) : empty && (list.error !== undefined || folders.error !== undefined) ? (
        <StateCard icon="triangle-exclamation-point" title={t('loadFailed')} state="failed" warn>
          <Button variant="secondary" size="sm" onClick={refresh}>
            {t('retry')}
          </Button>
        </StateCard>
      ) : empty ? (
        active ? (
          <StateCard icon="funnel-x" title={t('noMatches.title')} state="no-matches">
            <StateText>{t('noMatches.description')}</StateText>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => onFilters(clearedArtifactFilters(filters.place, filters.folderId))}
            >
              {t('clearFilters')}
            </Button>
          </StateCard>
        ) : filters.folderId ? (
          <StateCard icon="folder-open" title={tf('empty.title')} state="empty-folder">
            <StateText>{tf('empty.description')}</StateText>
          </StateCard>
        ) : (
          <StateCard icon="shapes" title={t(`empty.${filters.place}.title`)} state="empty">
            <StateText>{t(`empty.${filters.place}.description`)}</StateText>
          </StateCard>
        )
      ) : (
        <>
          <div
            className="card max-desktop:mx-4 max-desktop:overflow-hidden max-desktop:rounded-lg"
            data-artifacts-list=""
          >
            <div className={`row h ${GRID} hidden desktop:grid`}>
              <span>{t('columns.title')}</span>
              <span>{t('columns.type')}</span>
              <span>{t('columns.agent')}</span>
              <span>{t('columns.owner')}</span>
              <span>{t('columns.updated')}</span>
              <span>{t('columns.size')}</span>
              <span>{t('columns.shared')}</span>
              <span />
            </div>
            {folders.rows.map((row, index) => (
              <FolderRow
                key={row.id}
                folder={row}
                href={folderHref(row.id)}
                first={index === 0}
                items={folderItems(row, false)}
              />
            ))}
            {list.rows.map((row, index) => (
              <ArtifactRow
                key={row.id}
                row={row}
                first={index === 0 && folders.rows.length === 0}
                inFolderView={filters.folderId !== null || filters.place === 'mine'}
                items={itemsFor(row)}
              />
            ))}
          </div>
          {folders.more || folders.loadingMore ? (
            <div className="mt-3 flex justify-center max-desktop:px-4">
              <button
                type="button"
                className="lnk text-[12px]"
                data-artifact-folders-more=""
                disabled={folders.loadingMore}
                onClick={folders.loadMore}
              >
                {folders.loadingMore ? t('loadingMore') : tf('moreFolders')}
              </button>
            </div>
          ) : null}
          {list.error !== undefined || folders.error !== undefined ? (
            <div role="alert" className="mt-3 text-center font-sans text-[12.5px] text-(--status-error)">
              {t('loadFailed')}
            </div>
          ) : list.more || list.loadingMore ? (
            <div className="mt-3 flex justify-center max-desktop:px-4">
              <button
                type="button"
                className="lnk text-[12px]"
                data-artifacts-more=""
                disabled={list.loadingMore}
                onClick={list.loadMore}
              >
                {list.loadingMore ? t('loadingMore') : t('loadMore')}
              </button>
            </div>
          ) : null}
        </>
      )}
      {editor.dialog}
      {dialog?.kind === 'rename' && (
        <RenameArtifactDialog artifact={dialog.row} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'delete' && (
        <DeleteArtifactDialog artifact={dialog.row} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'revisions' && (
        <ArtifactRevisionsDialog artifact={dialog.row} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'share' && (
        <ArtifactShareDialog
          artifact={dialog.row}
          revision={dialog.row.latest.number}
          newest
          onClose={() => {
            setDialog(null)
            // A change of access or links there changes the row.
            refresh()
          }}
        />
      )}
      {dialog?.kind === 'shareFolder' && (
        <FolderShareDialog
          folder={dialog.folder}
          onClose={() => {
            setDialog(null)
            refresh()
          }}
        />
      )}
      {dialog?.kind === 'createFolder' && (
        <CreateFolderDialog parentId={filters.folderId} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'renameFolder' && (
        <RenameFolderDialog folder={dialog.folder} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'deleteFolder' && (
        <DeleteFolderDialog
          folder={dialog.folder}
          onDone={() => {
            // Deleting the open folder goes up to where it was.
            if (dialog.folder.id === filters.folderId)
              onFilters({ ...filters, folderId: dialog.folder.path.at(-1)?.id ?? null })
            refresh()
          }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'move' && <MoveDialog item={dialog.subject} onDone={refresh} onClose={() => setDialog(null)} />}
    </>
  )
}

/** Above the list: where the person is (breadcrumbs inside a folder), the open folder's actions and New folder. */
function FolderBar({
  filters,
  folder,
  rootHref,
  folderHref,
  canCreate,
  items,
  onCreate
}: {
  filters: ArtifactsPageFilters
  folder: ArtifactFolderDto | undefined
  rootHref: string
  folderHref: (id: string) => string
  canCreate: boolean
  items: RowMenuItem[]
  onCreate: () => void
}) {
  const t = useTranslations('Artifacts.manage')
  const tf = useTranslations('Artifacts.folders')
  if (!folder && !canCreate) return null
  return (
    <div className="mb-3 flex min-h-[34px] min-w-0 items-center gap-2 max-desktop:mx-4" data-artifact-folder-bar="">
      {folder ? (
        // A folder whose parent the person cannot see has no folder crumbs above it (§15).
        <nav
          aria-label={tf('breadcrumbs')}
          data-artifact-breadcrumbs=""
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto font-sans text-[13px] leading-normal [scrollbar-width:none]"
        >
          <Link
            href={rootHref}
            data-crumb="root"
            className="flex-none text-(--text-secondary) no-underline hover:text-(--text-primary)"
          >
            {t(`places.${filters.place}`)}
          </Link>
          {folder.path.map((above) => (
            <Fragment key={above.id}>
              <Icon name="chevron-right" size={13} color="var(--text-tertiary)" className="flex-none" />
              <Link
                href={folderHref(above.id)}
                data-crumb={above.id}
                className="max-w-[160px] flex-none truncate text-(--text-secondary) no-underline hover:text-(--text-primary)"
              >
                {above.name}
              </Link>
            </Fragment>
          ))}
          <Icon name="chevron-right" size={13} color="var(--text-tertiary)" className="flex-none" />
          <span
            aria-current="page"
            data-crumb="current"
            className="min-w-0 truncate font-semibold text-(--text-primary)"
          >
            {folder.name}
          </span>
        </nav>
      ) : (
        <div className="flex-1" />
      )}
      {folder && items.length > 0 ? <ArtifactRowMenu title={folder.name} items={items} /> : null}
      {canCreate ? (
        <span className="flex flex-none" data-artifact-new-folder="">
          <Button variant="secondary" size="sm" onClick={onCreate}>
            <Icon name="folder-plus" size={14} />
            {tf('new')}
          </Button>
        </span>
      ) : null}
    </div>
  )
}

function FolderRow({
  folder,
  href,
  first,
  items
}: {
  folder: ArtifactFolderDto
  href: string
  first: boolean
  items: RowMenuItem[]
}) {
  const t = useTranslations('Artifacts.manage')
  const tf = useTranslations('Artifacts.folders')
  const ownerName = useOwnerName()
  const updated = useUpdatedLabel()
  const shared = folderSharedState(folder)
  return (
    <div
      data-artifact-folder-row={folder.id}
      className={`row ${GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
        first ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
      }`}
    >
      <Link
        href={href}
        className="flex min-w-0 items-center gap-[10px] text-(--text-primary) no-underline max-desktop:flex-1"
      >
        <span className="flex h-8 w-8 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken)">
          <Icon name="folder" size={16} color="var(--text-tertiary)" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-sans text-[13px] font-semibold leading-normal max-desktop:text-[14px]">
            {folder.name}
          </span>
          <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
            {[tf('type'), ownerName(folder.owner, folder.viewerIsOwner), updated(folder.updatedAt)].join(' · ')}
          </span>
        </span>
      </Link>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">{tf('type')}</span>
      <span className="hidden text-[12px] text-(--text-tertiary) desktop:block">—</span>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
        {ownerName(folder.owner, folder.viewerIsOwner)}
      </span>
      <span
        title={new Date(folder.updatedAt).toLocaleString()}
        className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
      >
        {updated(folder.updatedAt)}
      </span>
      <span className="hidden text-[12px] text-(--text-tertiary) desktop:block">—</span>
      <span className="hidden min-w-0 desktop:block">
        <SharedBadge shared={shared} />
      </span>
      {shared !== 'none' && (
        <span className="flex-none desktop:hidden" title={shared === 'public' ? t('shared.public') : t('shared.org')}>
          <Icon name={shared === 'public' ? 'globe' : 'users'} size={15} color="var(--text-tertiary)" />
        </span>
      )}
      <span className="flex justify-end">
        <ArtifactRowMenu title={folder.name} items={items} />
      </span>
    </div>
  )
}

function SharedBadge({ shared }: { shared: 'public' | 'org' | 'none' }) {
  const t = useTranslations('Artifacts.manage')
  return shared === 'none' ? (
    <span className="font-sans text-[12px] text-(--text-tertiary)">{t('shared.none')}</span>
  ) : (
    <span className="inline-flex items-center gap-[5px] font-sans text-[12px] font-medium leading-normal text-(--text-secondary)">
      <Icon name={shared === 'public' ? 'globe' : 'users'} size={13} color="var(--text-tertiary)" />
      {shared === 'public' ? t('shared.public') : t('shared.org')}
    </span>
  )
}

/** The Owner column's words. */
function useOwnerName(): (owner: ArtifactDto['owner'], viewerIsOwner?: boolean) => string {
  const t = useTranslations('Artifacts.manage.owner')
  return (owner, viewerIsOwner) => {
    const label = artifactOwnerLabel(owner, viewerIsOwner)
    switch (label.kind) {
      case 'you':
        return t('you')
      case 'orgOwners':
        return t('orgOwners')
      case 'name':
        return label.name
      case 'platform':
        return t('platform', { platform: platformLabel(label.platform)?.name ?? label.platform })
      case 'unknown':
        return t('unknown')
    }
  }
}

function useUpdatedLabel(): (iso: string) => string {
  const format = useFormatter()
  return (iso) => {
    const date = new Date(iso)
    // A week back, relative time stops helping.
    if (Date.now() - date.getTime() > 7 * 86_400_000) return format.dateTime(date, { dateStyle: 'medium' })
    return format.relativeTime(date, { now: Date.now(), style: 'narrow' })
  }
}

function ArtifactRow({
  row,
  first,
  inFolderView,
  items
}: {
  row: OrgArtifactDto
  first: boolean
  /** Inside a folder or at My artifacts' top level the row's place is the page's; elsewhere it names its folder. */
  inFolderView: boolean
  items: RowMenuItem[]
}) {
  const t = useTranslations('Artifacts.manage')
  const { orgPath } = useOrgs()
  const audienceLabel = useAudienceLabel()
  const ownerName = useOwnerName()
  const updated = useUpdatedLabel()
  const shared = artifactSharedState(row)
  const href = orgPath(artifactPath(row.id))
  const tCard = useTranslations('Artifacts.card')
  const files = row.latest.fileCount > 1 ? tCard('files', { count: row.latest.fileCount }) : null
  const tf = useTranslations('Artifacts.folders')
  const when = new Date(row.updatedAt).toLocaleString()
  // Only a folder the viewer can see is named; one they cannot see is left out (§15).
  const folderName = !inFolderView && row.folder ? row.folder.name : null
  return (
    <div
      data-artifact-row={row.id}
      className={`row ${GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
        first ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
      }`}
    >
      {/* Desktop: the title cell; phone: the whole card body, kind tile, title and meta. */}
      <Link
        href={href}
        className="flex min-w-0 items-center gap-[10px] text-(--text-primary) no-underline max-desktop:flex-1"
      >
        <span className="flex h-8 w-8 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken)">
          <Icon name={ARTIFACT_KIND_ICON[rowKind(row.kind)]} size={16} color="var(--text-tertiary)" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-sans text-[13px] font-semibold leading-normal max-desktop:text-[14px]">
            {row.title}
          </span>
          {/* The row is a link already, so the source's title is not one. */}
          {folderName ? (
            <span
              data-artifact-row-folder=""
              className="flex min-w-0 items-center gap-1 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)"
            >
              <Icon name="folder" size={11} className="flex-none" />
              <span className="truncate">{tf('inFolder', { folder: folderName })}</span>
            </span>
          ) : null}
          {row.forkedFrom ? (
            <span className="flex min-w-0 font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary)">
              <ArtifactForkOf forkedFrom={row.forkedFrom} link={false} />
            </span>
          ) : null}
          <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
            {[t(`types.${rowKind(row.kind)}`), row.latest.producedBy.name, updated(row.updatedAt)].join(' · ')}
          </span>
          <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
            {[ownerName(row.owner, row.viewerIsOwner), formatFileSize(row.latest.totalBytes), files]
              .filter(Boolean)
              .join(' · ')}
          </span>
          <span className="block truncate font-mono text-[11px] font-normal leading-normal text-(--text-tertiary) max-desktop:hidden">
            {`r${row.latest.number} · ${audienceLabel(row.audience)}`}
          </span>
        </span>
      </Link>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
        {t(`types.${rowKind(row.kind)}`)}
      </span>
      <span className="mono hidden truncate text-[12px] text-(--text-secondary) desktop:block">
        {row.latest.producedBy.name}
      </span>
      <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
        {ownerName(row.owner, row.viewerIsOwner)}
      </span>
      <span title={when} className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
        {updated(row.updatedAt)}
      </span>
      <span className="hidden min-w-0 desktop:block">
        <span className="mono block truncate text-[12px] text-(--text-secondary)">
          {formatFileSize(row.latest.totalBytes)}
        </span>
        {files ? (
          <span className="block truncate font-sans text-[11px] font-normal leading-normal text-(--text-tertiary)">
            {files}
          </span>
        ) : null}
      </span>
      <span className="hidden min-w-0 desktop:block">
        <SharedBadge shared={shared} />
      </span>
      {/* Phone: the shared state sits beside the menu. */}
      {shared !== 'none' && (
        <span className="flex-none desktop:hidden" title={shared === 'public' ? t('shared.public') : t('shared.org')}>
          <Icon name={shared === 'public' ? 'globe' : 'users'} size={15} color="var(--text-tertiary)" />
        </span>
      )}
      <span className="flex justify-end">
        <ArtifactRowMenu title={row.title} items={items} />
      </span>
    </div>
  )
}

type FilterOption = { v: string; label: string; icon?: string }

function ArtifactFilters({
  filters,
  onFilters
}: {
  filters: ArtifactsPageFilters
  onFilters: (next: ArtifactsPageFilters) => void
}) {
  const t = useTranslations('Artifacts.manage')
  const { agents } = useConsoleData()
  const active = artifactFiltersActive(filters)
  const cleared = clearedArtifactFilters(filters.place)
  const agentOptions: FilterOption[] = [
    { v: 'all', label: t('allAgents'), icon: 'bot' },
    ...agents.map((agent) => ({ v: agent.id, label: agentLabel(agent) })).sort((a, b) => a.label.localeCompare(b.label))
  ]
  // An agent named by the URL but no longer in the roster still reads as selected.
  if (filters.agentId && !agentOptions.some((option) => option.v === filters.agentId))
    agentOptions.push({ v: filters.agentId, label: filters.agentId.slice(0, 8) })
  const typeOptions: FilterOption[] = [
    { v: 'all', label: t('allTypes'), icon: 'shapes' },
    ...ARTIFACT_KINDS.map((kind) => ({ v: kind, label: t(`types.${kind}`), icon: ARTIFACT_KIND_ICON[kind] }))
  ]
  const publicOptions: FilterOption[] = [
    { v: 'any', label: t('publicAny') },
    { v: 'public', label: t('publiclyShared') }
  ]
  const setAgent = (v: string) => onFilters({ ...filters, agentId: v === 'all' ? null : v })
  const setType = (v: string) => onFilters({ ...filters, type: v === 'all' ? null : (v as ArtifactKind) })
  const setPublic = (on: boolean) => onFilters({ ...filters, publiclyShared: on })

  // Phone: the app bar's filter button opens a sheet of pill rows, as on Sessions.
  const { register } = useMobileFilterSlot()
  const [sheet, setSheet] = useState(false)
  const openSheet = useCallback(() => setSheet(true), [])
  useEffect(() => {
    register({ active, open: openSheet })
    return () => register(null)
  }, [active, openSheet, register])
  useEffect(() => {
    if (!sheet) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSheet(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [sheet])

  const chips = [
    filters.agentId && {
      key: 'agent',
      label: agentOptions.find((o) => o.v === filters.agentId)?.label ?? '',
      clear: () => setAgent('all')
    },
    filters.type && { key: 'type', label: t(`types.${filters.type}`), clear: () => setType('all') },
    filters.publiclyShared && { key: 'public', label: t('publiclyShared'), clear: () => setPublic(false) }
  ].filter((chip): chip is { key: string; label: string; clear: () => void } => Boolean(chip))

  return (
    <>
      <div className="mb-4 hidden flex-wrap items-center gap-[10px] desktop:flex" data-artifacts-filters="">
        <FilterMenu
          label={t('agent')}
          value={filters.agentId ?? 'all'}
          options={agentOptions}
          onPick={setAgent}
          testId="agent"
        />
        <FilterMenu
          label={t('type')}
          value={filters.type ?? 'all'}
          options={typeOptions}
          onPick={setType}
          testId="type"
        />
        <button
          type="button"
          className={filters.publiclyShared ? 'selbtn on' : 'selbtn'}
          aria-pressed={filters.publiclyShared}
          data-filter="public"
          onClick={() => setPublic(!filters.publiclyShared)}
        >
          <span className="flex h-[18px] w-[18px] flex-none items-center justify-center">
            <Icon
              name={filters.publiclyShared ? 'square-check' : 'square'}
              size={14}
              color={filters.publiclyShared ? 'var(--brand)' : 'var(--text-tertiary)'}
            />
          </span>
          <span className="lbl">{t('publiclyShared')}</span>
        </button>
        {active && (
          <button type="button" className="lnk ml-auto text-(--text-tertiary)" onClick={() => onFilters(cleared)}>
            <Icon name="x" size={13} />
            {t('clearFilters')}
          </button>
        )}
      </div>
      {chips.length > 0 && (
        <div className="mb-2 flex items-center gap-2 overflow-x-auto border-b border-(--border-subtle) px-4 py-[10px] desktop:hidden [scrollbar-width:none]">
          {chips.map((chip) => (
            <span
              key={chip.key}
              className="inline-flex h-8 flex-none items-center gap-1 whitespace-nowrap rounded-full border border-(--border-default) bg-(--surface-active) pr-[5px] pl-[11px] font-sans text-[12.5px] font-medium leading-normal text-(--text-primary)"
            >
              {chip.label}
              <button
                type="button"
                aria-label={t('clearFilter', { filter: chip.label })}
                onClick={chip.clear}
                className="inline-flex h-[18px] w-[18px] cursor-pointer items-center justify-center border-0 bg-transparent text-(--text-tertiary)"
              >
                <Icon name="x" size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {sheet && (
        <div className="msheet-scrim desktop:hidden" onClick={() => setSheet(false)}>
          <div
            className="max-h-[88vh] w-full overflow-y-auto rounded-t-2xl bg-(--surface-card) px-4 pt-2 pb-3 shadow-(--shadow-xl)"
            data-artifacts-filter-sheet=""
            onClick={(e) => e.stopPropagation()}
          >
            <div className="msheet-handle" />
            <div className="flex items-center pt-[2px] pb-1">
              <span className="flex-1 font-sans text-[15px] font-semibold leading-normal">{t('filterTitle')}</span>
              {active && (
                <button
                  type="button"
                  className="h-8 border-0 bg-transparent px-[10px] font-sans text-[13px] font-semibold leading-normal text-(--brand)"
                  onClick={() => onFilters(cleared)}
                >
                  {t('clearFilters')}
                </button>
              )}
            </div>
            <PillRow
              first
              label={t('agent')}
              options={agentOptions}
              value={filters.agentId ?? 'all'}
              onPick={setAgent}
            />
            <PillRow label={t('type')} options={typeOptions} value={filters.type ?? 'all'} onPick={setType} />
            <PillRow
              label={t('sharing')}
              options={publicOptions}
              value={filters.publiclyShared ? 'public' : 'any'}
              onPick={(v) => setPublic(v === 'public')}
            />
            <button
              type="button"
              className="mt-[18px] flex h-[46px] w-full items-center justify-center rounded-[10px] border-0 bg-(--brand) font-sans text-[14px] font-semibold leading-normal text-white"
              onClick={() => setSheet(false)}
            >
              {t('showResults')}
            </button>
            <div className="msheet-home">
              <span className="home-pill" />
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function FilterMenu({
  label,
  value,
  options,
  onPick,
  testId
}: {
  label: string
  value: string
  options: FilterOption[]
  onPick: (v: string) => void
  testId: string
}) {
  const selected = options.find((option) => option.v === value) ?? options[0]!
  return (
    <AnchoredFlyout
      ariaLabel={label}
      width={240}
      align="start"
      estimatedHeight={Math.min(320, options.length * 36 + 12)}
      className="max-h-[320px]"
      triggerClassName="flex"
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className={open ? 'selbtn on' : 'selbtn'}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={`${label}: ${selected.label}`}
          data-filter={testId}
          onClick={toggle}
        >
          <span className="flex h-[18px] w-[18px] flex-none items-center justify-center">
            <Icon name={selected.icon ?? 'bot'} size={15} color="var(--text-tertiary)" />
          </span>
          <span className="lbl">{selected.label}</span>
        </button>
      )}
    >
      {({ close }) =>
        options.map((option) => (
          <button
            key={option.v}
            type="button"
            role="menuitemradio"
            aria-checked={option.v === value}
            className="dmi"
            data-option={option.v}
            onClick={() => {
              close(true)
              if (option.v !== value) onPick(option.v)
            }}
          >
            {option.icon ? <Icon name={option.icon} size={15} /> : <span className="w-[15px] flex-none" />}
            <span className="min-w-0 flex-1 truncate">{option.label}</span>
            {option.v === value && <Icon name="check" size={14} color="var(--brand)" />}
          </button>
        ))
      }
    </AnchoredFlyout>
  )
}

function PillRow({
  label,
  options,
  value,
  onPick,
  first
}: {
  label: string
  options: FilterOption[]
  value: string
  onPick: (v: string) => void
  first?: boolean
}) {
  return (
    <>
      <div
        className={`${first ? 'mt-3' : 'mt-4'} mb-[7px] font-mono text-[10.5px] font-semibold uppercase leading-none tracking-[.08em] text-(--text-tertiary)`}
      >
        {label}
      </div>
      <div className="-mx-4 flex flex-nowrap gap-2 overflow-x-auto px-4 pb-[2px] [scrollbar-width:none]">
        {options.map((option) => (
          <button
            key={option.v}
            type="button"
            aria-pressed={option.v === value}
            onClick={() => onPick(option.v)}
            className={`inline-flex h-[34px] flex-none items-center gap-[7px] whitespace-nowrap rounded-full border px-[14px] font-sans text-[13px] leading-none ${
              option.v === value
                ? 'border-(--brand) bg-(--brand) font-semibold text-white'
                : 'border-(--border-default) bg-(--surface-card) font-medium text-(--text-secondary)'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </>
  )
}

const SHARE_GRID = 'grid-cols-[minmax(0,2.2fr)_1.1fr_.6fr_1.1fr_.9fr_32px] gap-3'

function PublicShares() {
  const t = useTranslations('Artifacts.manage')
  const format = useFormatter()
  const { activeOrg, orgPath } = useOrgs()
  const ownerName = useOwnerName()
  const [dialog, setDialog] = useState<Dialog>(null)
  const list = usePagedRows<OrgArtifactShareDto>(
    (cursor) => consoleKeys.orgArtifactShares(activeOrg?.id, cursor),
    async ([, orgId, , cursor]) => {
      const page = await listOrgArtifactShares({ orgId, limit: ARTIFACTS_PAGE_SIZE, ...(cursor ? { cursor } : {}) })
      return { rows: page.shares, nextCursor: page.nextCursor }
    }
  )
  const refresh = () => void list.mutate()
  // Who last turned the link on; a link turned off and on again names the second sharer.
  const creatorName = (share: OrgArtifactShareDto) => {
    const by = share.enabledBy
    if (by.displayName || by.email) return (by.displayName || by.email)!
    if (by.platform) return platformLabel(by.platform)?.name ?? by.platform
    return t('owner.unknown')
  }

  if (list.error instanceof ApiError && list.error.code === ARTIFACTS_NOT_ENABLED) return <NotEnabled />

  const itemsFor = (share: OrgArtifactShareDto): RowMenuItem[] => {
    const can = moderationActions(share)
    return [
      ...(can.open
        ? [
            {
              key: 'open',
              label:
                share.revision === null ? t('actions.open') : t('actions.openRevision', { number: share.revision }),
              icon: 'external-link',
              href: orgPath(moderatedSharePath(share))
            }
          ]
        : []),
      {
        key: 'revoke',
        label: t('public.revoke'),
        icon: 'link-horizontal-off',
        onSelect: () => setDialog({ kind: 'revoke', share })
      },
      ...(can.reset
        ? [
            {
              key: 'reset',
              label: t('public.reset'),
              icon: 'refresh-cw',
              onSelect: () => setDialog({ kind: 'reset', share })
            }
          ]
        : []),
      {
        key: 'delete',
        label: t('public.deleteArtifact'),
        icon: 'trash',
        danger: true,
        onSelect: () => setDialog({ kind: 'deleteModerated', share })
      }
    ]
  }

  return (
    <>
      <p className="mt-0 mb-3 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary) max-desktop:mx-4">
        {t('public.description')}
      </p>
      {list.loading ? (
        <div className="card max-desktop:mx-4">
          <LoadingState size={22} padding={28} />
        </div>
      ) : list.rows.length === 0 && list.error !== undefined ? (
        list.error instanceof ApiError && list.error.code === ARTIFACT_MODERATION_FORBIDDEN ? (
          <StateCard icon="lock" title={t('public.forbidden')} state="forbidden" />
        ) : (
          <StateCard icon="triangle-exclamation-point" title={t('public.loadFailed')} state="failed" warn>
            <Button variant="secondary" size="sm" onClick={refresh}>
              {t('retry')}
            </Button>
          </StateCard>
        )
      ) : list.rows.length === 0 ? (
        <StateCard icon="globe" title={t('public.empty.title')} state="empty">
          <StateText>{t('public.empty.description')}</StateText>
        </StateCard>
      ) : (
        <>
          <div
            className="card max-desktop:mx-4 max-desktop:overflow-hidden max-desktop:rounded-lg"
            data-public-shares=""
          >
            <div className={`row h ${SHARE_GRID} hidden desktop:grid`}>
              <span>{t('public.columns.artifact')}</span>
              <span>{t('columns.owner')}</span>
              <span>{t('public.columns.revision')}</span>
              <span>{t('public.columns.createdBy')}</span>
              <span>{t('public.columns.sharedAt')}</span>
              <span />
            </div>
            {list.rows.map((share, index) => {
              const can = moderationActions(share)
              const when = format.dateTime(new Date(share.updatedAt), { dateStyle: 'medium' })
              const linkKind = share.revision === null ? t('revisionsDialog.latest') : `r${share.revision}`
              const title = (
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-[6px]">
                    <span className="truncate font-sans text-[13px] font-semibold leading-normal max-desktop:text-[14px]">
                      {share.artifact.title}
                    </span>
                    {!can.open && (
                      <span className="inline-flex flex-none" title={t('public.cannotView')}>
                        <Icon name="lock" size={12} color="var(--text-tertiary)" />
                      </span>
                    )}
                  </span>
                  <span className="block truncate font-mono text-[11px] font-normal leading-normal text-(--text-tertiary) max-desktop:hidden">
                    {share.displayTail}
                  </span>
                  <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
                    {`${linkKind} · ${ownerName(share.artifact.owner)}`}
                  </span>
                  <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
                    {t('public.sharedBy', { name: creatorName(share), date: when })}
                  </span>
                </span>
              )
              return (
                <div
                  key={share.id}
                  data-public-share={share.id}
                  className={`row ${SHARE_GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
                    index === 0 ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
                  }`}
                >
                  {can.open ? (
                    <Link
                      href={orgPath(moderatedSharePath(share))}
                      className="flex min-w-0 items-center gap-[10px] text-(--text-primary) no-underline max-desktop:flex-1"
                    >
                      <ShareTile />
                      {title}
                    </Link>
                  ) : (
                    <div className="flex min-w-0 items-center gap-[10px] text-(--text-primary) max-desktop:flex-1">
                      <ShareTile />
                      {title}
                    </div>
                  )}
                  <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
                    {ownerName(share.artifact.owner)}
                  </span>
                  <span
                    data-public-share-kind={share.kind}
                    className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
                  >
                    {linkKind}
                  </span>
                  <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
                    {creatorName(share)}
                  </span>
                  <span
                    title={new Date(share.updatedAt).toLocaleString()}
                    className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
                  >
                    {when}
                  </span>
                  <span className="flex justify-end">
                    <ArtifactRowMenu title={share.artifact.title} items={itemsFor(share)} />
                  </span>
                </div>
              )
            })}
          </div>
          {list.error !== undefined ? (
            <div role="alert" className="mt-3 text-center font-sans text-[12.5px] text-(--status-error)">
              {t('public.loadFailed')}
            </div>
          ) : list.more || list.loadingMore ? (
            <div className="mt-3 flex justify-center max-desktop:px-4">
              <button
                type="button"
                className="lnk text-[12px]"
                data-artifacts-more=""
                disabled={list.loadingMore}
                onClick={list.loadMore}
              >
                {list.loadingMore ? t('loadingMore') : t('loadMore')}
              </button>
            </div>
          ) : null}
        </>
      )}
      {dialog?.kind === 'revoke' && (
        <RevokePublicShareDialog share={dialog.share} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'reset' && (
        <ResetPublicShareDialog share={dialog.share} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'deleteModerated' && (
        <DeleteArtifactDialog artifact={dialog.share.artifact} onDone={refresh} onClose={() => setDialog(null)} />
      )}
    </>
  )
}

const FOLDER_GRID = 'grid-cols-[minmax(0,2.2fr)_1.1fr_1.1fr_.9fr_32px] gap-3'

/** The review page's public folders (§6.3, §15): turned off or reset without opening them. */
function PublicFolders() {
  const t = useTranslations('Artifacts.manage')
  const format = useFormatter()
  const { activeOrg, orgPath } = useOrgs()
  const ownerName = useOwnerName()
  const [dialog, setDialog] = useState<{ kind: 'revoke' | 'reset'; share: OrgArtifactFolderShareDto } | null>(null)
  const list = usePagedRows<OrgArtifactFolderShareDto>(
    (cursor) => consoleKeys.orgArtifactFolderShares(activeOrg?.id, cursor),
    async ([, orgId, , cursor]) => {
      const page = await listOrgArtifactFolderShares({
        orgId,
        limit: ARTIFACTS_PAGE_SIZE,
        ...(cursor ? { cursor } : {})
      })
      return { rows: page.shares, nextCursor: page.nextCursor }
    }
  )
  const refresh = () => void list.mutate()
  // A CP before folders has no such list; the forbidden and not-enabled states are the links list's to show.
  if (list.error instanceof ApiError && [403, 404, 409].includes(list.error.status)) return null
  const folderPath = (share: OrgArtifactFolderShareDto) => `/artifacts?folder=${encodeURIComponent(share.folder.id)}`
  const by = (share: OrgArtifactFolderShareDto) =>
    share.enabledBy.displayName || share.enabledBy.email || t('owner.unknown')
  const itemsFor = (share: OrgArtifactFolderShareDto): RowMenuItem[] => [
    ...(share.folder.viewerCanView
      ? [{ key: 'open', label: t('public.openFolder'), icon: 'external-link', href: orgPath(folderPath(share)) }]
      : []),
    {
      key: 'revoke',
      label: t('public.revoke'),
      icon: 'link-horizontal-off',
      onSelect: () => setDialog({ kind: 'revoke', share })
    },
    { key: 'reset', label: t('public.reset'), icon: 'refresh-cw', onSelect: () => setDialog({ kind: 'reset', share }) }
  ]

  return (
    <section className="mt-8" data-public-folders="">
      <h2 className="mt-0 mb-1 font-sans text-[14px] font-semibold leading-normal text-(--text-primary) max-desktop:mx-4">
        {t('public.foldersTitle')}
      </h2>
      <p className="mt-0 mb-3 font-sans text-[12.5px] font-normal leading-[1.5] text-(--text-tertiary) max-desktop:mx-4">
        {t('public.foldersDescription')}
      </p>
      {list.loading ? (
        <div className="card max-desktop:mx-4">
          <LoadingState size={22} padding={28} />
        </div>
      ) : list.rows.length === 0 && list.error !== undefined ? (
        <StateCard icon="triangle-exclamation-point" title={t('public.foldersLoadFailed')} state="failed" warn>
          <Button variant="secondary" size="sm" onClick={refresh}>
            {t('retry')}
          </Button>
        </StateCard>
      ) : list.rows.length === 0 ? (
        <StateCard icon="folder" title={t('public.foldersEmpty')} state="empty" />
      ) : (
        <>
          <div className="card max-desktop:mx-4 max-desktop:overflow-hidden max-desktop:rounded-lg">
            <div className={`row h ${FOLDER_GRID} hidden desktop:grid`}>
              <span>{t('public.folderColumn')}</span>
              <span>{t('columns.owner')}</span>
              <span>{t('public.columns.createdBy')}</span>
              <span>{t('public.columns.sharedAt')}</span>
              <span />
            </div>
            {list.rows.map((share, index) => {
              const when = format.dateTime(new Date(share.updatedAt), { dateStyle: 'medium' })
              const name = (
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-[6px]">
                    <span className="truncate font-sans text-[13px] font-semibold leading-normal max-desktop:text-[14px]">
                      {share.folder.name}
                    </span>
                    {!share.folder.viewerCanView && (
                      <span className="inline-flex flex-none" title={t('public.cannotViewFolder')}>
                        <Icon name="lock" size={12} color="var(--text-tertiary)" />
                      </span>
                    )}
                  </span>
                  <span className="block truncate font-mono text-[11px] font-normal leading-normal text-(--text-tertiary) max-desktop:hidden">
                    {share.displayTail}
                  </span>
                  <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
                    {`${ownerName(share.folder.owner)} · ${t('public.sharedBy', { name: by(share), date: when })}`}
                  </span>
                </span>
              )
              const tile = (
                <span className="flex h-8 w-8 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken)">
                  <Icon name="folder" size={16} color="var(--text-tertiary)" />
                </span>
              )
              return (
                <div
                  key={share.id}
                  data-public-folder={share.folder.id}
                  className={`row ${FOLDER_GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
                    index === 0 ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
                  }`}
                >
                  {share.folder.viewerCanView ? (
                    <Link
                      href={orgPath(folderPath(share))}
                      className="flex min-w-0 items-center gap-[10px] text-(--text-primary) no-underline max-desktop:flex-1"
                    >
                      {tile}
                      {name}
                    </Link>
                  ) : (
                    <div className="flex min-w-0 items-center gap-[10px] text-(--text-primary) max-desktop:flex-1">
                      {tile}
                      {name}
                    </div>
                  )}
                  <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
                    {ownerName(share.folder.owner)}
                  </span>
                  <span className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block">
                    {by(share)}
                  </span>
                  <span
                    title={new Date(share.updatedAt).toLocaleString()}
                    className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
                  >
                    {when}
                  </span>
                  <span className="flex justify-end">
                    <ArtifactRowMenu title={share.folder.name} items={itemsFor(share)} />
                  </span>
                </div>
              )
            })}
          </div>
          {list.more || list.loadingMore ? (
            <div className="mt-3 flex justify-center max-desktop:px-4">
              <button type="button" className="lnk text-[12px]" disabled={list.loadingMore} onClick={list.loadMore}>
                {list.loadingMore ? t('loadingMore') : t('loadMore')}
              </button>
            </div>
          ) : null}
        </>
      )}
      {dialog?.kind === 'revoke' && (
        <RevokePublicFolderDialog share={dialog.share} onDone={refresh} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'reset' && (
        <ResetPublicFolderDialog share={dialog.share} onDone={refresh} onClose={() => setDialog(null)} />
      )}
    </section>
  )
}

function ShareTile() {
  return (
    <span className="flex h-8 w-8 flex-none items-center justify-center rounded-md border border-(--border-subtle) bg-(--surface-sunken)">
      <Icon name="globe" size={16} color="var(--text-tertiary)" />
    </span>
  )
}
