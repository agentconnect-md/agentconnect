// Artifact and folder roles under the sharing model (docs/designs/artifacts.md §6.1, §6.2, §15, D30–D40); pure, the caller reads identities, provider decisions and the folders above.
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

/** The deepest folder chain a role reads; the product sets no depth limit, this cap only protects (§15). */
export const MAX_FOLDER_DEPTH = 20

/** The sharing fields an artifact or a folder has of its own (§4.1). */
export interface OwnSharing {
  orgId: string
  /** `user:<id>` or `<im>:<uid>`; null means organization owners act as owner (D21). */
  ownerIdentity: string | null
  /** Whether `ownerIdentity` resolves to a member now, read by the caller; false for a not-yet-linked `<im>:<uid>` (D39). */
  ownerIsMember: boolean
  generalAccess: ArtifactGeneralAccess
  generalAccessOverride?: boolean
  generalAccessRole: ArtifactGrantRole
  listed: boolean
  editorsCanShare: boolean
  /** The effective conversation scope, inherited or recorded at creation. */
  externalProvider: string | null
  externalScopeId: string | null
  entries: readonly ArtifactAccessEntry[]
  /** A notes folder, kept by the product: it can be viewed and nothing else (notes.md D12). */
  fixed?: boolean
  /** Identities that view this object and nothing more: a meeting's notes members (meeting-notetaker.md §6); never inherited. */
  readers?: readonly string[]
  /** A meeting's notes that any member opens by their link: in nobody's list but its readers' and organization owners', and shared no other way (google-meeting-service.md §8.4). */
  unlisted?: boolean
}

/** An artifact's or a folder's sharing with the folders above it, nearest first; empty at its owner's top level (§6.1 rule 9). */
export interface ArtifactSharing extends OwnSharing {
  folders: readonly OwnSharing[]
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
function generalAccessRoleFor(sharing: OwnSharing, viewer: ArtifactViewer): ArtifactGrantRole | null {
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

/** §6.1: the highest of ownership, the viewer's own or group entries, general access, and what each folder above gives; null is no access. */
export function artifactRoleOf(sharing: ArtifactSharing, viewer: ArtifactViewer): ArtifactRole | null {
  return roleWithin(sharing, sharing.folders.slice(0, MAX_FOLDER_DEPTH), viewer)
}

/** One object's role with `above` the folders over it, nearest first, each worked out the same way. */
function roleWithin(
  own: OwnSharing,
  above: readonly OwnSharing[],
  viewer: ArtifactViewer,
  includeGeneral = true
): ArtifactRole | null {
  if (own.orgId !== viewer.orgId) return null
  if (own.ownerIdentity !== null && viewer.identitySet.has(own.ownerIdentity)) return 'owner'
  let role: ArtifactRole | null = includeGeneral ? generalAccessRoleFor(own, viewer) : null
  for (const entry of own.entries) {
    if (principalIncludes(entry.principal, viewer)) role = higherRole(role, entry.role)
  }
  if (includeGeneral && own.readers?.some((identity) => viewer.identitySet.has(identity))) {
    role = higherRole(role, 'viewer')
  }
  // Named grants and folder ownership still inherit; General access is already resolved on this object.
  const [parent, ...rest] = above
  if (parent) role = higherRole(role, inheritedRole(roleWithin(parent, rest, viewer, false)))
  // D21, as today: organization owners act as a missing owner where they can view it, and are its only viewers when Restricted.
  if (own.ownerIdentity === null && viewer.principal.role === 'owner') {
    return role !== null || own.generalAccess === 'restricted' ? 'owner' : null
  }
  return role
}

/** The tiers that open an artifact to the organization as a whole, a folder's passed on included; a people-list entry never counts (§7.3). */
export const ORGANIZATION_READ_TIERS = ['organization', 'link'] as const satisfies readonly ArtifactGeneralAccess[]

/** Whether the organization, as no person in it, may read an artifact with this general access (§7.3). */
export const organizationReads = (generalAccess: ArtifactGeneralAccess): boolean =>
  (ORGANIZATION_READ_TIERS as readonly ArtifactGeneralAccess[]).includes(generalAccess)

/** The role of a sender who counts as inside the organization but is no person in it (D62): owning the artifact itself, else general access, never the list or a folder's owner. */
export function organizationSenderRole(
  sharing: Pick<OwnSharing, 'ownerIdentity' | 'generalAccess' | 'generalAccessRole'>,
  identity: string | undefined
): ArtifactRole | null {
  if (identity && sharing.ownerIdentity === identity) return 'owner'
  return organizationReads(sharing.generalAccess) ? sharing.generalAccessRole : null
}

/** What a role on a folder gives on what is in it: ownership of the folder is Editor there (rule 10). */
const inheritedRole = (role: ArtifactRole | null): ArtifactGrantRole | null => (role === 'owner' ? 'editor' : role)

/** The Artifacts page's places (§11.5): All artifacts, My artifacts, Shared with me, and the organization tier alone. */
export type ArtifactPlace = 'all' | 'mine' | 'shared' | 'org'

/** Whether an artifact or folder is in one of the viewer's places; Shared with me is what its own access gives the viewer, never what a folder above gives (§15). */
export function artifactInPlace(place: ArtifactPlace, sharing: ArtifactSharing, viewer: ArtifactViewer): boolean {
  if (sharing.orgId !== viewer.orgId) return false
  // D59: My artifacts' top level with Shared with me, so what is in my own folders is found by opening them.
  if (place === 'all') {
    return (
      (sharing.folders.length === 0 && artifactInPlace('mine', sharing, viewer)) ||
      artifactInPlace('shared', sharing, viewer)
    )
  }
  // Entries give at most Editor, so Owner is the owner's alone, or organization owners' for a missing owner, as an administrator's (D21).
  const mine = artifactRoleOf(sharing, viewer) === 'owner'
  if (sharing.unlisted && place !== 'mine') return false
  switch (place) {
    case 'mine':
      return mine
    case 'shared':
      // D47: the organization tier is in Shared with me too, so the page has no Organization place of its own.
      return (
        !mine &&
        (sharing.entries.some((entry) => principalIncludes(entry.principal, viewer)) ||
          (sharing.generalAccessOverride !== false &&
            (sharing.generalAccess === 'organization' ||
              (sharing.generalAccess === 'conversation' &&
                externalScopeIsAllowed(sharing.externalProvider, sharing.externalScopeId, viewer.externalAccess)))))
      )
    case 'org':
      // D43: whoever has access through the organization tier finds it under Organization.
      return sharing.generalAccess === 'organization'
  }
}

/** Whether a list may show the viewer an artifact they can view: unlisted notes only to organization owners and their readers (§6.2). */
export const artifactInLists = (sharing: ArtifactSharing, viewer: ArtifactViewer): boolean =>
  !sharing.unlisted ||
  viewer.principal.role === 'owner' ||
  sharing.readers?.some((identity) => viewer.identitySet.has(identity)) === true

export const ArtifactPermission = {
  /** View, download, see revisions. */
  View: 'view',
  /** Make a copy (§7.4). */
  Fork: 'fork',
  /** Have the agent publish a new revision (§7.2). */
  Update: 'update',
  Rename: 'rename',
  /** Create in or put something in; asked of a folder (§6.1 rule 10). */
  AddTo: 'add-to',
  /** Change the list and general access, whose Anyone with the link is the `latest` link. */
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

/** What an organization Viewer keeps whatever their role on the artifact: reading, and having an agent revise it in a conversation (§6.1). */
const ORGANIZATION_VIEWER_MAY: readonly ArtifactPermission[] = [ArtifactPermission.View, ArtifactPermission.Update]

/** §6.1's table for an artifact or a folder, with organization owners' moderation (D40, the review page) and their no-view rights over an unlinked owner's (D39). */
export function artifactCan(permission: ArtifactPermission, sharing: ArtifactSharing, viewer: ArtifactViewer): boolean {
  if (sharing.orgId !== viewer.orgId) return false
  if (viewer.principal.role === 'viewer' && !ORGANIZATION_VIEWER_MAY.includes(permission)) return false
  const role = artifactRoleOf(sharing, viewer)
  if (sharing.fixed && permission !== ArtifactPermission.View) return false
  if (
    sharing.unlisted &&
    (permission === ArtifactPermission.Share || permission === ArtifactPermission.TransferOwnership)
  )
    return false
  const orgOwner = viewer.principal.role === 'owner'
  // D42 (2026-12-09): only the owner shares; there is no "editors can share" any more.
  switch (permission) {
    case ArtifactPermission.View:
    case ArtifactPermission.Fork:
      return roleAtLeast(role, 'viewer')
    case ArtifactPermission.Update:
    case ArtifactPermission.Rename:
    case ArtifactPermission.AddTo:
      return roleAtLeast(role, 'editor')
    case ArtifactPermission.Share:
      return role === 'owner'
    // Moving follows the folder rules: edit on what moves and on the destination (rule 11).
    case ArtifactPermission.Move:
      return roleAtLeast(role, 'editor')
    case ArtifactPermission.SetEditorsCanShare:
      return false
    case ArtifactPermission.TransferOwnership:
      return role === 'owner' || (orgOwner && (sharing.ownerIdentity === null || !sharing.ownerIsMember))
    case ArtifactPermission.Delete:
      return role === 'owner' || orgOwner
    case ArtifactPermission.ModerateLink:
      return role === 'owner' || orgOwner
  }
}

/** Why a move is refused: no right on what moves, or none on the destination. */
export type MoveRefusal = 'item' | 'destination'

/** Rule 11 and §15: a move needs Move (edit) on the item and AddTo on the destination; null is the owner's top level. */
export function moveRefusal(
  item: ArtifactSharing,
  destination: ArtifactSharing | null,
  viewer: ArtifactViewer
): MoveRefusal | null {
  if (!artifactCan(ArtifactPermission.Move, item, viewer)) return 'item'
  if (destination && !artifactCan(ArtifactPermission.AddTo, destination, viewer)) return 'destination'
  return null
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

/** §16.1: the sharing an artifact migrates to from its audience and its live `latest` link's audience; general access is one choice (D44). */
export function migratedSharing(legacy: LegacyArtifactAudience, latestLink: 'public' | 'org' | null): MigratedSharing {
  const scoped = legacy.visibility === 'external' && legacy.externalProvider !== null && legacy.externalScopeId !== null
  const entries: ArtifactAccessEntry[] = []
  if (legacy.visibility === 'editors' && legacy.editorsAgentId !== null) {
    entries.push({ principal: { kind: 'agentEditors', agentId: legacy.editorsAgentId }, role: 'editor' })
  }
  // D42, D43: editors never share and nothing is unlisted, so both switches are off.
  const base = { listed: false, editorsCanShare: false, entries }
  if (latestLink === 'public') return { ...base, generalAccess: 'link', generalAccessRole: 'viewer' }
  if (latestLink === 'org' && legacy.visibility !== 'org') {
    return { ...base, generalAccess: 'organization', generalAccessRole: 'viewer' }
  }
  if (legacy.visibility === 'org') return { ...base, generalAccess: 'organization', generalAccessRole: 'editor' }
  if (scoped) return { ...base, generalAccess: 'conversation', generalAccessRole: 'editor' }
  return { ...base, generalAccess: 'restricted', generalAccessRole: 'viewer' }
}

/** What older clients' writes change: general access, its switches and the list (§4.1 Compatibility). */
export interface SharingState extends MigratedSharing {
  generalAccessOverride?: boolean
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

/** An older client turning the `latest` link on as `public` or `org`, or off (null): general access follows the link, one choice (§8.3, D44). */
export function sharingAfterLatestLink(state: SharingState, link: 'public' | 'org' | null): SharingState {
  // A moved item has no standalone link; a delayed revocation callback must not replace its inheritance.
  if (state.generalAccessOverride === false && link === null) return state
  if (state.generalAccessOverride === false) state = { ...state, generalAccessOverride: true }
  switch (link) {
    case 'public':
      if (state.generalAccess === 'link') return state
      return { ...state, generalAccess: 'link', generalAccessRole: 'viewer' }
    case 'org':
      if (state.generalAccess === 'organization') return state
      return { ...state, generalAccess: 'organization', generalAccessRole: 'viewer' }
    case null:
      // Only the tier the link is goes.
      return state.generalAccess === 'link'
        ? { ...state, generalAccess: 'restricted', generalAccessRole: 'viewer' }
        : state
  }
}

/** An older client moving the audience between `private` and `org` (§4.1 Compatibility): one choice that replaces the last, `org` is members as editors (D44). */
export function sharingAfterAudienceWrite(state: SharingState, audience: 'private' | 'org'): SharingState {
  if (state.generalAccessOverride === false) state = { ...state, generalAccessOverride: true }
  return audience === 'org'
    ? { ...state, generalAccess: 'organization', generalAccessRole: 'editor' }
    : { ...state, generalAccess: 'restricted', generalAccessRole: 'viewer' }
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
    ...(state.generalAccessOverride === false ? { generalAccessOverride: true } : {}),
    generalAccess: change.tier,
    generalAccessRole: change.tier === 'restricted' ? 'viewer' : change.role,
    // D43: the organization tier is always on the Artifacts page.
    listed: change.tier === 'organization'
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
    (a.generalAccessOverride ?? true) === (b.generalAccessOverride ?? true) &&
    a.generalAccess === b.generalAccess &&
    a.generalAccessRole === b.generalAccessRole &&
    a.listed === b.listed &&
    a.editorsCanShare === b.editorsCanShare &&
    roles(a.entries) === roles(b.entries)
  )
}
