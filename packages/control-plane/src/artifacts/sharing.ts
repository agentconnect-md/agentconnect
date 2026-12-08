// An artifact or folder record as the role function reads it, and the provider questions its roles ask (artifacts.md §4.1, §6.1, §15).
import type { ArtifactSharing, OwnSharing } from '../authorization/artifact-roles.js'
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
    generalAccessRole: record.generalAccessRole,
    listed: record.listed,
    editorsCanShare: record.editorsCanShare,
    externalProvider: record.externalProvider,
    externalScopeId: record.externalScopeId,
    entries: record.accessEntries
  }
}

/** The record's sharing with the folders above it, as the role function reads it. */
export function sharingOf(record: SharedObjectRecord, ownerIsMember?: boolean): ArtifactSharing {
  return { ...ownSharingOf(record, ownerIsMember), folders: record.folders.map((folder) => ownSharingOf(folder)) }
}

/** The conversation scopes and agents the record's general access and list name, and every folder above it's. */
export function artifactAccessSubjects(record: SharedObjectRecord): ArtifactAccessSubject[] {
  return [record, ...record.folders].flatMap(ownAccessSubjects)
}

function ownAccessSubjects(record: OwnSharingRecord): ArtifactAccessSubject[] {
  const subjects: ArtifactAccessSubject[] = []
  if (record.generalAccess === 'conversation' && record.externalScopeId) {
    subjects.push({
      visibility: 'external',
      externalProvider: record.externalProvider,
      externalScopeId: record.externalScopeId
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
    objects.some((object) => object.generalAccess === 'organization') ||
    artifact.folders.some((folder) => folder.ownerIdentity !== artifact.ownerIdentity) ||
    groups.some((principal) => principal.kind === 'organization' || principal.kind === 'identity')
  if (wholeOrg) return { visibility: 'org', externalProvider: null, editorsAgentId: null }
  const conversation =
    objects.find((object) => object.generalAccess === 'conversation' && object.externalProvider !== null)
      ?.externalProvider ??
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
