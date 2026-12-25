'use client'

// The Artifacts page (`/artifacts`, artifacts.md §6.3, §11.5, §15): All artifacts, My artifacts as a folder tree, Shared with me, and organization owners' public links.
import { useCallback, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import useSWR, { useSWRConfig } from 'swr'
import useSWRInfinite from 'swr/infinite'
import { useFormatter, useTranslations } from 'next-intl'
import { Button, Icon } from '@/components/ui'
import { RadioGroup, RadioItem } from '@/components/ui/RadioGroup'
import { BottomSheet } from '@/components/ui/BottomSheet'
import { AgentIconView, LoadingState, OrgIconView } from '@/components/marks'
import { useMobileFilterSlot } from '@/components/console/Shell'
import { FilterSelect, type FilterOption } from '@/components/console/FilterSelect'
import { AgentCell } from '@/components/console/AgentCell'
import { ShareAvatar } from '@/components/console/VisibilityField'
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
import { ArtifactRowMenu, type RowMenuItem } from '@/components/console/artifact/ArtifactRowMenu'
import { ArtifactPath, ArtifactPathCrumb } from '@/components/console/artifact/ArtifactPath'
import { useArtifactEdit, useArtifactEditLabel } from '@/components/console/artifact/ArtifactEdit'
import {
  ArtifactUploadButton,
  ArtifactUploadList,
  useArtifactUploads,
  type UploadFolder
} from '@/components/console/artifact/ArtifactUploads'
import { useArtifactFolder } from '@/components/console/artifact/useArtifactFolder'
import {
  DeleteArtifactDialog,
  RenameArtifactDialog,
  ResetPublicFolderDialog,
  ResetPublicShareDialog,
  RevokePublicFolderDialog,
  RevokePublicShareDialog
} from '@/components/console/artifact/ArtifactManageDialogs'
import {
  ApiError,
  listArtifactFolders,
  listArtifacts,
  listOrgArtifactFolderShares,
  listOrgArtifactShares
} from '@/lib/api'
import {
  ARTIFACT_FOLDER_COLOR,
  ARTIFACT_KIND_COLOR,
  ARTIFACT_KIND_ICON,
  ARTIFACTS_NOT_ENABLED,
  artifactKindInk,
  artifactKindTint,
  artifactPath,
  artifactsContentDomain,
  type ArtifactDto,
  type ArtifactFolderDto,
  type ArtifactKind,
  type ArtifactPerson,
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
  artifactsPageQuery,
  clearedArtifactFilters,
  folderPlace,
  folderRowActions,
  followNextPage,
  moderatedSharePath,
  moderationActions,
  parseArtifactFilterKey,
  readArtifactFilters,
  rowKind,
  readArtifactsTab,
  uniqueRows,
  type ArtifactsPageFilters,
  type ArtifactsPagePlace,
  type ArtifactsPageTab
} from '@/lib/artifacts-page'
import { uploadReachOf } from '@/lib/artifact-upload'
import { agentLabel } from '@/lib/data'
import { useConsoleData } from '@/lib/data-context'
import { orgColor, useOrgs } from '@/lib/org-context'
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

type OpenFolder = ReturnType<typeof useArtifactFolder>

export default function ArtifactsView() {
  const params = useSearchParams()
  const router = useRouter()
  const { myRole, orgPath } = useOrgs()
  // A deployment without artifacts reads nothing (artifacts.md §12).
  const enabled = artifactsContentDomain() !== undefined
  const isOrgOwner = myRole === 'owner'
  const tab: ArtifactsPageTab = isOrgOwner ? readArtifactsTab(params) : 'artifacts'
  const read = readArtifactFilters(params)
  // The open folder; a folder's link without a place names the place from the folder (§15).
  const folder = useArtifactFolder(tab === 'artifacts' && enabled ? read.folderId : null)
  const filters: ArtifactsPageFilters = {
    ...read,
    place: read.folderId ? folderPlace(params.get('place') === null ? null : read.place, folder.data) : read.place
  }
  // Held here so moving between folders keeps them.
  const uploads = useArtifactUploads()
  const navigate = useCallback(
    (next: ArtifactsPageFilters, nextTab: ArtifactsPageTab) => {
      const query = artifactsPageQuery(next, nextTab)
      router.replace(orgPath(query ? `/artifacts?${query}` : '/artifacts'), { scroll: false })
    },
    [orgPath, router]
  )

  if (!enabled) return <NotEnabled />

  const places: Places = {
    current: tab === 'public' ? 'public' : filters.place,
    withPublic: isOrgOwner,
    onPlace: (place) =>
      place === 'public'
        ? navigate({ ...filters, folderId: null }, 'public')
        : navigate({ ...filters, place, folderId: null }, 'artifacts')
  }
  return (
    <div className="wrap max-desktop:pt-3 max-desktop:pb-24">
      {tab === 'public' ? (
        <>
          <LocationBar places={places} />
          <ArtifactFilters places={places} filters={filters} onFilters={(next) => navigate(next, 'artifacts')} />
          <PublicShares />
          <PublicFolders />
        </>
      ) : (
        <ArtifactList
          places={places}
          filters={filters}
          folder={folder}
          uploads={<ArtifactUploadList uploads={uploads} />}
          onUpload={uploads.add}
          onFilters={(next) => navigate(next, 'artifacts')}
        />
      )}
      {uploads.dialog}
    </div>
  )
}

type PlaceNav = ArtifactsPagePlace | 'public'
/** Where the page looks: one of its places, or organization owners' Public links (§11.5). */
type Places = { current: PlaceNav; withPublic: boolean; onPlace: (place: PlaceNav) => void }

const PLACE_ICON: Record<PlaceNav, string> = { all: 'layers', mine: 'user', shared: 'users', public: 'globe' }

function usePlaceOptions(places: Places): { options: FilterOption[]; publicLinks: FilterOption[] } {
  const t = useTranslations('Artifacts.manage.places')
  const option = (place: PlaceNav): FilterOption => ({ v: place, label: t(place), face: catFace(PLACE_ICON[place]) })
  return { options: ARTIFACT_PLACES.map(option), publicLinks: places.withPublic ? [option('public')] : [] }
}

const CARET =
  'flex h-[22px] w-5 flex-none cursor-pointer items-center justify-center rounded-xs border-0 bg-transparent p-0 text-(--text-tertiary) transition-colors hover:bg-(--surface-hover) hover:text-(--text-primary) focus-visible:shadow-(--focus-ring) focus-visible:outline-none'
const CARET_ON =
  'flex h-[22px] w-5 flex-none cursor-pointer items-center justify-center rounded-xs border-0 bg-(--surface-hover) p-0 text-(--text-primary) transition-colors focus-visible:shadow-(--focus-ring) focus-visible:outline-none'
const PLACE_LABEL =
  '-ml-[6px] max-w-[180px] flex-none cursor-pointer truncate rounded-sm border-0 bg-transparent py-[2px] pr-[2px] pl-[6px] font-sans text-[13px] font-semibold leading-normal text-(--text-primary) transition-colors hover:bg-(--surface-hover) focus-visible:shadow-(--focus-ring) focus-visible:outline-none'

/** The path's first crumb, in place of a rail: the place, then a caret opening the place menu; Public links sits under a divider for organization owners. */
function PlaceSwitcher({ places, rootHref }: { places: Places; rootHref?: string }) {
  const t = useTranslations('Artifacts.manage')
  const tf = useTranslations('Artifacts.folders')
  const { options, publicLinks } = usePlaceOptions(places)
  const place = t(`places.${places.current}`)
  const switchLabel = tf('switchLocation')
  return (
    <>
      {/* Inside a folder the place links to its top level; at the top level it opens the menu, and a phone's filter sheet switches it. */}
      {rootHref ? (
        <ArtifactPathCrumb link={{ id: 'root', label: place, href: rootHref }} fit="scroll" />
      ) : (
        <span aria-current="page" className="min-w-0 truncate font-semibold text-(--text-primary) desktop:hidden">
          {place}
        </span>
      )}
      <span className="hidden flex-none items-center desktop:flex">
        <FilterSelect
          value={places.current}
          onChange={(v) => places.onPlace(v as PlaceNav)}
          options={options}
          groups={publicLinks.length > 0 ? [{ label: '', options: publicLinks }] : undefined}
          ariaLabel={t('place')}
          searchable={false}
          trigger={(props, open) => (
            <>
              {rootHref ? null : (
                <button {...props} aria-current="page" title={place} data-crumb="root" className={PLACE_LABEL}>
                  {place}
                </button>
              )}
              <button
                {...props}
                aria-label={switchLabel}
                title={switchLabel}
                data-filter="place"
                className={open ? CARET_ON : CARET}
              >
                <Icon name="chevron-down" size={13} />
              </button>
            </>
          )}
        />
      </span>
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
  | { kind: 'rename' | 'delete' | 'share'; row: OrgArtifactDto }
  | { kind: 'shareFolder' | 'renameFolder' | 'deleteFolder'; folder: ArtifactFolderDto }
  | { kind: 'move'; subject: MoveSubject }
  | { kind: 'createFolder' }
  | { kind: 'revoke' | 'reset'; share: OrgArtifactShareDto }
  | { kind: 'deleteModerated'; share: OrgArtifactShareDto }
  | null

const GRID = 'grid-cols-[minmax(0,2.8fr)_1.1fr_1.1fr_.9fr_.7fr_32px] gap-3'

type ArtifactListProps = {
  places: Places
  filters: ArtifactsPageFilters
  folder: OpenFolder
  /** The page's uploads, between the filters and the list. */
  uploads: ReactNode
  onUpload: (files: File[], folder: UploadFolder) => void
  onFilters: (next: ArtifactsPageFilters) => void
}

function ArtifactList(props: ArtifactListProps) {
  const filterKey = artifactFilterKey(props.filters)
  // A new filter set or folder starts over at one page.
  return <ArtifactListBody key={filterKey} {...props} filterKey={filterKey} />
}

const FOLDER_PAGE_SIZE = 100

function ArtifactListBody({
  places,
  filters,
  filterKey,
  folder,
  uploads,
  onUpload,
  onFilters
}: ArtifactListProps & { filterKey: string }) {
  const t = useTranslations('Artifacts.manage')
  const tf = useTranslations('Artifacts.folders')
  const { activeOrg, myRole, orgPath } = useOrgs()
  const { mutate } = useSWRConfig()
  const [dialog, setDialog] = useState<Dialog>(null)
  const editor = useArtifactEdit()
  const editLabel = useArtifactEditLabel()
  const { data: listVersion = 0, mutate: bumpListVersion } = useSWR<number>(
    consoleKeys.orgArtifactListVersion(activeOrg?.id),
    null
  )
  const list = usePagedRows<OrgArtifactDto>(
    (cursor) => consoleKeys.orgArtifacts(activeOrg?.id, filterKey, listVersion, cursor),
    async ([, orgId, , key, , cursor]) => {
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
  const refreshFolders = () => {
    void folders.mutate()
    // A folder's name, place or sharing shows in its breadcrumbs and in what Share dialogs inherit.
    void mutate((key) => Array.isArray(key) && (key[2] === 'artifact-folder' || key[2] === 'artifact-folder-chain'))
  }
  const refresh = () => {
    void list.mutate()
    refreshFolders()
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

  // New folder and Upload: any member but a Viewer at their own top level, which All artifacts holds too, and in a folder they can add to (rule 10).
  const canCreate =
    myRole !== 'viewer' && (filters.folderId ? open?.permissions.addTo === true : filters.place !== 'shared')
  // Only one's own items in All or My artifacts are known to be at the top level; elsewhere a hidden folder above reads as unknown.
  const topLevelOf = (item: { viewerIsOwner: boolean }): null | undefined =>
    !filters.folderId && (filters.place === 'mine' || (filters.place === 'all' && item.viewerIsOwner))
      ? null
      : undefined
  const moveSubjectOf = (row: OrgArtifactDto): MoveSubject => ({
    kind: 'artifact',
    id: row.id,
    folderId: row.folder?.id ?? filters.folderId ?? topLevelOf(row),
    title: row.title,
    viewerIsOwner: row.viewerIsOwner
  })
  const folderItems = (target: ArtifactFolderDto, here: boolean): RowMenuItem[] => {
    const can = folderRowActions(target)
    const items: RowMenuItem[] = here
      ? []
      : [{ key: 'open', label: t('actions.open'), icon: 'folder-open', href: folderHref(target.id) }]
    // The product keeps the Notes and Meeting Notes folders, so each offers only a link to it (notes.md D12).
    if (target.kind) {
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
              parentId: target.path.at(-1)?.id ?? (here ? undefined : (filters.folderId ?? topLevelOf(target))),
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
    const show = (kind: 'rename' | 'delete' | 'share') => () => setDialog({ kind, row })
    const items: RowMenuItem[] = [
      { key: 'open', label: t('actions.open'), icon: 'external-link', href: orgPath(artifactPath(row.id)) }
    ]
    // A row shows the latest revision, so it is Open session or the CP's Fork (§11.7).
    const chosen = editor.button(row, row.latest.number)
    const edit = editLabel(chosen)
    if (edit) items.push({ key: chosen.kind, ...edit, onSelect: () => editor.begin(row, row.latest.number) })
    items.push({ key: 'share', label: t('actions.share'), icon: 'share', onSelect: show('share') })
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
  const actions = canCreate ? (
    <>
      <span className="flex flex-none" data-artifact-new-folder="">
        <Button variant="secondary" size="sm" ariaLabel={tf('new')} onClick={() => setDialog({ kind: 'createFolder' })}>
          <Icon name="folder-plus" size={14} />
          {/* A phone keeps only the icon, so the folder path beside it stays readable. */}
          <span className="max-desktop:hidden">{tf('new')}</span>
        </Button>
      </span>
      <ArtifactUploadButton
        onFiles={(files) => onUpload(files, open ? { id: open.id, name: open.name, reach: uploadReachOf(open) } : null)}
      />
    </>
  ) : null

  return (
    <>
      <LocationBar
        places={places}
        {...(filters.folderId
          ? {
              folder: {
                open,
                rootHref: pageHref({ ...filters, folderId: null }),
                folderHref,
                items: open ? folderItems(open, true) : []
              }
            }
          : {})}
        action={actions}
      />
      <ArtifactFilters places={places} filters={filters} onFilters={onFilters} />
      {uploads}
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
              <span>{t('columns.agent')}</span>
              <span>{t('columns.owner')}</span>
              <span>{t('columns.updated')}</span>
              <span>{t('columns.size')}</span>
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
      {dialog?.kind === 'share' && (
        <ArtifactShareDialog
          artifact={dialog.row}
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
      {dialog?.kind === 'move' && (
        <MoveDialog
          item={dialog.subject}
          onDone={() => {
            if (dialog.subject.kind === 'folder') return refresh()
            // A move changes artifact lists in other locations and filters, including lists that are unmounted.
            void bumpListVersion((version = 0) => version + 1, { revalidate: false })
            refreshFolders()
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </>
  )
}

/** An open folder's place in the location bar, and what its own menu offers. */
type OpenFolderCrumbs = {
  open: ArtifactFolderDto | undefined
  rootHref: string
  folderHref: (id: string) => string
  items: RowMenuItem[]
}

const FOLDER_NAME =
  '-ml-1 flex min-w-0 cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent py-[2px] pr-[2px] pl-1 font-sans text-[13px] font-semibold leading-normal text-(--text-primary) transition-colors hover:bg-(--surface-hover) focus-visible:shadow-(--focus-ring) focus-visible:outline-none'
const FOLDER_NAME_ON =
  '-ml-1 flex min-w-0 cursor-pointer items-center gap-1 rounded-sm border-0 bg-(--surface-hover) py-[2px] pr-[2px] pl-1 font-sans text-[13px] font-semibold leading-normal text-(--text-primary) transition-colors focus-visible:shadow-(--focus-ring) focus-visible:outline-none'

/** Above the list everywhere on the page: the folder path, whose open folder's name opens its actions, then New folder and Upload. */
function LocationBar({ places, folder, action }: { places: Places; folder?: OpenFolderCrumbs; action?: ReactNode }) {
  const open = folder?.open
  return (
    <div className="mb-3 flex min-h-[34px] min-w-0 items-center gap-2 max-desktop:mx-4" data-artifact-location-bar="">
      {/* A folder whose parent the person cannot see has no folder crumbs above it (§15). */}
      <ArtifactPath
        root={<PlaceSwitcher places={places} {...(folder ? { rootHref: folder.rootHref } : {})} />}
        folders={
          open && folder
            ? open.path.map((above) => ({ id: above.id, label: above.name, href: folder.folderHref(above.id) }))
            : []
        }
        current={open && folder ? <OpenFolderName name={open.name} items={folder.items} /> : undefined}
        fit="scroll"
        className="-ml-[6px] min-w-0 flex-1 overflow-x-auto pl-[6px] [scrollbar-width:none]"
      />
      {action}
    </div>
  )
}

/** The open folder, last on the path; its name opens the folder's actions when the person has any. */
function OpenFolderName({ name, items }: { name: string; items: RowMenuItem[] }) {
  if (items.length === 0)
    return (
      <span
        aria-current="page"
        title={name}
        data-crumb="current"
        className="min-w-0 truncate font-semibold text-(--text-primary)"
      >
        {name}
      </span>
    )
  return (
    <ArtifactRowMenu
      title={name}
      items={items}
      triggerClassName="flex min-w-0"
      trigger={(onClick, expanded, popup) => (
        <button
          type="button"
          aria-current="page"
          aria-haspopup={popup}
          aria-expanded={expanded}
          title={name}
          data-crumb="current"
          data-folder-actions=""
          onClick={onClick}
          className={expanded ? FOLDER_NAME_ON : FOLDER_NAME}
        >
          <span className="min-w-0 truncate">{name}</span>
          <Icon name="chevron-down" size={13} color="var(--text-tertiary)" className="flex-none" />
        </button>
      )}
    />
  )
}

/** A row opens like the console's other lists: a click anywhere but its own controls follows its link. */
function rowOpen(href: string | null, router: { push: (href: string) => void }) {
  if (!href) return { click: '', handlers: {} }
  // A dialog the row menu opens bubbles through React from outside the row, and selecting text is not a click.
  const ignored = (e: MouseEvent<HTMLDivElement>) =>
    !e.currentTarget.contains(e.target as Node) ||
    (e.target as Element).closest('a, button, input, [role="menu"], [role="menuitem"]') !== null ||
    Boolean(window.getSelection()?.toString())
  return {
    click: 'click',
    handlers: {
      onClick: (e: MouseEvent<HTMLDivElement>) => {
        if (e.defaultPrevented || ignored(e)) return
        if (e.metaKey || e.ctrlKey) window.open(href, '_blank', 'noopener')
        else router.push(href)
      },
      onAuxClick: (e: MouseEvent<HTMLDivElement>) => {
        if (e.button === 1 && !ignored(e)) window.open(href, '_blank', 'noopener')
      }
    }
  }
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
  const tf = useTranslations('Artifacts.folders')
  const ownerName = useOwnerName()
  const updated = useUpdatedLabel()
  const open = rowOpen(href, useRouter())
  return (
    <div
      data-artifact-folder-row={folder.id}
      {...open.handlers}
      className={`row ${open.click} ${GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
        first ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
      }`}
    >
      <Link
        href={href}
        className="flex min-w-0 items-center gap-[10px] text-(--text-primary) no-underline max-desktop:flex-1"
      >
        <KindTile icon="folder" color={ARTIFACT_FOLDER_COLOR} label={tf('type')} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-sans text-[13px] font-semibold leading-normal max-desktop:text-[14px]">
            {folder.name}
          </span>
          <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
            {[tf('type'), ownerName(folder.owner, folder.viewerIsOwner), updated(folder.updatedAt)].join(' · ')}
          </span>
        </span>
      </Link>
      <span className="hidden text-[12px] text-(--text-tertiary) desktop:block">—</span>
      <PersonCell person={folder.owner} name={ownerName(folder.owner, folder.viewerIsOwner)} />
      <span
        title={new Date(folder.updatedAt).toLocaleString()}
        className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
      >
        {updated(folder.updatedAt)}
      </span>
      <span className="hidden text-[12px] text-(--text-tertiary) desktop:block">—</span>
      <span className="flex justify-end">
        <ArtifactRowMenu title={folder.name} items={items} />
      </span>
    </div>
  )
}

/** A row's type: the kind's icon in its color on a tint of it. */
function KindTile({ icon, color, label }: { icon: string; color: string; label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-kind-tile=""
      className="flex h-8 w-8 flex-none items-center justify-center rounded-[7px]"
      style={{ background: artifactKindTint(color) }}
    >
      <Icon name={icon} size={16} color={artifactKindInk(color)} />
    </span>
  )
}

/** A person column as the Share dialog marks people: a member's avatar, else a round mark; no owner is the organization's. */
function PersonCell({ person, name }: { person: ArtifactPerson | null; name: string }) {
  const { members } = useConsoleData()
  const { activeOrg } = useOrgs()
  const member = person?.userId ? members.find((m) => m.userId === person.userId) : undefined
  const icon = !person ? 'shield' : !person.userId && person.platform ? 'message-circle' : 'user'
  return (
    <span className="hidden min-w-0 items-center gap-2 desktop:flex" data-person-cell="">
      {member ? (
        <ShareAvatar member={member} account={false} size={20} fontSize={8.5} />
      ) : !person && activeOrg ? (
        <OrgIconView
          icon={activeOrg.icon}
          iconUrl={activeOrg.iconUrl}
          label={name}
          fallbackColor={orgColor(activeOrg.id)}
          size={20}
          className="rounded-[5px] text-[10px]"
        />
      ) : (
        <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full bg-(--surface-active)">
          <Icon name={icon} size={12} color="var(--text-secondary)" />
        </span>
      )}
      <span className="truncate font-sans text-[12px] text-(--text-secondary)">{name}</span>
    </span>
  )
}

/** The Owner column's words. */
function useOwnerName(): (owner: ArtifactDto['owner'], viewerIsOwner?: boolean) => string {
  const t = useTranslations('Artifacts.manage.owner')
  const { activeOrg } = useOrgs()
  return (owner, viewerIsOwner) => {
    const label = artifactOwnerLabel(owner, viewerIsOwner)
    switch (label.kind) {
      case 'you':
        return t('you')
      case 'orgOwners':
        // Organization owners hold an ownerless item for the organization, so it reads as the organization's (D21).
        return activeOrg ? (activeOrg.name ?? activeOrg.slug) : t('orgOwners')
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
  const { agents } = useConsoleData()
  const ownerName = useOwnerName()
  const updated = useUpdatedLabel()
  const producer = agents.find((agent) => agent.id === row.latest.producedBy.agentId)
  // A file a person uploaded has no agent; its Owner column says whose it is.
  const uploaded = row.latest.producedBy.agentId === null
  const producerName = uploaded ? null : producer ? agentLabel(producer) : row.latest.producedBy.name
  const href = orgPath(artifactPath(row.id))
  const open = rowOpen(href, useRouter())
  const tCard = useTranslations('Artifacts.card')
  const files = row.latest.fileCount > 1 ? tCard('files', { count: row.latest.fileCount }) : null
  const tf = useTranslations('Artifacts.folders')
  const when = new Date(row.updatedAt).toLocaleString()
  // Only a folder the viewer can see is named; one they cannot see is left out (§15).
  const folderName = !inFolderView && row.folder ? row.folder.name : null
  const kind = rowKind(row.kind)
  return (
    <div
      data-artifact-row={row.id}
      {...open.handlers}
      className={`row ${open.click} ${GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
        first ? '' : 'max-desktop:border-t max-desktop:border-(--border-subtle)'
      }`}
    >
      {/* Desktop: the title cell; phone: the whole card body, kind tile, title and meta. */}
      <Link
        href={href}
        className="flex min-w-0 items-center gap-[10px] text-(--text-primary) no-underline max-desktop:flex-1"
      >
        <KindTile icon={ARTIFACT_KIND_ICON[kind]} color={ARTIFACT_KIND_COLOR[kind]} label={t(`types.${kind}`)} />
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
            {[t(`types.${kind}`), producerName, updated(row.updatedAt)].filter(Boolean).join(' · ')}
          </span>
          <span className="block truncate font-sans text-[11.5px] font-normal leading-normal text-(--text-tertiary) desktop:hidden">
            {[ownerName(row.owner, row.viewerIsOwner), formatFileSize(row.latest.totalBytes), files]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </Link>
      {uploaded ? (
        <span className="hidden text-[12px] text-(--text-tertiary) desktop:block">—</span>
      ) : (
        <AgentCell agent={producer} name={row.latest.producedBy.name} className="hidden desktop:flex" />
      )}
      <PersonCell person={row.owner} name={ownerName(row.owner, row.viewerIsOwner)} />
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
      <span className="flex justify-end">
        <ArtifactRowMenu title={row.title} items={items} />
      </span>
    </div>
  )
}

const catFace = (name: string) => <Icon name={name} size={15} color="var(--text-tertiary)" />

function ArtifactFilters({
  places,
  filters,
  onFilters
}: {
  places: Places
  filters: ArtifactsPageFilters
  onFilters: (next: ArtifactsPageFilters) => void
}) {
  const t = useTranslations('Artifacts.manage')
  const { agents } = useConsoleData()
  const placeOptions = usePlaceOptions(places)
  // Public links lists links, not artifacts, so only the place applies there.
  const listing = places.current !== 'public'
  const active = listing && artifactFiltersActive(filters)
  const cleared = clearedArtifactFilters(filters.place)
  const agentOptions: FilterOption[] = [
    { v: 'all', label: t('allAgents'), face: catFace('bot') },
    ...agents
      .map((agent) => ({
        v: agent.id,
        label: agentLabel(agent),
        face: <AgentIconView icon={agent.icon} runtime={agent.runtime} size={18} />
      }))
      .sort((a, b) => a.label.localeCompare(b.label))
  ]
  // An agent named by the URL but no longer in the roster still reads as selected.
  if (filters.agentId && !agentOptions.some((option) => option.v === filters.agentId))
    agentOptions.push({ v: filters.agentId, label: filters.agentId.slice(0, 8), face: catFace('bot') })
  const typeOptions: FilterOption[] = [
    { v: 'all', label: t('allTypes'), face: catFace('shapes') },
    ...ARTIFACT_KINDS.map((kind) => ({
      v: kind,
      label: t(`types.${kind}`),
      face: <Icon name={ARTIFACT_KIND_ICON[kind]} size={15} color={artifactKindInk(ARTIFACT_KIND_COLOR[kind])} />
    }))
  ]
  const setAgent = (v: string) => onFilters({ ...filters, agentId: v === 'all' ? null : v })
  const setType = (v: string) => onFilters({ ...filters, type: v === 'all' ? null : (v as ArtifactKind) })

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
    listing &&
      filters.agentId && {
        key: 'agent',
        label: agentOptions.find((o) => o.v === filters.agentId)?.label ?? '',
        clear: () => setAgent('all')
      },
    listing && filters.type && { key: 'type', label: t(`types.${filters.type}`), clear: () => setType('all') }
  ].filter((chip): chip is { key: string; label: string; clear: () => void } => Boolean(chip))

  return (
    <>
      {/* Public links lists links alone, so it has no filter row; the place is the location bar's. */}
      {listing && (
        <div className="mb-4 hidden min-w-0 flex-wrap items-center gap-[10px] desktop:flex" data-artifacts-filters="">
          <FilterSelect
            value={filters.agentId ?? 'all'}
            onChange={setAgent}
            options={agentOptions}
            placeholder={t('filterAgents')}
            ariaLabel={t('filterAgentsLabel')}
            testId="agent"
          />
          <FilterSelect
            value={filters.type ?? 'all'}
            onChange={setType}
            options={typeOptions}
            placeholder={t('filterTypes')}
            ariaLabel={t('filterTypesLabel')}
            testId="type"
          />
          {active && (
            <button type="button" className="lnk ml-auto text-(--text-tertiary)" onClick={() => onFilters(cleared)}>
              <Icon name="x" size={13} />
              {t('clearFilters')}
            </button>
          )}
        </div>
      )}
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
        <BottomSheet
          onClose={() => setSheet(false)}
          ariaLabel={t('filterTitle')}
          className="px-4"
          data-artifacts-filter-sheet=""
        >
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
            label={t('place')}
            options={[...placeOptions.options, ...placeOptions.publicLinks]}
            value={places.current}
            onPick={(v) => places.onPlace(v as PlaceNav)}
          />
          {listing && (
            <>
              <PillRow label={t('agent')} options={agentOptions} value={filters.agentId ?? 'all'} onPick={setAgent} />
              <PillRow label={t('type')} options={typeOptions} value={filters.type ?? 'all'} onPick={setType} />
            </>
          )}
          <button
            type="button"
            className="mt-[18px] flex h-[46px] w-full items-center justify-center rounded-[10px] border-0 bg-(--brand) font-sans text-[14px] font-semibold leading-normal text-white"
            onClick={() => setSheet(false)}
          >
            {t('showResults')}
          </button>
        </BottomSheet>
      )}
    </>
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
      <RadioGroup
        value={value}
        aria-label={label}
        className="-mx-4 flex flex-nowrap gap-2 overflow-x-auto px-4 pb-[2px] [scrollbar-width:none]"
      >
        {options.map((option) => (
          <RadioItem
            key={option.v}
            value={option.v}
            onClick={() => onPick(option.v)}
            className={`inline-flex h-[34px] flex-none items-center gap-[7px] whitespace-nowrap rounded-full border px-[14px] font-sans text-[13px] leading-none ${
              option.v === value
                ? 'border-(--brand) bg-(--brand) font-semibold text-white'
                : 'border-(--border-default) bg-(--surface-card) font-medium text-(--text-secondary)'
            }`}
          >
            {option.label}
          </RadioItem>
        ))}
      </RadioGroup>
    </>
  )
}

const SHARE_GRID = 'grid-cols-[minmax(0,2.2fr)_1.1fr_.6fr_1.1fr_.9fr_32px] gap-3'

function PublicShares() {
  const t = useTranslations('Artifacts.manage')
  const format = useFormatter()
  const { activeOrg, orgPath } = useOrgs()
  const ownerName = useOwnerName()
  const router = useRouter()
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
              const linkKind = share.revision === null ? t('public.latest') : `r${share.revision}`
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
              const open = rowOpen(can.open ? orgPath(moderatedSharePath(share)) : null, router)
              return (
                <div
                  key={share.id}
                  data-public-share={share.id}
                  {...open.handlers}
                  className={`row ${open.click} ${SHARE_GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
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
                  <PersonCell person={share.artifact.owner} name={ownerName(share.artifact.owner)} />
                  <span
                    data-public-share-kind={share.kind}
                    className="hidden truncate font-sans text-[12px] text-(--text-secondary) desktop:block"
                  >
                    {linkKind}
                  </span>
                  <PersonCell person={share.enabledBy} name={creatorName(share)} />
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
  const router = useRouter()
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
              const open = rowOpen(share.folder.viewerCanView ? orgPath(folderPath(share)) : null, router)
              return (
                <div
                  key={share.id}
                  data-public-folder={share.folder.id}
                  {...open.handlers}
                  className={`row ${open.click} ${FOLDER_GRID} items-center max-desktop:flex max-desktop:min-h-18 max-desktop:gap-3 max-desktop:border-b-0 max-desktop:bg-(--surface-card) max-desktop:px-4 max-desktop:py-3 ${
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
                  <PersonCell person={share.folder.owner} name={ownerName(share.folder.owner)} />
                  <PersonCell person={share.enabledBy} name={by(share)} />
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
