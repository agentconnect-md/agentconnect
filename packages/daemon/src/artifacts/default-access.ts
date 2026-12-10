import type { PlaceAudience } from '../memory/layers.js'
import type { PlaceKind } from '../assistant/place-access.js'
import type { PlatformChannelInfo } from '../platforms/contract.js'
import { confirmsInternalAudience } from '../platforms/read-ports.js'

// Memory proves an open internal channel; other platforms must independently prove open admission and current channel access.
export function publicArtifactDefault(
  platform: string,
  audience: PlaceAudience,
  info?: PlatformChannelInfo,
  kind?: PlaceKind
): boolean {
  if (!info || info.isPrivate !== false) return false
  if (kind === 'dm' || kind === 'group_dm' || kind === 'webchat' || info.isIm || info.isMpim) return false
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
