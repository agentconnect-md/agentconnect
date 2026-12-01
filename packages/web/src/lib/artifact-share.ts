// Share links in the console (artifacts.md §6.3, §8.3): who may do what in the Share dialog, and what a share page shows.
import { ApiError } from '@/lib/api'
import {
  ARTIFACTS_NOT_ENABLED,
  type ArtifactDto,
  type ArtifactShareAudience,
  type ArtifactShareDto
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

/** Who is looking at the dialog: the artifact as the viewer read it, their organization role and their user id. */
export interface ShareViewer {
  artifact: Pick<ArtifactDto, 'viewerIsOwner'>
  role: string | null
  userId: string | null
}

/** §6.3: making a link `public` and switching its audience belong to the owner and organization owners who can view. */
export function canSharePublicly(viewer: ShareViewer): boolean {
  return viewer.artifact.viewerIsOwner || viewer.role === 'owner'
}

/** §6.3: the owner and organization owners turn off or reset any link, even without viewing the artifact. */
export function canManageLinks(viewer: ShareViewer): boolean {
  return viewer.artifact.viewerIsOwner || viewer.role === 'owner'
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

/** The link the dialog gives: the artifact's `latest` link, or one revision's own link (artifacts.md §8.3). */
export type ShareTarget = { kind: 'latest' } | { kind: 'revision'; revision: number }

/** The latest link while the newest revision is shown; the shown revision's link otherwise. */
export function defaultShareTarget(shown: number, newestShown: boolean): ShareTarget {
  return newestShown ? { kind: 'latest' } : { kind: 'revision', revision: shown }
}

export function isTargetShare(share: Pick<ArtifactShareDto, 'kind' | 'revision' | 'legacy'>, target: ShareTarget) {
  if (share.legacy || share.kind !== target.kind) return false
  return target.kind === 'latest' || share.revision === target.revision
}

/** The create body for a target: no revision asks for the `latest` link. */
export function shareRequest(target: ShareTarget, audience: ArtifactShareAudience) {
  return target.kind === 'latest' ? { audience } : { revision: target.revision, audience }
}

/** The dialog's groups: the target link (live or off), the other live links, and the live links made before D27. */
export function groupShares(
  shares: readonly ArtifactShareDto[],
  target: ShareTarget
): { target: ArtifactShareDto | null; others: ArtifactShareDto[]; legacy: ArtifactShareDto[] } {
  return {
    target: shares.find((share) => isTargetShare(share, target)) ?? null,
    others: shares.filter((share) => share.live && !share.legacy && !isTargetShare(share, target)),
    legacy: shares.filter((share) => share.live && share.legacy)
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
