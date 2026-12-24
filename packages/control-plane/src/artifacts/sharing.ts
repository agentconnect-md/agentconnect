// An artifact or folder record as the role function reads it, and the provider questions its roles ask (artifacts.md §4.1, §6.1, §15).
import {
  artifactRoleOf,
  principalKey,
  roleAtLeast,
  type ArtifactGeneralAccess,
  type ArtifactGrantRole,
  type ArtifactPrincipal,
  type ArtifactSharing,
  type OwnSharing
} from '../authorization/artifact-roles.js'
import { isNotesFolderKind, type ArtifactViewer } from '../authorization/artifact-policy.js'
import type { ArtifactFolderSharingRecord, ArtifactRecord } from '../persistence/ports.js'

/** A scope or an agent whose answer a viewer of the artifact needs, in the session access resolver's terms. */
export type ArtifactAccessSubject =
  | { visibility: 'external'; externalProvider: string | null; externalScopeId: string }
  | { visibility: 'editors'; externalProvider: null; externalScopeId: null; agentId: string }

/** An artifact's or a folder's own sharing fields, as both records carry them. */
type OwnSharingRecord = Omit<ArtifactFolderSharingRecord, 'id' | 'name'>

/** A record with the folders above it, as artifacts and folders both are. */
export type SharedObjectRecord = OwnSharingRecord & { folders: readonly ArtifactFolderSharingRecord[] }

/** One record's own sharing; a `user:` owner is a member, since removal clears it (D21), and any other is not yet linked (D39). */
function ownSharingOf(record: OwnSharingRecord, ownerIsMember?: boolean): OwnSharing {
  return {
    orgId: record.orgId,
    ownerIdentity: record.ownerIdentity,
    ownerIsMember: ownerIsMember ?? record.ownerIdentity?.startsWith('user:') === true,
    generalAccess: record.generalAccess,
    generalAccessOverride: record.generalAccessOverride,
    generalAccessRole: record.generalAccessRole,
    listed: record.listed,
    editorsCanShare: record.editorsCanShare,
    externalProvider: record.generalAccessProvider ?? record.externalProvider,
    externalScopeId: record.generalAccessScopeId ?? record.externalScopeId,
    entries: record.accessEntries,
    ...(isNotesFolderKind(record.kind) ? { fixed: true } : {})
  }
}

/** Whether the record is a meeting's notes open to the organization, which only their link gives away (google-meeting-service.md §8.4). */
const isUnlisted = (record: SharedObjectRecord): boolean =>
  record.generalAccess === 'organization' &&
  (record as Partial<Pick<ArtifactRecord, 'notesSource'>>).notesSource?.kind === 'meeting'

/** Whether every member finds the record on the Artifacts page: the whole organization tier (D43) but a meeting's notes. */
export const isListed = (record: SharedObjectRecord): boolean =>
  record.generalAccess === 'organization' && !isUnlisted(record)

/** The record's sharing with the folders above it, as the role function reads it. */
export function sharingOf(record: SharedObjectRecord, ownerIsMember?: boolean): ArtifactSharing {
  // A meeting's notes members view the notes themselves and nothing above them (meeting-notetaker.md §6).
  const members = 'notesMembers' in record ? (record as Pick<ArtifactRecord, 'notesMembers'>).notesMembers : undefined
  return {
    ...ownSharingOf(record, ownerIsMember),
    ...(members?.length ? { readers: members.map((userId) => `user:${userId}`) } : {}),
    ...(isUnlisted(record) ? { unlisted: true } : {}),
    folders: record.folders.map((folder) => ownSharingOf(folder))
  }
}

/** The folders above the record the viewer can view, nearest first, stopping at the first they cannot (§15: no breadcrumbs past it). */
export function visibleFoldersAbove(record: SharedObjectRecord, viewer: ArtifactViewer): ArtifactFolderSharingRecord[] {
  const visible: ArtifactFolderSharingRecord[] = []
  for (const [at, folder] of record.folders.entries()) {
    const sharing = sharingOf({ ...folder, folders: record.folders.slice(at + 1) })
    if (artifactRoleOf(sharing, viewer) === null) break
    visible.push(folder)
  }
  return visible
}

/** One grant a move takes away (rule 11): an entry, the general access tier or the owner of a folder left behind. */
export interface LostGrant {
  folder: { id: string; name: string }
  source: 'entry' | 'generalAccess' | 'owner'
  principal: ArtifactPrincipal | null
  tier: ArtifactGeneralAccess | null
  role: ArtifactGrantRole
}

/** A grant as a key and role, so a tier and the entry naming the same group cover each other. */
function grantsOf(
  object: OwnSharingRecord,
  asFolder: boolean,
  includeGeneral = true
): Array<{ key: string; role: ArtifactGrantRole | 'owner' }> {
  const grants: Array<{ key: string; role: ArtifactGrantRole | 'owner' }> = object.accessEntries.map((entry) => ({
    key: principalKey(entry.principal),
    role: entry.role
  }))
  const tier = tierKey(object)
  if (tier && includeGeneral) grants.push({ key: tier, role: object.generalAccessRole })
  if (object.ownerIdentity !== null) {
    grants.push({
      key: principalKey({ kind: 'identity', identity: object.ownerIdentity }),
      role: asFolder ? 'editor' : 'owner'
    })
  }
  return grants
}

function tierKey(object: OwnSharingRecord): string | null {
  switch (object.generalAccess) {
    case 'restricted':
      return null
    case 'organization':
      return principalKey({ kind: 'organization' })
    case 'conversation':
      return (object.generalAccessProvider ?? object.externalProvider) !== null &&
        (object.generalAccessScopeId ?? object.externalScopeId) !== null
        ? principalKey({
            kind: 'conversation',
            provider: (object.generalAccessProvider ?? object.externalProvider)!,
            scopeId: (object.generalAccessScopeId ?? object.externalScopeId)!
          })
        : null
    case 'link':
      return 'link'
  }
}

/** What moving `item` from under `from` to under `to` takes away: grants of folders left behind that neither the item nor `to` still give. */
export function lostAccess(
  item: OwnSharingRecord & { id: string; title?: string; name?: string },
  from: readonly ArtifactFolderSharingRecord[],
  to: readonly ArtifactFolderSharingRecord[]
): LostGrant[] {
  if (from[0]?.id === to[0]?.id) return []
  const staying = new Set(to.map((folder) => folder.id))
  const kept = [...grantsOf(item, false, false), ...to.flatMap((folder, index) => grantsOf(folder, true, index === 0))]
  const covered = (key: string, role: ArtifactGrantRole) =>
    kept.some((grant) => grant.key === key && roleAtLeast(grant.role, role))
  const lost: LostGrant[] = []
  const seen = new Set<string>()
  for (const folder of from) {
    if (staying.has(folder.id)) continue
    const ref = { id: folder.id, name: folder.name }
    const candidates: Array<Omit<LostGrant, 'folder'> & { key: string }> = folder.accessEntries.map((entry) => ({
      key: principalKey(entry.principal),
      source: 'entry',
      principal: entry.principal,
      tier: null,
      role: entry.role
    }))
    if (folder.ownerIdentity !== null) {
      const principal = { kind: 'identity', identity: folder.ownerIdentity } as const
      candidates.push({ key: principalKey(principal), source: 'owner', principal, tier: null, role: 'editor' })
    }
    for (const { key, ...grant } of candidates) {
      if (covered(key, grant.role) || seen.has(`${key}=${grant.role}`)) continue
      seen.add(`${key}=${grant.role}`)
      lost.push({ folder: ref, ...grant })
    }
  }
  const oldTier = tierKey(item)
  if (oldTier && !covered(oldTier, item.generalAccessRole)) {
    const source = from.find((folder) => folder.id === item.generalAccessSourceId)
    lost.push({
      folder: source ? { id: source.id, name: source.name } : { id: item.id, name: item.title ?? item.name ?? '' },
      source: 'generalAccess',
      principal: null,
      tier: item.generalAccess,
      role: item.generalAccessRole
    })
  }
  return lost
}

/** The conversation scopes and agents the record's general access and list name, and every folder above it's. */
export function artifactAccessSubjects(record: SharedObjectRecord): ArtifactAccessSubject[] {
  return [...ownAccessSubjects(record), ...record.folders.flatMap((folder) => ownAccessSubjects(folder, false))]
}

function ownAccessSubjects(record: OwnSharingRecord, includeGeneral = true): ArtifactAccessSubject[] {
  const subjects: ArtifactAccessSubject[] = []
  const scopeId = record.generalAccessScopeId ?? record.externalScopeId
  if (includeGeneral && record.generalAccess === 'conversation' && scopeId) {
    subjects.push({
      visibility: 'external',
      externalProvider: record.generalAccessProvider ?? record.externalProvider,
      externalScopeId: scopeId
    })
  }
  for (const { principal } of record.accessEntries) {
    if (principal.kind === 'conversation') {
      subjects.push({
        visibility: 'external',
        externalProvider: principal.provider,
        externalScopeId: principal.scopeId
      })
    } else if (principal.kind === 'agentEditors') {
      subjects.push({
        visibility: 'editors',
        externalProvider: null,
        externalScopeId: null,
        agentId: principal.agentId
      })
    }
  }
  return subjects
}

/** The `audience` older clients read, derived from the sharing model and the folders above, never narrower than the truth (§4.1). */
export function derivedAudience(artifact: ArtifactRecord): {
  visibility: 'private' | 'org' | 'external' | 'editors'
  externalProvider: string | null
  editorsAgentId: string | null
} {
  const objects = [artifact, ...artifact.folders]
  const groups = objects.flatMap((object) => object.accessEntries.map((entry) => entry.principal))
  // The old enum has no "these people": a list or a folder owner naming anyone reads as `org`, so an older client never shows it private.
  const wholeOrg =
    artifact.generalAccess === 'organization' ||
    artifact.folders.some((folder) => folder.ownerIdentity !== artifact.ownerIdentity) ||
    groups.some((principal) => principal.kind === 'organization' || principal.kind === 'identity')
  if (wholeOrg) return { visibility: 'org', externalProvider: null, editorsAgentId: null }
  const conversation =
    (artifact.generalAccess === 'conversation'
      ? (artifact.generalAccessProvider ?? artifact.externalProvider)
      : null) ??
    groups.find((principal) => principal.kind === 'conversation')?.provider ??
    null
  if (conversation !== null) return { visibility: 'external', externalProvider: conversation, editorsAgentId: null }
  const editors = groups.find((principal) => principal.kind === 'agentEditors')
  if (editors) return { visibility: 'editors', externalProvider: null, editorsAgentId: editors.agentId }
  return { visibility: 'private', externalProvider: null, editorsAgentId: null }
}

// A platform name, then at least a workspace and a user id; segments hold no colon or whitespace (session-visibility.md §2).
const CHAT_IDENTITY = /^[a-z][a-z0-9_-]*(?::[^:\s]+){2,}$/

/** Whether `identity` has the shape of a chat identity, `<platform>:<workspace>:<uid>`; a `user:` identity is a member, not one. */
export function isChatIdentity(identity: string): boolean {
  return identity.length <= 512 && !identity.startsWith('user:') && CHAT_IDENTITY.test(identity)
}
