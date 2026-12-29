/**
 * The daemon-side PLATFORM CONNECTION RECONCILER: the §7.5 lifecycle that converges the
 * live Slack / Telegram / Discord / Feishu / Linear clients onto the credentials the current
 * agent roster asks for — open what is missing, prune what nothing references any more, and
 * re-bind the integrations that moved between them. It owns the six connection pools and
 * the Slack startup-retry timers; the per-integration binding maps stay on the Daemon
 * (twenty-odd other call sites read them) and are written through {@link
 * ConnectionReconcilerHost.bindSlack} and friends / `unbindIntegration`.
 *
 * The Daemon keeps thin same-name delegates for everything here, plus getters for the
 * pools, and calls `cancelRetryTimers()` / `dispose()` from `stop()`.
 */
import { randomUUID } from 'node:crypto'
import {
  MATTERMOST_PLATFORM,
  WECOM_PLATFORM,
  manifestFor,
  originKindOf,
  type FeishuRegion,
  type IntegrationChannel,
  type IntegrationLeave,
  type IntegrationLeaveOk
} from '@agentconnect.md/protocol'
import type { PlaceTrust } from '../assistant/place-trust.js'
import { isAlreadyOutOfChat } from '../daemon/helpers.js'
import type { CallMeta } from '../daemon/turn-types.js'
import type { Clock, TimerHandle } from '@agentconnect.md/connection'
import type { Integration } from '../agents/agent-schema.js'
import type { LoadedAgent } from '../agents/load-agents.js'
import type { CpClient } from '../cp/client.js'
import type { Logger } from '../log.js'
import { formatErr } from '../daemon/text.js'
import { buildIntroMessage, planChannelIntros, type JoinedChannel } from '../messages/channel-intro.js'
import { assistantModeOn } from '../mcp/ops/assistant-items.js'
import type { ChannelNameResolver } from '../messages/channel-name-resolver.js'
import type { NormalizedMessage } from '../messages/normalized.js'
import type { SlackNameResolver } from '../slack/name-resolver.js'
import type { LocalStore } from '../store/local-store.js'
import {
  consolidate,
  consolidateShared,
  slackSharedKey,
  slackSocketKey,
  SlackConnection,
  type ConsolidatedGroup,
  type SlackAppFactory,
  type SlackDeps
} from '../slack/connection.js'
import {
  consolidateTelegram,
  telegramConnKey,
  TelegramConnection,
  type TelegramCallback,
  type TelegramChatMigration,
  type TelegramObservedChat
} from '../telegram/connection.js'
import { consolidateDiscord, discordConnKey, DiscordConnection, type DiscordDeps } from '../discord/connection.js'
import { consolidateFeishu, feishuConnKey, FeishuConnection } from '../feishu/connection.js'
import { consolidateLinear, linearConnKey, LinearConnection } from './linear/connection.js'
import { consolidateGoogleChat, GoogleChatConnection } from './googlechat/connection.js'
import type { GoogleChatWriteBudgets } from './googlechat/write-budget.js'
import { QQConnection, consolidateQQ, QQConnKey } from './qq/connection.js'
import { dingTalkQuestionTemplate } from './dingtalk/card.js'
import { consolidateDingTalk, DingTalkConnection, dingTalkConnKey } from './dingtalk/connection.js'
import {
  consolidateMsTeams,
  MSTEAMS_REMEMBERED_CONVERSATIONS,
  MsTeamsConnection,
  msTeamsMemoryScope
} from './msteams/connection.js'
import { consolidateWeChat, WeChatConnection, weChatConnKey, weChatEndpointOverrides } from './wechat/connection.js'
import { weChatStateStore } from './wechat/state.js'
import { consolidateWeCom, WeComConnection, weComConnKey } from './wecom/connection.js'
import { WECOM_DM_THREAD } from './wecom/module.js'
import {
  consolidateMattermost,
  MattermostConnection,
  mattermostConnKey,
  type MattermostConnectionDeps
} from './mattermost/connection.js'
import type { MattermostActionCallbackConfig } from './mattermost/action-button.js'
import type {
  ChatCardClick,
  InteractionActor,
  PlatformChannelRef,
  PlatformConnection as ContractConnection
} from './contract.js'
import { weComDmChannel } from '@agentconnect.md/message'
import { consolidateEmail, EmailConnection } from './email/connection.js'
import type { EmailMembers } from './email/members.js'
import { transcriptChannelKey } from '../store/local-store.js'
import { MsTeamsWriteBudgets } from './msteams/write-budget.js'
import { msTeamsRelayPort } from './msteams/api.js'
import type { PlatformRelay } from './platform-relay.js'
import { storeConversationMemory } from './conversation-memory.js'
import type { ObservedChat } from './observed-channels.js'
import { ConnectionPool, type ConnectionKey } from './registry.js'
import { overlayPersonRemarks, remarkAmong } from './person-remarks.js'
import { CredentialRevocationReporter } from './credential-revocation.js'

/** Deadline on the detached Linear team-list refresh — long enough for a slow answer, short
 *  enough that a stalled provider does not leave a request hanging for the next reconcile. */
const LINEAR_TEAM_LIST_MS = 5_000

/** Any live platform client this lifecycle opens, prunes or binds. */
export type PlatformConnection =
  | SlackConnection
  | TelegramConnection
  | DiscordConnection
  | FeishuConnection
  | LinearConnection
  | QQConnection
  | GoogleChatConnection
  | DingTalkConnection
  | MsTeamsConnection
  | WeChatConnection
  | WeComConnection
  | MattermostConnection
  | EmailConnection

/**
 * The UI-action callbacks every platform connection is constructed with — a status-bar tap,
 * a permission or elicitation card button, a Telegram callback query, a Discord select, a
 * Slack message shortcut. Grouped as ONE named surface because connection construction is
 * the only place that wires them, and the command handlers that implement them are their
 * own seam: this is the contract between the two, not a bag of loose callbacks.
 */
export interface PlatformActionSink {
  handleStatusAction: NonNullable<SlackDeps['onStatusAction']>
  statusInfoForKey: NonNullable<SlackDeps['onStatusInfo']>
  slackCodeTasks(
    channel: string,
    sessionKey: string,
    srcIntegrationIds: readonly string[]
  ): ReturnType<NonNullable<SlackDeps['onCodeTasks']>>
  // `srcIntegrationIds`: the bots of the connection a Socket Mode click arrived on, which a capability Decline is checked against.
  handlePermissionChoice: (
    a: Parameters<NonNullable<SlackDeps['onPermissionChoice']>>[0] & { srcIntegrationIds?: readonly string[] }
  ) => void
  handleElicitChoice: NonNullable<SlackDeps['onElicitChoice']>
  handleElicitFormSubmit: NonNullable<SlackDeps['onElicitFormSubmit']>
  handleDiscordSelect: NonNullable<DiscordDeps['onSelectAction']>
  openElicitEditor: NonNullable<DiscordDeps['onElicitOpen']>
  /** A tapped elicitation-card option, or Dismiss (`token` null); `ts` is the card's id as the tap reports it. */
  handleElicitCardTap(a: {
    requestId: string
    token: string | null
    ts?: string
    actor?: InteractionActor
  }): Promise<string | undefined>
  /** Handle a decoded chat card interaction (e.g. pure-WS Mattermost numbered reply fallback). */
  onCardClick?: (click: ChatCardClick, agentId: string, integrationId: string) => Promise<string | undefined>
  /** A capability card's Decline named by its card and generation, judged against the bots of the connection it arrived on. */
  declineCapabilityCard(a: {
    generation: number
    cardId: string
    actor: InteractionActor
    srcIntegrationIds: readonly string[]
  }): Promise<void>
  /** A permission card's option clicked by position, where its button payload cannot carry the option's id. */
  handlePermissionPick(a: {
    requestId: string
    option: number
    ts?: string
    actor?: InteractionActor
  }): Promise<string | undefined>
  submitElicitEditor: NonNullable<DiscordDeps['onElicitSubmit']>
  handleTelegramCallback(cb: TelegramCallback, conn: TelegramConnection): Promise<void>
  slackShortcutSession(
    shortcut: { channel: string; thread: string },
    srcIntegrationIds: readonly string[]
  ): Promise<string | undefined>
  slackThreadSessions(
    shortcut: { channel: string; thread: string },
    srcIntegrationIds: readonly string[]
  ): Promise<string[]>
  stopSlackThreadTasks(at: { channel: string; thread: string }, srcIntegrationIds: readonly string[]): string[]
  /** A task's place closed on its platform (an archived code channel): the task it holds closes (auto-session-mode.md §6.8). */
  closeTaskPlace(
    at: { platform: string; channel: string; thread: string },
    srcIntegrationIds: readonly string[]
  ): Promise<void>
  startNewAppendSessions(
    platform: string,
    channel: string,
    srcIntegrationIds: readonly string[],
    actor?: InteractionActor,
    notBefore?: number
  ): Promise<number>
  settleSlackSlot(conn: unknown, a: { channel: string; thread: string; exclude?: string }): void
}

/** Exactly what the reconciler touches on the Daemon — nothing wider. */
export interface ConnectionReconcilerHost extends PlatformActionSink {
  log(): Logger
  clock(): Clock
  draining(): boolean
  /** True when Bolt's socket-mode internals should be visible (debug/trace logging). */
  boltDebug(): boolean
  /** The test seam that swaps Bolt's App for a fake; undefined in production. */
  slackAppFactory(): SlackAppFactory | undefined
  webAppUrl(): string | undefined
  orgSlug(): string | undefined
  /** The daemon's per-app Google Chat write budgets (§10.8), shared by every connection of one app. */
  googleChatWriteBudgets(): GoogleChatWriteBudgets
  agents(): Map<string, LoadedAgent>
  /** The roster consolidation counts credentials over — evaluation-owned agents excluded. */
  transportAgents(agents?: LoadedAgent[]): LoadedAgent[]
  /** Virtual integrations that were never opened from credentials, so never evicted. */
  evaluationIntegrationIds(): ReadonlySet<string>
  store(): LocalStore
  cpClient(): CpClient | undefined
  /** The daemon's relays, for a platform whose calls go through them with credentials the daemon never holds; absent ⇒ none. */
  platformRelay?(): PlatformRelay | undefined
  /** The Daemon's cached per-integration channel snapshots, read and written in place. */
  channelSnapshots(): Map<string, { channels: IntegrationChannel[]; authoritative: boolean }>
  /** Every integration with a bot identity on record — the eviction pass's roll call. */
  boundIntegrationIds(): string[]
  /**
   * Read side of the five per-platform binding maps. The reconciler compares against them
   * and sweeps them; every write goes through the `bind*` methods / `unbindIntegration`.
   */
  bindings(): {
    slack: ReadonlyMap<string, SlackConnection>
    telegram: ReadonlyMap<string, TelegramConnection>
    discord: ReadonlyMap<string, DiscordConnection>
    feishu: ReadonlyMap<string, FeishuConnection>
    linear: ReadonlyMap<string, LinearConnection>
    qq?: ReadonlyMap<string, QQConnection>
    dingtalk?: ReadonlyMap<string, DingTalkConnection>
    googlechat: ReadonlyMap<string, GoogleChatConnection>
    msteams?: ReadonlyMap<string, MsTeamsConnection>
    wechat?: ReadonlyMap<string, WeChatConnection>
    wecom?: ReadonlyMap<string, WeComConnection>
    mattermost?: ReadonlyMap<string, MattermostConnection>
    email?: ReadonlyMap<string, EmailConnection>
  }
  /** Point an integration at a live connection and record the identity mention-routing
   *  matches — the bot user id on Slack/Discord, the @username on Telegram, the open_id on
   *  Feishu. One per platform, so the binding stays typed and no lookup guesses a map. */
  bindSlack(integrationId: string, conn: SlackConnection, botUserId: string): void
  bindTelegram(integrationId: string, conn: TelegramConnection, botUsername: string): void
  bindDiscord(integrationId: string, conn: DiscordConnection, botUserId: string): void
  bindFeishu(integrationId: string, conn: FeishuConnection, botOpenId: string): void
  bindQQ?(integrationId: string, conn: QQConnection, botUserId: string): void
  /** The robot code a mention names, which is the app's Client ID. */
  bindDingTalk?(integrationId: string, conn: DingTalkConnection, robotCode: string): void
  /** Linear's app user IS the bot identity — the id the ingress self-echo guard matches (§7.2). */
  bindLinear(integrationId: string, conn: LinearConnection, appUserId: string): void
  /** The Chat app's `users/…` identity, once discovered; '' until then. */
  bindGoogleChat(integrationId: string, conn: GoogleChatConnection, appUserName: string): void
  /** The bot's `28:<appId>`, the ID a Teams mention entity names. */
  bindMsTeams?(integrationId: string, conn: MsTeamsConnection, botUserId: string): void
  /** The bot's `ilink_bot_id`. */
  bindWeChat?(integrationId: string, conn: WeChatConnection, botId: string): void
  /** The direct-chat welcome for a member opening a bot's empty direct chat; undefined when none is due. */
  welcomeOnFirstVisit?(
    platform: string,
    at: { channel: string; thread: string },
    integrationIds: readonly string[]
  ): Promise<string | undefined>
  /** Record a sent direct-chat welcome as the chat's first message, so it is never sent again. */
  recordDmWelcome?(
    platform: string,
    at: { channel: string; thread: string },
    integrationIds: readonly string[],
    text: string
  ): Promise<void>
  /** The BotID a group mention names, which WeCom sends as `aibotid`. */
  bindWeCom?(integrationId: string, conn: WeComConnection, botId: string): void
  /** The bot's Mattermost `user_id`, resolved via `GET /api/v4/users/me`. */
  bindMattermost?(integrationId: string, conn: MattermostConnection, botUserId: string): void
  /** The agent's own address, which a group mail names it by. */
  bindEmail?(integrationId: string, conn: EmailConnection, address: string): void
  /** The member question an address's started mail asks of its recipients. */
  emailMembers?(): EmailMembers
  /** The transport scope an integration's conversations are recorded under. */
  transportScopeOf?(integrationId: string): string | undefined
  /** Drop an integration's connection binding, bot identity and channel snapshot together. */
  unbindIntegration(integrationId: string): void
  slackNameResolver(): SlackNameResolver | undefined
  channelNameResolver(): ChannelNameResolver | undefined
  /** Host hop back into `ConnectionReconciler.refreshChannels` — every internal re-list goes through it so the membership refresh stays one seam. */
  refreshChannels(conn: AuthoritativeChannelConnection, joined?: JoinedChannel): Promise<void>
  /** Mattermost interactive attachment button callback coordinates (Relay URL + org HMAC secret + daemonId). */
  mattermostActionCallback?(agentId?: string): MattermostActionCallbackConfig | undefined
  onInbound(msg: NormalizedMessage, srcIntegrationIds?: string[]): void
  srcIntegrationIds(conn: unknown): string[]
  /** Where a platform's finding that a place is external goes (assistant-mode.md §5.3). */
  placeTrust(): PlaceTrust
  /** A genuine join of the agent's bot to a conversation: true when a getting-to-know task takes it, which replaces the join introduction (assistant-mode.md §5.13), or when a task holds the channel, which takes neither (auto-session-mode.md §6.8). */
  gettingToKnowOnJoin(agentId: string, integrationId: string, channel: string, inviter?: string): Promise<boolean>
  /** Drain the in-flight turns holding `conn` before it is stopped. */
  waitForConnectionUses(conn: PlatformConnection): Promise<void>
  observeTelegramChat(chat: TelegramObservedChat, integrationIds: readonly string[]): Promise<void>
  /** Re-key a Telegram group the platform upgraded to a supergroup. */
  migrateTelegramChat(migration: TelegramChatMigration, integrationIds: readonly string[]): Promise<void>
  /** Report one conversation a connection knows it reaches, ahead of any session row. */
  observePlatformChat(platform: string, chat: ObservedChat, integrationIds: readonly string[]): Promise<void>
  /** The same, for a whole set at once — one report per integration, not one per conversation. */
  observePlatformChats(
    platform: string,
    chats: readonly ObservedChat[],
    integrationIds: readonly string[]
  ): Promise<void>
  refreshObservedChannels(): Promise<void>
  retractChannels(integrationId: string, channelIds: readonly string[]): Promise<void>
  integrationConfigById(integrationId: string): Integration | undefined
  integrationIdForTransportScope(agentId: string, platform: string, transportScope?: string | null): string | undefined
  connForIntegration(integrationId: string): PlatformConnection | undefined
  emitSessionMetadataSnapshotsForDisplayName(id: string, transportScope?: string): Promise<void>
  /** Test seam for injecting Mattermost WS/REST transports without network sockets. */
  mattermostTransport?():
    Partial<Pick<MattermostConnectionDeps, 'createSocket' | 'fetchImpl' | 'timing' | 'sendIntervalMs'>> | undefined
  dispatch(
    agentId: string,
    msg: NormalizedMessage,
    integrationId: string | undefined,
    callMeta: CallMeta
  ): Promise<string | null>
}

export interface AuthoritativeChannelConnection {
  readonly botUserId: string
  listBotChannels(): Promise<PlatformChannelRef[] | null>
}

export class ConnectionReconciler {
  readonly QQPool = new ConnectionPool<QQConnection>('qq', (conn) => QQConnKey(conn.group))

  async reconcileQQConnections(): Promise<void> {
    for (const [key, group] of consolidateQQ(this.host.transportAgents())) {
      let conn = this.QQPool.find(key)
      if (!conn) {
        if (!this.QQPool.beginConnect(key)) continue
        conn = new QQConnection(group, {
          log: this.log,
          onMessage: (msg) => {
            if (conn) this.host.channelNameResolver()?.noteMessage(conn, msg)
            this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
          }
        })
        try {
          await conn.start()
          if (this.host.draining() || !consolidateQQ(this.host.transportAgents()).has(key)) {
            await conn.stop()
            continue
          }
          this.QQPool.add(conn)
        } catch {
          await conn.stop()
          this.log.warn('qq: could not start bot connection; retry on next reconcile')
          continue
        } finally {
          this.QQPool.endConnect(key)
        }
      }
      for (const { integrationId } of group.integrations) this.host.bindQQ?.(integrationId, conn, conn.botUserId)
    }
  }

  // One Stream client per app on this daemon: DingTalk delivers each message to one random connection (dingtalk-integration.md §3.1).
  readonly dingTalkPool = new ConnectionPool<DingTalkConnection>('dingtalk', (conn) => dingTalkConnKey(conn.group))
  // Read once at daemon start; an empty override sends every question as the numbered text card (§4.6).
  private readonly dingTalkQuestionTemplate = dingTalkQuestionTemplate()

  async reconcileDingTalkConnections(): Promise<void> {
    for (const [key, group] of consolidateDingTalk(this.host.transportAgents())) {
      let conn = this.dingTalkPool.find(key)
      if (!conn) {
        if (!this.dingTalkPool.beginConnect(key)) continue
        conn = new DingTalkConnection(group, {
          log: this.log,
          onMessage: (msg) => {
            if (conn) this.host.channelNameResolver()?.noteMessage(conn, msg)
            this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
          },
          onElicitChoice: (a) => this.host.handleElicitCardTap(a),
          questionTemplate: this.dingTalkQuestionTemplate,
          onTenant: (corpId) => {
            const ids = conn ? this.host.srcIntegrationIds(conn) : []
            const integrationIds = ids.filter((id) => this.host.integrationConfigById(id)?.origin === 'cp')
            if (!integrationIds.length) return false
            return (
              this.host
                .cpClient()
                ?.emitIntegrationTenant({ integrationIds, botUserId: group.clientId, tenantId: corpId }) ?? false
            )
          },
          onPlaceExternal: (channel, reason) => {
            if (conn) this.host.placeTrust().detected(this.host.srcIntegrationIds(conn), channel, reason)
          }
        })
        try {
          await conn.start()
          if (this.host.draining() || !consolidateDingTalk(this.host.transportAgents()).has(key)) {
            await conn.stop()
            continue
          }
          this.dingTalkPool.add(conn)
        } catch {
          await conn.stop()
          this.log.warn('dingtalk: could not open the stream connection; retry on next reconcile')
          continue
        } finally {
          this.dingTalkPool.endConnect(key)
        }
      }
      for (const { integrationId } of group.integrations) this.host.bindDingTalk?.(integrationId, conn, conn.botUserId)
    }
  }

  // One poller per bot: iLink hands every message to every poller, so the duty lease is the only fence (wechat-integration.md §3.2).
  readonly weChatPool = new ConnectionPool<WeChatConnection>('wechat', (conn) => weChatConnKey(conn.group))
  // Read once at daemon start (wechat-integration.md §6).
  private readonly weChatEndpoints = weChatEndpointOverrides()

  async reconcileWeChatConnections(): Promise<void> {
    for (const [key, group] of consolidateWeChat(this.host.transportAgents(), this.weChatEndpoints)) {
      let conn = this.weChatPool.find(key)
      if (!conn) {
        if (!this.weChatPool.beginConnect(key)) continue
        conn = new WeChatConnection(group, {
          log: this.log,
          state: weChatStateStore(this.host.store()),
          onMessage: (msg) => {
            if (conn) this.host.channelNameResolver()?.noteMessage(conn, msg)
            this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
          }
          // No onTokenRejected: -14 is an API error, not the lifecycle event `integration/revoked` accepts (§2.3).
        })
        try {
          await conn.start()
          if (this.host.draining() || !consolidateWeChat(this.host.transportAgents(), this.weChatEndpoints).has(key)) {
            await conn.stop()
            continue
          }
          this.weChatPool.add(conn)
        } catch {
          await conn.stop()
          this.log.warn('wechat: could not start polling; retry on next reconcile')
          continue
        } finally {
          this.weChatPool.endConnect(key)
        }
      }
      for (const { integrationId } of group.integrations) this.host.bindWeChat?.(integrationId, conn, conn.botUserId)
    }
  }

  // One long connection per bot on this daemon: a second subscribe of the same bot evicts the first (official doc, path 101463).
  readonly weComPool = new ConnectionPool<WeComConnection>('wecom', (conn) => weComConnKey(conn.group))
  readonly mattermostPool = new ConnectionPool<MattermostConnection>('mattermost', (conn) =>
    mattermostConnKey(conn.group)
  )
  // A kicked connection's redial pass, armed for the end of its cooldown; the client itself never redials after a kick.
  private readonly weComRedialTimers = new Map<string, TimerHandle>()
  private readonly mattermostRetryTimers = new Map<string, TimerHandle>()

  /** The people who started sessions in a conversation with these integrations' own bot; another bot's rows there say nothing about it. */
  private async ownSenders(
    integrations: readonly { agentId: string; integrationId: string }[],
    platform: string,
    channel: string
  ): Promise<string[]> {
    const senders: string[] = []
    for (const { agentId, integrationId } of integrations) {
      // A row with no scope cannot be attributed to this physical bot, as in `backfillChannelNames`.
      const scope = this.host.transportScopeOf?.(integrationId)
      if (scope) senders.push(...(await this.host.store().channelSenders(agentId, platform, scope, channel)))
    }
    return senders
  }

  async reconcileWeComConnections(): Promise<void> {
    const groups = consolidateWeCom(this.host.transportAgents())
    for (const [key, timer] of this.weComRedialTimers) {
      if (groups.has(key)) continue
      this.host.clock().clearTimeout(timer)
      this.weComRedialTimers.delete(key)
    }
    let bound = false
    // Connections whose archive changed in this pass: every name they gave may now read differently.
    const renamed = new Set<WeComConnection>()
    for (const [key, group] of groups) {
      let conn = this.weComPool.find(key)
      if (!conn) {
        if (!this.weComPool.beginConnect(key)) continue
        conn = new WeComConnection(group, {
          log: this.log,
          now: () => this.host.clock().now(),
          onMessage: (msg) => {
            if (conn) this.host.channelNameResolver()?.noteMessage(conn, msg)
            this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
          },
          onKicked: (redialAt) => this.armWeComRedial(key, redialAt),
          knownSenders: (channel) =>
            this.ownSenders(
              consolidateWeCom(this.host.transportAgents()).get(key)?.integrations ?? [],
              WECOM_PLATFORM,
              channel
            ),
          onElicitChoice: (a) => this.host.handleElicitCardTap(a),
          onEnterChat: async (userId) =>
            conn
              ? await this.host.welcomeOnFirstVisit?.(
                  WECOM_PLATFORM,
                  { channel: weComDmChannel(userId), thread: WECOM_DM_THREAD },
                  this.host.srcIntegrationIds(conn)
                )
              : undefined,
          onWelcomeSent: async (userId, text) => {
            if (conn)
              await this.host.recordDmWelcome?.(
                WECOM_PLATFORM,
                { channel: weComDmChannel(userId), thread: WECOM_DM_THREAD },
                this.host.srcIntegrationIds(conn),
                text
              )
          },
          onPermissionChoice: (a) => this.host.handlePermissionPick(a),
          onArchiveStatus: (report) => {
            const ids = conn ? this.host.srcIntegrationIds(conn) : []
            const integrationIds = ids.filter((id) => this.host.integrationConfigById(id)?.origin === 'cp')
            if (!integrationIds.length) return false
            return this.host.cpClient()?.emitIntegrationArchiveStatus({ integrationIds, ...report }) ?? false
          },
          onAppStatus: (report) => {
            const ids = conn ? this.host.srcIntegrationIds(conn) : []
            const integrationIds = ids.filter((id) => this.host.integrationConfigById(id)?.origin === 'cp')
            if (!integrationIds.length) return false
            return this.host.cpClient()?.emitIntegrationAppStatus({ integrationIds, ...report }) ?? false
          }
        })
        try {
          await conn.start()
          if (this.host.draining() || !consolidateWeCom(this.host.transportAgents()).has(key)) {
            await conn.stop()
            continue
          }
          this.weComPool.add(conn)
        } catch {
          await conn.stop()
          this.log.warn('wecom: could not open the long connection; retry on next reconcile')
          continue
        } finally {
          this.weComPool.endConnect(key)
        }
      } else if (!this.host.draining()) {
        // Either setting changing re-asks the names at once, without redialing the bot.
        const archiveChanged = conn.setArchive(group.archive)
        if (conn.setApp(group.app) || archiveChanged) renamed.add(conn)
        await conn.redial()
      }
      for (const { integrationId } of group.integrations) {
        if (this.host.bindings().wecom?.get(integrationId) !== conn) bound = true
        this.host.bindWeCom?.(integrationId, conn, conn.botUserId)
      }
    }
    // An integration that just got its bot's connection, or whose archive or app credential changed, has its stored conversations named now, not at each one's next message.
    if (bound || renamed.size > 0) await this.backfillChannelNames(renamed)
  }

  private armWeComRedial(key: string, at: number): void {
    const previous = this.weComRedialTimers.get(key)
    if (previous) this.host.clock().clearTimeout(previous)
    const timer = this.host.clock().setTimeout(
      () => {
        this.weComRedialTimers.delete(key)
        if (this.host.draining()) return
        void this.reconcileWeComConnections().catch(() => this.log.warn('wecom: redial pass failed'))
      },
      Math.max(0, at - this.host.clock().now())
    )
    this.weComRedialTimers.set(key, timer)
  }

  private armMattermostRetry(key: string, delayMs = 30_000): void {
    const previous = this.mattermostRetryTimers.get(key)
    if (previous) this.host.clock().clearTimeout(previous)
    const timer = this.host.clock().setTimeout(() => {
      this.mattermostRetryTimers.delete(key)
      if (this.host.draining()) return
      void this.reconcileMattermostConnections().catch(() => this.log.warn('mattermost: retry pass failed'))
    }, delayMs)
    this.mattermostRetryTimers.set(key, timer)
  }

  async reconcileMattermostConnections(): Promise<void> {
    const groups = consolidateMattermost(this.host.transportAgents())
    for (const [key, timer] of this.mattermostRetryTimers) {
      if (groups.has(key)) continue
      this.host.clock().clearTimeout(timer)
      this.mattermostRetryTimers.delete(key)
    }
    for (const [key, group] of groups) {
      let conn = this.mattermostPool.find(key)
      let newlyOpened = false
      let resolvedGroup = group
      if (!conn) {
        if (!this.mattermostPool.beginConnect(key)) continue
        const transport = this.host.mattermostTransport?.()
        const opened: MattermostConnection = new MattermostConnection(group, {
          log: this.log,
          now: () => this.host.clock().now(),
          newTraceId: () => randomUUID(),
          ...(transport ?? {}),
          onMessage: (msg) => {
            this.host.channelNameResolver()?.noteMessage(opened, msg)
            this.host.onInbound(msg, this.host.srcIntegrationIds(opened))
          },
          onChannelsChanged: (joined) => void this.host.refreshChannels?.(opened, joined),
          checksJoinedMembers: () => this.host.placeTrust?.().watches(this.host.srcIntegrationIds(opened)) ?? false,
          onPlaceExternal: (channel, reason) =>
            this.host.placeTrust?.().detected(this.host.srcIntegrationIds(opened), channel, reason),
          onCredentialRevoked: (revocation) =>
            this.revocations.report(this.revocableIntegrations(opened, opened.group), revocation),
          actionCallback: (agentId) => this.host.mattermostActionCallback?.(agentId),
          ...(this.host.onCardClick
            ? {
                onCardClick: (click, agentId, integrationId) => this.host.onCardClick!(click, agentId, integrationId)
              }
            : {})
        })
        conn = opened
        try {
          await conn.start()
          const latestGroup = consolidateMattermost(this.host.transportAgents()).get(key)
          if (this.host.draining() || !latestGroup) {
            await conn.stop()
            continue
          }
          resolvedGroup = latestGroup
          conn.updateGroup(latestGroup)
          this.mattermostPool.add(conn)
          newlyOpened = true
        } catch (err) {
          await conn.stop().catch(() => {})
          this.log.warn(`mattermost: could not open connection; retrying in 30s: ${formatErr(err)}`)
          if (!this.host.draining() && consolidateMattermost(this.host.transportAgents()).has(key)) {
            this.armMattermostRetry(key)
          }
          continue
        } finally {
          this.mattermostPool.endConnect(key)
        }
      } else {
        conn.updateGroup(resolvedGroup)
      }
      const pendingRetry = this.mattermostRetryTimers.get(key)
      if (pendingRetry) {
        this.host.clock().clearTimeout(pendingRetry)
        this.mattermostRetryTimers.delete(key)
      }
      const existingBindings = this.host.bindings().mattermost
      const hadUnbound = resolvedGroup.integrations.some(({ integrationId }) => !existingBindings?.get(integrationId))
      for (const { integrationId } of resolvedGroup.integrations) {
        this.host.bindMattermost?.(integrationId, conn, conn.botUserId)
      }
      this.publishedSockets.add(conn)
      if (newlyOpened || hadUnbound) {
        void this.host.refreshChannels?.(conn)
      }
    }
  }

  // §7.5 connection pools — one per (platform, MODE), each keyed by the platform's
  // own opaque identity function. The pool owns the live set AND the in-flight
  // connect guard: a key is claimed BEFORE `await conn.start()` and released when
  // it resolves or fails, because `find()` only sees a connection after it is
  // added — without the claim, a reconcile overlapping a still-pending connect
  // would open a SECOND connection for the same bot (duplicate inbound delivery).
  // Slack runs two pools: sockets keyed by (appToken, botToken), and send-only
  // shared clients keyed by botToken alone (a shared bot has no app token).
  readonly slackPool = new ConnectionPool<SlackConnection>('slack', slackSocketKey)
  readonly slackSharedPool = new ConnectionPool<SlackConnection>('slack/shared', slackSharedKey)
  readonly telegramPool = new ConnectionPool<TelegramConnection>('telegram', telegramConnKey)
  readonly discordPool = new ConnectionPool<DiscordConnection>('discord', discordConnKey)
  readonly feishuPool = new ConnectionPool<FeishuConnection>('feishu', feishuConnKey)
  readonly linearPool = new ConnectionPool<LinearConnection>('linear', (conn) =>
    linearConnKey({ integrationId: conn.integrationId, workspaceId: conn.workspaceId() })
  )
  // Keyed by app AND key: a rotated key is a new client, and the old one drains through the turn leases.
  readonly googleChatPool = new ConnectionPool<GoogleChatConnection>('googlechat', (conn) => conn.key)
  // Keyed by app, tenant and secret, like Google Chat's; every client of one app in one tenant shares its write budget.
  readonly msTeamsPool = new ConnectionPool<MsTeamsConnection>('msteams', (conn) => conn.key)
  private readonly msTeamsBudgets = new MsTeamsWriteBudgets()
  // Keyed by address and bot row; nothing to dial, so a client is ready the moment it is made.
  readonly emailPool = new ConnectionPool<EmailConnection>('email', (conn) => conn.key)
  // Pending background retry timers for Slack connections that failed to open
  // at startup (keyed by appToken). Cleared on daemon stop.
  private readonly slackRetryTimers = new Map<string, TimerHandle>()
  // A timer callback may already be inside conn.start() when an agent detaches.
  // Track those runs so detach can await them and prevent a stale socket from
  // appearing after its strict close pass has ACKed.
  private readonly slackRetryRuns = new Map<string, { botToken: string; promise: Promise<void> }>()

  // Explicit credential revocations a connection observed, held until the CP commits a verdict on each.
  private readonly revocations: CredentialRevocationReporter

  constructor(private readonly host: ConnectionReconcilerHost) {
    this.revocations = new CredentialRevocationReporter({
      cp: () => host.cpClient(),
      clock: () => host.clock(),
      log: () => host.log()
    })
    for (const pool of this.pools()) pool.onAdd = (conn) => overlayPersonRemarks(conn, (c, id) => this.remarkOf(c, id))
  }

  /** The remark a connection's integrations carry for a person, read live so a new list applies at once. */
  remarkOf(conn: ContractConnection, personId: string): string | undefined {
    const integrations = this.host.srcIntegrationIds(conn).map((id) => this.host.integrationConfigById(id))
    return remarkAmong(integrations, personId)
  }

  /** Re-name the people whose remark changed on an integration's bot: drop the stored names a removed remark wrote, then ask again. */
  async refreshPersonNames(integrationId: string, changed: ReadonlyMap<string, string | undefined>): Promise<void> {
    const resolver = this.host.channelNameResolver()
    const conn = this.host.connForIntegration(integrationId)
    if (!resolver || !conn || changed.size === 0) return
    const scope = this.host.transportScopeOf?.(integrationId)
    const store = this.host.store()
    const rows = scope ? (await store.listSessions()).filter((row) => row.transportScope === scope) : []
    const dropped: string[] = []
    // A remark is kept only under a bot's scope; the one it wrote goes, so a person the platform cannot name falls back to their id.
    const drop = async (id: string, name: string) => {
      if (scope && (await store.deleteScopedDisplayName(scope, id, name))) dropped.push(id)
    }
    for (const [person, before] of changed) {
      if (before) await drop(person, before)
      resolver.forget(conn, person)
      for (const row of rows) {
        if (row.triggeredBy !== person) continue
        if (before) await drop(row.channel, `@${before}`)
        resolver.forget(conn, row.channel)
        resolver.noteChannel(conn, row.channel, person)
      }
      resolver.notePerson(conn, person)
    }
    for (const id of dropped) await this.host.emitSessionMetadataSnapshotsForDisplayName(id, scope)
  }

  /** Re-send unacknowledged revocation reports; called on every CP (re)connect. */
  replayCredentialRevocations(): Promise<void> {
    return this.revocations.replay()
  }

  private get log(): Logger {
    return this.host.log()
  }

  /** Every pool, for the whole-set pass at shutdown. */
  private pools(): { all(): PlatformConnection[]; onAdd?: (conn: ContractConnection) => void }[] {
    return [
      this.slackPool,
      this.slackSharedPool,
      this.telegramPool,
      this.discordPool,
      this.feishuPool,
      this.linearPool,
      this.QQPool,
      this.googleChatPool,
      this.dingTalkPool,
      this.msTeamsPool,
      this.weChatPool,
      this.weComPool,
      this.mattermostPool,
      this.emailPool
    ]
  }

  // One-way latch: a socket whose integrations were bound speaks only for its live bindings from then on.
  private readonly publishedSockets = new WeakSet<SlackConnection | MattermostConnection>()

  /** Bind a started socket's integrations, pool it, and latch it onto its live bindings. */
  private publishSlackSocket(conn: SlackConnection, integrations: ConsolidatedGroup['integrations']): void {
    for (const { integrationId } of integrations) this.host.bindSlack(integrationId, conn, conn.botUserId)
    this.slackPool.add(conn)
    this.publishedSockets.add(conn)
  }

  /** The CP-owned integrations a socket speaks for: the roster it opens with until it is bound, then only its live bindings, so a moved integration is never reported from its old socket. */
  private revocableIntegrations(
    conn: SlackConnection | MattermostConnection,
    group: { integrations: readonly { integrationId: string }[] }
  ): string[] {
    const ids = this.publishedSockets.has(conn)
      ? this.host.srcIntegrationIds(conn)
      : group.integrations.map((i) => i.integrationId)
    return ids.filter((id) => this.host.integrationConfigById(id)?.origin === 'cp')
  }

  /** The store's conversations.info answers, read when used: a connection may be built before the store is reachable. */
  private sharedChannelInfos(): NonNullable<SlackDeps['channelInfos']> {
    return {
      get: async (teamId, botUserId, channel) =>
        await this.host.store().slackChannelInfos.get(teamId, botUserId, channel),
      put: async (teamId, botUserId, channel, info, fetchedAt) =>
        await this.host.store().slackChannelInfos.put(teamId, botUserId, channel, info, fetchedAt)
    }
  }

  /** The deps every Slack SOCKET shares; `conn` is a thunk so each callback reads the connection it was built for, and `group` is the roster it opens with. */
  private slackSocketDeps(conn: () => SlackConnection, group: ConsolidatedGroup): Omit<SlackDeps, 'group'> {
    return {
      newTraceId: () => randomUUID(),
      appHomeContext: () => {
        const ids = this.host.srcIntegrationIds(conn())
        const agents = this.host
          .transportAgents()
          .filter((agent) => agent.integrations.some((integration) => ids.includes(integration.id)))
        return {
          webAppUrl: this.host.webAppUrl(),
          orgSlug: this.host.orgSlug(),
          agentId: agents.length === 1 ? agents[0]!.id : undefined
        }
      },
      onMessage: (msg) => {
        this.host.slackNameResolver()?.noteMessage(conn(), msg)
        this.host.onInbound(msg, this.host.srcIntegrationIds(conn()))
      },
      onAppHomeOpened: async (channel) => {
        const ids = this.host.srcIntegrationIds(conn())
        const bindings = this.host
          .transportAgents()
          .flatMap((agent) =>
            agent.integrations
              .filter((integration) => ids.includes(integration.id))
              .map((integration) => ({ agent, integration }))
          )
        if (bindings.length === 1) await conn().welcomeBuiltin(channel, bindings[0]!.agent, bindings[0]!.integration)
      },
      onAssistantThreadStarted: async (channel, userId, startedAtMs) => {
        const actor = userId ? { userId } : undefined
        await this.host.startNewAppendSessions(
          'slack',
          channel,
          this.host.srcIntegrationIds(conn()),
          actor,
          startedAtMs
        )
      },
      onChannelsChanged: (joined) => void this.host.refreshChannels(conn(), joined),
      checksJoinedMembers: () => this.host.placeTrust().watches(this.host.srcIntegrationIds(conn())),
      onPlaceExternal: (channel, reason) =>
        this.host.placeTrust().detected(this.host.srcIntegrationIds(conn()), channel, reason),
      onCredentialRevoked: (revocation) =>
        this.revocations.report(this.revocableIntegrations(conn(), group), revocation),
      onMessageShortcut: (shortcut) => this.host.slackShortcutSession(shortcut, this.host.srcIntegrationIds(conn())),
      onThreadSessions: (a) => this.host.slackThreadSessions(a, this.host.srcIntegrationIds(conn())),
      onStopThreadTasks: (a) => this.host.stopSlackThreadTasks(a, this.host.srcIntegrationIds(conn())),
      onPlaceClosed: (a) =>
        void this.host
          .closeTaskPlace({ platform: 'slack', ...a }, this.host.srcIntegrationIds(conn()))
          .catch((err: unknown) => this.log.warn(`slack: closing the task of ${a.channel} failed: ${String(err)}`)),
      onSlotSettle: (a) => this.host.settleSlackSlot(conn(), a),
      onStatusAction: (a) => this.host.handleStatusAction(a),
      onStatusInfo: (key) => this.host.statusInfoForKey(key),
      onCodeTasks: (channel, key) => this.host.slackCodeTasks(channel, key, this.host.srcIntegrationIds(conn())),
      onPermissionChoice: (a) =>
        this.host.handlePermissionChoice({ ...a, srcIntegrationIds: this.host.srcIntegrationIds(conn()) }),
      onElicitChoice: (a) => this.host.handleElicitChoice(a),
      onElicitFormSubmit: (a) => this.host.handleElicitFormSubmit(a),
      log: this.log,
      boltDebug: this.host.boltDebug()
    }
  }

  /**
   * Open the consolidated Slack sockets at daemon startup, one per appToken, and bind
   * every integration on that token. A failure does NOT fail boot: the connection is
   * released and a slow background retry is armed, so a temporary outage self-heals.
   */
  async openInitialSlackConnections(agents: LoadedAgent[]): Promise<void> {
    const groups = consolidate(this.host.transportAgents(agents))
    if (groups.size === 0) this.log.info('slack: no slack integrations configured')
    else this.log.info(`slack: opening ${groups.size} socket connection(s)`)
    for (const group of groups.values()) {
      const conn: SlackConnection = new SlackConnection(
        {
          group,
          now: () => this.host.clock().now(),
          channelInfos: this.sharedChannelInfos(),
          ...this.slackSocketDeps(() => conn, group)
        },
        this.host.slackAppFactory()
      )
      this.log.info(
        `slack: connecting (${group.integrations.length} integration(s): ${group.integrations.map((i) => i.agentId).join(', ')})…`
      )
      try {
        await conn.start()
        this.log.info(`slack: socket connected as bot user ${conn.botUserId}`)
        this.publishSlackSocket(conn, group.integrations)
        // Initial membership snapshot (fire-and-forget; cached + emitted when CP is up).
        void this.host.refreshChannels(conn)
      } catch (err) {
        // Release any Bolt SocketModeClient / reconnect loop the half-open connection
        // may have started before we discard it — otherwise a failure during app.start()
        // would leak a live reconnecting client on every attempt of the loop below.
        await conn.stop().catch(() => {})
        this.log.warn(`slack: connection failed for appToken — retrying in 60s: ${formatErr(err)}`)
        // Don't give up; retry in the background at a slow pace so a temporary
        // network outage or Slack API blip self-heals without manual intervention.
        const timer = this.host.clock().setTimeout(() => {
          if (this.host.draining()) return
          this.startSlackRetry(group.appToken)
        }, 60_000)
        this.slackRetryTimers.set(group.appToken, timer)
      }
    }
  }

  /**
   * Close platform clients whose credential key has no reference in the FINAL
   * active-agent roster, and evict every derived index that points at a removed
   * or re-keyed integration. Consolidation maps are the reference counts: direct
   * Slack is keyed by appToken; HTTP Slack, Telegram and Discord by botToken.
   *
   * A captured connection on a live turn is a temporary reference too. Detach
   * drains its own dispatch leases before reaching this method; the guard also
   * keeps ordinary concurrent reconcile safe for unrelated in-flight turns.
   */
  async closeUnusedPlatformConnections(): Promise<void> {
    // Evaluation-owned virtual integrations are invisible to physical reference
    // counting AND immune to eviction (see the guards below): they were never
    // opened from credentials, so credential comparison would always evict them.
    const agents = this.host.transportAgents()
    const direct = consolidate(agents)
    const shared = consolidateShared(agents)
    const telegram = consolidateTelegram(agents)
    const discord = consolidateDiscord(agents)
    const feishu = consolidateFeishu(agents)
    const linear = consolidateLinear(agents, this.log)

    const directByIntegration = new Map<string, { appToken: string; botToken: string }>()
    for (const group of direct.values())
      for (const { integrationId } of group.integrations)
        directByIntegration.set(integrationId, { appToken: group.appToken, botToken: group.botToken })
    const sharedByIntegration = new Map<string, string>()
    for (const group of shared.values())
      for (const { integrationId } of group.integrations) sharedByIntegration.set(integrationId, group.botToken)
    const telegramByIntegration = new Map<string, string>()
    for (const group of telegram.values())
      for (const { integrationId } of group.integrations) telegramByIntegration.set(integrationId, group.botToken)
    const discordByIntegration = new Map<string, string>()
    for (const group of discord.values())
      for (const { integrationId } of group.integrations) discordByIntegration.set(integrationId, group.botToken)
    // Feishu keys on appId (one provider client per self-built app), not a bot token —
    // plus region and mode, so either change produces a different desired connection.
    const feishuByIntegration = new Map<string, string>()
    for (const group of feishu.values())
      for (const { integrationId } of group.integrations) feishuByIntegration.set(integrationId, feishuConnKey(group))
    // Linear keys on the INTEGRATION plus its workspace: the token is per-integration and a
    // re-pointed integration must reconnect rather than keep writing to the old workspace.
    const linearByIntegration = new Map<string, string>()
    for (const group of linear.values())
      for (const { integrationId } of group.integrations) linearByIntegration.set(integrationId, group.key)
    // Google Chat keys on the app AND its key: a rotated key must drain the old client, not keep writing with it.
    const googleChat = consolidateGoogleChat(agents, this.log)
    const googleChatByIntegration = new Map<string, string>()
    for (const group of googleChat.values())
      for (const { integrationId } of group.integrations) googleChatByIntegration.set(integrationId, group.key)

    const QQGroups = consolidateQQ(agents)
    const QQByIntegration = new Map<string, string>()
    for (const [key, group] of QQGroups)
      for (const { integrationId } of group.integrations) QQByIntegration.set(integrationId, key)
    const dingTalkGroups = consolidateDingTalk(agents)
    const dingTalkByIntegration = new Map<string, string>()
    for (const [key, group] of dingTalkGroups)
      for (const { integrationId } of group.integrations) dingTalkByIntegration.set(integrationId, key)
    const msTeams = consolidateMsTeams(agents, this.log)
    const msTeamsByIntegration = new Map<string, string>()
    for (const group of msTeams.values())
      for (const { integrationId } of group.integrations) msTeamsByIntegration.set(integrationId, group.key)
    const weChatGroups = consolidateWeChat(agents, this.weChatEndpoints)
    const weChatByIntegration = new Map<string, string>()
    for (const [key, group] of weChatGroups)
      for (const { integrationId } of group.integrations) weChatByIntegration.set(integrationId, key)
    const weComGroups = consolidateWeCom(agents)
    const weComByIntegration = new Map<string, string>()
    for (const [key, group] of weComGroups)
      for (const { integrationId } of group.integrations) weComByIntegration.set(integrationId, key)
    const mattermostGroups = consolidateMattermost(agents)
    const mattermostByIntegration = new Map<string, string>()
    for (const [key, group] of mattermostGroups)
      for (const { integrationId } of group.integrations) mattermostByIntegration.set(integrationId, key)
    const emailGroups = consolidateEmail(agents)
    const emailByIntegration = new Map<string, string>()
    for (const [key, group] of emailGroups)
      for (const { integrationId } of group.integrations) emailByIntegration.set(integrationId, key)
    const allDesiredIds = new Set([
      ...emailByIntegration.keys(),
      ...QQByIntegration.keys(),
      ...dingTalkByIntegration.keys(),
      ...msTeamsByIntegration.keys(),
      ...weChatByIntegration.keys(),
      ...weComByIntegration.keys(),
      ...mattermostByIntegration.keys(),
      ...directByIntegration.keys(),
      ...sharedByIntegration.keys(),
      ...telegramByIntegration.keys(),
      ...discordByIntegration.keys(),
      ...feishuByIntegration.keys(),
      ...linearByIntegration.keys(),
      ...googleChatByIntegration.keys()
    ])
    const evaluation = this.host.evaluationIntegrationIds()
    const bindings = this.host.bindings()
    for (const [id, conn] of bindings.qq ?? []) {
      if (QQConnKey(conn.group) !== QQByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    for (const [id, conn] of bindings.dingtalk ?? []) {
      if (dingTalkConnKey(conn.group) !== dingTalkByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    for (const [id, conn] of bindings.msteams ?? []) {
      if (conn.key !== msTeamsByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    for (const [id, conn] of bindings.wechat ?? []) {
      if (weChatConnKey(conn.group) !== weChatByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    for (const [id, conn] of bindings.wecom ?? []) {
      if (weComConnKey(conn.group) !== weComByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    for (const [id, conn] of bindings.mattermost ?? []) {
      if (mattermostConnKey(conn.group) !== mattermostByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    for (const [id, conn] of bindings.email ?? []) {
      if (conn.key !== emailByIntegration.get(id)) this.host.unbindIntegration(id)
    }
    // Unbinding drops the connection mapping, the bot identity and the channel
    // snapshot together — the three indexes an evicted integration must leave behind.
    for (const integrationId of this.host.boundIntegrationIds())
      if (!allDesiredIds.has(integrationId) && !evaluation.has(integrationId))
        this.host.unbindIntegration(integrationId)
    for (const integrationId of [...this.host.channelSnapshots().keys()])
      if (!allDesiredIds.has(integrationId) && !evaluation.has(integrationId))
        this.host.unbindIntegration(integrationId)

    for (const [integrationId, conn] of bindings.slack) {
      if (evaluation.has(integrationId)) continue
      const expectedDirect = directByIntegration.get(integrationId)
      const expectedShared = sharedByIntegration.get(integrationId)
      const matches = expectedDirect
        ? conn.appToken === expectedDirect.appToken && conn.botToken === expectedDirect.botToken
        : expectedShared !== undefined
          ? conn.appToken === '' && conn.botToken === expectedShared
          : false
      if (!matches) this.host.unbindIntegration(integrationId)
    }
    for (const [integrationId, conn] of bindings.telegram) {
      if (evaluation.has(integrationId)) continue
      if (conn.botToken !== telegramByIntegration.get(integrationId)) this.host.unbindIntegration(integrationId)
    }
    for (const [integrationId, conn] of bindings.discord) {
      if (evaluation.has(integrationId)) continue
      if (conn.botToken !== discordByIntegration.get(integrationId)) this.host.unbindIntegration(integrationId)
    }
    for (const [integrationId, conn] of bindings.feishu) {
      // Compare appId AND region: a region flip on the same appId must evict the stale
      // mapping here (not only when a replacement start succeeds), so a failed replacement
      // never leaves an integration routed at the stopped old-domain client.
      if (feishuConnKey(conn) !== feishuByIntegration.get(integrationId)) this.host.unbindIntegration(integrationId)
    }
    for (const [integrationId, conn] of bindings.linear) {
      const key = linearConnKey({ integrationId: conn.integrationId, workspaceId: conn.workspaceId() })
      if (key !== linearByIntegration.get(integrationId)) this.host.unbindIntegration(integrationId)
    }
    for (const [integrationId, conn] of bindings.googlechat) {
      if (conn.key !== googleChatByIntegration.get(integrationId)) this.host.unbindIntegration(integrationId)
    }

    // A startup retry captures only the stable appToken and re-reads the live
    // group when it fires. Cancel timers for keys whose final reference vanished.
    for (const [appToken, timer] of this.slackRetryTimers) {
      if (direct.has(appToken)) continue
      this.host.clock().clearTimeout(timer)
      this.slackRetryTimers.delete(appToken)
    }
    // Join only attempts whose credential key vanished or changed. An unrelated
    // slow appToken must not block this move; same-key/same-bot attempts re-read
    // the final integration roster themselves before publishing their mapping.
    const retryRuns = [...this.slackRetryRuns]
      .filter(([appToken, run]) => direct.get(appToken)?.botToken !== run.botToken)
      .map(([, run]) => run.promise)
    if (retryRuns.length) await Promise.all(retryRuns)

    // §7.5: every pool prunes by ONE rule — a live connection survives iff its
    // opaque identity is still among the keys consolidation asked for. This
    // replaced five bespoke credential comparisons (appToken+botToken, botToken
    // alone, appId+region+mode, …); a platform now states its identity once, in
    // its key function, and the lifecycle never asks what a key is made of. The
    // Feishu case is the one that used to need spelling out — a region or
    // transport flip must drop the old client so the open loop initializes the
    // correct gateway — and it is now just another key that stopped matching.
    await this.prunePool(this.slackPool, new Set([...direct.values()].map(slackSocketKey)))
    await this.prunePool(this.slackSharedPool, new Set([...shared.values()].map(slackSharedKey)))
    await this.prunePool(this.telegramPool, new Set([...telegram.values()].map(telegramConnKey)))
    await this.prunePool(this.discordPool, new Set([...discord.values()].map(discordConnKey)))
    await this.prunePool(this.feishuPool, new Set([...feishu.values()].map(feishuConnKey)))
    await this.prunePool(this.QQPool, new Set(QQGroups.keys()))
    await this.prunePool(this.dingTalkPool, new Set(dingTalkGroups.keys()))
    await this.prunePool(this.linearPool, new Set([...linear.values()].map((group) => group.key)))
    await this.prunePool(this.googleChatPool, new Set(googleChat.keys()))
    await this.prunePool(this.msTeamsPool, new Set(msTeams.keys()))
    await this.prunePool(this.weChatPool, new Set(weChatGroups.keys()))
    await this.prunePool(this.weComPool, new Set(weComGroups.keys()))
    await this.prunePool(this.mattermostPool, new Set(mattermostGroups.keys()))
    await this.prunePool(this.emailPool, new Set(emailGroups.keys()))
  }

  /** Close every connection in `pool` whose opaque identity consolidation no
   *  longer asks for, draining in-flight uses first. Evaluation-owned virtual
   *  connections never enter a pool (they are injected straight into the binding
   *  maps), so they are immune here by construction. */
  private async prunePool<C extends PlatformConnection>(
    pool: ConnectionPool<C>,
    desired: Set<ConnectionKey>
  ): Promise<void> {
    for (const conn of pool.all()) {
      if (desired.has(pool.keyOf(conn))) continue
      await this.host.waitForConnectionUses(conn)
      await conn.stop()
      pool.remove(conn)
    }
  }

  /**
   * Reconcile the connection-derived Slack state (bot identities, integration bindings,
   * open sockets) against the live agent set. Routing itself is rebuilt implicitly each
   * message (mergedRules reads the agents) — this only maintains the socket layer that
   * is otherwise written only at startup.
   *
   * Safe-by-construction (per the recon report):
   *  - NEW appToken  → construct + start an isolated socket, then fan botUserId/conn
   *    out to every integrationId on that appToken. A failed start() is logged and
   *    leaves all existing sockets untouched (never throws out of reconcile).
   *  - NEW integration reusing an ALREADY-OPEN appToken → no socket churn; just
   *    backfill the binding from the existing conn (mention routing for the new bot
   *    would otherwise silently never match).
   *  - REMOVED/re-keyed appToken → closed by closeUnusedPlatformConnections first,
   *    after checking the final roster and captured-turn connection leases.
   */
  async reconcileSlackConnections(): Promise<void> {
    const groups = consolidate(this.host.transportAgents())
    for (const group of groups.values()) {
      const existing = this.slackPool.find(slackSocketKey(group))
      if (existing) {
        // Already-open appToken: bind any integrationId not yet pointing at this conn
        // (tier 1). Covers both a brand-new integrationId AND one that was re-pointed
        // from a different appToken onto this already-open one — without the
        // `!== existing` check the latter would keep its stale mapping/botUserId.
        let bound = false
        for (const { integrationId } of group.integrations) {
          if (this.host.bindings().slack.get(integrationId) !== existing) {
            this.host.bindSlack(integrationId, existing, existing.botUserId)
            this.log.info(`slack: bound integration ${integrationId} onto existing socket (appToken reuse)`)
            bound = true
          }
        }
        // A newly-bound integration needs its channel snapshot reported too.
        if (bound) void this.host.refreshChannels(existing)
        continue
      }
      // New appToken: open an isolated socket (tier 2). Guard so a bad token logs
      // and leaves existing sockets intact instead of throwing out of reconcile.
      try {
        const conn: SlackConnection = new SlackConnection(
          {
            group,
            now: () => this.host.clock().now(),
            channelInfos: this.sharedChannelInfos(),
            ...this.slackSocketDeps(() => conn, group)
          },
          this.host.slackAppFactory()
        )
        this.log.info(
          `slack: opening new socket at runtime (${group.integrations.length} integration(s): ${group.integrations
            .map((i) => i.agentId)
            .join(', ')})…`
        )
        await conn.start()
        this.log.info(`slack: runtime socket connected as bot user ${conn.botUserId}`)
        this.publishSlackSocket(conn, group.integrations)
        void this.host.refreshChannels(conn)
        // This reconcile just brought the socket up; cancel any pending startup-retry
        // timer for the same appToken so it doesn't fire and open a duplicate socket.
        const pending = this.slackRetryTimers.get(group.appToken)
        if (pending !== undefined) {
          this.host.clock().clearTimeout(pending)
          this.slackRetryTimers.delete(group.appToken)
        }
      } catch (err) {
        this.log.error(
          `slack: failed to open runtime socket for appToken — leaving existing sockets intact: ${formatErr(err)}`
        )
      }
    }
    // HTTP-bot send-only clients (wire mode `shared`) — reconciled alongside the sockets.
    await this.openHttpSlackConnections([...this.host.agents().values()])
  }

  /**
   * Open (or reuse) a SEND-ONLY Slack Web-API client per HTTP bot token and bind
   * it, so replies / attachment fetches / MCP platform tools / cron anchors resolve
   * a connection for a `mode:'shared'` integration (shared-bot-relay.md §11). No
   * Socket Mode socket is opened — the bot's inbound arrives from the relay as
   * `rd/msg(im)`. Idempotent: an already-open client for the same xoxb is reused;
   * when a bot flips direct→HTTP transport its old direct socket (same botToken) is
   * stopped so it stops competing with the relay for the single Socket Mode consumer.
   */
  async openHttpSlackConnections(agents: LoadedAgent[]): Promise<void> {
    const groups = consolidateShared(this.host.transportAgents(agents))
    for (const group of groups.values()) {
      let conn = this.slackSharedPool.find(slackSharedKey(group))
      let bound = false
      if (!conn) {
        // `created` (not `conn`) so the shortcut resolver reads this exact connection's bindings.
        const created: SlackConnection = new SlackConnection(
          {
            group,
            now: () => this.host.clock().now(),
            channelInfos: this.sharedChannelInfos(),
            sendOnly: true,
            newTraceId: () => randomUUID(),
            onMessage: () => {}, // never called (relay owns inbound)
            // Registered on this transport too: the relay forwards the native Stop, which resolves
            // the conversation's sessions the same way a Socket Mode stop does.
            onThreadSessions: (a) => this.host.slackThreadSessions(a, this.host.srcIntegrationIds(created)),
            onStopThreadTasks: (a) => this.host.stopSlackThreadTasks(a, this.host.srcIntegrationIds(created)),
            onPlaceClosed: (a) =>
              void this.host
                .closeTaskPlace({ platform: 'slack', ...a }, this.host.srcIntegrationIds(created))
                .catch((err: unknown) =>
                  this.log.warn(`slack: closing the task of ${a.channel} failed: ${String(err)}`)
                ),
            onSlotSettle: (a) => this.host.settleSlackSlot(created, a),
            onStatusAction: (a) => this.host.handleStatusAction(a),
            onStatusInfo: (key) => this.host.statusInfoForKey(key),
            onCodeTasks: (channel, key) => this.host.slackCodeTasks(channel, key, this.host.srcIntegrationIds(created)),
            onPermissionChoice: (a) => this.host.handlePermissionChoice(a),
            onElicitChoice: (a) => this.host.handleElicitChoice(a),
            onElicitFormSubmit: (a) => this.host.handleElicitFormSubmit(a),
            log: this.log
          },
          this.host.slackAppFactory()
        )
        conn = created
        try {
          await conn.start()
          this.slackSharedPool.add(conn)
          this.log.info(`slack: send-only (HTTP) client ready as bot user ${conn.botUserId}`)
        } catch (err) {
          this.log.warn(`slack: HTTP send-only client failed — retry on next reconcile: ${formatErr(err)}`)
          continue
        }
      }
      for (const { integrationId } of group.integrations) {
        if (this.host.bindings().slack.get(integrationId) !== conn) bound = true
        this.host.bindSlack(integrationId, conn, conn.botUserId)
      }
      // HTTP integrations still have the same xoxb Web API surface as direct
      // sockets. Once a send-only client is bound, use it to seed the membership
      // snapshot too; otherwise rows created by shared routing know only the raw
      // channel id and the console can never render Slack's channel name.
      if (bound) void this.host.refreshChannels(conn)
    }
  }

  /**
   * Reconcile the connection-derived Telegram state (bot identities, integration
   * bindings, open long-poll connections) against the live agents. Parallel to
   * reconcileSlackConnections but simpler (Telegram has no app-level token; one
   * connection per bot token):
   *  - NEW bot token → construct + start a long-poll, then bind the bot's @username
   *    (matching what normalize puts in `mentionedBots`) for every integrationId on
   *    that token. A failed start is logged and leaves existing connections intact.
   *  - integration reusing an ALREADY-OPEN token → bind it onto the live conn.
   *  - REMOVED token → closed by closeUnusedPlatformConnections before this opener.
   */
  async reconcileTelegramConnections(): Promise<void> {
    const groups = consolidateTelegram(this.host.transportAgents())
    for (const group of groups.values()) {
      const existing = this.telegramPool.find(telegramConnKey(group))
      if (existing) {
        for (const { integrationId } of group.integrations) {
          if (this.host.bindings().telegram.get(integrationId) !== existing) {
            this.host.bindTelegram(integrationId, existing, existing.botUsername)
            this.log.info(`telegram: bound integration ${integrationId} onto existing bot @${existing.botUsername}`)
          }
        }
        continue
      }
      // Another connect for this token is already in flight (not yet pushed onto
      // telegramConns, so `find()` above can't see it). Skip to avoid opening a duplicate;
      // that connect binds this group's integrations when it resolves.
      if (!this.telegramPool.beginConnect(telegramConnKey(group))) continue
      const conn: TelegramConnection = new TelegramConnection({
        group,
        newTraceId: () => randomUUID(),
        onMessage: (msg) => {
          this.host.channelNameResolver()?.noteMessage(conn, msg)
          this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
        },
        onBotAddedToChat: async (chat) => {
          const integrationIds = new Set(group.integrations.map(({ integrationId }) => integrationId))
          for (const integrationId of this.host.srcIntegrationIds(conn)) integrationIds.add(integrationId)
          await this.host.observeTelegramChat(chat, [...integrationIds])
        },
        onChatMigrated: async (migration) => {
          const integrationIds = new Set(group.integrations.map(({ integrationId }) => integrationId))
          for (const integrationId of this.host.srcIntegrationIds(conn)) integrationIds.add(integrationId)
          await this.host.migrateTelegramChat(migration, [...integrationIds])
        },
        onCallback: (cb) => this.host.handleTelegramCallback(cb, conn),
        log: this.log
      })
      try {
        this.log.info(
          `telegram: connecting (${group.integrations.length} integration(s): ${group.integrations
            .map((i) => i.agentId)
            .join(', ')})…`
        )
        await conn.start()
        this.log.info(`telegram: long-poll connected as @${conn.botUsername} (id ${conn.botUserId})`)
        // Mention-routing matches the bot's @username (normalize's mentionedBots are usernames).
        for (const { integrationId } of group.integrations)
          this.host.bindTelegram(integrationId, conn, conn.botUsername)
        this.telegramPool.add(conn)
      } catch (err) {
        await conn.stop().catch(() => {})
        this.log.error(`telegram: failed to open long-poll for a bot token — leaving others intact: ${formatErr(err)}`)
      } finally {
        this.telegramPool.endConnect(telegramConnKey(group))
      }
    }
    // Label existing sessions' chats now that connections are up (per-message resolution
    // otherwise only fires on fresh traffic — see backfillChannelNames).
    await this.backfillChannelNames()
  }

  /**
   * Reconcile the connection-derived Discord state (bot identities, integration
   * bindings, open Gateway connections) against the live agents. Parallel to
   * reconcileTelegramConnections (one Gateway per bot token), but mention-routing
   * matches the bot's numeric user id (normalize's `mentionedBots` are Discord user
   * ids). A failed start is logged and leaves other connections intact (never throws
   * out); removed tokens are closed by the shared close phase.
   */
  async reconcileDiscordConnections(): Promise<void> {
    const groups = consolidateDiscord(this.host.transportAgents())
    for (const group of groups.values()) {
      const existing = this.discordPool.find(discordConnKey(group))
      if (existing) {
        for (const { integrationId } of group.integrations) {
          if (this.host.bindings().discord.get(integrationId) !== existing) {
            this.host.bindDiscord(integrationId, existing, existing.botUserId)
            this.log.info(`discord: bound integration ${integrationId} onto existing bot @${existing.botUsername}`)
          }
        }
        continue
      }
      // Another connect for this token is already in flight (not yet pushed onto
      // discordConns, so `find()` above can't see it). Skip to avoid opening a duplicate;
      // that connect binds this group's integrations when it resolves.
      if (!this.discordPool.beginConnect(discordConnKey(group))) continue
      const conn: DiscordConnection = new DiscordConnection({
        group,
        newTraceId: () => randomUUID(),
        onMessage: (msg) => {
          // Unlike Telegram, Discord CAN resolve an arbitrary user id — collect the
          // sender's (and mentioned users') display names so session read-back labels
          // them by name the way Slack does.
          this.host.channelNameResolver()?.noteMessage(conn, { ...msg, mentionedUserIds: msg.mentionedBots })
          this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
        },
        onStatusAction: (a) => this.host.handleStatusAction(a),
        onSelectAction: (a) => this.host.handleDiscordSelect(a),
        onElicitOpen: (a) => this.host.openElicitEditor(a),
        onElicitChoice: (a) => this.host.handleElicitCardTap(a),
        onElicitSubmit: (a) => this.host.submitElicitEditor(a),
        onApprovalChoice: (a) => this.host.handlePermissionPick(a),
        onCapabilityDecline: (a) =>
          this.host.declineCapabilityCard({ ...a, srcIntegrationIds: this.host.srcIntegrationIds(conn) }),
        log: this.log
      })
      try {
        this.log.info(
          `discord: connecting (${group.integrations.length} integration(s): ${group.integrations
            .map((i) => i.agentId)
            .join(', ')})…`
        )
        await conn.start()
        this.log.info(`discord: gateway connected as @${conn.botUsername} (id ${conn.botUserId})`)
        // Mention-routing matches the bot's numeric user id (normalize's mentionedBots are ids).
        for (const { integrationId } of group.integrations) this.host.bindDiscord(integrationId, conn, conn.botUserId)
        this.discordPool.add(conn)
      } catch (err) {
        await conn.stop().catch(() => {})
        this.log.error(`discord: failed to open Gateway for a bot token — leaving others intact: ${formatErr(err)}`)
      } finally {
        this.discordPool.endConnect(discordConnKey(group))
      }
    }
    // Label existing sessions' channels now that connections are up (per-message
    // resolution otherwise only fires on fresh traffic — see backfillChannelNames).
    await this.backfillChannelNames()
  }

  /** The live desired gateway region for a Feishu appId, or undefined if no agent
   *  currently has a feishu integration on that appId. Lets an in-flight connect detect a
   *  region change (or removal) that landed during its handshake and self-discard instead
   *  of publishing an old-domain mapping. */
  desiredFeishuConfig(appId: string): { region: FeishuRegion; mode: 'direct' | 'shared' } | undefined {
    for (const group of consolidateFeishu(this.host.transportAgents()).values())
      if (group.appId === appId) return { region: group.region, mode: group.mode }
    return undefined
  }

  /**
   * Reconcile the connection-derived Feishu state (bot identities, integration bindings,
   * provider clients and direct WSClient long-connections) against the live agents.
   * Parallel to reconcileDiscordConnections, but mention-routing matches the bot's own
   * `open_id` (normalize's `mentionedBots` are Feishu open_ids). A failed start is logged
   * and leaves other connections intact (never throws out); a removed appId is NOT torn
   * down here (same deferred-close reasoning as Slack/Telegram/Discord).
   */
  async reconcileFeishuConnections(): Promise<void> {
    const groups = consolidateFeishu(this.host.transportAgents())
    for (const group of groups.values()) {
      // Match on appId AND region: a region change on the same appId must NOT reuse the
      // old-domain client (the prune pass drops it; this guards a same-pass race too).
      const existing = this.feishuPool.find(feishuConnKey(group))
      if (existing) {
        for (const { integrationId } of group.integrations) {
          if (this.host.bindings().feishu.get(integrationId) !== existing) {
            this.host.bindFeishu(integrationId, existing, existing.botOpenId)
            this.log.info(`feishu: bound integration ${integrationId} onto existing app ${existing.appId}`)
          }
        }
        continue
      }
      // A connect for this appId+region is already in flight (not yet pushed onto
      // feishuConns, so `find()` above can't see it). Skip to avoid opening a duplicate;
      // that connect binds this group's integrations when it resolves. Keyed on region
      // too, so a NEW-region reconcile is NOT blocked by an in-flight OLD-region connect.
      const connectKey = feishuConnKey(group)
      if (!this.feishuPool.beginConnect(connectKey)) continue
      const conn: FeishuConnection = new FeishuConnection({
        group,
        newTraceId: () => randomUUID(),
        onMessage: (msg) => {
          this.host.channelNameResolver()?.noteMessage(conn, { ...msg, mentionedUserIds: msg.mentionedBots })
          this.host.onInbound(msg, this.host.srcIntegrationIds(conn))
        },
        onStatusAction: (a) => this.host.handleStatusAction(a),
        onElicitChoice: (a) => this.host.handleElicitCardTap(a),
        onElicitSubmit: (a) => this.host.submitElicitEditor(a),
        onApprovalChoice: (a) => this.host.handlePermissionPick(a),
        onCapabilityDecline: (a) =>
          this.host.declineCapabilityCard({ ...a, srcIntegrationIds: this.host.srcIntegrationIds(conn) }),
        log: this.log
      })
      try {
        this.log.info(
          `feishu: connecting (${group.integrations.length} integration(s): ${group.integrations
            .map((i) => i.agentId)
            .join(', ')})…`
        )
        await conn.start()
        // The handshake can take seconds; a region change for this appId may have landed
        // meanwhile. Re-check the live desired region before publishing — otherwise this
        // now-stale (old-domain) connect would bind its mapping over the newer region.
        const desired = this.desiredFeishuConfig(group.appId)
        if (!desired || desired.region !== group.region || desired.mode !== group.mode) {
          await conn.stop().catch(() => {})
          this.log.info(
            `feishu: discarding connect for app ${conn.appId} (${group.region}) — desired region is now ` +
              `${desired ? `${desired.region}/${desired.mode}` : 'none'} (superseded mid-handshake)`
          )
          continue
        }
        this.log.info(
          `feishu: ${conn.mode === 'shared' ? 'send-only HTTP client ready' : 'WSClient connected'} for app ` +
            `${conn.appId} (bot ${conn.botOpenId || '?'})`
        )
        // Mention-routing matches the bot's own open_id (normalize's mentionedBots are open_ids).
        for (const { integrationId } of group.integrations) this.host.bindFeishu(integrationId, conn, conn.botOpenId)
        this.feishuPool.add(conn)
      } catch (err) {
        await conn.stop().catch(() => {})
        this.log.error(`feishu: failed to initialize an appId — leaving others intact: ${formatErr(err)}`)
      } finally {
        this.feishuPool.endConnect(connectKey)
      }
    }
    // Label existing sessions' channels now that connections are up (per-message
    // resolution otherwise only fires on fresh traffic — see backfillChannelNames).
    await this.backfillChannelNames()
  }

  /**
   * Reconcile the Linear egress clients against the live agents (§9.4).
   *
   * The simplest of them all: Linear has NO socket — ingress is relay-terminated (§4.2) — so
   * `start()` only warms the brokered token and a failure is not a connection failure at all.
   * The client is therefore published BEFORE `start()` resolves: a token warm-up that fails
   * must still leave the integration bound, or the session's own retry ladder would have
   * nothing to send through. A re-pushed spec converges through `applySnapshot` rather than a
   * teardown, because rotation does not change the connection's identity (§7.5).
   *
   * Every client also REPORTS the workspace's teams as the conversations it observes (§4.5):
   * the team IS the channel. The report is a name refresh, not the seeder — the CP writes those
   * rows synchronously in the install paths, because a dispatch default that waited on a live
   * daemon would be missing exactly when the first delegation lands (§9.2).
   */
  async reconcileLinearConnections(): Promise<void> {
    for (const group of consolidateLinear(this.host.transportAgents(), this.log).values()) {
      const existing = this.linearPool.find(group.key)
      if (existing) {
        // A rotated token rides the SAME identity, so adopt it in place and keep the client.
        existing.applySnapshot(group.config)
        for (const { integrationId } of group.integrations) {
          if (this.host.bindings().linear.get(integrationId) !== existing) {
            this.host.bindLinear(integrationId, existing, existing.botUserId ?? '')
            this.log.info(`linear: bound integration ${integrationId} onto existing workspace client`)
          }
        }
        this.reportLinearTeams(existing, group.integrations)
        continue
      }
      if (!this.linearPool.beginConnect(group.key)) continue
      const conn = new LinearConnection({
        group,
        // Resolved at CALL time, never captured: on an ordinary startup this reconcile runs
        // BEFORE the CP socket connects, so a client captured here would be `undefined` for
        // the connection's whole life and every renewal would fail once the ≤24 h snapshot
        // aged out — the one failure that only shows up a day after deploy.
        requestToken: async (payload) => {
          const cp = this.host.cpClient()
          if (!cp) throw new Error('control plane unavailable — cannot broker a Linear token')
          return await cp.requestLinearCred(payload)
        },
        log: this.log
      })
      try {
        this.linearPool.add(conn)
        for (const { integrationId } of group.integrations)
          this.host.bindLinear(integrationId, conn, conn.botUserId ?? '')
        // Best-effort by contract: a cold token only costs the first activity a broker hop.
        await conn.start()
        this.log.info(`linear: workspace client ready for integration ${group.integrationId}`)
      } catch (err) {
        this.log.warn(`linear: token warm-up failed for integration ${group.integrationId}: ${formatErr(err)}`)
      } finally {
        this.linearPool.endConnect(group.key)
      }
      // Outside the try: the report describes the INSTALL, not the token, so a warm-up that
      // failed must still refresh the rows every later delegation routes through.
      this.reportLinearTeams(conn, group.integrations)
    }
  }

  /** Reconcile the Google Chat app clients (§5): no socket, so the client is published before `start()` warms the token. */
  async reconcileGoogleChatConnections(): Promise<void> {
    for (const group of consolidateGoogleChat(this.host.transportAgents(), this.log).values()) {
      const existing = this.googleChatPool.find(group.key)
      if (existing) {
        for (const { integrationId } of group.integrations) {
          if (this.host.bindings().googlechat.get(integrationId) !== existing) {
            this.host.bindGoogleChat(integrationId, existing, existing.botUserId ?? '')
            this.log.info(`googlechat: bound integration ${integrationId} onto existing app client`)
          }
        }
        this.reportGoogleChatSpaces(existing, group.integrations)
        continue
      }
      if (!this.googleChatPool.beginConnect(group.key)) continue
      const relay = this.host.platformRelay?.()
      const conn = new GoogleChatConnection({
        group,
        log: this.log,
        ...(relay ? { relay } : {}),
        budget: this.host.googleChatWriteBudgets().for(group.config.projectNumber)
      })
      try {
        this.googleChatPool.add(conn)
        for (const { integrationId } of group.integrations)
          this.host.bindGoogleChat(integrationId, conn, conn.botUserId ?? '')
        await conn.start()
        this.log.info(`googlechat: app client ready for integration ${group.integrationId}`)
      } catch (err) {
        this.log.warn(`googlechat: app client warm-up failed for integration ${group.integrationId}: ${formatErr(err)}`)
      } finally {
        this.googleChatPool.endConnect(group.key)
      }
      this.reportGoogleChatSpaces(conn, group.integrations)
    }
  }

  /** Reconcile the Teams bot clients (teams-integration.md §3): no socket, so the client is published before `start()` warms the token. */
  async reconcileMsTeamsConnections(): Promise<void> {
    for (const group of consolidateMsTeams(this.host.transportAgents(), this.log).values()) {
      let conn = this.msTeamsPool.find(group.key)
      if (!conn) {
        if (!this.msTeamsPool.beginConnect(group.key)) continue
        const relay = this.host.platformRelay?.()
        conn = new MsTeamsConnection({
          group,
          log: this.log,
          ...(relay ? { relay: msTeamsRelayPort(relay) } : {}),
          budget: this.msTeamsBudgets.for(group.config.appId, group.config.tenantId),
          memory: storeConversationMemory(
            this.host.store(),
            msTeamsMemoryScope(group.config),
            MSTEAMS_REMEMBERED_CONVERSATIONS
          )
        })
        try {
          this.msTeamsPool.add(conn)
          for (const { integrationId } of group.integrations)
            this.host.bindMsTeams?.(integrationId, conn, conn.botUserId)
          await conn.start()
          this.log.info(`msteams: bot client ready for integration ${group.integrationId}`)
        } catch (err) {
          this.log.warn(`msteams: bot client warm-up failed for integration ${group.integrationId}: ${formatErr(err)}`)
        } finally {
          this.msTeamsPool.endConnect(group.key)
        }
        // The remembered conversations are back, so their rows regain their teams now rather than on their next message; detached like the Linear report.
        void this.host
          .refreshObservedChannels()
          .catch((err) => this.log.warn(`msteams: refreshing the observed channels failed: ${formatErr(err)}`))
        continue
      }
      for (const { integrationId } of group.integrations)
        if (this.host.bindings().msteams?.get(integrationId) !== conn)
          this.host.bindMsTeams?.(integrationId, conn, conn.botUserId)
    }
  }

  /** Reconcile the agent addresses (email-integration.md §8): no connection to open, so each is bound as soon as it is made. */
  async reconcileEmailConnections(): Promise<void> {
    for (const group of consolidateEmail(this.host.transportAgents()).values()) {
      let conn = this.emailPool.find(group.key)
      if (!conn) {
        const relay = this.host.platformRelay?.()
        const scopeOf = group.integrations[0]!.integrationId
        const members = this.host.emailMembers?.()
        conn = new EmailConnection({
          group,
          ...(relay ? { relay } : {}),
          ...(members ? { members } : {}),
          store: () => this.host.store(),
          transcriptChannel: (channel) => transcriptChannelKey(channel, this.host.transportScopeOf?.(scopeOf))
        })
        this.emailPool.add(conn)
      }
      for (const { integrationId } of group.integrations)
        if (this.host.bindings().email?.get(integrationId) !== conn)
          this.host.bindEmail?.(integrationId, conn, conn.botUserId)
    }
  }

  /** The named Spaces the app is in, as its observed conversations (§5); detached and deadline-bound like the Linear report. */
  private reportGoogleChatSpaces(conn: GoogleChatConnection, integrations: readonly { integrationId: string }[]): void {
    void (async () => {
      try {
        const spaces = await conn.listChannels({ signal: AbortSignal.timeout(LINEAR_TEAM_LIST_MS) })
        if (spaces.length === 0) return
        const chats: ObservedChat[] = spaces.map((space) => ({
          id: space.id,
          ...(space.name ? { name: space.name } : {}),
          isPrivate: space.isPrivate ?? false
        }))
        await this.host.observePlatformChats(
          'googlechat',
          chats,
          integrations.map((i) => i.integrationId)
        )
      } catch (err) {
        this.log.warn(`googlechat: reporting the Space list as observed conversations failed: ${formatErr(err)}`)
      }
    })()
  }

  /** Start the team-list refresh without joining it to the reconcile — see
   *  {@link observeLinearTeams} for why nothing may wait on it. It handles its own failures. */
  private reportLinearTeams(conn: LinearConnection, integrations: readonly { integrationId: string }[]): void {
    void this.observeLinearTeams(conn, integrations)
  }

  /**
   * The workspace's teams as this integration's observed conversations (§4.5) — one row per
   * team, named `<Workspace name> / <Team name>`. A NAME REFRESH, not the seeder: the CP writes these rows
   * synchronously in the install paths, so an empty answer (no token yet, a refusal, a blown
   * deadline) costs a refresh, never a route.
   *
   * OFF THE RECONCILE'S CRITICAL PATH, and bounded on top. The reconcile is single-flight, so a
   * provider that accepts the team-list read and then stalls would coalesce every later
   * convergence — agent changes, integration changes, inbox replay — behind a report nothing
   * waits on. Callers therefore fire this and move on, and the read still carries its own
   * {@link LINEAR_TEAM_LIST_MS} deadline so a stalled request cannot linger either.
   */
  private async observeLinearTeams(
    conn: LinearConnection,
    integrations: readonly { integrationId: string }[]
  ): Promise<void> {
    try {
      const teams = await conn.listChannels({ signal: AbortSignal.timeout(LINEAR_TEAM_LIST_MS) })
      if (teams.length === 0) return
      const chats: ObservedChat[] = teams.map((team) => ({
        id: team.id,
        ...(team.name ? { name: team.name } : {}),
        ...(team.icon ? { icon: team.icon } : {}),
        ...(team.color ? { color: team.color } : {}),
        ...(team.key ? { key: team.key } : {}),
        ...(team.url ? { url: team.url } : {}),
        isPrivate: false
      }))
      await this.host.observePlatformChats(
        'linear',
        chats,
        integrations.map((i) => i.integrationId)
      )
      // The workspace id is the issue-less channel and the pre-team coordinate: it never earns a
      // row (§4.5), so retire one that session history or an older build put there — durably.
      for (const { integrationId } of integrations) await this.host.retractChannels(integrationId, [conn.workspaceId()])
    } catch (err) {
      this.log.warn(`linear: reporting the team list as observed conversations failed: ${formatErr(err)}`)
    }
  }

  /** Names the conversations and people of stored sessions through each one's own bot, since a per-message lookup waits for new traffic; the resolver's TTL makes every reconcile's call cheap, except for a connection in `renamed`, whose conversations and people are asked afresh. */
  async backfillChannelNames(renamed?: ReadonlySet<unknown>): Promise<void> {
    const resolver = this.host.channelNameResolver()
    if (!resolver) return
    const forgotten = new Map<unknown, Set<string>>()
    for (const row of await this.host.store().listSessions()) {
      // Only chat platforms without a bulk membership snapshot need per-session
      // channel resolution; Slack's analog is refreshChannels' bulk snapshot.
      if (originKindOf(row.platform) !== 'chat' || manifestFor(row.platform).membershipEnumeration !== 'observed')
        continue
      // Legacy unscoped sessions cannot be attributed to the current physical bot.
      // In particular, never use a replacement bot to look up an old bot's chats.
      if (!row.transportScope) continue
      const integrationId = this.host.integrationIdForTransportScope(row.agentId, row.platform, row.transportScope)
      if (!integrationId) continue
      // The integration id already names its platform's binding — no need to pick
      // a map by platform (§7.5 read side).
      const conn = this.host.connForIntegration(integrationId)
      if (!conn) continue
      if (renamed?.has(conn)) {
        const asked = forgotten.get(conn) ?? new Set<string>()
        forgotten.set(conn, asked)
        for (const id of [row.channel, row.triggeredBy]) {
          if (!id || asked.has(id)) continue
          asked.add(id)
          resolver.forget(conn, id)
        }
      }
      if (row.triggeredBy) {
        resolver.noteMessage(conn, {
          channel: row.channel,
          sender: { id: row.triggeredBy, isBot: false }
        })
      } else {
        resolver.noteChannel(conn, row.channel)
      }
    }
    await this.host.refreshObservedChannels()
  }

  /**
   * Withdraw the bot from a conversation (or, on Discord, a whole server) at the
   * PLATFORM, then reconcile the console's channel set.
   *
   * The platforms disagree about what can be left and about what they tell us
   * afterwards, and both differences are load-bearing:
   *
   *  - **Slack** leaves one channel and then EMITS `channel_left`, which re-lists
   *    membership authoritatively and retires the row on its own. Re-listing here
   *    too only makes the console update immediately instead of on the event.
   *  - **Telegram** leaves one chat and tells nobody — no self-event, and its bot
   *    API cannot enumerate chats — so the row survives unless we retract it by id.
   *  - **Discord** has no per-channel membership for a bot at all; leaving means
   *    leaving the guild, which retires every row of that guild at once.
   *
   * Never throws: a platform refusal is the operator's answer, not a daemon fault.
   */
  async leaveConversation(leave: IntegrationLeave): Promise<IntegrationLeaveOk> {
    const integration = this.host.integrationConfigById(leave.integrationId)
    if (!integration) return { ok: false, error: 'integration not found on this daemon' }
    const conn = this.host.connForIntegration(leave.integrationId)
    if (!conn) return { ok: false, error: 'integration is not connected' }
    const { target } = leave
    try {
      if (conn instanceof DiscordConnection) {
        if (target.kind !== 'space') {
          return { ok: false, error: 'Discord bots join servers, not channels — leave the server instead' }
        }
        await conn.leaveSpace(target.spaceId)
        // Every channel of that guild went with it. The snapshot is the only record
        // of which those were: Discord rows are observed, never enumerated.
        const gone = (this.host.channelSnapshots().get(leave.integrationId)?.channels ?? [])
          .filter((c) => c.spaceId === target.spaceId)
          .map((c) => c.id)
        await this.host.retractChannels(leave.integrationId, gone)
        return { ok: true }
      }
      if (target.kind !== 'conversation') {
        return { ok: false, error: 'this platform has no server to leave — leave the channel instead' }
      }
      if (conn instanceof SlackConnection) {
        await conn.leaveChannel(target.channel)
        // Authoritative re-list; also arrives via channel_left, and both converge.
        await this.host.refreshChannels(conn)
        return { ok: true }
      }
      if (conn instanceof MattermostConnection) {
        await conn.leaveChannel(target.channel)
        await this.host.refreshChannels(conn)
        return { ok: true }
      }
      if (conn instanceof TelegramConnection) {
        try {
          await conn.leaveChannel(target.channel)
        } catch (err) {
          // Already out — someone removed the bot in Telegram and the row simply
          // outlived it, which is the whole reason these rows accumulate. Leaving is
          // the ONLY action offered on a Telegram row, so it has to finish the job in
          // both states: refusing here would strand the operator with a row they can
          // see, cannot leave, and have no other control over. Any other failure is
          // still reported. Worst case of a mis-read error is the documented
          // behaviour of a removed row — it returns on the conversation's next message.
          if (!isAlreadyOutOfChat(err)) throw err
          this.log.debug(`telegram: already out of ${target.channel} — retracting the row`)
        }
        await this.host.retractChannels(leave.integrationId, [target.channel])
        return { ok: true }
      }
      return { ok: false, error: 'leaving a conversation is not supported on this platform' }
    } catch (err) {
      // The platform's own words — a missing scope, `last_member`, a lost right.
      const error = (err as Error).message
      this.log.warn(`integration/leave failed (${integration.platform}): ${error}`)
      return { ok: false, error }
    }
  }

  /** Re-list the bot's channels and report them per bound integration; never throws, and the cached snapshot replays on a CP reconnect. */
  async refreshChannels(conn: AuthoritativeChannelConnection, joined?: JoinedChannel): Promise<void> {
    const isMattermost = conn instanceof MattermostConnection
    const platform = isMattermost ? MATTERMOST_PLATFORM : 'slack'
    try {
      const channels = await conn.listBotChannels()
      if (!channels) return
      // The snapshot already carries names — cache them for session read-back too.
      for (const c of channels) {
        if (!c.name) continue
        // Every connect lists every channel, so only a changed name re-emits the sessions it labels.
        if (await this.host.store().setDisplayName(c.id, c.name, Date.now()))
          await this.host.emitSessionMetadataSnapshotsForDisplayName(c.id)
      }
      const snapshots = this.host.channelSnapshots()
      const bindings = isMattermost ? (this.host.bindings().mattermost ?? []) : this.host.bindings().slack
      for (const [integrationId, c] of bindings) {
        if (c !== conn) continue
        // The listing carries channels only, so observed DM rows survive into the reconnect snapshot.
        const previous = snapshots.get(integrationId)?.channels ?? []
        const direct = previous.filter((x) => x.kind === 'im' || x.kind === 'mpim')
        // A detection the CP has not confirmed rides the listing: a guest stays, a share the listing no longer reports lifts.
        const merged = this.host.placeTrust().listed(integrationId, [...channels, ...direct])
        snapshots.set(integrationId, { channels: merged, authoritative: true })
        this.host.cpClient()?.emitIntegrationChannels({ integrationId, channels: merged })
        await this.maybeIntroduceOnJoin(platform, integrationId, channels, joined)
      }
      this.log.debug(`${platform}: channel snapshot for bot ${conn.botUserId}: ${channels.length} channel(s)`)
    } catch (err) {
      this.log.debug(`${platform}: channel snapshot refresh failed: ${formatErr(err)}`)
    }
  }

  /**
   * Self-introduce-on-join (issue #536). Given one integration's fresh channel
   * snapshot, detect GENUINE new joins against durable state and, for an opted-in
   * agent, dispatch a one-shot headless intro turn per newly-joined channel — the
   * agent introduces itself to the peers already there via `messageAgent`.
   *
   * Storm-safe: the FIRST snapshot per integration (and any batch larger than
   * `INTRO_MAX_BURST`) is adopted as the silent baseline, so a daemon restart /
   * socket reconnect that re-lists every channel never fires intros. State is
   * marked BEFORE dispatch, so a failed turn is simply skipped (never retried in a
   * loop). Not opted in ⇒ no seeding either, so enabling it later baselines cleanly.
   * An assistant-mode agent's genuine join takes a getting-to-know task instead where one will run (assistant-mode.md §5.13).
   */
  async maybeIntroduceOnJoin(
    platform: string,
    integrationId: string,
    channels: { id: string }[],
    joined?: JoinedChannel
  ): Promise<void> {
    const agent = [...this.host.agents().values()].find((a) => a.integrations.some((i) => i.id === integrationId))
    if (!agent || (!agent.introduceOnJoin && !assistantModeOn(agent))) return
    const store = this.host.store()
    const plan = planChannelIntros(
      {
        seeded: await store.isChannelIntroSeeded(integrationId),
        introduced: await store.channelIntroSet(agent.id, platform)
      },
      channels.map((c) => c.id)
    )
    const now = this.host.clock().now()
    for (const ch of plan.adoptSilently) await store.markChannelIntro(agent.id, platform, ch, null)
    if (plan.markSeeded) await store.markChannelIntroSeeded(integrationId, now)
    for (const ch of plan.introduce) {
      await store.markChannelIntro(agent.id, platform, ch, now)
      // A getting-to-know task's own introduction replaces this one where it will run.
      const inviter = joined?.channel === ch ? joined.inviter : undefined
      if (await this.host.gettingToKnowOnJoin(agent.id, integrationId, ch, inviter).catch(() => false)) continue
      if (!agent.introduceOnJoin) continue
      this.log.info(`intro: agent "${agent.id}" self-introducing in channel ${ch}`)
      const traceId = randomUUID()
      const msg = buildIntroMessage(agent.id, platform, ch, traceId)
      // This turn wakes its peers headless with no origin (§5.3); `introChannel` pins its `listAgents` to the joined channel in code.
      const callMeta: CallMeta = {
        callFrom: agent.id,
        hopCount: 0,
        deliveryId: traceId,
        deliverHeadless: true,
        introChannel: ch
      }
      void this.host
        .dispatch(agent.id, msg, integrationId, callMeta)
        .catch((err) => this.log.warn(`intro: dispatch failed for agent "${agent.id}" in ${ch}: ${formatErr(err)}`))
    }
  }

  /**
   * Background retry loop for a Slack connection that failed at initial startup.
   * Creates a fresh SlackConnection (the old one is in an unknown state) and, on
   * success, wires it into the bindings and the pool so the agent can begin
   * processing messages. On failure, schedules another retry at a slow, fixed
   * interval — never gives up, so a temporary network outage self-heals without
   * manual daemon restart.
   */
  startSlackRetry(appToken: string): void {
    if (this.slackRetryRuns.has(appToken)) return
    const group = consolidate(this.host.transportAgents()).get(appToken)
    if (!group) return
    const run = this.retrySlackConnection(appToken)
      .catch((err) => this.log.error(`slack: retry loop error: ${formatErr(err)}`))
      .finally(() => {
        if (this.slackRetryRuns.get(appToken)?.promise === run) this.slackRetryRuns.delete(appToken)
      })
    this.slackRetryRuns.set(appToken, { botToken: group.botToken, promise: run })
  }

  private async retrySlackConnection(appToken: string): Promise<void> {
    if (this.host.draining()) return
    // Never reuse a captured integration roster: an agent may have detached (or a
    // token may have moved) during the 60s backoff. Resolve the current group now.
    const group = consolidate(this.host.transportAgents()).get(appToken)
    if (!group) {
      this.slackRetryTimers.delete(appToken)
      return
    }
    // A file-watch reconcile (reconcileSlackConnections) may have opened this
    // appToken's socket while the retry timer was pending. Opening another here would
    // leave two live Socket Mode connections for one app (a wasted per-app connection
    // slot). The live socket is authoritative — drop the timer and bail.
    if (this.slackPool.find(slackSocketKey(group)) !== undefined) {
      this.slackRetryTimers.delete(group.appToken)
      return
    }
    this.log.info(
      `slack: background retry for appToken (${group.integrations.length} integration(s): ${group.integrations.map((i) => i.agentId).join(', ')})…`
    )
    // The thunk captures the NEW `conn` ref so the name resolver / onInbound use the
    // successfully-retried connection, not a stale one from an earlier attempt.
    const conn: SlackConnection = new SlackConnection(
      {
        group,
        now: () => this.host.clock().now(),
        channelInfos: this.sharedChannelInfos(),
        ...this.slackSocketDeps(() => conn, group)
      },
      this.host.slackAppFactory()
    )
    try {
      await conn.start()
      // The roster may have changed while start() was in flight. Never publish a
      // socket or captured integration list from before a detach/token handoff.
      const currentGroup = consolidate(this.host.transportAgents()).get(appToken)
      if (this.host.draining() || !currentGroup || currentGroup.botToken !== group.botToken) {
        await conn.stop().catch(() => {})
        this.slackRetryTimers.delete(appToken)
        return
      }
      this.log.info(`slack: background retry succeeded — connected as bot user ${conn.botUserId}`)
      this.slackRetryTimers.delete(group.appToken)
      this.publishSlackSocket(conn, currentGroup.integrations)
      void this.host.refreshChannels(conn)
    } catch (err) {
      // Release the half-open connection before discarding it so a failure during
      // app.start() doesn't leak a live reconnecting Bolt client each iteration.
      await conn.stop().catch(() => {})
      if (this.host.draining() || !consolidate(this.host.transportAgents()).has(appToken)) {
        this.slackRetryTimers.delete(appToken)
        return
      }
      this.log.warn(`slack: background retry failed — scheduling next attempt in 60s: ${formatErr(err)}`)
      const timer = this.host.clock().setTimeout(() => {
        if (this.host.draining()) return
        this.startSlackRetry(appToken)
      }, 60_000)
      this.slackRetryTimers.set(group.appToken, timer)
    }
  }

  /** Cancel every pending startup-retry timer. Called early in daemon stop, before
   *  the turn drain, so no new socket can be opened while shutdown proceeds. */
  cancelRetryTimers(): void {
    for (const t of this.slackRetryTimers.values()) this.host.clock().clearTimeout(t)
    this.slackRetryTimers.clear()
    for (const t of this.weComRedialTimers.values()) this.host.clock().clearTimeout(t)
    this.weComRedialTimers.clear()
    for (const t of this.mattermostRetryTimers.values()) this.host.clock().clearTimeout(t)
    this.mattermostRetryTimers.clear()
    this.revocations.stop()
  }

  /** Join any retry attempt still inside `conn.start()`, then stop every pooled
   *  connection. Called late in daemon stop, once every turn has settled; failures
   *  are collected rather than thrown so one bad client cannot abort teardown. */
  async dispose(): Promise<unknown[]> {
    const errors: unknown[] = []
    for (const run of [...this.slackRetryRuns.values()]) await Promise.resolve(run.promise).catch((e) => errors.push(e))
    for (const pool of this.pools())
      for (const c of pool.all()) await Promise.resolve(c.stop()).catch((e) => errors.push(e))
    return errors
  }
}
