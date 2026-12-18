// No 'use client' here: reached only from the console's client trees
// (ModalProvider and the views), exactly like `registry.ts`.

import { type CodeHostProvider } from '@agentconnect.md/protocol/code-host'
import { larkFeishuBrand, type LarkFeishuTarget } from '@/components/LarkFeishuSwitcher'
import type { BotDto } from '@/lib/api'
import { CODE_HOST_PROJECTION, TRIGGER_CODE_HOST_PROVIDERS } from '@/lib/code-hosts'
import { featureFlagEnabled } from '@/lib/feature-flags'
import { GOOGLE_MEETING, meetingServiceEnabled } from '@/lib/meeting-integration'
import { platformLabel } from '@/lib/platform-labels'
import { platformRegistry } from './registry'

/**
 * The console's HOST PROJECTIONS over the platform axis — the surfaces whose
 * ROW SET is "one entry per platform" but whose CONTENT the registry cannot
 * answer for: the install picker's tiles, the agent page's
 * empty-integrations tiles, and the Settings → Bots tab strip.
 *
 * Every row set here derives from `platformRegistry.ids()` (audit §10.6 F14 —
 * the Bots tab strip used to be a hand-written five-row table with its own
 * labels and nouns, so adding a platform silently left a tab missing). What the
 * host adds on top is projection, not membership:
 *
 *  - **display names** come from the console's one display-name table
 *    (`lib/platform-labels.ts`), never re-spelled here. §5's `displayName` is
 *    manifest data shared with the daemon/relay/CP and deliberately NOT a
 *    web-module member (contract D2);
 *  - the **core trigger kinds** (`webhook`, `github`, `gitlab`) are not platform
 *    modules at all — picking one mints an inbound hook rather than a bot
 *    identity — so the chassis lists them itself;
 *  - the **region axis** ({@link BOT_PLATFORM_TABS}), for the same D2 reason.
 *
 * The rule these exist to keep: adding a platform is ONE registry line. Nothing
 * in this file may become a second list of WHICH platforms exist —
 * `platform-set.test.tsx` fails if one does.
 */

/** One picker/tile row. `key` is an OPEN string — the platform axis is the
 *  registry's, and a closed union over it is a type-level lie the runtime does
 *  not back (audit §10.6 F15). See `Platform` in `AddIntegrationModal`. */
export interface PlatformTile {
  readonly key: string
  readonly label: string
}

/**
 * Project a set of platform ids onto picker tiles. Pure and exported so the
 * drift test can push an id through it that no module claims: an unregistered
 * id renders as ITSELF rather than being cast into a union that never had it.
 */
export function platformTiles(ids: readonly string[]): PlatformTile[] {
  return ids.map((id) => ({ key: id, label: platformLabel(id)?.picker ?? id }))
}

/**
 * The install picker's chat-platform tiles, in registry (picker) order. Gated
 * at the call site on the owning daemon's advertised adapters, so a tile can
 * never promise a platform the modal would refuse.
 */
export const BOT_PLATFORMS: readonly PlatformTile[] = platformTiles(platformRegistry.ids())

/** Place each module right before the tile its `pickerBefore` names; the rest keep registry order ahead of `core`. */
function pickerOrder(core: readonly PlatformTile[]): PlatformTile[] {
  const before = (tile: PlatformTile) => platformRegistry.get(tile.key)?.pickerBefore
  const tiles = [...BOT_PLATFORMS.filter((tile) => !before(tile)), ...core]
  // In registry order, each lands just ahead of its anchor, so modules sharing one anchor keep registry order.
  for (const tile of BOT_PLATFORMS.filter(before)) {
    const anchor = tiles.findIndex((candidate) => candidate.key === before(tile))
    tiles.splice(anchor < 0 ? tiles.length : anchor, 0, tile)
  }
  return tiles
}

/** Every picker choice: the chat platforms plus the core trigger kinds, none gated by daemon adapters (they ride the relay pool). */
export const PLATFORMS: readonly PlatformTile[] = pickerOrder([
  // One tile per code host with triggers the console can open a pane for; a tile that opens nothing is worse than none.
  ...TRIGGER_CODE_HOST_PROVIDERS.map((provider) => ({ key: provider, label: CODE_HOST_PROJECTION[provider].label })),
  // The generic trigger follows the named products.
  { key: 'webhook', label: 'Webhook' },
  // The agent's chat APIs, one entry per protocol; not a trigger, but it lives in the same Workflow group.
  { key: 'api', label: 'API' },
  // Makes the agent a notetaker in Google Meet calls (google-meeting-service.md §14); offered only with a meeting service.
  { key: GOOGLE_MEETING, label: 'Google Meeting' }
])

/** The core trigger kinds — every picker choice that is NOT a registry platform.
 *  Derived from the two lists rather than restated, so adding a trigger kind above
 *  is still one edit. These ride the relay pool, so no daemon's chat-adapter
 *  capabilities gate them; every picker must treat them as always available. */
export function isCoreTriggerKind(key: string): boolean {
  return !BOT_PLATFORMS.some((tile) => tile.key === key) && PLATFORMS.some((tile) => tile.key === key)
}

/** Whether this deployment offers installing a picker choice: on unless its module `requires` a flag that is off. */
export function platformOffered(key: string): boolean {
  if (key === GOOGLE_MEETING) return meetingServiceEnabled()
  const flag = platformRegistry.get(key)?.requires
  return !flag || featureFlagEnabled(flag)
}

/** What watching a code host does for the agent, in that host's own subject vocabulary. */
const CODE_HOST_BLURB: Record<CodeHostProvider, string> = {
  github: 'React to issues & PRs',
  gitlab: 'React to issues & MRs',
  gitea: 'React to issues & PRs',
  // No issues on Azure Repos (azure-devops-integration.md §11.4).
  'azure-devops': 'React to PRs'
}

/**
 * One-liners for the agent page's empty-integrations tiles, keyed by picker
 * choice. An open record rather than an exhaustive one for the same reason
 * {@link PlatformTile.key} is an open string; totality is kept by the drift
 * test instead of by a union the registry cannot produce.
 */
export const INTEGRATION_BLURB: Record<string, string> = {
  slack: 'Reply in channels & DMs',
  telegram: 'Reply in groups & chats',
  discord: 'Reply in servers',
  feishu: 'Reply in groups & chats',
  linear: 'Work delegated issues',
  qq: 'Reply in groups & chats',
  googlechat: 'Reply in spaces & DMs',
  dingtalk: 'Reply in groups & chats',
  msteams: 'Reply in channels & chats',
  wechat: 'Reply in your own chat',
  wecom: 'Reply in groups & chats',
  mattermost: 'Reply in channels & DMs',
  email: 'Reply to mail',
  // One row per code host the picker offers, read from the total table above.
  ...Object.fromEntries(TRIGGER_CODE_HOST_PROVIDERS.map((provider) => [provider, CODE_HOST_BLURB[provider]])),
  webhook: 'Trigger by posting a URL',
  api: 'Chat over an API',
  [GOOGLE_MEETING]: 'Take notes in Google Meet'
}

/** One tab of the Settings → Bots card: a platform, or one cloud of a platform
 *  with regional clouds. */
export interface BotPlatformTab {
  /** Stable tab identity — internal (component state + lookup), never shown.
   *  Compound on a region row so two platforms' regions can never collide. */
  readonly key: string
  /** The registry platform id this tab reads modules and copy for. */
  readonly platform: string
  /** The cloud this tab is filtered to, or null on a regionless platform. */
  readonly region: LarkFeishuTarget | null
  /** The tab's display word. */
  readonly label: string
}

/**
 * The one platform with regional clouds, expanded to a tab per cloud — the
 * SAME chassis carve-out the install wizard makes (`platform === 'feishu' ?
 * feishuRegion : undefined`, AddIntegrationModal, plus the switcher on its
 * picker tile). §5's `regions` is manifest data the web module deliberately
 * does not carry (contract D2): inventing a web-only `regions` member would
 * create the second authority that note exists to prevent, so the region axis
 * stays the chassis's and lives in exactly these two places.
 */
const REGION_CLOUDS: Readonly<Record<string, readonly LarkFeishuTarget[]>> = {
  feishu: ['lark', 'feishu']
}

/**
 * The Settings → Bots tab strip, in registry (picker) order. The row SET is the
 * registry's; the labels are the display-name table's, except on a region row,
 * whose word is the cloud's brand rather than the platform's ({@link
 * larkFeishuBrand} — `platformLabel('feishu').name` is "Lark" on purpose).
 */
export const BOT_PLATFORM_TABS: readonly BotPlatformTab[] = platformRegistry
  .ids()
  .flatMap((platform): BotPlatformTab[] => {
    const clouds = REGION_CLOUDS[platform]
    if (!clouds) return [{ key: platform, platform, region: null, label: platformLabel(platform)?.name ?? platform }]
    return clouds.map((region) => ({
      key: `${platform}:${region}`,
      platform,
      region,
      label: larkFeishuBrand(region)
    }))
  })

/** Whether a bot row belongs under this tab. `feishuRegion` is the only region
 *  a `BotDto` carries; a row predating the axis is Feishu. */
export function botMatchesPlatformTab(bot: Pick<BotDto, 'platform' | 'feishuRegion'>, tab: BotPlatformTab): boolean {
  if (bot.platform !== tab.platform) return false
  return tab.region === null || (bot.feishuRegion ?? 'feishu') === tab.region
}

/** The tabs this deployment shows: every offered platform, plus a flag-gated one the org already has bots on. */
export function visibleBotPlatformTabs(bots: readonly Pick<BotDto, 'platform' | 'feishuRegion'>[]): BotPlatformTab[] {
  return BOT_PLATFORM_TABS.filter(
    (tab) => platformOffered(tab.platform) || bots.some((bot) => botMatchesPlatformTab(bot, tab))
  )
}
