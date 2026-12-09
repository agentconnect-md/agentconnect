// Sharing in the console (artifacts.md §6, §8.3): People with access, general access and links in the Share dialog, and what a share page shows.
import { ApiError } from '@/lib/api'
import {
  ARTIFACTS_NOT_ENABLED,
  type ArtifactAccessEntry,
  type ArtifactDto,
  type ArtifactFolderShareDto,
  type ArtifactFolderDto,
  type ArtifactFolderRef,
  type ArtifactGeneralAccessTier,
  type ArtifactGrantRole,
  type ArtifactPrincipal,
  type ArtifactShareDto,
  type ArtifactSharing
} from '@/lib/artifact'

/** The CP's refusal when §6.3 does not let the caller take a share action. */
export const ARTIFACT_SHARE_FORBIDDEN = 'ARTIFACT_SHARE_FORBIDDEN'
export const ARTIFACT_REVISION_NOT_READY = 'ARTIFACT_REVISION_NOT_READY'
export const ARTIFACT_SHARE_NOT_FOUND = 'ARTIFACT_SHARE_NOT_FOUND'
export const ARTIFACT_SHARE_REVOKED = 'ARTIFACT_SHARE_REVOKED'
export const ARTIFACT_SHARE_MEMBERS_ONLY = 'ARTIFACT_SHARE_MEMBERS_ONLY'
/** A reset of a link made before D27, whose address was never stored. */
export const ARTIFACT_SHARE_LEGACY = 'ARTIFACT_SHARE_LEGACY'
/** A share page's file read after its `latest` link moved on to a newer revision. */
export const ARTIFACT_SHARE_REVISION_CHANGED = 'ARTIFACT_SHARE_REVISION_CHANGED'

/** The console page a share link opens, outside every organization path. */
export const SHARE_PAGE_PREFIX = '/share/'

/** Who is looking at the dialog: the artifact with the CP's `permissions` for them, and their user id. */
export interface ShareViewer {
  artifact: Pick<ArtifactDto, 'permissions'>
  userId: string | null
}

/** §6.3: turning off or resetting any link, as the CP decided for the viewer. */
export function canManageLinks(viewer: ShareViewer): boolean {
  return viewer.artifact.permissions.revokeShares
}

/** The member who last turned a link on may also turn it off; the server confirms with their linked identities. */
export function canTurnOffShare(viewer: ShareViewer, share: Pick<ArtifactShareDto, 'enabledBy'>): boolean {
  if (canManageLinks(viewer)) return true
  return viewer.userId !== null && share.enabledBy.userId === viewer.userId
}

/** A legacy link's address was never stored, so it has nothing to reset. */
export function canResetShare(viewer: ShareViewer, share: Pick<ArtifactShareDto, 'legacy'>): boolean {
  return !share.legacy && canManageLinks(viewer)
}

/** The refusals of the sharing routes (artifacts.md §6.4). */
export const ARTIFACT_ACCESS_PRINCIPAL_INVALID = 'ARTIFACT_ACCESS_PRINCIPAL_INVALID'
export const ARTIFACT_TRANSFER_FORBIDDEN = 'ARTIFACT_TRANSFER_FORBIDDEN'
export const ARTIFACT_TRANSFER_TARGET_INVALID = 'ARTIFACT_TRANSFER_TARGET_INVALID'
export const ARTIFACT_NO_CONVERSATION = 'ARTIFACT_NO_CONVERSATION'

/** A principal's key, as the CP names its People-with-access entry. */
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

/** An entry's principal as a request names it, without what the CP added to show it. */
export function principalOf(entry: ArtifactAccessEntry): ArtifactPrincipal {
  const { principal } = entry
  switch (principal.kind) {
    case 'identity':
      return { kind: 'identity', identity: principal.identity }
    case 'organization':
      return { kind: 'organization' }
    case 'conversation':
      return { kind: 'conversation', provider: principal.provider, scopeId: principal.scopeId }
    case 'agentEditors':
      return { kind: 'agentEditors', agentId: principal.agentId }
  }
}

// The CP's chat identity shape: a platform, then at least a workspace and a user id, no colon or whitespace inside.
const CHAT_IDENTITY = /^[a-z][a-z0-9_-]*(?::[^:\s]+){2,}$/

/** A typed `<platform>:<workspace>:<uid>` that can go on the list before it is linked; null for anything else. */
export function chatIdentityOf(text: string): string | null {
  const identity = text.trim()
  return identity.length <= 512 && !identity.startsWith('user:') && CHAT_IDENTITY.test(identity) ? identity : null
}

/** The general access tiers offered, artifacts and folders alike; Anyone in the conversation only on an object created in one (§6.2). */
export function generalAccessTiers(sharing: Pick<ArtifactSharing, 'conversation'>): ArtifactGeneralAccessTier[] {
  return sharing.conversation
    ? ['restricted', 'conversation', 'organization', 'link']
    : ['restricted', 'organization', 'link']
}

const TIER_RANK: Record<ArtifactGeneralAccessTier, number> = {
  restricted: 0,
  conversation: 1,
  organization: 2,
  link: 3
}

/** Whether moving general access from `from` to `to` takes it away from someone, which the dialog confirms first. */
export function narrowsAccess(from: ArtifactGeneralAccessTier, to: ArtifactGeneralAccessTier): boolean {
  return TIER_RANK[to] < TIER_RANK[from]
}

const ROLE_RANK: Record<ArtifactGrantRole, number> = { viewer: 0, editor: 1 }

/** One grant a folder above gives an item, shown greyed in its Share dialog with the folder's name (artifacts.md §6.4). */
export interface InheritedEntry {
  key: string
  principal: ArtifactAccessEntry['principal']
  role: ArtifactGrantRole
  folder: ArtifactFolderRef
}

/** The general access a folder above gives an item, the widest one in the chain. */
export interface InheritedGeneralAccess {
  tier: ArtifactGeneralAccessTier
  role: ArtifactGrantRole
  folder: ArtifactFolderRef
  conversation: ArtifactSharing['conversation']
}

export interface Inherited {
  entries: Map<string, InheritedEntry>
  generalAccess: InheritedGeneralAccess | null
}

export const NOTHING_INHERITED: Inherited = { entries: new Map(), generalAccess: null }

/** What the folders above an item give it (rule 9), nearest folder first: each list entry and owner (an editor, rule 10), and general access. */
export function inheritedFrom(chain: readonly Pick<ArtifactFolderDto, 'id' | 'name' | 'sharing'>[]): Inherited {
  const entries = new Map<string, InheritedEntry>()
  let generalAccess: InheritedGeneralAccess | null = null
  // The highest role wins; between equals, the nearest folder, which is the one to change.
  const keep = (next: InheritedEntry) => {
    const held = entries.get(next.key)
    if (!held || ROLE_RANK[next.role] > ROLE_RANK[held.role]) entries.set(next.key, next)
  }
  for (const folder of chain) {
    const ref = { id: folder.id, name: folder.name }
    const { owner, entries: listed, generalAccess: general, conversation } = folder.sharing
    if (owner?.userId) {
      const identity = `user:${owner.userId}`
      keep({
        key: principalKey({ kind: 'identity', identity }),
        principal: { kind: 'identity', identity, person: owner },
        role: 'editor',
        folder: ref
      })
    }
    for (const entry of listed) keep({ key: entry.key, principal: entry.principal, role: entry.role, folder: ref })
    if (general.tier !== 'restricted' && (!generalAccess || accessRank(general) > accessRank(generalAccess)))
      generalAccess = { tier: general.tier, role: general.role, folder: ref, conversation }
  }
  return { entries, generalAccess }
}

const accessRank = (access: { tier: ArtifactGeneralAccessTier; role: ArtifactGrantRole }) =>
  TIER_RANK[access.tier] * 2 + ROLE_RANK[access.role]

/** A row of People with access: an own entry, or one a folder gives at least as much as the entry itself does. */
export type ShareRow =
  | { kind: 'own'; entry: ArtifactAccessEntry }
  | { kind: 'inherited'; inherited: InheritedEntry; own: ArtifactAccessEntry | null }

/** The list's rows: own entries in order, merged with what a folder gives the same principal, then the rest of what folders give. */
export function shareRows(
  entries: readonly ArtifactAccessEntry[],
  inherited: Inherited,
  ownerKey: string | null
): ShareRow[] {
  const rows: ShareRow[] = entries.map((entry) => {
    const from = inherited.entries.get(entry.key)
    return from && ROLE_RANK[entry.role] <= ROLE_RANK[from.role]
      ? { kind: 'inherited', inherited: from, own: entry }
      : { kind: 'own', entry }
  })
  const own = new Set(entries.map((entry) => entry.key))
  for (const from of inherited.entries.values())
    if (!own.has(from.key) && from.key !== ownerKey) rows.push({ kind: 'inherited', inherited: from, own: null })
  return rows
}

/** Whether a role picked for an inherited row is lower than what the folder gives, which only the folder can change (rule 9). */
export function lowersInherited(role: ArtifactGrantRole, inherited: Pick<InheritedEntry, 'role'>): boolean {
  return ROLE_RANK[role] < ROLE_RANK[inherited.role]
}

/** Whether lowering general access to `next` changes nothing because a folder above already gives the current access (rule 9). */
export function generalAccessHeldByFolder(
  current: { tier: ArtifactGeneralAccessTier; role: ArtifactGrantRole },
  next: { tier: ArtifactGeneralAccessTier; role: ArtifactGrantRole },
  inherited: InheritedGeneralAccess | null
): boolean {
  if (!inherited) return false
  const lowers =
    narrowsAccess(current.tier, next.tier) ||
    (current.tier === next.tier && current.tier !== 'restricted' && ROLE_RANK[next.role] < ROLE_RANK[current.role])
  return lowers && accessRank(current) <= accessRank(inherited)
}

/** The member an entry can transfer ownership to: a member's own entry, never a group or a chat identity (§6.4). */
export function transferTargetOf(entry: ArtifactAccessEntry, memberIds: ReadonlySet<string>): string | null {
  const { principal } = entry
  if (principal.kind !== 'identity' || !principal.identity.startsWith('user:')) return null
  const userId = principal.person.userId
  return userId && memberIds.has(userId) ? userId : null
}

/** The live `latest` public link, which is Anyone with the link (§8.3). */
export function publicLatestShare(shares: readonly ArtifactShareDto[]): ArtifactShareDto | null {
  return shares.find((s) => s.kind === 'latest' && s.live && !s.legacy && s.audience === 'public') ?? null
}

/** What Copy link copies: the public share page under Anyone with the link, the console address otherwise; null while unknown. */
export function copyLinkAddress(
  tier: ArtifactGeneralAccessTier,
  shares: readonly ArtifactShareDto[] | undefined,
  consoleAddress: string,
  origin: string
): string | null {
  if (tier !== 'link') return consoleAddress
  const latest = shares ? publicLatestShare(shares) : null
  return latest ? shareLink(latest, origin) : null
}

/** What Copy link copies for a folder: its public page under Anyone with the link, its console address otherwise (§15). */
export function folderCopyLinkAddress(
  tier: ArtifactGeneralAccessTier,
  shares: readonly Pick<ArtifactFolderShareDto, 'live' | 'link' | 'linkPath'>[] | undefined,
  consoleAddress: string,
  origin: string
): string | null {
  if (tier !== 'link') return consoleAddress
  const live = shares?.find((share) => share.live)
  return live ? shareLink(live, origin) : null
}

/** The links listed apart: live revision links, a members `latest` link made before D31, and live legacy links. */
export function linksApart(shares: readonly ArtifactShareDto[]): {
  fixed: ArtifactShareDto[]
  legacy: ArtifactShareDto[]
} {
  const latest = publicLatestShare(shares)
  return {
    fixed: shares.filter((s) => s.live && !s.legacy && s !== latest),
    legacy: shares.filter((s) => s.live && s.legacy)
  }
}

/** The list after one link changed: replaced in place, or first when it is new. */
export function upsertShare(shares: readonly ArtifactShareDto[] | undefined, share: ArtifactShareDto) {
  const list = shares ?? []
  return list.some((s) => s.id === share.id) ? list.map((s) => (s.id === share.id ? share : s)) : [share, ...list]
}

/** The list after a link was turned off: an off legacy link leaves the list, any other stays as off. */
export function turnedOffShare(shares: readonly ArtifactShareDto[] | undefined, share: ArtifactShareDto, at: string) {
  if (share.legacy) return (shares ?? []).filter((s) => s.id !== share.id)
  return upsertShare(shares, { ...share, live: false, revokedAt: at })
}

/** The links that open now, the `latest` one first, as a card or the viewer names them. */
export function liveShares(shares: readonly ArtifactShareDto[]): ArtifactShareDto[] {
  const live = shares.filter((share) => share.live)
  return [...live.filter((s) => s.kind === 'latest'), ...live.filter((s) => s.kind !== 'latest')]
}

/** A link's absolute address: the CP's when it knows the console origin, else this page's; null when not shown to the caller. */
export function shareLink(share: Pick<ArtifactShareDto, 'link' | 'linkPath'>, origin: string): string | null {
  if (share.link) return share.link
  return share.linkPath ? new URL(share.linkPath, origin).href : null
}

/** What a share page shows for a read that failed. */
export type SharePageProblem = 'notEnabled' | 'revoked' | 'notFound' | 'membersOnly' | 'signIn' | 'failed'

export function sharePageProblem(error: unknown): SharePageProblem {
  if (!(error instanceof ApiError)) return 'failed'
  if (error.code === ARTIFACTS_NOT_ENABLED) return 'notEnabled'
  if (error.status === 410 || error.code === ARTIFACT_SHARE_REVOKED) return 'revoked'
  if (error.code === ARTIFACT_SHARE_MEMBERS_ONLY) return 'membersOnly'
  if (error.status === 401) return 'signIn'
  if (error.status === 404) return 'notFound'
  return 'failed'
}

/** A share token from the page's route segment; null for anything the CP could never have minted. */
export function shareTokenOf(segment: string | undefined): string | null {
  if (!segment) return null
  let token: string
  try {
    token = decodeURIComponent(segment)
  } catch {
    return null
  }
  return /^[A-Za-z0-9_-]{1,256}$/.test(token) ? token : null
}
