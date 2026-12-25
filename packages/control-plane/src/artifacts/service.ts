// Artifacts over the wire (artifacts.md §5.3, §6.1, §7.2, §7.4): the CP authorizes, records and signs; bytes go daemon → bucket.
import type {
  ArtifactAccessSummary,
  ArtifactAudienceSummary,
  ArtifactCannotChangeWho,
  ArtifactDeleteOk,
  ArtifactDeleteReq,
  ArtifactFetchOk,
  ArtifactFetchReq,
  ArtifactFolderCreateOk,
  ArtifactFolderCreateReq,
  ArtifactFolderListOk,
  ArtifactFolderListReq,
  ArtifactFolderPlacement,
  ArtifactFolderSummary,
  ArtifactForkedFrom,
  ArtifactInitiator as WireInitiator,
  ArtifactListEntry,
  ArtifactListOk,
  ArtifactListReq,
  ArtifactPublishBeginOk,
  ArtifactPublishBeginReq,
  ArtifactPublishCompleteReq,
  ArtifactPublished,
  ArtifactRefusalReason,
  ArtifactGeneralAccessOk,
  ArtifactShareOk,
  ArtifactShareSummary,
  ArtifactShareReq,
  ArtifactNeedsApproval,
  ArtifactGeneralAccess,
  ArtifactStaleBase,
  ArtifactUnshareOk,
  ArtifactUnshareReq,
  ErrorCode
} from '@agentconnect.md/protocol'
import {
  ARTIFACT_FOLDER_LIST_PAGE_MAX,
  ARTIFACT_LIST_PAGE_MAX,
  ARTIFACT_LIST_SHARES_MAX,
  artifactRevisionLimitProblem,
  formatArtifactBytes,
  MEETING_NOTES_UNNAMED,
  MEETING_SESSION_FEATURE
} from '@agentconnect.md/protocol'
import { SOURCE_CACHE_GRACE_SECONDS } from '@agentconnect.md/object-store'
import {
  isNotesOfRun,
  artifactNotesSourceOf,
  artifactAudienceFromSession,
  type ArtifactInitiator,
  type ArtifactReachSession,
  type ArtifactViewer
} from '../authorization/artifact-policy.js'
import {
  organizationReads,
  organizationSenderRole,
  roleAtLeast,
  type SharingState,
  ArtifactPermission,
  artifactCan,
  artifactRoleOf,
  migratedSharing,
  type MigratedSharing
} from '../authorization/artifact-roles.js'
import { lacksConversation, setGeneralAccess } from './general-access.js'
import {
  artifactAccessSubjects,
  derivedAudience,
  isListed,
  sharingOf,
  visibleFoldersAbove,
  type ArtifactAccessSubject,
  type SharedObjectRecord
} from './sharing.js'
import { canEdit } from '../authorization/policy.js'
import { AgentId, CronId, HookId, OrgId, SessionId } from '../domain/ids.js'
import {
  artifactObjectKey,
  artifactRevisionPrefix,
  FileTransferError,
  isTransferObjectKey,
  type FileTransfer,
  type TransferUrl
} from '../file-transfer/transfer.js'
import type { ReadAccessResolver } from '../orchestrator/readAccess.js'
import type { ArtifactShareService, PublicClosed } from './shares.js'
import { createArtifactAudit, type ArtifactAuditActor } from './audit.js'
import { revisionExpired, unfinishedRevisionExpired } from './retention.js'
import { manifestChanges } from './stale-base.js'
import { artifactKind, isMarkdown } from './kind.js'
import {
  ArtifactIdempotencyConflictError,
  ArtifactOrgLimitError,
  ArtifactPendingUploadsError,
  ArtifactStaleBaseError,
  decodeArtifactCursor,
  encodeArtifactCursor,
  UPLOAD_KEY_PREFIX
} from '../persistence/repositories/artifact.repo.js'
import type {
  AgentRecord,
  AgentRepo,
  ArtifactDeletionRecord,
  ArtifactFolderCursor,
  ArtifactFolderRecord,
  ArtifactFolderRepo,
  ArtifactManifest,
  ArtifactPublishLimits,
  ArtifactRecord,
  ArtifactRepo,
  ArtifactRevisionKey,
  ArtifactRevisionRecord,
  ArtifactShareRecord,
  AuditRepo,
  CronRepo,
  HookRepo,
  OrgMemberRole,
  OrgRepo,
  SessionMetaRecord,
  SessionRepo,
  UserRepo,
  ViewCtx
} from '../persistence/ports.js'

/** HEADs one complete runs at once. */
const HEAD_CONCURRENCY = 16
/** CopyObjects one fork made at the click runs at once. */
const COPY_CONCURRENCY = 8
/** Object DELETEs one sweep runs at once. */
const DELETE_CONCURRENCY = 16
/** Deletions one reaper pass sweeps. */
const REAP_BATCH = 50
/** Expired revisions one retention pass removes. */
export const PRUNE_BATCH = 100
/** Unfinished revisions one cleanup pass removes. */
export const UNFINISHED_BATCH = 100
/** Unfinished uploads one person, and one organization, may have at once (§10.2). */
export const PENDING_UPLOADS = { perPerson: 20, perOrg: 200 }
/** How long an unfinished upload counts toward the organization's total after its PUT was signed. */
export const UPLOAD_COUNTS_MS = 5 * 60_000
/** The longest upload URL the transfer config admits, for a service built without its own value. */
const MAX_UPLOAD_URL_SECONDS = 3600

/** A refusal the WS handler answers as an error frame whose `details.reason` names the rule. */
export class ArtifactRefusal extends Error {
  constructor(
    readonly reason: ArtifactRefusalReason,
    readonly code: Extract<ErrorCode, 'SCOPE_DENIED' | 'CONFLICT' | 'BAD_PAYLOAD'>,
    message: string,
    readonly retryable = false,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'ArtifactRefusal'
  }
}

/** A person's or an organization's unfinished uploads are at their cap; only the console's upload route starts one, so it is no wire refusal. */
export class ArtifactUploadsPending extends Error {
  constructor(
    readonly scope: 'person' | 'organization',
    readonly limit: number
  ) {
    super(
      scope === 'person'
        ? `you have ${limit} unfinished uploads; finish them or try again in a few minutes`
        : `this organization has ${limit} unfinished uploads; try again in a few minutes`
    )
    this.name = 'ArtifactUploadsPending'
  }
}

/** The person a turn acts as (artifacts.md §7.3, D30, D36): a member, an identity that is not one, nobody, or a notes run. */
interface TurnPerson {
  kind: 'member' | 'identity' | 'nobody' | 'notes'
  userId?: string
  role?: OrgMemberRole
  /** The owner a new artifact gets: `user:<id>`, or a chat identity not linked to a member (D33). */
  identity?: string
  /** A chat sender with no linked member, who reaches nothing that exists until they link (§7.2). */
  unlinked?: boolean
  /** A sender whose platform can never link them, taken to be inside the organization: what they own and general access reach them (D62). */
  organizationSender?: boolean
  /** §7.3's walk reached no person (D41), unlike a sender who is simply not a member. */
  noPerson?: boolean
  /** Set when a cron or hook acts as its creator; `headless` when it has no target conversation. */
  trigger?: { createdByUserId: string | null; headless: boolean }
  /** The identity lookup failed, so nothing is decided and the agent may try again. */
  lookupFailed?: boolean
  /** What the revision records as the turn's initiator. */
  initiatedBy: string | null
}

const nobody: TurnPerson = { kind: 'nobody', initiatedBy: null }
const noPerson: TurnPerson = { ...nobody, noPerson: true }
/** Parent sessions D36's walk follows at most, past any real nesting of tasks and agent calls. */
const SESSION_WALK_MAX = 8
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Triggers no person stands behind (session-visibility.md). */
const AUTOMATION_PREFIXES = ['dream:']

const CANNOT_CHANGE: Record<ArtifactCannotChangeWho, string> = {
  'non-member':
    'only organization members who can edit this artifact may change it, and the person who started this turn is not one (a guest, a bot, or someone outside the organization); nothing was published',
  unlinked:
    'the person who started this turn has not linked their chat account to a member of the organization, so they cannot change artifacts until they link it; nothing was published',
  'trigger-creator':
    'this schedule or hook acts as the person who set it up, who can no longer change this artifact or has left the organization; nothing was published',
  viewer: 'the person who started this turn can only view this artifact; nothing was published',
  nobody:
    'this turn cannot be tied to a person, and an agent acts on artifacts only for a person; nothing was published'
}

/** Whose request a refusal turned away, for the daemon to word (§7.2, §7.3). */
function whoOf(person: TurnPerson): ArtifactCannotChangeWho {
  if (person.trigger) return 'trigger-creator'
  if (person.noPerson) return 'nobody'
  return person.unlinked ? 'unlinked' : 'non-member'
}

const cannotChange = (
  { refused, retryable }: { refused: ArtifactCannotChangeWho; retryable: boolean },
  ownerName: string | null = null
) =>
  new ArtifactRefusal(
    'cannot-change',
    'SCOPE_DENIED',
    retryable
      ? 'the control plane could not tell who started this turn, so the update was not published; try again'
      : refused === 'viewer'
        ? `${CANNOT_CHANGE.viewer}. To change it, ${ownerName ? `its owner, ${ownerName},` : 'its owner'} has to give them edit access`
        : CANNOT_CHANGE[refused],
    retryable,
    { who: refused, ...(refused === 'viewer' && ownerName ? { ownerName } : {}) }
  )

/** A viewer no list entry could help: only general access gives them someone else's artifact (D62), so the refusal names that. */
const viewerByGeneralAccess = () =>
  new ArtifactRefusal(
    'cannot-change',
    'SCOPE_DENIED',
    'the person who started this turn can only view this artifact; nothing was published. To let them change it, its owner has to set its general access to Editor',
    false,
    { who: 'viewer', byGeneralAccess: true }
  )

const notFound = () =>
  new ArtifactRefusal(
    'not-found',
    'SCOPE_DENIED',
    'no such artifact or revision that the person this turn acts for can open'
  )
const shareForbidden = () =>
  new ArtifactRefusal(
    'share-forbidden',
    'SCOPE_DENIED',
    'the person who started this turn may not share this artifact: only its owner shares it'
  )
/** The operator keeps this artifact, or every one, from being public (§8.5). */
const publicClosed = (state: PublicClosed) =>
  new ArtifactRefusal(
    'share-forbidden',
    'SCOPE_DENIED',
    state === 'public-blocked'
      ? 'whoever runs this deployment turned public access to this artifact off, and its owner cannot turn it back on'
      : 'public links are turned off on this deployment'
  )
/** Anonymous access is a person's own act in the console, since an agent may be following text it read rather than the person (§7.2, D61). */
const publicNeedsPerson = (artifact: ArtifactRecord, consoleLink: string) =>
  new ArtifactRefusal(
    'public-needs-person',
    'SCOPE_DENIED',
    artifact.generalAccess === 'link'
      ? `this artifact is already Anyone with the link; its public link is in its Share dialog in the console: ${consoleLink}`
      : `an agent cannot make an artifact public; its owner can choose Anyone with the link in its Share dialog in the console: ${consoleLink}`,
    false,
    { link: consoleLink }
  )
/** The same for someone with no account, whom the Share dialog cannot help (D62). */
const publicNotFromHere = () =>
  new ArtifactRefusal(
    'public-needs-person',
    'SCOPE_DENIED',
    'an agent cannot make an artifact public, and the person who started this turn has no AgentConnect account to do it with, so it cannot be done from this conversation'
  )
/** A WeCom owner approves a change of general access in the chat before it is made (D62). */
const needsApproval = (details: ArtifactNeedsApproval) =>
  new ArtifactRefusal(
    'needs-approval',
    'SCOPE_DENIED',
    'the artifact’s owner has to approve this change in the chat first; nothing changed',
    false,
    { ...details }
  )
const noConversation = () =>
  new ArtifactRefusal(
    'no-conversation',
    'CONFLICT',
    'this artifact has no effective or creation conversation scope, so Anyone in the conversation is not available for it'
  )
/** Whether two general accesses mean the same: Restricted has no role, and the organization tier is always listed (D43). */
const sameGeneralAccess = (
  a: Pick<ArtifactGeneralAccess, 'tier' | 'role'>,
  b: Pick<ArtifactGeneralAccess, 'tier' | 'role'>
): boolean => a.tier === b.tier && (a.tier === 'restricted' || a.role === b.role)
/** An organization Viewer is read-only in the console, and so through an agent acting as them (§6.1). */
const viewerReadOnly = (
  verb: string,
  reason: 'share-forbidden' | 'delete-forbidden' | 'folder-add-forbidden' = 'folder-add-forbidden'
) =>
  new ArtifactRefusal(
    reason,
    'SCOPE_DENIED',
    `the person who started this turn has the read-only Viewer role in the organization, so an agent cannot ${verb} for them`
  )
/** The source of a fork made at the click was deleted, or its revision removed, before the fork was ready (D13). */
const sourceGone = () =>
  new ArtifactRefusal('not-found', 'SCOPE_DENIED', 'the artifact or revision being forked no longer exists', false, {
    sourceGone: true
  })
const shareNotFound = () => new ArtifactRefusal('share-not-found', 'SCOPE_DENIED', 'no such share on this artifact')
const revisionLinksRemoved = () =>
  new ArtifactRefusal(
    'revision-links-removed',
    'CONFLICT',
    'links fixed to one revision no longer exist; change who can open the artifact with general access instead, and anyone it admits always sees the latest revision'
  )

/** A member's identities and the provider decisions `subjects` need, as the console resolves them for that member. */
export type ArtifactMemberAccess = (
  orgId: string,
  principal: ViewCtx,
  subjects: readonly ArtifactAccessSubject[]
) => Promise<Pick<ArtifactViewer, 'identitySet' | 'externalAccess' | 'editableAgentIds'>>

/** A fork made at the click (artifacts.md §11.7); the caller has checked that `userId` views `source` and may use `agent`. */
export interface ArtifactForkRequest {
  orgId: string
  source: ArtifactRecord
  revision: number
  agent: AgentRecord
  userId: string
  idempotencyKey: string
}

/** The fork's artifact once revision 1 is ready, its console path, and whether the key had already made it. */
export interface ArtifactForkResult {
  artifact: ArtifactRecord
  linkPath: string
  replayed: boolean
}

/** Restoring an older revision as the new latest (artifacts.md §11.4, D46); the caller has checked that `userId` may update `artifact`. */
export interface ArtifactRestoreRequest {
  orgId: string
  artifact: ArtifactRecord
  revision: number
  /** The latest revision the person saw, which must still be the latest (§5.6). */
  baseRevision: number
  userId: string
  idempotencyKey: string
}

/** The artifact once the restored revision is ready, its number, and whether the key had already made it. */
export interface ArtifactRestoreResult {
  artifact: ArtifactRecord
  revision: number
  replayed: boolean
}

/** A file a person uploads (artifacts.md §5.3); the caller has checked that they may add to `folderId`. */
export interface ArtifactUploadRequest {
  orgId: string
  userId: string
  /** The person as the revision names its producer. */
  userName: string
  /** The folder it lands in, or null for the person's top level, where it is Restricted. */
  folderId: string | null
  title: string
  manifest: ArtifactManifest
  idempotencyKey: string
}

/** A signed PUT for the file, or the artifact a repeated key already finished. */
export type ArtifactUploadResult =
  { state: 'pending'; artifact: ArtifactRecord; upload: TransferUrl } | { state: 'ready'; artifact: ArtifactRecord }

export interface ArtifactServiceDeps {
  transfer?: FileTransfer
  artifacts: ArtifactRepo
  sessions: Pick<SessionRepo, 'get'>
  users: Pick<UserRepo, 'activeMember'>
  agents: Pick<AgentRepo, 'get'>
  crons: Pick<CronRepo, 'listForAgent' | 'get'>
  hooks: Pick<HookRepo, 'get'>
  orgs: Pick<OrgRepo, 'slugById'>
  /** Resolves a chat member to the console member who linked it; absent leaves every chat initiator a non-member. */
  readAccess?: ReadAccessResolver
  /** A chat member as the namespaced identity `<platform>:<tenant>:<member>` (session-visibility.md §2), or null. */
  chatIdentity?: (agentId: string, integrationId: string, memberId: string) => Promise<string | null>
  /** The identity of a sender who counts as inside the organization though their platform can never link them, or null (D62). */
  organizationSender?: (
    orgId: string,
    agentId: string,
    integrationId: string,
    memberId: string
  ) => Promise<string | null>
  /** Share links; absent refuses `artifact/share|unshare` as not enabled and lists no shares. */
  shares?: ArtifactShareService
  /** Folders; absent refuses `artifact/folder/*` as not enabled and publishes every artifact at the top level (§15). */
  folders?: Pick<ArtifactFolderRepo, 'get' | 'create' | 'list'>
  /** Absent gives a member only their `user:` identity, no `external` access, and edit rights read here. */
  memberAccess?: ArtifactMemberAccess
  /** The organization's artifact total in bytes, null for none; absent sets no total (artifacts.md §10.2). */
  orgBytesLimit?: (orgId: string) => Promise<number | null>
  /** Whether the agent has Google Meeting where a meeting service is configured; absent, only a meeting's notes carry a recording. */
  meetingIntegration?: (agentId: string) => Promise<boolean>
  /** The console's origin, for absolute links. */
  webAppUrl?: string
  /** The PUT lifetime the bucket signs (`limits.putUrlSeconds`); a deletion sweeps once more after it. */
  uploadUrlSeconds?: number
  now?: () => number
  log?: { warn(obj: unknown, msg: string): void }
  /** Records what an agent changes for a person (§6.7); the console routes record their own. */
  audit?: Pick<AuditRepo, 'append'>
}

export interface ArtifactService {
  /** `artifact/publish/begin` from `daemonId`, whose retention ages the revision; the caller has checked that it serves `agent`. */
  begin(
    orgId: string,
    agent: AgentRecord,
    req: ArtifactPublishBeginReq,
    daemonId?: string,
    /** What that daemon advertises. */
    features?: readonly string[]
  ): Promise<ArtifactPublishBeginOk>
  /** `artifact/publish/complete`; HEADs every object before the revision becomes ready. */
  complete(orgId: string, req: ArtifactPublishCompleteReq): Promise<ArtifactPublished>
  /** `artifact/fetch`: GETs for a ready revision the session reaches. */
  fetch(orgId: string, req: ArtifactFetchReq): Promise<ArtifactFetchOk>
  /** `artifact/list`: a page of what the session reaches. */
  list(orgId: string, req: ArtifactListReq): Promise<ArtifactListOk>
  /** `artifact/share`: turn on or get the latest link, as the turn's person (§7.2); a revision's link is refused (D45). */
  share(orgId: string, req: ArtifactShareReq): Promise<ArtifactShareOk>
  /** `artifact/share` with `generalAccess`: set it as the share dialog does, as the turn's person (§6.2, §7.2). */
  setGeneralAccess(orgId: string, req: ArtifactShareReq): Promise<ArtifactGeneralAccessOk>
  /** `artifact/unshare`: turn one link off or reset it, with the turn member's §6.3 authority (§7.3). */
  unshare(orgId: string, req: ArtifactUnshareReq): Promise<ArtifactUnshareOk>
  /** `artifact/delete`: delete an artifact this agent produced, with the turn member's §6.3 authority (§7.3). */
  delete(orgId: string, req: ArtifactDeleteReq): Promise<ArtifactDeleteOk>
  /** Whether `folderId` and `artifact/folder/*` are served: this service was given folders (§15). */
  foldersServed(): boolean
  /** Whether an artifact's document may carry `recording` files: the deployment has a meeting service (google-meeting-service.md §7.3). */
  recordingsServed(): boolean
  /** Whether a publish's `meetingNotes` is filed in Meeting Notes: the deployment has a meeting service (google-meeting-service.md §8.4). */
  meetingNotesServed(): boolean
  /** Of these meetings, those that still have Meeting Notes, for the service's daily check (§9.3). */
  meetingNotesPresent(meetings: readonly { orgId: string; agentId: string; meetingId: string }[]): Promise<string[]>
  /** The meeting's notes when `viewer` may view them, else null (§8.4, §14). */
  viewableMeetingNotes(
    orgId: string,
    principal: ViewCtx,
    agentId: string,
    meetingId: string
  ): Promise<{ artifactId: string; title?: string } | null>
  /** By session id, the title of the notes each of these meetings' sessions made, for those `viewer` may view and that have one (§14). */
  meetingTitlesOf(orgId: string, principal: ViewCtx, sessionIds: readonly string[]): Promise<Map<string, string>>
  /** The session that made this artifact as a meeting's notes; null for any other artifact. */
  meetingNotesSessionId(orgId: string, artifactId: string): Promise<string | null>
  /** Whose agent keeps this meeting's notes, and the members who sent it, when `viewer` may view them; else null (§9.3). */
  meetingNotesAgent(
    orgId: string,
    principal: ViewCtx,
    meetingId: string
  ): Promise<{ agentId: string; memberUserIds: readonly string[] } | null>
  /** `artifact/folder/create`: a folder for the turn's person, with the defaults of where it was created (§15). */
  createFolder(orgId: string, req: ArtifactFolderCreateReq): Promise<ArtifactFolderCreateOk>
  /** `artifact/folder/list`: a page of the folders the turn's person can view (§15). */
  listFolders(orgId: string, req: ArtifactFolderListReq): Promise<ArtifactFolderListOk>
  /** Fork a ready revision into a new private artifact of `userId`, copying its objects inside the bucket (§11.7). */
  fork(req: ArtifactForkRequest): Promise<ArtifactForkResult>
  /** Publish a ready revision's content again as a new latest revision, copying its objects inside the bucket (D46). */
  restore(req: ArtifactRestoreRequest): Promise<ArtifactRestoreResult>
  /** Record a person's upload as a new artifact of theirs, pending until `completeUpload`, and sign the browser's PUT (§5.3). */
  beginUpload(req: ArtifactUploadRequest): Promise<ArtifactUploadResult>
  /** Check the uploaded object and make the artifact ready; only `userId`'s own upload, and repeatable; `settled` on the call that did it. */
  completeUpload(
    orgId: string,
    artifactId: string,
    userId: string
  ): Promise<{ artifact: ArtifactRecord; settled: boolean }>
  /** Delete the artifact's rows at once and then its objects (§10.1); the caller has checked §6.3. Null when it is gone. */
  deleteArtifact(orgId: string, artifactId: string): Promise<{ deletedAt: Date } | null>
  /** Sweep the objects of deletions due now, dropping each record after its last sweep; returns how many were dropped. */
  reap(): Promise<number>
  /** Remove up to `PRUNE_BATCH` revisions past their installation's retention, objects right after (§10.1); returns how many. */
  prune(): Promise<number>
  /** Remove up to `UNFINISHED_BATCH` pending or closed revisions whose PUTs have expired plus the grace (§10.1); returns how many. */
  removeUnfinished(): Promise<number>
  /** A browser GET for one file of a ready revision, downloaded as an attachment; undefined without a bucket. */
  fileDownload(revision: ArtifactRevisionRecord, path: string): Promise<TransferUrl | undefined>
}

const hexToBase64 = (hex: string): string => Buffer.from(hex, 'hex').toString('base64')
const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

/** The manifest's canonical JSON, so a replayed key can be compared with what it recorded. */
const canonicalManifest = (manifest: ArtifactManifest): string =>
  JSON.stringify({
    entry: manifest.entry,
    files: manifest.files.map((f) => [f.path, f.sha256, f.bytes, f.mediaType, ...(f.role ? [f.role] : [])])
  })

/** The most bytes `artifact_revision.totalBytes`, a Postgres integer, records. */
const REVISION_ROW_MAX_BYTES = 2 ** 31 - 1

/** The paths a meeting's recording may take, each with the one media type the console plays it by. */
const RECORDING_MEDIA_TYPES: Readonly<Record<string, string>> = {
  'recording.webm': 'audio/webm',
  'recording.ogg': 'audio/ogg'
}

/** Whether a notes manifest is one Markdown entry, plus at most one audio recording for a meeting (notes.md §5). */
function isNotesManifest(manifest: ArtifactManifest, meeting: boolean): boolean {
  const recordings = manifest.files.filter((file) => file.role === 'recording')
  const docs = manifest.files.filter((file) => file.role === undefined)
  const [doc] = docs
  if (docs.length !== 1 || !doc || doc.path !== manifest.entry || !isMarkdown(doc.mediaType, doc.path)) return false
  const [recording, ...more] = recordings
  if (!recording) return true
  return meeting && more.length === 0 && RECORDING_MEDIA_TYPES[recording.path] === recording.mediaType
}

/** Why recordings may not ride beside this manifest's document, or undefined; the organization's switch is checked apart (google-meeting-service.md §7.3). */
function recordingManifestProblem(manifest: ArtifactManifest): string | undefined {
  const entry = manifest.files.find((file) => file.path === manifest.entry)
  const linkable =
    entry && (isMarkdown(entry.mediaType, entry.path) || artifactKind(entry.mediaType, entry.path) === 'page')
  if (!entry || entry.role !== undefined || !linkable)
    return 'a recording rides beside a document that links to it: make the entry a Markdown or HTML document'
  if (manifest.files.some((file) => file.role === 'recording' && !file.mediaType.toLowerCase().startsWith('audio/')))
    return 'a recording is an audio file'
  return undefined
}

/** Who can open the artifact or folder now under the sharing model, for the agent to pass on (§7.2); public through a folder above too. */
export function accessSummary(artifact: SharedObjectRecord, ownerName: string | null = null): ArtifactAccessSummary {
  const owner = artifact.ownerIdentity
  return {
    owner: owner === null ? 'none' : owner.startsWith('user:') ? 'member' : 'unlinked',
    ...(ownerName ? { ownerName: ownerName.slice(0, 256) } : {}),
    generalAccess: {
      tier: artifact.generalAccess,
      role: artifact.generalAccessRole,
      listed: isListed(artifact)
    },
    ...(artifact.generalAccess === 'conversation' && (artifact.generalAccessProvider ?? artifact.externalProvider)
      ? { conversationProvider: (artifact.generalAccessProvider ?? artifact.externalProvider)! }
      : {}),
    entries: artifact.accessEntries.length,
    public: artifact.generalAccess === 'link'
  }
}

export function audienceSummary(artifact: ArtifactRecord): ArtifactAudienceSummary {
  const derived = derivedAudience(artifact)
  return {
    visibility: derived.visibility,
    ...(derived.visibility === 'external' && derived.externalProvider
      ? { externalProvider: derived.externalProvider }
      : {}),
    owned: artifact.ownerIdentity !== null
  }
}

/** A link as the agent sees it; a `latest` link names the newest ready revision, which it opens now. */
function shareSummary(share: ArtifactShareRecord, latestRevision: number): ArtifactShareSummary {
  return {
    shareId: share.id,
    kind: share.kind,
    revision: share.revisionNumber ?? latestRevision,
    audience: share.audience,
    displayTail: share.displayTail,
    createdAt: share.createdAt.toISOString()
  }
}

function reachSessionOf(session: SessionMetaRecord): ArtifactReachSession {
  return {
    orgId: session.orgId,
    agentId: session.agentId,
    visibility: session.visibility,
    externalProvider: session.externalProvider,
    externalScopeId: session.externalScopeId,
    externalResolution: session.externalResolution,
    notesSource: session.notesSource ?? null
  }
}

async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const at = next++
      out[at] = await fn(items[at] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

function decodeCursor(cursor: string | undefined): { updatedAt: Date; id: string } | undefined {
  if (!cursor) return undefined
  const decoded = decodeArtifactCursor(cursor)
  if (!decoded)
    throw new ArtifactRefusal('not-found', 'BAD_PAYLOAD', 'the list cursor is not one this control plane issued')
  return decoded
}

/** The person as the old audience rules took a turn's initiator, for the audience columns that still record the origin. */
function legacyInitiatorOf(person: TurnPerson): ArtifactInitiator {
  if (person.kind === 'notes') return { kind: 'notes' }
  if (person.trigger) return { kind: 'trigger', ...person.trigger }
  if (person.kind === 'member' && person.userId) return { kind: 'member', userId: person.userId }
  return { kind: 'nonMember' }
}

/** §6.2: a new artifact's general access and list by where it was created; the owner alone is on the list. */
export function defaultSharing(
  session: SessionMetaRecord,
  person: Pick<TurnPerson, 'trigger'>,
  organizationConversation = false
): MigratedSharing {
  const restricted: MigratedSharing = {
    generalAccess: 'restricted',
    generalAccessRole: 'viewer',
    listed: false,
    editorsCanShare: false,
    entries: []
  }
  if (person.trigger?.headless) return restricted
  switch (session.visibility) {
    case 'private':
    case 'schedule':
      return restricted
    case 'editors':
      // D36: the agent's editors keep reaching what is made in a conversation they can read.
      return {
        ...restricted,
        entries: [{ principal: { kind: 'agentEditors', agentId: session.agentId }, role: 'editor' }]
      }
    case 'org':
      return { ...restricted, generalAccess: 'organization', listed: true }
    case 'external':
      return session.externalResolution === 'settled' && session.externalProvider && session.externalScopeId
        ? {
            ...restricted,
            generalAccess: organizationConversation ? 'organization' : 'conversation',
            listed: organizationConversation
          }
        : restricted
  }
}

/** The folder list cursor: the last row's name and id, as the console's folder list pages. */
function encodeFolderCursor(row: ArtifactFolderCursor): string {
  return Buffer.from(JSON.stringify([row.name, row.id]), 'utf8').toString('base64url')
}

function decodeFolderCursor(cursor: string | undefined): ArtifactFolderCursor | undefined {
  if (!cursor) return undefined
  try {
    const [name, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [unknown, unknown]
    if (typeof name === 'string' && typeof id === 'string' && UUID_RE.test(id)) return { name, id }
  } catch {
    // Falls through to the refusal below.
  }
  throw new ArtifactRefusal('not-found', 'BAD_PAYLOAD', 'the folder list cursor is not one this control plane issued')
}

/** A meeting's name is its notes' title, once they have one of their own. */
const meetingTitle = (notes: Pick<ArtifactRecord, 'title'>): { title?: string } =>
  notes.title === MEETING_NOTES_UNNAMED ? {} : { title: notes.title }

export function createArtifactService(deps: ArtifactServiceDeps): ArtifactService {
  const { transfer, artifacts } = deps
  const now = deps.now ?? Date.now
  const purgeDelayMs = ((deps.uploadUrlSeconds ?? MAX_UPLOAD_URL_SECONDS) + SOURCE_CACHE_GRACE_SECONDS) * 1000

  const requireTransfer = (): FileTransfer => {
    if (!transfer)
      throw new ArtifactRefusal('transfer-unavailable', 'SCOPE_DENIED', 'this deployment has no bucket for artifacts')
    if (!transfer.enabled())
      throw new ArtifactRefusal('transfer-unavailable', 'SCOPE_DENIED', 'the transfer bucket is unavailable', true)
    return transfer
  }

  const refusalOf = (err: unknown): unknown =>
    err instanceof FileTransferError
      ? err.reason === 'too-large'
        ? new ArtifactRefusal('too-large', 'BAD_PAYLOAD', err.message)
        : new ArtifactRefusal(
            'transfer-unavailable',
            'SCOPE_DENIED',
            err.message,
            err.reason === 'transfer-unavailable'
          )
      : err

  /** The agent's own session whose content is still held; an unreported one may still be on its way. */
  const agentSession = async (orgId: string, agentId: string, sessionId: string): Promise<SessionMetaRecord> => {
    const session = await deps.sessions.get(OrgId(orgId), SessionId(sessionId))
    if (!session)
      throw new ArtifactRefusal(
        'session-unknown',
        'SCOPE_DENIED',
        'the control plane does not know this session yet',
        true
      )
    if (session.agentId !== agentId)
      throw new ArtifactRefusal('session-denied', 'SCOPE_DENIED', 'the session is not this agent’s')
    if (session.contentPurgedAt)
      throw new ArtifactRefusal('session-denied', 'SCOPE_DENIED', 'the session’s content was deleted')
    return session
  }

  /** A member who may act now, or nobody; `trigger` marks a cron or hook's creator (§7.3). */
  const memberPerson = async (
    orgId: string,
    userId: string | null,
    extra: Pick<TurnPerson, 'trigger' | 'initiatedBy'>
  ): Promise<TurnPerson> => {
    const member = userId ? await deps.users.activeMember(orgId, userId) : null
    return member && userId
      ? { kind: 'member', userId, role: member.role, identity: `user:${userId}`, ...extra }
      : { kind: 'nobody', ...extra }
  }

  /** A cron's or hook's creator as the person its run acts as; an unknown trigger or a removed creator is nobody (D41). */
  const triggerPerson = async (
    orgId: string,
    found: { createdByUserId: string | null; targetChannel: string | null } | null,
    initiatedBy: string
  ): Promise<TurnPerson> =>
    memberPerson(orgId, found?.createdByUserId ?? null, {
      trigger: {
        createdByUserId: found?.createdByUserId ?? null,
        headless: found ? found.targetChannel === null : true
      },
      initiatedBy
    })

  /** The person the daemon named as the turn's initiator (§7.3). */
  const personOfInitiator = async (orgId: string, agentId: string, initiator: WireInitiator): Promise<TurnPerson> => {
    switch (initiator.kind) {
      case 'console':
        return memberPerson(orgId, initiator.userId, { initiatedBy: `user:${initiator.userId}` })
      case 'chat': {
        const sender = await deps.organizationSender?.(orgId, agentId, initiator.integrationId, initiator.memberId)
        if (sender) return { kind: 'identity', identity: sender, organizationSender: true, initiatedBy: sender }
        const identity = (await deps.chatIdentity?.(agentId, initiator.integrationId, initiator.memberId)) ?? null
        if (!deps.readAccess) return identity ? { kind: 'identity', identity, initiatedBy: identity } : nobody
        try {
          const answer = await deps.readAccess(
            {
              agentId,
              asker: { integrationId: initiator.integrationId, memberId: initiator.memberId },
              sessionIds: []
            },
            orgId
          )
          if (answer.asker === 'linked' && answer.consoleUserId) {
            return memberPerson(orgId, answer.consoleUserId, { initiatedBy: `user:${answer.consoleUserId}` })
          }
          const unlinked = answer.asker === 'unlinked'
          return identity ? { kind: 'identity', identity, unlinked, initiatedBy: identity } : { ...nobody, unlinked }
        } catch (err) {
          // An identity lookup that fails decides nothing; the agent may try again.
          deps.log?.warn({ err, agentId }, 'artifact initiator lookup failed')
          return { ...nobody, lookupFailed: true }
        }
      }
      case 'cron': {
        const cron = (await deps.crons.listForAgent(AgentId(agentId))).find(
          (c) => c.id === CronId(initiator.cronId) && c.orgId === orgId
        )
        return triggerPerson(orgId, cron ?? null, `cron:${initiator.cronId}`)
      }
      case 'hook': {
        const hook = await deps.hooks.get(OrgId(orgId), HookId(initiator.hookId))
        return triggerPerson(orgId, hook && hook.agentId === agentId ? hook : null, `hook:${initiator.hookId}`)
      }
    }
  }

  /** D36's walk: the session's initiator, through the parent session a task or another agent's call came from, up to a person. */
  const personOfSession = async (session: SessionMetaRecord, depth = 0): Promise<TurnPerson> => {
    const orgId = session.orgId
    if (depth > SESSION_WALK_MAX) return noPerson
    const triggeredBy = session.triggeredBy ?? ''
    const cronId = session.cronId ?? (triggeredBy.startsWith('cron:') ? triggeredBy.slice('cron:'.length) : null)
    if (cronId) return triggerPerson(orgId, await deps.crons.get(OrgId(orgId), CronId(cronId)), `cron:${cronId}`)
    if (triggeredBy.startsWith('hook:')) {
      const hookId = triggeredBy.slice('hook:'.length)
      return triggerPerson(orgId, await deps.hooks.get(OrgId(orgId), HookId(hookId)), `hook:${hookId}`)
    }
    const parentId = session.taskParentSessionId ?? (UUID_RE.test(triggeredBy) ? session.parentSessionId : null)
    if (parentId) {
      // A parent gone or already purged leaves the chain with no person (D41).
      const parent = await deps.sessions.get(OrgId(orgId), SessionId(parentId))
      return parent && !parent.contentPurgedAt ? personOfSession(parent, depth + 1) : noPerson
    }
    const owner = session.ownerIdentity
    if (!owner || AUTOMATION_PREFIXES.some((prefix) => triggeredBy.startsWith(prefix))) return noPerson
    if (owner.startsWith('user:')) {
      const person = await memberPerson(orgId, owner.slice('user:'.length), { initiatedBy: owner })
      return person.kind === 'member' ? person : { kind: 'identity', identity: owner, initiatedBy: owner }
    }
    return { kind: 'identity', identity: owner, unlinked: true, initiatedBy: owner }
  }

  /** The person a turn acts as (D30, D36): the daemon's initiator, else the walk from the session; a notes run is its own kind. */
  const personOfTurn = async (
    orgId: string,
    agentId: string,
    session: SessionMetaRecord,
    initiator: WireInitiator | undefined
  ): Promise<TurnPerson> => {
    if (session.notesSource) return { kind: 'notes', initiatedBy: null }
    return initiator ? personOfInitiator(orgId, agentId, initiator) : personOfSession(session)
  }

  /** The session as a meeting's notes run would be: its source names the meeting, and the turn's member reads the notes (google-meeting-service.md §8.4). */
  const meetingNotesSession = async (
    orgId: string,
    agentId: string,
    session: SessionMetaRecord,
    req: ArtifactPublishBeginReq
  ): Promise<SessionMetaRecord> => {
    if (!deps.meetingIntegration)
      throw new ArtifactRefusal('notes-format', 'BAD_PAYLOAD', 'this deployment files no meeting notes')
    if (session.notesSource)
      throw new ArtifactRefusal('notes-format', 'BAD_PAYLOAD', 'a notes run writes only its own notes')
    const person = req.initiator ? await personOfInitiator(orgId, agentId, req.initiator) : nobody
    const memberUserIds = person.kind === 'member' && person.userId ? [person.userId] : []
    return { ...session, notesSource: { kind: 'meeting', meetingId: req.meetingNotes!.meetingId, memberUserIds } }
  }

  /** A member as a viewer of what `subjects` name, with the identities and provider decisions they need. */
  const memberViewer = async (
    orgId: string,
    principal: ViewCtx,
    subjects: readonly ArtifactAccessSubject[]
  ): Promise<ArtifactViewer> => {
    if (deps.memberAccess) return { orgId, principal, ...(await deps.memberAccess(orgId, principal, subjects)) }
    const agentIds = [...new Set(subjects.flatMap((s) => (s.visibility === 'editors' ? [s.agentId] : [])))]
    const agents = await Promise.all(agentIds.map((id) => deps.agents.get(OrgId(orgId), AgentId(id))))
    const editableAgentIds = new Set(agents.flatMap((a) => (a && canEdit(a, principal) ? [a.id as string] : [])))
    return { orgId, principal, identitySet: new Set([`user:${principal.userId}`]), editableAgentIds }
  }

  /** The person as a viewer of `artifact`; null for anyone but a member, who can reach nothing that exists (§7.2). */
  const viewerOf = async (person: TurnPerson, artifact: ArtifactRecord): Promise<ArtifactViewer | null> =>
    person.kind === 'member' && person.userId && person.role
      ? memberViewer(artifact.orgId, { userId: person.userId, role: person.role }, artifactAccessSubjects(artifact))
      : null

  /** Why someone who is not a member gets nothing that already exists (§7.2), worded for the agent to pass on. */
  const noAuthority = (person: TurnPerson, verb: string, reason?: 'share-forbidden' | 'delete-forbidden') => {
    if (person.organizationSender) {
      return new ArtifactRefusal(
        reason ?? 'folder-add-forbidden',
        'SCOPE_DENIED',
        `the person who started this turn has no AgentConnect account, so an agent cannot ${verb} for them`
      )
    }
    if (person.lookupFailed) {
      return new ArtifactRefusal(
        'no-member-authority',
        'SCOPE_DENIED',
        'the control plane could not tell who started this turn; try again',
        true
      )
    }
    if (person.kind === 'notes') {
      return new ArtifactRefusal(
        'no-member-authority',
        'SCOPE_DENIED',
        `cannot ${verb}: a notes run reaches only its own notes`
      )
    }
    const who = whoOf(person)
    const why: Record<Exclude<ArtifactCannotChangeWho, 'viewer'>, string> = {
      unlinked:
        'the person who started this turn has not linked their chat account to a member of the organization, and can create new artifacts but not reach existing ones until they link',
      'trigger-creator': 'this schedule or hook acts as the person who set it up, who has left the organization',
      nobody: 'this turn cannot be tied to a person, so it reaches no artifact',
      'non-member': 'the person who started this turn is not a member of the organization'
    }
    return new ArtifactRefusal(
      'no-member-authority',
      'SCOPE_DENIED',
      `cannot ${verb}: ${why[who as Exclude<ArtifactCannotChangeWho, 'viewer'>]}`,
      false,
      { who }
    )
  }

  /** The artifact a WeCom sender owns, to change its general access; one refusal for another's and an absent one, so it tells nothing about what exists (D62). */
  const ownedBySender = async (orgId: string, artifactId: string, identity: string) => {
    const artifact = await artifacts.get(orgId, artifactId)
    if (!artifact || artifact.latestRevision === 0 || artifact.ownerIdentity !== identity) throw shareForbidden()
    const principal: ViewCtx = { userId: identity, role: 'collaborator' }
    return { artifact, viewer: { orgId, principal, identitySet: new Set([identity]) } satisfies ArtifactViewer }
  }

  /** An existing artifact the person can view, or act on by `without` without a view (D39, D40); anything else is absent or refused. */
  const viewable = async (
    orgId: string,
    artifactId: string,
    person: TurnPerson,
    verb: string,
    without?: ArtifactPermission
  ): Promise<{ artifact: ArtifactRecord; viewer: ArtifactViewer; canView: boolean }> => {
    if (person.kind !== 'member')
      throw noAuthority(person, verb, without === ArtifactPermission.Delete ? 'delete-forbidden' : 'share-forbidden')
    const artifact = await artifacts.get(orgId, artifactId)
    if (!artifact || artifact.latestRevision === 0) throw notFound()
    const viewer = await viewerOf(person, artifact)
    if (!viewer) throw notFound()
    const canView = artifactCan(ArtifactPermission.View, sharingOf(artifact), viewer)
    if (!canView && !(without && artifactCan(without, sharingOf(artifact), viewer))) throw notFound()
    return { artifact, viewer, canView }
  }

  /** Why the person may not append to `artifact`, for the `cannot-change` refusal (§7.2); null when they may. */
  const updateRefusal = async (person: TurnPerson, artifact: ArtifactRecord): Promise<ArtifactRefusal | null> => {
    if (person.lookupFailed) return cannotChange({ refused: 'non-member', retryable: true })
    if (person.kind === 'member') {
      const viewer = await viewerOf(person, artifact)
      const sharing = sharingOf(artifact)
      if (viewer && artifactCan(ArtifactPermission.Update, sharing, viewer)) return null
      if (!viewer || !artifactCan(ArtifactPermission.View, sharing, viewer)) return notFound()
      return cannotChange({ refused: 'viewer', retryable: false }, await ownerNameOf(artifact))
    }
    if (person.organizationSender) {
      const role = organizationSenderRole(artifact, person.identity)
      if (roleAtLeast(role, 'editor')) return null
      return role ? viewerByGeneralAccess() : notFound()
    }
    return cannotChange({ refused: whoOf(person), retryable: false })
  }

  /** The owner's display name for a refusal, so the agent can say whom to ask (§7.2). */
  const ownerNameOf = async (artifact: Pick<ArtifactRecord, 'orgId' | 'ownerIdentity'>): Promise<string | null> => {
    const owner = artifact.ownerIdentity
    if (!owner?.startsWith('user:')) return null
    const member = await deps.users.activeMember(artifact.orgId, owner.slice('user:'.length))
    return member?.displayName ?? member?.email ?? null
  }

  const audit =
    deps.audit && createArtifactAudit({ audit: deps.audit, artifacts, ...(deps.log ? { log: deps.log } : {}) })
  const actorOf = (req: { agentId: string; sessionId: string }, person: TurnPerson): ArtifactAuditActor => ({
    userId: person.userId,
    source: 'agent',
    agentId: req.agentId,
    sessionId: req.sessionId
  })

  const requireShares = (): ArtifactShareService => {
    if (!deps.shares)
      throw new ArtifactRefusal('not-enabled', 'SCOPE_DENIED', 'this deployment does not offer artifact share links')
    return deps.shares
  }

  const requireFolders = (): NonNullable<ArtifactServiceDeps['folders']> => {
    if (!deps.folders)
      throw new ArtifactRefusal('not-enabled', 'SCOPE_DENIED', 'this deployment does not offer artifact folders')
    return deps.folders
  }

  /** The member as a viewer of every audience the organization's artifacts and folders name, for a list read in SQL (D37). */
  const orgMemberViewer = async (orgId: string, person: TurnPerson): Promise<ArtifactViewer | null> => {
    if (person.kind !== 'member' || !person.userId || !person.role) return null
    const keys = await artifacts.audienceKeys(orgId)
    return memberViewer(orgId, { userId: person.userId, role: person.role }, [
      ...keys.externalScopeIds.map((externalScopeId) => ({
        visibility: 'external' as const,
        externalProvider: null,
        externalScopeId
      })),
      ...keys.editorsAgentIds.map((agentId) => ({
        visibility: 'editors' as const,
        externalProvider: null,
        externalScopeId: null,
        agentId
      }))
    ])
  }

  /** A folder the person can view, with them as its viewer; anything else reads as absent. */
  const viewableFolder = async (
    orgId: string,
    folderId: string,
    person: TurnPerson
  ): Promise<{ folder: ArtifactFolderRecord; viewer: ArtifactViewer } | null> => {
    const folder = await requireFolders().get(orgId, folderId)
    if (!folder || person.kind !== 'member' || !person.userId || !person.role) return null
    const viewer = await memberViewer(
      orgId,
      { userId: person.userId, role: person.role },
      artifactAccessSubjects(folder)
    )
    return artifactCan(ArtifactPermission.View, sharingOf(folder), viewer) ? { folder, viewer } : null
  }

  /** Whether a new artifact goes into `folderId`: the person needs edit on it, and a refusal leaves it at the top level (§15). */
  const folderPlacement = async (
    orgId: string,
    folderId: string,
    person: TurnPerson
  ): Promise<{ folder: ArtifactFolderRecord } | Extract<ArtifactFolderPlacement, { placed: false }>> => {
    const refused = (reason: string, message: string) => ({ placed: false as const, folderId, reason, message })
    if (person.kind === 'notes') return refused('cannot-add', 'notes are never put in a folder')
    if (person.kind !== 'member') {
      const why = person.organizationSender
        ? 'the person who started this turn has no AgentConnect account, so it cannot reach an existing folder'
        : person.unlinked
          ? 'the person who started this turn has not linked their chat account, so it cannot reach an existing folder'
          : 'the person who started this turn is not a member of the organization, so it cannot reach an existing folder'
      return refused('no-member-authority', why)
    }
    const found = await viewableFolder(orgId, folderId, person)
    if (!found) return refused('not-found', 'no such folder that the person who started this turn can open')
    if (person.role === 'viewer') {
      return refused('cannot-add', viewerReadOnly('put things in a folder').message)
    }
    if (!artifactCan(ArtifactPermission.AddTo, sharingOf(found.folder), found.viewer)) {
      const owner = await ownerNameOf(found.folder)
      return refused(
        'cannot-add',
        `the person who started this turn can only view the folder "${found.folder.name}"; to put things in it, ${owner ? `its owner ${owner}` : 'its owner'} has to give them edit access`
      )
    }
    return found
  }

  /** The person as a viewer of a folder they just made; null for anyone but a member. */
  const viewerOfFolder = async (folder: ArtifactFolderRecord, person: TurnPerson): Promise<ArtifactViewer | null> =>
    person.kind === 'member' && person.userId && person.role
      ? memberViewer(folder.orgId, { userId: person.userId, role: person.role }, artifactAccessSubjects(folder))
      : null

  /** The folder's console page, `/<org slug>/artifacts?folder=<id>` (§15). */
  const folderLinkPathOf = async (folder: Pick<ArtifactFolderRecord, 'orgId' | 'id'>): Promise<string> => {
    const slug = (await deps.orgs.slugById(folder.orgId)) ?? folder.orgId
    return `/${encodeURIComponent(slug)}/artifacts?folder=${folder.id}`
  }

  // Public output links use the effective source; inherited items never mint a standalone token.
  const publicAddress = async (
    object: ArtifactRecord | ArtifactFolderRecord
  ): Promise<{ linkPath: string; link?: string } | undefined> => {
    if (object.generalAccess !== 'link' || !deps.shares) return undefined
    const folderId = object.generalAccessSourceId ?? ('parentId' in object ? object.id : null)
    const share = folderId
      ? await deps.shares.folderLink(object.orgId, folderId)
      : (await deps.shares.listActive(object.orgId, object.id)).find(
          (s) => s.kind === 'latest' && s.audience === 'public'
        )
    if (!share || share.revokedAt) return undefined
    const address = await deps.shares.linkOf(share)
    if (!address) return undefined
    const suffix = object.generalAccessSourceId
      ? `?${'folderId' in object ? 'artifact' : 'folder'}=${encodeURIComponent(object.id)}`
      : ''
    return { linkPath: address.linkPath + suffix, ...(address.link ? { link: address.link + suffix } : {}) }
  }

  /** A folder as the agent sees it; `viewer` is null for a person who is no member, who only ever sees what they just created. */
  const folderSummary = async (
    folder: ArtifactFolderRecord,
    viewer: ArtifactViewer | null
  ): Promise<ArtifactFolderSummary> => {
    const above = viewer ? visibleFoldersAbove(folder, viewer) : []
    const linkPath = await folderLinkPathOf(folder)
    return {
      folderId: folder.id,
      name: folder.name,
      ...(folder.parentId && above[0]?.id === folder.parentId ? { parentId: folder.parentId } : {}),
      path: above.reverse().map((f) => f.name),
      role: (viewer ? artifactRoleOf(sharingOf(folder), viewer) : null) ?? 'owner',
      access: accessSummary(folder, await ownerNameOf(folder)),
      publicLink: await publicAddress(folder),
      linkPath,
      ...absolute(linkPath),
      updatedAt: folder.updatedAt.toISOString()
    }
  }
  /** The source of a fork's revision 1, as the publish result reports it; undefined for anything else. */
  const forkedFromOf = async (
    artifact: ArtifactRecord,
    revision: number
  ): Promise<{ forkedFrom: ArtifactForkedFrom } | undefined> => {
    if (revision !== 1 || artifact.forkedFromArtifactId === null || artifact.forkedFromRevision === null) return
    const source = await artifacts.get(artifact.orgId, artifact.forkedFromArtifactId)
    return {
      forkedFrom: {
        artifactId: artifact.forkedFromArtifactId,
        revision: artifact.forkedFromRevision,
        ...(source ? { title: source.title } : {})
      }
    }
  }

  /** Delete every key, then drop the record if this sweep began after `purgeAfter`, else mark it swept; throws on a failed delete. */
  const sweep = async (bucket: FileTransfer, deletion: ArtifactDeletionRecord): Promise<boolean> => {
    const startedAt = now()
    // Keys were built from validated prefixes and manifest paths; anything else is skipped rather than sent.
    const keys = deletion.objectKeys.filter(isTransferObjectKey)
    await mapLimited(keys, DELETE_CONCURRENCY, (key) => bucket.deleteObject(key))
    if (startedAt >= deletion.purgeAfter.getTime()) {
      await artifacts.dropDeletion(deletion.id)
      return true
    }
    await artifacts.markDeletionSwept(deletion.id, new Date(startedAt))
    return false
  }

  const deleteArtifact = async (orgId: string, artifactId: string): Promise<{ deletedAt: Date } | null> => {
    const deletedAt = new Date(now())
    const deletion = await artifacts.deleteRecording(orgId, artifactId, {
      deletedAt,
      purgeAfter: new Date(deletedAt.getTime() + purgeDelayMs)
    })
    if (!deletion) return null
    // The first sweep cuts off GETs signed before the deletion; a failure is left to the reaper.
    if (transfer) {
      await sweep(transfer, deletion).catch((err: unknown) => {
        deps.log?.warn({ err, artifactId }, 'artifact deletion sweep failed; the reaper retries it')
      })
    }
    return { deletedAt }
  }

  /** The artifact's live links, at most `ARTIFACT_LIST_SHARES_MAX`; undefined without share links. */
  const liveLinks = async (artifact: ArtifactRecord): Promise<ArtifactShareSummary[] | undefined> =>
    deps.shares
      ? (await deps.shares.listActive(artifact.orgId, artifact.id))
          .slice(0, ARTIFACT_LIST_SHARES_MAX)
          .map((share) => shareSummary(share, artifact.latestRevision))
      : undefined

  /** The artifact's console page; pinned to `revision` when one is named (§8.2). */
  const linkPathOf = async (artifact: ArtifactRecord, revision?: number): Promise<string> => {
    const slug = (await deps.orgs.slugById(artifact.orgId)) ?? artifact.orgId
    const page = `/${encodeURIComponent(slug)}/artifacts/${artifact.id}`
    return revision === undefined ? page : `${page}?revision=${revision}`
  }
  const absolute = (path: string): { link?: string } => {
    const base = deps.webAppUrl?.replace(/\/+$/, '')
    return base ? { link: `${base}${path}` } : {}
  }
  /** Who can open the artifact now and the address to give, as a share with `generalAccess` answers. */
  const generalAccessAnswer = async (artifact: ArtifactRecord): Promise<ArtifactGeneralAccessOk> => {
    const linkPath = await linkPathOf(artifact)
    return {
      artifactId: artifact.id,
      title: artifact.title,
      access: accessSummary(artifact, await ownerNameOf(artifact)),
      linkPath,
      ...absolute(linkPath)
    }
  }

  const consoleLinkOf = async (artifact: ArtifactRecord): Promise<string> => {
    const path = await linkPathOf(artifact)
    return absolute(path).link ?? path
  }

  const published = async (artifact: ArtifactRecord, revision: number): Promise<ArtifactPublished> => {
    const linkPath = await linkPathOf(artifact, revision)
    // Every live link and its audience, so the agent can tell who sees this revision (§7.2).
    const links = await liveLinks(artifact)
    return {
      artifactId: artifact.id,
      revision,
      title: artifact.title,
      linkPath,
      ...absolute(linkPath),
      audience: audienceSummary(artifact),
      ...(links ? { links } : {}),
      ...(await forkedFromOf(artifact, revision)),
      access: accessSummary(artifact, await ownerNameOf(artifact)),
      publicLink: await publicAddress(artifact)
    }
  }

  /** The `stale-base` refusal (§5.6): the latest revision, and the paths changed since `baseRevision` while it is still kept. */
  const staleBase = async (
    orgId: string,
    artifactId: string,
    latestRevision: number,
    baseRevision: number | null
  ): Promise<ArtifactRefusal> => {
    const [latest, base] = await Promise.all([
      artifacts.getRevision(orgId, artifactId, latestRevision),
      baseRevision === null ? null : artifacts.getRevision(orgId, artifactId, baseRevision)
    ])
    if (latest?.state !== 'ready') return notFound()
    const details: ArtifactStaleBase = {
      ...(baseRevision === null ? {} : { baseRevision }),
      latest: {
        revision: latest.number,
        ...(latest.producedByAgentId ? { producedByAgentId: latest.producedByAgentId } : {}),
        producedByAgentName: latest.producedByAgentName,
        createdAt: latest.createdAt.toISOString()
      },
      ...(base?.state === 'ready' ? { changes: manifestChanges(base.manifest, latest.manifest) } : {})
    }
    const by = `${latest.producedByAgentName} at ${details.latest.createdAt}`
    const message =
      baseRevision === null
        ? `revision ${latest.number} (published by ${by}) became ready after this replacement began; publish again`
        : `revision ${latest.number} (published by ${by}) is now the latest, not revision ${baseRevision} this update was built on; fetch revision ${latest.number}, reapply the change and publish again on it`
    return new ArtifactRefusal('stale-base', 'CONFLICT', message, false, details)
  }

  /** §10.2's limits on one revision, then the most one transfer carries. */
  const requireWithinLimits = (bucket: FileTransfer, manifest: ArtifactManifest): void => {
    const over = artifactRevisionLimitProblem(manifest)
    if (over) {
      throw new ArtifactRefusal('revision-limit', 'BAD_PAYLOAD', over.message, false, {
        rule: over.rule,
        limit: over.limit,
        actual: over.actual
      })
    }
    const oversized = manifest.files.find((file) => file.bytes > bucket.maxBytes)
    if (oversized) {
      throw new ArtifactRefusal(
        'too-large',
        'BAD_PAYLOAD',
        `\`${oversized.path}\` exceeds the transfer limit of ${bucket.maxBytes} bytes`,
        false,
        { limit: bucket.maxBytes, actual: oversized.bytes }
      )
    }
  }

  const orgLimitRefusal = (err: ArtifactOrgLimitError, what: string) =>
    new ArtifactRefusal(
      'org-limit',
      'CONFLICT',
      `the organization’s artifacts may hold at most ${formatArtifactBytes(err.limit)}; ${err.used} bytes are in use and this ${what} adds ${err.bytes} bytes`,
      false,
      { limit: err.limit, used: err.used, bytes: err.bytes }
    )

  const limitsOf = async (orgId: string): Promise<ArtifactPublishLimits> => ({
    orgBytesLimit: (await deps.orgBytesLimit?.(orgId)) ?? null,
    uploadsCountSince: new Date(now() - UPLOAD_COUNTS_MS)
  })
  /** An upload that waited past its count is held to the total again, and one that no longer fits is refused as a new one is. */
  const orHeldToTotal = async <T>(run: Promise<T>): Promise<T> =>
    run.catch((err: unknown) => {
      throw err instanceof ArtifactOrgLimitError ? orgLimitRefusal(err, 'file') : err
    })

  /** Check a pending revision's objects against its manifest, unless a newer one already closed it, then settle it under the row lock. */
  const settle = async (
    orgId: string,
    bucket: FileTransfer,
    revision: ArtifactRevisionRecord
  ): Promise<{ artifact: ArtifactRecord; settled: boolean }> => {
    // Staleness only grows, so one seen without the lock skips the HEADs; the locked check below closes it.
    const current = await artifacts.get(orgId, revision.artifactId)
    if (!current) throw notFound()
    const stale =
      revision.baseRevision === null
        ? current.latestRevision > revision.number
        : current.latestRevision !== revision.baseRevision
    if (revision.state === 'pending' && !stale) {
      const missing = (
        await mapLimited(revision.manifest.files, HEAD_CONCURRENCY, async (file) =>
          (await bucket.holds({
            key: artifactObjectKey(revision.storagePrefix, file.path),
            size: file.bytes,
            sha256: hexToBase64(file.sha256)
          }))
            ? null
            : file.path
        ).catch((err: unknown) => {
          throw refusalOf(err)
        })
      ).filter((path): path is string => path !== null)
      if (missing.length > 0) {
        throw new ArtifactRefusal(
          'incomplete',
          'CONFLICT',
          `${missing.length} file(s) are missing or differ from the manifest`,
          false,
          { paths: missing.slice(0, 20) }
        )
      }
    }
    const settled = await orHeldToTotal(
      artifacts.markReady(orgId, revision.artifactId, revision.number, await limitsOf(orgId))
    )
    if (!settled) throw notFound()
    if (settled.state === 'closed') {
      throw await staleBase(orgId, revision.artifactId, settled.artifact.latestRevision, revision.baseRevision)
    }
    return { artifact: settled.artifact, settled: settled.settled }
  }

  return {
    async begin(orgId, agent, req, daemonId, features = []) {
      const bucket = requireTransfer()
      requireWithinLimits(bucket, req.manifest)
      // A revision row keeps its size as a 32-bit integer, which a recording outside the byte limit could pass.
      const totalBytes = req.manifest.files.reduce((sum, file) => sum + file.bytes, 0)
      if (totalBytes > REVISION_ROW_MAX_BYTES) {
        throw new ArtifactRefusal(
          'too-large',
          'BAD_PAYLOAD',
          `a revision holds at most ${REVISION_ROW_MAX_BYTES} bytes in all`
        )
      }
      const own = await agentSession(orgId, agent.id, req.sessionId)
      // The owner session's notes of a meeting are filed as a notes run's are (google-meeting-service.md §8.4).
      const session = req.meetingNotes ? await meetingNotesSession(orgId, agent.id, own, req) : own
      // Notes are one Markdown file, so a steered run cannot publish a page in their place (notes.md §5).
      const meeting = session.notesSource?.kind === 'meeting'
      if (session.notesSource && !isNotesManifest(req.manifest, meeting)) {
        const message = meeting
          ? 'notes are one Markdown file and at most one audio recording'
          : 'notes are one Markdown file'
        throw new ArtifactRefusal('notes-format', 'BAD_PAYLOAD', message)
      }
      // Recordings are left out of the revision's byte limit: a meeting's notes carry one, another document several while the agent has Google Meeting.
      if (!session.notesSource && req.manifest.files.some((file) => file.role !== undefined)) {
        if (!deps.meetingIntegration)
          throw new ArtifactRefusal('notes-format', 'BAD_PAYLOAD', "only a meeting's notes carry a recording")
        const problem = recordingManifestProblem(req.manifest)
        if (problem) throw new ArtifactRefusal('notes-format', 'BAD_PAYLOAD', problem)
        if (!(await deps.meetingIntegration(agent.id)))
          throw new ArtifactRefusal(
            'notes-format',
            'BAD_PAYLOAD',
            'recordings ride an artifact only while the agent has the Google Meeting integration'
          )
      }
      // A notes run has no person behind it and publishes as its own kind (notes.md §5).
      const person = await personOfTurn(orgId, agent.id, session, req.initiator)
      const { initiatedBy } = person
      const noAccount = person.organizationSender ? { personHasNoAccount: true as const } : {}
      const revision = {
        manifest: req.manifest,
        storageMode: 'signed' as const,
        storagePrefix: ({ artifactId, number }: { artifactId: string; number: number }) =>
          artifactRevisionPrefix(orgId, artifactId, number),
        producedByAgentId: agent.id,
        producedByAgentName: agent.displayName ?? agent.name,
        producedInSessionId: req.sessionId,
        initiatedBy,
        idempotencyKey: req.idempotencyKey,
        uploadsSignedAt: new Date(now()),
        // Neither a base nor `replace` is a replacement, which is what a daemon older than §5.6 sends.
        baseRevision: req.baseRevision ?? null,
        ...(daemonId ? { publishedByDaemonId: daemonId } : {})
      }

      const limits = await limitsOf(orgId)
      // A new artifact named a folder: it goes in only with the person's edit on it, else to the top level with why (§15).
      let placement: Awaited<ReturnType<typeof folderPlacement>> | undefined
      const place = async () => {
        if (req.folderId !== undefined && req.artifactId === undefined && deps.folders) {
          placement = await folderPlacement(orgId, req.folderId, person)
        }
      }
      // A new artifact belongs to the turn's person, with §6.2's defaults for where it was created (D32, D34, D36).
      const create = (title: string) => {
        // D41: a turn that cannot be tied to a person publishes nothing, a new artifact included.
        if (person.kind === 'nobody') throw cannotChange({ refused: whoOf(person), retryable: !!person.lookupFailed })
        // The old audience columns still describe where it came from; sharing decides who has access.
        const legacy = artifactAudienceFromSession(
          { ...reachSessionOf(session), ownerIdentity: session.ownerIdentity },
          legacyInitiatorOf(person)
        )
        const notes = person.kind === 'notes'
        const sharing = notes
          ? {
              ...migratedSharing(legacy, null),
              // Whoever has the link answers what waits for approval in the call; an older daemon asks nobody (google-meeting-service.md §8.4).
              ...(req.meetingNotes && features.includes(MEETING_SESSION_FEATURE)
                ? { generalAccess: 'organization' as const }
                : {})
            }
          : defaultSharing(session, person, !!(req.organizationConversation || req.publicConversation))
        return artifacts.create(
          {
            ...legacy,
            ownerIdentity: notes ? legacy.ownerIdentity : (person.identity ?? null),
            sharing,
            title,
            originSessionId: req.sessionId,
            ...(placement && 'folder' in placement ? { folderId: placement.folder.id } : {})
          },
          revision,
          limits
        )
      }
      let result
      try {
        // A notes run that names no artifact replaces its source's notes when they exist, so a conversation keeps one document.
        const notes = session.notesSource
          ? await artifacts.findNotes(orgId, artifactNotesSourceOf(agent.id, session.notesSource))
          : null
        if (req.artifactId === undefined && notes) {
          result = await artifacts.appendRevision(orgId, notes.id, revision, limits)
          if (!result) throw notFound()
          // Nobody renames notes by hand, so a meeting's take the title its session gives them (google-meeting-service.md §8.4).
          if (req.meetingNotes && req.title !== undefined && req.title !== notes.title) {
            const renamed = await artifacts.rename(orgId, notes.id, req.title)
            if (renamed) result = { ...result, artifact: renamed }
          }
        } else if (req.artifactId === undefined) {
          if (req.title === undefined)
            throw new ArtifactRefusal('title-required', 'BAD_PAYLOAD', 'a new artifact needs a title')
          await place()
          result = await create(req.title)
        } else {
          // Any agent the person uses may change what they may edit (D30); notes keep their own run (notes.md §5).
          const artifact = await artifacts.get(orgId, req.artifactId)
          if (!artifact || artifact.latestRevision === 0) throw notFound()
          // A notes run reaches only its own notes, so anything else reads as absent to it, as on fetch (notes.md §5).
          if (person.kind === 'notes' && !isNotesOfRun(artifact, reachSessionOf(session))) throw notFound()
          // Notes change only through their own conversation's notes run, which always may (notes.md §5).
          if (artifact.notesSource && !isNotesOfRun(artifact, reachSessionOf(session))) {
            throw new ArtifactRefusal(
              'not-producer',
              'SCOPE_DENIED',
              'only the notes run of their conversation revises notes'
            )
          }
          // A replayed key keeps what was decided when it began, a fork included; completion does not decide again.
          result = await artifacts.recorded(agent.id, req.idempotencyKey)
          if (!result && artifact.notesSource) {
            result = await artifacts.appendRevision(orgId, artifact.id, revision, limits)
            if (!result) throw notFound()
          } else if (!result) {
            // An editor's or the owner's update lands; anyone else is told why, and nothing forks by itself (§7.4).
            const refused = await updateRefusal(person, artifact)
            if (refused) throw refused
            result = await artifacts.appendRevision(orgId, artifact.id, revision, limits)
            if (!result) throw notFound()
          }
        }
      } catch (err) {
        if (err instanceof ArtifactIdempotencyConflictError) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', err.message)
        }
        if (err instanceof ArtifactStaleBaseError && req.artifactId !== undefined) {
          // A base before any revision is ready names nothing the session could have fetched.
          if (err.latestRevision === 0) throw notFound()
          throw await staleBase(orgId, req.artifactId, err.latestRevision, req.baseRevision ?? null)
        }
        if (err instanceof ArtifactOrgLimitError) {
          throw orgLimitRefusal(err, 'revision')
        }
        throw err
      }

      // Where a new artifact that named a folder went; a replay or a folder deleted meanwhile reads off the row (§15).
      const placed = result.artifact
      const folderOutcome = (): { folder: ArtifactFolderPlacement } | Record<string, never> => {
        if (req.folderId === undefined || req.artifactId !== undefined || !deps.folders || !placement) return {}
        if (placed.folderId === req.folderId) {
          const name = placed.folders[0]?.name ?? ('folder' in placement ? placement.folder.name : undefined)
          return name ? { folder: { placed: true, folderId: req.folderId, name } } : {}
        }
        if (!('folder' in placement)) return { folder: placement }
        const message = result?.replayed
          ? 'this publication was first recorded outside that folder'
          : 'the folder was deleted while publishing'
        return { folder: { placed: false, folderId: req.folderId, reason: 'folder-gone', message } }
      }
      // A replay is answered from what its key recorded, before any base comparison (§5.6).
      const fork = req.artifactId !== undefined && result.artifact.id !== req.artifactId
      if (result.replayed) {
        const sameTarget = fork
          ? result.artifact.forkedFromArtifactId === req.artifactId && result.revision.number === 1
          : req.artifactId !== undefined || result.artifact.forkedFromArtifactId === null
        if (!sameTarget) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another artifact')
        }
        if (canonicalManifest(result.revision.manifest) !== canonicalManifest(req.manifest)) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another manifest')
        }
        const sameBase = fork
          ? req.baseRevision === undefined || req.baseRevision === result.artifact.forkedFromRevision
          : result.revision.baseRevision === (req.baseRevision ?? null)
        if (!sameBase) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another base')
        }
        if (result.revision.state === 'ready') {
          return {
            state: 'ready',
            ...(await published(result.artifact, result.revision.number)),
            ...folderOutcome(),
            ...noAccount
          }
        }
        // Fresh PUTs restart the cleanup clock; one completed meanwhile answers ready, one the reaper removed is gone.
        const { artifactId, number } = result.revision
        if (!(await artifacts.touchUploads(orgId, artifactId, number, new Date(now())))) {
          const settled = await artifacts.getRevision(orgId, artifactId, number)
          if (settled?.state === 'ready') {
            return {
              state: 'ready',
              ...(await published(result.artifact, number)),
              ...folderOutcome(),
              ...noAccount
            }
          }
          throw notFound()
        }
      }
      const { storagePrefix, artifactId, number } = result.revision
      try {
        const uploads = await Promise.all(
          req.manifest.files.map(async (file) => {
            const put = await bucket.signPut({
              key: artifactObjectKey(storagePrefix, file.path),
              bytes: file.bytes,
              sha256: hexToBase64(file.sha256),
              network: req.network,
              retain: true
            })
            return { path: file.path, url: put.url, headers: put.headers, expiresAt: put.expiresAt }
          })
        )
        // A deletion that landed while signing wins and no URL leaves, so its last sweep only waits out URLs signed before it.
        if (!(await artifacts.get(orgId, artifactId))) throw notFound()
        return {
          state: 'pending',
          artifactId,
          revision: number,
          uploads: uploads.map(({ path, url, headers }) => ({ path, url, headers })),
          expiresAt: Math.min(...uploads.map((u) => u.expiresAt)),
          ...(fork ? await forkedFromOf(result.artifact, number) : {}),
          ...folderOutcome(),
          ...noAccount
        }
      } catch (err) {
        throw refusalOf(err)
      }
    },

    async complete(orgId, req) {
      const bucket = requireTransfer()
      const revision = await artifacts.getRevision(orgId, req.artifactId, req.revision)
      if (!revision || revision.producedByAgentId !== req.agentId) throw notFound()
      return await published((await settle(orgId, bucket, revision)).artifact, req.revision)
    },

    async fetch(orgId, req) {
      const bucket = requireTransfer()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = req.as ? null : await personOfTurn(orgId, req.agentId, session, req.initiator)
      const sender = person?.organizationSender === true
      // A notes run reads its own notes and nothing else (notes.md §5); a read as the organization what is open to all of it (§7.3); anyone else what their role lets them (D37).
      const artifact =
        person === null || person.kind === 'notes' || sender
          ? await artifacts.get(orgId, req.artifactId)
          : (await viewable(orgId, req.artifactId, person, 'fetch artifacts')).artifact
      if (!artifact || artifact.latestRevision === 0) throw notFound()
      if (person === null && !(organizationReads(artifact.generalAccess) && !sharingOf(artifact).unlisted))
        throw notFound()
      // An unlisted artifact opens for whoever has its id, as it does for a member (D62).
      if (sender && !organizationSenderRole(artifact, person.identity)) throw notFound()
      if (person?.kind === 'notes' && !isNotesOfRun(artifact, reachSessionOf(session))) throw notFound()
      const revision = await artifacts.getRevision(orgId, artifact.id, req.revision ?? artifact.latestRevision)
      if (!revision || revision.state !== 'ready') throw notFound()
      try {
        const gets = await Promise.all(
          revision.manifest.files.map(async (file) => ({
            path: file.path,
            get: await bucket.signGet({
              key: artifactObjectKey(revision.storagePrefix, file.path),
              network: req.network
            })
          }))
        )
        return {
          artifactId: artifact.id,
          revision: revision.number,
          title: artifact.title,
          manifest: revision.manifest,
          downloads: gets.map(({ path, get }) => ({ path, url: get.url })),
          expiresAt: Math.min(...gets.map(({ get }) => get.expiresAt))
        }
      } catch (err) {
        throw refusalOf(err)
      }
    },

    async list(orgId, req) {
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const cursor = decodeCursor(req.cursor)
      const person = req.as ? null : await personOfTurn(orgId, req.agentId, session, req.initiator)
      const page = { limit: ARTIFACT_LIST_PAGE_MAX + 1, ...(cursor ? { cursor } : {}) }
      let rows: ArtifactRecord[] = []
      let viewer: ArtifactViewer | null = null
      if (person === null || person.organizationSender)
        rows = await artifacts.listForOrganization(orgId, page, person?.identity)
      else if (person.kind === 'notes') rows = await artifacts.listReachable(reachSessionOf(session), undefined, page)
      else if (person.kind === 'member' && person.userId && person.role) {
        // What the person can see, as their console list shows it (D37).
        viewer = await orgMemberViewer(orgId, person)
        if (viewer) rows = await artifacts.listVisible(viewer, page)
      } else if (person.lookupFailed) throw noAuthority(person, 'list artifacts')
      const shown = rows.slice(0, ARTIFACT_LIST_PAGE_MAX)
      const entries = await mapLimited(shown, HEAD_CONCURRENCY, async (row): Promise<ArtifactListEntry | null> => {
        const latest = await artifacts.getRevision(orgId, row.id, row.latestRevision)
        if (!latest) return null
        const entry = latest.manifest.files.find((f) => f.path === latest.manifest.entry)
        const shares = await liveLinks(row)
        const role = viewer
          ? artifactRoleOf(sharingOf(row), viewer)
          : person?.organizationSender
            ? organizationSenderRole(row, person.identity)
            : null
        return {
          artifactId: row.id,
          title: row.title,
          audience: audienceSummary(row),
          producedByAgent: row.producedByAgentId === req.agentId,
          ...(role ? { role } : {}),
          access: accessSummary(row),
          updatedAt: row.updatedAt.toISOString(),
          latest: {
            revision: latest.number,
            entry: latest.manifest.entry,
            entryMediaType: entry?.mediaType ?? 'application/octet-stream',
            fileCount: latest.fileCount,
            totalBytes: latest.totalBytes,
            producedByAgentName: latest.producedByAgentName,
            createdAt: latest.createdAt.toISOString()
          },
          ...(shares ? { shares } : {})
        }
      })
      const last = shown.at(-1)
      return {
        artifacts: entries.filter((e): e is ArtifactListEntry => e !== null),
        ...(rows.length > ARTIFACT_LIST_PAGE_MAX && last ? { nextCursor: encodeArtifactCursor(last) } : {})
      }
    },

    async share(orgId, req) {
      const shares = requireShares()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = await personOfTurn(orgId, req.agentId, session, req.initiator)
      // Getting a link copies it, which needs a view of the artifact (§6.4).
      const { artifact, viewer } = await viewable(orgId, req.artifactId, person, 'share artifacts')
      if (req.audience === undefined) {
        throw new ArtifactRefusal('not-found', 'BAD_PAYLOAD', 'a link needs an audience')
      }
      // D45: no link stays on one revision; a request without `kind` is an older daemon's revision link.
      if (req.kind !== 'latest') throw revisionLinksRemoved()
      const mayShare = artifactCan(ArtifactPermission.Share, sharingOf(artifact), viewer)
      const watched = audit?.watchSharing(actorOf(req, person))
      const outcome = await shares.turnOn({
        orgId,
        artifactId: artifact.id,
        target: { kind: 'latest' },
        ...(watched ? { observe: watched.observe } : {}),
        audience: req.audience,
        enabledByIdentity: `user:${viewer.principal.userId}`,
        // A live link is returned as it is; turning one on is for whoever may share (§6.1), and a public one for a person.
        mayTurnOn: mayShare && req.audience !== 'public'
      })
      if (outcome.state === 'gone') throw notFound()
      if (outcome.state === 'forbidden') {
        if (mayShare) throw publicNeedsPerson(artifact, await consoleLinkOf(artifact))
        throw person.role === 'viewer' ? viewerReadOnly('share artifacts', 'share-forbidden') : shareForbidden()
      }
      if (outcome.state !== 'live') throw publicClosed(outcome.state)
      await watched?.record()
      return {
        ...shareSummary(outcome.share, artifact.latestRevision),
        artifactId: artifact.id,
        linkPath: outcome.link.linkPath,
        ...(outcome.link.link ? { link: outcome.link.link } : {}),
        turnedOn: outcome.turnedOn
      }
    },

    async setGeneralAccess(orgId, req) {
      const shares = requireShares()
      const change = req.generalAccess
      if (!change) throw new ArtifactRefusal('not-found', 'BAD_PAYLOAD', 'no general access was named')
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = await personOfTurn(orgId, req.agentId, session, req.initiator)
      const { artifact, viewer } =
        person.organizationSender && person.identity
          ? await ownedBySender(orgId, req.artifactId, person.identity)
          : await viewable(orgId, req.artifactId, person, 'share artifacts')
      if (person.role === 'viewer') throw viewerReadOnly('share artifacts', 'share-forbidden')
      // The share dialog's rule and link coupling, for whoever may share (§6.1, §8.3).
      if (!artifactCan(ArtifactPermission.Share, sharingOf(artifact), viewer)) throw shareForbidden()
      if (change.tier === 'link')
        throw person.organizationSender
          ? publicNotFromHere()
          : publicNeedsPerson(artifact, await consoleLinkOf(artifact))
      if (person.organizationSender) {
        // Everything else is checked first, so nobody is asked to approve what would be refused (D62).
        if (lacksConversation(artifact, change)) throw noConversation()
        const from = accessSummary(artifact).generalAccess
        // Already so: nothing is written, so a concurrent change is not undone without an approval.
        if (sameGeneralAccess(from, change)) return await generalAccessAnswer(artifact)
        if (!req.approvedFrom) throw needsApproval({ title: artifact.title, from })
      }
      const { approvedFrom } = req
      const guard =
        person.organizationSender && approvedFrom
          ? ({ generalAccess: tier, generalAccessRole: role }: SharingState) => {
              if (!sameGeneralAccess({ tier, role }, approvedFrom))
                throw needsApproval({
                  title: artifact.title,
                  from: { tier, role, listed: tier === 'organization' }
                })
            }
          : undefined
      const watched = audit?.watchSharing(actorOf(req, person))
      const set = await setGeneralAccess(
        { artifacts, shares },
        orgId,
        artifact,
        change,
        person.identity ?? `user:${viewer.principal.userId}`,
        watched?.observe,
        guard
      )
      if (set.state === 'no-conversation') {
        throw noConversation()
      }
      if (set.state === 'gone') throw notFound()
      if (set.state !== 'set') throw publicClosed(set.state)
      await watched?.record()
      return await generalAccessAnswer(set.artifact)
    },

    async unshare(orgId, req) {
      const shares = requireShares()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = await personOfTurn(orgId, req.agentId, session, req.initiator)
      // An organization owner turns off and resets links of what they cannot view, as moderation (§6.3).
      const { artifact, viewer, canView } = await viewable(
        orgId,
        req.artifactId,
        person,
        'turn links off',
        ArtifactPermission.ModerateLink
      )
      if (person.role === 'viewer') throw viewerReadOnly('turn links off', 'share-forbidden')
      const mayModerate = artifactCan(ArtifactPermission.ModerateLink, sharingOf(artifact), viewer)
      const share = await shares.get(orgId, artifact.id, req.shareId)
      if (!share) throw shareNotFound()
      if (req.reset) {
        if (!mayModerate) {
          throw new ArtifactRefusal(
            'share-forbidden',
            'SCOPE_DENIED',
            'only whoever may share this artifact, or an organization owner, may reset a link'
          )
        }
        const reset = await shares.reset(orgId, artifact.id, share.id)
        if (reset === null) throw shareNotFound()
        if (reset === 'legacy') {
          throw new ArtifactRefusal(
            'share-legacy',
            'CONFLICT',
            'this link was made before links could be shown again; turn it off and share the artifact again instead'
          )
        }
        // Copying the new address needs a view of the artifact, as copying any link does (§6.3).
        // Copying the new address needs a view of the artifact, as copying any link does (§6.4).
        const link = canView ? await shares.linkOf(reset) : null
        await audit?.linkReset(actorOf(req, person), artifact)
        const { shareId, kind, revision, audience } = shareSummary(reset, artifact.latestRevision)
        return {
          shareId,
          artifactId: artifact.id,
          ...(kind ? { kind } : {}),
          revision,
          audience,
          reset: {
            displayTail: reset.displayTail,
            live: reset.revokedAt === null,
            ...(link ? { linkPath: link.linkPath, ...(link.link ? { link: link.link } : {}) } : {})
          }
        }
      }
      if (!mayModerate) {
        throw new ArtifactRefusal(
          'share-forbidden',
          'SCOPE_DENIED',
          'only whoever may share this artifact, or an organization owner, may turn its links off'
        )
      }
      const watched = audit?.watchSharing(actorOf(req, person))
      const revoked = await shares.revoke(orgId, artifact.id, share.id, watched?.observe)
      if (!revoked?.revokedAt) throw shareNotFound()
      await watched?.record()
      return {
        shareId: revoked.id,
        artifactId: artifact.id,
        kind: revoked.kind,
        revision: revoked.revisionNumber ?? artifact.latestRevision,
        audience: revoked.audience,
        revokedAt: revoked.revokedAt.toISOString()
      }
    },

    async delete(orgId, req) {
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = await personOfTurn(orgId, req.agentId, session, req.initiator)
      // Organization owners delete what they cannot view, as moderation (D40).
      const { artifact, viewer } = await viewable(
        orgId,
        req.artifactId,
        person,
        'delete artifacts',
        ArtifactPermission.Delete
      )
      if (person.role === 'viewer') throw viewerReadOnly('delete artifacts', 'delete-forbidden')
      if (!artifactCan(ArtifactPermission.Delete, sharingOf(artifact), viewer)) {
        throw new ArtifactRefusal(
          'delete-forbidden',
          'SCOPE_DENIED',
          'only the artifact’s owner, or an organization owner, may delete it'
        )
      }
      const described = await audit?.describe(artifact)
      const deleted = await deleteArtifact(orgId, artifact.id)
      if (!deleted) throw notFound()
      await audit?.deleted(actorOf(req, person), artifact, described ?? {})
      return { artifactId: artifact.id, title: artifact.title, deletedAt: deleted.deletedAt.toISOString() }
    },

    foldersServed: () => deps.folders !== undefined,
    recordingsServed: () => deps.meetingIntegration !== undefined,
    meetingNotesServed: () => deps.meetingIntegration !== undefined,
    meetingNotesPresent: (meetings) => artifacts.meetingNotesPresent(meetings),
    async viewableMeetingNotes(orgId, principal, agentId, meetingId) {
      const notes = await artifacts.findNotes(orgId, { kind: 'meeting', agentId, meetingId })
      if (!notes || notes.latestRevision === 0) return null
      const viewer = await memberViewer(orgId, principal, artifactAccessSubjects(notes))
      return artifactCan(ArtifactPermission.View, sharingOf(notes), viewer)
        ? { artifactId: notes.id, ...meetingTitle(notes) }
        : null
    },
    async meetingTitlesOf(orgId, principal, sessionIds) {
      const made = await artifacts.meetingNotesFrom(orgId, sessionIds)
      if (made.length === 0) return new Map()
      const viewer = await memberViewer(orgId, principal, made.flatMap(artifactAccessSubjects))
      return new Map(
        made.flatMap((notes) => {
          const { title } = meetingTitle(notes)
          return title && artifactCan(ArtifactPermission.View, sharingOf(notes), viewer)
            ? [[notes.originSessionId!, title] as const]
            : []
        })
      )
    },
    async meetingNotesSessionId(orgId, artifactId) {
      const artifact = await artifacts.get(orgId, artifactId)
      return artifact?.notesSource?.kind === 'meeting' ? artifact.originSessionId : null
    },
    async meetingNotesAgent(orgId, principal, meetingId) {
      for (const notes of await artifacts.meetingNotesOf(orgId, meetingId)) {
        const viewer = await memberViewer(orgId, principal, artifactAccessSubjects(notes))
        if (notes.notesSource && artifactCan(ArtifactPermission.View, sharingOf(notes), viewer))
          return { agentId: notes.notesSource.agentId, memberUserIds: notes.notesMembers ?? [] }
      }
      return null
    },

    async createFolder(orgId, req) {
      const folders = requireFolders()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = await personOfTurn(orgId, req.agentId, session, req.initiator)
      if (person.role === 'viewer') throw viewerReadOnly('create folders')
      // As a new artifact: anyone with a person behind the turn, a not-yet-linked chat account included (§7.2, D41).
      if (person.kind === 'notes' || person.kind === 'nobody') throw noAuthority(person, 'create folders')
      let parentId: string | null = null
      if (req.parentId !== undefined) {
        if (person.kind !== 'member') throw noAuthority(person, 'create folders in an existing folder')
        const parent = await viewableFolder(orgId, req.parentId, person)
        if (!parent) throw notFound()
        if (!artifactCan(ArtifactPermission.AddTo, sharingOf(parent.folder), parent.viewer)) {
          const owner = await ownerNameOf(parent.folder)
          throw new ArtifactRefusal(
            'folder-add-forbidden',
            'SCOPE_DENIED',
            `the person who started this turn can only view the folder "${parent.folder.name}"; to create in it, ${owner ? `its owner ${owner}` : 'its owner'} has to give them edit access`
          )
        }
        parentId = parent.folder.id
      }
      // Root folders use the creation audience (Organization Viewer for confirmed open channels); nested folders inherit.
      const sharing = defaultSharing(session, person, !!(req.organizationConversation || req.publicConversation))
      const conversation =
        sharing.generalAccess === 'conversation' ||
        (sharing.generalAccess === 'organization' && session.visibility === 'external')
      const created = await folders.create({
        orgId,
        name: req.name,
        ownerIdentity: person.identity ?? null,
        parentId,
        externalProvider: conversation ? session.externalProvider : null,
        externalScopeId: conversation ? session.externalScopeId : null,
        sharing
      })
      if (created === 'parent-gone') throw notFound()
      if (created === 'too-deep') {
        throw new ArtifactRefusal('folder-too-deep', 'CONFLICT', 'folders nest at most 20 levels deep')
      }
      return folderSummary(created, await viewerOfFolder(created, person))
    },

    async listFolders(orgId, req) {
      const folders = requireFolders()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const person = await personOfTurn(orgId, req.agentId, session, req.initiator)
      const cursor = decodeFolderCursor(req.cursor)
      if (person.lookupFailed) throw noAuthority(person, 'list folders')
      // Only a member reaches what exists; anyone else sees no folder, as listArtifacts shows them nothing (§7.2).
      const viewer = await orgMemberViewer(orgId, person)
      if (!viewer) return { folders: [] }
      let parentId: string | null | undefined
      if (req.parentId === 'root') parentId = null
      else if (req.parentId !== undefined) {
        const parent = await viewableFolder(orgId, req.parentId, person)
        if (!parent) throw notFound()
        parentId = parent.folder.id
      }
      const rows = await folders.list(viewer, parentId === undefined ? {} : { parentId }, {
        limit: ARTIFACT_FOLDER_LIST_PAGE_MAX + 1,
        ...(cursor ? { cursor } : {})
      })
      const shown = rows.slice(0, ARTIFACT_FOLDER_LIST_PAGE_MAX)
      const last = shown.at(-1)
      return {
        folders: await mapLimited(shown, HEAD_CONCURRENCY, (folder) => folderSummary(folder, viewer)),
        ...(rows.length > ARTIFACT_FOLDER_LIST_PAGE_MAX && last ? { nextCursor: encodeFolderCursor(last) } : {})
      }
    },

    async fork({ orgId, source, revision: number, agent, userId, idempotencyKey }) {
      const bucket = requireTransfer()
      // Notes are never forked: a copy would be a second record no run keeps current, and could carry a meeting's recording out (notes.md §5).
      if (source.notesSource) throw notFound()
      const from = await artifacts.getRevision(orgId, source.id, number)
      if (from?.state !== 'ready') throw notFound()
      const key: ArtifactRevisionKey = { orgId, artifactId: source.id, number }
      const owner = `user:${userId}`
      let result
      try {
        result = await artifacts.createFork(
          key,
          {
            orgId,
            title: source.title,
            // The person who clicked owns it and alone sees it until they widen it (P16).
            visibility: 'private',
            ownerIdentity: owner,
            externalProvider: null,
            externalScopeId: null,
            editorsAgentId: null,
            originSessionId: null,
            forkedFrom: { artifactId: source.id, revision: number }
          },
          {
            manifest: from.manifest,
            storageMode: 'signed',
            storagePrefix: (at) => artifactRevisionPrefix(orgId, at.artifactId, at.number),
            producedByAgentId: agent.id,
            producedByAgentName: agent.displayName ?? agent.name,
            producedInSessionId: null,
            initiatedBy: owner,
            // Scoped to the organization and person, so another member's key never answers with their fork.
            idempotencyKey: `fork:${orgId}:${userId}:${idempotencyKey}`,
            baseRevision: null,
            uploadsSignedAt: new Date(now())
          },
          await limitsOf(orgId)
        )
      } catch (err) {
        if (err instanceof ArtifactIdempotencyConflictError) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another fork')
        }
        if (err instanceof ArtifactOrgLimitError) {
          throw orgLimitRefusal(err, 'fork')
        }
        throw err
      }
      if (!result) throw sourceGone()
      const fork = result.artifact
      const done = async (artifact: ArtifactRecord) => ({
        artifact,
        linkPath: await linkPathOf(artifact, 1),
        replayed: result.replayed
      })
      if (result.replayed) {
        if (result.revision.state === 'ready') return await done(fork)
        // A repeated click finishes what an earlier one left, and restarts its cleanup clock (§10.1).
        if (!(await artifacts.touchUploads(orgId, fork.id, 1, new Date(now())))) {
          const settled = await artifacts.get(orgId, fork.id)
          if (settled && settled.latestRevision >= 1) return await done(settled)
          throw notFound()
        }
      }
      // A deletion wins over a copy in flight: the fork is removed and fails as the source does (D13).
      const failIfSourceGone = async () => {
        const still = await artifacts.getRevision(orgId, source.id, number)
        if (still?.state === 'ready') return
        await deleteArtifact(orgId, fork.id)
        throw sourceGone()
      }
      const target = result.revision.storagePrefix
      let missing: string[]
      try {
        await mapLimited(from.manifest.files, COPY_CONCURRENCY, (file) =>
          bucket.copyObject({
            from: artifactObjectKey(from.storagePrefix, file.path),
            to: artifactObjectKey(target, file.path)
          })
        )
        missing = (
          await mapLimited(from.manifest.files, HEAD_CONCURRENCY, async (file) =>
            (await bucket.holds({
              key: artifactObjectKey(target, file.path),
              size: file.bytes,
              sha256: hexToBase64(file.sha256)
            }))
              ? null
              : file.path
          )
        ).filter((path): path is string => path !== null)
      } catch (err) {
        await failIfSourceGone()
        // Left pending: the same key copies again, and the cleanup of unfinished revisions removes it otherwise.
        deps.log?.warn({ err, artifactId: fork.id }, 'artifact fork copy failed')
        throw new ArtifactRefusal(
          'transfer-unavailable',
          'SCOPE_DENIED',
          'the files could not be copied; try again',
          true
        )
      }
      if (missing.length > 0) {
        await failIfSourceGone()
        throw new ArtifactRefusal(
          'incomplete',
          'CONFLICT',
          `${missing.length} copied file(s) differ from the manifest; try again`,
          true,
          { paths: missing.slice(0, 20) }
        )
      }
      const settled = await artifacts.markForkReady(orgId, fork.id, key)
      if (settled === 'source-gone') {
        await deleteArtifact(orgId, fork.id)
        throw sourceGone()
      }
      if (settled?.state !== 'ready') throw notFound()
      return await done(settled.artifact)
    },

    async restore({ orgId, artifact, revision: number, baseRevision, userId, idempotencyKey }) {
      const bucket = requireTransfer()
      const from = await artifacts.getRevision(orgId, artifact.id, number)
      if (from?.state !== 'ready') throw notFound()
      let result
      try {
        result = await artifacts.restoreRevision(
          { orgId, artifactId: artifact.id, number },
          {
            manifest: from.manifest,
            storageMode: 'signed',
            storagePrefix: (at) => artifactRevisionPrefix(orgId, at.artifactId, at.number),
            // The content's producer stays its producer; the person who restored it is the initiator (D46).
            producedByAgentId: from.producedByAgentId,
            producedByAgentName: from.producedByAgentName,
            producedInSessionId: null,
            initiatedBy: `user:${userId}`,
            idempotencyKey: `restore:${orgId}:${userId}:${idempotencyKey}`,
            baseRevision,
            uploadsSignedAt: new Date(now())
          },
          await limitsOf(orgId)
        )
      } catch (err) {
        if (err instanceof ArtifactIdempotencyConflictError) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another restore')
        }
        if (err instanceof ArtifactStaleBaseError)
          throw await staleBase(orgId, artifact.id, err.latestRevision, baseRevision)
        if (err instanceof ArtifactOrgLimitError) {
          throw orgLimitRefusal(err, 'restore')
        }
        throw err
      }
      if (!result) throw notFound()
      const target = result.revision
      const sameRestore =
        target.baseRevision === baseRevision && canonicalManifest(target.manifest) === canonicalManifest(from.manifest)
      if (result.replayed && !sameRestore) {
        throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another restore')
      }
      const done = (restored: ArtifactRecord) => ({
        artifact: restored,
        revision: target.number,
        replayed: result.replayed
      })
      if (result.replayed) {
        if (target.state === 'ready') return done(result.artifact)
        // A repeated click finishes what an earlier one left, and restarts its cleanup clock (§10.1).
        if (!(await artifacts.touchUploads(orgId, artifact.id, target.number, new Date(now())))) {
          const settled = await artifacts.markReady(orgId, artifact.id, target.number)
          if (!settled) throw notFound()
          if (settled.state === 'closed') {
            throw await staleBase(orgId, artifact.id, settled.artifact.latestRevision, baseRevision)
          }
          return done(settled.artifact)
        }
      }
      try {
        await mapLimited(from.manifest.files, COPY_CONCURRENCY, (file) =>
          bucket.copyObject({
            from: artifactObjectKey(from.storagePrefix, file.path),
            to: artifactObjectKey(target.storagePrefix, file.path)
          })
        )
      } catch (err) {
        // Left pending: the same key copies again, and the cleanup of unfinished revisions removes it otherwise.
        deps.log?.warn({ err, artifactId: artifact.id }, 'artifact restore copy failed')
        const still = await artifacts.getRevision(orgId, artifact.id, number)
        if (still?.state !== 'ready') throw notFound()
        throw new ArtifactRefusal(
          'transfer-unavailable',
          'SCOPE_DENIED',
          'the files could not be copied; try again',
          true
        )
      }
      const missing = (
        await mapLimited(from.manifest.files, HEAD_CONCURRENCY, async (file) =>
          (await bucket.holds({
            key: artifactObjectKey(target.storagePrefix, file.path),
            size: file.bytes,
            sha256: hexToBase64(file.sha256)
          }))
            ? null
            : file.path
        ).catch((err: unknown) => {
          throw refusalOf(err)
        })
      ).filter((path): path is string => path !== null)
      if (missing.length > 0) {
        throw new ArtifactRefusal(
          'incomplete',
          'CONFLICT',
          `${missing.length} copied file(s) differ from the manifest; try again`,
          true,
          { paths: missing.slice(0, 20) }
        )
      }
      // The base is checked again under the row lock, so a publish that got there first closes this one (§5.6).
      const settled = await artifacts.markReady(orgId, artifact.id, target.number)
      if (!settled) throw notFound()
      if (settled.state === 'closed') {
        throw await staleBase(orgId, artifact.id, settled.artifact.latestRevision, baseRevision)
      }
      return done(settled.artifact)
    },

    async beginUpload({ orgId, userId, userName, folderId, title, manifest, idempotencyKey }) {
      const bucket = requireTransfer()
      requireWithinLimits(bucket, manifest)
      const owner = `user:${userId}`
      const [file] = manifest.files
      if (!file || manifest.files.length !== 1) throw new Error('an upload is one file')
      let result
      try {
        result = await artifacts.create(
          {
            orgId,
            title,
            // Restricted to its owner; in a folder the repository makes it follow the folder instead (D53).
            visibility: 'private',
            ownerIdentity: owner,
            externalProvider: null,
            externalScopeId: null,
            editorsAgentId: null,
            originSessionId: null,
            folderId
          },
          {
            manifest,
            storageMode: 'signed',
            storagePrefix: (at) => artifactRevisionPrefix(orgId, at.artifactId, at.number),
            producedByAgentId: null,
            producedByAgentName: userName,
            producedInSessionId: null,
            initiatedBy: owner,
            // Scoped to the organization and person, so another member's key never answers with their upload.
            idempotencyKey: `${UPLOAD_KEY_PREFIX}${orgId}:${userId}:${idempotencyKey}`,
            baseRevision: null,
            uploadsSignedAt: new Date(now())
          },
          { ...(await limitsOf(orgId)), pendingUploads: PENDING_UPLOADS }
        )
      } catch (err) {
        if (err instanceof ArtifactIdempotencyConflictError) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', err.message)
        }
        if (err instanceof ArtifactPendingUploadsError) throw new ArtifactUploadsPending(err.scope, err.limit)
        if (err instanceof ArtifactOrgLimitError) throw orgLimitRefusal(err, 'file')
        throw err
      }
      const { artifact, revision } = result
      if (result.replayed) {
        if (canonicalManifest(revision.manifest) !== canonicalManifest(manifest)) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another file')
        }
        if (revision.state === 'ready') return { state: 'ready', artifact }
        // The folder decides who can open it, so a pending upload never finishes anywhere but where this call asks.
        if (artifact.folderId !== folderId) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another folder')
        }
        // A fresh PUT restarts the cleanup clock; one completed meanwhile answers ready, one the reaper removed is gone.
        const touched = await orHeldToTotal(
          artifacts.touchUploads(orgId, artifact.id, revision.number, new Date(now()), await limitsOf(orgId))
        )
        if (!touched) {
          const current = await artifacts.get(orgId, artifact.id)
          if (current && current.latestRevision > 0) return { state: 'ready', artifact: current }
          throw notFound()
        }
      }
      try {
        const upload = await bucket.signPut({
          key: artifactObjectKey(revision.storagePrefix, file.path),
          bytes: file.bytes,
          sha256: hexToBase64(file.sha256),
          network: 'public',
          retain: true
        })
        // A deletion that landed while signing wins and no URL leaves, as for a publish.
        if (!(await artifacts.get(orgId, artifact.id))) throw notFound()
        return { state: 'pending', artifact, upload }
      } catch (err) {
        throw refusalOf(err)
      }
    },

    async completeUpload(orgId, artifactId, userId) {
      const bucket = requireTransfer()
      const revision = await artifacts.getRevision(orgId, artifactId, 1)
      const own = revision?.producedByAgentId === null && revision.initiatedBy === `user:${userId}`
      if (!revision || !own) throw notFound()
      return await settle(orgId, bucket, revision)
    },

    deleteArtifact,

    async reap() {
      if (!transfer) return 0
      let dropped = 0
      let failure: unknown
      for (const deletion of await artifacts.dueDeletions(new Date(now()), REAP_BATCH)) {
        // One failed deletion never blocks the rest; its record stays for the next pass.
        try {
          if (await sweep(transfer, deletion)) dropped += 1
        } catch (err) {
          failure ??= err
        }
      }
      if (failure !== undefined) throw failure
      return dropped
    },

    async prune() {
      if (!transfer) return 0
      const at = new Date(now())
      let pruned = 0
      let failure: unknown
      for (const key of await artifacts.expiredRevisions(at, PRUNE_BATCH)) {
        try {
          // Re-decided under the artifact's lock: a share created or a retention changed since the scan keeps it.
          const deletion = await artifacts.expireRecording(key, { deletedAt: at, purgeAfter: at }, (facts) =>
            revisionExpired(facts, at.getTime())
          )
          if (!deletion) continue
          pruned += 1
          await sweep(transfer, deletion).catch((err: unknown) => {
            deps.log?.warn({ err, ...key }, 'expired artifact revision sweep failed; the reaper retries it')
          })
        } catch (err) {
          failure ??= err
        }
      }
      if (failure !== undefined) throw failure
      return pruned
    },

    async removeUnfinished() {
      if (!transfer) return 0
      const at = new Date(now())
      let removed = 0
      let failure: unknown
      for (const key of await artifacts.unfinishedRevisions(new Date(at.getTime() - purgeDelayMs), UNFINISHED_BATCH)) {
        try {
          // Every PUT signed for it has expired, so one sweep is the last; a replay since the scan keeps it.
          const deletion = await artifacts.removeUnfinished(key, { deletedAt: at, purgeAfter: at }, (facts) =>
            unfinishedRevisionExpired(facts, at.getTime(), purgeDelayMs)
          )
          if (!deletion) continue
          removed += 1
          await sweep(transfer, deletion).catch((err: unknown) => {
            deps.log?.warn({ err, ...key }, 'unfinished artifact revision sweep failed; the reaper retries it')
          })
        } catch (err) {
          failure ??= err
        }
      }
      if (failure !== undefined) throw failure
      return removed
    },

    async fileDownload(revision, path) {
      if (!transfer || !revision.manifest.files.some((f) => f.path === path)) return undefined
      return await transfer.signDownload({ key: artifactObjectKey(revision.storagePrefix, path), name: basename(path) })
    }
  }
}
