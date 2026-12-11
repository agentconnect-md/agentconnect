import type { PlaceAudience } from '../memory/layers.js'
import type { PlaceKind } from '../assistant/place-access.js'
import type { PlatformChannelInfo } from '../platforms/contract.js'
import { confirmsInternalAudience } from '../platforms/read-ports.js'

// Confirmed open channels select organization membership, never anonymous access; platform admission evidence stays unchanged.
export function organizationArtifactDefault(
  platform: string,
  audience: PlaceAudience,
  info?: PlatformChannelInfo,
  kind?: PlaceKind
): boolean {
  if (!info || info.isPrivate !== false) return false
  if (kind === 'dm' || kind === 'group_dm' || kind === 'webchat' || info.isIm || info.isMpim) return false
  if (audience.external) return false
  if (info.publiclyJoinable === true) return true
  return (
    info.publiclyJoinable !== false &&
    confirmsInternalAudience(platform) &&
    info.externalReason === null &&
    audience.layer === 'shared' &&
    audience.confirmed === true &&
    !audience.external
  )
}
