// Setting an artifact's or a folder's general access with its link coupling (artifacts.md §6.2, §8.3, §15), for the console routes and the agent's share tool.
import { withGeneralAccess, type GeneralAccessChange, type SharingState } from '../authorization/artifact-roles.js'
import type {
  ArtifactFolderRecord,
  ArtifactFolderRepo,
  ArtifactFolderShareRecord,
  ArtifactLinkRecord,
  ArtifactRecord,
  ArtifactRepo,
  ArtifactShareRecord,
  SharingObserver
} from '../persistence/ports.js'
import type { ArtifactLink, ArtifactShareService, PublicClosed } from './shares.js'

/** Under Anyone with the link: the link that is its public address, and whether this request turned it on. */
export interface PublicLink<S extends ArtifactLinkRecord> {
  share: S
  link: ArtifactLink
  turnedOn: boolean
}

export type GeneralAccessResult =
  | { state: 'no-conversation' }
  | { state: 'gone' | PublicClosed }
  | { state: 'set'; artifact: ArtifactRecord; publicLink?: PublicLink<ArtifactShareRecord> }

export type FolderGeneralAccessResult =
  | { state: 'no-conversation' | 'gone' | PublicClosed }
  | { state: 'set'; folder: ArtifactFolderRecord; publicLink?: PublicLink<ArtifactFolderShareRecord> }

type Shared = Pick<
  ArtifactRecord,
  | 'publicBlocked'
  | 'externalProvider'
  | 'externalScopeId'
  | 'generalAccess'
  | 'generalAccessProvider'
  | 'generalAccessScopeId'
>

/** The coupling both objects share: general access first under the object's lock, then the link on for `link` or off otherwise (§8.3). */
async function withLinkCoupling<O extends Shared, S extends ArtifactLinkRecord>(
  object: O,
  change: GeneralAccessChange,
  ops: {
    closed: () => PublicClosed | null
    set: () => Promise<O | null>
    on: () => Promise<{ state: 'gone' | 'forbidden' | PublicClosed } | ({ state: 'live' } & PublicLink<S>)>
    off: () => Promise<unknown>
    reread: () => Promise<O | null>
  }
): Promise<
  { state: 'no-conversation' | 'gone' | PublicClosed } | { state: 'set'; object: O; publicLink?: PublicLink<S> }
> {
  const closed = change.tier === 'link' ? ops.closed() : null
  if (closed) return { state: closed }
  if (lacksConversation(object, change)) return { state: 'no-conversation' }
  if (!(await ops.set())) return { state: 'gone' }
  let publicLink: PublicLink<S> | undefined
  if (change.tier === 'link') {
    // A later change that left the link meanwhile wins; this request then answers the object as it is.
    const on = await ops.on()
    if (on.state === 'gone') return { state: 'gone' }
    if (on.state === 'public-blocked' || on.state === 'public-disabled') return { state: on.state }
    if (on.state === 'live') publicLink = { share: on.share, link: on.link, turnedOn: on.turnedOn }
  } else {
    await ops.off()
  }
  const now = await ops.reread()
  if (!now) return { state: 'gone' }
  return { state: 'set', object: now, ...(publicLink && now.generalAccess === 'link' ? { publicLink } : {}) }
}

/** Sets an artifact's general access as asked, then turns the `latest` link on as `public` for `link` or off otherwise; the caller checked Share. */
export async function setGeneralAccess(
  deps: {
    artifacts: Pick<ArtifactRepo, 'changeSharing' | 'get'>
    shares: Pick<ArtifactShareService, 'publicClosed' | 'latestPublic' | 'turnOffLatest'>
  },
  orgId: string,
  artifact: ArtifactRecord,
  change: GeneralAccessChange,
  byIdentity: string,
  observe?: SharingObserver<ArtifactRecord>,
  /** Throws, under the artifact's lock, when the state it was approved from is gone (D62). */
  guard?: (state: SharingState) => void
): Promise<GeneralAccessResult> {
  const result = await withLinkCoupling(artifact, change, {
    closed: () => deps.shares.publicClosed(artifact),
    set: () =>
      deps.artifacts.changeSharing(
        orgId,
        artifact.id,
        (state) => {
          guard?.(state)
          return withGeneralAccess(state, change)
        },
        undefined,
        observe
      ),
    on: () => deps.shares.latestPublic(orgId, artifact.id, byIdentity),
    off: () => deps.shares.turnOffLatest(orgId, artifact.id),
    reread: () => deps.artifacts.get(orgId, artifact.id)
  })
  if (result.state !== 'set') return result
  return { state: 'set', artifact: result.object, ...(result.publicLink ? { publicLink: result.publicLink } : {}) }
}

/** A folder's general access as asked; Anyone with the link turns its public address on, leaving it turns it off (§15). */
export async function setFolderGeneralAccess(
  deps: {
    folders: Pick<ArtifactFolderRepo, 'changeSharing' | 'get'>
    shares: Pick<ArtifactShareService, 'publicClosed' | 'folderPublic' | 'turnOffFolder'>
  },
  orgId: string,
  folder: ArtifactFolderRecord,
  change: GeneralAccessChange,
  byIdentity: string,
  observe?: SharingObserver<ArtifactFolderRecord>
): Promise<FolderGeneralAccessResult> {
  const result = await withLinkCoupling(folder, change, {
    closed: () => deps.shares.publicClosed(folder),
    set: () =>
      deps.folders.changeSharing(orgId, folder.id, (state) => withGeneralAccess(state, change), undefined, observe),
    on: () => deps.shares.folderPublic(orgId, folder.id, byIdentity),
    off: () => deps.shares.turnOffFolder(orgId, folder.id),
    reread: () => deps.folders.get(orgId, folder.id)
  })
  if (result.state !== 'set') return result
  return { state: 'set', folder: result.object, ...(result.publicLink ? { publicLink: result.publicLink } : {}) }
}

/** Conversation access uses its effective inherited scope, or its creation scope when none was inherited. */
export function lacksConversation(object: Shared, change: GeneralAccessChange): boolean {
  return (
    change.tier === 'conversation' &&
    ((object.generalAccessProvider ?? object.externalProvider) === null ||
      (object.generalAccessScopeId ?? object.externalScopeId) === null)
  )
}
