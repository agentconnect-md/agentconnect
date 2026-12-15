// The Artifacts page (artifacts.md §6.3, §11.5): URL-backed places and filters, paging, and which row actions the caller gets.
import { ApiError } from '@/lib/api'
import {
  artifactPath,
  type ArtifactDto,
  type ArtifactFolderDto,
  type ArtifactFolderRef,
  type ArtifactKind,
  type ArtifactListFilters,
  type ArtifactPlace,
  type OrgArtifactDto,
  type OrgArtifactShareDto
} from '@/lib/artifact'

export const ARTIFACT_UPDATE_FORBIDDEN = 'ARTIFACT_UPDATE_FORBIDDEN'
export const ARTIFACT_AUDIENCE_FIXED = 'ARTIFACT_AUDIENCE_FIXED'
export const ARTIFACT_CHANGED = 'ARTIFACT_CHANGED'
export const ARTIFACT_DELETE_FORBIDDEN = 'ARTIFACT_DELETE_FORBIDDEN'
export const ARTIFACT_MODERATION_FORBIDDEN = 'ARTIFACT_MODERATION_FORBIDDEN'

/** Mirror of protocol's ARTIFACT_TITLE_MAX (frames/artifact.ts is not a bundler-safe leaf); the test pins it. */
export const ARTIFACT_TITLE_MAX = 200

/** Rows the page asks for at a time, and how many more each "Load more" draws. */
export const ARTIFACTS_PAGE_SIZE = 25

export const ARTIFACT_KINDS: readonly ArtifactKind[] = [
  'page',
  'document',
  'slides',
  'spreadsheet',
  'image',
  'pdf',
  'code',
  'other'
]

/** The page's places: the list route's `org` is not one, since Shared with me holds the organization tier (D47). */
export type ArtifactsPagePlace = Exclude<ArtifactPlace, 'org'>

/** The places in the order the page shows them; My artifacts is where the page opens, as Drive opens on My Drive. */
export const ARTIFACT_PLACES: readonly ArtifactsPagePlace[] = ['mine', 'shared']

export interface ArtifactsPageFilters {
  /** The place, not a filter: clearing filters keeps it. */
  place: ArtifactsPagePlace
  /** The open folder (`?folder=`), null at the place's top level; not a filter either. */
  folderId: string | null
  agentId: string | null
  type: ArtifactKind | null
}

export type ArtifactsPageTab = 'artifacts' | 'public'

const isKind = (value: string | null): value is ArtifactKind =>
  value !== null && (ARTIFACT_KINDS as readonly string[]).includes(value)

/** A row's kind as this console knows it: a Control Plane ahead of the console may name one it does not, which shows as a file. */
export function rowKind(kind: string): ArtifactKind {
  return isKind(kind) ? kind : 'other'
}

const isPlace = (value: string | null): value is ArtifactsPagePlace =>
  value !== null && (ARTIFACT_PLACES as readonly string[]).includes(value)

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The place and filters a page URL names; anything unrecognised reads as unset, and an older `scope=mine` link as My artifacts. */
export function readArtifactFilters(params: Pick<URLSearchParams, 'get'>): ArtifactsPageFilters {
  const type = params.get('type')
  const agent = params.get('agent')
  const place = params.get('place')
  const folder = params.get('folder')
  return {
    place: isPlace(place) ? place : 'mine',
    folderId: folder && UUID.test(folder) ? folder : null,
    agentId: agent && /^[0-9a-f-]{36}$/i.test(agent) ? agent : null,
    type: isKind(type) ? type : null
  }
}

export function readArtifactsTab(params: Pick<URLSearchParams, 'get'>): ArtifactsPageTab {
  return params.get('tab') === 'public' ? 'public' : 'artifacts'
}

/** The page URL's query for this place, folder, filters and tab; the defaults stay out of it, except the place of an open folder. */
export function artifactsPageQuery(filters: ArtifactsPageFilters, tab: ArtifactsPageTab = 'artifacts'): string {
  const q = new URLSearchParams()
  if (tab === 'public') q.set('tab', 'public')
  // A folder's link without a place reads its place from the folder, so a folder opened from a place names it.
  if (filters.place !== 'mine' || filters.folderId) q.set('place', filters.place)
  if (filters.folderId) q.set('folder', filters.folderId)
  if (filters.agentId) q.set('agent', filters.agentId)
  if (filters.type) q.set('type', filters.type)
  return q.toString()
}

/** One canonical string per filter set, for the list's cache key; `parseArtifactFilterKey` reads it back. */
export function artifactFilterKey(filters: ArtifactsPageFilters): string {
  return artifactsPageQuery(filters)
}

/** The list route's filters: a folder's whole content, My artifacts' top level, or a place as a flat list (artifacts.md §15). */
export function parseArtifactFilterKey(key: string): ArtifactListFilters {
  const filters = readArtifactFilters(new URLSearchParams(key))
  return {
    ...(filters.folderId
      ? { folderId: filters.folderId }
      : filters.place === 'mine'
        ? { place: 'mine', folderId: 'root' }
        : { place: filters.place }),
    ...(filters.agentId ? { agentId: filters.agentId } : {}),
    ...(filters.type ? { type: filters.type } : {})
  }
}

/** Whether a filter narrows the place; the place itself is not one. */
export function artifactFiltersActive(filters: ArtifactsPageFilters): boolean {
  return filters.agentId !== null || filters.type !== null
}

/** The same place and folder with every filter cleared. */
export function clearedArtifactFilters(
  place: ArtifactsPagePlace,
  folderId: string | null = null
): ArtifactsPageFilters {
  return { place, folderId, agentId: null, type: null }
}

/** The folder list beside the artifacts: a folder's subfolders, my top-level folders, or the folders in a place. */
export function artifactFolderListFilters(filters: Pick<ArtifactsPageFilters, 'place' | 'folderId'>): {
  parentId?: string
  place?: ArtifactPlace
} {
  if (filters.folderId) return { parentId: filters.folderId }
  return filters.place === 'mine' ? { place: 'mine', parentId: 'root' } : { place: filters.place }
}

/** A folder's console address, which reads its place from the folder (§15). */
export function artifactFolderPath(folderId: string): string {
  return `/artifacts?folder=${encodeURIComponent(folderId)}`
}

/** The place a folder link without one opens under: My artifacts for one's own folder, else Shared with me. */
export function folderPlace(
  given: ArtifactsPagePlace | null,
  folder: Pick<ArtifactFolderDto, 'viewerIsOwner'> | undefined
): ArtifactsPagePlace {
  if (given) return given
  return folder && !folder.viewerIsOwner ? 'shared' : 'mine'
}

/** Where an artifact's header says it is (artifacts.md §11.3): the place it is listed under and the folders down to its own. */
export function artifactLocation(
  artifact: Pick<ArtifactDto, 'viewerIsOwner' | 'folder'>,
  folder: Pick<ArtifactFolderDto, 'id' | 'name' | 'path' | 'viewerIsOwner'> | undefined
): { place: ArtifactsPagePlace; folders: ArtifactFolderRef[] } {
  const own = artifact.folder ?? null
  if (!own) return { place: artifact.viewerIsOwner ? 'mine' : 'shared', folders: [] }
  // Until the folder's read answers, its owner is guessed from the artifact's and only its own name is known.
  const read = folder?.id === own.id ? folder : undefined
  return {
    place: folderPlace(null, read ?? { viewerIsOwner: artifact.viewerIsOwner }),
    folders: read ? [...read.path, { id: read.id, name: read.name }] : [own]
  }
}

/** A folder path's crumbs (artifacts.md §11.3, §11.5): with two or more folders only the last stays a link, the rest fold into one menu. */
export function collapseFolderPath<T>(folders: readonly T[]): { hidden: T[]; shown: T[] } {
  if (folders.length <= 1) return { hidden: [], shown: [...folders] }
  return { hidden: folders.slice(0, -1), shown: folders.slice(-1) }
}

/** Whether to read the next page by itself: a filtered page can come back short or empty while older rows remain. */
export function followNextPage(read: {
  rows: number
  target: number
  nextCursor: string | null
  failed: boolean
  loading: boolean
}): boolean {
  return !read.failed && !read.loading && read.nextCursor !== null && read.rows < read.target
}

/** Rows of every page, first occurrence kept: a rename moves a row to the top while older pages are still cached. */
export function uniqueRows<T extends { id: string }>(pages: readonly { rows: readonly T[] }[]): T[] {
  const byId = new Map<string, T>()
  for (const page of pages) for (const row of page.rows) if (!byId.has(row.id)) byId.set(row.id, row)
  return [...byId.values()]
}

/** Who the Owner column names; an artifact without an owner belongs to organization owners (D21). */
export type ArtifactOwnerLabel =
  | { kind: 'you' }
  | { kind: 'orgOwners' }
  | { kind: 'name'; name: string }
  | { kind: 'platform'; platform: string }
  | { kind: 'unknown' }

export function artifactOwnerLabel(owner: ArtifactDto['owner'], viewerIsOwner = false): ArtifactOwnerLabel {
  if (viewerIsOwner) return { kind: 'you' }
  if (!owner) return { kind: 'orgOwners' }
  const name = owner.displayName || owner.email
  if (name) return { kind: 'name', name }
  if (owner.platform) return { kind: 'platform', platform: owner.platform }
  return { kind: 'unknown' }
}

/** The row actions the caller gets; who has access changes in the Share dialog (artifacts.md §6.4). */
export interface ArtifactRowActions {
  open: true
  share: true
  rename: boolean
  /** Move to…, which checks the destination when it runs (rule 11). */
  move: boolean
  delete: boolean
}

export function artifactRowActions(row: Pick<OrgArtifactDto, 'permissions'>): ArtifactRowActions {
  const { permissions } = row
  return {
    open: true,
    share: true,
    rename: permissions.rename,
    move: permissions.move === true,
    delete: permissions.revokeShares
  }
}

/** A folder row's actions (artifacts.md §6.1, §15): open and share for everyone who can see it, the rest as the CP allows. */
export function folderRowActions(folder: Pick<ArtifactFolderDto, 'permissions'>) {
  const { permissions } = folder
  return {
    open: true,
    share: true,
    move: permissions.move,
    rename: permissions.rename,
    delete: permissions.delete
  } as const
}

/** Why a move was refused, from its answer (artifacts.md §6.1 rule 11): which end is missing, or what else stopped it. */
export type MoveRefusal = 'item' | 'destination' | 'gone' | 'cycle' | 'tooDeep' | 'notes' | 'failed'

export function moveRefusalOf(error: unknown): MoveRefusal {
  if (!(error instanceof ApiError)) return 'failed'
  if (error.code === 'ARTIFACT_MOVE_FORBIDDEN') {
    const reason = (error.details?.details as { reason?: string } | undefined)?.reason
    return reason === 'destination' ? 'destination' : 'item'
  }
  if (error.code === 'ARTIFACT_FOLDER_CYCLE') return 'cycle'
  if (error.code === 'ARTIFACT_FOLDER_TOO_DEEP') return 'tooDeep'
  if (error.code === 'ARTIFACT_NOTES_NOT_MOVABLE') return 'notes'
  if (error.status === 404) return 'gone'
  return 'failed'
}

/** What is being moved, for the destinations offered. */
/** Where an item is: a folder id, null at the top level, undefined when a folder above it is hidden, so it may be anywhere. */
export type MoveItem =
  | { kind: 'artifact'; id: string; folderId: string | null | undefined }
  | { kind: 'folder'; id: string; parentId: string | null | undefined }

/** Folders an item can be moved into: ones the caller can add to, not where it is now, nor a folder into itself or below itself. */
export function moveDestinations(folders: readonly ArtifactFolderDto[], item: MoveItem): ArtifactFolderDto[] {
  const here = item.kind === 'artifact' ? item.folderId : item.parentId
  return folders.filter(
    (folder) =>
      folder.permissions.addTo &&
      folder.id !== here &&
      !(item.kind === 'folder' && (folder.id === item.id || folder.path.some((above) => above.id === item.id)))
  )
}

/** A moderated link: revoke, reset and delete never need a view of the artifact, opening it does; a legacy link has no reset. */
export function moderationActions(share: Pick<OrgArtifactShareDto, 'artifact' | 'legacy'>): {
  open: boolean
  revoke: true
  reset: boolean
  delete: true
} {
  return { open: share.artifact.viewerCanView, revoke: true, reset: !share.legacy, delete: true }
}

/** Where a moderated link opens: a `latest` link at the newest revision, a revision link at its own. */
export function moderatedSharePath(share: Pick<OrgArtifactShareDto, 'artifact' | 'revision'>): string {
  return artifactPath(share.artifact.id, share.revision ?? undefined)
}
