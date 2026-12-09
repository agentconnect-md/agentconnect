// Artifact and folder reads, the Artifacts page, sharing, moves, deletion and forks (artifacts.md §6.3, §8.1, §8.3, §11.5, §11.7, §15): what the caller may not act on reads as 404.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ZodTypeProvider } from '../plugins/zod.js'
import type { HttpDeps } from '../deps.js'
import { orgOf, ctxOf } from '../rbac.js'
import { isArtifactOwner, type ArtifactViewer } from '../../authorization/artifact-policy.js'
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
  type GeneralAccessChange,
  type SharingState
} from '../../authorization/artifact-roles.js'
import {
  artifactAccessSubjects,
  derivedAudience,
  isChatIdentity,
  lostAccess,
  sharingOf,
  visibleFoldersAbove,
  type LostGrant,
  type SharedObjectRecord
} from '../../artifacts/sharing.js'
import { canView, canViewSession } from '../../authorization/policy.js'
import { AgentId, DaemonId, SessionId } from '../../domain/ids.js'
import { NoConnection } from '../../orchestrator/outbound.js'
import { NOTES_SOURCE_MEDIA_FEATURE, NOTES_SOURCE_READS_FEATURE } from '@agentconnect.md/protocol'
import { assembleNotesMedia, NotesMediaRefusal, notesMediaHeaders } from '../notes-media.js'
import { artifactEditAction, sessionToReturnTo } from '../../artifacts/edit.js'
import { artifactKind } from '../../artifacts/kind.js'
import { setFolderGeneralAccess, setGeneralAccess } from '../../artifacts/general-access.js'
import { ArtifactRefusal } from '../../artifacts/service.js'
import { signFiles } from '../../artifacts/sign-files.js'
import type { ArtifactLink } from '../../artifacts/shares.js'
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
  SessionMetaRecord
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
    by?: string
  ): Promise<R | null>
  transfer(
    orgId: string,
    id: string,
    from: string | null,
    to: string
  ): Promise<{ state: 'transferred'; object: R } | { state: 'changed' | 'not-on-list' | 'not-a-member' } | null>
  generalAccess(
    req: FastifyRequest,
    object: R,
    change: GeneralAccessChange
  ): Promise<{ state: 'no-conversation' | 'gone' } | { state: 'set'; object: R }>
  answer(req: FastifyRequest, reply: FastifyReply, object: R): Promise<FastifyReply>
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

    /** The notes' own source and the daemon serving it, for a viewer of the notes; sharing notes shares their source too (notes.md §7.3). */
    const notesSourceReach = async (
      req: FastifyRequest,
      artifactId: string,
      feature: string
    ): Promise<
      | { source: NonNullable<ArtifactRecord['notesSource']>; daemonId: string }
      | { status: 404 | 503; body: z.infer<typeof ErrorDto> }
    > => {
      const source = (await visible(req, artifactId))?.artifact.notesSource
      if (!source) return { status: 404, body: notFound }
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

    /** An artifact's or a folder's sharing as the share dialog reads it (artifacts.md §6.4). */
    const sharingDto = async (
      req: FastifyRequest,
      artifact: SharedObjectRecord,
      owner: Awaited<ReturnType<typeof personOf>> | null,
      members: Members,
      agents: EditLookups['agents']
    ) => ({
      owner,
      // D42: the organization tier is always on the Artifacts page; older clients still read `listed`.
      generalAccess: {
        tier: artifact.generalAccess,
        role: artifact.generalAccessRole,
        listed: artifact.generalAccess === 'organization'
      },
      // D42: editors never share; older clients still read the field.
      editorsCanShare: false,
      conversation:
        artifact.externalProvider !== null && artifact.externalScopeId !== null
          ? { provider: artifact.externalProvider, scopeId: artifact.externalScopeId }
          : null,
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
        sharing: await sharingDto(req, artifact, owner, members, agents),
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
          // Notes stay in the Notes folder they are filed into (notes.md D12).
          move: artifact.notesSource == null && can(ArtifactPermission.Move, artifact, viewer),
          // Notes change only through their notes run (notes.md §5).
          restore: artifact.notesSource == null && can(ArtifactPermission.Update, artifact, viewer)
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
        agent: !agent ? 'deleted' : canView(agent, ctxOf(req)) ? 'usable' : 'unavailable'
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
        notesSource: artifact.notesSource
          ? {
              agentId: artifact.notesSource.agentId,
              integrationId: artifact.notesSource.integrationId,
              kind: artifact.notesSource.kind
            }
          : null,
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
        owner,
        viewerIsOwner: isArtifactOwner(folder, viewer.identitySet),
        role: artifactRoleOf(sharingOf(folder), viewer),
        sharing: await sharingDto(req, folder, owner, members, agents),
        kind: folder.kind === 'notes' ? ('notes' as const) : null,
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
      changeSharing: (orgId, id, change, by) => deps.repos.artifact.changeSharing(orgId, id, change, by),
      transfer: async (orgId, id, from, to) => {
        const result = await deps.repos.artifact.transferOwnership(orgId, id, from, to)
        return result?.state === 'transferred' ? { state: 'transferred', object: result.artifact } : result
      },
      generalAccess: async (req, artifact, change) => {
        const result = await setGeneralAccess(
          { artifacts: deps.repos.artifact, shares: deps.artifactShares },
          orgOf(req),
          artifact,
          change,
          `user:${ctxOf(req).userId}`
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
      changeSharing: (orgId, id, change, by) => deps.repos.artifactFolder.changeSharing(orgId, id, change, by),
      transfer: async (orgId, id, from, to) => {
        const result = await deps.repos.artifactFolder.transferOwnership(orgId, id, from, to)
        return result?.state === 'transferred' ? { state: 'transferred', object: result.folder } : result
      },
      generalAccess: async (req, folder, change) => {
        const result = await setFolderGeneralAccess(
          { folders: deps.repos.artifactFolder, shares: deps.artifactShares },
          orgOf(req),
          folder,
          change,
          `user:${ctxOf(req).userId}`
        )
        return result.state === 'set' ? { state: 'set', object: result.folder } : result
      },
      answer: folderAnswer
    }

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
        const changed = await s.changeSharing(
          orgOf(req),
          object.id,
          (state) =>
            // An agent's editors entry removed meanwhile is not brought back.
            principal.kind === 'agentEditors' && !state.entries.some((entry) => principalKey(entry.principal) === key)
              ? state
              : { ...state, entries: withEntryRole(state.entries, { principal, role }) },
          `user:${ctxOf(req).userId}`
        )
        if (!changed) return reply.code(404).send(s.notFound)
        return s.answer(req, reply, changed)
      },
      removeAccess: async (req: FastifyRequest, reply: FastifyReply, id: string, key: string) => {
        const found = await s.load(req, id)
        if (!found) return reply.code(404).send(s.notFound)
        const { object, viewer, canView } = found
        if (!can(ArtifactPermission.Share, object, viewer)) return refuse(reply, canView, undefined, s.noun)
        const changed = await s.changeSharing(orgOf(req), object.id, (state) => ({
          ...state,
          entries: withoutEntry(state.entries, key)
        }))
        if (!changed) return reply.code(404).send(s.notFound)
        return s.answer(req, reply, changed)
      },
      setGeneralAccess: async (req: FastifyRequest, reply: FastifyReply, id: string, change: GeneralAccessChange) => {
        const found = await s.load(req, id)
        if (!found) return reply.code(404).send(s.notFound)
        const { object, viewer, canView } = found
        if (!can(ArtifactPermission.Share, object, viewer)) return refuse(reply, canView, undefined, s.noun)
        const result = await s.generalAccess(req, object, change)
        if (result.state === 'no-conversation') {
          return reply.code(409).send({
            error: 'Conflict',
            statusCode: 409,
            code: 'ARTIFACT_NO_CONVERSATION',
            message: `this ${s.noun} was not created in a conversation`
          })
        }
        if (result.state !== 'set') return reply.code(404).send(s.notFound)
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
        const result = await s.transfer(orgOf(req), object.id, object.ownerIdentity, to)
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
            'The notes the caller can view, most recently written first: one row per source conversation and agent, with the agent, the integration of the bot whose archive holds the conversation, the conversation id, whether it is a group or a direct conversation, the latest revision and when it was written. Notes are artifacts and are read and shared as one; they never appear in `listArtifacts`. Filter: `kind`. Pass a page’s `nextCursor` back as `cursor` for older notes.',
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
        const viewer = await orgViewerOf(req)
        const rows = await deps.repos.artifact.listVisible(
          viewer,
          { limit: limit + 1, ...(cursor ? { cursor } : {}) },
          { notes: kind ? { kind } : {} }
        )
        const page = rows.slice(0, limit)
        const latest = new Map(
          (await deps.repos.artifact.latestRevisions(orgOf(req), page)).map((rev) => [rev.artifactId, rev])
        )
        const notes = page.flatMap((artifact) => {
          const source = artifact.notesSource
          if (!source) return []
          const { integrationId, conversationId, kind, agentId } = source
          const writtenAt = (latest.get(artifact.id)?.createdAt ?? artifact.updatedAt).toISOString()
          const entry = { artifactId: artifact.id, title: artifact.title, agentId, integrationId, conversationId }
          return [{ ...entry, kind, latestRevision: artifact.latestRevision, writtenAt }]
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
            'Returns one page of the archived conversation the notes were written from, newest first, for any caller who can view the notes (as `getArtifact` determines), read live through the daemon holding the bot’s connection and stored nowhere. Each message includes its sender, whether the sender is a member, an outside contact, or a bot, and its kind; only text messages carry text. `gap` is a span the archive reports it did not keep. Pass `nextCursor` back as `cursor` for older messages. Returns 404 for anyone else or for an artifact that is not notes, and 503 with `code: NOTES_SOURCE_UNAVAILABLE` when the conversation cannot be read right now (`details.reason` says why).',
          operationId: 'listNotesSourceMessages',
          params: ArtifactParams,
          querystring: NotesSourceQuery,
          response: { 200: NotesSourcePageDto, 404: ErrorDto, 409: ErrorDto, 503: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const reach = await notesSourceReach(req, req.params.artifactId, NOTES_SOURCE_READS_FEATURE)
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
        const reach = await notesSourceReach(req, req.params.artifactId, NOTES_SOURCE_MEDIA_FEATURE)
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
            'Every artifact the caller can view, most recently updated first, each with `listSessionArtifacts`’s fields plus its `kind`, whether it has an active share and an active `public` one, and whether its originating session still exists and is visible to the caller. Another member’s Restricted artifact is never listed, even to an organization owner. `place` keeps one place of the Artifacts page (artifacts.md §11.5): `mine` is what the caller owns, with an organization owner also holding artifacts that have no owner; `shared` is what they do not own but have a role on through People with access (an entry naming them, the whole organization, a conversation they are in or an agent’s editors they belong to) through Anyone in the conversation for a conversation they are in, or through general access the organization, and not what only a link opens; `org` is what has general access the organization, theirs included. `scope=mine` remains for older clients as `place=mine`. Further filters: `agentId` keeps artifacts with a ready revision that agent produced; `type` keeps those whose latest entry opens as `page` (HTML), `document` (Markdown), `image`, `pdf`, `code` (any text, JSON, XML or source) or `other`; `publiclyShared=true` keeps those with an active `public` share; `folderId` keeps those directly in that folder, notes included (without it notes are never listed), which the caller must be able to view (else 404), and `root` those at their owner’s top level, so `place=mine&folderId=root` is My artifacts at the top level, beside `listArtifactFolders`’s `place=mine&parentId=root` (artifacts.md §15). A `type` filter reads at most 400 artifacts per request, so its page may be shorter than `limit`, or empty, and still carry a `nextCursor`. Pass a page’s `nextCursor` back as `cursor` for older artifacts. The set of `kind` values may grow: a client shows one it does not know as `other`.',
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
            'Sets the title, moves the audience between `private` and `org`, or both, and answers `getArtifact`’s body. Renaming is for the owner and editors; moving the audience is for the owner, who alone shares (D42), and moves general access with it: `org` makes the organization editors, `private` makes it Restricted (artifacts.md §4.1, §6.1). Existing shares are left as they are. An audience copied from an `external` or `editors` session cannot be changed: 409 `ARTIFACT_AUDIENCE_FIXED`, and nothing is applied. 403 `ARTIFACT_UPDATE_FORBIDDEN` for anyone else who can view the artifact, for each change they may not make; 404 when the caller cannot view it; 409 `ARTIFACT_CHANGED` when its owner or audience changed while the request was decided, to be retried.',
          operationId: 'updateArtifact',
          params: ArtifactParams,
          body: UpdateArtifactBody,
          response: { 200: ArtifactDto, 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
        const changed =
          updated && audience !== undefined
            ? await deps.repos.artifact.changeSharing(orgOf(req), artifact.id, (state) =>
                sharingAfterAudienceWrite(state, audience)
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
            'An artifact’s title, owner, audience and ready revisions, newest first, each with its entry file, size and the agent that produced it. `role` is the caller’s role (`owner`, `editor`, `viewer`), and `sharing` the owner, general access, whether editors can share, the conversation Anyone in the conversation refers to, and People with access (artifacts.md §6.1, §6.4). `permissions` says what the caller may do: rename, change the list and general access (`share`), transfer ownership, switch editors’ sharing, delete, turn links off or reset them (`moderateLinks`) and restore an older revision (`restore`); `changeAudience`, `sharePublic` and `revokeShares` remain for older clients. A fork names in `forkedFrom` the artifact it was made from and the revision it was built on, with that artifact’s title only when the caller can view it. `edit` is the Open session or Fork button on the latest revision (artifacts.md §11.7): `action` is `edit` (Open session) for the owner and editors, `fork` for viewers and `none` for anyone else; `agentId` is the producing agent, or null with `reason` (`agent-deleted`, `agent-unavailable`) when the caller must pick an agent they can use; `session` is, for `edit`, the caller’s own web conversation of the newest revision they started, a task climbed to the conversation it belongs to, while they can continue it, or null to start a new one. The caller must be an organization member in the artifact’s audience; anything else, including an artifact whose first revision is not ready yet, is not found. Every artifact route answers 409 `ARTIFACTS_NOT_ENABLED` on a deployment without a transfer bucket and a content domain.',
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
        const shown = page.filter((artifact) => canViewArtifact(artifact, viewer))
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

    r.post(
      '/artifacts/:artifactId/forks',
      {
        schema: {
          tags: [Tag.Artifacts],
          summary: 'Fork an artifact revision',
          description:
            'Copies one ready revision into a new artifact owned by the caller, with general access Restricted and only the caller with access, whose `forkedFrom` names the source and revision, for the Fork button of the Artifacts page and the standalone page. The files are copied inside the bucket and checked against the manifest before revision 1 is ready, so the answer carries a fork that opens. Anyone who can view the artifact may fork it; anyone else gets 404. The fork’s producer is the source’s producing agent; when that agent was deleted or the caller cannot use it (`edit.reason` on the reads), `agentId` must name an agent the caller can use, and otherwise may only repeat the producer. Repeating `idempotencyKey` returns the same fork with 200, and finishes a copy an earlier request left. Answers `getArtifact`’s body for the fork, its console `linkPath` and the `agentId` to open a session with. 400 `ARTIFACT_FORK_AGENT_FIXED` for another agent than an available producer, `ARTIFACT_FORK_AGENT_INVALID` for an agent that does not exist or the caller cannot use; 404 when the revision is not ready or kept, and `ARTIFACT_FORK_SOURCE_GONE` when the artifact or revision was deleted before the fork was ready (the fork is removed); 409 `ARTIFACT_FORK_AGENT_REQUIRED` with `details.reason` when an agent must be picked, `ARTIFACT_ORG_LIMIT` with the limit and bytes in use, `ARTIFACT_IDEMPOTENCY_CONFLICT` for a key that made another fork; 503 `ARTIFACT_FORK_COPY_FAILED` when the copy failed, to retry with the same key.',
          operationId: 'createArtifactFork',
          params: ArtifactParams,
          body: CreateArtifactForkBody,
          response: {
            200: ArtifactForkDto,
            201: ArtifactForkDto,
            400: ErrorDto,
            404: ErrorDto,
            409: ErrorDto,
            503: ErrorDto
          }
        }
      },
      async (req, reply) => {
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
            const deleted =
              !artifact.producedByAgentId ||
              !(await deps.repos.agent.get(orgOf(req), AgentId(artifact.producedByAgentId)))
            return reply.code(409).send({
              error: 'Conflict',
              statusCode: 409,
              code: 'ARTIFACT_FORK_AGENT_REQUIRED',
              message: 'the producing agent is not available to the caller; pick an agent for the fork',
              details: { reason: deleted ? 'agent-deleted' : 'agent-unavailable' }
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
            'Publishes a ready older revision’s content again as a new latest revision of the same artifact (artifacts.md §11.4, D46). The files are copied inside the bucket and checked against the manifest before the new revision is ready, so no bytes pass through the control plane and no agent takes part. The new revision records the restored revision’s producing agent and the caller as its initiator. `baseRevision` is the latest revision the caller saw: like an agent’s update (§5.6), the restore is refused when another revision became the latest first. The owner and editors may restore; viewers get 403 `ARTIFACT_RESTORE_FORBIDDEN`, as does anyone on notes, which only their notes run revises; anyone who cannot view the artifact gets 404. Repeating `idempotencyKey` returns the same revision with 200 and finishes a copy an earlier request left. Answers `getArtifact`’s body with the new revision as `restoredRevision`. 404 when the revision is not ready or no longer kept; 409 `ARTIFACT_RESTORE_LATEST` for the latest revision itself, `ARTIFACT_STALE_BASE` with the revision that got there first in `details`, `ARTIFACT_ORG_LIMIT` with the limit and bytes in use, `ARTIFACT_IDEMPOTENCY_CONFLICT` for a key that restored something else; 503 `ARTIFACT_RESTORE_COPY_FAILED` when the copy failed, to retry with the same key.',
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
            'Adds an entry to the artifact’s People with access list with `role`, or updates an existing entry’s role. The principal is an identity (`user:<id>` for an organization member, or `<platform>:<workspace>:<uid>` for a chat identity that takes effect once linked, validated by shape only), an existing agent’s-editors entry’s role can be changed; the organization and the conversation are General access choices, not list entries (D44). Available to the owner only (editors never share, D42). Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact. Returns 400 `ARTIFACT_ACCESS_PRINCIPAL_INVALID` with `details.reason` (`owner`, `not-a-member`, `identity-shape`, `general-access-only`, `agent-editors-fixed`), 403 `ARTIFACT_SHARE_FORBIDDEN` for other viewers, or 404 when the caller cannot view the artifact.',
          operationId: 'setArtifactAccess',
          params: ArtifactParams,
          body: SetArtifactAccessBody,
          response: { 200: ArtifactDto, 204: z.null(), 400: ErrorDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            'Removes the People with access entry named by `key` (as listed under `sharing.entries` in `getArtifact`); removing an entry that is not present succeeds idempotently. The owner is not on the list and stays the owner. Available to the owner only (editors never share, D42). Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other viewers, or 404 when the caller cannot view the artifact.',
          operationId: 'removeArtifactAccess',
          params: ArtifactParams,
          querystring: RemoveArtifactAccessQuery,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            'Sets general access to `restricted`, `conversation` (anyone in the conversation the artifact was created in), `organization`, or `link` (anyone with the link), along with the role for the last three; `listed` (on the Artifacts page) applies to `organization` only. Setting `link` turns the artifact’s `latest` link on as `public` (or switches it to `public`) at its previous address; leaving `link` turns that link off, and any tier other than `organization` also turns off an org-only `latest` link created by an older client. Available to the owner only (editors never share, D42). Returns the `getArtifact` body, or 204 if the caller can no longer view the artifact. Returns 403 `ARTIFACT_SHARE_FORBIDDEN` for other viewers, 404 when the caller cannot view the artifact, or 409 `ARTIFACT_NO_CONVERSATION` for `conversation` on an artifact not created in a conversation.',
          operationId: 'setArtifactGeneralAccess',
          params: ArtifactParams,
          body: SetArtifactGeneralAccessBody,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            'Kept for older clients. Editors never change People with access or general access, and only the owner shares (artifacts.md D42), so "Editors can change permissions and share" is always off: `enabled: false` answers `getArtifact`’s body and changes nothing, `enabled: true` answers 409 `ARTIFACT_EDITORS_CANNOT_SHARE`. 404 when the caller cannot view the artifact.',
          deprecated: true,
          operationId: 'setArtifactEditorsCanShare',
          params: ArtifactParams,
          body: SetArtifactEditorsCanShareBody,
          response: { 200: ArtifactDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            'Returns the artifact’s `latest` link, which opens the newest ready revision whenever it is opened. An artifact has one, so this returns the same link every time, address included: 200 when it was already live, with the audience it has, which this never changes (switch it through `updateArtifactShare`); 201 when this request turned it on, a new link or one that was off, with the requested audience and the same address it had before. Anyone who can view the artifact may get a live link; turning one on is for the owner, who alone shares (artifacts.md §6.1, D42). Turning the link on moves general access with it: `public` is Anyone with the link, `org` the organization (§8.3). No link stays on one revision (D45): `revision` answers 410 `ARTIFACT_REVISION_LINKS_REMOVED`. 403 `ARTIFACT_SHARE_FORBIDDEN` when the caller can view the artifact but may not turn the link on with this audience; 404 when they cannot view it.',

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
        const outcome = await deps.artifactShares.turnOn({
          orgId: orgOf(req),
          artifactId: artifact.id,
          target: { kind: 'latest' },
          audience: req.body.audience,
          enabledByIdentity: `user:${ctxOf(req).userId}`,
          mayTurnOn: can(ArtifactPermission.Share, artifact, viewer)
        })
        if (outcome.state === 'gone') return reply.code(404).send(notFound)
        if (outcome.state === 'forbidden') return refuse(reply, canView)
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
            'The artifact’s `latest` link, live or off, with its kind, audience, whether it is live, the tail of its token and who last turned it on; links fixed to one revision were turned off for good and are not listed (artifacts.md D45). A caller who can view the artifact also gets the link’s address (`token`, `linkPath`, `link`), which can be copied at any time. Open to whoever can view the artifact, and to its owner and organization owners, who can turn links off and reset them without viewing the artifact and then get no address. Anyone else gets 404.',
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
            'Moves a live link between `public` and `org`; the address stays the same, and the caller becomes the one who last turned it on. For whoever may share (artifacts.md §6.1); the `latest` link moves general access with it. 403 `ARTIFACT_SHARE_FORBIDDEN` for anyone else who can view the artifact; 404 when the caller cannot view it, or the link does not exist or is off.',
          operationId: 'updateArtifactShare',
          params: ArtifactShareParams,
          body: UpdateArtifactShareBody,
          response: { 200: ArtifactShareDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managed(req, req.params.artifactId)
        if (!found) return reply.code(404).send(notFound)
        const { artifact, viewer, canView } = found
        if (!can(ArtifactPermission.Share, artifact, viewer)) return refuse(reply, canView)
        const share = await deps.artifactShares.setAudience(
          orgOf(req),
          artifact.id,
          req.params.shareId,
          req.body.audience,
          `user:${ctxOf(req).userId}`
        )
        if (!share) return reply.code(404).send(shareNotFound)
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
            'Turns a link off; the next read of the link answers 410 `ARTIFACT_SHARE_REVOKED`. Turning it on again through `createArtifactShare` brings back the same address, except for a legacy link, which stays off. Whoever may share, and organization owners, may turn a link off, including an organization owner who cannot view the artifact; turning the `latest` link off leaves general access Restricted when the link gave it (§8.3). Turning off a link that is off succeeds again. 403 `ARTIFACT_SHARE_FORBIDDEN` for anyone else who can view the artifact; 404 when the caller cannot view it or the link does not exist.',
          operationId: 'revokeArtifactShare',
          params: ArtifactShareParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
        const revoked = await deps.artifactShares.revoke(orgOf(req), artifact.id, share.id)
        if (!revoked) return reply.code(404).send(shareNotFound)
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
            'Puts the artifact in `folderId`, or with null back at its owner’s top level, and answers who loses access: each People-with-access entry, general access tier and owner of a folder the artifact leaves that nothing on the artifact or at the destination still gives with at least that role, since what it got from a folder it leaves is gone (artifacts.md §6.1 rule 11). A move needs rights at both ends: the caller may move the artifact (its owner or an editor, a folder’s editors included) and edit the destination; nothing is moved otherwise and there are no shortcuts. `dryRun: true` checks the same and answers `losesAccess` without moving, for the console’s warning. Notes stay in the Notes folder they are filed into and are not moved (notes.md D12). Returns `getArtifact`’s body after the move while the caller can still view the artifact. 403 `ARTIFACT_MOVE_FORBIDDEN` with `details.reason` `item` or `destination`; 404 when the caller cannot view the artifact, or `folder not found` when the destination does not exist or they cannot view it; 409 `ARTIFACT_NOTES_NOT_MOVABLE`.',
          operationId: 'moveArtifact',
          params: ArtifactParams,
          body: MoveArtifactBody,
          response: { 200: ArtifactMoveDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            message: 'notes stay in the Notes folder'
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
        const moved = await deps.repos.artifact.moveToFolder(orgOf(req), artifact.id, to?.id ?? null)
        if (moved === null) return reply.code(404).send(notFound)
        if (moved === 'folder-gone') return reply.code(404).send(folderNotFound)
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
            'Creates a folder owned by the caller, at their top level or in `parentId`, which needs edit on that folder (artifacts.md §6.1 rule 10). Like a Google Drive folder it has its own owner, People with access and general access, Restricted with only the owner to start; what is in it gets what it gives, and a single item can give more, never less (rule 9). A folder made here belongs to no conversation, so Anyone in the conversation is not available on it (§15). Folders nest up to 20 levels. Returns `getArtifactFolder`’s body. 403 `ARTIFACT_FOLDER_ADD_FORBIDDEN` when the caller can only view `parentId`; 404 when it does not exist or they cannot view it; 409 `ARTIFACT_FOLDER_TOO_DEEP`.',
          operationId: 'createArtifactFolder',
          body: CreateArtifactFolderBody,
          response: { 201: ArtifactFolderDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            'The folders the caller can view, by name. `parentId` keeps the folders directly in that folder, which the caller must be able to view (else 404), and `root` those at their owner’s top level. `place` keeps one place of the Artifacts page as `listArtifacts` does: `mine` what the caller owns, `shared` what reaches them through its list, Anyone in the conversation or general access the organization and they do not own (a folder shared with them, not the folders in it), `org` what has general access the organization, theirs included. My artifacts at the top level is `place=mine&parentId=root` here and in `listArtifacts`. A folder’s content is this list with its `parentId` and `listArtifacts` with its `folderId`. Pass a page’s `nextCursor` back as `cursor` for the next folders.',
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
            'A folder’s name, owner, the caller’s `role`, its sharing as `getArtifact` shows an artifact’s, `permissions` (create in it or put things in it with `addTo`, rename, share, move, transfer ownership, switch editors’ sharing, delete) and `path`, the folders above it the caller can view, top first. The caller needs a role on it, which a folder above may give (artifacts.md §6.1 rule 9); anyone else gets 404.',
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
            'Puts the folder, with everything in it, in `parentId`, or with null back at its owner’s top level, and answers who loses access as `moveArtifact` does: grants of folders it leaves that nothing on the folder or at the destination still gives (artifacts.md §6.1 rule 11). The same rights at both ends apply: the caller may move the folder (its owner or an editor) and edit the destination. `dryRun: true` checks everything and answers `losesAccess` without moving. Returns `getArtifactFolder`’s body after the move while the caller can still view it. 403 `ARTIFACT_MOVE_FORBIDDEN` with `details.reason` `item` or `destination`; 404 when the caller cannot view the folder or the destination; 409 `ARTIFACT_FOLDER_CYCLE` for the folder itself or a folder in it, `ARTIFACT_FOLDER_TOO_DEEP` past 20 levels.',
          operationId: 'moveArtifactFolder',
          params: ArtifactFolderParams,
          body: MoveArtifactFolderBody,
          response: { 200: ArtifactFolderMoveDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
        const moved = await deps.repos.artifactFolder.move(orgOf(req), folder.id, to?.id ?? null)
        if (moved === null || typeof moved === 'string') return moveFailure(reply, moved)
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
            'Deletes only the folder, at once and for good: there is no trash, so nothing in it is deleted, and every artifact and folder that was directly in it goes back to its own owner’s top level, keeping what it gives itself and losing what the deleted folder gave (artifacts.md §15). Its owner and organization owners may delete it, the latter as moderation even without viewing it (D40). 403 `ARTIFACT_FOLDER_DELETE_FORBIDDEN` for anyone else who can view it; 404 when the caller cannot view it.',
          operationId: 'deleteArtifactFolder',
          params: ArtifactFolderParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolder(req, req.params.folderId)
        if (!found) return reply.code(404).send(folderNotFound)
        if (!can(ArtifactPermission.Delete, found.folder, found.viewer)) {
          return refuse(reply, found.canView, 'ARTIFACT_FOLDER_DELETE_FORBIDDEN', 'folder')
        }
        if (!(await deps.repos.artifactFolder.delete(orgOf(req), found.folder.id))) {
          return reply.code(404).send(folderNotFound)
        }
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
            '`setArtifactAccess` for a folder: everything in the folder, and in the folders in it, gets the entry’s role too (artifacts.md §6.1 rule 9). Same principals, rights and errors; returns `getArtifactFolder`’s body, or 204 if the caller can no longer view the folder.',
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
            '`removeArtifactAccess` for a folder: what is in it loses what that entry gave, unless something else still gives it. Same rights and errors; returns `getArtifactFolder`’s body, or 204 if the caller can no longer view the folder.',
          operationId: 'removeArtifactFolderAccess',
          params: ArtifactFolderParams,
          querystring: RemoveArtifactAccessQuery,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            '`setArtifactGeneralAccess` for a folder, given to everything in it (artifacts.md §6.1 rule 9). `link` (Anyone with the link) turns on the folder’s public address, at the address it had before, which opens the folder’s share page with everything in it without signing in; leaving `link` turns that address off (§15). `listArtifactFolderShares` gives the address. `conversation` answers 409 `ARTIFACT_NO_CONVERSATION` for a folder made in the console, which belongs to no conversation. Same rights and other errors; returns `getArtifactFolder`’s body, or 204 if the caller can no longer view the folder.',
          operationId: 'setArtifactFolderGeneralAccess',
          params: ArtifactFolderParams,
          body: SetArtifactGeneralAccessBody,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            '`setArtifactEditorsCanShare` for a folder, kept for older clients: always off (artifacts.md D42); `enabled: false` answers `getArtifactFolder`’s body and changes nothing, `enabled: true` answers 409 `ARTIFACT_EDITORS_CANNOT_SHARE`.',
          deprecated: true,
          operationId: 'setArtifactFolderEditorsCanShare',
          params: ArtifactFolderParams,
          body: SetArtifactEditorsCanShareBody,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
            '`transferArtifactOwnership` for a folder: `userId`, a member already on its list, owns it at once and the previous owner stays on it as an editor. What is in the folder keeps its own owners (artifacts.md §15). Same rights and errors; returns `getArtifactFolder`’s body, or 204 if the caller can no longer view the folder.',
          operationId: 'transferArtifactFolderOwnership',
          params: ArtifactFolderParams,
          body: TransferArtifactOwnershipBody,
          response: { 200: ArtifactFolderDto, 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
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
        if (!(await artifacts.deleteArtifact(orgOf(req), artifact.id))) return reply.code(404).send(notFound)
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
            'The folder’s public address, live or off, or an empty list when it never had one: it is turned on by choosing Anyone with the link through `setArtifactFolderGeneralAccess` and opens the folder’s share page, `/share/folders/<token>`, with everything in the folder (artifacts.md §15). A caller who can view the folder also gets the address (`token`, `linkPath`, `link`); its owner, editors who can share and organization owners, who can turn it off and reset it without viewing the folder, get the rest. Anyone else gets 404.',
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
            'Gives the folder’s public address a new token at once, for one that leaked: the old address answers 410 `ARTIFACT_SHARE_REVOKED` from then on, and the address stays on or off as it was. Whoever may share the folder, and organization owners, may reset it, including an organization owner who cannot view the folder, who then gets no address back. 403 `ARTIFACT_SHARE_FORBIDDEN` for anyone else who can view the folder; 404 when the caller cannot view it or the address does not exist.',
          operationId: 'resetArtifactFolderShare',
          params: ArtifactFolderShareParams,
          response: { 200: ArtifactFolderShareDto, 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolderLink(req, reply, req.params.folderId, req.params.shareId)
        if (!found) return reply
        const reset = await deps.artifactShares.resetFolder(orgOf(req), found.folder.id, found.share.id)
        if (!reset) return reply.code(404).send(shareNotFound)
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
            'Turns the folder’s public address off; its next read answers 410 `ARTIFACT_SHARE_REVOKED`, and the folder’s general access goes from Anyone with the link to Restricted, as turning off an artifact’s `latest` link does (artifacts.md §8.3, §15). Choosing Anyone with the link again brings back the same address. Whoever may share the folder, and organization owners, may turn it off, including an organization owner who cannot view the folder. Turning off an address that is off succeeds again. 403 `ARTIFACT_SHARE_FORBIDDEN` for anyone else who can view the folder; 404 when the caller cannot view it or the address does not exist.',
          operationId: 'revokeArtifactFolderShare',
          params: ArtifactFolderShareParams,
          response: { 204: z.null(), 403: ErrorDto, 404: ErrorDto, 409: ErrorDto }
        }
      },
      async (req, reply) => {
        if (!deps.artifacts) return reply.code(409).send(notEnabled)
        const found = await managedFolderLink(req, reply, req.params.folderId, req.params.shareId)
        if (!found) return reply
        const revoked = await deps.artifactShares.revokeFolder(orgOf(req), found.folder.id, found.share.id)
        if (!revoked) return reply.code(404).send(shareNotFound)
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
            'For organization owners, beside `listOrgArtifactShares`: every folder whose general access is Anyone with the link, by its live public address, newest first, with the folder’s id, name and owner, including folders the caller cannot view (artifacts.md §6.3, §15). It never carries the folder’s content or address (`token`, `linkPath` and `link` are null); `folder.viewerCanView` says whether the caller may open the folder. Turn one off through `revokeArtifactFolderShare` or give it a new address through `resetArtifactFolderShare`, without opening the folder. 403 `ARTIFACT_MODERATION_FORBIDDEN` for anyone who is not an organization owner. Pass a page’s `nextCursor` back as `cursor` for older addresses.',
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
