// Artifact links (artifacts.md §8.3): mint, seal and hash tokens and keep the rows; the caller decides who may act (§6.3).
import { createHmac, randomBytes } from 'node:crypto'
import type { Clock } from '../domain/clock.js'
import { OrgId } from '../domain/ids.js'
import { orgScope, type SecretCipher } from '../secrets/cipher.js'
import { sharingAfterLatestLink } from '../authorization/artifact-roles.js'
import type {
  ArtifactFolderRecord,
  ArtifactFolderRepo,
  ArtifactFolderShareRecord,
  ArtifactLinkRecord,
  ArtifactRecord,
  ArtifactRepo,
  ArtifactShareAudience,
  ArtifactShareObject,
  ArtifactSharePageQuery,
  ArtifactShareRecord,
  ArtifactShareRepo,
  ArtifactShareTarget,
  ArtifactShareToken,
  SharingObserver
} from '../persistence/ports.js'

const TOKEN_BYTES = 32
// base64url of 32 bytes, without padding.
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HASH_DOMAIN = 'agentconnect:artifact-share:v1\0'
// A concurrent creation or turn-off can make one attempt start over; three cover any interleaving of two callers.
const TURN_ON_ATTEMPTS = 3

/** The console page a share link opens; the web app serves it, and the token is the last segment. */
export const ARTIFACT_SHARE_PAGE_PREFIX = '/share/'
/** The console page a folder's public address opens (artifacts.md §15). */
export const ARTIFACT_FOLDER_SHARE_PAGE_PREFIX = '/share/folders/'

/** The token of a share address as a person pastes it, and the artifact or subfolder opened inside a folder's; null for anything else. */
export function parseShareLink(link: string): { token: string; artifactId?: string; folderId?: string } | null {
  let url: URL
  try {
    url = new URL(link.trim(), 'https://console.invalid')
  } catch {
    return null
  }
  const folder = url.pathname.startsWith(ARTIFACT_FOLDER_SHARE_PAGE_PREFIX)
  const prefix = folder ? ARTIFACT_FOLDER_SHARE_PAGE_PREFIX : ARTIFACT_SHARE_PAGE_PREFIX
  const token = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length).replace(/\/$/, '') : ''
  if (!TOKEN_RE.test(token)) return null
  if (!folder) return { token }
  const artifactId = url.searchParams.get('artifact')
  const folderId = url.searchParams.get('folder')
  // An unreadable id must not widen the request to the whole folder.
  if (artifactId !== null) return UUID_RE.test(artifactId) ? { token, artifactId } : null
  if (folderId !== null) return UUID_RE.test(folderId) ? { token, folderId } : null
  return { token }
}

export function artifactShareLinkPath(token: string): string {
  return `${ARTIFACT_SHARE_PAGE_PREFIX}${token}`
}

/** Peppered, domain-separated HMAC so a share token can never be replayed as another kind of token. */
export class ArtifactShareCodec {
  constructor(private readonly pepper: string) {}

  mint(): { token: string; hash: string; displayTail: string } {
    const token = randomBytes(TOKEN_BYTES).toString('base64url')
    return { token, hash: this.hashUnchecked(token), displayTail: `…${token.slice(-6)}` }
  }

  /** Null for anything this control plane could not have minted, so a malformed token never reaches the database. */
  hash(token: string): string | null {
    return TOKEN_RE.test(token) ? this.hashUnchecked(token) : null
  }

  private hashUnchecked(token: string): string {
    return createHmac('sha256', this.pepper).update(HASH_DOMAIN).update(token).digest('hex')
  }
}

/** A link's address: the token, the console path and, when the console origin is known, the absolute link. */
export interface ArtifactLink {
  token: string
  linkPath: string
  link?: string
}

/** Why nothing may be Anyone with the link: the operator blocked this object, or the installation offers no public links (§8.5). */
export type PublicClosed = 'public-blocked' | 'public-disabled'

export type ArtifactTurnOnResult =
  | { state: 'gone' }
  | { state: 'forbidden' }
  | { state: PublicClosed }
  | { state: 'live'; share: ArtifactShareRecord; turnedOn: boolean; link: ArtifactLink }

export type ArtifactFolderTurnOnResult =
  | { state: 'gone' | 'forbidden' | PublicClosed }
  | { state: 'live'; share: ArtifactFolderShareRecord; turnedOn: boolean; link: ArtifactLink }

/** What a token names: a link with its artifact or a folder's address with its folder, or an address a reset replaced. */
export type ResolvedArtifactShare =
  | { state: 'found'; object: 'artifact'; share: ArtifactShareRecord; artifact: ArtifactRecord }
  | { state: 'found'; object: 'folder'; share: ArtifactFolderShareRecord; folder: ArtifactFolderRecord }
  | { state: 'replaced' }

export interface ArtifactShareServiceDeps {
  shares: ArtifactShareRepo
  codec: ArtifactShareCodec
  /** Seals each token under its organization's scope, so the database alone reveals no link (§8.3). */
  cipher: SecretCipher
  clock: Clock
  webAppUrl?: string
  /** The installation offers no public links (`ARTIFACTS_PUBLIC_LINKS=off`): none is turned on, and none opens. */
  publicLinksOff?: boolean
  /** General access follows the `latest` link's audience, or null once it is off (artifacts.md §8.3). */
  latestLinkChanged?: (orgId: string, artifactId: string, observe?: SharingObserver<ArtifactRecord>) => Promise<unknown>
  /** A folder's general access follows its public address, as an artifact's follows its `latest` link (§15). */
  folderLinkChanged?: (
    orgId: string,
    folderId: string,
    observe?: SharingObserver<ArtifactFolderRecord>
  ) => Promise<unknown>
}

/** `latestLinkChanged` over the artifact repo: general access follows an older client's `latest` link. */
export function generalAccessFollowsLatestLink(
  artifacts: Pick<ArtifactRepo, 'changeSharing'>
): NonNullable<ArtifactShareServiceDeps['latestLinkChanged']> {
  // The link's state is read under the artifact's lock, so callbacks of racing requests converge on the last one.
  return (orgId, artifactId, observe) =>
    artifacts.changeSharing(orgId, artifactId, sharingAfterLatestLink, undefined, observe)
}

/** `folderLinkChanged` over the folder repo: turning a folder's address off leaves it Restricted, as `latest` does an artifact. */
export function generalAccessFollowsFolderLink(
  folders: Pick<ArtifactFolderRepo, 'changeSharing'>
): NonNullable<ArtifactShareServiceDeps['folderLinkChanged']> {
  return (orgId, folderId, observe) =>
    folders.changeSharing(orgId, folderId, sharingAfterLatestLink, undefined, observe)
}

export class ArtifactShareService {
  constructor(private readonly deps: ArtifactShareServiceDeps) {}

  /** Why the object may not be public, or null; every public read and every way to turn one on asks this (§8.5). */
  publicClosed(object: { publicBlocked?: true }): PublicClosed | null {
    if (this.deps.publicLinksOff) return 'public-disabled'
    return object.publicBlocked ? 'public-blocked' : null
  }

  /** What an address belongs to, whether it is live, off or replaced. */
  async objectOf(token: string): Promise<ArtifactShareObject | null> {
    const hash = this.deps.codec.hash(token)
    return hash ? this.deps.shares.objectOfToken(hash) : null
  }

  /** The operator closes or reopens public access; lifting a block turns nothing back on. Null when the object is gone. */
  setPublicBlock(
    object: ArtifactShareObject,
    blocked: boolean
  ): Promise<{ name: string; blockedAt: Date | null } | null> {
    return this.deps.shares.setPublicBlock(object, blocked ? new Date(this.deps.clock.now()) : null)
  }

  /** Turn on an off or new `latest` link with `audience`, or return a live one with the audience it has (D27, §7.1). */
  async turnOn(input: {
    orgId: string
    artifactId: string
    target: ArtifactShareTarget
    audience: ArtifactShareAudience
    enabledByIdentity: string
    mayTurnOn: boolean
    forLinkTier?: boolean
    /** Told the general access that follows the link, as in every method below that takes one. */
    observe?: SharingObserver<ArtifactRecord>
  }): Promise<ArtifactTurnOnResult> {
    if (input.audience === 'public' && this.deps.publicLinksOff) return { state: 'public-disabled' }
    const { observe, ...request } = input
    for (let attempt = 0; attempt < TURN_ON_ATTEMPTS; attempt += 1) {
      // Only a link that has no row yet needs a token, and sealing one may call out to the key service.
      const existing = await this.deps.shares.find(input.orgId, input.artifactId, input.target)
      const fresh = existing ? undefined : await this.freshToken(input.orgId)
      const result = await this.deps.shares.turnOn({ ...request, ...(fresh ? { fresh } : {}) })
      if (result.state === 'needs-token') continue
      // Blocked after general access already said Anyone with the link: it follows the link back.
      if (result.state === 'public-blocked' && input.forLinkTier)
        await this.deps.latestLinkChanged?.(input.orgId, input.artifactId)
      if (result.state !== 'live') return result
      const link = await this.linkOf(result.share)
      if (!link) throw new Error('a non-legacy artifact link has no sealed token')
      if (result.turnedOn) await this.followLatest(result.share, observe)
      return { state: 'live', share: result.share, turnedOn: result.turnedOn, link }
    }
    throw new Error('artifact link turn-on did not settle')
  }

  /** The link's address, for a caller who may copy it (§6.3); null for a legacy link, whose token was never stored. */
  async linkOf(share: ArtifactLinkRecord): Promise<ArtifactLink | null> {
    if (share.legacy || share.sealedToken === null) return null
    const token = await this.deps.cipher.open(share.sealedToken, orgScope(OrgId(share.orgId)))
    const linkPath = `${'folderId' in share ? ARTIFACT_FOLDER_SHARE_PAGE_PREFIX : ARTIFACT_SHARE_PAGE_PREFIX}${token}`
    const base = this.deps.webAppUrl?.replace(/\/+$/, '')
    return { token, linkPath, ...(base ? { link: `${base}${linkPath}` } : {}) }
  }

  /** Anyone with the link was chosen on a folder: its public address turned on, at the address it had (§15). */
  async folderPublic(orgId: string, folderId: string, enabledByIdentity: string): Promise<ArtifactFolderTurnOnResult> {
    if (this.deps.publicLinksOff) return { state: 'public-disabled' }
    for (let attempt = 0; attempt < TURN_ON_ATTEMPTS; attempt += 1) {
      const existing = await this.deps.shares.findFolder(orgId, folderId)
      const fresh = existing ? undefined : await this.freshToken(orgId)
      const result = await this.deps.shares.turnOnFolder({
        orgId,
        folderId,
        enabledByIdentity,
        ...(fresh ? { fresh } : {})
      })
      if (result.state === 'live') {
        const link = await this.linkOf(result.share)
        if (!link) throw new Error('a folder link has no sealed token')
        return { state: 'live', share: result.share, turnedOn: result.turnedOn, link }
      }
      if (result.state === 'public-blocked') await this.deps.folderLinkChanged?.(orgId, folderId)
      if (result.state !== 'needs-token') return { state: result.state }
    }
    throw new Error('folder link turn-on did not settle')
  }

  /** Turns the folder's address off after general access left Anyone with the link, so it is not moved again. */
  turnOffFolder(orgId: string, folderId: string): Promise<number> {
    return this.deps.shares.revokeFolderForTier(orgId, folderId, new Date(this.deps.clock.now()))
  }

  /** The folder's public address, live or off. */
  folderLink(orgId: string, folderId: string): Promise<ArtifactFolderShareRecord | null> {
    return this.deps.shares.findFolder(orgId, folderId)
  }

  getFolderLink(orgId: string, folderId: string, shareId: string): Promise<ArtifactFolderShareRecord | null> {
    return this.deps.shares.getFolder(orgId, folderId, shareId)
  }

  /** Turns the folder's address off; general access follows, leaving it Restricted (§8.3, §15). */
  async revokeFolder(
    orgId: string,
    folderId: string,
    shareId: string,
    observe?: SharingObserver<ArtifactFolderRecord>
  ): Promise<ArtifactFolderShareRecord | null> {
    const at = new Date(this.deps.clock.now())
    const share = await this.deps.shares.revokeFolder(orgId, folderId, shareId, at)
    if (share) await this.deps.folderLinkChanged?.(orgId, folderId, observe)
    return share
  }

  /** A new address for the folder, live or off as it was; the old one answers 410 (P7). */
  async resetFolder(orgId: string, folderId: string, shareId: string): Promise<ArtifactFolderShareRecord | null> {
    const fresh = await this.freshToken(orgId)
    return this.deps.shares.resetFolder(orgId, folderId, shareId, fresh, new Date(this.deps.clock.now()))
  }

  /** Every live folder address in the organization with its folder, for the public-links review (§6.3). */
  listActiveFoldersInOrg(orgId: string, page: ArtifactSharePageQuery) {
    return this.deps.shares.listActiveFoldersInOrg(orgId, page)
  }

  listActive(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]> {
    return this.deps.shares.listActive(orgId, artifactId)
  }

  /** The `latest` link a manager may act on, live or off; revision links are gone (D45). */
  listForArtifact(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]> {
    return this.deps.shares.listForArtifact(orgId, artifactId)
  }

  get(orgId: string, artifactId: string, shareId: string): Promise<ArtifactShareRecord | null> {
    return this.deps.shares.get(orgId, artifactId, shareId)
  }

  /** The audiences of the given artifacts' active shares, one row per artifact and audience. */
  activeAudiences(orgId: string, artifactIds: readonly string[]) {
    return this.deps.shares.activeAudiences(orgId, artifactIds)
  }

  /** Every active share of one audience in the organization with its artifact, for moderation (artifacts.md §6.3). */
  listActiveInOrg(orgId: string, audience: ArtifactShareAudience, page: ArtifactSharePageQuery) {
    return this.deps.shares.listActiveInOrg(orgId, audience, page)
  }

  /** The link stays the same (D16) and the switcher becomes the one who last turned it on; null when it is gone or off. */
  async setAudience(
    orgId: string,
    artifactId: string,
    shareId: string,
    audience: ArtifactShareAudience,
    enabledByIdentity: string,
    observe?: SharingObserver<ArtifactRecord>
  ): Promise<ArtifactShareRecord | null> {
    const share = await this.deps.shares.setAudience(orgId, artifactId, shareId, audience, enabledByIdentity)
    if (share) await this.followLatest(share, observe)
    return share
  }

  /** Takes effect on the next read of the link; repeating it keeps the first revocation time. */
  async revoke(
    orgId: string,
    artifactId: string,
    shareId: string,
    observe?: SharingObserver<ArtifactRecord>
  ): Promise<ArtifactShareRecord | null> {
    const share = await this.deps.shares.revoke(orgId, artifactId, shareId, new Date(this.deps.clock.now()))
    if (share) await this.followLatest(share, observe)
    return share
  }

  /** Anyone with the link was chosen: the `latest` link turned on, or switched, to `public`; general access was set first, so following it changes nothing. */
  async latestPublic(orgId: string, artifactId: string, enabledByIdentity: string): Promise<ArtifactTurnOnResult> {
    const target = { kind: 'latest' } as const
    return this.turnOn({
      orgId,
      artifactId,
      target,
      audience: 'public',
      enabledByIdentity,
      mayTurnOn: true,
      forLinkTier: true
    })
  }

  /** Turns the live `latest` links off, except those of `keep`, after general access was set, so it is not moved again (§8.3). */
  async turnOffLatest(orgId: string, artifactId: string): Promise<number> {
    return this.deps.shares.revokeLatestForTier(orgId, artifactId, new Date(this.deps.clock.now()))
  }

  /** Moves general access with a `latest` link that was just turned on, switched or turned off. */
  private async followLatest(share: ArtifactShareRecord, observe?: SharingObserver<ArtifactRecord>): Promise<void> {
    if (share.kind !== 'latest' || !this.deps.latestLinkChanged) return
    await this.deps.latestLinkChanged(share.orgId, share.artifactId, observe)
  }

  /** A new address on the same row, live or off as it was; the old one answers 410 (P7). */
  async reset(orgId: string, artifactId: string, shareId: string): Promise<ArtifactShareRecord | 'legacy' | null> {
    const share = await this.deps.shares.get(orgId, artifactId, shareId)
    if (!share || share.kind !== 'latest') return null
    const fresh = await this.freshToken(orgId)
    return this.deps.shares.reset(orgId, artifactId, shareId, fresh, new Date(this.deps.clock.now()))
  }

  /** The link a token names, off or not, with its artifact; `replaced` for an address a reset retired; null for anything else. */
  async resolve(token: string): Promise<ResolvedArtifactShare | null> {
    const hash = this.deps.codec.hash(token)
    if (!hash) return null
    const found = await this.deps.shares.findByTokenHash(hash)
    if (found) return { ...found, state: 'found' }
    return (await this.deps.shares.isRetiredToken(hash)) ? { state: 'replaced' } : null
  }

  private async freshToken(orgId: string): Promise<ArtifactShareToken> {
    const minted = this.deps.codec.mint()
    const sealedToken = await this.deps.cipher.seal(minted.token, orgScope(OrgId(orgId)))
    return { tokenHash: minted.hash, sealedToken, displayTail: minted.displayTail }
  }
}
