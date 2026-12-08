// Artifact roles under the sharing model (docs/designs/artifacts.md §6.1, §6.2, D30–D40); pure, the caller reads identities and provider decisions.
import type { ArtifactViewer, ArtifactVisibility } from './artifact-policy.js'
import { externalScopeIsAllowed } from './policy.js'

/** General access's four tiers (§6.2); `conversation` is Anyone in the conversation, `link` Anyone with the link. */
export type ArtifactGeneralAccess = 'restricted' | 'conversation' | 'organization' | 'link'

/** The role an entry or a tier gives. */
export type ArtifactGrantRole = 'viewer' | 'editor'

/** A person's role on an artifact: the highest of what §6.1 lists. */
export type ArtifactRole = ArtifactGrantRole | 'owner'

/** Who a People-with-access entry names: a person, or a group (§4.1). */
export type ArtifactPrincipal =
  | { kind: 'identity'; identity: string }
  | { kind: 'organization' }
  | { kind: 'conversation'; provider: string; scopeId: string }
  | { kind: 'agentEditors'; agentId: string }

export interface ArtifactAccessEntry {
  principal: ArtifactPrincipal
  role: ArtifactGrantRole
}

/** The sharing fields of an artifact (§4.1). */
export interface ArtifactSharing {
  orgId: string
  /** `user:<id>` or `<im>:<uid>`; null means organization owners act as owner (D21). */
  ownerIdentity: string | null
  /** Whether `ownerIdentity` resolves to a member now, read by the caller; false for a not-yet-linked `<im>:<uid>` (D39). */
  ownerIsMember: boolean
  generalAccess: ArtifactGeneralAccess
  generalAccessRole: ArtifactGrantRole
  listed: boolean
  editorsCanShare: boolean
  /** The conversation Anyone in the conversation refers to, recorded at creation. */
  externalProvider: string | null
  externalScopeId: string | null
  entries: readonly ArtifactAccessEntry[]
}

const RANK: Record<ArtifactRole, number> = { viewer: 1, editor: 2, owner: 3 }

/** The higher of two roles; null is no role. */
export function higherRole(a: ArtifactRole | null, b: ArtifactRole | null): ArtifactRole | null {
  if (a === null) return b
  if (b === null) return a
  return RANK[a] >= RANK[b] ? a : b
}

/** Whether `role` is at least `min`. */
export function roleAtLeast(role: ArtifactRole | null, min: ArtifactRole): boolean {
  return role !== null && RANK[role] >= RANK[min]
}

/** A principal's one-string key, unique per artifact (`artifact_access.principalKey`). */
export function principalKey(principal: ArtifactPrincipal): string {
  switch (principal.kind) {
    case 'identity':
      return `identity:${principal.identity}`
    case 'organization':
      return 'organization'
    case 'conversation':
      return `conversation:${principal.provider}:${principal.scopeId}`
    case 'agentEditors':
      return `agent-editors:${principal.agentId}`
  }
}

/** Whether the viewer is in what `principal` names; an organization owner edits every agent, so is in every agent's editors. */
export function principalIncludes(principal: ArtifactPrincipal, viewer: ArtifactViewer): boolean {
  switch (principal.kind) {
    case 'identity':
      return viewer.identitySet.has(principal.identity)
    case 'organization':
      return true
    case 'conversation':
      return externalScopeIsAllowed(principal.provider, principal.scopeId, viewer.externalAccess)
    case 'agentEditors':
      return viewer.principal.role === 'owner' || viewer.editableAgentIds?.has(principal.agentId) === true
  }
}

/** What general access gives a signed-in member; Anyone with the link needs the link itself, so the console's id alone gives nothing. */
function generalAccessRoleFor(sharing: ArtifactSharing, viewer: ArtifactViewer): ArtifactGrantRole | null {
  switch (sharing.generalAccess) {
    case 'restricted':
      return null
    case 'conversation':
      return externalScopeIsAllowed(sharing.externalProvider, sharing.externalScopeId, viewer.externalAccess)
        ? sharing.generalAccessRole
        : null
    case 'organization':
      return sharing.generalAccessRole
    case 'link':
      return null
  }
}

/** §6.1: the highest of ownership, the viewer's own or group entries, and general access; null is no access. */
export function artifactRoleOf(sharing: ArtifactSharing, viewer: ArtifactViewer): ArtifactRole | null {
  if (sharing.orgId !== viewer.orgId) return null
  if (sharing.ownerIdentity !== null && viewer.identitySet.has(sharing.ownerIdentity)) return 'owner'
  let role: ArtifactRole | null = generalAccessRoleFor(sharing, viewer)
  for (const entry of sharing.entries) {
    if (principalIncludes(entry.principal, viewer)) role = higherRole(role, entry.role)
  }
  // D21, as today: organization owners act as a missing owner where they can view it, and are its only viewers when Restricted.
  if (sharing.ownerIdentity === null && viewer.principal.role === 'owner') {
    return role !== null || sharing.generalAccess === 'restricted' ? 'owner' : null
  }
  return role
}

/** The Artifacts page's places (§11.5): My artifacts, Shared with me, Organization. */
export type ArtifactPlace = 'mine' | 'shared' | 'org'

/** Whether an artifact is in one of the viewer's places; an opened Anyone-with-the-link artifact is never recorded, so in none. */
export function artifactInPlace(place: ArtifactPlace, sharing: ArtifactSharing, viewer: ArtifactViewer): boolean {
  if (sharing.orgId !== viewer.orgId) return false
  // Entries give at most Editor, so Owner is the owner's alone, or organization owners' for a missing owner, as an administrator's (D21).
  const mine = artifactRoleOf(sharing, viewer) === 'owner'
  switch (place) {
    case 'mine':
      return mine
    case 'shared':
      return (
        !mine &&
        (sharing.entries.some((entry) => principalIncludes(entry.principal, viewer)) ||
          (sharing.generalAccess === 'conversation' &&
            externalScopeIsAllowed(sharing.externalProvider, sharing.externalScopeId, viewer.externalAccess)))
      )
    case 'org':
      return sharing.generalAccess === 'organization' && sharing.listed
  }
}

export const ArtifactPermission = {
  /** View, download, see revisions. */
  View: 'view',
  /** Make a copy (§7.4). */
  Fork: 'fork',
  /** Have the agent publish a new revision (§7.2). */
  Update: 'update',
  Rename: 'rename',
  /** Change the list, general access and fixed-revision links. */
  Share: 'share',
  Move: 'move',
  Delete: 'delete',
  TransferOwnership: 'transfer',
  /** Switch "Editors can change permissions and share". */
  SetEditorsCanShare: 'editors-can-share',
  /** Turn a link off or reset it, which an organization owner may do from the public-links review page (§6.3). */
  ModerateLink: 'moderate-link'
} as const

export type ArtifactPermission = (typeof ArtifactPermission)[keyof typeof ArtifactPermission]

/** §6.1's table, with organization owners' moderation (D40, the review page) and their no-view rights over an unlinked owner's artifact (D39). */
export function artifactCan(permission: ArtifactPermission, sharing: ArtifactSharing, viewer: ArtifactViewer): boolean {
  if (sharing.orgId !== viewer.orgId) return false
  const role = artifactRoleOf(sharing, viewer)
  const orgOwner = viewer.principal.role === 'owner'
  const canShare = role === 'owner' || (role === 'editor' && sharing.editorsCanShare)
  switch (permission) {
    case ArtifactPermission.View:
    case ArtifactPermission.Fork:
      return roleAtLeast(role, 'viewer')
    case ArtifactPermission.Update:
    case ArtifactPermission.Rename:
      return roleAtLeast(role, 'editor')
    case ArtifactPermission.Share:
    case ArtifactPermission.Move:
      return canShare
    case ArtifactPermission.SetEditorsCanShare:
      return role === 'owner'
    case ArtifactPermission.TransferOwnership:
      return role === 'owner' || (orgOwner && (sharing.ownerIdentity === null || !sharing.ownerIsMember))
    case ArtifactPermission.Delete:
      return role === 'owner' || orgOwner
    case ArtifactPermission.ModerateLink:
      return canShare || orgOwner
  }
}

/** The fields §16.1 reads from an artifact before the sharing model. */
export interface LegacyArtifactAudience {
  visibility: ArtifactVisibility
  externalProvider: string | null
  externalScopeId: string | null
  editorsAgentId: string | null
}

/** What §16.1 gives an artifact; the owner is unchanged. */
export type MigratedSharing = Pick<
  ArtifactSharing,
  'generalAccess' | 'generalAccessRole' | 'listed' | 'editorsCanShare' | 'entries'
>

/** §16.1: the sharing an artifact migrates to from its audience and its live `latest` link's audience, merged so no one loses what they can do today. */
export function migratedSharing(legacy: LegacyArtifactAudience, latestLink: 'public' | 'org' | null): MigratedSharing {
  const scope =
    legacy.visibility === 'external' && legacy.externalProvider !== null && legacy.externalScopeId !== null
      ? { kind: 'conversation' as const, provider: legacy.externalProvider, scopeId: legacy.externalScopeId }
      : null
  const entries: ArtifactAccessEntry[] = []
  if (legacy.visibility === 'editors' && legacy.editorsAgentId !== null) {
    entries.push({ principal: { kind: 'agentEditors', agentId: legacy.editorsAgentId }, role: 'editor' })
  }
  // Organization-visible and channel-scoped members can change it today but cannot make it public, so editors may not share.
  const editorsCanShare = legacy.visibility !== 'org' && legacy.visibility !== 'external'
  if (latestLink === 'public') {
    // General access holds one tier: the widest is the link, and a narrower audience with a higher role goes on the list.
    if (legacy.visibility === 'org') entries.push({ principal: { kind: 'organization' }, role: 'editor' })
    if (scope) entries.push({ principal: scope, role: 'editor' })
    return { generalAccess: 'link', generalAccessRole: 'viewer', listed: false, editorsCanShare, entries }
  }
  if (latestLink === 'org' && legacy.visibility !== 'org') {
    if (scope) entries.push({ principal: scope, role: 'editor' })
    return { generalAccess: 'organization', generalAccessRole: 'viewer', listed: false, editorsCanShare, entries }
  }
  switch (legacy.visibility) {
    case 'org':
      return { generalAccess: 'organization', generalAccessRole: 'editor', listed: true, editorsCanShare, entries }
    case 'external':
      return scope
        ? { generalAccess: 'conversation', generalAccessRole: 'editor', listed: false, editorsCanShare, entries }
        : { generalAccess: 'restricted', generalAccessRole: 'viewer', listed: false, editorsCanShare, entries }
    case 'private':
    case 'editors':
      return { generalAccess: 'restricted', generalAccessRole: 'viewer', listed: false, editorsCanShare, entries }
  }
}

/** What older clients' writes change: general access, its switches and the list (§4.1 Compatibility). */
export interface SharingState extends MigratedSharing {
  externalProvider: string | null
  externalScopeId: string | null
}

/** `entries` with `entry` added, or its role raised when its principal is already there; never lowered. */
export function withEntry(entries: readonly ArtifactAccessEntry[], entry: ArtifactAccessEntry): ArtifactAccessEntry[] {
  const key = principalKey(entry.principal)
  const at = entries.findIndex((existing) => principalKey(existing.principal) === key)
  if (at < 0) return [...entries, entry]
  return entries.map((existing, i) =>
    i === at ? { ...existing, role: higherRole(existing.role, entry.role) as ArtifactGrantRole } : existing
  )
}

/** The group the current tier names, as an entry with its role, so leaving the tier for the link keeps what they had (§16.1's merge). */
function tierAsEntry(state: SharingState): ArtifactAccessEntry | null {
  const role = state.generalAccessRole
  if (state.generalAccess === 'organization') return { principal: { kind: 'organization' }, role }
  if (state.generalAccess === 'conversation' && state.externalProvider !== null && state.externalScopeId !== null) {
    return {
      principal: { kind: 'conversation', provider: state.externalProvider, scopeId: state.externalScopeId },
      role
    }
  }
  return null
}

/** An older client turning the `latest` link on as `public` or `org`, or off (null): general access follows the link (§8.3). */
export function sharingAfterLatestLink(state: SharingState, link: 'public' | 'org' | null): SharingState {
  const kept = tierAsEntry(state)
  const entries = kept ? withEntry(state.entries, kept) : [...state.entries]
  switch (link) {
    case 'public':
      if (state.generalAccess === 'link') return state
      return { ...state, generalAccess: 'link', generalAccessRole: 'viewer', listed: false, entries }
    case 'org':
      if (state.generalAccess === 'organization') return state
      return { ...state, generalAccess: 'organization', generalAccessRole: 'viewer', listed: false, entries }
    case null:
      // Only the tier a link gave goes; an organization tier listed on the Artifacts page was the audience, not a link.
      if (state.generalAccess === 'link' || (state.generalAccess === 'organization' && !state.listed)) {
        return { ...state, generalAccess: 'restricted', generalAccessRole: 'viewer', listed: false }
      }
      return state
  }
}

/** An older client moving the audience between `private` and `org` (§4.1 Compatibility): `org` is today's meaning, members as editors. */
export function sharingAfterAudienceWrite(state: SharingState, audience: 'private' | 'org'): SharingState {
  const wholeOrg = { principal: { kind: 'organization' }, role: 'editor' } as const
  if (state.generalAccess === 'link') {
    // The link keeps general access; the audience lives on the list beside it.
    const entries =
      audience === 'org'
        ? withEntry(state.entries, wholeOrg)
        : state.entries.filter((entry) => entry.principal.kind !== 'organization')
    return { ...state, entries, editorsCanShare: audience === 'org' ? false : state.editorsCanShare }
  }
  if (audience === 'org') {
    return {
      ...state,
      generalAccess: 'organization',
      generalAccessRole: 'editor',
      listed: true,
      editorsCanShare: false
    }
  }
  return { ...state, generalAccess: 'restricted', generalAccessRole: 'viewer', listed: false }
}

/** `entries` with `entry` added, or its role set to `entry.role` (§6.4: the share dialog sets a role, up or down). */
export function withEntryRole(
  entries: readonly ArtifactAccessEntry[],
  entry: ArtifactAccessEntry
): ArtifactAccessEntry[] {
  const key = principalKey(entry.principal)
  const at = entries.findIndex((existing) => principalKey(existing.principal) === key)
  if (at < 0) return [...entries, entry]
  return entries.map((existing, i) => (i === at ? { ...existing, role: entry.role } : existing))
}

/** `entries` without the one whose principal key is `key`. */
export function withoutEntry(entries: readonly ArtifactAccessEntry[], key: string): ArtifactAccessEntry[] {
  return entries.filter((entry) => principalKey(entry.principal) !== key)
}

/** What a new client asks general access to be (§6.2). */
export interface GeneralAccessChange {
  tier: ArtifactGeneralAccess
  role: ArtifactGrantRole
  listed: boolean
}

/** General access set as asked: Restricted carries no role, and only the organization tier can be listed (§6.2). */
export function withGeneralAccess(state: SharingState, change: GeneralAccessChange): SharingState {
  return {
    ...state,
    generalAccess: change.tier,
    generalAccessRole: change.tier === 'restricted' ? 'viewer' : change.role,
    listed: change.tier === 'organization' && change.listed
  }
}

/** §6.4's transfer: the new owner leaves the list and the old one, when there was one, stays on it as an Editor. */
export function entriesAfterTransfer(
  entries: readonly ArtifactAccessEntry[],
  from: string | null,
  to: string
): ArtifactAccessEntry[] {
  const rest = withoutEntry(entries, principalKey({ kind: 'identity', identity: to }))
  return from === null ? rest : withEntryRole(rest, { principal: { kind: 'identity', identity: from }, role: 'editor' })
}

/** Whether two sharing states are the same, so a write that changes nothing can be skipped. */
export function sameSharing(a: SharingState, b: SharingState): boolean {
  const roles = (entries: readonly ArtifactAccessEntry[]) =>
    entries
      .map((entry) => `${principalKey(entry.principal)}=${entry.role}`)
      .sort()
      .join('\u0000')
  return (
    a.generalAccess === b.generalAccess &&
    a.generalAccessRole === b.generalAccessRole &&
    a.listed === b.listed &&
    a.editorsCanShare === b.editorsCanShare &&
    roles(a.entries) === roles(b.entries)
  )
}
