// An artifact record as the role function reads it, and the provider questions its roles ask (artifacts.md §4.1, §6.1).
import type { ArtifactSharing } from '../authorization/artifact-roles.js'
import type { ArtifactRecord } from '../persistence/ports.js'

/** A scope or an agent whose answer a viewer of the artifact needs, in the session access resolver's terms. */
export type ArtifactAccessSubject =
  | { visibility: 'external'; externalProvider: string | null; externalScopeId: string }
  | { visibility: 'editors'; externalProvider: null; externalScopeId: null; agentId: string }

/** The record's sharing; a `user:` owner is a member, since removal clears it (D21), and any other is not yet linked (D39). */
export function sharingOf(artifact: ArtifactRecord, ownerIsMember?: boolean): ArtifactSharing {
  return {
    orgId: artifact.orgId,
    ownerIdentity: artifact.ownerIdentity,
    ownerIsMember: ownerIsMember ?? artifact.ownerIdentity?.startsWith('user:') === true,
    generalAccess: artifact.generalAccess,
    generalAccessRole: artifact.generalAccessRole,
    listed: artifact.listed,
    editorsCanShare: artifact.editorsCanShare,
    externalProvider: artifact.externalProvider,
    externalScopeId: artifact.externalScopeId,
    entries: artifact.accessEntries
  }
}

/** The conversation scopes and agents the artifact's general access and list name. */
export function artifactAccessSubjects(artifact: ArtifactRecord): ArtifactAccessSubject[] {
  const subjects: ArtifactAccessSubject[] = []
  if (artifact.generalAccess === 'conversation' && artifact.externalScopeId) {
    subjects.push({
      visibility: 'external',
      externalProvider: artifact.externalProvider,
      externalScopeId: artifact.externalScopeId
    })
  }
  for (const { principal } of artifact.accessEntries) {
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

/** The `audience` older clients read, derived from the sharing model and never narrower than the truth (§4.1). */
export function derivedAudience(artifact: ArtifactRecord): {
  visibility: 'private' | 'org' | 'external' | 'editors'
  externalProvider: string | null
  editorsAgentId: string | null
} {
  const groups = artifact.accessEntries.map((entry) => entry.principal)
  // The old enum has no "these people": a list naming anyone reads as `org`, so an older client never shows it private.
  const wholeOrg =
    artifact.generalAccess === 'organization' ||
    groups.some((principal) => principal.kind === 'organization' || principal.kind === 'identity')
  if (wholeOrg) return { visibility: 'org', externalProvider: null, editorsAgentId: null }
  const conversation =
    artifact.generalAccess === 'conversation' && artifact.externalProvider !== null
      ? artifact.externalProvider
      : (groups.find((principal) => principal.kind === 'conversation')?.provider ?? null)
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
