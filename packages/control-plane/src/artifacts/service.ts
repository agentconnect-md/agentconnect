// Artifacts over the wire (artifacts.md §5.3, §6.1, §7.2, §7.4): the CP authorizes, records and signs; bytes go daemon → bucket.
import type {
  ArtifactAudienceSummary,
  ArtifactCannotChangeWho,
  ArtifactDeleteOk,
  ArtifactDeleteReq,
  ArtifactFetchOk,
  ArtifactFetchReq,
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
  ArtifactShareOk,
  ArtifactShareSummary,
  ArtifactShareReq,
  ArtifactStaleBase,
  ArtifactUnshareOk,
  ArtifactUnshareReq,
  ErrorCode
} from '@agentconnect.md/protocol'
import {
  ARTIFACT_LIST_PAGE_MAX,
  ARTIFACT_LIST_SHARES_MAX,
  artifactRevisionLimitProblem,
  formatArtifactBytes
} from '@agentconnect.md/protocol'
import { SOURCE_CACHE_GRACE_SECONDS } from '@agentconnect.md/object-store'
import {
  agentCanReachArtifact,
  isNotesOfRun,
  ArtifactAction,
  artifactAudienceFromSession,
  canActOnArtifact,
  canRevokeArtifactShare,
  type ArtifactAudience,
  type ArtifactInitiator,
  type ArtifactReachSession,
  type ArtifactViewer
} from '../authorization/artifact-policy.js'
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
import type { ArtifactShareService } from './shares.js'
import { revisionExpired, unfinishedRevisionExpired } from './retention.js'
import { manifestChanges } from './stale-base.js'
import { isMarkdown } from './kind.js'
import {
  ArtifactIdempotencyConflictError,
  ArtifactOrgLimitError,
  ArtifactStaleBaseError,
  decodeArtifactCursor,
  encodeArtifactCursor
} from '../persistence/repositories/artifact.repo.js'
import type {
  AgentRecord,
  AgentRepo,
  ArtifactDeletionRecord,
  ArtifactManifest,
  ArtifactRecord,
  ArtifactRepo,
  ArtifactRevisionKey,
  ArtifactRevisionRecord,
  ArtifactShareRecord,
  ArtifactShareTarget,
  CronRepo,
  HookRepo,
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

/** `initiatorOf`'s answer; `unlinked` and `lookupFailed` say why a chat sender resolved to no member. */
interface ResolvedInitiator {
  initiator: ArtifactInitiator
  initiatedBy: string | null
  unlinked?: true
  lookupFailed?: true
}

/** How an update lands under D28 (§7.4): on the artifact, as the person's fork, or not at all. */
type UpdateAuthority = 'direct' | 'fork' | { refused: ArtifactCannotChangeWho; retryable: boolean }

const CANNOT_CHANGE: Record<ArtifactCannotChangeWho, string> = {
  'non-member':
    'only organization members who can view this artifact may change it, and the person who started this turn is not one (a guest, a bot, or someone outside the organization); nothing was published and no fork was made',
  unlinked:
    'only organization members who can view this artifact may change it, and the person who started this turn has not linked their chat account to a console member; nothing was published and no fork was made',
  'trigger-creator':
    'this schedule or hook acts as its creator, who cannot view this artifact or has left the organization; nothing was published and no fork was made'
}

const cannotChange = ({ refused, retryable }: Exclude<UpdateAuthority, string>) =>
  new ArtifactRefusal(
    'cannot-change',
    'SCOPE_DENIED',
    retryable
      ? 'the control plane could not tell who started this turn, so the update was not published; try again'
      : CANNOT_CHANGE[refused],
    retryable,
    { who: refused }
  )

const notFound = () =>
  new ArtifactRefusal('not-found', 'SCOPE_DENIED', 'no such artifact or revision is reachable from this session')
/** The source of a fork made at the click was deleted, or its revision removed, before the fork was ready (D13). */
const sourceGone = () =>
  new ArtifactRefusal('not-found', 'SCOPE_DENIED', 'the artifact or revision being forked no longer exists', false, {
    sourceGone: true
  })
const shareNotFound = () => new ArtifactRefusal('share-not-found', 'SCOPE_DENIED', 'no such share on this artifact')

/** A member's identities and provider decisions for one artifact, as the console resolves them for that member. */
export type ArtifactMemberAccess = (
  orgId: string,
  principal: ViewCtx,
  artifact: ArtifactAudience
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
  /** Share links; absent refuses `artifact/share|unshare` as not enabled and lists no shares. */
  shares?: ArtifactShareService
  /** Absent gives a member only their `user:` identity, no `external` access, and edit rights read here. */
  memberAccess?: ArtifactMemberAccess
  /** The organization's artifact total in bytes, null for none; absent sets no total (artifacts.md §10.2). */
  orgBytesLimit?: (orgId: string) => Promise<number | null>
  /** The console's origin, for absolute links. */
  webAppUrl?: string
  /** The PUT lifetime the bucket signs (`limits.putUrlSeconds`); a deletion sweeps once more after it. */
  uploadUrlSeconds?: number
  now?: () => number
  log?: { warn(obj: unknown, msg: string): void }
}

export interface ArtifactService {
  /** `artifact/publish/begin` from `daemonId`, whose retention ages the revision; the caller has checked that it serves `agent`. */
  begin(
    orgId: string,
    agent: AgentRecord,
    req: ArtifactPublishBeginReq,
    daemonId?: string
  ): Promise<ArtifactPublishBeginOk>
  /** `artifact/publish/complete`; HEADs every object before the revision becomes ready. */
  complete(orgId: string, req: ArtifactPublishCompleteReq): Promise<ArtifactPublished>
  /** `artifact/fetch`: GETs for a ready revision the session reaches. */
  fetch(orgId: string, req: ArtifactFetchReq): Promise<ArtifactFetchOk>
  /** `artifact/list`: a page of what the session reaches. */
  list(orgId: string, req: ArtifactListReq): Promise<ArtifactListOk>
  /** `artifact/share`: turn on or get the latest link or a revision's link, with the turn member's §6.3 authority (§7.3). */
  share(orgId: string, req: ArtifactShareReq): Promise<ArtifactShareOk>
  /** `artifact/unshare`: turn one link off or reset it, with the turn member's §6.3 authority (§7.3). */
  unshare(orgId: string, req: ArtifactUnshareReq): Promise<ArtifactUnshareOk>
  /** `artifact/delete`: delete an artifact this agent produced, with the turn member's §6.3 authority (§7.3). */
  delete(orgId: string, req: ArtifactDeleteReq): Promise<ArtifactDeleteOk>
  /** Fork a ready revision into a new private artifact of `userId`, copying its objects inside the bucket (§11.7). */
  fork(req: ArtifactForkRequest): Promise<ArtifactForkResult>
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
    files: manifest.files.map((f) => [f.path, f.sha256, f.bytes, f.mediaType])
  })

export function audienceSummary(artifact: ArtifactAudience): ArtifactAudienceSummary {
  return {
    visibility: artifact.visibility,
    ...(artifact.visibility === 'external' && artifact.externalProvider
      ? { externalProvider: artifact.externalProvider }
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

  /** A private session's owner as a member (§7.2); only a `user:` owner is resolved here, a platform identity reaches nothing. */
  const sessionOwner = async (
    session: SessionMetaRecord,
    editorsAgentIds: readonly string[]
  ): Promise<ArtifactViewer | undefined> => {
    const owner = session.ownerIdentity
    if (session.visibility !== 'private' || !owner?.startsWith('user:')) return undefined
    const userId = owner.slice('user:'.length)
    const member = await deps.users.activeMember(session.orgId, userId)
    if (!member) return undefined
    const principal = { userId, role: member.role }
    const agents = await Promise.all(
      [...new Set(editorsAgentIds)].map((id) => deps.agents.get(OrgId(session.orgId), AgentId(id)))
    )
    const editableAgentIds = new Set(agents.flatMap((a) => (a && canEdit(a, principal) ? [a.id as string] : [])))
    return { orgId: session.orgId, principal, identitySet: new Set([owner]), editableAgentIds }
  }

  const reaches = async (artifact: ArtifactRecord, session: SessionMetaRecord): Promise<boolean> => {
    const owner = await sessionOwner(session, artifact.editorsAgentId ? [artifact.editorsAgentId] : [])
    return agentCanReachArtifact(artifact, reachSessionOf(session), owner)
  }

  /** Who started the turn, as §6.1 needs it, the identity the revision records, and why a chat sender is no member. */
  const initiatorOf = async (
    orgId: string,
    agentId: string,
    initiator: WireInitiator | undefined
  ): Promise<ResolvedInitiator> => {
    const nonMember = { initiator: { kind: 'nonMember' } as const, initiatedBy: null }
    switch (initiator?.kind) {
      case undefined:
        return nonMember
      case 'console': {
        const member = await deps.users.activeMember(orgId, initiator.userId)
        return member
          ? { initiator: { kind: 'member', userId: member.userId }, initiatedBy: `user:${member.userId}` }
          : nonMember
      }
      case 'chat': {
        if (!deps.readAccess) return nonMember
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
            return {
              initiator: { kind: 'member', userId: answer.consoleUserId },
              initiatedBy: `user:${answer.consoleUserId}`
            }
          }
          return answer.asker === 'unlinked' ? { ...nonMember, unlinked: true } : nonMember
        } catch (err) {
          // An identity lookup that fails gives no owner rather than failing the publish.
          deps.log?.warn({ err, agentId }, 'artifact initiator lookup failed')
          return { ...nonMember, lookupFailed: true }
        }
      }
      case 'cron': {
        const cron = (await deps.crons.listForAgent(AgentId(agentId))).find(
          (c) => c.id === CronId(initiator.cronId) && c.orgId === orgId
        )
        // An unknown trigger has no conversation to copy and no creator: organization owners only.
        const trigger = cron
          ? { createdByUserId: cron.createdByUserId, headless: cron.targetChannel === null }
          : { createdByUserId: null, headless: true }
        return { initiator: { kind: 'trigger', ...trigger }, initiatedBy: `cron:${initiator.cronId}` }
      }
      case 'hook': {
        const hook = await deps.hooks.get(OrgId(orgId), HookId(initiator.hookId))
        const trigger =
          hook && hook.agentId === agentId
            ? { createdByUserId: hook.createdByUserId, headless: hook.targetChannel === null }
            : { createdByUserId: null, headless: true }
        return { initiator: { kind: 'trigger', ...trigger }, initiatedBy: `hook:${initiator.hookId}` }
      }
    }
  }

  const requireShares = (): ArtifactShareService => {
    if (!deps.shares)
      throw new ArtifactRefusal('not-enabled', 'SCOPE_DENIED', 'this deployment does not offer artifact share links')
    return deps.shares
  }

  /** §7.2 for a change: an artifact the session reaches and this agent produced. */
  const ownArtifact = async (
    orgId: string,
    agentId: string,
    artifactId: string,
    session: SessionMetaRecord,
    verb = 'shares'
  ): Promise<ArtifactRecord> => {
    const artifact = await artifacts.get(orgId, artifactId)
    if (!artifact || artifact.latestRevision === 0 || !(await reaches(artifact, session))) throw notFound()
    if (artifact.producedByAgentId !== agentId)
      throw new ArtifactRefusal('not-producer', 'SCOPE_DENIED', `an agent ${verb} only the artifacts it produced`)
    return artifact
  }

  /** A member as a viewer of `artifact`, with the identities and provider decisions its audience needs. */
  const memberViewer = async (orgId: string, principal: ViewCtx, artifact: ArtifactRecord): Promise<ArtifactViewer> => {
    if (deps.memberAccess) return { orgId, principal, ...(await deps.memberAccess(orgId, principal, artifact)) }
    const editors = artifact.editorsAgentId
      ? await deps.agents.get(OrgId(orgId), AgentId(artifact.editorsAgentId))
      : null
    const editableAgentIds = new Set(editors && canEdit(editors, principal) ? [editors.id as string] : [])
    return { orgId, principal, identitySet: new Set([`user:${principal.userId}`]), editableAgentIds }
  }

  /** §7.3: the initiator, or a trigger's creator, as a viewer of `artifact` — only while they are an organization member. */
  const memberAuthority = async (
    orgId: string,
    agentId: string,
    initiator: WireInitiator | undefined,
    artifact: ArtifactRecord
  ): Promise<ArtifactViewer> => {
    const { initiator: resolved } = await initiatorOf(orgId, agentId, initiator)
    const userId =
      resolved.kind === 'member' ? resolved.userId : resolved.kind === 'trigger' ? resolved.createdByUserId : null
    const member = userId ? await deps.users.activeMember(orgId, userId) : null
    if (!userId || !member) {
      throw new ArtifactRefusal(
        'no-member-authority',
        'SCOPE_DENIED',
        'only a turn started by an organization member, or a trigger a member set up, may share, unshare or delete'
      )
    }
    return await memberViewer(orgId, { userId, role: member.role }, artifact)
  }

  /** D28 (§7.4): an update lands for someone who may change the artifact, forks for another member, and is refused otherwise. */
  const updateAuthority = async (
    orgId: string,
    resolved: ResolvedInitiator,
    artifact: ArtifactRecord
  ): Promise<UpdateAuthority> => {
    const { initiator } = resolved
    // A notes run revises only its own notes, decided before this (notes.md §5).
    if (initiator.kind === 'notes') return { refused: 'non-member', retryable: false }
    if (initiator.kind === 'nonMember') {
      return { refused: resolved.unlinked ? 'unlinked' : 'non-member', retryable: resolved.lookupFailed === true }
    }
    // A cron or hook run counts as its creator, who must still be a member.
    const userId = initiator.kind === 'member' ? initiator.userId : initiator.createdByUserId
    const member = userId ? await deps.users.activeMember(orgId, userId) : null
    if (userId && member) {
      const viewer = await memberViewer(orgId, { userId, role: member.role }, artifact)
      if (canActOnArtifact(ArtifactAction.Update, artifact, viewer)) return 'direct'
    }
    if (initiator.kind === 'trigger') return { refused: 'trigger-creator', retryable: false }
    return member ? 'fork' : { refused: 'non-member', retryable: false }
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

  const linkPathOf = async (artifact: ArtifactRecord, revision: number): Promise<string> => {
    const slug = (await deps.orgs.slugById(artifact.orgId)) ?? artifact.orgId
    return `/${encodeURIComponent(slug)}/artifacts/${artifact.id}?revision=${revision}`
  }

  const published = async (artifact: ArtifactRecord, revision: number): Promise<ArtifactPublished> => {
    const linkPath = await linkPathOf(artifact, revision)
    const base = deps.webAppUrl?.replace(/\/+$/, '')
    // Every live link and its audience, so the agent can tell who sees this revision (§7.2).
    const links = await liveLinks(artifact)
    return {
      artifactId: artifact.id,
      revision,
      title: artifact.title,
      linkPath,
      ...(base ? { link: `${base}${linkPath}` } : {}),
      audience: audienceSummary(artifact),
      ...(links ? { links } : {}),
      ...(await forkedFromOf(artifact, revision))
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
        producedByAgentId: latest.producedByAgentId,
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

  return {
    async begin(orgId, agent, req, daemonId) {
      const bucket = requireTransfer()
      const over = artifactRevisionLimitProblem(req.manifest)
      if (over) {
        throw new ArtifactRefusal('revision-limit', 'BAD_PAYLOAD', over.message, false, {
          rule: over.rule,
          limit: over.limit,
          actual: over.actual
        })
      }
      const oversized = req.manifest.files.find((file) => file.bytes > bucket.maxBytes)
      if (oversized) {
        throw new ArtifactRefusal(
          'too-large',
          'BAD_PAYLOAD',
          `\`${oversized.path}\` exceeds the transfer limit of ${bucket.maxBytes} bytes`
        )
      }
      const session = await agentSession(orgId, agent.id, req.sessionId)
      // Notes are one Markdown file, so a steered run cannot publish a page in their place (notes.md §5).
      const [only] = req.manifest.files
      const notesFormat = () => {
        if (!(req.manifest.files.length === 1 && only && isMarkdown(only.mediaType, only.path)))
          throw new ArtifactRefusal('notes-format', 'BAD_PAYLOAD', 'notes are one Markdown file')
      }
      if (session.notesSource) notesFormat()
      // A notes run has no person behind it and publishes as its own kind (notes.md §5).
      const resolved: ResolvedInitiator = session.notesSource
        ? { initiator: { kind: 'notes' }, initiatedBy: null }
        : await initiatorOf(orgId, agent.id, req.initiator)
      const { initiator, initiatedBy } = resolved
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

      const limits = { orgBytesLimit: (await deps.orgBytesLimit?.(orgId)) ?? null }
      // A schedule's run publishes by its schedule's setting as it stands now (session-visibility.md §4.6).
      const scheduleEveryone =
        session.visibility === 'schedule' &&
        session.cronId !== null &&
        (await deps.crons.get(OrgId(orgId), CronId(session.cronId)))?.visibility === 'org'
      // §6.1 for this session and turn, for a new artifact and a fork alike.
      const create = (title: string, forkedFrom?: { artifactId: string; revision: number }) =>
        artifacts.create(
          {
            ...artifactAudienceFromSession(
              { ...reachSessionOf(session), ownerIdentity: session.ownerIdentity, scheduleEveryone },
              initiator
            ),
            title,
            originSessionId: req.sessionId,
            ...(forkedFrom ? { forkedFrom } : {})
          },
          revision,
          limits
        )
      let result
      try {
        // A notes run that names no artifact replaces its source's notes when they exist, so a conversation keeps one document.
        const notes = session.notesSource
          ? await artifacts.findNotes(orgId, { agentId: agent.id, ...session.notesSource })
          : null
        if (req.artifactId === undefined && notes) {
          result = await artifacts.appendRevision(orgId, notes.id, revision, limits)
          if (!result) throw notFound()
        } else if (req.artifactId === undefined) {
          if (req.title === undefined)
            throw new ArtifactRefusal('title-required', 'BAD_PAYLOAD', 'a new artifact needs a title')
          result = await create(req.title)
        } else {
          // Reach first, so an artifact the session may not see reads as absent rather than as someone else's.
          const artifact = await artifacts.get(orgId, req.artifactId)
          if (!artifact || !(await reaches(artifact, session))) throw notFound()
          if (artifact.producedByAgentId !== agent.id) {
            throw new ArtifactRefusal('not-producer', 'SCOPE_DENIED', 'an agent revises only the artifacts it produced')
          }
          // Notes are one Markdown file whoever revises them (notes.md §5).
          if (artifact.notesSource) notesFormat()
          const ownRun = artifact.notesSource !== null && isNotesOfRun(artifact, reachSessionOf(session))
          // Another conversation's notes run never revises these notes (notes.md §5).
          if (artifact.notesSource && session.notesSource && !ownRun) {
            throw new ArtifactRefusal(
              'not-producer',
              'SCOPE_DENIED',
              'only the notes run of their conversation revises notes'
            )
          }
          // A replayed key keeps what was decided when it began, a fork included; completion does not decide again.
          result = await artifacts.recorded(agent.id, req.idempotencyKey)
          if (!result && ownRun) {
            result = await artifacts.appendRevision(orgId, artifact.id, revision, limits)
            if (!result) throw notFound()
          } else if (!result) {
            const authority = await updateAuthority(orgId, resolved, artifact)
            if (authority === 'direct') {
              result = await artifacts.appendRevision(orgId, artifact.id, revision, limits)
              if (!result) throw notFound()
            } else if (authority === 'fork' && artifact.notesSource) {
              // Notes are never forked: one document per conversation (notes.md §5).
              throw new ArtifactRefusal(
                'cannot-change',
                'SCOPE_DENIED',
                'only someone who may change these notes may revise them, and notes are never copied; nothing was published'
              )
            } else if (authority === 'fork') {
              // The base rule does not apply to a fork: its base is recorded as its source, never compared.
              const base = req.baseRevision ?? artifact.latestRevision
              if (artifact.latestRevision === 0 || base > artifact.latestRevision) throw notFound()
              result = await create(req.title ?? artifact.title, { artifactId: artifact.id, revision: base })
            } else {
              throw cannotChange(authority)
            }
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
          throw new ArtifactRefusal(
            'org-limit',
            'CONFLICT',
            `the organization’s artifacts may hold at most ${formatArtifactBytes(err.limit)}; ${err.used} bytes are in use and this revision adds ${err.bytes} bytes`,
            false,
            { limit: err.limit, used: err.used, bytes: err.bytes }
          )
        }
        throw err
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
          return { state: 'ready', ...(await published(result.artifact, result.revision.number)) }
        }
        // Fresh PUTs restart the cleanup clock; one completed meanwhile answers ready, one the reaper removed is gone.
        const { artifactId, number } = result.revision
        if (!(await artifacts.touchUploads(orgId, artifactId, number, new Date(now())))) {
          const settled = await artifacts.getRevision(orgId, artifactId, number)
          if (settled?.state === 'ready') return { state: 'ready', ...(await published(result.artifact, number)) }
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
          ...(fork ? await forkedFromOf(result.artifact, number) : {})
        }
      } catch (err) {
        throw refusalOf(err)
      }
    },

    async complete(orgId, req) {
      const bucket = requireTransfer()
      const revision = await artifacts.getRevision(orgId, req.artifactId, req.revision)
      if (!revision || revision.producedByAgentId !== req.agentId) throw notFound()
      // Staleness only grows, so one seen without the lock skips the HEADs; the locked check below closes it.
      const current = await artifacts.get(orgId, req.artifactId)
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
      const settled = await artifacts.markReady(orgId, req.artifactId, req.revision)
      if (!settled) throw notFound()
      if (settled.state === 'closed') {
        throw await staleBase(orgId, req.artifactId, settled.artifact.latestRevision, revision.baseRevision)
      }
      return await published(settled.artifact, req.revision)
    },

    async fetch(orgId, req) {
      const bucket = requireTransfer()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const artifact = await artifacts.get(orgId, req.artifactId)
      if (!artifact || artifact.latestRevision === 0 || !(await reaches(artifact, session))) throw notFound()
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
      // A private session's `editors` reach is listed for the session's own agent; fetch checks any agent exactly.
      const owner = await sessionOwner(session, [session.agentId])
      const rows = await artifacts.listReachable(reachSessionOf(session), owner, {
        limit: ARTIFACT_LIST_PAGE_MAX + 1,
        ...(cursor ? { cursor } : {})
      })
      const page = rows.slice(0, ARTIFACT_LIST_PAGE_MAX)
      const entries = await mapLimited(page, HEAD_CONCURRENCY, async (row): Promise<ArtifactListEntry | null> => {
        const latest = await artifacts.getRevision(orgId, row.id, row.latestRevision)
        if (!latest) return null
        const entry = latest.manifest.files.find((f) => f.path === latest.manifest.entry)
        const shares = await liveLinks(row)
        return {
          artifactId: row.id,
          title: row.title,
          audience: audienceSummary(row),
          producedByAgent: row.producedByAgentId === req.agentId,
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
      const last = page.at(-1)
      return {
        artifacts: entries.filter((e): e is ArtifactListEntry => e !== null),
        ...(rows.length > ARTIFACT_LIST_PAGE_MAX && last ? { nextCursor: encodeArtifactCursor(last) } : {})
      }
    },

    async share(orgId, req) {
      const shares = requireShares()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const artifact = await ownArtifact(orgId, req.agentId, req.artifactId, session)
      const viewer = await memberAuthority(orgId, req.agentId, req.initiator, artifact)
      // Getting a link copies it, which needs a view of the artifact (§6.3).
      if (!canActOnArtifact(ArtifactAction.ShareOrg, artifact, viewer)) {
        throw new ArtifactRefusal(
          'share-forbidden',
          'SCOPE_DENIED',
          'the person who started this turn cannot view this artifact'
        )
      }
      // Without `kind`, an older daemon's request: the link of the named revision, or of the latest ready one.
      let target: ArtifactShareTarget = { kind: 'latest' }
      if (req.kind !== 'latest') {
        const revision = await artifacts.getRevision(orgId, artifact.id, req.revision ?? artifact.latestRevision)
        if (!revision) throw notFound()
        if (revision.state !== 'ready')
          throw new ArtifactRefusal('revision-not-ready', 'CONFLICT', 'this revision is still uploading')
        target = { kind: 'revision', revisionNumber: revision.number }
      }
      const outcome = await shares.turnOn({
        orgId,
        artifactId: artifact.id,
        target,
        audience: req.audience,
        enabledByIdentity: `user:${viewer.principal.userId}`,
        // A live link is returned as it is; turning one on as `public` is the owner's (§6.3).
        mayTurnOn: req.audience === 'org' || canActOnArtifact(ArtifactAction.SharePublic, artifact, viewer)
      })
      if (outcome.state === 'gone') throw notFound()
      if (outcome.state === 'forbidden') {
        throw new ArtifactRefusal(
          'share-forbidden',
          'SCOPE_DENIED',
          'only the artifact’s owner, or an organization owner who can view it, may share it publicly'
        )
      }
      return {
        ...shareSummary(outcome.share, artifact.latestRevision),
        artifactId: artifact.id,
        linkPath: outcome.link.linkPath,
        ...(outcome.link.link ? { link: outcome.link.link } : {}),
        turnedOn: outcome.turnedOn
      }
    },

    async unshare(orgId, req) {
      const shares = requireShares()
      const session = await agentSession(orgId, req.agentId, req.sessionId)
      const artifact = await ownArtifact(orgId, req.agentId, req.artifactId, session)
      const viewer = await memberAuthority(orgId, req.agentId, req.initiator, artifact)
      const share = await shares.get(orgId, artifact.id, req.shareId)
      if (!share) throw shareNotFound()
      if (req.reset) {
        if (!canActOnArtifact(ArtifactAction.ResetShare, artifact, viewer)) {
          throw new ArtifactRefusal(
            'share-forbidden',
            'SCOPE_DENIED',
            'only the artifact’s owner or an organization owner may reset a link'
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
        const link = canActOnArtifact(ArtifactAction.View, artifact, viewer) ? await shares.linkOf(reset) : null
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
      if (!canRevokeArtifactShare(artifact, share, viewer)) {
        throw new ArtifactRefusal(
          'share-forbidden',
          'SCOPE_DENIED',
          'only the artifact’s owner, an organization owner, or the person who last turned the link on may turn it off'
        )
      }
      const revoked = await shares.revoke(orgId, artifact.id, share.id)
      if (!revoked?.revokedAt) throw shareNotFound()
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
      const artifact = await ownArtifact(orgId, req.agentId, req.artifactId, session, 'deletes')
      const viewer = await memberAuthority(orgId, req.agentId, req.initiator, artifact)
      if (!canActOnArtifact(ArtifactAction.Delete, artifact, viewer)) {
        throw new ArtifactRefusal(
          'delete-forbidden',
          'SCOPE_DENIED',
          'only the artifact’s owner or an organization owner may delete it'
        )
      }
      const deleted = await deleteArtifact(orgId, artifact.id)
      if (!deleted) throw notFound()
      return { artifactId: artifact.id, title: artifact.title, deletedAt: deleted.deletedAt.toISOString() }
    },

    async fork({ orgId, source, revision: number, agent, userId, idempotencyKey }) {
      const bucket = requireTransfer()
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
          { orgBytesLimit: (await deps.orgBytesLimit?.(orgId)) ?? null }
        )
      } catch (err) {
        if (err instanceof ArtifactIdempotencyConflictError) {
          throw new ArtifactRefusal('idempotency-conflict', 'CONFLICT', 'the idempotency key recorded another fork')
        }
        if (err instanceof ArtifactOrgLimitError) {
          throw new ArtifactRefusal(
            'org-limit',
            'CONFLICT',
            `the organization’s artifacts may hold at most ${formatArtifactBytes(err.limit)}; ${err.used} bytes are in use and this fork adds ${err.bytes} bytes`,
            false,
            { limit: err.limit, used: err.used, bytes: err.bytes }
          )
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
