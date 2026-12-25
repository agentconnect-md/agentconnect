import { z } from 'zod'
import { TransferNetwork } from './file-transfer.js'

// Artifacts (docs/designs/artifacts.md): the daemon publishes, fetches and lists over CP-signed URLs; bytes never ride this WS.

/** This CP answers `artifact/publish/begin|complete`, `artifact/fetch` and `artifact/list` (artifacts.md §5.3). */
export const ARTIFACTS_FEATURE = 'artifacts-v1'
/** This CP also answers `artifact/share` and `artifact/unshare`, and lists active shares (artifacts.md §7.1, §8.3). */
export const ARTIFACT_SHARES_FEATURE = 'artifact-shares-v1'
/** This CP also answers `artifact/delete` (artifacts.md §7.1, D13). */
export const ARTIFACT_DELETE_FEATURE = 'artifact-delete-v1'
/** This CP checks an update's `baseRevision` or `replace` at begin and completion, refusing a stale one as `stale-base` (artifacts.md §5.6). */
export const ARTIFACT_BASE_FEATURE = 'artifact-base-v1'
/** This CP serves D27 links: one `latest` link per artifact and one per revision, the same link every time, and unshare's `reset` (artifacts.md §7.1, §8.3). */
export const ARTIFACT_LINKS_FEATURE = 'artifact-links-v2'
/** This CP refuses an update from someone who may not change the artifact as `cannot-change`; one before `artifact-sharing-v1` may fork it instead (artifacts.md §7.2). */
export const ARTIFACT_FORK_FEATURE = 'artifact-fork-v1'
/** This CP takes `generalAccess` on `artifact/share` and reports `access` and `role` on its results (artifacts.md §6.2, §7.2). */
export const ARTIFACT_SHARING_FEATURE = 'artifact-sharing-v1'
/** This CP takes `folderId` on a publish's begin and reports where it went, and answers `artifact/folder/create|list` (artifacts.md §7.2, §15). */
export const ARTIFACT_FOLDERS_FEATURE = 'artifact-folders-v1'
/** This CP takes `recording` files beside an artifact's document while its organization has Google Meeting on (google-meeting-service.md §7.3). */
export const ARTIFACT_RECORDINGS_FEATURE = 'artifact-recordings-v1'
/** This CP takes `as: 'organization'` on `artifact/fetch` and `artifact/list`; an older one would read as a person instead (artifacts.md §7.3). */
export const ARTIFACT_ORGANIZATION_READ_FEATURE = 'artifact-organization-read-v1'

/** Files one revision may hold (artifacts.md §10.2). */
export const ARTIFACT_MAX_FILES = 200
/** Bytes one revision may hold across its files (artifacts.md §10.2). */
export const ARTIFACT_MAX_BYTES = 200 * 1024 * 1024
/** UTF-8 bytes of one manifest path, so the whole object key stays inside S3's 1024-byte limit. */
export const ARTIFACT_PATH_MAX_BYTES = 768
/** UTF-8 bytes of one path segment, the common filesystem limit. */
export const ARTIFACT_SEGMENT_MAX_BYTES = 255
export const ARTIFACT_TITLE_MAX = 200
/** Artifacts one `artifact/list` page holds at most. */
export const ARTIFACT_LIST_PAGE_MAX = 25
/** Folders one `artifact/folder/list` page holds at most. */
export const ARTIFACT_FOLDER_LIST_PAGE_MAX = 50
/** Live links one list entry or publish result carries at most, newest first. */
export const ARTIFACT_LIST_SHARES_MAX = 20
/** Paths one `stale-base` refusal lists at most, across added, changed and removed (artifacts.md §5.6). */
export const ARTIFACT_STALE_PATHS_MAX = 50

const CONTROL_RE = /[\u0000-\u001f\u007f]/
const utf8 = new TextEncoder()
const utf8Bytes = (text: string): number => utf8.encode(text).length

/** Why a manifest path breaks §5.4, or undefined when it is a relative POSIX path the store and a checkout both accept. */
export function artifactPathProblem(path: string): string | undefined {
  if (path.length === 0) return 'the path is empty'
  if (utf8Bytes(path) > ARTIFACT_PATH_MAX_BYTES) return `the path is longer than ${ARTIFACT_PATH_MAX_BYTES} bytes`
  if (path.startsWith('/')) return 'the path is absolute'
  if (path.includes('\\')) return 'the path contains a backslash'
  if (CONTROL_RE.test(path)) return 'the path contains a control character'
  // The shim and its worker own `/__ac/` on every revision origin (artifacts.md §5.5).
  if (path.toLowerCase().startsWith('__ac/')) return 'the path is under `__ac/`, which is reserved'
  for (const segment of path.split('/')) {
    if (segment === '') return 'the path has an empty segment'
    if (segment === '.' || segment === '..') return 'the path has a `.` or `..` segment'
    if (segment.toLowerCase() === '.git') return 'the path has a `.git` component'
    if (utf8Bytes(segment) > ARTIFACT_SEGMENT_MAX_BYTES)
      return `a path segment is longer than ${ARTIFACT_SEGMENT_MAX_BYTES} bytes`
  }
  return undefined
}

/** Bytes as whole MB when they divide evenly, so a refusal reads `200 MB` rather than a byte count. */
export function formatArtifactBytes(bytes: number): string {
  const mb = 1024 * 1024
  return bytes >= mb && bytes % mb === 0 ? `${bytes / mb} MB` : `${bytes} bytes`
}

/** What a file is beyond content: `recording` is a meeting's call audio, outside §10.2's byte limit (google-meeting-service.md §7.3). */
export const ArtifactFileRole = z.enum(['recording'])
export type ArtifactFileRole = z.infer<typeof ArtifactFileRole>

/** A per-revision limit a manifest breaks (§10.2), or undefined; the CP refuses it at begin as `revision-limit`. */
export function artifactRevisionLimitProblem(manifest: {
  files: ReadonlyArray<{ bytes: number; role?: ArtifactFileRole | undefined }>
}): { rule: 'files' | 'bytes'; limit: number; actual: number; message: string } | undefined {
  const count = manifest.files.length
  if (count > ARTIFACT_MAX_FILES)
    return {
      rule: 'files',
      limit: ARTIFACT_MAX_FILES,
      actual: count,
      message: `a revision holds at most ${ARTIFACT_MAX_FILES} files, and this one has ${count}`
    }
  // A recording still counts as a file and toward the organization's total, but not toward the revision's bytes.
  const total = manifest.files.reduce((sum, file) => (file.role === 'recording' ? sum : sum + file.bytes), 0)
  if (total > ARTIFACT_MAX_BYTES)
    return {
      rule: 'bytes',
      limit: ARTIFACT_MAX_BYTES,
      actual: total,
      message: `a revision holds at most ${formatArtifactBytes(ARTIFACT_MAX_BYTES)}, and this one has ${total} bytes`
    }
  return undefined
}

/** The form two paths collide in: Unicode NFC, then case-folded (upper then lower folds `ß` with `SS`). */
export function artifactPathFoldKey(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC')
}

export const ArtifactPath = z
  .string()
  .min(1)
  .max(ARTIFACT_PATH_MAX_BYTES)
  .superRefine((path, ctx) => {
    const problem = artifactPathProblem(path)
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem })
  })

/** Lower-case hex SHA-256 of a file's bytes, the manifest's form. */
export const ArtifactSha256 = z.string().regex(/^[0-9a-f]{64}$/)

/** A bare `type/subtype`; the console renders a single file by it (artifacts.md §9). */
export const ArtifactMediaType = z
  .string()
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/)

export const ArtifactManifestFile = z.object({
  path: ArtifactPath,
  sha256: ArtifactSha256,
  // An empty file has nothing to sign a checksum PUT for; the daemon leaves it out.
  bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  mediaType: ArtifactMediaType,
  // A meeting's notes carry one toward `notes-meeting-recording-v1`, any artifact's document several toward `artifact-recordings-v1`.
  role: ArtifactFileRole.optional()
})
export type ArtifactManifestFile = z.infer<typeof ArtifactManifestFile>

/** One revision's content (§4, §5.4); the §10.2 limits are `artifactRevisionLimitProblem`, so the CP can refuse them by name. */
export const ArtifactManifest = z
  .object({
    entry: ArtifactPath,
    files: z.array(ArtifactManifestFile).min(1)
  })
  .superRefine((manifest, ctx) => {
    const folded = new Map<string, string>()
    for (const file of manifest.files) {
      const key = artifactPathFoldKey(file.path)
      const clash = folded.get(key)
      if (clash !== undefined) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `\`${file.path}\` collides with \`${clash}\`` })
        return
      }
      folded.set(key, file.path)
    }
    for (const file of manifest.files) {
      const segments = artifactPathFoldKey(file.path).split('/')
      for (let i = 1; i < segments.length; i += 1) {
        const parent = folded.get(segments.slice(0, i).join('/'))
        if (parent !== undefined) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `\`${file.path}\` is inside the file \`${parent}\`` })
          return
        }
      }
    }
    if (!manifest.files.some((file) => file.path === manifest.entry)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'the entry must be one of the files', path: ['entry'] })
    }
  })
export type ArtifactManifest = z.infer<typeof ArtifactManifest>

export const ArtifactTitle = z
  .string()
  .max(ARTIFACT_TITLE_MAX)
  .refine((title) => title.trim().length > 0 && !CONTROL_RE.test(title), 'a title is non-blank text on one line')

/** Who started the publishing turn, so the CP can resolve owner and provenance (artifacts.md §6.1, §7.3). */
export const ArtifactInitiator = z.discriminatedUnion('kind', [
  /** A signed-in console user. */
  z.object({ kind: z.literal('console'), userId: z.string().min(1).max(256) }),
  /** A chat member on one of the agent's bots; the CP resolves whether a console member linked it. */
  z.object({ kind: z.literal('chat'), integrationId: z.string().uuid(), memberId: z.string().min(1).max(256) }),
  /** A cron run; its creator owns what it publishes. */
  z.object({ kind: z.literal('cron'), cronId: z.string().min(1).max(256) }),
  /** A hook run; its creator owns what it publishes. */
  z.object({ kind: z.literal('hook'), hookId: z.string().min(1).max(256) })
])
export type ArtifactInitiator = z.infer<typeof ArtifactInitiator>

export const ArtifactVisibility = z.enum(['private', 'org', 'external', 'editors'])
export type ArtifactVisibility = z.infer<typeof ArtifactVisibility>

/** Who sees the artifact now, so the agent can tell the person (artifacts.md §7.2). */
export const ArtifactAudienceSummary = z.object({
  visibility: ArtifactVisibility,
  /** The platform whose source scope an `external` artifact follows. */
  externalProvider: z.string().min(1).max(64).optional(),
  /** False for an artifact with no owner, which organization owners manage. */
  owned: z.boolean()
})
export type ArtifactAudienceSummary = z.infer<typeof ArtifactAudienceSummary>

/** General access's four tiers (artifacts.md §6.2): `conversation` is Anyone in the conversation, `link` Anyone with the link. */
export const ArtifactGeneralAccessTier = z.enum(['restricted', 'conversation', 'organization', 'link'])
export type ArtifactGeneralAccessTier = z.infer<typeof ArtifactGeneralAccessTier>

/** The role a tier or an entry gives (artifacts.md §6.1). */
export const ArtifactGrantRole = z.enum(['viewer', 'editor'])
export type ArtifactGrantRole = z.infer<typeof ArtifactGrantRole>

/** A person's role on an artifact: the highest of ownership, the list and general access (artifacts.md §6.1). */
export const ArtifactRole = z.enum(['viewer', 'editor', 'owner'])
export type ArtifactRole = z.infer<typeof ArtifactRole>

/** General access as set: `role` means nothing for `restricted`, and only `organization` can be `listed` (artifacts.md §6.2). */
export const ArtifactGeneralAccess = z.object({
  tier: ArtifactGeneralAccessTier,
  role: ArtifactGrantRole,
  listed: z.boolean()
})
export type ArtifactGeneralAccess = z.infer<typeof ArtifactGeneralAccess>

/** Who can open an artifact now under the sharing model, so the agent can tell the person (artifacts.md §7.2). */
export const ArtifactAccessSummary = z.object({
  /** `member` is a member of the organization, `unlinked` a chat identity not yet linked, `none` an artifact organization owners manage. */
  owner: z.enum(['member', 'unlinked', 'none']),
  /** The owner's display name, when a member; absent where the CP did not look it up. */
  ownerName: z.string().min(1).max(256).optional(),
  generalAccess: ArtifactGeneralAccess,
  /** The platform of the conversation `conversation` general access refers to. */
  conversationProvider: z.string().min(1).max(64).optional(),
  /** People and groups on the list besides the owner. */
  entries: z.number().int().nonnegative(),
  /** Anyone with the link opens it without signing in, through its own general access or a folder's above it. */
  public: z.boolean()
})
export type ArtifactAccessSummary = z.infer<typeof ArtifactAccessSummary>

/** Why a publish's `folderId` was not used: no folder the person can view, only a view of it, no member behind the turn, or deleted meanwhile (§15). */
export const ArtifactFolderPlacementRefusal = z.enum(['not-found', 'cannot-add', 'no-member-authority', 'folder-gone'])
export type ArtifactFolderPlacementRefusal = z.infer<typeof ArtifactFolderPlacementRefusal>

/** Where a publish that named a folder went: into it, or to the person's top level with why (§15: publishing never fails because of a folder). */
export const ArtifactFolderPlacement = z.discriminatedUnion('placed', [
  z.object({ placed: z.literal(true), folderId: z.string().uuid(), name: ArtifactTitle }),
  z.object({
    placed: z.literal(false),
    folderId: z.string().uuid(),
    reason: z.string().min(1).max(64),
    /** The CP's words for the agent to pass on. */
    message: z.string().min(1).max(512)
  })
])
export type ArtifactFolderPlacement = z.infer<typeof ArtifactFolderPlacement>

// Optional anonymous address; the existing console address remains available for older clients.
const ArtifactPublicAddress = z.object({ linkPath: z.string().min(1).max(512), link: z.string().url().optional() })

/** A folder as the agent sees it (artifacts.md §15): who can open it, the person's role and its console address. */
export const ArtifactFolderSummary = z.object({
  publicLink: ArtifactPublicAddress.optional(),
  folderId: z.string().uuid(),
  name: ArtifactTitle,
  /** The folder it is in, when the person can view it; absent at the top level or when they cannot. */
  parentId: z.string().uuid().optional(),
  /** The names of the folders above it the person can view, top first. */
  path: z.array(ArtifactTitle).max(20),
  role: ArtifactRole,
  access: ArtifactAccessSummary,
  /** The console page, `/<org slug>/artifacts?folder=<id>`, which needs a sign-in. */
  linkPath: z.string().min(1).max(512),
  link: z.string().url().optional(),
  updatedAt: z.string().datetime()
})
export type ArtifactFolderSummary = z.infer<typeof ArtifactFolderSummary>

export const ArtifactShareAudience = z.enum(['public', 'org'])
export type ArtifactShareAudience = z.infer<typeof ArtifactShareAudience>

/** `latest` follows the newest ready revision; `revision` stayed on one, until D45 turned every such link off (artifacts.md §8.3). */
export const ArtifactShareKind = z.enum(['latest', 'revision'])
export type ArtifactShareKind = z.infer<typeof ArtifactShareKind>

/** A live link as the agent sees it; never its token, which only a share or reset reply carries. */
export const ArtifactShareSummary = z.object({
  shareId: z.string().uuid(),
  /** Absent from a CP without `artifact-links-v2`, where every link is a `revision` link. */
  kind: ArtifactShareKind.optional(),
  /** The revision the link opens now: a `revision` link's own, or the newest ready one for a `latest` link. */
  revision: z.number().int().positive(),
  audience: ArtifactShareAudience,
  /** The token's last characters, so a person can tell links apart. */
  displayTail: z.string().min(1).max(16),
  createdAt: z.string().datetime()
})
export type ArtifactShareSummary = z.infer<typeof ArtifactShareSummary>

/** The artifact a fork was made from and the revision it was built on (artifacts.md §7.4). */
export const ArtifactForkedFrom = z.object({
  artifactId: z.string().uuid(),
  revision: z.number().int().positive(),
  /** The source's title, which the publishing session could reach; absent once the source is deleted. */
  title: ArtifactTitle.optional()
})
export type ArtifactForkedFrom = z.infer<typeof ArtifactForkedFrom>

/** A ready revision as the publish result reports it. */
export const ArtifactPublished = z.object({
  publicLink: ArtifactPublicAddress.optional(),
  artifactId: z.string().uuid(),
  revision: z.number().int().positive(),
  title: ArtifactTitle,
  /** The console path pinned to this revision, `/<org slug>/artifacts/<id>?revision=<n>` (artifacts.md §8.2). */
  linkPath: z.string().min(1).max(512),
  /** The same link on the console's origin, when the CP knows it. */
  link: z.string().url().optional(),
  audience: ArtifactAudienceSummary,
  /** Every live link and its audience, so the agent can tell who sees this revision (§7.2); absent from a CP without `artifact-links-v2`. */
  links: z.array(ArtifactShareSummary).max(ARTIFACT_LIST_SHARES_MAX).optional(),
  /** Set by a CP with `artifact-fork-v1` only, which forked an update its person may not make; a newer CP refuses it instead (§7.2). */
  forkedFrom: ArtifactForkedFrom.optional(),
  /** Who can open it now; absent from a CP without `artifact-sharing-v1`. */
  access: ArtifactAccessSummary.optional()
})
export type ArtifactPublished = z.infer<typeof ArtifactPublished>

/** One file's presigned PUT. */
export const ArtifactUpload = z.object({
  path: ArtifactPath,
  url: z.string().url(),
  /** The exact headers the PUT signed; send them unchanged with the file's bytes. */
  headers: z.record(z.string(), z.string())
})
export type ArtifactUpload = z.infer<typeof ArtifactUpload>

/** A retry key, unique per producing agent; a retried publish with it gets the same revision back. */
export const ArtifactIdempotencyKey = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)

/** D→C REQ: record a pending revision, a new artifact when `artifactId` is absent, and presign one PUT per file. */
export const ArtifactPublishBeginReq = z
  .object({
    agentId: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
    /** Append to this artifact; the agent must have produced its revision 1 and the session must reach it. */
    artifactId: z.string().uuid().optional(),
    /** Required to create; an append keeps the artifact's title, which only people rename, but a meeting's notes take this one. */
    title: ArtifactTitle.optional(),
    manifest: ArtifactManifest,
    idempotencyKey: ArtifactIdempotencyKey,
    network: TransferNetwork,
    /** Absent for a turn no person or trigger started: the artifact then has no owner. */
    initiator: ArtifactInitiator.optional(),
    /** An update built on this revision, accepted only while it is the latest (§5.6); send only to a CP with `artifact-base-v1`. */
    baseRevision: z.number().int().positive().optional(),
    /** An update meant to stand in for the latest, with no base compared; an update with neither is one too, as older daemons send. */
    replace: z.literal(true).optional(),
    /** A new artifact's folder, which needs the person's edit on it; send only to a CP with `artifact-folders-v1` (§15). */
    folderId: z.string().uuid().optional(),
    /** Daemon-derived Organization Viewer default; old CPs ignore it and keep their scoped fallback. */
    organizationConversation: z.literal(true).optional(),
    /** The owner session's notes of a meeting (google-meeting-service.md §8.4), filed in Meeting Notes; only to a CP with `meeting-service-notes-v1`. */
    meetingNotes: z.object({ meetingId: z.string().uuid() }).strict().optional(),
    /** Legacy Organization Viewer verdict; remove only after pre-D55 daemons are no longer admitted. Never emit it. */
    publicConversation: z.literal(true).optional()
  })
  .superRefine((req, ctx) => {
    if ((req.organizationConversation || req.publicConversation) && req.artifactId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'a conversation default applies only to a new artifact',
        path: [req.organizationConversation ? 'organizationConversation' : 'publicConversation']
      })
    }
    if (
      req.meetingNotes &&
      (req.artifactId !== undefined || req.folderId !== undefined || req.organizationConversation)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'meeting notes find their own artifact and folder',
        path: ['meetingNotes']
      })
    }
    if (req.folderId !== undefined && req.artifactId !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'a folder is chosen only for a new artifact', path: ['folderId'] })
    }
    if (req.baseRevision !== undefined && req.replace) {
      ctx.addIssue({ code: 'custom', message: 'name a base revision or replace, not both', path: ['replace'] })
    }
    if (req.artifactId === undefined && (req.baseRevision !== undefined || req.replace)) {
      ctx.addIssue({ code: 'custom', message: 'a base revision or replace needs an artifactId', path: ['artifactId'] })
    }
  })
export type ArtifactPublishBeginReq = z.infer<typeof ArtifactPublishBeginReq>

/** C→D REP: PUTs for a pending revision, or the ready result a replayed key already reached. */
export const ArtifactPublishBeginOk = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('pending'),
    artifactId: z.string().uuid(),
    revision: z.number().int().positive(),
    /** One per manifest file, in manifest order. */
    uploads: z.array(ArtifactUpload).max(ARTIFACT_MAX_FILES),
    /** When the PUTs stop being accepted, epoch milliseconds. */
    expiresAt: z.number().int(),
    /** Set by a CP with `artifact-fork-v1` only, when this pending revision 1 forks the artifact the update named; upload to `artifactId` as usual. */
    forkedFrom: ArtifactForkedFrom.optional(),
    /** For a begin that named `folderId`: whether the new artifact went into it, and why not (§15). */
    folder: ArtifactFolderPlacement.optional(),
    /** The turn's person can have no console account, so no console link opens for them (artifacts.md D62). */
    personHasNoAccount: z.literal(true).optional()
  }),
  ArtifactPublished.extend({
    state: z.literal('ready'),
    folder: ArtifactFolderPlacement.optional(),
    personHasNoAccount: z.literal(true).optional()
  })
])
export type ArtifactPublishBeginOk = z.infer<typeof ArtifactPublishBeginOk>

/** D→C REQ: every PUT succeeded; the CP checks each object before the revision becomes ready. */
export const ArtifactPublishCompleteReq = z.object({
  agentId: z.string().uuid(),
  artifactId: z.string().uuid(),
  revision: z.number().int().positive()
})
export type ArtifactPublishCompleteReq = z.infer<typeof ArtifactPublishCompleteReq>

/** C→D REP: the ready revision; a repeated complete answers the same, and one refused as `stale-base` is refused again. */
export const ArtifactPublishCompleteOk = ArtifactPublished
export type ArtifactPublishCompleteOk = z.infer<typeof ArtifactPublishCompleteOk>

/** The `details` of a `stale-base` refusal beside `reason`: the revision that got there first and what changed (§5.6). */
export const ArtifactStaleBase = z.object({
  /** The base the publish named; absent for a replacement. */
  baseRevision: z.number().int().positive().optional(),
  latest: z.object({
    revision: z.number().int().positive(),
    /** Absent when a person uploaded it, whose name `producedByAgentName` then is. */
    producedByAgentId: z.string().uuid().optional(),
    producedByAgentName: z.string(),
    createdAt: z.string().datetime()
  }),
  /** Paths between the base's manifest and the latest's; absent for a replacement or a base no longer kept (§10.1). */
  changes: z
    .object({
      added: z.array(ArtifactPath).max(ARTIFACT_STALE_PATHS_MAX),
      changed: z.array(ArtifactPath).max(ARTIFACT_STALE_PATHS_MAX),
      removed: z.array(ArtifactPath).max(ARTIFACT_STALE_PATHS_MAX),
      /** Paths left out past `ARTIFACT_STALE_PATHS_MAX`. */
      omitted: z.number().int().nonnegative()
    })
    .optional()
})
export type ArtifactStaleBase = z.infer<typeof ArtifactStaleBase>

/** Whose request a `cannot-change` or `no-member-authority` refusal turned away, so the daemon can word it (artifacts.md §7.2, §7.3). */
export const ArtifactCannotChangeWho = z.enum([
  /** Someone the CP cannot place in the organization: a guest, a bot or a non-member console user. */
  'non-member',
  /** A chat sender who has not linked a console member. */
  'unlinked',
  /** A cron or hook whose creator cannot view the artifact or has left the organization. */
  'trigger-creator',
  /** A member who can only view the artifact (artifacts.md §7.2); an older daemon words it from the CP's message. */
  'viewer',
  /** A turn §7.3's walk ties to no person (D41); an older daemon words it from the CP's message. */
  'nobody'
])
export type ArtifactCannotChangeWho = z.infer<typeof ArtifactCannotChangeWho>

/** The `details` of a `cannot-change` or `no-member-authority` refusal beside `reason`. */
export const ArtifactCannotChange = z.object({
  who: ArtifactCannotChangeWho,
  /** For `viewer`: the owner's display name, whom the person asks for edit access. */
  ownerName: z.string().min(1).max(256).optional(),
  /** For `viewer`: only general access reaches this person, so naming them on the list would not help (artifacts.md D62). */
  byGeneralAccess: z.literal(true).optional()
})
export type ArtifactCannotChange = z.infer<typeof ArtifactCannotChange>

/** The `details` of a `needs-approval` refusal beside `reason`: what the approval names. */
export const ArtifactNeedsApproval = z.object({
  title: ArtifactTitle,
  /** The general access now, which the approved request names as `approvedFrom`. */
  from: ArtifactGeneralAccess
})
export type ArtifactNeedsApproval = z.infer<typeof ArtifactNeedsApproval>

/** D→C REQ: presign GETs for one ready revision the session reaches; the latest when `revision` is absent. */
export const ArtifactFetchReq = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  artifactId: z.string().uuid(),
  revision: z.number().int().positive().optional(),
  network: TransferNetwork,
  /** Who started the turn, whose role decides the fetch (artifacts.md §7.2); absent, the CP walks from the session's initiator. */
  initiator: ArtifactInitiator.optional(),
  /** Reads as the organization and as no person: `initiator` counts for nothing. Send only to a CP with `artifact-organization-read-v1`. */
  as: z.literal('organization').optional()
})
export type ArtifactFetchReq = z.infer<typeof ArtifactFetchReq>

export const ArtifactDownload = z.object({ path: ArtifactPath, url: z.string().url() })
export type ArtifactDownload = z.infer<typeof ArtifactDownload>

/** C→D REP: the revision's manifest and one GET per file, in manifest order; verify each file against its digest. */
export const ArtifactFetchOk = z.object({
  artifactId: z.string().uuid(),
  revision: z.number().int().positive(),
  title: ArtifactTitle,
  manifest: ArtifactManifest,
  downloads: z.array(ArtifactDownload).max(ARTIFACT_MAX_FILES),
  expiresAt: z.number().int()
})
export type ArtifactFetchOk = z.infer<typeof ArtifactFetchOk>

/** D→C REQ: one page of the artifacts the session reaches, newest-updated first. */
export const ArtifactListReq = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  /** The previous page's `nextCursor`; opaque. */
  cursor: z.string().min(1).max(512).optional(),
  /** Who started the turn, whose view the list is (artifacts.md §7.2); absent, the CP walks from the session's initiator. */
  initiator: ArtifactInitiator.optional(),
  /** As on `ArtifactFetchReq`. */
  as: z.literal('organization').optional()
})
export type ArtifactListReq = z.infer<typeof ArtifactListReq>

export const ArtifactListEntry = z.object({
  artifactId: z.string().uuid(),
  title: ArtifactTitle,
  audience: ArtifactAudienceSummary,
  /** True when this agent produced revision 1; who may append is `role` where present (§7.2). */
  producedByAgent: z.boolean(),
  /** The role of the person the turn acts as; absent from a CP without `artifact-sharing-v1`. */
  role: ArtifactRole.optional(),
  /** Who can open it now; absent from a CP without `artifact-sharing-v1`. */
  access: ArtifactAccessSummary.optional(),
  updatedAt: z.string().datetime(),
  latest: z.object({
    revision: z.number().int().positive(),
    entry: ArtifactPath,
    entryMediaType: ArtifactMediaType,
    fileCount: z.number().int().positive(),
    totalBytes: z.number().int().positive(),
    producedByAgentName: z.string(),
    createdAt: z.string().datetime()
  }),
  /** Its live links, newest first; absent from a CP without `artifact-shares-v1`. */
  shares: z.array(ArtifactShareSummary).max(ARTIFACT_LIST_SHARES_MAX).optional()
})
export type ArtifactListEntry = z.infer<typeof ArtifactListEntry>

/** C→D REP: the page and, when more follow, the cursor for the next. */
export const ArtifactListOk = z.object({
  artifacts: z.array(ArtifactListEntry).max(ARTIFACT_LIST_PAGE_MAX),
  nextCursor: z.string().min(1).max(512).optional()
})
export type ArtifactListOk = z.infer<typeof ArtifactListOk>

/** D→C REQ: set general access, or turn on or get a link, as the person the turn acts as (§7.1, §7.2, §7.3). */
export const ArtifactShareReq = z
  .object({
    agentId: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
    artifactId: z.string().uuid(),
    /** `latest` asks for the artifact's latest link and names no revision; send it only to a CP with `artifact-links-v2`. */
    kind: ArtifactShareKind.optional(),
    /** A revision's own link, which a CP since D45 refuses as `revision-links-removed`, as it does a request without `kind`. */
    revision: z.number().int().positive().optional(),
    /** The audience an off or new link is turned on with; a live link keeps its own. Required unless `generalAccess` is set. */
    audience: ArtifactShareAudience.optional(),
    /** Set general access instead of a link (§6.2); send it only to a CP with `artifact-sharing-v1`. */
    generalAccess: ArtifactGeneralAccess.optional(),
    /** The person approved this change in the chat, away from this general access: what `needs-approval` answered (§7.2, D62). */
    approvedFrom: ArtifactGeneralAccess.optional(),
    /** Whose authority the share uses; absent, the CP walks from the session's initiator (§7.3). */
    initiator: ArtifactInitiator.optional()
  })
  .superRefine((req, ctx) => {
    if (req.kind === 'latest' && req.revision !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'a latest link names no revision', path: ['revision'] })
    }
    if (req.generalAccess && (req.kind !== undefined || req.revision !== undefined || req.audience !== undefined)) {
      ctx.addIssue({ code: 'custom', message: 'general access names no link', path: ['generalAccess'] })
    }
    if (!req.generalAccess && req.audience === undefined) {
      ctx.addIssue({ code: 'custom', message: 'a link needs an audience', path: ['audience'] })
    }
  })
export type ArtifactShareReq = z.infer<typeof ArtifactShareReq>

/** C→D REP: the link, the same one every time; its `audience` is the link's own, which may differ from the one asked for. */
export const ArtifactShareOk = ArtifactShareSummary.extend({
  artifactId: z.string().uuid(),
  /** The console path, `/share/<token>` (artifacts.md §8.3). */
  linkPath: z.string().min(1).max(512),
  /** The same link on the console's origin, when the CP knows it. */
  link: z.string().url().optional(),
  /** Whether this request turned the link on; false when it was already live. Absent from a CP without `artifact-links-v2`. */
  turnedOn: z.boolean().optional()
})
export type ArtifactShareOk = z.infer<typeof ArtifactShareOk>

/** C→D REP to a share with `generalAccess`: who can open the artifact now and the address to give (artifacts.md §6.4). */
export const ArtifactGeneralAccessOk = z.object({
  artifactId: z.string().uuid(),
  title: ArtifactTitle,
  access: ArtifactAccessSummary,
  /** The artifact's console page, `/<org slug>/artifacts/<id>`, which needs a sign-in. */
  linkPath: z.string().min(1).max(512),
  link: z.string().url().optional(),
  /** Under Anyone with the link: the `latest` link that is its public address (§8.3). */
  publicLink: z
    .object({
      shareId: z.string().uuid(),
      displayTail: z.string().min(1).max(16),
      linkPath: z.string().min(1).max(512),
      link: z.string().url().optional(),
      /** Whether this request turned it on; false when it was already live. */
      turnedOn: z.boolean()
    })
    .optional()
})
export type ArtifactGeneralAccessOk = z.infer<typeof ArtifactGeneralAccessOk>

/** `artifact/share/ok`: a link, or general access for a request that set it. */
export const ArtifactShareResult = z.union([ArtifactShareOk, ArtifactGeneralAccessOk])
export type ArtifactShareResult = z.infer<typeof ArtifactShareResult>

/** D→C REQ: turn one link off, or with `reset` give it a new address, by its id, on an artifact this agent produced and the session reaches. */
export const ArtifactUnshareReq = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  artifactId: z.string().uuid(),
  shareId: z.string().uuid(),
  /** Replace the link's address instead of turning it off, leaving it on or off as it is (P7); send it only to a CP with `artifact-links-v2`. */
  reset: z.literal(true).optional(),
  initiator: ArtifactInitiator.optional()
})
export type ArtifactUnshareReq = z.infer<typeof ArtifactUnshareReq>

/** C→D REP: the link turned off, where repeating it answers the first time again, or the link after a reset. */
export const ArtifactUnshareOk = z.object({
  shareId: z.string().uuid(),
  artifactId: z.string().uuid(),
  /** Absent from a CP without `artifact-links-v2`. */
  kind: ArtifactShareKind.optional(),
  /** As `ArtifactShareSummary.revision`. */
  revision: z.number().int().positive(),
  audience: ArtifactShareAudience,
  /** When the link was turned off; absent after a reset. */
  revokedAt: z.string().datetime().optional(),
  /** Present after a reset: the new address, carried only when the member can view the artifact. */
  reset: z
    .object({
      displayTail: z.string().min(1).max(16),
      /** Whether the link is on; a reset leaves an off link off. */
      live: z.boolean(),
      linkPath: z.string().min(1).max(512).optional(),
      link: z.string().url().optional()
    })
    .optional()
})
export type ArtifactUnshareOk = z.infer<typeof ArtifactUnshareOk>

/** D→C REQ: delete an artifact this agent produced and the session reaches, every revision and share, as the turn's member (§7.3). */
export const ArtifactDeleteReq = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  artifactId: z.string().uuid(),
  /** Whose §6.3 authority the deletion uses; absent, or not resolving to a member, is refused. */
  initiator: ArtifactInitiator.optional()
})
export type ArtifactDeleteReq = z.infer<typeof ArtifactDeleteReq>

/** C→D REP: the artifact is gone from every list, read and share link; its bytes follow (artifacts.md §10.1). */
export const ArtifactDeleteOk = z.object({
  artifactId: z.string().uuid(),
  title: ArtifactTitle,
  deletedAt: z.string().datetime()
})
export type ArtifactDeleteOk = z.infer<typeof ArtifactDeleteOk>

/** D→C REQ: create a folder for the person the turn acts as, at their top level or in `parentId` (artifacts.md §15). */
export const ArtifactFolderCreateReq = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  name: ArtifactTitle,
  /** A folder the person can edit; absent, their top level. */
  parentId: z.string().uuid().optional(),
  /** Daemon-derived Organization Viewer default; a destination folder takes precedence. */
  organizationConversation: z.literal(true).optional(),
  /** Legacy Organization Viewer verdict; remove only after pre-D55 daemons are no longer admitted. Never emit it. */
  publicConversation: z.literal(true).optional(),
  initiator: ArtifactInitiator.optional()
})
export type ArtifactFolderCreateReq = z.infer<typeof ArtifactFolderCreateReq>

/** C→D REP: the new folder, owned by the person, with the default general access of where it was created (§15). */
export const ArtifactFolderCreateOk = ArtifactFolderSummary
export type ArtifactFolderCreateOk = z.infer<typeof ArtifactFolderCreateOk>

/** D→C REQ: one page of the folders the person can view, by name; `parentId` keeps those directly in one folder, `root` the top-level ones. */
export const ArtifactFolderListReq = z.object({
  agentId: z.string().uuid(),
  sessionId: z.string().min(1).max(200),
  parentId: z.union([z.string().uuid(), z.literal('root')]).optional(),
  cursor: z.string().min(1).max(512).optional(),
  initiator: ArtifactInitiator.optional()
})
export type ArtifactFolderListReq = z.infer<typeof ArtifactFolderListReq>

export const ArtifactFolderListOk = z.object({
  folders: z.array(ArtifactFolderSummary).max(ARTIFACT_FOLDER_LIST_PAGE_MAX),
  nextCursor: z.string().min(1).max(512).optional()
})
export type ArtifactFolderListOk = z.infer<typeof ArtifactFolderListOk>

/** `details.reason` of an `error` reply to an artifact frame; a string on the wire so a newer CP's reason still parses. */
export const ArtifactRefusalReason = z.enum([
  /** The deployment does not offer artifacts: it has no transfer bucket or no content domain (artifacts.md §12). */
  'not-enabled',
  /** The transfer bucket is unavailable now (retryable). */
  'transfer-unavailable',
  /** The CP has no row for the session yet (retryable). */
  'session-unknown',
  /** The session belongs to another agent, or its content was deleted. */
  'session-denied',
  /** No such artifact or revision, or the person the turn acts as may not view it (§7.2). */
  'not-found',
  /** Notes, which only their own conversation's notes run revises; an older CP also sends it to an agent that did not produce revision 1. */
  'not-producer',
  /** A file is larger than one transfer may carry. */
  'too-large',
  /** The revision breaks §10.2's file-count or size limit; `details` carry `rule` (`files` or `bytes`), `limit` and `actual`. */
  'revision-limit',
  /** The revision would take the organization past its total; `details` carry `limit`, `used` and `bytes` (§10.2). */
  'org-limit',
  /** The idempotency key was already used for a different publication. */
  'idempotency-conflict',
  /** A create named no title. */
  'title-required',
  /** At complete, an object is missing or does not hold the declared bytes. */
  'incomplete',
  /** The turn's person is not a member who may reach what exists; `details` are `ArtifactCannotChange` from a CP with `artifact-sharing-v1` (§7.2, §7.3). */
  'no-member-authority',
  /** The person may not share the artifact: only its owner shares (§6.1, D42). */
  'share-forbidden',
  /** An agent asked for Anyone with the link, which only a person turns on, in the console; `details.link` is the artifact's console address (§7.2, D61). */
  'public-needs-person',
  /** The owner has to approve the change in the chat first; `details` are `ArtifactNeedsApproval` (§7.2, D62). */
  'needs-approval',
  /** The revision is still uploading. */
  'revision-not-ready',
  /** A newer revision got there first: the base is no longer the latest, or a replacement found a higher one ready; `details` are `ArtifactStaleBase` (§5.6). */
  'stale-base',
  /** No such share on that artifact. */
  'share-not-found',
  /** The member may not delete it under §6.3: only the artifact's owner or an organization owner may. */
  'delete-forbidden',
  /** A link made before D27, whose address was never stored: it can be turned off, not reset (artifacts.md §8.3). */
  'share-legacy',
  /** The update's person may not change the artifact; `details` are `ArtifactCannotChange` (§7.2). */
  'cannot-change',
  /** `conversation` general access on an artifact that was not created in a conversation (§6.2). */
  'no-conversation',
  /** A notes run published something other than one Markdown file and a meeting's recording, or a recording came outside a meeting's notes (notes.md §5). */
  'notes-format',
  /** The person can only view the folder a new folder was asked in; creating in it needs edit (§15). */
  'folder-add-forbidden',
  /** A new folder would nest deeper than folders may (§15). */
  'folder-too-deep',
  /** A link fixed to one revision, which no longer exists (artifacts.md D45); share the artifact's general access instead. */
  'revision-links-removed'
])
export type ArtifactRefusalReason = z.infer<typeof ArtifactRefusalReason>

// ── The transcript marker a publication leaves (1c writes it, the console card parses it) ──

export interface ArtifactMarker {
  artifactId: string
  revision: number
  title: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MARKER_RE = /(?:^|\n)\[artifact: ([0-9a-f-]{36}) r([1-9]\d{0,8}) ("(?:[^"\\\n]|\\.)*")\]$/

/** `[artifact: <id> r<n> "<title>"]`: the title is a JSON string, so quotes, brackets and newlines cannot break the line. */
export function formatArtifactMarker(marker: ArtifactMarker): string {
  if (!UUID_RE.test(marker.artifactId)) throw new Error('artifact id must be a lower-case UUID')
  if (!Number.isSafeInteger(marker.revision) || marker.revision < 1 || marker.revision > 999_999_999)
    throw new Error('revision must be a positive integer')
  return `[artifact: ${marker.artifactId} r${marker.revision} ${JSON.stringify(marker.title)}]`
}

/** The marker on a text's last line and the caption before it, or null when the text ends in none. */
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
