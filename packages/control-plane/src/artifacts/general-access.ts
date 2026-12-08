// Setting an artifact's general access with its link coupling (artifacts.md §6.2, §8.3), shared by the console route and the agent's share tool.
import { withGeneralAccess, type GeneralAccessChange } from '../authorization/artifact-roles.js'
import type { ArtifactRecord, ArtifactRepo, ArtifactShareRecord } from '../persistence/ports.js'
import type { ArtifactLink, ArtifactShareService } from './shares.js'

export type GeneralAccessResult =
  | { state: 'no-conversation' }
  | { state: 'gone' }
  | {
      state: 'set'
      artifact: ArtifactRecord
      /** Under Anyone with the link: the `latest` link that is its public address. */
      publicLink?: { share: ArtifactShareRecord; link: ArtifactLink; turnedOn: boolean }
    }

/** Sets general access as asked, then turns the `latest` link on as `public` for `link` or off otherwise; the caller checked Share. */
export async function setGeneralAccess(
  deps: {
    artifacts: Pick<ArtifactRepo, 'changeSharing' | 'get'>
    shares: Pick<ArtifactShareService, 'latestPublic' | 'turnOffLatest'>
  },
  orgId: string,
  artifact: ArtifactRecord,
  change: GeneralAccessChange,
  byIdentity: string
): Promise<GeneralAccessResult> {
  if (change.tier === 'conversation' && (artifact.externalProvider === null || artifact.externalScopeId === null)) {
    return { state: 'no-conversation' }
  }
  // General access first, then the link; each link change acts on general access as it stands under the lock (§8.3).
  const changed = await deps.artifacts.changeSharing(orgId, artifact.id, (state) => withGeneralAccess(state, change))
  if (!changed) return { state: 'gone' }
  let publicLink: { share: ArtifactShareRecord; link: ArtifactLink; turnedOn: boolean } | undefined
  if (change.tier === 'link') {
    // A later change that left the link meanwhile wins; this request then answers the artifact as it is.
    const on = await deps.shares.latestPublic(orgId, artifact.id, byIdentity)
    if (on.state === 'gone') return { state: 'gone' }
    if (on.state === 'live') publicLink = { share: on.share, link: on.link, turnedOn: on.turnedOn }
  } else {
    await deps.shares.turnOffLatest(orgId, artifact.id)
  }
  const now = await deps.artifacts.get(orgId, artifact.id)
  if (!now) return { state: 'gone' }
  return { state: 'set', artifact: now, ...(publicLink && now.generalAccess === 'link' ? { publicLink } : {}) }
}
