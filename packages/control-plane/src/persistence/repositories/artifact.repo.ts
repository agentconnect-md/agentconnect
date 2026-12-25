// PgArtifactRepo — artifacts and their revisions (artifacts.md §4); metadata only, the bytes live in the transfer bucket.
import { randomUUID } from 'node:crypto'
import { holdArtifactTree, refreshArtifactGeneralAccess } from './artifact-general-access.js'
import { publicArtifacts } from './artifact-public-access.js'
import { SOURCE_CACHE_GRACE_SECONDS } from '@agentconnect.md/object-store'
import type {
  ArtifactAccess,
  ArtifactDeletion,
  ArtifactFolder,
  ArtifactRevision
} from '../../generated/prisma/client.js'
import { Prisma } from '../../generated/prisma/client.js'
import {
  artifactNotesSourceOf,
  NOTES_FOLDER_NAMES,
  notesFolderKindOf,
  type ArtifactAudience,
  type ArtifactNotesSource,
  type ArtifactReachSession,
  type ArtifactViewer,
  type ArtifactVisibility,
  type NotesFolderKind
} from '../../authorization/artifact-policy.js'
import {
  ORGANIZATION_READ_TIERS,
  MAX_FOLDER_DEPTH,
  entriesAfterTransfer,
  migratedSharing,
  principalKey,
  sameSharing,
  sharingAfterAudienceWrite,
  type ArtifactAccessEntry,
  type ArtifactPlace,
  type ArtifactPrincipal,
  type SharingState
} from '../../authorization/artifact-roles.js'
import { withAmbientTx, type PrismaLike } from '../prisma.js'
import type {
  ArtifactAudienceKeys,
  ArtifactChange,
  ArtifactCompletion,
  ArtifactDeletionRecord,
  ArtifactFolderSharingRecord,
  ArtifactListFilter,
  ArtifactManifest,
  ArtifactPageQuery,
  ArtifactPublishLimits,
  ArtifactPublishResult,
  ArtifactRecord,
  ArtifactRepo,
  ArtifactRevisionKey,
  ArtifactRevisionRecord,
  ArtifactShareAudience,
  ArtifactTransferResult,
  NewArtifact,
  NewArtifactRevision,
  SharingObserver
} from '../ports.js'
import type { RevisionRetentionFacts, UnfinishedRevisionFacts } from '../../artifacts/retention.js'

/** An idempotency key the agent already used for a different publication. */
export class ArtifactIdempotencyConflictError extends Error {
  constructor() {
    super('artifact idempotency key already recorded for another publication')
    this.name = 'ArtifactIdempotencyConflictError'
  }
}

/** An update's base is no longer the newest ready revision, checked at begin under the artifact's row lock (artifacts.md §5.6). */
export class ArtifactStaleBaseError extends Error {
  constructor(readonly latestRevision: number) {
    super('the base revision is no longer the latest')
    this.name = 'ArtifactStaleBaseError'
  }
}

/** A new revision would take the organization past its artifact total (artifacts.md §10.2). */
export class ArtifactOrgLimitError extends Error {
  constructor(
    readonly limit: number,
    readonly used: number,
    readonly bytes: number
  ) {
    super('the organization artifact total would be exceeded')
    this.name = 'ArtifactOrgLimitError'
  }
}

/** The person, or the organization, already has as many unfinished uploads as it may (artifacts.md §10.2). */
export class ArtifactPendingUploadsError extends Error {
  constructor(
    readonly scope: 'person' | 'organization',
    readonly limit: number
  ) {
    super('too many unfinished artifact uploads')
    this.name = 'ArtifactPendingUploadsError'
  }
}

/** How every upload's idempotency key starts, and no agent's or fork's; a pending upload keeps its key. */
export const UPLOAD_KEY_PREFIX = 'upload:'
const UPLOAD_KEYS = `${UPLOAD_KEY_PREFIX}%`

const holdOrgLock = (tx: PrismaLike, orgId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['artifact-org-total', orgId])}, 0))`

/** Under the org's lock until commit, as the total is, so concurrent starts cannot pass the caps together. */
async function holdPendingUploads(
  tx: PrismaLike,
  orgId: string,
  person: string | null,
  limits?: ArtifactPublishLimits
) {
  const caps = limits?.pendingUploads
  if (!caps) return
  await holdOrgLock(tx, orgId)
  const rows = await tx.$queryRaw<Array<{ all: bigint; own: bigint }>>`
    SELECT COUNT(*) AS "all", COUNT(*) FILTER (WHERE r."initiatedBy" = ${person}) AS "own"
    FROM "artifact_revision" r JOIN "artifact" a ON a."id" = r."artifactId"
    WHERE a."orgId" = ${orgId} AND r."state" = 'pending' AND r."idempotencyKey" LIKE ${UPLOAD_KEYS}`
  if (Number(rows[0]?.own ?? 0) >= caps.perPerson) throw new ArtifactPendingUploadsError('person', caps.perPerson)
  if (Number(rows[0]?.all ?? 0) >= caps.perOrg) throw new ArtifactPendingUploadsError('organization', caps.perOrg)
}

/** A person's upload is always held to the total again when it goes on: another start may have stopped counting it, by a later clock than this request's. */
const recountsUpload = (revision: { idempotencyKey: string | null }, limits: ArtifactPublishLimits | undefined) =>
  limits?.uploadsCountSince !== undefined && !!revision.idempotencyKey?.startsWith(UPLOAD_KEY_PREFIX)

/** Under the org's lock until commit, so concurrent publishes see each other's pending bytes; `own` is a revision already recorded; throws past the limit. */
async function holdOrgTotal(
  tx: PrismaLike,
  orgId: string,
  bytes: number,
  limits?: ArtifactPublishLimits,
  own: string | null = null
) {
  const limit = limits?.orgBytesLimit ?? null
  if (limit === null) return
  await holdOrgLock(tx, orgId)
  const since = limits?.uploadsCountSince ?? new Date(0)
  // Live revisions only: an expired or deleted one has left these rows and a closed one stops counting (§5.6, §10.1).
  const rows = await tx.$queryRaw<Array<{ used: bigint | null }>>`
    SELECT SUM(r."totalBytes") AS "used" FROM "artifact_revision" r
    JOIN "artifact" a ON a."id" = r."artifactId"
    WHERE a."orgId" = ${orgId} AND r."id" IS DISTINCT FROM ${own}::uuid AND (r."state" = 'ready' OR (r."state" = 'pending'
      AND NOT (COALESCE(r."idempotencyKey", '') LIKE ${UPLOAD_KEYS} AND r."uploadsSignedAt" < ${since})))`
  const used = Number(rows[0]?.used ?? 0)
  if (used + bytes > limit) throw new ArtifactOrgLimitError(limit, used, bytes)
}

const manifestBytes = (manifest: ArtifactManifest): number => manifest.files.reduce((sum, file) => sum + file.bytes, 0)

/** A folder's own entries, as every read of a folder chain loads them. */
export const FOLDER_ACCESS = {
  access: { orderBy: { createdAt: 'asc' } }
} as const satisfies Prisma.ArtifactFolderInclude

/** The closure rows naming the folders above, nearest first, each with its own entries (§15). */
export const CHAIN_ROWS = {
  orderBy: { depth: 'asc' },
  include: { ancestor: { include: FOLDER_ACCESS } }
} as const satisfies Prisma.ArtifactFolderPathFindManyArgs

/** The relations every artifact read includes, so decisions always see the list and the folders above (artifacts.md §4.1). */
export const WITH_ACCESS = {
  access: { orderBy: { createdAt: 'asc' } },
  notesMembers: { select: { userId: true }, orderBy: { createdAt: 'asc' } },
  // The artifact's own folder is at depth 0 of its closure, so the chain is depths 0 to MAX_FOLDER_DEPTH - 1.
  folder: { include: { ancestry: { ...CHAIN_ROWS, where: { depth: { lt: MAX_FOLDER_DEPTH } } } } }
} as const satisfies Prisma.ArtifactInclude

/** An artifact row with its People-with-access entries and folder chain, as every artifact read loads it. */
export type ArtifactRow = Prisma.ArtifactGetPayload<{ include: typeof WITH_ACCESS }>

/** A folder row with its own entries, as a chain carries it. */
export function toFolderSharing(row: ArtifactFolder & { access: ArtifactAccess[] }): ArtifactFolderSharingRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    name: row.name,
    ownerIdentity: row.ownerIdentity,
    generalAccess: row.generalAccess,
    generalAccessRole: row.generalAccessRole,
    generalAccessOverride: row.generalAccessOverride,
    generalAccessProvider: row.generalAccessProvider,
    generalAccessScopeId: row.generalAccessScopeId,
    generalAccessSourceId: row.generalAccessSourceId,
    listed: row.listed,
    editorsCanShare: row.editorsCanShare,
    ...(row.publicBlockedAt ? { publicBlocked: true as const } : {}),
    externalProvider: row.externalProvider,
    externalScopeId: row.externalScopeId,
    accessEntries: entriesOf(row.access),
    kind: row.kind
  }
}

/** Closure rows as the chain of folders above, nearest first. */
export const chainOf = (rows: ReadonlyArray<{ ancestor: ArtifactFolder & { access: ArtifactAccess[] } }>) =>
  rows.map((row) => toFolderSharing(row.ancestor))

export function toArtifact(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    title: row.title,
    generalAccess: row.generalAccess,
    generalAccessRole: row.generalAccessRole,
    generalAccessOverride: row.generalAccessOverride,
    generalAccessProvider: row.generalAccessProvider,
    generalAccessScopeId: row.generalAccessScopeId,
    generalAccessSourceId: row.generalAccessSourceId,
    listed: row.listed,
    editorsCanShare: row.editorsCanShare,
    ...(row.publicBlockedAt ? { publicBlocked: true as const } : {}),
    accessEntries: entriesOf(row.access),
    folderId: row.folderId,
    folders: row.folder ? chainOf(row.folder.ancestry) : [],
    ownerIdentity: row.ownerIdentity,
    // The column shares the session tier enum, but creation never stores `schedule` (artifactAudienceFromSession).
    visibility: row.visibility as ArtifactVisibility,
    externalProvider: row.externalProvider,
    externalScopeId: row.externalScopeId,
    editorsAgentId: row.editorsAgentId,
    originSessionId: row.originSessionId,
    producedByAgentId: row.producedByAgentId,
    latestRevision: row.latestRevision,
    forkedFromArtifactId: row.forkedFromArtifactId,
    forkedFromRevision: row.forkedFromRevision,
    notesSource: notesSourceOf(row),
    ...(row.notesMembers.length > 0 ? { notesMembers: row.notesMembers.map((member) => member.userId) } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  }
}

/** A row's notes source: an archived conversation, or a meeting with no integration and its id as the conversation. */
function notesSourceOf(row: ArtifactRow): ArtifactNotesSource | null {
  const { notesAgentId: agentId, notesIntegrationId: integrationId, notesConversationId: conversationId } = row
  if (!agentId || !conversationId) return null
  if (row.notesKind === 'meeting') return { agentId, kind: 'meeting', meetingId: conversationId }
  if (!integrationId || (row.notesKind !== 'group' && row.notesKind !== 'direct')) return null
  return { agentId, integrationId, conversationId, kind: row.notesKind }
}

/** The columns that name one source's notes (notes.md §5, meeting-notetaker.md §6). */
const notesWhere = (source: ArtifactNotesSource) =>
  source.kind === 'meeting'
    ? {
        notesAgentId: source.agentId,
        notesIntegrationId: null,
        notesConversationId: source.meetingId,
        notesKind: 'meeting'
      }
    : {
        notesAgentId: source.agentId,
        notesIntegrationId: source.integrationId,
        notesConversationId: source.conversationId
      }

/** The user ids among the viewer's identities, which a meeting's notes member list names. */
const viewerUserIds = (viewer: ArtifactViewer): string[] =>
  [...viewer.identitySet].flatMap((identity) => (identity.startsWith('user:') ? [identity.slice('user:'.length)] : []))

/** Meeting notes whose member list names the viewer (meeting-notetaker.md §6); none when the viewer has no user id. */
function notesMemberArm(viewer: ArtifactViewer): Prisma.ArtifactWhereInput[] {
  const userIds = viewerUserIds(viewer)
  return userIds.length > 0 ? [{ notesMembers: { some: { userId: { in: userIds } } } }] : []
}

/** All but a meeting's notes that only their link gives away (google-meeting-service.md §8.4); spelled out, since NOT drops nulls. */
const LISTED: Prisma.ArtifactWhereInput = {
  OR: [{ notesKind: null }, { notesKind: { not: 'meeting' } }, { generalAccess: { not: 'organization' } }]
}

/** The SQL projection of `artifactInLists`: such notes only as an organization owner or as one of their members. */
function listedWhere(viewer: ArtifactViewer): Prisma.ArtifactWhereInput {
  return viewer.principal.role === 'owner' ? {} : { OR: [LISTED, ...notesMemberArm(viewer)] }
}

function toRevision(row: ArtifactRevision): ArtifactRevisionRecord {
  return {
    id: row.id,
    artifactId: row.artifactId,
    number: row.number,
    manifest: row.manifest as unknown as ArtifactManifest,
    storageMode: row.storageMode,
    storagePrefix: row.storagePrefix,
    producedByAgentId: row.producedByAgentId,
    producedByAgentName: row.producedByAgentName,
    producedInSessionId: row.producedInSessionId,
    initiatedBy: row.initiatedBy,
    totalBytes: row.totalBytes,
    fileCount: row.fileCount,
    state: row.state,
    baseRevision: row.baseRevision,
    idempotencyKey: row.idempotencyKey,
    createdAt: row.createdAt
  }
}

function toDeletion(row: ArtifactDeletion): ArtifactDeletionRecord {
  return {
    id: row.id,
    orgId: row.orgId,
    objectKeys: row.objectKeys,
    deletedAt: row.deletedAt,
    purgeAfter: row.purgeAfter,
    sweptAt: row.sweptAt
  }
}

/** The publishing daemon's `sessions.retention` now, snapshotted beside the revision for after the daemon is gone. */
async function daemonRetention(tx: PrismaLike, daemonId: string | undefined): Promise<string | null> {
  if (!daemonId) return null
  const daemon = await tx.daemon.findUnique({ where: { id: daemonId }, select: { sessionRetention: true } })
  return daemon?.sessionRetention ?? null
}

function revisionData(
  revision: NewArtifactRevision,
  artifactId: string,
  number: number,
  publishedRetention: string | null
) {
  return {
    id: randomUUID(),
    artifactId,
    number,
    manifest: revision.manifest as unknown as Prisma.InputJsonValue,
    storageMode: revision.storageMode,
    storagePrefix: revision.storagePrefix({ artifactId, number }),
    producedByAgentId: revision.producedByAgentId,
    producedByAgentName: revision.producedByAgentName,
    producedInSessionId: revision.producedInSessionId,
    initiatedBy: revision.initiatedBy,
    publishedByDaemonId: revision.publishedByDaemonId ?? null,
    publishedRetention,
    totalBytes: manifestBytes(revision.manifest),
    fileCount: revision.manifest.files.length,
    baseRevision: revision.baseRevision,
    idempotencyKey: revision.idempotencyKey,
    uploadsSignedAt: revision.uploadsSignedAt
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The opaque list cursor: the last row's `updatedAt` and id, in the order every artifact list pages by. */
export function encodeArtifactCursor(row: Pick<ArtifactRecord, 'updatedAt' | 'id'>): string {
  return Buffer.from(JSON.stringify([row.updatedAt.toISOString(), row.id]), 'utf8').toString('base64url')
}

/** The position an `encodeArtifactCursor` cursor names; null for anything this control plane did not issue. */
export function decodeArtifactCursor(cursor: string): NonNullable<ArtifactPageQuery['cursor']> | null {
  try {
    const [at, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [unknown, unknown]
    const updatedAt = new Date(String(at))
    // The id is compared against a uuid column, so anything else would fail in SQL rather than read as a bad cursor.
    return typeof id === 'string' && UUID.test(id) && !Number.isNaN(updatedAt.getTime()) ? { updatedAt, id } : null
  } catch {
    return null
  }
}

/** A revision's object keys: each manifest path under its storage prefix. */
const objectKeysOf = (revision: Pick<ArtifactRevision, 'storagePrefix' | 'manifest'>): string[] =>
  (revision.manifest as unknown as ArtifactManifest).files.map((file) => `${revision.storagePrefix}/${file.path}`)

/** The day count in a `sessions.retention` value; `never` and anything malformed match nothing and keep the revision. */
const RETENTION_DAYS_SQL = '^([1-9][0-9]{0,3})d$'
/** One day, the shortest `sessions.retention`, which bounds the scan by the creation index. */
const SHORTEST_RETENTION_MS = 24 * 60 * 60_000

/** The longest upload URL lifetime the transfer config admits plus the grace, so a deletion's last sweep follows every PUT. */
export const ARTIFACT_PURGE_DELAY_MAX_MS = (3600 + SOURCE_CACHE_GRACE_SECONDS) * 1000

/** Record every artifact of a deleted organization for the reaper and delete their rows, in the caller's transaction. */
export async function recordOrgArtifactDeletions(
  tx: PrismaLike,
  orgId: string,
  at: { deletedAt: Date; purgeAfter: Date }
): Promise<number> {
  const recorded = await tx.$executeRaw`
    INSERT INTO "artifact_deletion" ("id", "orgId", "objectKeys", "deletedAt", "purgeAfter")
    SELECT a."id", a."orgId",
           COALESCE(array_agg(r."storagePrefix" || '/' || (f.file ->> 'path')) FILTER (WHERE f.file IS NOT NULL), '{}'),
           ${at.deletedAt}, ${at.purgeAfter}
    FROM "artifact" a
    LEFT JOIN "artifact_revision" r ON r."artifactId" = a."id"
    LEFT JOIN LATERAL jsonb_array_elements(r."manifest" -> 'files') AS f(file) ON true
    WHERE a."orgId" = ${orgId}
    GROUP BY a."id", a."orgId"
    ON CONFLICT ("id") DO NOTHING`
  // Revisions and shares cascade, so no link of the organization's artifacts opens from here on.
  await tx.artifact.deleteMany({ where: { orgId } })
  // Folders hold no bytes; their entries and closure rows cascade.
  await tx.artifactFolder.deleteMany({ where: { orgId } })
  return recorded
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
}

/** The SQL projection of `canViewArtifact`; the integration test holds the two to the same truth table. */
export function artifactViewWhere(viewer: ArtifactViewer): Prisma.ArtifactWhereInput {
  const arms: Prisma.ArtifactWhereInput[] = [{ visibility: 'org' }]
  const identities = [...viewer.identitySet]
  if (identities.length > 0) arms.push({ visibility: 'private', ownerIdentity: { in: identities } })
  if (viewer.principal.role === 'owner') {
    arms.push({ visibility: 'private', ownerIdentity: null }, { visibility: 'editors' })
  } else if (viewer.editableAgentIds && viewer.editableAgentIds.size > 0) {
    arms.push({ visibility: 'editors', editorsAgentId: { in: [...viewer.editableAgentIds] } })
  }
  const providers = viewer.externalAccess?.policies.map((policy) => policy.provider) ?? []
  const scopes = viewer.externalAccess?.allowedScopes.map((scope) => scope.id) ?? []
  if (providers.length > 0 && scopes.length > 0) {
    arms.push({ visibility: 'external', externalProvider: { in: providers }, externalScopeId: { in: scopes } })
  }
  arms.push(...notesMemberArm(viewer))
  return { orgId: viewer.orgId, OR: arms }
}

/** The viewer's conversation scopes as columns, or null when they are in none. */
function conversationsOf(viewer: ArtifactViewer): { providers: string[]; scopes: string[] } | null {
  const providers = viewer.externalAccess?.policies.map((policy) => policy.provider) ?? []
  const scopes = viewer.externalAccess?.allowedScopes.map((scope) => scope.id) ?? []
  return providers.length > 0 && scopes.length > 0 ? { providers, scopes } : null
}

/** The People-with-access entries that name the viewer or a group they are in, as `principalIncludes` decides. */
function entriesIncludingWhere(viewer: ArtifactViewer): Prisma.ArtifactAccessWhereInput[] {
  const identities = [...viewer.identitySet]
  const conversations = conversationsOf(viewer)
  const entries: Prisma.ArtifactAccessWhereInput[] = [{ principal: 'organization' }]
  if (identities.length > 0) entries.push({ principal: 'identity', identity: { in: identities } })
  if (conversations) {
    entries.push({
      principal: 'conversation',
      externalProvider: { in: conversations.providers },
      externalScopeId: { in: conversations.scopes }
    })
  }
  // An organization owner edits every agent, so is in every agent's editors.
  if (viewer.principal.role === 'owner') entries.push({ principal: 'agent_editors' })
  else if (viewer.editableAgentIds && viewer.editableAgentIds.size > 0) {
    entries.push({ principal: 'agent_editors', agentId: { in: [...viewer.editableAgentIds] } })
  }
  return entries
}

/** A filter that reads the same on an artifact and on a folder, whose sharing columns share names. */
type SharedWhere = Prisma.ArtifactWhereInput & Prisma.ArtifactFolderWhereInput

/** Anyone in the conversation, for a conversation the viewer is in; null when they are in none. */
function conversationTierWhere(viewer: ArtifactViewer): SharedWhere | null {
  const conversations = conversationsOf(viewer)
  if (!conversations) return null
  return {
    generalAccess: 'conversation',
    OR: [
      { generalAccessProvider: { in: conversations.providers }, generalAccessScopeId: { in: conversations.scopes } },
      {
        generalAccessScopeId: null,
        externalProvider: { in: conversations.providers },
        externalScopeId: { in: conversations.scopes }
      }
    ]
  }
}

/** What gives the viewer a role on an artifact or folder by itself, without the folders above: `roleWithin`'s own sources and D21. */
function ownRoleArms(viewer: ArtifactViewer, includeGeneral = true): SharedWhere[] {
  const identities = [...viewer.identitySet]
  const arms: SharedWhere[] = includeGeneral ? [{ generalAccess: 'organization' }] : []
  if (identities.length > 0) arms.push({ ownerIdentity: { in: identities } })
  // A missing owner's stand-in sees a Restricted object; a wider one only through the arms below (D21).
  if (viewer.principal.role === 'owner') arms.push({ ownerIdentity: null, generalAccess: 'restricted' })
  const tier = conversationTierWhere(viewer)
  if (tier && includeGeneral) arms.push(tier)
  arms.push({ access: { some: { OR: entriesIncludingWhere(viewer) } } })
  return arms
}

/** Closure rows from `from` to the cap whose ancestor gives the viewer a role by itself (rule 9 within MAX_FOLDER_DEPTH). */
function inheritedWhere(viewer: ArtifactViewer, from: 0 | 1): Prisma.ArtifactFolderPathListRelationFilter {
  return {
    some: { depth: { gte: from, lt: from + MAX_FOLDER_DEPTH }, ancestor: { is: { OR: ownRoleArms(viewer, false) } } }
  }
}

/** The SQL projection of `artifactRoleOf(...) !== null`; the real-Postgres test holds the two to the same truth table. */
export function artifactRoleViewWhere(viewer: ArtifactViewer): Prisma.ArtifactWhereInput {
  // Any one source anywhere in the chain gives a role, so a role exists exactly when one arm holds on the item or a folder above.
  return {
    orgId: viewer.orgId,
    OR: [...ownRoleArms(viewer), ...notesMemberArm(viewer), { folder: { is: { ancestry: inheritedWhere(viewer, 0) } } }]
  }
}

/** The SQL projection of `artifactRoleOf(...) !== null` on a folder, its chain starting at its parent. */
export function folderRoleViewWhere(viewer: ArtifactViewer): Prisma.ArtifactFolderWhereInput {
  return { orgId: viewer.orgId, OR: [...ownRoleArms(viewer), { ancestry: inheritedWhere(viewer, 1) }] }
}

/** A place's own condition (§11.5); `mine` is the owner's role, so it holds only within the object's view predicate. */
function placeCondition(viewer: ArtifactViewer, place: Exclude<ArtifactPlace, 'all'>): SharedWhere {
  const identities = [...viewer.identitySet]
  const orgOwner = viewer.principal.role === 'owner'
  switch (place) {
    case 'mine': {
      // Owner is the owner's role, or an organization owner's for a missing owner, wherever they can view it (D21).
      const owned: SharedWhere[] = []
      if (identities.length > 0) owned.push({ ownerIdentity: { in: identities } })
      if (orgOwner) owned.push({ ownerIdentity: null })
      return owned.length > 0 ? { OR: owned } : { id: { in: [] } }
    }
    case 'shared': {
      const tier = conversationTierWhere(viewer)
      const through: SharedWhere[] = [
        { generalAccess: 'organization', generalAccessOverride: true },
        { access: { some: { OR: entriesIncludingWhere(viewer) } } }
      ]
      if (tier) through.push({ ...tier, generalAccessOverride: true })
      // NOT on a nullable column drops its nulls in SQL, so a missing owner is kept explicitly where it is not mine.
      const notOwned: SharedWhere =
        identities.length === 0 ? {} : { OR: [{ ownerIdentity: null }, { NOT: { ownerIdentity: { in: identities } } }] }
      return {
        orgId: viewer.orgId,
        AND: [notOwned, ...(orgOwner ? [{ ownerIdentity: { not: null } }] : []), { OR: through }]
      }
    }
    case 'org':
      return { orgId: viewer.orgId, generalAccess: 'organization' }
  }
}

/** The SQL projection of `artifactInPlace`, within what the viewer can view; the real-Postgres test holds the two together. */
export function artifactPlaceWhere(viewer: ArtifactViewer, place: ArtifactPlace): Prisma.ArtifactWhereInput {
  if (place === 'all') {
    return {
      OR: [{ AND: [artifactPlaceWhere(viewer, 'mine'), { folderId: null }] }, artifactPlaceWhere(viewer, 'shared')]
    }
  }
  const own = placeCondition(viewer, place)
  return place === 'mine' ? { AND: [artifactRoleViewWhere(viewer), own] } : { AND: [own, LISTED] }
}

/** `artifactPlaceWhere` for folders. */
export function folderPlaceWhere(viewer: ArtifactViewer, place: ArtifactPlace): Prisma.ArtifactFolderWhereInput {
  if (place === 'all') {
    return { OR: [{ AND: [folderPlaceWhere(viewer, 'mine'), { parentId: null }] }, folderPlaceWhere(viewer, 'shared')] }
  }
  const own = placeCondition(viewer, place)
  return place === 'mine' ? { AND: [folderRoleViewWhere(viewer), own] } : own
}

/** An entry as `artifact_access` columns, for a nested create under its artifact. */
export function accessRowOf(orgId: string, entry: ArtifactAccessEntry, createdByIdentity: string | null = null) {
  const { principal, role } = entry
  const base = { id: randomUUID(), orgId, principalKey: principalKey(principal), role, createdByIdentity }
  switch (principal.kind) {
    case 'identity':
      return { ...base, principal: 'identity' as const, identity: principal.identity }
    case 'organization':
      return { ...base, principal: 'organization' as const }
    case 'conversation':
      return {
        ...base,
        principal: 'conversation' as const,
        externalProvider: principal.provider,
        externalScopeId: principal.scopeId
      }
    case 'agentEditors':
      return { ...base, principal: 'agent_editors' as const, agentId: principal.agentId }
  }
}

/** `artifact_access` rows as the role function's entries. */
export function entriesOf(rows: readonly ArtifactAccess[]): ArtifactAccessEntry[] {
  return rows.flatMap((entry) => {
    const principal = toPrincipal(entry)
    return principal ? [{ principal, role: entry.role }] : []
  })
}

/** One `artifact_access` row's principal; null only for a row the CHECK would have refused. */
function toPrincipal(row: ArtifactAccess): ArtifactPrincipal | null {
  switch (row.principal) {
    case 'identity':
      return row.identity === null ? null : { kind: 'identity', identity: row.identity }
    case 'organization':
      return { kind: 'organization' }
    case 'conversation':
      return row.externalProvider === null || row.externalScopeId === null
        ? null
        : { kind: 'conversation', provider: row.externalProvider, scopeId: row.externalScopeId }
    case 'agent_editors':
      return row.agentId === null ? null : { kind: 'agentEditors', agentId: row.agentId }
  }
}

/** `ArtifactListFilter` as SQL, ANDed onto the audience predicate. */
export function artifactFilterWhere(filter: ArtifactListFilter): Prisma.ArtifactWhereInput[] {
  const where: Prisma.ArtifactWhereInput[] = []
  if (filter.producedByAgentId) {
    where.push({ revisions: { some: { producedByAgentId: filter.producedByAgentId, state: 'ready' } } })
  }
  if (filter.publiclyShared) where.push({ shares: { some: { kind: 'latest', audience: 'public', revokedAt: null } } })
  if (filter.folderId !== undefined) where.push({ folderId: filter.folderId })
  if (filter.notes === false) where.push({ notesAgentId: null })
  else if (filter.notes) {
    where.push({
      notesAgentId: { not: null },
      // Notes with no ready revision do not open, so they are not listed.
      latestRevision: { gt: 0 },
      ...(filter.notes.kind ? { notesKind: filter.notes.kind } : {})
    })
    // With meetings off, meeting notes are not listed (meeting-notetaker.md §8.1); NOT drops nulls, which notes never have.
    if (filter.notes.meetings === false) where.push({ NOT: { notesKind: 'meeting' } })
  }
  return where
}

/** The SQL projection of `agentCanReachArtifact`; null when the session reaches nothing. */
export function artifactReachWhere(
  session: ArtifactReachSession,
  sessionOwner: ArtifactViewer | undefined
): Prisma.ArtifactWhereInput | null {
  // A notes run reaches its own notes and nothing else (notes.md §5).
  if (session.notesSource)
    return { orgId: session.orgId, ...notesWhere(artifactNotesSourceOf(session.agentId, session.notesSource)) }
  switch (session.visibility) {
    case 'private':
      return sessionOwner && sessionOwner.orgId === session.orgId ? artifactViewWhere(sessionOwner) : null
    case 'org':
    case 'schedule':
      return { orgId: session.orgId, visibility: 'org' }
    case 'editors':
      return {
        orgId: session.orgId,
        OR: [{ visibility: 'org' }, { visibility: 'editors', editorsAgentId: session.agentId }]
      }
    case 'external':
      if (session.externalResolution !== 'settled' || !session.externalProvider || !session.externalScopeId) return null
      return {
        orgId: session.orgId,
        visibility: 'external',
        externalProvider: session.externalProvider,
        externalScopeId: session.externalScopeId
      }
  }
}

/** A `user:` owner who is no longer a member owns nothing new (§6.3); the key-share lock orders this against a removal. */
export async function memberOwnerIdentity(tx: PrismaLike, orgId: string, ownerIdentity: string | null) {
  if (!ownerIdentity?.startsWith('user:')) return ownerIdentity
  const member = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "membership" WHERE "orgId" = ${orgId} AND "userId" = ${ownerIdentity.slice('user:'.length)}
    FOR KEY SHARE`
  return member.length > 0 ? ownerIdentity : null
}

/** The artifact's row with its entries under its row lock; null when it is gone. */
async function lockedArtifact(tx: PrismaLike, orgId: string, id: string): Promise<ArtifactRow | null> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "artifact" WHERE "id" = ${id}::uuid AND "orgId" = ${orgId} FOR UPDATE`
  if (locked.length === 0) return null
  return tx.artifact.findUniqueOrThrow({ where: { id }, include: WITH_ACCESS })
}

/** The sharing fields a transition reads, of an artifact or a folder. */
export function sharingStateOf(record: Omit<ArtifactFolderSharingRecord, 'id' | 'name'>): SharingState {
  return {
    generalAccess: record.generalAccess,
    generalAccessRole: record.generalAccessRole,
    generalAccessOverride: record.generalAccessOverride,
    listed: record.listed,
    editorsCanShare: record.editorsCanShare,
    entries: record.accessEntries,
    externalProvider: record.generalAccessProvider ?? record.externalProvider,
    externalScopeId: record.generalAccessScopeId ?? record.externalScopeId
  }
}

/** Make the locked artifact's or folder's `artifact_access` rows match `entries`: drop the missing, add the new, set changed roles. */
export async function writeEntries(
  tx: PrismaLike,
  orgId: string,
  row: { id: string; access: ArtifactAccess[] },
  entries: readonly ArtifactAccessEntry[],
  byIdentity: string | null,
  object: 'artifactId' | 'folderId' = 'artifactId'
): Promise<void> {
  const nextKeys = new Map(entries.map((entry) => [principalKey(entry.principal), entry]))
  const stale = row.access.filter((entry) => !nextKeys.has(entry.principalKey)).map((entry) => entry.id)
  if (stale.length > 0) await tx.artifactAccess.deleteMany({ where: { id: { in: stale } } })
  for (const [key, entry] of nextKeys) {
    const existing = row.access.find((found) => found.principalKey === key)
    if (!existing) {
      await tx.artifactAccess.create({ data: { [object]: row.id, ...accessRowOf(orgId, entry, byIdentity) } })
    } else if (existing.role !== entry.role) {
      await tx.artifactAccess.update({ where: { id: existing.id }, data: { role: entry.role } })
    }
  }
}

/** The artifacts forked from one revision, as a Prisma filter. */
const forkOf = (source: ArtifactRevisionKey) => ({
  orgId: source.orgId,
  forkedFromArtifactId: source.artifactId,
  forkedFromRevision: source.number
})

/** Under a share lock on the source's row, which a deletion or a retention removal must wait for: whether the revision is still ready. */
async function holdSource(tx: PrismaLike, source: ArtifactRevisionKey): Promise<boolean> {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "artifact" WHERE "id" = ${source.artifactId}::uuid AND "orgId" = ${source.orgId} FOR SHARE`
  if (locked.length === 0) return false
  const revision = await tx.artifactRevision.findUnique({
    where: { artifactId_number: { artifactId: source.artifactId, number: source.number } },
    select: { state: true }
  })
  return revision?.state === 'ready'
}

/** The organization's notes folder of `kind`, made at its first notes of that kind: top level, restricted, owned by its owners (notes.md D12). */
async function notesFolderId(tx: PrismaLike, orgId: string, kind: NotesFolderKind): Promise<string> {
  const id = randomUUID()
  const made = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO "artifact_folder" ("id", "orgId", "name", "kind") VALUES (${id}::uuid, ${orgId}, ${NOTES_FOLDER_NAMES[kind]}, ${kind})
    ON CONFLICT ("orgId", "kind") DO NOTHING RETURNING "id"`
  if (made.length > 0) {
    await tx.$executeRaw`
      INSERT INTO "artifact_folder_path" ("ancestorId", "descendantId", "depth") VALUES (${id}::uuid, ${id}::uuid, 0)`
    return id
  }
  const found = await tx.artifactFolder.findUniqueOrThrow({
    where: { orgId_kind: { orgId, kind } },
    select: { id: true }
  })
  return found.id
}

/** The next revision number, from the artifact's counter and never the highest row, so a removed unfinished revision's number is not reused. */
async function nextNumber(tx: PrismaLike, artifactId: string): Promise<number> {
  const allocated = await tx.$queryRaw<Array<{ number: number }>>`
    UPDATE "artifact" SET "revisionCounter" = GREATEST("revisionCounter",
      (SELECT COALESCE(MAX("number"), 0) FROM "artifact_revision" WHERE "artifactId" = ${artifactId}::uuid)) + 1
    WHERE "id" = ${artifactId}::uuid RETURNING "revisionCounter" AS "number"`
  return allocated[0]!.number
}

export class PgArtifactRepo implements ArtifactRepo {
  constructor(private readonly db: PrismaLike) {}

  async recorded(producedByAgentId: string, idempotencyKey: string): Promise<ArtifactPublishResult | null> {
    const row = await this.db.artifactRevision.findUnique({
      where: { producedByAgentId_idempotencyKey: { producedByAgentId, idempotencyKey } },
      include: { artifact: { include: WITH_ACCESS } }
    })
    if (!row) return null
    const { artifact, ...rest } = row
    return { artifact: toArtifact(artifact), revision: toRevision(rest), replayed: true }
  }

  /** What was recorded under a key no session published, whichever agent it names; a partial unique index backs it. */
  private async recordedByKey(orgId: string, idempotencyKey: string): Promise<ArtifactPublishResult | null> {
    const row = await this.db.artifactRevision.findFirst({
      where: { idempotencyKey, producedInSessionId: null, artifact: { orgId } },
      include: { artifact: { include: WITH_ACCESS } }
    })
    if (!row) return null
    const { artifact, ...rest } = row
    return { artifact: toArtifact(artifact), revision: toRevision(rest), replayed: true }
  }

  private async replayFor(
    orgId: string,
    revision: NewArtifactRevision,
    matches: (found: ArtifactPublishResult) => boolean
  ): Promise<ArtifactPublishResult | null> {
    const found =
      revision.producedByAgentId === null
        ? await this.recordedByKey(orgId, revision.idempotencyKey)
        : await this.recorded(revision.producedByAgentId, revision.idempotencyKey)
    if (found && !matches(found)) throw new ArtifactIdempotencyConflictError()
    return found
  }

  async create(
    artifact: NewArtifact,
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult> {
    // A first publish's replay must be the revision 1 of an artifact, never a later append.
    const isFirst = (found: ArtifactPublishResult) => found.revision.number === 1
    const replayed = await this.replayFor(artifact.orgId, revision, isFirst)
    if (replayed) return replayed
    try {
      return await withAmbientTx(this.db, (tx) => this.insertFirst(tx, artifact, revision, limits))
    } catch (err) {
      // A same-key begin that committed while this one waited is a replay, even when it filled the total or the last upload slot.
      const replayable =
        isUniqueViolation(err) || err instanceof ArtifactOrgLimitError || err instanceof ArtifactPendingUploadsError
      if (!replayable) throw err
      const raced = await this.replayFor(artifact.orgId, revision, isFirst)
      if (raced) return raced
      throw err
    }
  }

  async createFork(
    source: ArtifactRevisionKey,
    artifact: NewArtifact & { forkedFrom: { artifactId: string; revision: number } },
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult | null> {
    // A replay must be revision 1 of a fork of the same source revision.
    const sameFork = (found: ArtifactPublishResult) =>
      found.revision.number === 1 &&
      found.artifact.orgId === artifact.orgId &&
      found.artifact.forkedFromArtifactId === source.artifactId &&
      found.artifact.forkedFromRevision === source.number
    // Looked up by key alone, whichever agent the earlier click picked.
    const replay = async () => {
      const result = await this.recordedByKey(artifact.orgId, revision.idempotencyKey)
      if (!result) return null
      if (!sameFork(result)) throw new ArtifactIdempotencyConflictError()
      return result
    }
    const replayed = await replay()
    if (replayed) return replayed
    try {
      return await withAmbientTx(this.db, async (tx) => {
        await holdArtifactTree(tx, artifact.orgId)
        // The source's row lock comes before the organization's, as an append takes them; retention now sees this fork.
        if (!(await holdSource(tx, source))) return null
        return await this.insertFirst(tx, artifact, revision, limits)
      })
    } catch (err) {
      if (!isUniqueViolation(err) && !(err instanceof ArtifactOrgLimitError)) throw err
      const raced = await replay()
      if (raced) return raced
      throw err
    }
  }

  /** A new artifact and its pending revision 1, held to the organization total, in the caller's transaction. */
  private async insertFirst(
    tx: PrismaLike,
    artifact: NewArtifact,
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult> {
    const id = randomUUID()
    await holdArtifactTree(tx, artifact.orgId)
    await holdPendingUploads(tx, artifact.orgId, revision.initiatedBy, limits)
    await holdOrgTotal(tx, artifact.orgId, manifestBytes(revision.manifest), limits)
    const sharing = artifact.sharing ?? migratedSharing(artifact, null)
    // A share lock keeps the folder until this commits; one deleted meanwhile leaves the artifact at the top level (§15).
    let folderId: string | null = null
    if (artifact.folderId) {
      const held = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "artifact_folder" WHERE "id" = ${artifact.folderId}::uuid AND "orgId" = ${artifact.orgId} FOR SHARE`
      folderId = held[0]?.id ?? null
    }
    await tx.artifact.create({
      include: WITH_ACCESS,
      data: {
        generalAccessOverride: folderId === null || artifact.notesSource != null,
        generalAccessProvider: artifact.externalProvider,
        generalAccessScopeId: artifact.externalScopeId,
        generalAccess: sharing.generalAccess,
        generalAccessRole: sharing.generalAccessRole,
        listed: sharing.listed,
        editorsCanShare: sharing.editorsCanShare,
        access: { create: sharing.entries.map((entry) => accessRowOf(artifact.orgId, entry)) },
        id,
        orgId: artifact.orgId,
        title: artifact.title,
        ownerIdentity: await memberOwnerIdentity(tx, artifact.orgId, artifact.ownerIdentity),
        visibility: artifact.visibility,
        externalProvider: artifact.externalProvider,
        externalScopeId: artifact.externalScopeId,
        editorsAgentId: artifact.editorsAgentId,
        originSessionId: artifact.originSessionId,
        producedByAgentId: revision.producedByAgentId,
        revisionCounter: 1,
        forkedFromArtifactId: artifact.forkedFrom?.artifactId ?? null,
        forkedFromRevision: artifact.forkedFrom?.revision ?? null,
        folderId,
        ...(artifact.notesSource
          ? {
              ...notesWhere(artifact.notesSource),
              notesKind: artifact.notesSource.kind,
              folderId: await notesFolderId(tx, artifact.orgId, notesFolderKindOf(artifact.notesSource)),
              ...(artifact.notesMembers?.length
                ? { notesMembers: { create: [...new Set(artifact.notesMembers)].map((userId) => ({ userId })) } }
                : {})
            }
          : {})
      }
    })
    const retention = await daemonRetention(tx, revision.publishedByDaemonId)
    const first = await tx.artifactRevision.create({
      data: { ...revisionData(revision, id, 1, retention), baseRevision: null }
    })
    await refreshArtifactGeneralAccess(tx, artifact.orgId, id)
    const created = await tx.artifact.findUniqueOrThrow({ where: { id }, include: WITH_ACCESS })
    return { artifact: toArtifact(created), revision: toRevision(first), replayed: false }
  }

  async appendRevision(
    orgId: string,
    artifactId: string,
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult | null> {
    const sameArtifact = (found: ArtifactPublishResult) =>
      found.artifact.id === artifactId && found.artifact.orgId === orgId
    const replayed = await this.replayFor(orgId, revision, sameArtifact)
    if (replayed) return replayed
    try {
      return await withAmbientTx(this.db, async (tx) => {
        // The row lock serializes number allocation and the base check between concurrent publishes to one artifact.
        const locked = await tx.$queryRaw<Array<{ latestRevision: number }>>`
          SELECT "latestRevision" FROM "artifact" WHERE "id" = ${artifactId}::uuid AND "orgId" = ${orgId} FOR UPDATE`
        const latestRevision = locked[0]?.latestRevision
        if (latestRevision === undefined) return null
        if (revision.baseRevision !== null && revision.baseRevision !== latestRevision) {
          throw new ArtifactStaleBaseError(latestRevision)
        }
        // Taken after the artifact's row lock and never before it, so two appends cannot deadlock.
        await holdOrgTotal(tx, orgId, manifestBytes(revision.manifest), limits)
        const retention = await daemonRetention(tx, revision.publishedByDaemonId)
        const appended = await tx.artifactRevision.create({
          data: revisionData(revision, artifactId, await nextNumber(tx, artifactId), retention)
        })
        const current = await tx.artifact.findUniqueOrThrow({ where: { id: artifactId }, include: WITH_ACCESS })
        return { artifact: toArtifact(current), revision: toRevision(appended), replayed: false }
      })
    } catch (err) {
      // A same-key begin that committed, or even completed, while this one waited is a replay, not a stale base or a full total.
      const replayable =
        isUniqueViolation(err) || err instanceof ArtifactOrgLimitError || err instanceof ArtifactStaleBaseError
      if (!replayable) throw err
      const raced = await this.replayFor(orgId, revision, sameArtifact)
      if (raced) return raced
      throw err
    }
  }

  async restoreRevision(
    source: ArtifactRevisionKey,
    revision: NewArtifactRevision & { baseRevision: number },
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult | null> {
    const { orgId, artifactId } = source
    // Looked up by key alone, as a fork made at the click is.
    const replay = async () => {
      const found = await this.recordedByKey(orgId, revision.idempotencyKey)
      if (found && found.artifact.id !== artifactId) throw new ArtifactIdempotencyConflictError()
      return found
    }
    const replayed = await replay()
    if (replayed) return replayed
    try {
      return await withAmbientTx(this.db, async (tx) => {
        // The same row lock as an append, so the base check and the number agree with every publish (§5.6).
        const locked = await tx.$queryRaw<Array<{ latestRevision: number }>>`
          SELECT "latestRevision" FROM "artifact" WHERE "id" = ${artifactId}::uuid AND "orgId" = ${orgId} FOR UPDATE`
        const latestRevision = locked[0]?.latestRevision
        if (latestRevision === undefined) return null
        if (revision.baseRevision !== latestRevision) throw new ArtifactStaleBaseError(latestRevision)
        const from = await tx.artifactRevision.findUnique({
          where: { artifactId_number: { artifactId, number: source.number } }
        })
        if (from?.state !== 'ready') return null
        await holdOrgTotal(tx, orgId, manifestBytes(revision.manifest), limits)
        // It ages as the revision it restores, by that revision's daemon (§10.1).
        const restored = await tx.artifactRevision.create({
          data: {
            ...revisionData(revision, artifactId, await nextNumber(tx, artifactId), from.publishedRetention),
            publishedByDaemonId: from.publishedByDaemonId
          }
        })
        const current = await tx.artifact.findUniqueOrThrow({ where: { id: artifactId }, include: WITH_ACCESS })
        return { artifact: toArtifact(current), revision: toRevision(restored), replayed: false }
      })
    } catch (err) {
      // A same-key restore that committed while this one waited is a replay, not a stale base or a full total.
      const replayable =
        isUniqueViolation(err) || err instanceof ArtifactOrgLimitError || err instanceof ArtifactStaleBaseError
      if (!replayable) throw err
      const raced = await replay()
      if (raced) return raced
      throw err
    }
  }

  async markReady(
    orgId: string,
    artifactId: string,
    number: number,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactCompletion | null> {
    const settled = await withAmbientTx(this.db, (tx) => this.settle(tx, orgId, artifactId, number, { limits }))
    return settled === 'source-gone' ? null : settled
  }

  async markForkReady(
    orgId: string,
    artifactId: string,
    source: ArtifactRevisionKey
  ): Promise<ArtifactCompletion | 'source-gone' | null> {
    // The fork's row first, then the source's: a deletion committed before this wins and the fork fails (D13).
    return withAmbientTx(this.db, (tx) => this.settle(tx, orgId, artifactId, 1, { ok: () => holdSource(tx, source) }))
  }

  /** Under the artifact's row lock, mark a pending revision ready or close it; `ok` is asked once the lock is held, and an upload that stopped counting is held to the total again. */
  private async settle(
    tx: PrismaLike,
    orgId: string,
    artifactId: string,
    number: number,
    { ok, limits }: { ok?: () => Promise<boolean>; limits?: ArtifactPublishLimits | undefined }
  ): Promise<ArtifactCompletion | 'source-gone' | null> {
    // The same row lock as begin, so of two updates that both passed begin only the first to complete is ready.
    const locked = await tx.$queryRaw<Array<{ latestRevision: number }>>`
      SELECT "latestRevision" FROM "artifact" WHERE "id" = ${artifactId}::uuid AND "orgId" = ${orgId} FOR UPDATE`
    const latestRevision = locked[0]?.latestRevision
    if (latestRevision === undefined) return null
    const revision = await tx.artifactRevision.findUnique({
      where: { artifactId_number: { artifactId, number } },
      select: {
        id: true,
        state: true,
        baseRevision: true,
        totalBytes: true,
        idempotencyKey: true
      }
    })
    if (!revision) return null
    let state = revision.state
    if (state === 'pending' && ok && !(await ok())) return 'source-gone'
    if (state === 'pending') {
      // A base must still be the latest; a replacement must find no higher revision ready, so `latestRevision` only moves forward.
      const current =
        revision.baseRevision === null ? latestRevision < number : revision.baseRevision === latestRevision
      if (current) {
        if (recountsUpload(revision, limits)) await holdOrgTotal(tx, orgId, revision.totalBytes, limits, revision.id)
        await tx.artifactRevision.update({ where: { id: revision.id }, data: { state: 'ready' } })
        await tx.$executeRaw`
          UPDATE "artifact" SET "latestRevision" = ${number}, "updatedAt" = now()
          WHERE "id" = ${artifactId}::uuid AND "latestRevision" < ${number}`
        state = 'ready'
      } else {
        // Closed and its key released, so the same content can start a new revision; it never opens and counts no bytes.
        await tx.artifactRevision.update({
          where: { id: revision.id },
          data: { state: 'closed', idempotencyKey: null }
        })
        state = 'closed'
      }
    }
    const row = await tx.artifact.findUniqueOrThrow({ where: { id: artifactId }, include: WITH_ACCESS })
    return { artifact: toArtifact(row), state, settled: revision.state === 'pending' }
  }

  async get(orgId: string, id: string): Promise<ArtifactRecord | null> {
    const row = await this.db.artifact.findFirst({ where: { id, orgId }, include: WITH_ACCESS })
    return row ? toArtifact(row) : null
  }

  async getRevision(orgId: string, artifactId: string, number: number): Promise<ArtifactRevisionRecord | null> {
    const row = await this.db.artifactRevision.findFirst({ where: { artifactId, number, artifact: { orgId } } })
    return row ? toRevision(row) : null
  }

  async listRevisions(orgId: string, artifactId: string): Promise<ArtifactRevisionRecord[]> {
    const rows = await this.db.artifactRevision.findMany({
      where: { artifactId, state: 'ready', artifact: { orgId } },
      orderBy: { number: 'desc' }
    })
    return rows.map(toRevision)
  }

  async rename(orgId: string, id: string, title: string): Promise<ArtifactRecord | null> {
    return this.updateWhere({ id, orgId }, { title })
  }

  async setVisibility(orgId: string, id: string, visibility: 'private' | 'org'): Promise<ArtifactRecord | null> {
    const moved = await this.updateWhere({ id, orgId, visibility: { in: ['private', 'org'] } }, { visibility })
    return moved && this.changeSharing(orgId, id, (state) => sharingAfterAudienceWrite(state, visibility))
  }

  async update(
    orgId: string,
    id: string,
    expected: Pick<ArtifactAudience, 'visibility' | 'ownerIdentity'>,
    change: ArtifactChange
  ): Promise<ArtifactRecord | null> {
    return this.updateWhere(
      { id, orgId, visibility: expected.visibility, ownerIdentity: expected.ownerIdentity },
      {
        ...(change.title !== undefined ? { title: change.title } : {}),
        ...(change.visibility !== undefined ? { visibility: change.visibility } : {})
      }
    )
  }

  async deleteRecording(
    orgId: string,
    id: string,
    at: { deletedAt: Date; purgeAfter: Date }
  ): Promise<ArtifactDeletionRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      // The row lock orders this after any append in flight, so a pending revision's keys are recorded too.
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "artifact" WHERE "id" = ${id}::uuid AND "orgId" = ${orgId} FOR UPDATE`
      if (locked.length === 0) return null
      const revisions = await tx.artifactRevision.findMany({
        where: { artifactId: id },
        select: { storagePrefix: true, manifest: true }
      })
      const objectKeys = revisions.flatMap(objectKeysOf)
      const recorded = await tx.artifactDeletion.create({ data: { id, orgId, objectKeys, ...at } })
      // Revisions and shares cascade, so every read, list and share link answers as absent from here on.
      await tx.artifact.delete({ where: { id } })
      return toDeletion(recorded)
    })
  }

  async expiredRevisions(now: Date, limit: number): Promise<ArtifactRevisionKey[]> {
    // The SQL projection of `revisionExpired`; the integration test holds the two to the same cases.
    return this.db.$queryRaw<ArtifactRevisionKey[]>`
      SELECT a."orgId", r."artifactId", r."number"
      FROM "artifact_revision" r
      JOIN "artifact" a ON a."id" = r."artifactId"
      LEFT JOIN "daemon" d ON d."id" = r."publishedByDaemonId"
      CROSS JOIN LATERAL (
        SELECT substring(COALESCE(d."sessionRetention", r."publishedRetention") FROM ${RETENTION_DAYS_SQL})::int AS days
      ) w
      WHERE r."state" = 'ready'
        AND r."createdAt" < ${new Date(now.getTime() - SHORTEST_RETENTION_MS)}
        AND r."number" < a."latestRevision"
        AND w.days IS NOT NULL
        AND r."createdAt" + make_interval(days => w.days) < ${now}
        AND NOT EXISTS (
          SELECT 1 FROM "artifact" f JOIN "artifact_revision" fr ON fr."artifactId" = f."id"
          WHERE f."forkedFromArtifactId" = r."artifactId" AND f."forkedFromRevision" = r."number"
            AND fr."state" = 'pending' AND fr."producedInSessionId" IS NULL
        )
      ORDER BY r."createdAt", r."id"
      LIMIT ${limit}`
  }

  async expireRecording(
    key: ArtifactRevisionKey,
    at: { deletedAt: Date; purgeAfter: Date },
    expired: (facts: RevisionRetentionFacts) => boolean
  ): Promise<ArtifactDeletionRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      // The row lock orders this against a share being created on the revision, which takes the share lock.
      const locked = await tx.$queryRaw<Array<{ latestRevision: number }>>`
        SELECT "latestRevision" FROM "artifact"
        WHERE "id" = ${key.artifactId}::uuid AND "orgId" = ${key.orgId} FOR UPDATE`
      const latestRevision = locked[0]?.latestRevision
      if (latestRevision === undefined) return null
      const revision = await tx.artifactRevision.findUnique({
        where: { artifactId_number: { artifactId: key.artifactId, number: key.number } }
      })
      if (!revision) return null
      const [daemon, copyingForks] = await Promise.all([
        revision.publishedByDaemonId
          ? tx.daemon.findUnique({ where: { id: revision.publishedByDaemonId }, select: { sessionRetention: true } })
          : null,
        // A fork made at the click holds its source while it copies; it takes this row's lock first (§11.7).
        tx.artifactRevision.count({ where: { state: 'pending', producedInSessionId: null, artifact: forkOf(key) } })
      ])
      const facts: RevisionRetentionFacts = {
        state: revision.state,
        number: revision.number,
        createdAt: revision.createdAt,
        latestRevision,
        retention: daemon?.sessionRetention ?? revision.publishedRetention,
        heldByFork: copyingForks > 0
      }
      if (!expired(facts)) return null
      const recorded = await tx.artifactDeletion.create({
        data: { id: revision.id, orgId: key.orgId, objectKeys: objectKeysOf(revision), ...at }
      })
      // Revoked shares on it stay, so their links keep answering as revoked until the artifact is deleted.
      await tx.artifactRevision.delete({ where: { id: revision.id } })
      return toDeletion(recorded)
    })
  }

  async touchUploads(
    orgId: string,
    artifactId: string,
    number: number,
    at: Date,
    limits?: ArtifactPublishLimits
  ): Promise<boolean> {
    // A row the reaper removed, or one that settled, matches nothing, so the replay signs no PUT for it.
    const where = { artifactId, number, state: 'pending', artifact: { orgId } } as const
    return withAmbientTx(this.db, async (tx) => {
      const pending = await tx.artifactRevision.findFirst({
        where,
        select: { id: true, totalBytes: true, idempotencyKey: true }
      })
      if (!pending) return false
      if (recountsUpload(pending, limits)) await holdOrgTotal(tx, orgId, pending.totalBytes, limits, pending.id)
      const touched = await tx.artifactRevision.updateMany({ where, data: { uploadsSignedAt: at } })
      return touched.count > 0
    })
  }

  async unfinishedRevisions(signedBefore: Date, limit: number): Promise<ArtifactRevisionKey[]> {
    // The SQL projection of `unfinishedRevisionExpired`; the integration test holds the two to the same cases.
    return this.db.$queryRaw<ArtifactRevisionKey[]>`
      SELECT a."orgId", r."artifactId", r."number"
      FROM "artifact_revision" r
      JOIN "artifact" a ON a."id" = r."artifactId"
      WHERE r."state" IN ('pending', 'closed') AND r."uploadsSignedAt" < ${signedBefore}
      ORDER BY r."uploadsSignedAt", r."id"
      LIMIT ${limit}`
  }

  async removeUnfinished(
    key: ArtifactRevisionKey,
    at: { deletedAt: Date; purgeAfter: Date },
    expired: (facts: UnfinishedRevisionFacts) => boolean
  ): Promise<ArtifactDeletionRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      // The row lock orders this against a completion, which settles the revision under the same lock.
      const locked = await tx.$queryRaw<Array<{ latestRevision: number }>>`
        SELECT "latestRevision" FROM "artifact"
        WHERE "id" = ${key.artifactId}::uuid AND "orgId" = ${key.orgId} FOR UPDATE`
      const latestRevision = locked[0]?.latestRevision
      if (latestRevision === undefined) return null
      const revision = await tx.artifactRevision.findUnique({
        where: { artifactId_number: { artifactId: key.artifactId, number: key.number } }
      })
      if (!revision || !expired({ state: revision.state, uploadsSignedAt: revision.uploadsSignedAt })) return null
      // A replay stamps without the artifact's lock, so the delete matches only the stamp that was judged.
      const removed = await tx.artifactRevision.deleteMany({
        where: { id: revision.id, state: { in: ['pending', 'closed'] }, uploadsSignedAt: revision.uploadsSignedAt }
      })
      if (removed.count === 0) return null
      const recorded = await tx.artifactDeletion.create({
        data: { id: revision.id, orgId: key.orgId, objectKeys: objectKeysOf(revision), ...at }
      })
      // An artifact that never had a ready revision was never listed or readable, so it goes with its last revision.
      if (latestRevision === 0 && (await tx.artifactRevision.count({ where: { artifactId: key.artifactId } })) === 0) {
        await tx.artifact.delete({ where: { id: key.artifactId } })
      }
      return toDeletion(recorded)
    })
  }

  async dueDeletions(now: Date, limit: number): Promise<ArtifactDeletionRecord[]> {
    const rows = await this.db.artifactDeletion.findMany({
      where: { OR: [{ sweptAt: null }, { purgeAfter: { lte: now } }] },
      orderBy: [{ deletedAt: 'asc' }, { id: 'asc' }],
      take: limit
    })
    return rows.map(toDeletion)
  }

  async markDeletionSwept(id: string, at: Date): Promise<void> {
    await this.db.artifactDeletion.updateMany({ where: { id }, data: { sweptAt: at } })
  }

  async dropDeletion(id: string): Promise<void> {
    await this.db.artifactDeletion.deleteMany({ where: { id } })
  }

  async listVisible(
    viewer: ArtifactViewer,
    page: ArtifactPageQuery,
    filter: ArtifactListFilter = {}
  ): Promise<ArtifactRecord[]> {
    const place = filter.place ? [artifactPlaceWhere(viewer, filter.place)] : []
    const where = [artifactRoleViewWhere(viewer), listedWhere(viewer), ...place, ...artifactFilterWhere(filter)]
    return this.page({ AND: where }, page)
  }

  async listForOrganization(orgId: string, page: ArtifactPageQuery, ownerIdentity?: string): Promise<ArtifactRecord[]> {
    const open = { generalAccess: { in: [...ORGANIZATION_READ_TIERS] } }
    return this.page({ AND: [{ orgId }, { OR: [open, ...(ownerIdentity ? [{ ownerIdentity }] : [])] }, LISTED] }, page)
  }

  async audienceKeys(orgId: string): Promise<ArtifactAudienceKeys> {
    // The scopes and agents general access and the lists name, folders' included, so a list read in SQL has every provider answer it needs.
    const [conversations, folderConversations, scopeEntries, agentEntries] = await Promise.all([
      this.db.artifact.findMany({
        where: { orgId, generalAccess: 'conversation' },
        select: { externalScopeId: true, generalAccessScopeId: true },
        distinct: ['externalScopeId', 'generalAccessScopeId']
      }),
      this.db.artifactFolder.findMany({
        where: { orgId, generalAccess: 'conversation' },
        select: { externalScopeId: true, generalAccessScopeId: true },
        distinct: ['externalScopeId', 'generalAccessScopeId']
      }),
      this.db.artifactAccess.findMany({
        where: { orgId, principal: 'conversation', externalScopeId: { not: null } },
        select: { externalScopeId: true },
        distinct: ['externalScopeId']
      }),
      this.db.artifactAccess.findMany({
        where: { orgId, principal: 'agent_editors', agentId: { not: null } },
        select: { agentId: true },
        distinct: ['agentId']
      })
    ])
    const scopes = [
      ...conversations.map((row) => row.generalAccessScopeId ?? row.externalScopeId),
      ...folderConversations.map((row) => row.generalAccessScopeId ?? row.externalScopeId),
      ...scopeEntries.map((row) => row.externalScopeId)
    ].filter((scope): scope is string => scope !== null)
    return {
      externalScopeIds: [...new Set(scopes)],
      editorsAgentIds: agentEntries.flatMap((row) => (row.agentId ? [row.agentId] : []))
    }
  }

  async latestRevisions(
    orgId: string,
    artifacts: ReadonlyArray<Pick<ArtifactRecord, 'id' | 'latestRevision'>>
  ): Promise<ArtifactRevisionRecord[]> {
    if (artifacts.length === 0) return []
    const rows = await this.db.artifactRevision.findMany({
      where: {
        artifact: { orgId },
        OR: artifacts.map((artifact) => ({ artifactId: artifact.id, number: artifact.latestRevision }))
      }
    })
    return rows.map(toRevision)
  }

  async revisionsInitiatedBy(
    orgId: string,
    artifactIds: readonly string[],
    identities: Iterable<string>
  ): Promise<ArtifactRevisionRecord[]> {
    const initiators = [...identities]
    if (artifactIds.length === 0 || initiators.length === 0) return []
    const rows = await this.db.artifactRevision.findMany({
      where: {
        artifact: { orgId },
        artifactId: { in: [...artifactIds] },
        state: 'ready',
        initiatedBy: { in: initiators },
        producedInSessionId: { not: null }
      },
      orderBy: { number: 'desc' }
    })
    return rows.map(toRevision)
  }

  async listReachable(
    session: ArtifactReachSession,
    sessionOwner: ArtifactViewer | undefined,
    page: ArtifactPageQuery
  ): Promise<ArtifactRecord[]> {
    const where = artifactReachWhere(session, sessionOwner)
    return where ? this.page(where, page) : []
  }

  async changeSharing(
    orgId: string,
    id: string,
    change: (state: SharingState, latestLink: ArtifactShareAudience | null) => SharingState,
    byIdentity?: string,
    observe?: SharingObserver<ArtifactRecord>
  ): Promise<ArtifactRecord | null> {
    return withAmbientTx(this.db, async (tx) => {
      await holdArtifactTree(tx, orgId)
      const row = await lockedArtifact(tx, orgId, id)
      if (!row) return null
      // The `latest` link as it stands now, read under the lock, so a delayed caller never acts on a link already changed.
      const link = await tx.artifactShare.findFirst({
        where: { artifactId: id, kind: 'latest', legacy: false },
        select: { audience: true, revokedAt: true }
      })
      const before = toArtifact(row)
      const current = sharingStateOf(before)
      const next = change(current, link && link.revokedAt === null ? link.audience : null)
      if (sameSharing(current, next)) return before
      await writeEntries(tx, orgId, row, next.entries, byIdentity ?? null)
      const updated = await tx.artifact.update({
        where: { id },
        include: WITH_ACCESS,
        data: {
          generalAccessOverride: next.generalAccessOverride ?? true,
          generalAccessProvider: next.externalProvider,
          generalAccessScopeId: next.externalScopeId,
          generalAccessSourceId: next.generalAccessOverride !== false ? null : row.generalAccessSourceId,
          generalAccess: next.generalAccess,
          generalAccessRole: next.generalAccessRole,
          listed: next.listed,
          editorsCanShare: next.editorsCanShare,
          updatedAt: new Date()
        }
      })
      const after = toArtifact(updated)
      observe?.(before, after)
      return after
    })
  }

  async transferOwnership(
    orgId: string,
    id: string,
    from: string | null,
    to: string,
    observe?: SharingObserver<ArtifactRecord>
  ): Promise<ArtifactTransferResult | null> {
    return withAmbientTx(this.db, async (tx) => {
      const row = await lockedArtifact(tx, orgId, id)
      if (!row) return null
      if (row.ownerIdentity !== from) return { state: 'changed' }
      const key = principalKey({ kind: 'identity', identity: to })
      if (!row.access.some((entry) => entry.principalKey === key)) return { state: 'not-on-list' }
      if ((await memberOwnerIdentity(tx, orgId, to)) !== to) return { state: 'not-a-member' }
      await writeEntries(tx, orgId, row, entriesAfterTransfer(entriesOf(row.access), from, to), null)
      const updated = await tx.artifact.update({
        where: { id },
        include: WITH_ACCESS,
        data: { ownerIdentity: to, updatedAt: new Date() }
      })
      const artifact = toArtifact(updated)
      observe?.(toArtifact(row), artifact)
      return { state: 'transferred', artifact }
    })
  }

  async moveToFolder(
    orgId: string,
    id: string,
    folderId: string | null,
    observe?: SharingObserver<ArtifactRecord>
  ): Promise<ArtifactRecord | 'folder-gone' | null> {
    return withAmbientTx(this.db, async (tx) => {
      await holdArtifactTree(tx, orgId)
      const row = await lockedArtifact(tx, orgId, id)
      if (!row) return null
      if (row.folderId === folderId) return toArtifact(row)
      // A share lock keeps the folder from being deleted before this commits; the foreign key alone would only fail.
      if (folderId !== null) {
        const held = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "artifact_folder" WHERE "id" = ${folderId}::uuid AND "orgId" = ${orgId} FOR SHARE`
        if (held.length === 0) return 'folder-gone'
      }
      await tx.artifact.update({
        where: { id },
        include: WITH_ACCESS,
        data: { folderId, generalAccessOverride: false, updatedAt: new Date() }
      })
      await refreshArtifactGeneralAccess(tx, orgId, id)
      const after = toArtifact(await tx.artifact.findUniqueOrThrow({ where: { id }, include: WITH_ACCESS }))
      observe?.(toArtifact(row), after)
      return after
    })
  }

  async findNotes(orgId: string, source: ArtifactNotesSource): Promise<ArtifactRecord | null> {
    const row = await this.db.artifact.findFirst({ where: { orgId, ...notesWhere(source) }, include: WITH_ACCESS })
    return row ? toArtifact(row) : null
  }

  async meetingNotesOf(orgId: string, meetingId: string): Promise<ArtifactRecord[]> {
    const rows = await this.db.artifact.findMany({
      where: { orgId, notesKind: 'meeting', notesConversationId: meetingId, latestRevision: { gt: 0 } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: WITH_ACCESS
    })
    return rows.map(toArtifact)
  }

  async meetingNotesFrom(orgId: string, sessionIds: readonly string[]): Promise<ArtifactRecord[]> {
    if (sessionIds.length === 0) return []
    const rows = await this.db.artifact.findMany({
      where: { orgId, notesKind: 'meeting', originSessionId: { in: [...sessionIds] }, latestRevision: { gt: 0 } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: WITH_ACCESS
    })
    return rows.map(toArtifact)
  }

  async meetingNotesPresent(
    meetings: readonly { orgId: string; agentId: string; meetingId: string }[]
  ): Promise<string[]> {
    if (meetings.length === 0) return []
    const rows = await this.db.artifact.findMany({
      where: {
        OR: meetings.map((m) => ({
          orgId: m.orgId,
          ...notesWhere({ kind: 'meeting', agentId: m.agentId, meetingId: m.meetingId })
        }))
      },
      select: { notesConversationId: true }
    })
    return [...new Set(rows.flatMap((row) => (row.notesConversationId ? [row.notesConversationId] : [])))]
  }

  async listInFolder(
    orgId: string,
    folderId: string,
    page: ArtifactPageQuery,
    publicRootId: string
  ): Promise<ArtifactRecord[]> {
    const cursor = page.cursor
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`${publicArtifacts(orgId, publicRootId)}
      SELECT "id" FROM public_artifacts WHERE "folderId" = ${folderId}::uuid
      ${cursor ? Prisma.sql`AND ("updatedAt", "id") < (${cursor.updatedAt}, ${cursor.id}::uuid)` : Prisma.empty}
      ORDER BY "updatedAt" DESC, "id" DESC LIMIT ${page.limit}`
    return this.page({ orgId, id: { in: rows.map((row) => row.id) } }, page)
  }

  async getPublicInFolder(orgId: string, publicRootId: string, id: string): Promise<ArtifactRecord | null> {
    const rows = await this.db.$queryRaw<Array<{ id: string }>>`${publicArtifacts(orgId, publicRootId)}
      SELECT "id" FROM public_artifacts WHERE "id" = ${id}::uuid`
    return rows.length ? this.get(orgId, id) : null
  }

  async listProducedInSession(orgId: string, sessionId: string, page: ArtifactPageQuery): Promise<ArtifactRecord[]> {
    return this.page({ orgId, revisions: { some: { producedInSessionId: sessionId, state: 'ready' } } }, page)
  }

  private async updateWhere(
    where: Prisma.ArtifactWhereInput,
    data: Prisma.ArtifactUpdateManyMutationInput
  ): Promise<ArtifactRecord | null> {
    const updated = await this.db.artifact.updateManyAndReturn({ where, data: { ...data, updatedAt: new Date() } })
    if (!updated[0]) return null
    const row = await this.db.artifact.findUnique({ where: { id: updated[0].id }, include: WITH_ACCESS })
    return row ? toArtifact(row) : null
  }

  private async page(where: Prisma.ArtifactWhereInput, page: ArtifactPageQuery): Promise<ArtifactRecord[]> {
    const cursor = page.cursor
    const rows = await this.db.artifact.findMany({
      where: {
        AND: [
          where,
          // An artifact whose first revision is still uploading is not listed.
          { latestRevision: { gt: 0 } },
          ...(cursor
            ? [
                {
                  OR: [{ updatedAt: { lt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { lt: cursor.id } }]
                }
              ]
            : [])
        ]
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: page.limit,
      include: WITH_ACCESS
    })
    return rows.map(toArtifact)
  }
}
