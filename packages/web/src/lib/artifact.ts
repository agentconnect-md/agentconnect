// Artifacts in the console (artifacts.md §8.1, §9, §11): the transcript marker, how an entry renders, and paths inside a revision.

/** One revision's file, as the manifest lists it. */
export interface ArtifactManifestFile {
  path: string
  sha256: string
  bytes: number
  mediaType: string
}

export interface ArtifactRevisionSummary {
  number: number
  entry: string
  entryMediaType: string
  fileCount: number
  totalBytes: number
  /** The producing agent, or with a null `agentId` the person who uploaded the file (artifacts.md §5.3). */
  producedBy: { agentId: string | null; name: string }
  /** Null for revision 1 of a fork made at the click, a restore and an upload, which no session published (artifacts.md §5.3, §11.7). */
  producedInSessionId: string | null
  createdAt: string
}

export type ArtifactVisibility = 'private' | 'org' | 'external' | 'editors'

/** The Open session or Fork button on the latest revision (artifacts.md §11.7, D29, D49); the console makes an older revision Fork itself. */
export interface ArtifactEdit {
  /** `edit` for the owner and editors, `fork` for viewers, `none` without a view. */
  action: 'edit' | 'fork' | 'none'
  /** Why `agentId` is null, so the person picks an agent. */
  reason: 'no-agent' | 'agent-deleted' | 'agent-unavailable' | null
  /** The agent to open a session with and a fork's producer; null when one must be picked. */
  agentId: string | null
  /** For `edit`: the person's own web conversation to return to; null starts a new web session. */
  session: { id: string; conversationId: string } | null
}

/** What the caller may do with an artifact (artifacts.md §6.1, §6.3); `revokeShares` is also the right to reset links and delete. */
export interface ArtifactPermissions {
  rename: boolean
  changeAudience: boolean
  sharePublic: boolean
  revokeShares: boolean
  /** Change People with access and general access. */
  share: boolean
  transferOwnership: boolean
  /** Switch "Editors can change permissions and share". */
  setEditorsCanShare: boolean
  delete: boolean
  /** Turn links off and reset them. */
  moderateLinks: boolean
  /** Move it into or out of a folder (artifacts.md §6.1 rule 11); absent from a control plane before folders. */
  move?: boolean
  /** Restore an older revision as the new latest (artifacts.md D46); absent from a control plane before it. */
  restore?: boolean
}

/** A person as the artifact routes show one; `userId` is null for someone known only by a chat identity. */
export interface ArtifactPerson {
  userId: string | null
  displayName: string | null
  email: string | null
  platform: string | null
}

/** The caller's role on an artifact (artifacts.md §6.1). */
export type ArtifactRole = 'owner' | 'editor' | 'viewer'
/** The role an entry or general access grants. */
export type ArtifactGrantRole = 'viewer' | 'editor'
/** General access (artifacts.md §6.2); `conversation` is Anyone in the conversation, `link` Anyone with the link. */
export type ArtifactGeneralAccessTier = 'restricted' | 'conversation' | 'organization' | 'link'

/** A People-with-access principal as a request names it (artifacts.md §6.4). */
export type ArtifactPrincipal =
  | { kind: 'identity'; identity: string }
  | { kind: 'organization' }
  | { kind: 'conversation'; provider: string; scopeId: string }
  | { kind: 'agentEditors'; agentId: string }

/** One People-with-access entry; `key` names it to `removeArtifactAccess`. */
export interface ArtifactAccessEntry {
  key: string
  principal:
    | { kind: 'identity'; identity: string; person: ArtifactPerson }
    | { kind: 'organization' }
    | { kind: 'conversation'; provider: string; scopeId: string }
    | { kind: 'agentEditors'; agentId: string; agentName: string | null }
  role: ArtifactGrantRole
}

/** The artifact's owner, general access, the editors-can-share switch, its recorded conversation and People with access. */
export interface ArtifactSharing {
  owner: ArtifactPerson | null
  generalAccess: {
    tier: ArtifactGeneralAccessTier
    role: ArtifactGrantRole
    listed: boolean
    inherited?: boolean
    sourceFolderId?: string | null
    linkPath?: string | null
  }
  editorsCanShare: boolean
  conversation: { provider: string; scopeId: string; displayName?: string | null } | null
  entries: ArtifactAccessEntry[]
}

/** `GET /artifacts/:artifactId`; revisions are the ready ones, newest first. */
export interface ArtifactDto {
  id: string
  title: string
  /** For older clients only: who can open it is `sharing.generalAccess` and the folders above (artifacts.md §6.2). */
  audience: { visibility: ArtifactVisibility; externalProvider: string | null; editorsAgentId: string | null }
  owner: ArtifactPerson | null
  viewerIsOwner: boolean
  role: ArtifactRole | null
  sharing: ArtifactSharing
  /** The folder it is in when the caller can view that folder (artifacts.md §15); absent from a control plane before folders. */
  folder?: ArtifactFolderRef | null
  originSessionId: string | null
  /** Whether the originating session still exists and the caller can open it. */
  originSessionVisible: boolean
  latestRevision: number
  /** Null unless a fork (artifacts.md §7.4); `title` only when the caller can view the source. */
  forkedFrom: { artifactId: string; revision: number; title: string | null } | null
  createdAt: string
  updatedAt: string
  permissions: ArtifactPermissions
  edit: ArtifactEdit
  /** The notes of an archived conversation (notes.md), shown with no remote image. */
  notes: boolean
  /** Notes only: the agent that writes them, the integration whose archive holds the conversation and its kind, or a meeting. */
  notesSource?:
    | { agentId: string; integrationId: string; kind: 'group' | 'direct' }
    | { agentId: string; integrationId: null; kind: 'meeting'; meetingId: string }
    | null
  revisions: ArtifactRevisionSummary[]
}

/** `POST /artifacts/:artifactId/forks`: the new fork, its console path and the agent to open a session with. */
export interface ArtifactForkDto extends ArtifactDto {
  linkPath: string
  agentId: string
}

/** `POST …/revisions/:revision/restore`: the artifact with the restored content as its new latest revision. */
export interface ArtifactRestoreDto extends ArtifactDto {
  restoredRevision: number
}

/** One row of `GET /sessions/:sessionId/artifacts`: the artifact with its latest ready revision. */
export interface SessionArtifactDto extends Omit<
  ArtifactDto,
  'revisions' | 'notes' | 'notesSource' | 'originSessionVisible'
> {
  latest: ArtifactRevisionSummary
}

/** A page of a session's artifacts, most recently updated first; it may hold fewer than asked for while `nextCursor` names more. */
export interface SessionArtifactPageDto {
  artifacts: SessionArtifactDto[]
  nextCursor: string | null
}

/** One row of `GET /orgs/:orgId/artifacts`, the Artifacts page (artifacts.md §11.5). */
export interface OrgArtifactDto extends SessionArtifactDto {
  kind: ArtifactKind
  shared: { any: boolean; public: boolean }
  /** Whether the originating session still exists and the caller can open it. */
  originSessionVisible: boolean
}

/** A page of the organization's artifacts; a `type` filter can return a short or empty page while `nextCursor` names more. */
export interface OrgArtifactPageDto {
  artifacts: OrgArtifactDto[]
  nextCursor: string | null
}

/** The Artifacts page's filters as `listArtifacts` takes them. */
/** The Artifacts page's places (artifacts.md §11.5). */
export type ArtifactPlace = 'all' | 'mine' | 'shared' | 'org'

export interface ArtifactListFilters {
  /** Absent lists everything the caller can view. */
  place?: ArtifactPlace
  agentId?: string
  type?: ArtifactKind
  publiclyShared?: boolean
  /** Only what is directly in this folder; `root` is the top level (artifacts.md §15). */
  folderId?: string
}

/** A folder as a path or an artifact names it. */
export interface ArtifactFolderRef {
  id: string
  name: string
}

/** What the caller may do with a folder (artifacts.md §6.1 rules 8 to 12). */
export interface ArtifactFolderPermissions {
  /** Create a folder in it, or put an artifact or folder in it. */
  addTo: boolean
  rename: boolean
  share: boolean
  move: boolean
  transferOwnership: boolean
  setEditorsCanShare: boolean
  delete: boolean
}

/** `GET /artifact-folders/:folderId` (artifacts.md §15). */
export interface ArtifactFolderDto {
  id: string
  name: string
  /** The folders above it the caller can view, top first; it stops below the first one they cannot view. */
  path: ArtifactFolderRef[]
  /** Whether it is inside another folder, even one the caller cannot view; missing from an older control plane. */
  nested?: boolean
  owner: ArtifactPerson | null
  viewerIsOwner: boolean
  role: ArtifactRole | null
  sharing: ArtifactSharing
  /** `notes` or `meeting-notes` for the organization's Notes or Meeting Notes folder, which can only be viewed (notes.md D12). */
  kind: 'notes' | 'meeting-notes' | null
  createdAt: string
  updatedAt: string
  permissions: ArtifactFolderPermissions
}

export interface ArtifactFolderPageDto {
  folders: ArtifactFolderDto[]
  nextCursor: string | null
}

/** One grant of a folder being left that nothing at the destination or on the item still gives (artifacts.md §6.1 rule 11). */
export interface ArtifactLostAccess {
  folder: ArtifactFolderRef
  source: 'entry' | 'generalAccess' | 'owner'
  principal: ArtifactAccessEntry['principal'] | null
  tier: ArtifactGeneralAccessTier | null
  role: ArtifactGrantRole
}

/** A move's answer; a dry run moves nothing and only says who would lose access. */
export interface ArtifactMoveDto {
  dryRun: boolean
  losesAccess: ArtifactLostAccess[]
  artifact: ArtifactDto | null
}

export interface ArtifactFolderMoveDto {
  dryRun: boolean
  losesAccess: ArtifactLostAccess[]
  folder: ArtifactFolderDto | null
}

/** `GET /artifacts/:artifactId/revisions/:revision`. */
export interface ArtifactRevisionDto extends ArtifactRevisionSummary {
  artifactId: string
  latestRevision: number
  manifest: { entry: string; files: ArtifactManifestFile[] }
}

/** `GET /artifacts/:artifactId/revisions/:revision/file`: a short-lived GET signed as an `octet-stream` attachment. */
export interface ArtifactFileUrlDto extends ArtifactManifestFile {
  url: string
  expiresAt: string
}

/** Who a share link admits (artifacts.md §8.3): anyone holding it, or signed-in members of the artifact's organization. */
export type ArtifactShareAudience = 'public' | 'org'

/** `latest` opens the newest ready revision whenever it is opened; `revision` links were turned off for good (artifacts.md D45). */
export type ArtifactShareKind = 'latest' | 'revision'

/** Who last turned a link on, or who created it. */
export interface ArtifactSharePerson {
  userId: string | null
  displayName: string | null
  email: string | null
  platform: string | null
}

/** One link as its managers list it; the address only for non-legacy links and callers who can view the artifact. */
export interface ArtifactShareDto {
  id: string
  artifactId: string
  kind: ArtifactShareKind
  /** The link's own revision; null for a `latest` link. */
  revision: number | null
  audience: ArtifactShareAudience
  /** An off link answers 410 until it is turned on again, at the same address. */
  live: boolean
  /** Made before D27: its address was never stored, so it can be turned off but not on, copied or reset. */
  legacy: boolean
  /** The token's last characters behind an ellipsis, to tell links apart. */
  displayTail: string
  enabledBy: ArtifactSharePerson
  createdBy: ArtifactSharePerson
  createdAt: string
  updatedAt: string
  revokedAt: string | null
  token: string | null
  /** `/share/<token>` on the console origin; null with `token`. */
  linkPath: string | null
  /** `linkPath` on the console origin; null with `token` or when the deployment does not know that origin. */
  link: string | null
}

/** One active `public` share as organization owners moderate it, with its artifact's metadata only (artifacts.md §6.3). */
export interface OrgArtifactShareDto extends ArtifactShareDto {
  artifact: { id: string; title: string; owner: ArtifactDto['owner']; viewerCanView: boolean }
}

export interface OrgArtifactSharePageDto {
  shares: OrgArtifactShareDto[]
  nextCursor: string | null
}

/** `POST /artifact-shares/read`: what a share link shows; no session, owner or newer revision. */
export interface SharedArtifactDto {
  artifactId: string
  title: string
  /** Always `latest` since D45: `revision` is the newest ready revision at this read. */
  kind: ArtifactShareKind
  audience: ArtifactShareAudience
  organization: { name: string }
  sharedAt: string
  /** The artifact is notes, shown with no remote image. */
  notes: boolean
  revision: Pick<
    ArtifactRevisionDto,
    'number' | 'entry' | 'entryMediaType' | 'fileCount' | 'totalBytes' | 'createdAt' | 'manifest'
  >
}

/** A folder's public address as its managers see it (artifacts.md §15): always `public`, live while it is Anyone with the link. */
export interface ArtifactFolderShareDto {
  id: string
  folderId: string
  audience: 'public'
  live: boolean
  displayTail: string
  enabledBy: ArtifactSharePerson
  createdBy: ArtifactSharePerson
  createdAt: string
  updatedAt: string
  revokedAt: string | null
  token: string | null
  /** `/share/folders/<token>` on the console origin; null with `token`. */
  linkPath: string | null
  link: string | null
}

/** One public folder as organization owners moderate it, with its name and owner only (artifacts.md §6.3). */
export interface OrgArtifactFolderShareDto extends ArtifactFolderShareDto {
  folder: { id: string; name: string; owner: ArtifactDto['owner']; viewerCanView: boolean }
}

export interface OrgArtifactFolderSharePageDto {
  shares: OrgArtifactFolderShareDto[]
  nextCursor: string | null
}

export interface SharedFolderRef {
  id: string
  name: string
}

/** `POST /artifact-folder-shares/read`: one folder under a public folder, its subfolders and then its artifacts. */
export interface SharedArtifactFolderDto {
  root: SharedFolderRef
  folder: SharedFolderRef
  /** From the shared folder down to `folder`, both included. */
  path: SharedFolderRef[]
  organization: { name: string }
  sharedAt: string
  folders: Array<SharedFolderRef & { updatedAt: string }>
  artifacts: Array<{
    id: string
    title: string
    kind: string
    updatedAt: string
    revision: { number: number; entry: string; entryMediaType: string }
  }>
  nextCursor: string | null
}

/** `POST /artifact-folder-shares/artifact`: an artifact in a public folder, as a share link shows one. */
export interface SharedFolderArtifactDto extends SharedArtifactDto {
  folder: SharedFolderRef
}

export interface ArtifactMarker {
  artifactId: string
  revision: number
  title: string
}

// Mirror of protocol's parseArtifactMarker (frames/artifact.ts is not a bundler-safe leaf); artifact.test.ts pins it.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MARKER_RE = /(?:^|\n)\[artifact: ([0-9a-f-]{36}) r([1-9]\d{0,8}) ("(?:[^"\\\n]|\\.)*")\]$/

/** The marker on a row's last line and the caption before it, or null when the row ends in none. */
export function parseArtifactMarker(text: string): { caption: string; artifact: ArtifactMarker } | null {
  const match = MARKER_RE.exec(text)
  if (!match) return null
  const [whole, artifactId, revision, quoted] = match as unknown as [string, string, string, string]
  if (!UUID_RE.test(artifactId)) return null
  let title: unknown
  try {
    title = JSON.parse(quoted)
  } catch {
    return null
  }
  if (typeof title !== 'string') return null
  const caption = text.slice(0, text.length - whole.length)
  return { caption, artifact: { artifactId, revision: Number(revision), title } }
}

/** The distinct markers in these texts as one string, which changes only when a new card or revision lands in the transcript. */
export function artifactMarkerKey(texts: Iterable<string>): string {
  const seen = new Set<string>()
  for (const text of texts) {
    if (!text.includes('[artifact: ')) continue
    const marker = parseArtifactMarker(text)?.artifact
    if (marker) seen.add(`${marker.artifactId}:${marker.revision}`)
  }
  return [...seen].sort().join(',')
}

/** The console path of one artifact, pinned to a revision when one is given (artifacts.md §8.2). */
export function artifactPath(artifactId: string, revision?: number): string {
  const base = `/artifacts/${encodeURIComponent(artifactId)}`
  return revision === undefined ? base : `${base}?revision=${revision}`
}

/** The revision a `?revision=` value asks for, or undefined when it names none. */
export function requestedRevision(value: string | null): number | undefined {
  if (!value || !/^[1-9]\d{0,8}$/.test(value)) return undefined
  return Number(value)
}

/** The revision a viewer shows for an asked one: that revision while kept, else the latest kept, with the asked one as `missing`. */
export function shownRevision(
  artifact: Pick<ArtifactDto, 'revisions' | 'latestRevision'>,
  asked: number | undefined
): { shown: number; missing?: number } {
  if (asked !== undefined && artifact.revisions.some((r) => r.number === asked)) return { shown: asked }
  const shown = artifact.revisions[0]?.number ?? artifact.latestRevision
  return asked === undefined ? { shown } : { shown, missing: asked }
}

/** Whether a string has the shape of an artifact id. */
export function isArtifactId(value: string): boolean {
  return UUID_RE.test(value)
}

/** How an entry opens (artifacts.md §9), which also picks the card's icon. */
export type ArtifactKind = 'page' | 'document' | 'slides' | 'spreadsheet' | 'image' | 'pdf' | 'code' | 'other'

const TEXT_TYPES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/ecmascript',
  'application/typescript',
  'application/x-sh',
  'application/x-yaml',
  'application/yaml',
  'application/toml',
  'application/sql',
  'application/x-ndjson'
])
const MARKDOWN_RE = /\.(md|markdown)$/i
/** The document, deck and table formats a viewer opens, by media type and by the extension that decides under a generic type. */
const OFFICE_FORMATS = {
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', /\.docx$/i],
  pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', /\.pptx$/i],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', /\.xlsx$/i],
  xls: ['application/vnd.ms-excel', /\.xls$/i],
  ods: ['application/vnd.oasis.opendocument.spreadsheet', /\.ods$/i],
  csv: ['text/csv', /\.csv$/i],
  tsv: ['text/tab-separated-values', /\.tsv$/i]
} as const
export type OfficeFormat = keyof typeof OFFICE_FORMATS

const bareType = (mediaType: string): string => mediaType.toLowerCase().split(';')[0]!.trim()

/** The types a publisher gives a file it does not know, where the name decides. */
const GENERIC_TYPES = new Set(['', 'application/octet-stream', 'application/zip'])

/** Which of those formats an entry is, by its media type or, under a generic one, its name; null for any other file. */
export function officeFormat(mediaType: string, path: string): OfficeFormat | null {
  const type = bareType(mediaType)
  const generic = GENERIC_TYPES.has(type)
  for (const format of Object.keys(OFFICE_FORMATS) as OfficeFormat[]) {
    const [formatType, extension] = OFFICE_FORMATS[format]
    if (type === formatType || (generic && extension.test(path))) return format
  }
  return null
}

const OFFICE_KIND: Record<OfficeFormat, ArtifactKind> = {
  docx: 'document',
  pptx: 'slides',
  xlsx: 'spreadsheet',
  xls: 'spreadsheet',
  ods: 'spreadsheet',
  csv: 'spreadsheet',
  tsv: 'spreadsheet'
}

export function artifactKind(mediaType: string, path: string): ArtifactKind {
  const type = bareType(mediaType)
  if (type === 'text/html' || type === 'application/xhtml+xml') return 'page'
  if (type === 'text/markdown' || type === 'text/x-markdown' || MARKDOWN_RE.test(path)) return 'document'
  const office = officeFormat(type, path)
  if (office) return OFFICE_KIND[office]
  if (type.startsWith('image/')) return 'image'
  if (type === 'application/pdf') return 'pdf'
  if (type.startsWith('text/') || TEXT_TYPES.has(type) || type.endsWith('+json') || type.endsWith('+xml')) return 'code'
  return 'other'
}

export const ARTIFACT_KIND_ICON: Record<ArtifactKind, string> = {
  page: 'app-window',
  document: 'file-text',
  slides: 'presentation',
  spreadsheet: 'sheet',
  image: 'image',
  pdf: 'book-open',
  code: 'file-code',
  other: 'file'
}

/** Each kind's tile color on the Artifacts page and in its type filter (artifacts.md §11.5). */
export const ARTIFACT_KIND_COLOR: Record<ArtifactKind, string> = {
  page: '#0e8f9c',
  document: '#2f6fed',
  slides: '#e0700f',
  spreadsheet: '#15a661',
  image: '#7d46c0',
  pdf: '#dc4b4b',
  code: '#525d6b',
  other: '#6f7b8a'
}

export const ARTIFACT_FOLDER_COLOR = '#d99a0b'

/** A tile's icon color: as given on a light surface, lifted toward white on a dark one so it still reads there. */
export function artifactKindInk(color: string): string {
  return `light-dark(${color}, color-mix(in srgb, ${color} 70%, white))`
}

/** A tile's background: its color mixed lightly into the card surface, so it follows the theme. */
export function artifactKindTint(color: string): string {
  return `color-mix(in srgb, ${color} 13%, var(--surface-card))`
}

/** The last segment of a manifest path, the name a single-file download saves under. */
export function artifactFileName(path: string): string {
  return path.split('/').pop() || path
}

/** A zip's file name from the artifact title: characters file systems refuse become `-`. */
export function artifactZipName(title: string): string {
  const base = title
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120)
    .trim()
  return `${base || 'artifact'}.zip`
}

/** A reference inside an entry resolved to a manifest path beside it, or null for an absolute, external or escaping one. */
export function resolveArtifactRef(entry: string, ref: string): string | null {
  const bare = ref.split(/[?#]/, 1)[0] ?? ''
  if (!bare || bare.startsWith('/') || bare.startsWith('\\') || /^[a-z][a-z0-9+.-]*:/i.test(bare)) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(bare)
  } catch {
    return null
  }
  const segments = entry.split('/').slice(0, -1)
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (!segments.length) return null
      segments.pop()
    } else segments.push(segment)
  }
  return segments.length ? segments.join('/') : null
}

const MD_INLINE_IMAGE_RE = /!\[(?:[^\]\\\n]|\\.)*\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g
const MD_DEFINITION_RE = /^ {0,3}\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))/gm

/** The sources a Markdown text's images may name: inline images and reference definitions, which the renderer confirms. */
export function markdownImageRefs(markdown: string): string[] {
  const refs = new Set<string>()
  for (const re of [MD_INLINE_IMAGE_RE, MD_DEFINITION_RE])
    for (const match of markdown.matchAll(re)) refs.add((match[1] ?? match[2])!)
  return [...refs]
}

/** The CP's refusal on a deployment that does not offer artifacts, told apart from a 404 by its code (artifacts.md §12). */
export const ARTIFACTS_NOT_ENABLED = 'ARTIFACTS_NOT_ENABLED'

/** The content domain revisions render under, published only while the deployment offers artifacts. */
export function artifactsContentDomain(): string | undefined {
  const domain =
    typeof window === 'undefined' ? process.env.ARTIFACTS_CONTENT_DOMAIN : window.__AC_ENV?.ARTIFACTS_CONTENT_DOMAIN
  return domain || undefined
}

/** `createArtifactUpload`'s answer: the one PUT to send with exactly these headers, or `ready` when the key already finished. */
export type ArtifactUploadDto =
  | {
      state: 'pending'
      artifactId: string
      /** Who can open it once it is ready, its folder's access included; absent from an older control plane. */
      generalAccess?: Pick<ArtifactSharing['generalAccess'], 'tier' | 'role' | 'listed' | 'inherited'>
      upload: { url: string; headers: Record<string, string>; expiresAt: string }
    }
  | {
      state: 'ready'
      artifactId: string
      generalAccess?: Pick<ArtifactSharing['generalAccess'], 'tier' | 'role' | 'listed' | 'inherited'>
    }
