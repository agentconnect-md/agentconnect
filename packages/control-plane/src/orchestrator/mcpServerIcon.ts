// A custom provider's own icon from `serverInfo.icons`, copied into the icon store (mcp-tool-permissions.md §4.1).
import type { McpServerIcon } from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import { mcpProviderIconKey, type IconStore } from '../icons/icon-store.js'
import { MAX_ICON_BYTES, validateIconUpload } from '../icons/icon-validate.js'
import type { GuardedRequestInit, GuardedResult } from '../net/guarded-fetch.js'
import type { McpToolCatalogRepo } from '../persistence/ports.js'

// The tile draws icons at 15px; 64px leaves room for a 4x display.
const PREFERRED_MIN_PX = 64
// What `validateIconUpload` accepts; an SVG is never stored because it can carry script.
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp'])

// The largest square edge an icon declares: Infinity for `any`, null when it declares none.
function declaredSize(icon: McpServerIcon): number | null {
  let largest: number | null = null
  for (const size of icon.sizes ?? []) {
    if (size === 'any') return Infinity
    const match = /^(\d+)x(\d+)$/i.exec(size)
    if (!match) continue
    const edge = Math.min(Number(match[1]), Number(match[2]))
    if (largest === null || edge > largest) largest = edge
  }
  return largest
}

// Orders icons by fit: big enough (smallest first), then scalable, then too small (largest first), then unsized.
function bySizeFit(a: McpServerIcon, b: McpServerIcon): number {
  const tier = (size: number | null) => (size === null ? 3 : size === Infinity ? 1 : size >= PREFERRED_MIN_PX ? 0 : 2)
  const sa = declaredSize(a)
  const sb = declaredSize(b)
  if (tier(sa) !== tier(sb)) return tier(sa) - tier(sb)
  if (sa === null || sb === null || sa === sb) return 0
  return tier(sa) === 0 ? sa - sb : sb - sa
}

// The icon to store: an https raster icon, light or untagged before dark, then the best size fit.
export function pickServerIcon(icons: readonly McpServerIcon[]): McpServerIcon | null {
  const usable = icons.filter(
    (icon) =>
      icon.src.startsWith('https://') && (icon.mimeType === undefined || RASTER_TYPES.has(icon.mimeType.toLowerCase()))
  )
  const isDark = (icon: McpServerIcon) => (icon.theme === 'dark' ? 1 : 0)
  return usable.sort((a, b) => isDark(a) - isDark(b) || bySizeFit(a, b))[0] ?? null
}

export type IconDial = (url: string, init?: GuardedRequestInit) => Promise<GuardedResult>

export interface McpServerIconDeps {
  store: IconStore
  catalogs: Pick<McpToolCatalogRepo, 'get' | 'setIcon'>
  // A guarded GET with no outbound allowlist: an icon is never fetched from the deployment's own network.
  dial: IconDial
  clock: Pick<Clock, 'now'>
  log?: { warn: (obj: Record<string, unknown>, message: string) => void }
}

// Store the picked icon once per source, or remove one the server dropped; a failure keeps the previous icon.
export async function syncMcpServerIcon(
  deps: McpServerIconDeps,
  orgId: OrgId,
  providerId: string,
  icons: readonly McpServerIcon[]
): Promise<void> {
  const current = await deps.catalogs.get(orgId, providerId)
  const icon = pickServerIcon(icons)
  if (!icon) {
    if (!current?.iconSrc) return
    await deps.store.delete(mcpProviderIconKey(providerId))
    await deps.catalogs.setIcon(orgId, providerId, null)
    return
  }
  if (current?.iconSrc === icon.src && current.iconUpdatedAt) return

  const skip = (reason: string) => deps.log?.warn({ providerId, reason }, 'mcp server icon: not stored')
  // No credentials ride the request, and a redirect is refused rather than followed (spec §icons).
  const result = await deps.dial(icon.src, {
    method: 'GET',
    headers: { accept: 'image/png,image/jpeg,image/webp' },
    maxBytes: MAX_ICON_BYTES
  })
  if (!result.ok) return skip(result.failure)
  if (result.response.status !== 200) return skip('status')
  const bytes = result.response.bytes
  if (!bytes || bytes.length === 0) return skip('empty')
  const valid = await validateIconUpload(bytes)
  if (!valid.ok) return skip('invalid_image')
  await deps.store.put(mcpProviderIconKey(providerId), bytes, valid.contentType)
  await deps.catalogs.setIcon(orgId, providerId, { src: icon.src, updatedAt: new Date(deps.clock.now()) })
}
