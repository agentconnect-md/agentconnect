// A custom provider's own icon from `serverInfo.icons` (MCP 2025-11-25), stored in the icon store (mcp-tool-permissions.md §4.1).
import type { McpServerIcon } from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import type { OrgId } from '../domain/ids.js'
import { mcpProviderIconKey, type IconStore } from '../icons/icon-store.js'
import { MAX_ICON_BYTES, validateIconUpload } from '../icons/icon-validate.js'
import type { GuardedRequestInit, GuardedResult } from '../net/guarded-fetch.js'
import type { McpToolCatalogRepo } from '../persistence/ports.js'

/** The tile draws icons at 15px; this leaves room for a 4x display. */
const PREFERRED_MIN_PX = 64
/** Formats `validateIconUpload` accepts. An SVG is never stored: it can carry script. */
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp'])

/** The size an icon declares, in pixels of its shorter side; `any` (a scalable icon) is Infinity, absent is null. */
function declaredSize(icon: McpServerIcon): number | null {
  let best: number | null = null
  for (const size of icon.sizes ?? []) {
    if (size === 'any') return Infinity
    const match = /^(\d+)x(\d+)$/i.exec(size)
    if (!match) continue
    const px = Math.min(Number(match[1]), Number(match[2]))
    if (best === null || px > best) best = px
  }
  return best
}

/**
 * Pick the one icon to store: an `https:` raster icon, light or untagged before dark (the tile
 * sits on either theme, and an untagged icon is meant for both), then the smallest that is
 * at least {@link PREFERRED_MIN_PX}, then the largest below it, then one that declares no size.
 */
export function pickServerIcon(icons: readonly McpServerIcon[]): McpServerIcon | null {
  const usable = icons.filter((icon) => {
    if (!icon.src.startsWith('https://')) return false
    return icon.mimeType === undefined || RASTER_TYPES.has(icon.mimeType.toLowerCase())
  })
  const rank = (icon: McpServerIcon): [number, number] => {
    const theme = icon.theme === 'dark' ? 1 : 0
    const size = declaredSize(icon)
    if (size === null) return [theme, 3e9]
    if (size >= PREFERRED_MIN_PX) return [theme, size === Infinity ? 2e9 : size] // smallest big-enough first
    return [theme, 1e9 + (PREFERRED_MIN_PX - size)] // then the largest of the small ones
  }
  let best: McpServerIcon | null = null
  let bestRank: [number, number] | null = null
  for (const icon of usable) {
    const r = rank(icon)
    if (!bestRank || r[0] < bestRank[0] || (r[0] === bestRank[0] && r[1] < bestRank[1])) {
      best = icon
      bestRank = r
    }
  }
  return best
}

export type IconDial = (url: string, init?: GuardedRequestInit) => Promise<GuardedResult>

export interface McpServerIconDeps {
  store: IconStore
  catalogs: Pick<McpToolCatalogRepo, 'get' | 'setIcon'>
  /** A guarded GET with no private-address allowlist: an icon is never fetched from the deployment's own network. */
  dial: IconDial
  clock: Pick<Clock, 'now'>
  log?: { warn: (obj: Record<string, unknown>, message: string) => void }
}

/**
 * Store the icon a successful catalog fetch reported, or remove a stored one the server no
 * longer advertises. The icon is fetched once per source URL, without credentials or
 * redirects, and validated by its magic bytes and dimensions before it is stored, so the
 * console only ever loads it from the icon store. A failure keeps the previous icon.
 */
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

  const fail = (reason: string) => deps.log?.warn({ providerId, reason }, 'mcp server icon: not stored')
  // The relay already kept https only; the rest of the url's checks are the dial's.
  const result = await deps.dial(icon.src, {
    method: 'GET',
    headers: { accept: 'image/png,image/jpeg,image/webp' },
    maxBytes: MAX_ICON_BYTES
  })
  if (!result.ok) return fail(result.failure)
  // A redirect is never followed: the spec forbids one to another origin, and following it would re-resolve past the pin.
  if (result.response.status !== 200) return fail('status')
  const bytes = result.response.bytes
  if (!bytes || bytes.length === 0) return fail('empty')
  const valid = await validateIconUpload(bytes)
  if (!valid.ok) return fail('invalid_image')
  await deps.store.put(mcpProviderIconKey(providerId), bytes, valid.contentType)
  await deps.catalogs.setIcon(orgId, providerId, { src: icon.src, updatedAt: new Date(deps.clock.now()) })
}
