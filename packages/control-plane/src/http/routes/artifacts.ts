// Artifact and folder reads, the Artifacts page, sharing, moves, deletion and forks (artifacts.md §6.3, §8.1, §8.3, §11.5, §11.7, §15): what the caller may not act on reads as 404.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { orgOf, ctxOf, denyViewerWrite } from '../rbac.js'
import { credentialKindOf } from '../plugins/auth.js'
import { createArtifactAudit, type ArtifactAuditActor } from '../../artifacts/audit.js'
import { refuseRateLimited } from '../artifact-rate-limits.js'
import { isArtifactOwner, isNotesFolderKind, type ArtifactViewer } from '../../authorization/artifact-policy.js'
import {
  ArtifactPermission,
  MAX_FOLDER_DEPTH,
  artifactCan,
  artifactRoleOf,
  moveRefusal,
  principalKey,
  sharingAfterAudienceWrite,
  withEntryRole,
  withoutEntry,
  type ArtifactGrantRole,
  type ArtifactPermission as Permission,
  type ArtifactPrincipal,
  artifactInLists,
  type GeneralAccessChange,
  type SharingState
} from '../../authorization/artifact-roles.js'
import {
  artifactAccessSubjects,
  derivedAudience,
  isChatIdentity,
  isListed,
  lostAccess,
  sharingOf,
  visibleFoldersAbove,
  type LostGrant,
  type SharedObjectRecord
} from '../../artifacts/sharing.js'
import { canView, canViewSession, externalScopeIsAllowed } from '../../authorization/policy.js'
import { AgentId, DaemonId, IntegrationId, SessionId, type OrgId } from '../../domain/ids.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import {
  MEETING_TRANSCRIPT_READS_FEATURE,
  NOTES_SOURCE_MEDIA_FEATURE,
  NOTES_SOURCE_READS_FEATURE
} from '@agentconnect.md/protocol'
import { assembleNotesMedia, NotesMediaRefusal, notesMediaHeaders } from '../notes-media.js'
import { artifactEditAction, sessionToReturnTo } from '../../artifacts/edit.js'
import { artifactKind } from '../../artifacts/kind.js'
import { setFolderGeneralAccess, setGeneralAccess } from '../../artifacts/general-access.js'
import { ArtifactRefusal, ArtifactUploadsPending } from '../../artifacts/service.js'
import { signFiles } from '../../artifacts/sign-files.js'
import { uploadContent } from '../../artifacts/upload.js'
import type { ArtifactLink, PublicClosed } from '../../artifacts/shares.js'
import type {
  AgentRecord,
  ArtifactFolderCursor,
  ArtifactFolderRecord,
  ArtifactFolderShareRecord,
  ArtifactFolderSharingRecord,
  ArtifactListFilter,
  ArtifactRecord,
  ArtifactRevisionRecord,
  ArtifactShareRecord,
  SessionMetaRecord,
  SharingObserver
} from '../../persistence/ports.js'
import { decodeArtifactCursor, encodeArtifactCursor } from '../../persistence/repositories/artifact.repo.js'
import { makeSessionAccessResolver, type SessionAccessSubject } from '../session-access.js'
import {
  ArtifactDto,
  ArtifactFolderDto,
  ArtifactFolderListQuery,
  ArtifactFolderMoveDto,
  ArtifactFolderPageDto,
  ArtifactFolderParams,
  ArtifactFolderShareDto,
  ArtifactFolderShareListDto,
  ArtifactFolderShareParams,
  OrgArtifactFolderShareListQuery,
  OrgArtifactFolderSharePageDto,
  ArtifactListQuery,
  ArtifactMoveDto,
  CreateArtifactFolderBody,
  MoveArtifactBody,
  MoveArtifactFolderBody,
  RenameArtifactFolderBody,
  NotesListQuery,
  NotesPageDto,
  NotesSourcePageDto,
  NotesSourceMediaParams,
  NotesSourceQuery,
  NotesTranscriptPageDto,
  NotesTranscriptQuery,
  OrgArtifactPageDto,
  OrgArtifactShareListQuery,
  OrgArtifactSharePageDto,
  UpdateArtifactBody,
  ArtifactFileQuery,
  ArtifactFileUrlDto,
  ArtifactFileUrlListDto,
  ArtifactFilesSignBody,
  ArtifactParams,
  ArtifactRevisionDto,
  ArtifactRevisionParams,
  ArtifactShareDto,
  ArtifactShareListDto,
  ArtifactShareParams,
  ArtifactForkDto,
  ArtifactRestoreDto,
  CreateArtifactForkBody,
  CreateArtifactUploadBody,
  ArtifactUploadDto,
  RestoreArtifactRevisionBody,
  CreateArtifactShareBody,
  CreatedArtifactShareDto,
  ErrorDto,
  RemoveArtifactAccessQuery,
  SetArtifactAccessBody,
  SetArtifactEditorsCanShareBody,
  SetArtifactGeneralAccessBody,
  TransferArtifactOwnershipBody,
  UpdateArtifactShareBody,
  SessionArtifactListQuery,
  SessionArtifactPageDto,
  SessionArtifactParams
} from '../dto/index.js'
import { Tag } from '../plugins/openapi.js'

const notFound = { error: 'Not Found', statusCode: 404, message: 'artifact not found' }
const folderNotFound = { error: 'Not Found', statusCode: 404, message: 'folder not found' }
const tooDeep = {
  error: 'Conflict',
  statusCode: 409,
  code: 'ARTIFACT_FOLDER_TOO_DEEP',
  message: `folders nest at most ${MAX_FOLDER_DEPTH} levels deep`
}
const shareNotFound = { error: 'Not Found', statusCode: 404, message: 'share not found' }
// D45: no link stays on one revision, so asking for one is refused for good.
const revisionLinksRemoved = {
  error: 'Gone',
  statusCode: 410,
  code: 'ARTIFACT_REVISION_LINKS_REMOVED',
  message:
    'links fixed to one revision no longer exist; share the artifact, whose link always opens its latest revision'
}
// The source conversation cannot be read now; `details.reason` says why (notes.md §7.3).
const sourceUnavailable = (reason: string) => ({
  error: 'Service Unavailable',
  statusCode: 503,
  code: 'NOTES_SOURCE_UNAVAILABLE',
  message: 'the source conversation is unavailable',
  details: { reason }
})
const mediaNotFound = {
  error: 'Not Found',
  statusCode: 404,
  code: 'NOTES_SOURCE_MEDIA_NOT_FOUND',
  message: 'no media for this message'
}
const invalidCursor = { error: 'Bad Request', statusCode: 400, message: 'invalid cursor' }
// A type filter applies after the audience query, so a filtered list reads rows in batches, at most this many per request.
const LIST_SCAN_BATCH = 100
const LIST_SCAN_PAGES = 4
// Without a bucket and a content domain (artifacts.md §12); deployment-wide, so it reveals nothing about one artifact.
const notEnabled = {
  error: 'Conflict',
  statusCode: 409,
  code: 'ARTIFACTS_NOT_ENABLED',
  message: 'artifacts are not enabled on this deployment'
}

function entryMediaType(revision: ArtifactRevisionRecord): string {
  const entry = revision.manifest.files.find((f) => f.path === revision.manifest.entry)
  return entry?.mediaType ?? 'application/octet-stream'
}

const kindOf = (revision: ArtifactRevisionRecord) => artifactKind(entryMediaType(revision), revision.manifest.entry)

/** The opaque folder list cursor: the last row's name and id, in the order folder lists page by. */
function encodeFolderCursor(row: ArtifactFolderCursor): string {
  return Buffer.from(JSON.stringify([row.name, row.id]), 'utf8').toString('base64url')
}

function decodeFolderCursor(cursor: string): ArtifactFolderCursor | null {
  try {
    const [name, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [unknown, unknown]
    return typeof name === 'string' && typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id) ? { name, id } : null
  } catch {
    return null
  }
}

const folderRef = (folder: ArtifactFolderSharingRecord | undefined) =>
  folder ? { id: folder.id, name: folder.name } : null

/** An artifact or a folder as the shared sharing handlers act on it (artifacts.md §4.1: one set of sharing interfaces). */
type Shared = ArtifactRecord | ArtifactFolderRecord

interface Shareable<R extends Shared> {
  noun: 'artifact' | 'folder'
  notFound: typeof notFound
  load(req: FastifyRequest, id: string): Promise<{ object: R; viewer: ArtifactViewer; canView: boolean } | null>
  changeSharing(
    orgId: string,
    id: string,
    change: (state: SharingState) => SharingState,
    by: string | undefined,
    observe: SharingObserver<R>
  ): Promise<R | null>
  transfer(
    orgId: string,
    id: string,
    from: string | null,
    to: string,
    observe: SharingObserver<R>
  ): Promise<{ state: 'transferred'; object: R } | { state: 'changed' | 'not-on-list' | 'not-a-member' } | null>
  generalAccess(
    req: FastifyRequest,
    object: R,
    change: GeneralAccessChange,
    observe: SharingObserver<R>
  ): Promise<{ state: 'no-conversation' | 'gone' | PublicClosed } | { state: 'set'; object: R }>
  answer(req: FastifyRequest, reply: FastifyReply, object: R): Promise<FastifyReply>
}

/** Anyone with the link refused by whoever runs the deployment, for this object or for all of them (§8.5). */
const publicClosedBody = (state: PublicClosed) => ({
  error: 'Forbidden',
  statusCode: 403,
  code: state === 'public-blocked' ? 'ARTIFACT_PUBLIC_BLOCKED' : 'ARTIFACT_PUBLIC_DISABLED',
  message:
    state === 'public-blocked'
      ? 'whoever runs this deployment turned public access to this off'
      : 'public links are turned off on this deployment'
})

/** A notes artifact's source as `getArtifact` names it: a meeting's has no integration. */
const notesSourceDto = (source: ArtifactRecord['notesSource']) => {
  if (!source) return null
  return source.kind === 'meeting'
    ? { agentId: source.agentId, integrationId: null, kind: source.kind, meetingId: source.meetingId }
    : { agentId: source.agentId, integrationId: source.integrationId, kind: source.kind }
}

function revisionSummary(revision: ArtifactRevisionRecord) {
  return {
    number: revision.number,
    entry: revision.manifest.entry,
    entryMediaType: entryMediaType(revision),
    fileCount: revision.fileCount,
    totalBytes: revision.totalBytes,
    producedBy: { agentId: revision.producedByAgentId, name: revision.producedByAgentName },
    producedInSessionId: revision.producedInSessionId,
    createdAt: revision.createdAt.toISOString()
  }
}

export function artifactRoutes(deps: HttpDeps) {
  return async function artifactRoutesPlugin(app: FastifyInstance): Promise<void> {
    const r = app.withTypeProvider<ZodTypeProvider>()
    const sessionAccess = makeSessionAccessResolver(deps)
    const audit = createArtifactAudit({ audit: deps.repos.audit, artifacts: deps.repos.artifact, log: app.log })
    const can = (permission: Permission, object: SharedObjectRecord, viewer: ArtifactViewer) =>
      artifactCan(permission, sharingOf(object), viewer)
    const canViewArtifact = (artifact: ArtifactRecord, viewer: ArtifactViewer) =>
      can(ArtifactPermission.View, artifact, viewer)

    /** The request's member as a viewer of these audiences; the session resolver answers the same external and editors questions for a copied audience. */
    const viewerFor = async (
      req: FastifyRequest,
      subjects: readonly SessionAccessSubject[]
    ): Promise<ArtifactViewer> => {
      const access = await sessionAccess.forSessions(req, subjects)
      return {
        orgId: orgOf(req),
        principal: ctxOf(req),
        identitySet: access.identitySet,
        externalAccess: access.externalAccess,
        editableAgentIds: access.editableAgentIds
      }
    }

    /** The request's member as a viewer of `objects`, artifacts or folders, and every folder above them. */
    const viewerOf = (req: FastifyRequest, objects: readonly SharedObjectRecord[]) =>
      viewerFor(req, objects.flatMap(artifactAccessSubjects))

    /** The request's member as a viewer of every audience the organization's artifacts were given, for a list read in SQL. */
    const orgViewerOf = async (req: FastifyRequest): Promise<ArtifactViewer> => {
      const keys = await deps.repos.artifact.audienceKeys(orgOf(req))
      return viewerFor(req, [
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

    /** The artifact when it has a ready revision and the request's member is in its audience, with that member as a viewer. */
    const visible = async (
      req: FastifyRequest,
      artifactId: string
    ): Promise<{ artifact: ArtifactRecord; viewer: ArtifactViewer } | null> => {
      const artifact = await deps.repos.artifact.get(orgOf(req), artifactId)
      if (!artifact || artifact.latestRevision === 0) return null
      const viewer = await viewerOf(req, [artifact])
      return canViewArtifact(artifact, viewer) ? { artifact, viewer } : null
    }

    type NotesSourceOf<K extends 'archive' | 'meeting'> = Extract<
      NonNullable<ArtifactRecord['notesSource']>,
      { kind: K extends 'meeting' ? 'meeting' : 'group' | 'direct' }
    >

    // Whether the meeting service holds this meeting; an unreachable service leaves the read to the daemon, as before.
    const serviceHolds = async (orgId: OrgId, meetingId: string): Promise<boolean> =>
      !!(await deps.meetingRecording?.(orgId, meetingId).catch(() => null))

    /** The notes' own source of `kind` and the daemon serving it, for a viewer of the notes; sharing notes shares their source too (notes.md §7.3). */
    const notesSourceReach = async <K extends 'archive' | 'meeting'>(
      req: FastifyRequest,
      artifactId: string,
      kind: K,
      feature: string
    ): Promise<
      { source: NotesSourceOf<K>; daemonId: string } | { status: 404 | 503; body: z.infer<typeof ErrorDto> }
    > => {
      const found = (await visible(req, artifactId))?.artifact.notesSource
      // A meeting's transcript is there only while meetings are on (meeting-notetaker.md §8.1).
      const meeting = found?.kind === 'meeting'
      if (!found || meeting !== (kind === 'meeting') || (meeting && deps.config.MEETINGS_ENABLED !== true)) {
        return { status: 404, body: notFound }
      }
      const source = found as NotesSourceOf<K>
      // Notes a session saved for a meeting the meeting service held have no transcript source (google-meeting-service.md §8.4, §19).
      if (
        meeting &&
        deps.meetingRecording &&
        (await serviceHolds(orgOf(req), (source as NotesSourceOf<'meeting'>).meetingId))
      )
        return { status: 404, body: notFound }
      const agent = await deps.repos.agent.get(orgOf(req), AgentId(source.agentId))
      const daemonId = agent ? await deps.placementResolver.servingDaemon(agent) : null
      if (!daemonId) return { status: 503, body: sourceUnavailable('unplaced') }
      const daemon = await deps.registry.getAvailable(orgOf(req), DaemonId(daemonId))
      if (!daemon) return { status: 503, body: sourceUnavailable('daemon_offline') }
      // An older daemon drops an unknown request, so the frame goes only to one that says it serves it.
      if (!daemon.capabilities.features.includes(feature))
        return { status: 503, body: sourceUnavailable('daemon_outdated') }
      return { source, daemonId }
    }

    type Members = Map<string, ReturnType<typeof deps.repos.user.activeMember>>

    /** A namespaced identity as a person; `members` memoizes member lookups across one request. */
    const personOf = async (req: FastifyRequest, identity: string, members: Members) => {
      if (identity.startsWith('user:')) {
        const userId = identity.slice('user:'.length)
        let lookup = members.get(userId)
        if (!lookup) {
          lookup = deps.repos.user.activeMember(orgOf(req), userId)
          members.set(userId, lookup)
        }
        const member = await lookup
        return { userId, displayName: member?.displayName ?? null, email: member?.email ?? null, platform: null }
      }
      const platform = identity.slice(0, identity.indexOf(':')) || null
      return { userId: null, displayName: null, email: null, platform }
    }

    /** The titles of the fork sources among `artifacts` that the caller can view, by source id (artifacts.md §7.4). */
    const forkSourceTitles = async (
      req: FastifyRequest,
      artifacts: readonly ArtifactRecord[]
    ): Promise<Map<string, string>> => {
      const ids = [...new Set(artifacts.flatMap((a) => (a.forkedFromArtifactId ? [a.forkedFromArtifactId] : [])))]
      const found = await Promise.all(ids.map((id) => deps.repos.artifact.get(orgOf(req), id)))
      const sources = found.filter((source): source is ArtifactRecord => source !== null && source.latestRevision > 0)
      if (sources.length === 0) return new Map()
      const viewer = await viewerOf(req, sources)
      return new Map(sources.filter((source) => canViewArtifact(source, viewer)).map((s) => [s.id, s.title]))
    }

    /** Agent and session rows one request reads for the Edit button, memoized across its artifacts. */
    interface EditLookups {
      agents: Map<string, Promise<AgentRecord | null>>
      sessions: Map<string, Promise<SessionMetaRecord | null>>
    }
    const newLookups = (): EditLookups => ({ agents: new Map(), sessions: new Map() })
    const memo = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
      let found = cache.get(key)
      if (!found) {
        found = load()
        cache.set(key, found)
      }
      return found
    }

    /** The agent's name for an agent's-editors entry, memoized across one request; null once it was deleted. */
    const agentNameOf = async (req: FastifyRequest, agentId: string, agents: EditLookups['agents']) =>
      (await memo(agents, agentId, () => deps.repos.agent.get(orgOf(req), AgentId(agentId))))?.name ?? null

    // An inherited public address uses the granting folder's token and opens this item within it.
    const inheritedLinkPath = async (object: SharedObjectRecord & { id: string }) => {
      if (object.generalAccess !== 'link' || !object.generalAccessSourceId || !deps.artifactShares) return null
      const share = await deps.artifactShares.folderLink(object.orgId, object.generalAccessSourceId)
      if (!share || share.revokedAt) return null
      const link = await deps.artifactShares.linkOf(share)
      return link
        ? `${link.linkPath}?${'folderId' in object ? 'artifact' : 'folder'}=${encodeURIComponent(object.id)}`
        : null
    }

    // Artifact access alone does not authorize disclosing its channel's name.
    const conversationDto = async (req: FastifyRequest, object: SharedObjectRecord, viewer: ArtifactViewer) => {
      const provider = object.generalAccessProvider ?? object.externalProvider
      const scopeId = object.generalAccessScopeId ?? object.externalScopeId
      if (!provider || !scopeId) return null
      const access = externalScopeIsAllowed(provider, scopeId, viewer.externalAccess)
        ? viewer
        : await viewerFor(req, [{ visibility: 'external', externalProvider: provider, externalScopeId: scopeId }])
      const displayName = externalScopeIsAllowed(provider, scopeId, access.externalAccess)
        ? await deps.repos.session.externalScopeName(orgOf(req), provider, scopeId)
        : null
      return { provider, scopeId, displayName }
    }

    /** The effective general access, a folder's passed on included. */
    const generalAccessOf = (object: SharedObjectRecord) => ({
      tier: object.generalAccess,
      role: object.generalAccessRole,
      listed: isListed(object),
      inherited: object.generalAccessOverride === false
    })

    /** An artifact's or a folder's sharing as the share dialog reads it (artifacts.md §6.4). */
    const sharingDto = async (
      req: FastifyRequest,
      artifact: SharedObjectRecord & { id: string },
      viewer: ArtifactViewer,
      owner: Awaited<ReturnType<typeof personOf>> | null,
      members: Members,
      agents: EditLookups['agents']
    ) => ({
      owner,
      // D42: the organization tier is on the Artifacts page, a meeting's notes apart; older clients still read `listed`.
      generalAccess: {
        ...generalAccessOf(artifact),
        sourceFolderId: artifact.generalAccessSourceId ?? null,
        linkPath: await inheritedLinkPath(artifact)
      },
      // D42: editors never share; older clients still read the field.
      editorsCanShare: false,
      conversation: await conversationDto(req, artifact, viewer),
      entries: await Promise.all(
        artifact.accessEntries.map(async ({ principal, role }) => {
          const key = principalKey(principal)
          switch (principal.kind) {
            case 'identity':
              return {
                key,
                role,
                principal: { ...principal, person: await personOf(req, principal.identity, members) }
              }
            case 'agentEditors':
              return {
                key,
                role,
                principal: { ...principal, agentName: await agentNameOf(req, principal.agentId, agents) }
              }
            default:
              return { key, role, principal }
          }
        })
      )
    })

    /** `getArtifact`'s fields other than the revision list; `sources` holds the fork source titles the caller may see. */
    const summaryOf = async (
      req: FastifyRequest,
      artifact: ArtifactRecord,
      viewer: ArtifactViewer,
      sources: ReadonlyMap<string, string>,
      members: Members = new Map(),
      agents: EditLookups['agents'] = new Map()
    ) => {
      const owner = artifact.ownerIdentity ? await personOf(req, artifact.ownerIdentity, members) : null
      const { forkedFromArtifactId, forkedFromRevision } = artifact
      return {
        id: artifact.id,
        title: artifact.title,
        audience: derivedAudience(artifact),
        owner,
        viewerIsOwner: isArtifactOwner(artifact, viewer.identitySet),
        role: artifactRoleOf(sharingOf(artifact), viewer),
        sharing: await sharingDto(req, artifact, viewer, owner, members, agents),
        folder: folderRef(visibleFoldersAbove(artifact, viewer)[0]),
        originSessionId: artifact.originSessionId,
        latestRevision: artifact.latestRevision,
        forkedFrom:
          forkedFromArtifactId !== null && forkedFromRevision !== null
            ? {
                artifactId: forkedFromArtifactId,
                revision: forkedFromRevision,
                title: sources.get(forkedFromArtifactId) ?? null
              }
            : null,
        createdAt: artifact.createdAt.toISOString(),
        updatedAt: artifact.updatedAt.toISOString(),
        permissions: {
          rename: can(ArtifactPermission.Rename, artifact, viewer),
          changeAudience: audienceWritable(artifact) && can(ArtifactPermission.Share, artifact, viewer),
          sharePublic: can(ArtifactPermission.Share, artifact, viewer),
          revokeShares: can(ArtifactPermission.ModerateLink, artifact, viewer),
          share: can(ArtifactPermission.Share, artifact, viewer),
          transferOwnership: can(ArtifactPermission.TransferOwnership, artifact, viewer),
          setEditorsCanShare: can(ArtifactPermission.SetEditorsCanShare, artifact, viewer),
          delete: can(ArtifactPermission.Delete, artifact, viewer),
          moderateLinks: can(ArtifactPermission.ModerateLink, artifact, viewer),
          // Notes stay in the notes folder they are filed into (notes.md D12).
          move: artifact.notesSource == null && can(ArtifactPermission.Move, artifact, viewer),
          // Notes change only through their notes run (notes.md §5).
          restore:
            artifact.notesSource == null &&
            viewer.principal.role !== 'viewer' &&
            can(ArtifactPermission.Update, artifact, viewer)
        }
      }
    }

    /** The agent row for the Edit button, memoized across one request; null once it was deleted. */
    const agentRow = (req: FastifyRequest, agentId: string, lookups: EditLookups) =>
      memo(lookups.agents, agentId, () => deps.repos.agent.get(orgOf(req), AgentId(agentId)))

    /** The Edit button on the latest revision (§11.7), and for Edit the session to return to from `revisions`, the artifact's newest first. */
    const editOf = async (
      req: FastifyRequest,
      artifact: ArtifactRecord,
      viewer: ArtifactViewer,
      revisions: readonly ArtifactRevisionRecord[],
      lookups: EditLookups
    ) => {
      const producerId = artifact.producedByAgentId
      const agent = producerId ? await agentRow(req, producerId, lookups) : null
      // Notes are kept by their notes run alone, so a person is offered neither Edit nor Fork (notes.md §5).
      if (artifact.notesSource != null) return { action: 'none' as const, reason: null, agentId: null, session: null }
      const { action, reason } = artifactEditAction({
        canView: canViewArtifact(artifact, viewer),
        mayChange: can(ArtifactPermission.Update, artifact, viewer),
        mayFork: can(ArtifactPermission.Fork, artifact, viewer),
        agent: !producerId ? 'none' : !agent ? 'deleted' : canView(agent, ctxOf(req)) ? 'usable' : 'unavailable'
      })
      const agentId = action === 'none' || reason !== null ? null : (producerId as string)
      if (action !== 'edit') return { action, reason, agentId, session: null }
      // D49: the person's own last conversation on the artifact, whatever agent it is with; none starts a new one.
      const session = await sessionToReturnTo(revisions, viewer.identitySet, {
        session: (id) => memo(lookups.sessions, id, () => deps.repos.session.get(orgOf(req), SessionId(id))),
        agentUsable: async (id) => {
          const used = await agentRow(req, id, lookups)
          return used !== null && canView(used, ctxOf(req))
        }
      })
      return { action, reason, agentId, session }
    }

    /** The viewer's own revisions of each artifact, newest first, for the Edit button's session (D49). */
    const ownRevisions = async (req: FastifyRequest, artifacts: readonly ArtifactRecord[], viewer: ArtifactViewer) => {
      const rows = await deps.repos.artifact.revisionsInitiatedBy(
        orgOf(req),
        artifacts.map((artifact) => artifact.id),
        viewer.identitySet
      )
      const byArtifact = new Map<string, ArtifactRevisionRecord[]>()
      for (const row of rows) byArtifact.set(row.artifactId, [...(byArtifact.get(row.artifactId) ?? []), row])
      return (artifactId: string) => byArtifact.get(artifactId) ?? []
    }

    /** `getArtifact`'s body: the summary, whether the originating session is visible, the Edit button and the ready revisions. */
    const artifactBody = async (req: FastifyRequest, artifact: ArtifactRecord, viewer: ArtifactViewer) => {
      const lookups = newLookups()
      const origin = artifact.originSessionId
      const [summary, revisions, originSessionVisible] = await Promise.all([
        forkSourceTitles(req, [artifact]).then((sources) =>
          summaryOf(req, artifact, viewer, sources, new Map(), lookups.agents)
        ),
        deps.repos.artifact.listRevisions(orgOf(req), artifact.id),
        origin !== null ? sessionVisible(req, origin) : false
      ])
      return {
        ...summary,
        originSessionVisible,
        edit: await editOf(req, artifact, viewer, revisions, lookups),
        notes: artifact.notesSource != null,
        notesSource: notesSourceDto(artifact.notesSource),
        revisions: revisions.map(revisionSummary)
      }
    }

    /** The session gate the session routes use; an invisible session reads as absent. */
    const sessionVisible = async (req: FastifyRequest, sessionId: string): Promise<boolean> => {
      const session = await deps.repos.session.get(orgOf(req), SessionId(sessionId))
      if (!session) return false
      const access = await sessionAccess.forSessions(req, [session])
      return canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access)
    }

    /** A ready revision of a visible artifact. */
    const visibleRevision = async (req: FastifyRequest, artifactId: string, number: number) => {
      const found = await visible(req, artifactId)
      if (!found) return null
      const revision = await deps.repos.artifact.getRevision(orgOf(req), artifactId, number)
      return revision?.state === 'ready' ? { ...found, revision } : null
    }

    /** An artifact with a ready revision, whether or not the caller can view it, with the caller as a viewer. */
    const managed = async (
      req: FastifyRequest,
      artifactId: string
    ): Promise<{ artifact: ArtifactRecord; viewer: ArtifactViewer; canView: boolean } | null> => {
      const artifact = await deps.repos.artifact.get(orgOf(req), artifactId)
      if (!artifact || artifact.latestRevision === 0) return null
      const viewer = await viewerOf(req, [artifact])
      return { artifact, viewer, canView: canViewArtifact(artifact, viewer) }
    }

    /** An older client may move only a `private` or `org` audience, as before (§4.1 Compatibility). */
    const audienceWritable = (artifact: ArtifactRecord) =>
      artifact.visibility === 'private' || artifact.visibility === 'org'

    /** A refused action: 403 to someone who can view the artifact or folder, otherwise it does not exist for them. */
    const refuse = (
      reply: FastifyReply,
      canView: boolean,
      code = 'ARTIFACT_SHARE_FORBIDDEN',
      noun: 'artifact' | 'folder' = 'artifact',
      details?: Record<string, unknown>
    ) =>
      canView
        ? reply.code(403).send({
            error: 'Forbidden',
            statusCode: 403,
            code,
            message: `your role on this ${noun} does not allow this`,
            ...(details ? { details } : {})
          })
        : reply.code(404).send(noun === 'artifact' ? notFound : folderNotFound)

    /** A sharing write's answer: `getArtifact`'s body while the caller can still view the artifact, else 204. */
    const sharingAnswer = async (req: FastifyRequest, reply: FastifyReply, artifact: ArtifactRecord) => {
      const viewer = await viewerOf(req, [artifact])
      if (!canViewArtifact(artifact, viewer)) return reply.code(204).send(null)
      return reply.code(200).send(await artifactBody(req, artifact, viewer))
    }

    /** A folder whether or not the caller can view it, with the caller as a viewer of it and every folder above. */
    const managedFolder = async (
      req: FastifyRequest,
      folderId: string
    ): Promise<{ folder: ArtifactFolderRecord; viewer: ArtifactViewer; canView: boolean } | null> => {
      const folder = await deps.repos.artifactFolder.get(orgOf(req), folderId)
      if (!folder) return null
      const viewer = await viewerOf(req, [folder])
      return { folder, viewer, canView: can(ArtifactPermission.View, folder, viewer) }
    }

    /** `getArtifactFolder`'s body (artifacts.md §15). */
    const folderBody = async (
      req: FastifyRequest,
      folder: ArtifactFolderRecord,
      viewer: ArtifactViewer,
      members: Members = new Map(),
      agents: EditLookups['agents'] = new Map()
    ) => {
      const owner = folder.ownerIdentity ? await personOf(req, folder.ownerIdentity, members) : null
      return {
        id: folder.id,
        name: folder.name,
        path: visibleFoldersAbove(folder, viewer)
          .reverse()
          .map((above) => folderRef(above)!),
        nested: folder.parentId !== null,
        owner,
        viewerIsOwner: isArtifactOwner(folder, viewer.identitySet),
        role: artifactRoleOf(sharingOf(folder), viewer),
        sharing: await sharingDto(req, folder, viewer, owner, members, agents),
        kind: isNotesFolderKind(folder.kind) ? folder.kind : null,
        createdAt: folder.createdAt.toISOString(),
        updatedAt: folder.updatedAt.toISOString(),
        permissions: {
          addTo: can(ArtifactPermission.AddTo, folder, viewer),
          rename: can(ArtifactPermission.Rename, folder, viewer),
          share: can(ArtifactPermission.Share, folder, viewer),
          move: can(ArtifactPermission.Move, folder, viewer),
          transferOwnership: can(ArtifactPermission.TransferOwnership, folder, viewer),
          setEditorsCanShare: can(ArtifactPermission.SetEditorsCanShare, folder, viewer),
          delete: can(ArtifactPermission.Delete, folder, viewer)
        }
      }
    }

    /** A folder write's answer: `getArtifactFolder`'s body while the caller can still view it, else 204. */
    const folderAnswer = async (req: FastifyRequest, reply: FastifyReply, folder: ArtifactFolderRecord) => {
      const viewer = await viewerOf(req, [folder])
      if (!can(ArtifactPermission.View, folder, viewer)) return reply.code(204).send(null)
      return reply.code(200).send(await folderBody(req, folder, viewer))
    }

    const artifactShareable: Shareable<ArtifactRecord> = {
      noun: 'artifact',
      notFound,
      load: async (req, id) => {
        const found = await managed(req, id)
        return found && { object: found.artifact, viewer: found.viewer, canView: found.canView }
      },
      changeSharing: (orgId, id, change, by, observe) =>
        deps.repos.artifact.changeSharing(orgId, id, change, by, observe),
      transfer: async (orgId, id, from, to, observe) => {
        const result = await deps.repos.artifact.transferOwnership(orgId, id, from, to, observe)
        return result?.state === 'transferred' ? { state: 'transferred', object: result.artifact } : result
      },
      generalAccess: async (req, artifact, change, observe) => {
        const result = await setGeneralAccess(
          { artifacts: deps.repos.artifact, shares: deps.artifactShares },
          orgOf(req),
          artifact,
          change,
          `user:${ctxOf(req).userId}`,
          observe
        )
        return result.state === 'set' ? { state: 'set', object: result.artifact } : result
      },
      answer: sharingAnswer
    }

    const folderShareable: Shareable<ArtifactFolderRecord> = {
      noun: 'folder',
      notFound: folderNotFound,
      load: async (req, id) => {
        const found = await managedFolder(req, id)
        return found && { object: found.folder, viewer: found.viewer, canView: found.canView }
      },
      changeSharing: (orgId, id, change, by, observe) =>
        deps.repos.artifactFolder.changeSharing(orgId, id, change, by, observe),
      transfer: async (orgId, id, from, to, observe) => {
        const result = await deps.repos.artifactFolder.transferOwnership(orgId, id, from, to, observe)
        return result?.state === 'transferred' ? { state: 'transferred', object: result.folder } : result
      },
      generalAccess: async (req, folder, change, observe) => {
        const result = await setFolderGeneralAccess(
          { folders: deps.repos.artifactFolder, shares: deps.artifactShares },
          orgOf(req),
          folder,
          change,
          `user:${ctxOf(req).userId}`,
          observe
        )
        return result.state === 'set' ? { state: 'set', object: result.folder } : result
      },
      answer: folderAnswer
    }

    const auditActor = (req: FastifyRequest): ArtifactAuditActor => ({
      userId: ctxOf(req).userId,
      source: credentialKindOf(req),
      ...(req.apiKeyId ? { apiKeyId: req.apiKeyId } : {})
    })
    const watchSharing = (req: FastifyRequest) => audit.watchSharing(auditActor(req))

    /** The handlers the artifact and folder sharing routes share (artifacts.md §6.4). */
    const sharingHandlers = <R extends Shared>(s: Shareable<R>) => ({
      setAccess: async (
        req: FastifyRequest,
        reply: FastifyReply,
        id: string,
        body: { principal: ArtifactPrincipal; role: ArtifactGrantRole }
      ) => {
        const found = await s.load(req, id)
        if (!found) return reply.code(404).send(s.notFound)
        const { object, viewer, canView } = found
        if (!can(ArtifactPermission.Share, object, viewer)) return refuse(reply, canView, undefined, s.noun)
        const { principal, role } = body
        const reason = await principalRefusal(req, object, principal)
        if (reason !== null) {
          return reply.code(400).send({
            error: 'Bad Request',
            statusCode: 400,
            code: 'ARTIFACT_ACCESS_PRINCIPAL_INVALID',
            message: `this person or group cannot be put on the ${s.noun}’s list`,
            details: { reason }
          })
        }
        const key = principalKey(principal)
        const watched = watchSharing(req)
        const changed = await s.changeSharing(
          orgOf(req),
          object.id,
          (state) =>
            // An agent's editors entry removed meanwhile is not brought back.
            principal.kind === 'agentEditors' && !state.entries.some((entry) => principalKey(entry.principal) === key)
              ? state
              : { ...state, entries: withEntryRole(state.entries, { principal, role }) },
          `user:${ctxOf(req).userId}`,
          watched.observe
        )
        if (!changed) return reply.code(404).send(s.notFound)
        await watched.record()
        return s.answer(req, reply, changed)
      },
      removeAccess: async (req: FastifyRequest, reply: FastifyReply, id: string, key: string) => {
        const found = await s.load(req, id)
        if (!found) return reply.code(404).send(s.notFound)
        const { object, viewer, canView } = found
        if (!can(ArtifactPermission.Share, object, viewer)) return refuse(reply, canView, undefined, s.noun)
        const watched = watchSharing(req)
        const changed = await s.changeSharing(
          orgOf(req),
          object.id,
          (state) => ({ ...state, entries: withoutEntry(state.entries, key) }),
          undefined,
          watched.observe
        )
        if (!changed) return reply.code(404).send(s.notFound)
        await watched.record()
        return s.answer(req, reply, changed)
      },
      setGeneralAccess: async (req: FastifyRequest, reply: FastifyReply, id: string, change: GeneralAccessChange) => {
        const found = await s.load(req, id)
        if (!found) return reply.code(404).send(s.notFound)
        const { object, viewer, canView } = found
        if (!can(ArtifactPermission.Share, object, viewer)) return refuse(reply, canView, undefined, s.noun)
        const watched = watchSharing(req)
        const result = await s.generalAccess(req, object, change, watched.observe)
        if (result.state === 'no-conversation') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_NO_CONVERSATION',
            message: `this ${s.noun} was not created in a conversation`
          })
        }
        if (result.state === 'gone') return reply.code(404).send(s.notFound)
        if (result.state !== 'set') return reply.code(403).send(publicClosedBody(result.state))
        await watched.record()
        return s.answer(req, reply, result.object)
      },
      // D42: the switch is gone and always off; turning it off is a no-op kept for older clients, turning it on is refused.
      setEditorsCanShare: async (req: FastifyRequest, reply: FastifyReply, id: string, enabled: boolean) => {
        const found = await s.load(req, id)
        if (!found || !found.canView) return reply.code(404).send(s.notFound)
        if (enabled) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_EDITORS_CANNOT_SHARE',
            message: 'editors never change who has access; only the owner shares'
          })
        }
        return s.answer(req, reply, found.object)
      },
      transfer: async (req: FastifyRequest, reply: FastifyReply, id: string, userId: string) => {
        const found = await s.load(req, id)
        if (!found) return reply.code(404).send(s.notFound)
        const { object, viewer, canView } = found
        if (!can(ArtifactPermission.TransferOwnership, object, viewer)) {
          return refuse(reply, canView, 'ARTIFACT_TRANSFER_FORBIDDEN', s.noun)
        }
        const to = `user:${userId}`
        const invalid = (reason: string) =>
          reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_TRANSFER_TARGET_INVALID',
            message: `ownership goes only to a member already on the ${s.noun}’s list`,
            details: { reason }
          })
        if (to === object.ownerIdentity) return invalid('already-owner')
        const watched = watchSharing(req)
        const result = await s.transfer(orgOf(req), object.id, object.ownerIdentity, to, watched.observe)
        if (!result) return reply.code(404).send(s.notFound)
        if (result.state === 'changed') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_CHANGED',
            message: `the ${s.noun}’s owner changed in the meantime; try again`
          })
        }
        if (result.state !== 'transferred') return invalid(result.state)
        await watched.record()
        return s.answer(req, reply, result.object)
      }
    })
    const artifactSharing = sharingHandlers(artifactShareable)
    const folderSharing = sharingHandlers(folderShareable)

    /** A grant a move takes away, as the move routes answer it. */
    const lostGrantDto = async (
      req: FastifyRequest,
      grant: LostGrant,
      members: Members,
      agents: EditLookups['agents']
    ) => {
      const { principal } = grant
      const shown =
        principal?.kind === 'identity'
          ? { ...principal, person: await personOf(req, principal.identity, members) }
          : principal?.kind === 'agentEditors'
            ? { ...principal, agentName: await agentNameOf(req, principal.agentId, agents) }
            : principal
      return { ...grant, principal: shown }
    }
    const lostGrantsDto = (req: FastifyRequest, grants: readonly LostGrant[]) => {
      const members: Members = new Map()
      const agents: EditLookups['agents'] = new Map()
      return Promise.all(grants.map((grant) => lostGrantDto(req, grant, members, agents)))
    }

    /** The destination of a move with the caller as a viewer of it; 404 when it does not exist or they cannot view it. */
    const moveDestination = async (req: FastifyRequest, folderId: string | null) => {
      if (folderId === null) return { folder: null }
      const found = await managedFolder(req, folderId)
      return found?.canView ? { folder: found.folder } : null
    }

    /** 403 `ARTIFACT_MOVE_FORBIDDEN` naming the end the caller lacks rights at (rule 11), or 404 when they cannot see the item. */
    const refuseMove = (
      reply: FastifyReply,
      canView: boolean,
      reason: 'item' | 'destination',
      noun: 'artifact' | 'folder'
    ) => refuse(reply, canView, 'ARTIFACT_MOVE_FORBIDDEN', noun, { reason })

    /** A folder move's repository refusal as its answer. */
    const moveFailure = (reply: FastifyReply, result: 'parent-gone' | 'cycle' | 'too-deep' | null) => {
      if (result === 'too-deep') return reply.code(409).send(tooDeep)
      if (result !== 'cycle') return reply.code(404).send(folderNotFound)
      return reply.code(409).send({
        error: 'Conflict',
        statusCode: 409,
        code: 'ARTIFACT_FOLDER_CYCLE',
        message: 'a folder cannot be moved into itself or a folder in it'
      })
    }

    /** Why `principal` cannot be put on the artifact's or folder's list, or null when it can (artifacts.md §6.4). */
    const principalRefusal = async (
      req: FastifyRequest,
      artifact: Shared,
      principal: ArtifactPrincipal
    ): Promise<string | null> => {
      switch (principal.kind) {
        case 'identity': {
          if (principal.identity === artifact.ownerIdentity) return 'owner'
          if (!principal.identity.startsWith('user:'))
            return isChatIdentity(principal.identity) ? null : 'identity-shape'
          const userId = principal.identity.slice('user:'.length)
          return userId && (await deps.repos.user.activeMember(orgOf(req), userId)) ? null : 'not-a-member'
        }
        // D44: the organization and the conversation are General access choices, never list rows.
        case 'organization':
        case 'conversation':
          return 'general-access-only'
        case 'agentEditors': {
          const key = principalKey(principal)
          return artifact.accessEntries.some((entry) => principalKey(entry.principal) === key)
            ? null
            : 'agent-editors-fixed'
        }
      }
    }

    /** Which origin sessions still exist and the caller can view, for the Artifacts page's back link. */
    const visibleSessions = async (req: FastifyRequest, ids: readonly string[]): Promise<Set<string>> => {
      const found = await Promise.all([...new Set(ids)].map((id) => deps.repos.session.get(orgOf(req), SessionId(id))))
      const sessions = found.filter((session) => session !== null)
      if (sessions.length === 0) return new Set()
      const access = await sessionAccess.forSessions(req, sessions)
      return new Set(
        sessions
          .filter((session) => canViewSession(session, ctxOf(req), access.identitySet, access.externalAccess, access))
          .map((session) => session.id)
      )
    }

    /** A link as its managers see it; `link` is the address, given only to a caller who can view the artifact (§6.3). */
    const shareDto = async (
      req: FastifyRequest,
      share: ArtifactShareRecord,
      members: Members = new Map(),
      link: ArtifactLink | null = null
    ) => ({
      id: share.id,
      artifactId: share.artifactId,
      kind: share.kind,
      revision: share.revisionNumber,
      audience: share.audience,
      live: share.revokedAt === null,
      legacy: share.legacy,
      displayTail: share.displayTail,
      enabledBy: await personOf(req, share.enabledByIdentity, members),
      createdBy: await personOf(req, share.createdByIdentity, members),
      createdAt: share.createdAt.toISOString(),
      updatedAt: share.updatedAt.toISOString(),
      revokedAt: share.revokedAt?.toISOString() ?? null,
      token: link?.token ?? null,
      linkPath: link?.linkPath ?? null,
      link: link?.link ?? null
    })

    /** `shareDto` with the address when the caller can view the artifact. */
    const managedShareDto = async (
      req: FastifyRequest,
      share: ArtifactShareRecord,
      canView: boolean,
      members: Members = new Map()
    ) => shareDto(req, share, members, canView ? await deps.artifactShares.linkOf(share) : null)

    r.get(
      '/notes',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List the organization’s notes',
          description:
            'The notes the caller can view, most recently written first: one row per source conversation and agent, with the agent, the integration of the bot whose archive holds the conversation, the conversation id, whether it is a group or a direct conversation, the latest revision and when it was written. Where meetings are enabled, a meeting’s notes are listed with `kind: meeting`, its `meetingId` and no integration, to organization owners and the members they list. Notes are artifacts and are read and shared as one; they never appear in `listArtifacts`. Filter: `kind`. Pass a page’s `nextCursor` back as `cursor` for older notes.',
          operationId: 'listNotes',
          querystring: NotesListQuery,
          response: { 200: NotesPageDto, 400: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const cursor = req.query.cursor ? decodeArtifactCursor(req.query.cursor) : undefined
        if (cursor === null) return reply.code(400).send(invalidCursor)
        const { limit, kind } = req.query
        // With meetings off, meeting notes are hidden entirely (meeting-notetaker.md §8.1).
        const meetings = deps.config.MEETINGS_ENABLED === true
        if (kind === 'meeting' && !meetings) return { notes: [], nextCursor: null }
        const viewer = await orgViewerOf(req)
        const rows = await deps.repos.artifact.listVisible(
          viewer,
          { limit: limit + 1, ...(cursor ? { cursor } : {}) },
          { notes: { ...(kind ? { kind } : {}), ...(meetings ? {} : { meetings: false }) } }
        )
        const page = rows.slice(0, limit)
        const latest = new Map(
          (await deps.repos.artifact.latestRevisions(orgOf(req), page)).map((rev) => [rev.artifactId, rev])
        )
        const notes = page.flatMap((artifact) => {
          const source = artifact.notesSource
          if (!source) return []
          const writtenAt = (latest.get(artifact.id)?.createdAt ?? artifact.updatedAt).toISOString()
          const entry = { artifactId: artifact.id, title: artifact.title, agentId: source.agentId }
          const from =
            source.kind === 'meeting'
              ? { integrationId: null, conversationId: source.meetingId, meetingId: source.meetingId }
              : { integrationId: source.integrationId, conversationId: source.conversationId }
          return [{ ...entry, ...from, kind: source.kind, latestRevision: artifact.latestRevision, writtenAt }]
        })
        const last = page.at(-1)
        return { notes, nextCursor: rows.length > limit && last ? encodeArtifactCursor(last) : null }
      }
    )

    r.get(
      '/notes/:artifactId/source/messages',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Read a page of the notes’ source conversation',
          description:
            'Returns one page of the archived conversation the notes were written from, newest first, for any caller who can view the notes (as `getArtifact` determines), read live through the daemon holding the bot’s connection and stored nowhere. Each message includes its sender, whether the sender is a member, an outside contact, or a bot, and its kind; only text messages carry text. `senderName` is the platform’s name; `remark`, on a human sender, is the name an organization owner set for them on `platform` (see `setPersonRemark`), and `canEditRemarks` says whether the caller may set one. `gap` is a span the archive reports it did not keep. Pass `nextCursor` back as `cursor` for older messages. Returns 404 for anyone else or for an artifact that is not notes, and 503 with `code: NOTES_SOURCE_UNAVAILABLE` when the conversation cannot be read right now (`details.reason` says why).',
          operationId: 'listNotesSourceMessages',
          params: ArtifactParams,
          querystring: NotesSourceQuery,
          response: { 200: NotesSourcePageDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const reach = await notesSourceReach(req, req.params.artifactId, 'archive', NOTES_SOURCE_READS_FEATURE)
        if ('status' in reach) return reply.code(reach.status).send(reach.body)
        const { source, daemonId } = reach
        let page
        try {
          page = await deps.control.notesSourceMessages(daemonId, orgOf(req), {
            integrationId: source.integrationId,
            conversationId: source.conversationId,
            limit: req.query.limit,
            ...(req.query.cursor ? { cursor: req.query.cursor } : {})
          })
        } catch (err) {
          if (err instanceof NoConnection) return reply.code(503).send(sourceUnavailable('daemon_offline'))
          throw err
        }
        if ('refused' in page) return reply.code(503).send(sourceUnavailable(page.refused))
        const integration = await deps.repos.integration.get(orgOf(req), IntegrationId(source.integrationId))
        if (!integration) return reply.code(503).send(sourceUnavailable('no_connection'))
        // The daemon names senders as the platform does; the remark comes from here, so a saved one shows at once.
        const remarks = new Map(
          (await deps.repos.personRemark.listForPlatform(orgOf(req), integration.platform)).map((row) => [
            row.personId,
            row.name
          ])
        )
        const messages = page.messages.map((m) => {
          const remark = m.senderKind === 'bot' ? undefined : remarks.get(m.senderId)
          return remark ? { ...m, remark } : m
        })
        return {
          ...page,
          messages,
          platform: integration.platform,
          canEditRemarks: ctxOf(req).role === 'owner'
        }
      }
    )

    r.get(
      '/notes/:artifactId/source/transcript',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Read a page of a meeting’s transcript',
          description:
            'Returns one page of the transcript of the meeting a meeting’s notes were written from, newest first, for any caller who can view the notes (organization owners and the members the notes list, as `getArtifact` determines), read live through the daemon holding the meeting and stored nowhere. Each segment has its time span, the caption speaker it overlapped most when there was one, and its text; `gaps` are spans that were not transcribed, and `state` is the meeting’s state. Pass `nextCursor` back as `cursor` for earlier segments. Returns 404 for anyone else, for notes that are not a meeting’s, for notes a session saved for a meeting the meeting service held (they link its recording instead), or where meetings are not enabled, and 503 with `code: NOTES_SOURCE_UNAVAILABLE` when the transcript cannot be read right now (`details.reason` says why).',
          operationId: 'listNotesSourceTranscript',
          params: ArtifactParams,
          querystring: NotesTranscriptQuery,
          response: { 200: NotesTranscriptPageDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const reach = await notesSourceReach(req, req.params.artifactId, 'meeting', MEETING_TRANSCRIPT_READS_FEATURE)
        if ('status' in reach) return reply.code(reach.status).send(reach.body)
        const { source, daemonId } = reach
        let page
        try {
          page = await deps.control.notesSourceMeeting(daemonId, orgOf(req), {
            agentId: source.agentId,
            meetingId: source.meetingId,
            limit: req.query.limit,
            ...(req.query.cursor ? { cursor: req.query.cursor } : {})
          })
        } catch (err) {
          if (err instanceof NoConnection) return reply.code(503).send(sourceUnavailable('daemon_offline'))
          throw err
        }
        if ('refused' in page) return reply.code(503).send(sourceUnavailable(page.refused))
        return page
      }
    )

    r.get(
      '/notes/:artifactId/source/messages/:messageId/media',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Read a source message’s media',
          description:
            'Returns the media bytes archived for one message of the notes’ source conversation for any caller allowed to call `listNotesSourceMessages`, read live through the daemon holding the bot’s connection and stored nowhere. Only a message listed with `media` by `listNotesSourceMessages` has media. Images whose bytes are PNG, JPEG, GIF, WebP, or BMP are served inline as that type; anything else is served as `application/octet-stream` with `Content-Disposition: attachment`, regardless of what the archive declared. Returns 404 for unauthorized callers, for an artifact that is not notes, or with `code: NOTES_SOURCE_MEDIA_NOT_FOUND` for a message without media or past the size limit; returns 503 with `code: NOTES_SOURCE_UNAVAILABLE` when it cannot be read right now (`details.reason` says why).',
          operationId: 'getNotesSourceMessageMedia',
          params: NotesSourceMediaParams,
          response: { 200: z.string(), 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const reach = await notesSourceReach(req, req.params.artifactId, 'archive', NOTES_SOURCE_MEDIA_FEATURE)
        if ('status' in reach) return reply.code(reach.status).send(reach.body)
        const { source, daemonId } = reach
        try {
          const { bytes, declaredType } = await assembleNotesMedia((offset) =>
            deps.control.notesSourceMedia(daemonId, orgOf(req), {
              integrationId: source.integrationId,
              conversationId: source.conversationId,
              messageId: req.params.messageId,
              offset
            })
          )
          // The typed reply knows only the documented string body; Fastify sends a Buffer raw, past the serializer.
          return (reply as FastifyReply)
            .headers(notesMediaHeaders(bytes, declaredType, req.params.messageId))
            .send(bytes)
        } catch (err) {
          if (err instanceof NoConnection) return reply.code(503).send(sourceUnavailable('daemon_offline'))
          if (err instanceof NotesMediaRefusal)
            return err.reason === 'not_found' || err.reason === 'too_large'
              ? reply.code(404).send(mediaNotFound)
              : reply.code(503).send(sourceUnavailable(err.reason))
          throw err
        }
      }
    )

    r.get(
      '/artifacts',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List the organization’s artifacts',
          description:
            'Lists every artifact the caller can view, most recently updated first, with `listSessionArtifacts` fields plus `kind`, whether it has an active share and an active `public` share, and whether its originating session still exists and is visible to the caller. Another member’s Restricted artifact is never listed, even to an organization owner. `place` selects one view of the Artifacts page: `all` lists what `mine` holds at the caller’s top level together with everything in `shared`, leaving what is in the caller’s own folders to be browsed there; `mine` lists artifacts the caller owns (plus ownerless artifacts for an organization owner); `shared` lists artifacts the caller does not own but can access through People with access (an entry naming them, the whole organization, a conversation they are in, or an agent’s editors they belong to), through explicit Anyone in the conversation or organization-wide General access (not link-only access); inherited General access is browsed inside its folder; `org` lists artifacts with organization-wide general access, including the caller’s own. `scope=mine` remains for older clients as `place=mine`. Additional filters: `agentId` keeps artifacts with a ready revision produced by that agent; `type` keeps those whose latest entry opens as `page` (HTML), `document` (Markdown), `image`, `pdf`, `code` (text, JSON, XML, or source), or `other`; `publiclyShared=true` keeps those with an active `public` share; `folderId` keeps artifacts directly in that folder, including notes (which are omitted without `folderId`), provided the caller can view the folder (otherwise 404); and `folderId=root` keeps artifacts at their owner’s top level (so `place=mine&folderId=root` pairs with `listArtifactFolders` `place=mine&parentId=root`). A `type` filter scans at most 400 artifacts per request, so a page may be shorter than `limit` or empty while still carrying a `nextCursor`. Pass `nextCursor` back as `cursor` for older artifacts. The set of `kind` values may grow; clients should treat unknown values as `other`.',
          operationId: 'listArtifacts',
          querystring: ArtifactListQuery,
          response: { 200: OrgArtifactPageDto, 400: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const decoded = req.query.cursor ? decodeArtifactCursor(req.query.cursor) : undefined
        if (decoded === null) return reply.code(400).send(invalidCursor)
        const { limit, type } = req.query
        const place = req.query.place ?? (req.query.scope === 'mine' ? 'mine' : undefined)
        const { folderId } = req.query
        if (folderId !== undefined && folderId !== 'root' && !(await managedFolder(req, folderId))?.canView) {
          return reply.code(404).send(folderNotFound)
        }
        const viewer = await orgViewerOf(req)
        const filter: ArtifactListFilter = {
          ...(place ? { place } : {}),
          ...(folderId !== undefined ? { folderId: folderId === 'root' ? null : folderId } : {}),
          ...(req.query.agentId ? { producedByAgentId: req.query.agentId } : {}),
          ...(req.query.publiclyShared ? { publiclyShared: true } : {}),
          // Notes are listed on their own page, and in a folder only when browsing it (notes.md §7.2, D12).
          ...(folderId === undefined ? { notes: false } : {})
        }
        const picked: Array<{ artifact: ArtifactRecord; latest: ArtifactRevisionRecord }> = []
        let cursor = decoded
        let nextCursor: string | null = null
        const size = type ? Math.max(limit, LIST_SCAN_BATCH) : limit
        for (let scanned = 0; scanned < LIST_SCAN_PAGES; scanned += 1) {
          const rows = await deps.repos.artifact.listVisible(
            viewer,
            { limit: size + 1, ...(cursor ? { cursor } : {}) },
            filter
          )
          const batch = rows.slice(0, size)
          const latest = new Map(
            (await deps.repos.artifact.latestRevisions(orgOf(req), batch)).map((rev) => [rev.artifactId, rev])
          )
          // The index of the row that fills the page, or -1 when the batch runs out first.
          const full = batch.findIndex((artifact) => {
            const rev = latest.get(artifact.id)
            if (rev?.state === 'ready' && (!type || kindOf(rev) === type)) picked.push({ artifact, latest: rev })
            return picked.length === limit
          })
          const last = full >= 0 ? batch[full] : batch.at(-1)
          const more = rows.length > size || (full >= 0 && full < batch.length - 1)
          nextCursor = more && last ? encodeArtifactCursor(last) : null
          if (full >= 0 || !more || !last) break
          cursor = { updatedAt: last.updatedAt, id: last.id }
        }
        const ids = picked.map(({ artifact }) => artifact.id)
        const [audiences, sessions, sources, own] = await Promise.all([
          deps.artifactShares.activeAudiences(orgOf(req), ids),
          visibleSessions(
            req,
            picked.flatMap(({ artifact }) => (artifact.originSessionId ? [artifact.originSessionId] : []))
          ),
          forkSourceTitles(
            req,
            picked.map(({ artifact }) => artifact)
          ),
          ownRevisions(
            req,
            picked.map(({ artifact }) => artifact),
            viewer
          )
        ])
        const members: Members = new Map()
        const lookups = newLookups()
        const artifacts = await Promise.all(
          picked.map(async ({ artifact, latest }) => ({
            ...(await summaryOf(req, artifact, viewer, sources, members, lookups.agents)),
            edit: await editOf(req, artifact, viewer, own(artifact.id), lookups),
            latest: revisionSummary(latest),
            kind: kindOf(latest),
            shared: {
              any: audiences.some((row) => row.artifactId === artifact.id),
              public: audiences.some((row) => row.artifactId === artifact.id && row.audience === 'public')
            },
            originSessionVisible: artifact.originSessionId !== null && sessions.has(artifact.originSessionId)
          }))
        )
        return { artifacts, nextCursor }
      }
    )

    r.patch(
      '/artifacts/:artifactId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Rename an artifact or change its audience',
          description:
            'Updates the artifact’s title, moves its audience between `private` and `org`, or both, and returns the `getArtifact` body. Renaming is allowed for the owner and editors; changing the audience is allowed for the owner only and updates general access along with it (`org` grants organization-wide editor access, `private` sets it to Restricted). Existing shares remain unchanged. An audience inherited from an `external` or `editors` session cannot be changed (returns 409 `ARTIFACT_AUDIENCE_FIXED` without applying changes). Returns 403 `ARTIFACT_UPDATE_FORBIDDEN` for callers who can view the artifact but lack permission for the requested change, 404 when the caller cannot view it, and 409 `ARTIFACT_CHANGED` if the owner or audience changed concurrently.',
          operationId: 'updateArtifact',
          params: ArtifactParams,
          body: UpdateArtifactBody,
          response: { 200: ArtifactDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        const { title, audience } = req.body
        if (title !== undefined && !can(ArtifactPermission.Rename, artifact, viewer)) {
          return refuse(reply, canView, 'ARTIFACT_UPDATE_FORBIDDEN')
        }
        if (audience !== undefined && !can(ArtifactPermission.Share, artifact, viewer)) {
          return refuse(reply, canView, 'ARTIFACT_UPDATE_FORBIDDEN')
        }
        if (audience !== undefined && !audienceWritable(artifact)) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_AUDIENCE_FIXED',
            message: 'only a private or organization-wide artifact can change its audience'
          })
        }
        // Applied only while the owner and audience are still the ones just authorized against.
        const updated = await deps.repos.artifact.update(
          orgOf(req),
          artifact.id,
          { visibility: artifact.visibility, ownerIdentity: artifact.ownerIdentity },
          { ...(title !== undefined ? { title } : {}), ...(audience !== undefined ? { visibility: audience } : {}) }
        )
        // An older client's audience write moves general access the same way (§4.1 Compatibility).
        const watched = watchSharing(req)
        const changed =
          updated && audience !== undefined
            ? await deps.repos.artifact.changeSharing(
                orgOf(req),
                artifact.id,
                (state) => sharingAfterAudienceWrite(state, audience),
                undefined,
                watched.observe
              )
            : updated
        // General access is one choice (D44): leaving Anyone with the link turns its link off.
        if (changed && audience !== undefined) await deps.artifactShares.turnOffLatest(orgOf(req), artifact.id)
        if (!changed) {
          if (!(await deps.repos.artifact.get(orgOf(req), artifact.id))) return reply.code(404).send(notFound)
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_CHANGED',
            message: 'the artifact’s owner or audience changed in the meantime; try again'
          })
        }
        await watched.record()
        return await artifactBody(req, changed, viewer)
      }
    )

    r.get(
      '/artifact-shares',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List the organization’s public shares',
          description:
            'For organization owners, who moderate public links: every live `public` `latest` link in the organization (each artifact whose general access is Anyone with the link), newest first, with who last turned it on, creation time and its artifact’s id, title and owner, including artifacts the caller cannot view. It never carries a manifest, a file or an address (`token`, `linkPath` and `link` are null); `artifact.viewerCanView` says whether the caller may open the artifact. Turn one off through `revokeArtifactShare` or give it a new address through `resetArtifactShare`, which an organization owner may do without viewing the artifact. 403 `ARTIFACT_MODERATION_FORBIDDEN` for anyone who is not an organization owner. Pass a page’s `nextCursor` back as `cursor` for older links.',
          operationId: 'listOrgArtifactShares',
          querystring: OrgArtifactShareListQuery,
          response: { 200: OrgArtifactSharePageDto, 400: ErrorDto, 403: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        if (ctxOf(req).role !== 'owner') {
          return reply.code(403).send({
            error: 'Forbidden',
            statusCode: 403,
            code: 'ARTIFACT_MODERATION_FORBIDDEN',
            message: 'only an organization owner can list the organization’s public shares'
          })
        }
        // Shares page by creation time; the artifact cursor's codec carries that time in its `updatedAt` slot.
        const decoded = req.query.cursor ? decodeArtifactCursor(req.query.cursor) : undefined
        if (decoded === null) return reply.code(400).send(invalidCursor)
        const limit = req.query.limit
        const rows = await deps.artifactShares.listActiveInOrg(orgOf(req), req.query.audience, {
          limit: limit + 1,
          ...(decoded ? { cursor: { createdAt: decoded.updatedAt, id: decoded.id } } : {})
        })
        const page = rows.slice(0, limit)
        const viewer = await viewerOf(
          req,
          page.map((row) => row.artifact)
        )
        const members: Members = new Map()
        const shares = await Promise.all(
          page.map(async ({ share, artifact }) => ({
            ...(await shareDto(req, share, members)),
            artifact: {
              id: artifact.id,
              title: artifact.title,
              owner: artifact.ownerIdentity ? await personOf(req, artifact.ownerIdentity, members) : null,
              viewerCanView: canViewArtifact(artifact, viewer)
            }
          }))
        )
        const last = page.at(-1)
        return {
          shares,
          nextCursor:
            rows.length > limit && last
              ? encodeArtifactCursor({ updatedAt: last.share.createdAt, id: last.share.id })
              : null
        }
      }
    )

    r.get(
      '/artifacts/:artifactId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get an artifact',
          description:
            'Returns an artifact’s title, owner, audience, and ready revisions (newest first), each with its entry file, size, and producing agent. `role` is the caller’s role (`owner`, `editor`, or `viewer`), and `sharing` describes the owner, general access, whether editors can share, General access inheritance/sourceFolderId/linkPath, the effective conversation scope (including an inherited scope) and its optional displayName, disclosed only after independently checking the caller’s access to that scope, and People with access. `permissions` indicates what the caller may do: rename, change access (`share`), transfer ownership, change editor sharing, delete, moderate links (`moderateLinks`), and restore older revisions (`restore`); `changeAudience`, `sharePublic`, and `revokeShares` remain for older clients. A fork includes `forkedFrom` naming the source artifact and revision (with the source title only if the caller can view it). `edit` describes the Open session or Fork action on the latest revision: `action` is `edit` for the owner and editors, `fork` for viewers, and `none` otherwise; `agentId` is the producing agent, or null with `reason` (`agent-deleted` or `agent-unavailable`) when the caller must choose another agent; for `edit`, `session` is the caller’s own web conversation from the newest revision they started (with a task resolved to its parent conversation) while still continuable, or null to start a new one. The caller must be an organization member with access to the artifact; otherwise 404 is returned (including when the first revision is not yet ready). Every artifact route returns 409 `ARTIFACTS_NOT_ENABLED` on deployments without a transfer bucket and content domain.',
          operationId: 'getArtifact',
          params: ArtifactParams,
          response: { 200: ArtifactDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await visible(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        return await artifactBody(req, found.artifact, found.viewer)
      }
    )

    r.get(
      '/sessions/:sessionId/artifacts',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List a session’s artifacts',
          description:
            'The artifacts with at least one ready revision published in this session, most recently updated first, each with `getArtifact`’s fields and its latest ready revision, which may have been published elsewhere. The caller must be able to view the session, else it is not found, and only artifacts whose audience includes the caller are listed, so a page can hold fewer than `limit`. Pass a page’s `nextCursor` back as `cursor` for older artifacts.',
          operationId: 'listSessionArtifacts',
          params: SessionArtifactParams,
          querystring: SessionArtifactListQuery,
          response: { 200: SessionArtifactPageDto, 400: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        if (!(await sessionVisible(req, req.params.sessionId))) {
          return reply.code(404).send({ error: 'Not Found', statusCode: 404, message: 'session not found' })
        }
        const cursor = req.query.cursor ? decodeArtifactCursor(req.query.cursor) : undefined
        if (cursor === null) return reply.code(400).send(invalidCursor)
        const limit = req.query.limit
        const rows = await deps.repos.artifact.listProducedInSession(orgOf(req), req.params.sessionId, {
          limit: limit + 1,
          ...(cursor ? { cursor } : {})
        })
        const page = rows.slice(0, limit)
        const viewer = await viewerOf(req, page)
        const shown = page.filter((a) => canViewArtifact(a, viewer) && artifactInLists(sharingOf(a), viewer))
        const [sources, own] = await Promise.all([forkSourceTitles(req, shown), ownRevisions(req, shown, viewer)])
        const members: Members = new Map()
        const lookups = newLookups()
        const listed = await Promise.all(
          shown.map(async (artifact) => {
            const [summary, latest] = await Promise.all([
              summaryOf(req, artifact, viewer, sources, members, lookups.agents),
              deps.repos.artifact.getRevision(orgOf(req), artifact.id, artifact.latestRevision)
            ])
            if (latest?.state !== 'ready') return null
            return {
              ...summary,
              edit: await editOf(req, artifact, viewer, own(artifact.id), lookups),
              latest: revisionSummary(latest)
            }
          })
        )
        const last = page.at(-1)
        return {
          artifacts: listed.filter((entry) => entry !== null),
          nextCursor: rows.length > limit && last ? encodeArtifactCursor(last) : null
        }
      }
    )

    r.get(
      '/artifacts/:artifactId/revisions/:revision',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get an artifact revision',
          description:
            'One ready revision’s manifest: its entry path and every file’s relative path, SHA-256, size and media type. The caller must be an organization member in the artifact’s audience. Not found for a revision that is pending, was never published, or has been removed.',
          operationId: 'getArtifactRevision',
          params: ArtifactRevisionParams,
          response: { 200: ArtifactRevisionDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await visibleRevision(req, req.params.artifactId, req.params.revision)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, revision } = found
        return {
          ...revisionSummary(revision),
          artifactId: artifact.id,
          latestRevision: artifact.latestRevision,
          manifest: revision.manifest
        }
      }
    )

    r.get(
      '/artifacts/:artifactId/revisions/:revision/file',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get a signed download for an artifact file',
          description:
            'A short-lived signed URL for one file of a ready revision, named by its manifest path. The object store serves it as an `application/octet-stream` attachment, so nothing renders on the store’s origin; the console fetches the bytes and renders them itself by the manifest’s media type. The caller must be an organization member in the artifact’s audience. Not found when the path is not in the manifest.',
          operationId: 'getArtifactFileUrl',
          params: ArtifactRevisionParams,
          querystring: ArtifactFileQuery,
          response: { 200: ArtifactFileUrlDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        const found = await visibleRevision(req, req.params.artifactId, req.params.revision)
        const file = found?.revision.manifest.files.find((f) => f.path === req.query.path)
        if (!found || !file) return reply.code(404).send(notFound)
        const get = await artifacts.fileDownload(found.revision, file.path)
        if (!get) return reply.code(404).send(notFound)
        return { ...file, url: get.url, expiresAt: new Date(get.expiresAt).toISOString() }
      }
    )

    r.post(
      '/artifacts/:artifactId/revisions/:revision/files/sign',
      {
        // A batch of `getArtifactFileUrl` reads; POST only to carry the paths, so a read-only credential may use it.
        config: { permission: 'read' },
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get signed downloads for several artifact files',
          description:
            'The batch form of `getArtifactFileUrl`: one short-lived signed URL for each of 1 to 200 distinct manifest paths of a ready revision, in request order, so a multi-file site signs its files in one request instead of one each. Each URL is signed exactly as `getArtifactFileUrl` signs it. The caller must be an organization member in the artifact’s audience; a read-only (`mcp:read`) token may call it. Not found, for the whole request, when any path is not in the manifest. 400 for an empty, oversized or repeated path list.',
          operationId: 'signArtifactFileUrls',
          params: ArtifactRevisionParams,
          body: ArtifactFilesSignBody,
          response: { 200: ArtifactFileUrlListDto, 400: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        const found = await visibleRevision(req, req.params.artifactId, req.params.revision)
        if (!found) return reply.code(404).send(notFound)
        const files = await signFiles(artifacts, found.revision, req.body.paths)
        return files ? { files } : reply.code(404).send(notFound)
      }
    )

    /** What an upload's refusal answers; anything else is not one of its own. */
    const refuseUpload = (reply: FastifyReply, err: unknown) => {
      if (err instanceof ArtifactUploadsPending) {
        return reply.code(429).send({
          error: 'Too Many Requests',
          statusCode: 429,
          code: 'ARTIFACT_UPLOADS_PENDING',
          message: err.message,
          details: { scope: err.scope, limit: err.limit }
        })
      }
      if (!(err instanceof ArtifactRefusal)) throw err
      const refusal = (status: 400 | 409 | 503, code: string) =>
        reply.code(status).send({
          error: status === 400 ? 'Bad Request' : status === 409 ? 'Conflict' : 'Service Unavailable',
          statusCode: status,
          code,
          message: err.message,
          details: err.details
        })
      switch (err.reason) {
        case 'revision-limit':
        case 'too-large':
          return refusal(400, 'ARTIFACT_TOO_LARGE')
        case 'org-limit':
          return refusal(409, 'ARTIFACT_ORG_LIMIT')
        case 'idempotency-conflict':
          return refusal(409, 'ARTIFACT_IDEMPOTENCY_CONFLICT')
        case 'incomplete':
          return refusal(409, 'ARTIFACT_UPLOAD_INCOMPLETE')
        case 'transfer-unavailable':
          return refusal(503, 'ARTIFACT_UPLOAD_UNAVAILABLE')
        case 'not-found':
          return reply.code(404).send(notFound)
        default:
          throw err
      }
    }

    r.post(
      '/artifacts/uploads',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Start uploading a file as an artifact',
          description:
            'Records a file of any type as a new artifact owned by the caller and returns the one signed PUT that uploads it straight to storage. The artifact is listed and readable only once `completeArtifactUpload` has checked the stored bytes; one never completed is removed after the PUT expires. In `folderId`, which the caller must be able to edit, the artifact has no general access of its own and inherits the folder’s; at the caller’s top level it is Restricted. `generalAccess` in the answer says who will be able to open it, `link` being anyone with the link, so a client can ask before it sends the bytes. The media type comes from the file name’s extension, else from `mediaType`. An upload has no producing agent and no session. Repeating `idempotencyKey` signs the same upload again, or answers `state: ready` once it finished. Returns 400 `ARTIFACT_TOO_LARGE` with `details.limit` in bytes, 403 `ARTIFACT_FOLDER_ADD_FORBIDDEN` when the caller can only view the folder, 404 `ARTIFACT_FOLDER_NOT_FOUND` when the folder does not exist or cannot be viewed, 409 `ARTIFACT_ORG_LIMIT` or `ARTIFACT_IDEMPOTENCY_CONFLICT`, 429 `ARTIFACT_UPLOADS_PENDING` when the caller or the organization (`details.scope`) has too many unfinished uploads or `ARTIFACT_RATE_LIMITED` with `retry-after` when uploads start too fast, or 503 `ARTIFACT_UPLOAD_UNAVAILABLE` while storage cannot take uploads.',
          operationId: 'createArtifactUpload',
          body: CreateArtifactUploadBody,
          response: {
            200: ArtifactUploadDto,
            201: ArtifactUploadDto,
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            429: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        const wait = deps.artifactRateLimits.uploads.check(ctxOf(req).userId, true)
        if (wait !== null) return refuseRateLimited(reply, wait)
        const { folderId = null, idempotencyKey, ...file } = req.body
        if (folderId !== null) {
          const found = await managedFolder(req, folderId)
          if (!found?.canView) return reply.code(404).send({ ...folderNotFound, code: 'ARTIFACT_FOLDER_NOT_FOUND' })
          if (!can(ArtifactPermission.AddTo, found.folder, found.viewer)) {
            return refuse(reply, true, 'ARTIFACT_FOLDER_ADD_FORBIDDEN', 'folder')
          }
        }
        const { userId } = ctxOf(req)
        const member = await deps.repos.user.activeMember(orgOf(req), userId)
        try {
          const begun = await artifacts.beginUpload({
            orgId: orgOf(req),
            userId,
            userName: member?.displayName ?? member?.email ?? userId,
            folderId,
            ...uploadContent(file),
            idempotencyKey
          })
          const { artifact } = begun
          const generalAccess = generalAccessOf(artifact)
          if (begun.state === 'ready') return { state: 'ready' as const, artifactId: artifact.id, generalAccess }
          const { url, headers, expiresAt } = begun.upload
          return reply.code(201).send({
            state: 'pending' as const,
            artifactId: artifact.id,
            generalAccess,
            upload: { url, headers, expiresAt: new Date(expiresAt).toISOString() }
          })
        } catch (err) {
          return refuseUpload(reply, err)
        }
      }
    )

    r.post(
      '/artifacts/uploads/:artifactId/complete',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Finish uploading a file as an artifact',
          description:
            'Checks that storage holds exactly the bytes `createArtifactUpload` was told of, then makes the artifact readable and returns the `getArtifact` body. Only the person who started the upload may finish it; anyone else gets 404. Repeating it answers the same. Returns 409 `ARTIFACT_UPLOAD_INCOMPLETE` when the file is missing or differs, 409 `ARTIFACT_ORG_LIMIT` when the upload took so long that the organization’s storage filled up meanwhile, 429 `ARTIFACT_RATE_LIMITED` with `retry-after`, or 503 `ARTIFACT_UPLOAD_UNAVAILABLE` while storage cannot be read.',
          operationId: 'completeArtifactUpload',
          params: ArtifactParams,
          response: { 200: ArtifactDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto, 429: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        const wait = deps.artifactRateLimits.uploads.check(ctxOf(req).userId, false)
        if (wait !== null) return refuseRateLimited(reply, wait)
        try {
          const { artifact, settled } = await artifacts.completeUpload(
            orgOf(req),
            req.params.artifactId,
            ctxOf(req).userId
          )
          if (settled) await audit.uploaded(auditActor(req), artifact)
          const viewer = await viewerOf(req, [artifact])
          // A repeat after the artifact was handed on may no longer see it.
          return canViewArtifact(artifact, viewer)
            ? await artifactBody(req, artifact, viewer)
            : reply.code(404).send(notFound)
        } catch (err) {
          return refuseUpload(reply, err)
        }
      }
    )

    r.post(
      '/artifacts/:artifactId/forks',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Fork an artifact revision',
          description:
            'Copies one ready revision into a new artifact owned by the caller, with general access Restricted and only the caller with access, whose `forkedFrom` names the source and revision, for the Fork button of the Artifacts page and the standalone page. The files are copied inside the bucket and checked against the manifest before revision 1 is ready, so the answer carries a fork that opens. Any member who can view the artifact may fork it, except an organization Viewer (403); anyone else gets 404, as does everyone for notes, which are never forked. The fork’s producer is the source’s producing agent; when there is none (a person uploaded it), it was deleted, or the caller cannot use it (`edit.reason` on the reads), `agentId` must name an agent the caller can use, and otherwise may only repeat the producer. Repeating `idempotencyKey` returns the same fork with 200, and finishes a copy an earlier request left. Answers `getArtifact`’s body for the fork, its console `linkPath` and the `agentId` to open a session with. 400 `ARTIFACT_FORK_AGENT_FIXED` for another agent than an available producer, `ARTIFACT_FORK_AGENT_INVALID` for an agent that does not exist or the caller cannot use; 404 when the revision is not ready or kept, and `ARTIFACT_FORK_SOURCE_GONE` when the artifact or revision was deleted before the fork was ready (the fork is removed); 409 `ARTIFACT_FORK_AGENT_REQUIRED` with `details.reason` when an agent must be picked, `ARTIFACT_ORG_LIMIT` with the limit and bytes in use, `ARTIFACT_IDEMPOTENCY_CONFLICT` for a key that made another fork; 503 `ARTIFACT_FORK_COPY_FAILED` when the copy failed, to retry with the same key.',
          operationId: 'createArtifactFork',
          params: ArtifactParams,
          body: CreateArtifactForkBody,
          response: {
            200: ArtifactForkDto,
            201: ArtifactForkDto,
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        // A fork is a copy its maker owns, so it needs a view; D28's change right alone grants none (§6.3).
        const found = await visibleRevision(req, req.params.artifactId, req.body.revision)
        if (!found) return reply.code(404).send(notFound)
        const { artifact } = found
        const ctx = ctxOf(req)
        const usable = async (id: string) => {
          const agent = await deps.repos.agent.get(orgOf(req), AgentId(id))
          return agent && canView(agent, ctx) ? agent : null
        }
        const producer = artifact.producedByAgentId ? await usable(artifact.producedByAgentId) : null
        let agent = producer
        if (producer) {
          if (req.body.agentId !== undefined && req.body.agentId !== producer.id) {
            return reply.code(400).send({
              error: 'Bad Request',
              statusCode: 400,
              code: 'ARTIFACT_FORK_AGENT_FIXED',
              message: 'a fork’s producer is the artifact’s producing agent while the caller can use it'
            })
          }
        } else {
          if (req.body.agentId === undefined) {
            const producerId = artifact.producedByAgentId
            const reason = !producerId
              ? 'no-agent'
              : (await deps.repos.agent.get(orgOf(req), AgentId(producerId)))
                ? 'agent-unavailable'
                : 'agent-deleted'
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              code: 'ARTIFACT_FORK_AGENT_REQUIRED',
              message: 'the producing agent is not available to the caller; pick an agent for the fork',
              details: { reason }
            })
          }
          agent = await usable(req.body.agentId)
          if (!agent) {
            return reply.code(400).send({
              error: 'Bad Request',
              statusCode: 400,
              code: 'ARTIFACT_FORK_AGENT_INVALID',
              message: 'the chosen agent does not exist or the caller cannot use it'
            })
          }
        }
        let forked
        try {
          forked = await artifacts.fork({
            orgId: orgOf(req),
            source: artifact,
            revision: found.revision.number,
            agent: agent!,
            userId: ctx.userId,
            idempotencyKey: req.body.idempotencyKey
          })
        } catch (err) {
          if (!(err instanceof ArtifactRefusal)) throw err
          const refusal = (status: 404 | 409 | 503, code: string | undefined, details?: Record<string, unknown>) =>
            reply.code(status).send({
              error: status === 404 ? 'Not Found' : status === 409 ? 'Conflict' : 'Service Unavailable',
              statusCode: status,
              ...(code ? { code } : {}),
              message: err.message,
              ...(details ? { details } : {})
            })
          switch (err.reason) {
            case 'not-found':
              return err.details.sourceGone ? refusal(404, 'ARTIFACT_FORK_SOURCE_GONE') : reply.code(404).send(notFound)
            case 'org-limit':
              return refusal(409, 'ARTIFACT_ORG_LIMIT', err.details)
            case 'idempotency-conflict':
              return refusal(409, 'ARTIFACT_IDEMPOTENCY_CONFLICT')
            case 'transfer-unavailable':
            case 'incomplete':
              return refusal(503, 'ARTIFACT_FORK_COPY_FAILED')
            default:
              throw err
          }
        }
        const viewer = await viewerOf(req, [forked.artifact])
        return reply.code(forked.replayed ? 200 : 201).send({
          ...(await artifactBody(req, forked.artifact, viewer)),
          linkPath: forked.linkPath,
          // A repeated click answers with the agent its first click picked.
          agentId: forked.artifact.producedByAgentId ?? agent!.id
        })
      }
    )

    r.post(
      '/artifacts/:artifactId/revisions/:revision/restore',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Restore an artifact revision',
          description:
            'Publishes a ready older revision’s content again as a new latest revision of the same artifact. Files are copied directly in storage and verified against the manifest before the new revision becomes ready, without involving an agent. The new revision records the restored revision’s producing agent and the caller as its initiator. `baseRevision` is the latest revision the caller saw; as with agent updates, the restore is refused if another revision became the latest first. Allowed for the owner and editors; viewers receive 403 `ARTIFACT_RESTORE_FORBIDDEN` (as does everyone on notes, which only their notes run revises), and callers who cannot view the artifact receive 404. Repeating `idempotencyKey` returns the same revision with 200 and completes any unfinished copy from an earlier request. Returns the `getArtifact` body with the new revision as `restoredRevision`. Returns 404 when the revision is not ready or no longer retained; 409 `ARTIFACT_RESTORE_LATEST` if restoring the latest revision itself, `ARTIFACT_STALE_BASE` with the newer revision in `details`, `ARTIFACT_ORG_LIMIT` with the limit and bytes in use, or `ARTIFACT_IDEMPOTENCY_CONFLICT` if the key restored something else; and 503 `ARTIFACT_RESTORE_COPY_FAILED` if copying failed (retry with the same key).',
          operationId: 'restoreArtifactRevision',
          params: ArtifactRevisionParams,
          body: RestoreArtifactRevisionBody,
          response: {
            200: ArtifactRestoreDto,
            201: ArtifactRestoreDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        const found = await visibleRevision(req, req.params.artifactId, req.params.revision)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, revision } = found
        // Notes change only through their own notes run (notes.md §5); everyone else needs edit (D46).
        if (artifact.notesSource != null || !can(ArtifactPermission.Update, artifact, viewer)) {
          return refuse(reply, true, 'ARTIFACT_RESTORE_FORBIDDEN')
        }
        if (revision.number === artifact.latestRevision && req.body.baseRevision === artifact.latestRevision) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_RESTORE_LATEST',
            message: 'this revision is already the latest'
          })
        }
        let restored
        try {
          restored = await artifacts.restore({
            orgId: orgOf(req),
            artifact,
            revision: revision.number,
            baseRevision: req.body.baseRevision,
            userId: ctxOf(req).userId,
            idempotencyKey: req.body.idempotencyKey
          })
        } catch (err) {
          if (!(err instanceof ArtifactRefusal)) throw err
          const refusal = (status: 409 | 503, code: string, details?: Record<string, unknown>) =>
            reply.code(status).send({
              error: status === 409 ? 'Conflict' : 'Service Unavailable',
              statusCode: status,
              code,
              message: err.message,
              ...(details ? { details } : {})
            })
          switch (err.reason) {
            case 'not-found':
              return reply.code(404).send(notFound)
            case 'stale-base':
              return refusal(409, 'ARTIFACT_STALE_BASE', err.details)
            case 'org-limit':
              return refusal(409, 'ARTIFACT_ORG_LIMIT', err.details)
            case 'idempotency-conflict':
              return refusal(409, 'ARTIFACT_IDEMPOTENCY_CONFLICT')
            case 'transfer-unavailable':
            case 'incomplete':
              return refusal(503, 'ARTIFACT_RESTORE_COPY_FAILED')
            default:
              throw err
          }
        }
        const after = await viewerOf(req, [restored.artifact])
        return reply.code(restored.replayed ? 200 : 201).send({
          ...(await artifactBody(req, restored.artifact, after)),
          restoredRevision: restored.revision
        })
      }
    )

    r.put(
      '/artifacts/:artifactId/access',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Add a person or group to an artifact, or change their role',
          description:
            'Adds an entry to the artifact’s People with access list with `role`, or updates an existing entry’s role. The principal is an identity (`user:<id>` for an organization member, or `<platform>:<workspace>:<uid>` for a chat identity that takes effect once linked, validated by shape only); an existing agent-editors entry’s role can also be updated. Organization-wide and conversation-wide access are configured via general access rather than list entries. Available to the owner only. Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact. Returns 400 `ARTIFACT_ACCESS_PRINCIPAL_INVALID` with `details.reason` (`owner`, `not-a-member`, `identity-shape`, `general-access-only`, `agent-editors-fixed`), 403 `ARTIFACT_SHARE_FORBIDDEN` for other viewers, or 404 when the caller cannot view the artifact.',
          operationId: 'setArtifactAccess',
          params: ArtifactParams,
          body: SetArtifactAccessBody,
          response: { 200: ArtifactDto, 204: z.null(), 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return artifactSharing.setAccess(req, reply, req.params.artifactId, req.body)
      }
    )

    r.delete(
      '/artifacts/:artifactId/access',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Remove a person or group from an artifact',
          description:
            'Removes the People with access entry named by `key` (as listed under `sharing.entries` in `getArtifact`); removing an entry that is not present succeeds idempotently. The owner is not on the list and remains the owner. Available to the owner only. Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other viewers, or 404 when the caller cannot view the artifact.',
          operationId: 'removeArtifactAccess',
          params: ArtifactParams,
          querystring: RemoveArtifactAccessQuery,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return artifactSharing.removeAccess(req, reply, req.params.artifactId, req.query.key)
      }
    )

    r.put(
      '/artifacts/:artifactId/general-access',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Set an artifact’s general access',
          description:
            'Sets an explicit General access override, including Restricted, replacing ancestor General access. Choices are `restricted`, `conversation` (the effective inherited scope, or the creation scope), `organization`, or `link` (anyone with the link), along with the role for the last three; `listed` (on the Artifacts page) applies to `organization` only. Setting `link` turns the artifact’s `latest` link on as `public` (or switches it to `public`) at its previous address; leaving `link` turns that link off, and any tier other than `organization` also turns off an org-only `latest` link created by an older client. Available to the owner only. Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other viewers, 404 when the caller cannot view the artifact, or 409 `ARTIFACT_NO_CONVERSATION` for `conversation` when neither an inherited nor a creation scope is available. 403 `ARTIFACT_PUBLIC_BLOCKED` or `ARTIFACT_PUBLIC_DISABLED` when whoever runs the deployment keeps this one, or all of them, from being public.',
          operationId: 'setArtifactGeneralAccess',
          params: ArtifactParams,
          body: SetArtifactGeneralAccessBody,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return artifactSharing.setGeneralAccess(req, reply, req.params.artifactId, req.body)
      }
    )

    r.put(
      '/artifacts/:artifactId/editors-can-share',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Editors can share (always off)',
          description:
            'Kept for older clients. Only the owner can change People with access or general access, so "Editors can change permissions and share" is always off: `enabled: false` returns the `getArtifact` body without making changes, and `enabled: true` returns 409 `ARTIFACT_EDITORS_CANNOT_SHARE`. Returns 404 when the caller cannot view the artifact.',
          deprecated: true,
          operationId: 'setArtifactEditorsCanShare',
          params: ArtifactParams,
          body: SetArtifactEditorsCanShareBody,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return artifactSharing.setEditorsCanShare(req, reply, req.params.artifactId, req.body.enabled)
      }
    )

    r.post(
      '/artifacts/:artifactId/transfer',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Transfer an artifact’s ownership',
          description:
            'Immediately makes `userId` (an organization member who already has an entry on People with access) the owner: their entry is removed from the list and the previous owner stays on it as an editor. Available to the owner; organization owners may also transfer an artifact that has no owner or whose owner is an unlinked chat identity, even without viewing it. Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact afterward. Returns 403 `ARTIFACT_TRANSFER_FORBIDDEN` for other viewers, 404 when the caller cannot view the artifact, or 409 with `ARTIFACT_TRANSFER_TARGET_INVALID` (`details.reason`: `already-owner`, `not-on-list`, `not-a-member`) or `ARTIFACT_CHANGED` if the owner changed in the meantime (retry the request).',
          operationId: 'transferArtifactOwnership',
          params: ArtifactParams,
          body: TransferArtifactOwnershipBody,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return artifactSharing.transfer(req, reply, req.params.artifactId, req.body.userId)
      }
    )

    r.post(
      '/artifacts/:artifactId/shares',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Turn on or get an artifact link',
          description:
            'Returns the artifact’s `latest` link, which always opens the newest ready revision. Each artifact has one link, so repeated calls return the same address: 200 if already live (keeping its current audience; change it via `updateArtifactShare`), or 201 when this request turns it on with the requested audience and its previous address. Anyone who can view the artifact may fetch a live link; only the owner can turn one on, unless they are an organization Viewer. Turning the link on updates general access along with it (`public` sets Anyone with the link; `org` sets organization-wide access). Fixed-revision links are no longer supported (`revision` returns 410 `ARTIFACT_REVISION_LINKS_REMOVED`). Returns 403 `ARTIFACT_SHARE_FORBIDDEN` when the caller can view the artifact but cannot turn on a link with this audience, or 404 when they cannot view the artifact. 403 `ARTIFACT_PUBLIC_BLOCKED` or `ARTIFACT_PUBLIC_DISABLED` when whoever runs the deployment keeps this one, or all of them, from being public.',

          operationId: 'createArtifactShare',
          params: ArtifactParams,
          body: CreateArtifactShareBody,
          response: {
            200: CreatedArtifactShareDto,
            201: CreatedArtifactShareDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            410: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        // Getting a link copies it, which needs a view of the artifact (§6.3).
        if (!canView) return reply.code(404).send(notFound)
        // D45: no link stays on one revision; whoever holds the artifact's link sees its latest revision.
        if (req.body.revision !== undefined) return reply.code(410).send(revisionLinksRemoved)
        const watched = watchSharing(req)
        const outcome = await deps.artifactShares.turnOn({
          observe: watched.observe,
          orgId: orgOf(req),
          artifactId: artifact.id,
          target: { kind: 'latest' },
          audience: req.body.audience,
          enabledByIdentity: `user:${ctxOf(req).userId}`,
          mayTurnOn: can(ArtifactPermission.Share, artifact, viewer)
        })
        if (outcome.state === 'gone') return reply.code(404).send(notFound)
        if (outcome.state === 'forbidden') return refuse(reply, canView)
        if (outcome.state !== 'live') return reply.code(403).send(publicClosedBody(outcome.state))
        await watched.record()
        return reply
          .code(outcome.turnedOn ? 201 : 200)
          .send({ ...(await shareDto(req, outcome.share, new Map(), outcome.link)), turnedOn: outcome.turnedOn })
      }
    )

    r.get(
      '/artifacts/:artifactId/shares',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List an artifact’s links',
          description:
            'Returns the artifact’s `latest` link (live or off) with its kind, audience, live status, token tail, and who last turned it on; fixed-revision links are permanently disabled and are not listed. Callers who can view the artifact also receive the link address (`token`, `linkPath`, `link`). Available to callers who can view the artifact, as well as its owner and organization owners (who can turn links off or reset them without viewing the artifact, in which case no address is returned). Returns 404 for anyone else.',
          operationId: 'listArtifactShares',
          params: ArtifactParams,
          response: { 200: ArtifactShareListDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        if (!canView && !can(ArtifactPermission.ModerateLink, artifact, viewer)) {
          return reply.code(404).send(notFound)
        }
        const members: Members = new Map()
        const shares = await deps.artifactShares.listForArtifact(orgOf(req), artifact.id)
        return { shares: await Promise.all(shares.map((share) => managedShareDto(req, share, canView, members))) }
      }
    )

    r.patch(
      '/artifacts/:artifactId/shares/:shareId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Switch a link’s audience',
          description:
            'Switches a live link between `public` and `org`, keeping the same address and recording the caller as the person who last turned it on. Available to the owner only; updating the `latest` link updates general access along with it. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other callers who can view the artifact, or 404 when the caller cannot view it or the link does not exist or is off. 403 `ARTIFACT_PUBLIC_BLOCKED` or `ARTIFACT_PUBLIC_DISABLED` when whoever runs the deployment keeps this one, or all of them, from being public.',
          operationId: 'updateArtifactShare',
          params: ArtifactShareParams,
          body: UpdateArtifactShareBody,
          response: { 200: ArtifactShareDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        if (!can(ArtifactPermission.Share, artifact, viewer)) return refuse(reply, canView)
        const closed = req.body.audience === 'public' ? deps.artifactShares.publicClosed(artifact) : null
        if (closed) return reply.code(403).send(publicClosedBody(closed))
        const watched = watchSharing(req)
        const share = await deps.artifactShares.setAudience(
          orgOf(req),
          artifact.id,
          req.params.shareId,
          req.body.audience,
          `user:${ctxOf(req).userId}`,
          watched.observe
        )
        if (!share) return reply.code(404).send(shareNotFound)
        await watched.record()
        return managedShareDto(req, share, canView)
      }
    )

    r.post(
      '/artifacts/:artifactId/shares/:shareId/reset',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Reset a link',
          description:
            'Gives a link a new address at once, for one that leaked: the old address answers 410 `ARTIFACT_SHARE_REVOKED` from then on, and the link keeps its kind, revision, audience and whether it is on. Whoever may share, and organization owners, may reset, including an organization owner who cannot view the artifact, who then gets no address back. 403 `ARTIFACT_SHARE_FORBIDDEN` for anyone else who can view the artifact; 404 when the caller cannot view it or the link does not exist; 409 `ARTIFACT_SHARE_LEGACY` for a link made before one link per kind, whose address was never stored: turn it off instead.',
          operationId: 'resetArtifactShare',
          params: ArtifactShareParams,
          response: { 200: ArtifactShareDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        const share = await deps.artifactShares.get(orgOf(req), artifact.id, req.params.shareId)
        if (!share) {
          const manages = canView || can(ArtifactPermission.ModerateLink, artifact, viewer)
          return reply.code(404).send(manages ? shareNotFound : notFound)
        }
        if (!can(ArtifactPermission.ModerateLink, artifact, viewer)) return refuse(reply, canView)
        const reset = await deps.artifactShares.reset(orgOf(req), artifact.id, share.id)
        if (reset === null) return reply.code(404).send(shareNotFound)
        if (reset === 'legacy') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_SHARE_LEGACY',
            message: 'this link was made before links could be shown again; turn it off instead'
          })
        }
        await audit.linkReset(auditActor(req), artifact)
        return managedShareDto(req, reset, canView)
      }
    )

    r.delete(
      '/artifacts/:artifactId/shares/:shareId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Turn a link off',
          description:
            'Turns a link off so subsequent reads return 410 `ARTIFACT_SHARE_REVOKED`. Turning it on again via `createArtifactShare` restores the same address (except legacy links, which remain off). Available to the artifact’s owner and organization owners (including an organization owner who cannot view the artifact); turning the `latest` link off sets general access to Restricted when the link granted it. Turning off an already-off link succeeds idempotently. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other callers who can view the artifact, or 404 when the caller cannot view it or the link does not exist.',
          operationId: 'revokeArtifactShare',
          params: ArtifactShareParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        const share = await deps.artifactShares.get(orgOf(req), artifact.id, req.params.shareId)
        // Someone who can neither view nor manage the artifact learns nothing about it, not even that a share is missing.
        if (!share) {
          const manages = canView || can(ArtifactPermission.ModerateLink, artifact, viewer)
          return reply.code(404).send(manages ? shareNotFound : notFound)
        }
        if (!can(ArtifactPermission.ModerateLink, artifact, viewer)) return refuse(reply, canView)
        const watched = watchSharing(req)
        const revoked = await deps.artifactShares.revoke(orgOf(req), artifact.id, share.id, watched.observe)
        if (!revoked) return reply.code(404).send(shareNotFound)
        await watched.record()
        return reply.code(204).send(null)
      }
    )

    r.post(
      '/artifacts/:artifactId/move',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Move an artifact into a folder or out of one',
          description:
            'Moves the artifact into `folderId` (or back to its owner’s top level when `folderId` is null) and returns who loses access: any People with access entry, general access tier, or folder owner from a folder the artifact leaves that is not still granted at least the same role on the artifact or destination. A real move clears the item’s General access override and standalone links, inheriting the destination’s effective tier, role and scope, or becoming Restricted at root. A same-parent move changes nothing. Direct named entries and ownership remain unchanged. Moving requires edit permission on both ends — the caller must be able to move the artifact (owner or editor, including via a parent folder) and edit the destination. Pass `dryRun: true` to check permissions and preview `losesAccess` without moving. Notes stay in the Notes or Meeting Notes folder they are filed into and cannot be moved. Returns the `getArtifact` body after the move while the caller can still view the artifact. Returns 403 `ARTIFACT_MOVE_FORBIDDEN` with `details.reason` (`item` or `destination`), 404 when the caller cannot view the artifact or destination folder, or 409 `ARTIFACT_NOTES_NOT_MOVABLE`.',
          operationId: 'moveArtifact',
          params: ArtifactParams,
          body: MoveArtifactBody,
          response: { 200: ArtifactMoveDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, canView } = found
        if (!canView) return reply.code(404).send(notFound)
        if (artifact.notesSource != null) {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_NOTES_NOT_MOVABLE',
            message: 'notes stay in their notes folder'
          })
        }
        const destination = await moveDestination(req, req.body.folderId)
        if (!destination) return reply.code(404).send(folderNotFound)
        const to = destination.folder
        const viewer = await viewerOf(req, to ? [artifact, to] : [artifact])
        const refusal = moveRefusal(sharingOf(artifact), to && sharingOf(to), viewer)
        if (refusal) return refuseMove(reply, true, refusal, 'artifact')
        const losesAccess = await lostGrantsDto(
          req,
          lostAccess(artifact, artifact.folders, to ? [to, ...to.folders] : [])
        )
        if (req.body.dryRun) return { dryRun: true, losesAccess, artifact: null }
        const watched = watchSharing(req)
        const moved = await deps.repos.artifact.moveToFolder(orgOf(req), artifact.id, to?.id ?? null, watched.observe)
        if (moved === null) return reply.code(404).send(notFound)
        if (moved === 'folder-gone') return reply.code(404).send(folderNotFound)
        await watched.record()
        const after = await viewerOf(req, [moved])
        return {
          dryRun: false,
          losesAccess,
          artifact: can(ArtifactPermission.View, moved, after) ? await artifactBody(req, moved, after) : null
        }
      }
    )

    r.post(
      '/artifact-folders',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Create a folder',
          description:
            'Creates a folder owned by the caller at their top level or inside `parentId` (which requires edit access on that parent folder). A folder has its own owner, People with access list, and general access, starting as Restricted to its owner; a nested folder inherits its parent’s effective General access and conversation scope. Only its owner may override that choice, including Restricted. Named grants and ownership follow their existing rules. A root folder created here has no conversation. Folders can be nested up to 20 levels deep. Returns the `getArtifactFolder` body. Returns 403 `ARTIFACT_FOLDER_ADD_FORBIDDEN` when the caller can only view `parentId`, 404 when `parentId` does not exist or cannot be viewed, or 409 `ARTIFACT_FOLDER_TOO_DEEP`.',
          operationId: 'createArtifactFolder',
          body: CreateArtifactFolderBody,
          response: { 201: ArtifactFolderDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const parentId = req.body.parentId ?? null
        if (parentId !== null) {
          const parent = await managedFolder(req, parentId)
          if (!parent?.canView) return reply.code(404).send(folderNotFound)
          if (!can(ArtifactPermission.AddTo, parent.folder, parent.viewer)) {
            return refuse(reply, true, 'ARTIFACT_FOLDER_ADD_FORBIDDEN', 'folder')
          }
        }
        const created = await deps.repos.artifactFolder.create({
          orgId: orgOf(req),
          name: req.body.name,
          ownerIdentity: `user:${ctxOf(req).userId}`,
          parentId,
          externalProvider: null,
          externalScopeId: null
        })
        if (created === 'parent-gone') return reply.code(404).send(folderNotFound)
        if (created === 'too-deep') return reply.code(409).send(tooDeep)
        const viewer = await viewerOf(req, [created])
        return reply.code(201).send(await folderBody(req, created, viewer))
      }
    )

    r.get(
      '/artifact-folders',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List folders',
          description:
            'Lists folders the caller can view, ordered by name. `parentId` filters to folders directly inside that folder (requires view access, otherwise 404), and `parentId=root` filters to top-level folders. `place` selects one view of the Artifacts page as in `listArtifacts`: `all` lists the caller’s own top-level folders together with everything in `shared`; `mine` lists folders the caller owns; `shared` lists folders the caller does not own but can access through People with access, Anyone in the conversation, or organization-wide general access (matching the shared folder itself, not its subfolders); `org` lists folders with organization-wide general access, including the caller’s own. Top-level items under My artifacts correspond to `place=mine&parentId=root` here paired with `place=mine&folderId=root` in `listArtifacts`. Pass `nextCursor` back as `cursor` for additional pages.',
          operationId: 'listArtifactFolders',
          querystring: ArtifactFolderListQuery,
          response: { 200: ArtifactFolderPageDto, 400: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const cursor = req.query.cursor ? decodeFolderCursor(req.query.cursor) : undefined
        if (cursor === null) return reply.code(400).send(invalidCursor)
        const { limit, place, parentId } = req.query
        if (parentId !== undefined && parentId !== 'root' && !(await managedFolder(req, parentId))?.canView) {
          return reply.code(404).send(folderNotFound)
        }
        const viewer = await orgViewerOf(req)
        const rows = await deps.repos.artifactFolder.list(
          viewer,
          {
            ...(place ? { place } : {}),
            ...(parentId !== undefined ? { parentId: parentId === 'root' ? null : parentId } : {})
          },
          { limit: limit + 1, ...(cursor ? { cursor } : {}) }
        )
        const page = rows.slice(0, limit)
        const members: Members = new Map()
        const agents: EditLookups['agents'] = new Map()
        const folders = await Promise.all(page.map((folder) => folderBody(req, folder, viewer, members, agents)))
        const last = page.at(-1)
        return { folders, nextCursor: rows.length > limit && last ? encodeFolderCursor(last) : null }
      }
    )

    r.get(
      '/artifact-folders/:folderId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get a folder',
          description:
            'Returns a folder’s name, owner, the caller’s `role`, sharing details (in the same shape as `getArtifact`), `permissions` (`addTo`, rename, share, move, transfer ownership, change editor sharing, delete), and `path` (the ancestor folders the caller can view, top-down). Requires a role on the folder (direct or inherited from an ancestor folder); returns 404 otherwise.',
          operationId: 'getArtifactFolder',
          params: ArtifactFolderParams,
          response: { 200: ArtifactFolderDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolder(req, req.params.folderId)
        if (!found?.canView) return reply.code(404).send(folderNotFound)
        return await folderBody(req, found.folder, found.viewer)
      }
    )

    r.patch(
      '/artifact-folders/:folderId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Rename a folder',
          description:
            'Sets the folder’s name, for its owner and editors, including editors through a folder above. Returns `getArtifactFolder`’s body. 403 `ARTIFACT_FOLDER_UPDATE_FORBIDDEN` for a viewer; 404 when the caller cannot view the folder.',
          operationId: 'renameArtifactFolder',
          params: ArtifactFolderParams,
          body: RenameArtifactFolderBody,
          response: { 200: ArtifactFolderDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolder(req, req.params.folderId)
        if (!found) return reply.code(404).send(folderNotFound)
        if (!can(ArtifactPermission.Rename, found.folder, found.viewer)) {
          return refuse(reply, found.canView, 'ARTIFACT_FOLDER_UPDATE_FORBIDDEN', 'folder')
        }
        const renamed = await deps.repos.artifactFolder.rename(orgOf(req), found.folder.id, req.body.name)
        if (!renamed) return reply.code(404).send(folderNotFound)
        return await folderBody(req, renamed, found.viewer)
      }
    )

    r.post(
      '/artifact-folders/:folderId/move',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Move a folder',
          description:
            'Moves the folder and its contents into `parentId` (or back to its owner’s top level when `parentId` is null) and returns who loses access, as in `moveArtifact`: grants from ancestor folders being left that are not preserved on the folder or at the destination. A real move resets this folder’s General access to inherit the destination or Restricted at root; descendants without overrides follow it, while explicit descendant settings stay. A same-parent move changes nothing. Requires edit permission on both ends (owner or editor of the folder and editor of the destination). Pass `dryRun: true` to check permissions and preview `losesAccess` without moving. Returns the `getArtifactFolder` body after the move while the caller can still view the folder. Returns 403 `ARTIFACT_MOVE_FORBIDDEN` with `details.reason` (`item` or `destination`), 404 when the caller cannot view the folder or destination, or 409 `ARTIFACT_FOLDER_CYCLE` (moving into itself or a subfolder) or `ARTIFACT_FOLDER_TOO_DEEP` (exceeding 20 levels).',
          operationId: 'moveArtifactFolder',
          params: ArtifactFolderParams,
          body: MoveArtifactFolderBody,
          response: { 200: ArtifactFolderMoveDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolder(req, req.params.folderId)
        if (!found?.canView) return reply.code(404).send(folderNotFound)
        const { folder } = found
        const destination = await moveDestination(req, req.body.parentId)
        if (!destination) return reply.code(404).send(folderNotFound)
        const to = destination.folder
        const viewer = await viewerOf(req, to ? [folder, to] : [folder])
        const refusal = moveRefusal(sharingOf(folder), to && sharingOf(to), viewer)
        if (refusal) return refuseMove(reply, true, refusal, 'folder')
        // Checked here too so a dry run answers it; the repository checks again under the tree lock.
        const checked = await deps.repos.artifactFolder.move(orgOf(req), folder.id, to?.id ?? null, true)
        if (checked === null || typeof checked === 'string') return moveFailure(reply, checked)
        const losesAccess = await lostGrantsDto(req, lostAccess(folder, folder.folders, to ? [to, ...to.folders] : []))
        if (req.body.dryRun) return { dryRun: true, losesAccess, folder: null }
        const watched = watchSharing(req)
        const moved = await deps.repos.artifactFolder.move(
          orgOf(req),
          folder.id,
          to?.id ?? null,
          false,
          watched.observe
        )
        if (moved === null || typeof moved === 'string') return moveFailure(reply, moved)
        await watched.record()
        const after = await viewerOf(req, [moved])
        return {
          dryRun: false,
          losesAccess,
          folder: can(ArtifactPermission.View, moved, after) ? await folderBody(req, moved, after) : null
        }
      }
    )

    r.delete(
      '/artifact-folders/:folderId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Delete a folder',
          description:
            'Permanently deletes the folder immediately. Nothing inside is deleted: each artifact and subfolder directly in it moves back to its own owner’s top level, preserving ownership and direct named grants, resetting General access to Restricted and revoking standalone links. Allowed for the folder’s owner and organization owners (who can delete it for moderation even without viewing it). Returns 403 `ARTIFACT_FOLDER_DELETE_FORBIDDEN` for other callers who can view it, or 404 when the caller cannot view it.',
          operationId: 'deleteArtifactFolder',
          params: ArtifactFolderParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolder(req, req.params.folderId)
        if (!found) return reply.code(404).send(folderNotFound)
        if (!can(ArtifactPermission.Delete, found.folder, found.viewer)) {
          return refuse(reply, found.canView, 'ARTIFACT_FOLDER_DELETE_FORBIDDEN', 'folder')
        }
        if (!(await deps.repos.artifactFolder.delete(orgOf(req), found.folder.id))) {
          return reply.code(404).send(folderNotFound)
        }
        await audit.deleted(auditActor(req), found.folder, await audit.describe(found.folder))
        return reply.code(204).send(null)
      }
    )

    r.put(
      '/artifact-folders/:folderId/access',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Add a person or group to a folder, or change their role',
          description:
            'Adds or updates a People with access entry on a folder (as `setArtifactAccess` does for an artifact); everything inside the folder and its subfolders inherits the entry’s role. Uses the same principals, permissions, and errors; returns the `getArtifactFolder` body, or 204 if the caller can no longer view the folder.',
          operationId: 'setArtifactFolderAccess',
          params: ArtifactFolderParams,
          body: SetArtifactAccessBody,
          response: {
            200: ArtifactFolderDto,
            204: z.null(),
            400: ErrorDto,
            403: ErrorDto,
            404: ErrorDto,
            409: ErrorDto
          }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return folderSharing.setAccess(req, reply, req.params.folderId, req.body)
      }
    )

    r.delete(
      '/artifact-folders/:folderId/access',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Remove a person or group from a folder',
          description:
            'Removes a People with access entry from a folder (as `removeArtifactAccess` does for an artifact); items inside lose the access granted by that entry unless another grant still applies. Uses the same permissions and errors; returns the `getArtifactFolder` body, or 204 if the caller can no longer view the folder.',
          operationId: 'removeArtifactFolderAccess',
          params: ArtifactFolderParams,
          querystring: RemoveArtifactAccessQuery,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return folderSharing.removeAccess(req, reply, req.params.folderId, req.query.key)
      }
    )

    r.put(
      '/artifact-folders/:folderId/general-access',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Set a folder’s general access',
          description:
            'Sets a folder’s general access (as `setArtifactGeneralAccess` does for an artifact), inherited by descendants without an explicit override; an explicit Restricted setting blocks ancestor General access. Setting `link` (Anyone with the link) turns on the folder’s public link at its previous address, allowing anyone to open the folder and descendants inheriting its General access without signing in; leaving `link` turns that link off. Use `listArtifactFolderShares` to read the link address. Returns 409 `ARTIFACT_NO_CONVERSATION` for `conversation` on a folder not tied to a conversation. Uses the same permissions and errors; returns the `getArtifactFolder` body, or 204 if the caller can no longer view the folder.',
          operationId: 'setArtifactFolderGeneralAccess',
          params: ArtifactFolderParams,
          body: SetArtifactGeneralAccessBody,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return folderSharing.setGeneralAccess(req, reply, req.params.folderId, req.body)
      }
    )

    r.put(
      '/artifact-folders/:folderId/editors-can-share',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Editors can share a folder (always off)',
          description:
            'Kept for older clients (as `setArtifactEditorsCanShare` is for artifacts). Only the owner can share, so editor sharing is always off: `enabled: false` returns the `getArtifactFolder` body without making changes, and `enabled: true` returns 409 `ARTIFACT_EDITORS_CANNOT_SHARE`.',
          deprecated: true,
          operationId: 'setArtifactFolderEditorsCanShare',
          params: ArtifactFolderParams,
          body: SetArtifactEditorsCanShareBody,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return folderSharing.setEditorsCanShare(req, reply, req.params.folderId, req.body.enabled)
      }
    )

    r.post(
      '/artifact-folders/:folderId/transfer',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Transfer a folder’s ownership',
          description:
            'Transfers ownership of a folder (as `transferArtifactOwnership` does for an artifact): `userId`, a member already on the folder’s access list, becomes the owner immediately and the previous owner remains as an editor. Items inside the folder keep their own owners. Uses the same permissions and errors; returns the `getArtifactFolder` body, or 204 if the caller can no longer view the folder.',
          operationId: 'transferArtifactFolderOwnership',
          params: ArtifactFolderParams,
          body: TransferArtifactOwnershipBody,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        return folderSharing.transfer(req, reply, req.params.folderId, req.body.userId)
      }
    )

    r.delete(
      '/artifacts/:artifactId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Delete an artifact',
          description:
            'Deletes the artifact, every revision and every share link, at once and for good: it leaves every list, its reads answer 404, and its share links answer 404 `ARTIFACT_SHARE_NOT_FOUND`. A publish still uploading to it is refused when it completes. The stored files are deleted right after, and once more when upload links signed before the deletion have expired. The artifact’s owner and organization owners may delete, including an organization owner who cannot view it. 403 `ARTIFACT_DELETE_FORBIDDEN` for anyone else who can view the artifact; 404 when the caller cannot view it or it does not exist.',
          operationId: 'deleteArtifact',
          params: ArtifactParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        const artifacts = deps.artifacts
        if (!artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        if (!can(ArtifactPermission.Delete, artifact, viewer)) {
          return canView
            ? reply.code(403).send({
                error: 'Forbidden',
                statusCode: 403,
                code: 'ARTIFACT_DELETE_FORBIDDEN',
                message: 'only the artifact’s owner or an organization owner can delete it'
              })
            : reply.code(404).send(notFound)
        }
        // Read first: the revision that names its size and type goes with it.
        const described = await audit.describe(artifact)
        if (!(await artifacts.deleteArtifact(orgOf(req), artifact.id))) return reply.code(404).send(notFound)
        await audit.deleted(auditActor(req), artifact, described)
        return reply.code(204).send(null)
      }
    )

    /** A folder address as its managers see it; `link` only for a caller who can view the folder (§6.3). */
    const folderShareDto = async (
      req: FastifyRequest,
      share: ArtifactFolderShareRecord,
      canView: boolean,
      members: Members = new Map()
    ) => {
      const link = canView ? await deps.artifactShares.linkOf(share) : null
      return {
        id: share.id,
        folderId: share.folderId,
        audience: share.audience,
        live: share.revokedAt === null,
        displayTail: share.displayTail,
        enabledBy: await personOf(req, share.enabledByIdentity, members),
        createdBy: await personOf(req, share.createdByIdentity, members),
        createdAt: share.createdAt.toISOString(),
        updatedAt: share.updatedAt.toISOString(),
        revokedAt: share.revokedAt?.toISOString() ?? null,
        token: link?.token ?? null,
        linkPath: link?.linkPath ?? null,
        link: link?.link ?? null
      }
    }

    /** A folder and its address for a caller who can view or moderate it; null once it replied. */
    const managedFolderLink = async (req: FastifyRequest, reply: FastifyReply, folderId: string, shareId: string) => {
      const found = await managedFolder(req, folderId)
      const manages = !!found && (found.canView || can(ArtifactPermission.ModerateLink, found.folder, found.viewer))
      if (!found || !manages) {
        void reply.code(404).send(folderNotFound)
        return null
      }
      const share = await deps.artifactShares.getFolderLink(orgOf(req), found.folder.id, shareId)
      if (!share) {
        void reply.code(404).send(shareNotFound)
        return null
      }
      if (!can(ArtifactPermission.ModerateLink, found.folder, found.viewer)) {
        void refuse(reply, found.canView, undefined, 'folder')
        return null
      }
      return { ...found, share }
    }

    r.get(
      '/artifact-folders/:folderId/shares',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Get a folder’s public address',
          description:
            'Returns the folder’s public link (live or off), or an empty list if it has never had one. The link is enabled by setting general access to Anyone with the link via `setArtifactFolderGeneralAccess` and opens `/share/folders/<token>` with the folder’s contents. Callers who can view the folder also receive the link address (`token`, `linkPath`, `link`); the folder’s owner and organization owners (who can turn off or reset the link without viewing the folder) receive the metadata without the address. Returns 404 for anyone else.',
          operationId: 'listArtifactFolderShares',
          params: ArtifactFolderParams,
          response: { 200: ArtifactFolderShareListDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolder(req, req.params.folderId)
        if (!found || (!found.canView && !can(ArtifactPermission.ModerateLink, found.folder, found.viewer))) {
          return reply.code(404).send(folderNotFound)
        }
        const share = await deps.artifactShares.folderLink(orgOf(req), found.folder.id)
        return { shares: share ? [await folderShareDto(req, share, found.canView)] : [] }
      }
    )

    r.post(
      '/artifact-folders/:folderId/shares/:shareId/reset',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Reset a folder’s public address',
          description:
            'Immediately issues a new token for the folder’s public link (for example, if a link leaked): the old address returns 410 `ARTIFACT_SHARE_REVOKED`, and the link stays on or off as before. Available to the folder’s owner and organization owners (including an organization owner who cannot view the folder, in which case no address is returned). Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other callers who can view the folder, or 404 when the caller cannot view it or the link does not exist.',
          operationId: 'resetArtifactFolderShare',
          params: ArtifactFolderShareParams,
          response: { 200: ArtifactFolderShareDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolderLink(req, reply, req.params.folderId, req.params.shareId)
        if (!found) return reply
        const reset = await deps.artifactShares.resetFolder(orgOf(req), found.folder.id, found.share.id)
        if (!reset) return reply.code(404).send(shareNotFound)
        await audit.linkReset(auditActor(req), found.folder)
        return folderShareDto(req, reset, found.canView)
      }
    )

    r.delete(
      '/artifact-folders/:folderId/shares/:shareId',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Turn a folder’s public address off',
          description:
            'Turns the folder’s public link off so subsequent reads return 410 `ARTIFACT_SHARE_REVOKED` and the folder’s general access changes from Anyone with the link to Restricted. Choosing Anyone with the link again restores the same address. Available to the folder’s owner and organization owners (including an organization owner who cannot view the folder). Turning off an already-off link succeeds idempotently. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other callers who can view the folder, or 404 when the caller cannot view it or the link does not exist.',
          operationId: 'revokeArtifactFolderShare',
          params: ArtifactFolderShareParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (denyViewerWrite(req, reply)) return
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolderLink(req, reply, req.params.folderId, req.params.shareId)
        if (!found) return reply
        const watched = watchSharing(req)
        const revoked = await deps.artifactShares.revokeFolder(
          orgOf(req),
          found.folder.id,
          found.share.id,
          watched.observe
        )
        if (!revoked) return reply.code(404).send(shareNotFound)
        await watched.record()
        return reply.code(204).send(null)
      }
    )

    r.get(
      '/artifact-folder-shares',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'List the organization’s public folders',
          description:
            'For organization owners (alongside `listOrgArtifactShares`): lists every folder whose general access is Anyone with the link, newest first, with the folder’s id, name, and owner, including folders the caller cannot view. Never includes folder contents or link addresses (`token`, `linkPath`, and `link` are null); `folder.viewerCanView` indicates whether the caller can open the folder. Turn a link off via `revokeArtifactFolderShare` or reset it via `resetArtifactFolderShare` without opening the folder. Returns 403 `ARTIFACT_MODERATION_FORBIDDEN` for non-owners. Pass `nextCursor` back as `cursor` for older entries.',
          operationId: 'listOrgArtifactFolderShares',
          querystring: OrgArtifactFolderShareListQuery,
          response: { 200: OrgArtifactFolderSharePageDto, 400: ErrorDto, 403: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        if (ctxOf(req).role !== 'owner') {
          return reply.code(403).send({
            error: 'Forbidden',
            statusCode: 403,
            code: 'ARTIFACT_MODERATION_FORBIDDEN',
            message: 'only an organization owner can list the organization’s public folders'
          })
        }
        const decoded = req.query.cursor ? decodeArtifactCursor(req.query.cursor) : undefined
        if (decoded === null) return reply.code(400).send(invalidCursor)
        const limit = req.query.limit
        const rows = await deps.artifactShares.listActiveFoldersInOrg(orgOf(req), {
          limit: limit + 1,
          ...(decoded ? { cursor: { createdAt: decoded.updatedAt, id: decoded.id } } : {})
        })
        const page = rows.slice(0, limit)
        const viewer = await viewerOf(
          req,
          page.map((row) => row.folder)
        )
        const members: Members = new Map()
        const shares = await Promise.all(
          page.map(async ({ share, folder }) => ({
            ...(await folderShareDto(req, share, false, members)),
            folder: {
              id: folder.id,
              name: folder.name,
              owner: folder.ownerIdentity ? await personOf(req, folder.ownerIdentity, members) : null,
              viewerCanView: can(ArtifactPermission.View, folder, viewer)
            }
          }))
        )
        const last = page.at(-1)
        return {
          shares,
          nextCursor:
            rows.length > limit && last
              ? encodeArtifactCursor({ updatedAt: last.share.createdAt, id: last.share.id })
              : null
        }
      }
    )
  }
}
