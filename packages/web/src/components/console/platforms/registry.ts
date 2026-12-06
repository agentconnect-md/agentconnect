// No 'use client' here: reached only from ModalProvider's tree (the client boundary).

import type { UserTurnBody } from '@agentconnect.md/protocol'
import type { ComponentType } from 'react'
import type { BotDto, SessionMessageDto } from '@/lib/api'
import type {
  WebAgentIntegrationCardFacet,
  WebAgentPendingFacet,
  WebBotCardCopy,
  WebChannelListSemantics,
  WebPlatformModule,
  WebPlatformRegistry,
  WebThreadShape,
  WebUnnamedLabel,
  WebUnnamedSubject
} from './contract'
import { discordModule } from './discord'
import { emailModule } from './email'
import { feishuModule } from './feishu'
import { dingTalkModule } from './dingtalk'
import { googleChatModule } from './googlechat'
import { linearModule } from './linear'
import { msTeamsModule } from './msteams'
import { slackModule } from './slack'
import { QQModule } from './qq'
import { telegramModule } from './telegram'
import { weChatModule } from './wechat'
import { weComModule } from './wecom'
import { mattermostModule } from './mattermost'

/**
 * The console's platform registry (§10) — the single platform-set authority
 * behind the install wizard. Registering a platform is ONE line here; no host
 * component grows a branch for it.
 *
 * `webhook` and `github` are deliberately absent: picking either mints an
 * inbound trigger (a relay/CP-backed hook) rather than a bot identity, so their
 * wizard sections are CORE fragments of the chassis, not modules of this
 * contract.
 *
 * Order is the picker order.
 */
const MODULES: readonly WebPlatformModule[] = [
  slackModule,
  msTeamsModule,
  googleChatModule,
  discordModule,
  telegramModule,
  feishuModule,
  dingTalkModule,
  weComModule,
  weChatModule,
  QQModule,
  mattermostModule,
  linearModule,
  emailModule
]

const BY_ID = new Map(MODULES.map((m) => [m.platformId, m]))
const IDS: readonly string[] = MODULES.map((m) => m.platformId)

export const platformRegistry: WebPlatformRegistry = {
  get: (platformId) => BY_ID.get(platformId),
  all: () => MODULES,
  ids: () => IDS
}

/** Whether any of these bots has a conversation archive set, asked of each bot's own module; throws when none answered yes and a read failed. */
export async function botsHaveConversationArchive(
  bots: readonly { botId: string; platform: string }[],
  orgId: string
): Promise<boolean> {
  const answers = await Promise.allSettled(
    bots.map(({ botId, platform }) => platformRegistry.get(platform)?.conversationArchive?.(botId, orgId) ?? false)
  )
  if (answers.some((a) => a.status === 'fulfilled' && a.value)) return true
  const failed = answers.find((a) => a.status === 'rejected')
  if (failed) throw failed.reason
  return false
}

/** A platform-owned label for an unresolved sender, without changing their stored identity. */
export function platformSenderFallback(platform: string, sender?: string | null): string | undefined {
  return sender ? platformRegistry.get(platform)?.senderFallback?.(sender) : undefined
}

/** A platform-owned label for a conversation or person it never names; the caller translates it and a known name wins. */
export function platformUnnamedLabel(
  platform: string | undefined,
  subject: WebUnnamedSubject
): WebUnnamedLabel | undefined {
  return platform && subject.id ? platformRegistry.get(platform)?.unnamedLabel?.(subject) : undefined
}

/** The display group a picker choice or Bots tab sits in: a module's own, chat by default; every core trigger kind is workflow. */
export type IntegrationGroup = NonNullable<WebPlatformModule['integrationGroup']>
export const INTEGRATION_GROUPS: readonly IntegrationGroup[] = ['chat', 'workflow']
export function integrationGroupOf(key: string): IntegrationGroup {
  const module = platformRegistry.get(key)
  return module ? (module.integrationGroup ?? 'chat') : 'workflow'
}

/**
 * The channel card's fallback semantics — the arm every non-module platform took
 * before the switch moved: a "channel" with a `#`, and no console-driven leave.
 * `IntegrationChannelList`'s `platform` prop is an OPEN, optional string (an
 * integration row carries whatever the CP sent), so the lookup has to be total.
 */
export const DEFAULT_CHANNEL_LIST: WebChannelListSemantics = {
  roomNoun: 'channel',
  roomGlyph: '#',
  leave: 'none'
}

/** One platform's channel-list display semantics, defaulted. */
export function channelListSemantics(platformId?: string): WebChannelListSemantics {
  return (platformId ? platformRegistry.get(platformId)?.channelList : undefined) ?? DEFAULT_CHANNEL_LIST
}

/**
 * This platform's own agent-page card body, or `undefined` for the bare
 * conversation list. Total for the same reason every lookup here is — an
 * integration row carries whatever platform the CP sent.
 */
export function platformAgentCard(platformId?: string): WebAgentIntegrationCardFacet | undefined {
  return platformId ? platformRegistry.get(platformId)?.agentCard : undefined
}

/** Each module's waiting-connect facet, in registry order. */
export function platformAgentPending(): ({ platformId: string } & WebAgentPendingFacet)[] {
  return platformRegistry
    .all()
    .flatMap((m) => (m.agentPending ? [{ platformId: m.platformId, ...m.agentPending }] : []))
}

/**
 * The Settings → Bots row copy every platform gets unless its module says
 * otherwise — provider-free by construction, because the strings these replace
 * described Slack's model on every platform's rows.
 *
 * `shareHint`'s two arms are the SAME sentence here on purpose. The host picks an
 * arm by transport, but a platform that declares nothing supports no multi-agent
 * bot at any transport, so the arm it lands on is not the reason sharing is
 * unavailable and a second sentence would promise a fix that does not exist.
 */
export const DEFAULT_BOT_CARD_COPY: Required<WebBotCardCopy> = {
  revokedHint: 'This bot’s credentials were revoked — re-install to reconnect',
  rejectedHint: 'The platform rejected this bot’s credentials — check its network access, or re-install to reconnect',
  shareHint: {
    available: 'Sharing one bot across several agents isn’t available on this platform',
    unavailable: 'Sharing one bot across several agents isn’t available on this platform'
  },
  identityNoun: 'bot'
}

/**
 * One platform's Settings → Bots row copy, defaulted member by member: a module
 * may name the revocation it can actually reach without also having to restate
 * the share sentence, and vice versa. `IntegrationChannelList`'s lookup is total
 * for the same reason this one is — a bot row carries whatever platform the CP
 * sent.
 */
export function botCardCopy(platformId?: string): Required<WebBotCardCopy> {
  const copy = platformId ? platformRegistry.get(platformId)?.settingsFragments?.copy : undefined
  return {
    revokedHint: copy?.revokedHint ?? DEFAULT_BOT_CARD_COPY.revokedHint,
    rejectedHint: copy?.rejectedHint ?? DEFAULT_BOT_CARD_COPY.rejectedHint,
    shareHint: copy?.shareHint ?? DEFAULT_BOT_CARD_COPY.shareHint,
    identityNoun: copy?.identityNoun ?? DEFAULT_BOT_CARD_COPY.identityNoun
  }
}

/** A revoked or rejected tooltip with the platform's own code appended, when one was recorded. */
export function withCredentialCode(hint: string, code?: string | null): string {
  return code ? `${hint} (${code})` : hint
}

/**
 * Whether this platform supports multi-agent bots at all — the §5
 * `multiAgentShareable` fact, read from the ONE place a module declares it
 * (`WebWizardAffordances.share`). Total, like every lookup here: a bot row
 * carries whatever platform the CP sent, and `webhook`/`github` are not modules.
 *
 * Read by BOTH surfaces that offer sharing — the install wizard's opt-in and the
 * Settings → Bots toggle — rather than mirrored onto a second member of
 * `WebBotSettingsFragments`. Two declarations of one platform fact can
 * disagree, and there is no state in which they legitimately would: the CP
 * refuses a multi-agent install and a `shareable: true` PATCH on exactly the
 * platforms that do not declare it here.
 */
export function platformSupportsSharing(platformId?: string): boolean {
  const share = platformId ? platformRegistry.get(platformId)?.wizard.affordances.share : undefined
  return share === true || share === 'fixed'
}

/**
 * Whether multi-agent is STRUCTURAL here rather than an operator's opt-in
 * (`share: 'fixed'`) — the provider stamps `shareable` itself and no console
 * surface may move it.
 *
 * A second lookup rather than a second declaration: both read the one
 * `affordances.share` value, so "supports sharing" and "the operator chooses it"
 * cannot drift apart the way a mirrored flag would. Callers use it to SUPPRESS a
 * control, never to grant one — a platform that answers true here already answers
 * true to {@link platformSupportsSharing}.
 */
export function platformSharingFixed(platformId?: string): boolean {
  return (platformId ? platformRegistry.get(platformId)?.wizard.affordances.share : undefined) === 'fixed'
}

/** Whether sharing is the operator's own choice here (`share: true`) — the only platforms that show a sharing control. */
export function platformSharingChoosable(platformId?: string): boolean {
  return platformSupportsSharing(platformId) && !platformSharingFixed(platformId)
}

/**
 * Whether the Settings → Bots Sharable toggle may be OPERATED for this bot —
 * the platform half of its `disabled` predicate (the viewer's write access and
 * the in-flight PATCH stay the card's own).
 *
 * Both server preconditions, in the order the CP checks them
 * (`http/routes/bots.ts`): the platform must support multi-agent bots, and the
 * bot must be on the http transport (immutable post-create — a socket bot can
 * never be shared). Gating on transport ALONE is what let a Feishu HTTP bot
 * present a live toggle for a capability the CP refuses.
 *
 * The `shareable` escape hatch is deliberate rather than defensive: while the
 * toggle was transport-gated only, the PATCH accepted the flip, so rows on a
 * non-sharing platform may already carry `shareable: true`. The CP still honors
 * turning those OFF, so the console must keep the control that does it.
 *
 * A `share: 'fixed'` platform is refused BEFORE that hatch, and the order is the
 * whole point: its rows all carry `shareable: true` structurally, so the hatch
 * would hand every one of them a live control for a flag the provider owns. The
 * CP would accept a lone-member `shareable: false` PATCH, and the only way back
 * is re-running the OAuth funnel.
 */
export function botSharingEditable(bot: Pick<BotDto, 'platform' | 'transport' | 'shareable'>): boolean {
  if (platformSharingFixed(bot.platform)) return false
  if (bot.shareable) return true
  return platformSupportsSharing(bot.platform) && (bot.transport ?? 'socket') === 'http'
}

/** This platform's own transcript renderer, or undefined for `MessageText`'s default; an override loads its parser lazily, since every route imports this registry. */
export function platformTextRenderer(platformId?: string): ComponentType<{ text: string }> | undefined {
  return platformId ? platformRegistry.get(platformId)?.textRenderer : undefined
}

/** The module's formatter for the facts behind one of its user turns, or undefined when it
 *  declares none — see {@link WebPlatformModule.turnFacts}. */
export function platformTurnFacts(platformId?: string): ComponentType<{ body: UserTurnBody }> | undefined {
  return platformId ? platformRegistry.get(platformId)?.turnFacts : undefined
}

/**
 * This row's provider-native duplicate identity under `platformId`'s rule, or
 * `null` when it must never dedupe across sources — including every platform
 * id no module claims. See {@link WebPlatformModule.messageIdentity}: the
 * caller (`lib/conversation-merge.ts`) keeps the rules that are core rather
 * than any platform's, and this resolves only the provider id SHAPE.
 */
export function platformMessageIdentity(platformId: string, row: SessionMessageDto): string | null {
  return platformRegistry.get(platformId)?.messageIdentity?.(row) ?? null
}

/** This platform's thread shape, or undefined where it declares none. See {@link WebPlatformModule.threadShape}. */
export function platformThreadShape(platformId?: string): WebThreadShape | undefined {
  return platformId ? platformRegistry.get(platformId)?.threadShape : undefined
}

/** This platform's transcript page ordering, defaulted to the conservative
 *  daemon sequence. See {@link WebPlatformModule.transcriptOrdering}. */
export function platformTranscriptOrdering(platformId: string): 'seq' | 'event-time' {
  return platformRegistry.get(platformId)?.transcriptOrdering ?? 'seq'
}
