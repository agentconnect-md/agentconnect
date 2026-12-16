/**
 * The daemon-side COMMAND EXECUTION layer: everything that happens AFTER
 * `parseCommand` recognizes an in-conversation control command (`!stop` `!cancel`
 * `!resume` `!queue` `/status` `/fast` `/models` `/effort` `/permission`), plus the
 * other chat-side session controls that share its cores — the Slack status-bar
 * interaction, the Discord select card, the Telegram callback tap, and the by-key
 * model / effort / permission / fast / output setters the webchat frames drive.
 *
 * The parser stays in `./commands.js` and the select projections in
 * `./select-projection.js`; this module is the stateful half that pairs with them.
 * It owns no daemon state — every read and every single-point write goes through
 * {@link CommandHost} — and the Daemon keeps thin same-name delegates for the
 * ingress paths (and the tests) that already call these by name.
 */
import type { HostKey } from '../acp/host-key.js'
import type { AcpHost } from '../acp/acp-host.js'
import { applySelect, selectCardText, selectDisplay, selectLabel, selectOptions } from './select-projection.js'
import type { SelectSetters } from './select-projection.js'
import type { AgentCommand } from './commands.js'
import type { Logger } from '../log.js'
import type { LoadedAgent } from '../agents/load-agents.js'
import type { NormalizedMessage } from '../messages/normalized.js'
import { routeRules, type RouteVia } from '../router/routing-table.js'
import { conversationAdmitted, integrationRouting, type RoutingRule } from '../router/routing-rule.js'
import { sessionKey, transcriptChannelKey, type LocalStore, type SessionRecord } from '../store/local-store.js'
import { chatSessionKey } from '../session/chat-application.js'
import type { WebchatNewSessionOutcome } from '@agentconnect.md/protocol'
import {
  appendCoordinateTs,
  isAppendCoordinate,
  isCoordinatorCoordinate,
  type ConversationCoordinateKind
} from '../session/append-coordinate.js'
import { transcriptCoords } from '../session/session-manager.js'
import { atThreadlessRoot, platformMessageIdOf, threadlessRoom } from '../auto-session/coordinator-turns.js'
import {
  CommandChromeRegistry,
  type CommandChromeContext,
  type CommandChromeSurface,
  type SelectKind
} from '../platforms/command-chrome.js'
import { loopGuardScopesFor } from '../platforms/loop-guard.js'
import { loopGuardScope, loopGuardScopeFromCoords } from '../daemon/loop-guard-scope.js'
import type { PlatformConnection } from '../platforms/connection-reconciler.js'
import { parseTelegramSelect, telegramSelectButtons } from '../platforms/telegram/command-chrome.js'
import type { TelegramCallback, TelegramConnection } from '../telegram/connection.js'
import { TELEGRAM_CALLBACK_ANSWER_LIMIT } from '../telegram/render.js'
import type { ChatRefusal, InteractionActor } from '../platforms/contract.js'
import type { StatusBarInfo } from '../slack/render.js'
import { buildDiscordSelectComponents, type DiscordComponents } from '../discord/render.js'
import { MAX_QUEUED_PER_SESSION } from '../daemon/constants.js'
import {
  CHAT_LINK_HINT,
  chatAccessRefusalText,
  chatRestricted,
  chatSettingsAllowed,
  settingsChangeVerdict,
  settingsRefusalText,
  type ChatActorVerdict,
  type ChatSurface
} from '../agents/chat-actions.js'
import {
  pendingTurnKey,
  QueueFullError,
  type Pending,
  type QueueEntry,
  type TurnInterruptReason
} from '../daemon/turn-types.js'

/** Exactly what command execution touches on the Daemon — reads plus single-point writes. */
export interface CommandHost {
  log(): Logger
  store(): LocalStore
  /** The served agent roster; commands read integrations, admission and chat authority off it. */
  agents(): ReadonlyMap<string, LoadedAgent>
  /** Live turns keyed by (agentId, acpSessionId) — read for the status bar and loop-guard state. */
  pending(): ReadonlyMap<string, Pending>
  /** Session keys a turn currently owns, and the per-key queue behind them. */
  inflight(): ReadonlySet<string>
  serialQueue(): ReadonlyMap<string, QueueEntry[]>
  /** The gate's currently admitted entry per session key — a cold turn owns its key here. */
  activeGateEntries(): ReadonlyMap<string, QueueEntry>
  /** The §7.4 per-platform command presentation surfaces (reply / status / select card). */
  commandChrome(): CommandChromeRegistry<NormalizedMessage, StatusBarInfo>
  /** True when this session runs on its own credential host rather than the shared static one. */
  hasModelSessionHost(key: string): boolean
  modelCrossesHostProvider(key: string, agentId: string, model: string): boolean
  /** The live host of a logical session, whatever kind of host serves it. */
  hostForSession(agentId: string, sessionKey: string): AcpHost | undefined
  /** The owner key a session's pending/lease entries are filed under. */
  sessionOwnerKey(agentId: string, sessionKey: string): HostKey
  statusInfoFrom(agentId: string, sessionKey: string, acpSessionId?: string): Promise<StatusBarInfo>
  emitStatusBar(p: Pending): Promise<void>
  refreshIdleStatusBar(rec: SessionRecord): Promise<void>
  interruptTurn(
    agentId: string,
    key: string,
    reason: TurnInterruptReason,
    acpSessionId?: string,
    opts?: { actor?: InteractionActor; preserveQueued?: boolean }
  ): Promise<void>
  /** `!queue` admission through the unified per-sessionKey gate — it decides run-now vs enqueue; `admission` makes the write required and reports it. */
  dispatchQueueCommand(
    agentId: string,
    msg: NormalizedMessage,
    integrationId: string,
    admission?: QueueAdmission
  ): Promise<void>
  replyConnFor(agentId: string, integrationId?: string): PlatformConnection | undefined
  /** Takes the session's OUTWARD id (session-concept.md §1.1), which {@link outwardSessionId} resolves. */
  sessionLink(sessionId: string, source?: string): string
  /** The agent's console page, where an Agent editor changes its runtime settings. */
  agentLink(agentId: string): string
  outwardSessionId(agentId: string, acpSessionId: string): Promise<string | undefined>
  sessionLinkSource(platform: string, integrationId?: string): string | undefined
  /** Thread affinity for the routing ladder a command reuses. */
  threadOwner(channel: string, thread: string, transportScope?: string | null): Promise<string | null>
  /** Cancel the agent's pending By decision verdicts in the message's conversation; returns how many. */
  cancelDecisionVerdicts?(agentId: string, msg: NormalizedMessage, kind: 'stop' | 'cancel'): Promise<number>
  /** The session coordinate a target keys on, when it is not the delivery thread
   *  (channel-session-mode.md §3.1). Undefined ⇒ the session belongs to the thread. */
  sessionCoordinateFor(
    agentId: string,
    integrationId: string | undefined,
    msg: NormalizedMessage,
    opts?: { mint?: boolean }
  ): Promise<string | undefined>
  /** The session of the task holding the message's room keyed as one thread, which a command there acts on (auto-session-mode.md §6.8, §8). */
  heldRoomSession?(agentId: string, msg: NormalizedMessage): Promise<{ channel: string; thread: string } | undefined>
  /** Whether this conversation's root is one session for this target (append, or `auto`'s coordinator), read from the mode alone. */
  conversationAppends(agentId: string, integrationId: string | undefined, msg: NormalizedMessage): boolean
  /** The one session a conversation's root keys on for this target: its append session, its coordinator under `auto`, or none. */
  rootCoordinateKind(
    agentId: string,
    integrationId: string | undefined,
    at: Pick<NormalizedMessage, 'channel'> & Partial<Pick<NormalizedMessage, 'isDm' | 'isGroupDm'>>
  ): ConversationCoordinateKind | undefined
  /** A coordinator's `!new` hands its threaded tasks to the session that succeeds it (auto-session-mode.md §8). */
  adoptCoordinatorTasks(agentId: string, fromKey: string, toKey: string): Promise<void>
  mergedRulesForSource(srcIntegrationIds?: readonly string[]): RoutingRule[]
  transportScopeForIntegrationIds(integrationIds?: readonly string[]): string | undefined
  integrationBelongsToSource(integrationId: string, srcIntegrationIds?: readonly string[]): boolean
  /** The integrations one live platform connection is bound to (a Telegram callback's source). */
  srcIntegrationIds(conn: unknown): string[]
  /** `!resume` re-arms this member's own loop-scope enforcement. */
  clearEnforcedLoopScope(scope: string): void
  /** Whether people in a conversation may change settings there ("What people can do in chat"); an unknown one is closed. */
  chatSurface(
    agentId: string,
    integrationId: string | undefined,
    channel: string,
    externallyShared?: boolean
  ): ChatSurface
  /** The same for a session's own conversation. */
  sessionChatSurfaceOpen(rec: SessionRecord): boolean
  /** Whether this person may act in chat past the level and the conversation; fails closed where permissions are synced. */
  chatActor(
    agentId: string,
    integrationId: string | undefined,
    actor: InteractionActor | undefined
  ): Promise<ChatActorVerdict>
  /** The same for a session's own conversation. */
  sessionChatActor(rec: SessionRecord, actor: InteractionActor | undefined): Promise<ChatActorVerdict>
  /** Whether a person's chat message may reach the agent under its chat access, answering a refused one that addressed it (resource-visibility.md §14.11). */
  chatAccessAdmits(agentId: string, integrationId: string, msg: NormalizedMessage): true | Promise<boolean>
  /** Whether this person may talk to an agent that answers only people with access: either role (§14.12). */
  chatAccessActor(
    agentId: string,
    integrationId: string | undefined,
    actor: InteractionActor | undefined
  ): Promise<ChatActorVerdict>
  /** The same for a session's own conversation. */
  sessionChatAccessActor(rec: SessionRecord, actor: InteractionActor | undefined): Promise<ChatActorVerdict>
}

/** What a handled command did: a durable effect completed before returning, a reply or refusal with nothing durable to prove, or a `!queue` whose admission the caller awaits. */
export type CommandEffect = 'applied' | 'consumed' | 'admitting'

/** How a caller that acks from admission follows a `!queue` dispatch: the receipt that makes a redelivery a duplicate, and the admission it acks from. */
export interface QueueAdmission {
  receiptId?: (payload: NormalizedMessage) => string
  onAdmission: (result: {
    accepted: boolean
    reason?: string
    duplicate?: boolean
    steered?: boolean
  }) => void | Promise<void>
  /** The dispatch promise, so a dispatch that ends before admission still settles the caller. */
  onDispatched?: (turn: Promise<unknown>) => void
}

/** What a coordinator's `!new` says of its tasks where the room has no threads (auto-session-mode.md §6.10). */
export const THREADLESS_NEW_TASKS_NOTE =
  'Tasks keep working, and the messages here that continue them still reach them.'

/** What a coordinator's `!stop` says of its tasks where the room has no threads, which no command here can stop (§6.10). */
export const THREADLESS_STOP_TASKS_NOTE =
  'Tasks keep working — this command doesn’t stop tasks. Ask me to stop one, or open it in the console and use Stop there.'

/** A coordinator's queue holds other people's messages, not follow-ups of the stopped turn, so they are still decided (auto-session-mode.md §4.3). */
function keepsCoordinatorQueue(thread: string): { preserveQueued?: true } {
  return isCoordinatorCoordinate(thread) ? { preserveQueued: true } : {}
}

/** The human behind a chat command, in the shape a click reports: with the cross-app id a synced platform matches by. */
export function senderActor(msg: Pick<NormalizedMessage, 'sender'>): InteractionActor {
  const name = msg.sender.name?.trim()
  const memberId = msg.sender.memberId
  return {
    userId: msg.sender.id,
    isBot: msg.sender.isBot,
    ...(name ? { name } : {}),
    ...(memberId ? { memberId } : {})
  }
}

interface CommandContext {
  msg: NormalizedMessage
  target: { agentId: string; integrationId: string; via: RouteVia }
  conn: PlatformConnection | undefined
  chrome: CommandChromeSurface<NormalizedMessage, StatusBarInfo>
  chromeCtx: CommandChromeContext
  /** Post a short control reply on the platform's own command-chrome surface. */
  reply: (text: string) => void
  /** The session the command ACTS on — key/thread follow the resolved session, not the reply anchor. */
  key: string
  thread: string
  /** The session's channel where a task holding the command's room keys it elsewhere (auto-session-mode.md §6.8). */
  sessionChannel?: string
  /** Where the reply lands — the command message's own thread, kept separate from `thread`. */
  replyThread: string
  /** The key the command was TYPED at, before the latest-session fallback may retarget it.
   *  A control that destroys state checks this: acting on a thread the user is not in gives
   *  the people working there no notice, because the reply goes to `replyThread`. */
  typedKey: string
  rec: SessionRecord | undefined
  acpSessionId: string | undefined
  /** A turn currently owns this logical session key (gate-owned or queued), per §6.9 #390. */
  inflight: boolean
  /** Set by a caller that acks `!queue` from its durable admission. */
  queueAdmission?: QueueAdmission
}

/** One registry entry: the handler plus the shared guards dispatch applies before it. */
interface CommandEntry<K extends AgentCommand['kind']> {
  /** Kinds that write runtime settings and so need the Agent-level chat-changes permission. */
  readonly runtimeChange?: boolean
  readonly run: (command: Extract<AgentCommand, { kind: K }>, ctx: CommandContext) => Promise<CommandEffect>
}

type CommandRegistry = { readonly [K in AgentCommand['kind']]: CommandEntry<K> }

export class CommandHandlers {
  constructor(private readonly host: CommandHost) {}

  /**
   * Record who drove one chat-side session action. The platform interaction is the only
   * place the acting user exists — the session key alone says what changed, never by whom —
   * so it is logged at every funnel point. `unknown` when an ingress could not report an
   * actor (today: relay-forwarded Slack actions, whose frame carries no user).
   */
  logSessionAction(verb: string, sessionKey: string, actor?: InteractionActor): void {
    const who = actor ? `${actor.userId}${actor.isBot ? ' (bot)' : ''}` : 'unknown'
    this.host.log().info(`session ${sessionKey}: "${verb}" by ${who}`)
  }

  /** Resolve a session only while its Agent permits chat-side runtime changes and its conversation is open to them. */
  async chatRuntimeSession(key: string) {
    const rec = await this.host.store().getSession(key)
    return rec && chatSettingsAllowed(this.host.agents().get(rec.agentId)) && this.host.sessionChatSurfaceOpen(rec)
      ? rec
      : undefined
  }

  // Persist the session model override, apply it to a warm runtime, and refresh its controls.
  async setModelByKey(key: string, model: string): Promise<boolean> {
    const rec = await this.chatRuntimeSession(key)
    if (!rec) return false
    const crossProvider = this.host.modelCrossesHostProvider(key, rec.agentId, model)
    // The shared static-credential host has no per-session restart to pick a new binding up,
    // so a cross-provider pick there could never be credentialed — refuse it outright rather
    // than storing an override that can only ever fail.
    if (crossProvider && !this.host.hasModelSessionHost(key)) {
      this.host.log().warn(`session ${key}: cross-provider model switch rejected — the static credential host is bound`)
      return false
    }
    await this.host.store().setModelOverride(key, model)
    this.host.log().info(`session ${key} model override → "${model}"`)
    // A running credential host keeps the provider it started with; the sticky override is
    // what the next start reads, so the switch lands there instead of live.
    if (crossProvider) {
      this.host.log().info(`session ${key}: provider change applies when its credential host next starts`)
      await this.refreshStatusBarForKey(key)
      return true
    }
    const acpSessionId = rec.acpSessionId
    const host = acpSessionId ? this.host.hostForSession(rec.agentId, rec.key) : undefined
    if (!acpSessionId || !host?.hasSession(acpSessionId)) {
      await this.refreshStatusBarForKey(key)
      return true
    }
    void host
      .setSessionModel(acpSessionId, model)
      .then(async (applied) => {
        if (applied) await this.refreshStatusBarForKey(key)
      })
      .catch((err) => this.host.log().warn(`set-model failed: ${(err as Error).message}`))
    return true
  }

  /** Cancel the in-flight turn for a local session key — the `!cancel` core (interrupt,
   *  NO mute) shared by Slack's native Stop and webchat's cancel frame. No-op if nothing
   *  is running. */
  async cancelSessionByKey(key: string, actor?: InteractionActor): Promise<boolean> {
    const target = await this.cancelTarget(key)
    if (!target) return false
    await this.host.interruptTurn(target.agentId, key, 'cancel', target.rec?.acpSessionId ?? undefined, {
      ...(actor ? { actor } : {})
    })
    return true // reports whether a turn was actually interrupted (nothing else reads it)
  }

  /** What a cancel of `key` would interrupt: nothing unless a turn owns the key (§6.9 #390), else its owner by the stored row, the live gate entry or the queue head. */
  private async cancelTarget(
    key: string
  ): Promise<{ agentId: string; rec?: SessionRecord; entry?: QueueEntry } | undefined> {
    const rec = await this.host.store().getSession(key)
    if (!this.host.inflight().has(key)) return undefined
    // A cold head owns the key from the gate alone: no row yet, and not queued behind itself.
    const entry = this.host.activeGateEntries().get(key) ?? this.host.serialQueue().get(key)?.[0]
    const agentId = rec?.agentId ?? entry?.agentId
    if (!agentId) return undefined
    return { agentId, ...(rec ? { rec } : {}), ...(entry ? { entry } : {}) }
  }

  /** Switch a session's reasoning effort by its local key — the effort counterpart of
   *  {@link setModelByKey}. Records the sticky override and, if the ACP session is warm,
   *  applies it live via the `thought_level` select. `ultracode` can't ride the select
   *  (setSessionEffort returns false); it's honored via session `_meta` when the session
   *  is next (re)created or resumed, and the override still shows on the bar meanwhile. */
  async setEffortByKey(key: string, effort: string): Promise<boolean> {
    const rec = await this.chatRuntimeSession(key)
    if (!rec) return false
    await this.host.store().setEffortOverride(key, effort)
    this.host.log().info(`session ${key} effort override → "${effort}"`)
    const acpSessionId = rec.acpSessionId
    const host = acpSessionId ? this.host.hostForSession(rec.agentId, rec.key) : undefined
    if (!acpSessionId || !host?.hasSession(acpSessionId)) {
      await this.refreshStatusBarForKey(key)
      return true
    }
    void host
      .setSessionEffort(acpSessionId, effort)
      .then(() => this.refreshStatusBarForKey(key))
      .catch((err) => this.host.log().warn(`set-effort failed: ${(err as Error).message}`))
    return true
  }

  /** Every chat-side permission-mode change funnels through the same Agent-level
   * guard before a sticky override can be written, including stale callbacks and
   * relay frames. */
  async setPermissionModeByKey(key: string, permissionMode: string): Promise<boolean> {
    const rec = await this.chatRuntimeSession(key)
    if (!rec) return false
    await this.host.store().setPermissionModeOverride(key, permissionMode)
    this.host.log().info(`session ${key} permission mode override → "${permissionMode}"`)
    const acpSessionId = rec.acpSessionId
    const host = acpSessionId ? this.host.hostForSession(rec.agentId, rec.key) : undefined
    if (!acpSessionId || !host?.hasSession(acpSessionId)) {
      await this.refreshStatusBarForKey(key)
      return true
    }
    void host
      .setSessionPermissionMode(acpSessionId, permissionMode)
      .then(() => this.refreshStatusBarForKey(key))
      .catch((err) => this.host.log().warn(`set-permission-mode failed: ${(err as Error).message}`))
    return true
  }

  /** Toggle a session's fast mode by its local key — the fast-mode counterpart of
   *  {@link setModelByKey}. Records the sticky override and applies it live when the
   *  current model offers a fast toggle. */
  async setFastByKey(key: string, fastMode: boolean): Promise<boolean> {
    const rec = await this.chatRuntimeSession(key)
    if (!rec) return false
    await this.host.store().setFastModeOverride(key, fastMode)
    this.host.log().info(`session ${key} fast-mode override → ${fastMode}`)
    const acpSessionId = rec.acpSessionId
    const host = acpSessionId ? this.host.hostForSession(rec.agentId, rec.key) : undefined
    if (!acpSessionId || !host?.hasSession(acpSessionId)) {
      await this.refreshStatusBarForKey(key)
      return true
    }
    void host
      .setSessionFastMode(acpSessionId, fastMode)
      .then(() => this.refreshStatusBarForKey(key))
      .catch((err) => this.host.log().warn(`set-fast failed: ${(err as Error).message}`))
    return true
  }

  // Refresh active turn chrome or the platform's persistent controls after a settings change.
  async refreshStatusBarForKey(key: string): Promise<void> {
    const rec = await this.host.store().getSession(key)
    const p = rec?.acpSessionId
      ? this.host.pending().get(pendingTurnKey(this.host.sessionOwnerKey(rec.agentId, rec.key), rec.acpSessionId))
      : undefined
    if (p) await this.host.emitStatusBar(p)
    else if (rec)
      await this.host
        .refreshIdleStatusBar(rec)
        .catch((err) => this.host.log().warn(`session controls refresh failed: ${(err as Error).message}`))
  }

  /** Set a session's Slack output verbosity by its local key. Purely daemon-side (no ACP):
   *  the next turn's OutputConverger reads this override, so an in-flight turn keeps its
   *  current verbosity and the change takes effect from the next turn. */
  async setOutputModeByKey(key: string, mode: 'none' | 'minimal' | 'low' | 'medium' | 'high'): Promise<boolean> {
    if (!(await this.host.store().getSession(key))) return false
    await this.host.store().setOutputModeOverride(key, mode)
    this.host.log().info(`session ${key} output-mode override → "${mode}"`)
    await this.refreshStatusBarForKey(key)
    return true // reports whether the override was recorded (nothing else reads it)
  }
  /** Route a status-bar or controls-modal action to the key-based cores; a refused settings change returns what only its actor is told. */
  async handleStatusAction(a: {
    kind: 'set-model' | 'set-effort' | 'set-permission-mode' | 'set-fast' | 'set-output' | 'cancel'
    sessionKey: string
    actor?: InteractionActor
    /** A platform lifecycle event (an archived channel) rather than a person: its cancel is no one's to refuse. */
    lifecycle?: true
    model?: string
    effort?: string
    permissionMode?: string
    fastMode?: boolean
    outputMode?: 'none' | 'minimal' | 'low' | 'medium' | 'high'
  }): Promise<ChatRefusal | undefined> {
    // Who acted is recorded here, where every ingress funnels, and only for a change that applied.
    let applied = false
    // A bot never changes a setting; cancelling follows the stop rule instead.
    if (a.kind !== 'cancel' && a.actor?.isBot) return undefined
    const runtimeSetting = a.kind !== 'cancel' && a.kind !== 'set-output'
    const refusal = runtimeSetting
      ? await this.runtimeSettingsRefusal(a.sessionKey, a.actor)
      : !(a.lifecycle && a.kind === 'cancel') && [...this.host.agents().values()].some(chatRestricted)
        ? await this.chatAccessRefusal(a.sessionKey, a.actor, a.kind === 'cancel')
        : undefined
    if (refusal) return refusal
    if (a.kind === 'cancel') applied = await this.cancelSessionByKey(a.sessionKey, a.actor)
    else if (a.kind === 'set-model') {
      if (a.model) applied = await this.setModelByKey(a.sessionKey, a.model)
    } else if (a.kind === 'set-effort') {
      if (a.effort) applied = await this.setEffortByKey(a.sessionKey, a.effort)
    } else if (a.kind === 'set-permission-mode') {
      if (a.permissionMode) applied = await this.setPermissionModeByKey(a.sessionKey, a.permissionMode)
    } else if (a.kind === 'set-fast') {
      if (a.fastMode !== undefined) applied = await this.setFastByKey(a.sessionKey, a.fastMode)
    } else if (a.kind === 'set-output') {
      if (a.outputMode) applied = await this.setOutputModeByKey(a.sessionKey, a.outputMode)
    }
    if (applied) this.logSessionAction(a.kind, a.sessionKey, a.actor)
    return undefined
  }

  /** What only the person behind a refused runtime-settings change is told, within `limit` characters; undefined when this conversation takes it from them. */
  private async runtimeSettingsRefusal(
    key: string,
    actor: InteractionActor | undefined,
    limit?: number
  ): Promise<ChatRefusal | undefined> {
    const rec = await this.host.store().getSession(key)
    if (!rec) return undefined
    const open = await this.chatRuntimeSession(key)
    const verdict = open ? await this.host.sessionChatActor(open, actor) : undefined
    if (verdict === 'allowed') return undefined
    return {
      text: settingsRefusalText(this.host.agentLink(rec.agentId), verdict, limit),
      channel: rec.channel,
      thread: rec.thread
    }
  }

  /** What only the person behind a refused stop or output change is told where the agent answers only people with access (§14.11); undefined when it takes it from them. */
  private async chatAccessRefusal(
    key: string,
    actor: InteractionActor | undefined,
    cancel: boolean
  ): Promise<ChatRefusal | undefined> {
    // A cancel is judged on what it would interrupt, a turn still starting included; other actions need the row.
    const target = cancel ? await this.cancelTarget(key) : undefined
    const rec = cancel ? target?.rec : await this.host.store().getSession(key)
    const agentId = target?.agentId ?? rec?.agentId
    if (!agentId || !chatRestricted(this.host.agents().get(agentId))) return undefined
    const entry = target?.entry
    const verdict = actor?.isBot
      ? 'not-editor'
      : rec
        ? await this.host.sessionChatAccessActor(rec, actor)
        : await this.host.chatAccessActor(agentId, entry?.integrationId, actor)
    if (verdict === 'allowed') return undefined
    const text = chatAccessRefusalText(verdict)
    if (rec) return { text, channel: rec.channel, thread: rec.thread }
    return { text, channel: entry?.msg.channel ?? '', ...(entry?.msg.thread ? { thread: entry.msg.thread } : {}) }
  }

  /** A tapped Discord select-card button: the card redrawn on the value in force, a refusal's private `notice`, or undefined to leave it. */
  async handleDiscordSelect(a: {
    kind: SelectKind
    index: number
    sessionKey: string
    actor?: InteractionActor
  }): Promise<{ text: string; components: DiscordComponents } | { notice: string } | undefined> {
    if (a.actor?.isBot) return undefined
    const rec = await this.host.store().getSession(a.sessionKey)
    if (!rec) return undefined
    const refusal = await this.runtimeSettingsRefusal(a.sessionKey, a.actor)
    if (refusal) return { notice: refusal.text }
    const info = await this.host.statusInfoFrom(rec.agentId, a.sessionKey, rec.acpSessionId ?? undefined)
    const { current, options } = selectOptions(a.kind, info)
    const value = options[a.index]
    if (value === undefined) return undefined
    // Recorded only once the choice applied: a refused select changed nothing.
    const applied = await applySelect(a.kind, a.sessionKey, value, this.selectSetters)
    if (applied) this.logSessionAction(`select:${a.kind}`, a.sessionKey, a.actor)
    // A choice that did not apply leaves the card on the value really in force.
    const shown = applied ? value : current
    const components = buildDiscordSelectComponents(a.kind, shown, options)
    if (!components) return undefined
    return { text: selectCardText(a.kind, shown), components }
  }
  async isSessionMuted(key: string): Promise<boolean> {
    return await this.host.store().isSessionMuted(key)
  }

  async setSessionMuted(key: string, muted: boolean): Promise<void> {
    await this.host.store().setSessionMuted(key, muted)
  }

  /**
   * Resolve a command's target from the channel's latest session when the routing ladder
   * couldn't (no mention entity / thread / dm rule matched — e.g. a group `/status@bot`).
   * Picks the agent that owns the most-recent session in the channel and its integration
   * for this platform while preserving the conversation gate that routing would have
   * applied. Null when there's no session, no matching integration, or the conversation
   * is not admitted.
   */
  async resolveCommandTargetFromLatest(
    msg: NormalizedMessage,
    srcIntegrationIds?: readonly string[]
  ): Promise<{ agentId: string; integrationId: string; via: RouteVia } | null> {
    const transportScope = msg.transportScope ?? this.host.transportScopeForIntegrationIds(srcIntegrationIds)
    // Only where the thread coordinate identifies the session (Slack/Discord) does it
    // participate in the lookup; reply-threading platforms mint a fresh thread per
    // command, so their commands resolve through the channel's latest session.
    const thread = this.host.commandChrome().threadIdentifiesSession(msg.platform) ? msg.thread : undefined
    const candidates: Array<{
      agentId: string
      integrationId: string
      updatedAt: number
    }> = []
    for (const [agentId, agent] of this.host.agents()) {
      for (const integration of agent.integrations) {
        if (
          integration.platform !== msg.platform ||
          !this.host.integrationBelongsToSource(integration.id, srcIntegrationIds) ||
          !this.commandSenderAllowed(agentId, integration.id, msg)
        )
          continue
        const latest = await this.host.store().latestSessionForTransport(agentId, msg.channel, transportScope, thread)
        if (latest) candidates.push({ agentId, integrationId: integration.id, updatedAt: latest.updatedAt })
      }
    }
    candidates.sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        a.agentId.localeCompare(b.agentId) ||
        a.integrationId.localeCompare(b.integrationId)
    )
    const latest = candidates[0]
    return latest ? { agentId: latest.agentId, integrationId: latest.integrationId, via: 'thread' } : null
  }

  /** Validate the relay-arbitrated command target against the local agent spec. Shared
   *  bot IMs bypass routeRules' arbitration, but must retain its bot rejection and
   *  conversation admission before executing a control command. */
  resolveExplicitCommandTarget(
    agentId: string,
    integrationId: string,
    msg: NormalizedMessage
  ): { agentId: string; integrationId: string; via: RouteVia } | null {
    if (!this.commandSenderAllowed(agentId, integrationId, msg)) return null
    return { agentId, integrationId, via: 'thread' }
  }

  /** Recovery path for a channel-wide Slack top-level loop latch. The triggering
   *  message itself was rejected, so its warning thread may have no thread owner or
   *  latest session to route a bare `!resume` through. Select only an integration
   *  that admits this conversation, preferring an explicitly mentioned bot. */
  async resolveTopLevelResumeTarget(
    msg: NormalizedMessage,
    srcIntegrationIds?: readonly string[]
  ): Promise<{ agentId: string; integrationId: string; via: RouteVia } | null> {
    const coarseScope = loopGuardScopesFor(msg).coarse
    if (!coarseScope || !(await this.host.store().isLoopGuardOpen(coarseScope))) return null
    const candidates: Array<{
      agentId: string
      integrationId: string
      via: RouteVia
      mentioned: boolean
    }> = []
    for (const [agentId, agent] of this.host.agents()) {
      for (const integration of agent.integrations) {
        // Only reachable when the message's platform has a coarse loop-guard
        // circuit (loopGuardScopesFor), so filtering by the MESSAGE's platform is
        // the platform-neutral statement of the old `!== 'slack'` literal.
        if (
          integration.platform !== msg.platform ||
          !this.host.integrationBelongsToSource(integration.id, srcIntegrationIds) ||
          !this.commandSenderAllowed(agentId, integration.id, msg)
        )
          continue
        const botUserId = integrationRouting(integration).staticBotUserId
        const mentioned = botUserId !== undefined && msg.mentionedBots.includes(botUserId)
        candidates.push({
          agentId,
          integrationId: integration.id,
          via: mentioned ? 'mention' : 'auto',
          mentioned
        })
      }
    }
    candidates.sort(
      (a, b) =>
        Number(b.mentioned) - Number(a.mentioned) ||
        a.agentId.localeCompare(b.agentId) ||
        a.integrationId.localeCompare(b.integrationId)
    )
    return candidates[0] ?? null
  }

  /** Final command admission at the concrete integration. Commands that resolve their
   *  target outside the routing ladder still repeat bot rejection and conversation gating. */
  commandSenderAllowed(agentId: string, integrationId: string, msg: NormalizedMessage): boolean {
    if (msg.sender.isBot) return false
    const integration = this.host
      .agents()
      .get(agentId)
      ?.integrations.find((candidate) => candidate.id === integrationId && candidate.platform === msg.platform)
    if (!integration) return false
    const routing = integrationRouting(integration)
    // Control commands resolve their target OUTSIDE routeRules' scope filter (latest-
    // session fallbacks), so they must repeat the admission check — a channel switched
    // Off, or an Off conversation of a gated integration, takes no commands either.
    return conversationAdmitted(routing, msg.channel)
  }

  /**
   * Handle an in-conversation control command. Resolves the target agent via the
   * same routing ladder as a normal message (so thread affinity and conversation
   * admission apply), then acts on that agent's session in this
   * (channel, thread). `false` when no admitted target took it; otherwise what it did.
   */
  async handleCommand(
    command: AgentCommand,
    msg: NormalizedMessage,
    explicitTarget?: { agentId: string; integrationId: string; via: RouteVia },
    srcIntegrationIds?: readonly string[],
    opts: {
      queueAdmission?: QueueAdmission
      reply?: (text: string) => void
      sessionThread?: string
      /** A console author the control plane already authorized, whom an agent's chat access does not govern. */
      console?: true
    } = {}
  ): Promise<CommandEffect | false> {
    let target: { agentId: string; integrationId: string; via: RouteVia } | null | undefined = explicitTarget
    if (!target) {
      // Prefetched for the ONE thread key `routeRules` can ask about — its own message's.
      const threadOwner = msg.thread ? await this.host.threadOwner(msg.channel, msg.thread, msg.transportScope) : null
      target = routeRules(msg, this.host.mergedRulesForSource(srcIntegrationIds), () => threadOwner)
    }
    if (!target) {
      // Routing found no agent — the common group case: a bare `/status@bot` carries no
      // mention entity, no reply, and its fresh thread has no session. Resolve the agent
      // from the channel's latest session so the command still lands on it (subject to
      // that agent's conversation admission).
      target = await this.resolveCommandTargetFromLatest(msg, srcIntegrationIds)
    }
    if (!target && command.kind === 'resume') target = await this.resolveTopLevelResumeTarget(msg, srcIntegrationIds)
    if (!target) {
      this.host.log().debug(`command: '${command.kind}' in ch=${msg.channel} — no agent resolved, ignoring`)
      return false
    }
    if (!this.commandSenderAllowed(target.agentId, target.integrationId, msg)) {
      this.host.log().warn(`command: '${command.kind}' rejected for unauthorized sender ${msg.sender.id}`)
      return false
    }
    // An agent that answers only people with access takes no command from anyone else (resource-visibility.md §14.11).
    if (!opts.console) {
      const addressed = target.via === 'mention' ? { ...msg, trigger: 'mention' as const } : msg
      const access = this.host.chatAccessAdmits(target.agentId, target.integrationId, addressed)
      if (access !== true && !(await access)) {
        this.host.log().info(`command: '${command.kind}' refused for ${msg.sender.id} (no chat access)`)
        return 'consumed'
      }
    }
    const conn = this.host.replyConnFor(target.agentId, target.integrationId)
    // Where the command was sent — the reply lands here (Slack thread_ts; Telegram
    // replies to the command message via its chrome surface's reply anchor). Kept separate from the session the
    // command ACTS on, resolved just below.
    const replyThread = msg.replyThread ?? msg.thread ?? msg.msgId
    // Resolve the session the command acts on. A command that isn't in a session's own
    // thread — notably ANY bare Telegram command, which keys to its own fresh reply
    // thread — falls back to the agent's latest session in this channel, so /stop
    // /cancel /status /fast /models /effort /permission /queue all operate on it rather
    // than on a phantom empty thread. `thread`/`key` follow the resolved session so a
    // `/queue` dispatch continues it and the sticky overrides land on the right key.
    // In a conversation that appends, the session is not the thread this command was typed
    // in, and deriving the key from the thread would address a session that does not exist —
    // reaching the right one only through the latest-session fallback below, which is luck
    // rather than resolution.
    // `!queue` is a DELIVERY — it dispatches text — so it mints the coordinate like an
    // ordinary message would. Every other command only reads, and must not create the
    // conversation it is asking about. Both then take the same append/`createNew` path.
    const mints = command.kind === 'queue'
    const held = await this.host.heldRoomSession?.(target.agentId, msg)
    // A caller that already verified the session (the console page) names it; the channel's current one may be another.
    const appendCoordinate =
      opts.sessionThread ??
      held?.thread ??
      (await this.host.sessionCoordinateFor(target.agentId, target.integrationId, msg, {
        mint: mints
      }))
    // An append conversation nobody has spoken in yet has no coordinate to read, and the
    // fallback below must still not fire there — its candidates are createNew-era threads.
    // So the MODE is asked directly rather than inferred from the read coming back empty.
    const appendConversation = this.host.conversationAppends(target.agentId, target.integrationId, msg)
    // A threadless room's root key names no session of its own there, so a root with no coordinate yet finds nothing (auto-session-mode.md §6.10).
    const rootKey = appendConversation && atThreadlessRoot(msg) ? platformMessageIdOf(msg) : undefined
    let thread = appendCoordinate ?? rootKey ?? msg.thread ?? msg.msgId
    let key = sessionKey(msg.platform, held?.channel ?? msg.channel, thread, target.agentId, msg.transportScope)
    let rec = await this.host.store().getSession(key)
    // A cold turn owns its logical key before SessionManager persists the session row.
    // Prefer that exact live gate over the channel's latest historical session; otherwise
    // a `!stop` sent in the cold thread can mute/cancel an older thread and leave the
    // actual turn running. Check all gate representations because commands can race the
    // short hand-offs between them.
    // The key this command was TYPED at, before the fallback may retarget it below.
    const typedKey = key
    let directGateActive = this.gateActiveFor(key)
    // The fallback exists for a command typed outside any session's thread. It must not fire
    // once an append coordinate is resolved: the channel's latest session there may be a
    // retired createNew-era thread, and retargeting onto it would act on the wrong session.
    if (!rec && !directGateActive && !isAppendCoordinate(thread) && !appendConversation) {
      const latest = await this.host.store().latestSessionForTransport(target.agentId, msg.channel, msg.transportScope)
      if (latest) {
        rec = latest
        key = latest.key
        thread = latest.thread
        directGateActive = this.gateActiveFor(key)
      }
    }
    const acpSessionId = rec?.acpSessionId
    // §6.9 #390: liveness is observed on the LOGICAL sessionKey gate (a turn currently
    // owns the key), not just the ACP-id-keyed `pending` — so `!cancel`/`!stop`/`!queue`
    // also see a session that is gate-owned or queued (cold session with no ACP id yet).
    const inflight = directGateActive
    // Post a short control reply on the platform's own surface (§7.4 command
    // chrome): Slack threads on `thread_ts`; Telegram replies to the command
    // message (reply-based threading), which is also a non-numeric `tg:`/`dm`
    // thread so it never posts as a forum topic.
    const chrome = this.host.commandChrome().for(msg.platform)
    const chromeCtx = { channel: msg.channel, replyThread, sessionKey: key }
    // A caller that is not the platform conversation (the console) takes the reply itself.
    const reply =
      opts.reply ??
      ((text: string): void => {
        if (!conn) return
        chrome.reply(conn, msg, chromeCtx, text)
      })
    const ctx: CommandContext = {
      msg,
      target,
      conn,
      chrome,
      chromeCtx,
      reply,
      key,
      thread,
      ...(held && held.channel !== msg.channel ? { sessionChannel: held.channel } : {}),
      replyThread,
      typedKey,
      rec,
      acpSessionId: acpSessionId ?? undefined,
      inflight,
      ...(opts.queueAdmission ? { queueAdmission: opts.queueAdmission } : {})
    }

    const entry = this.registry[command.kind]
    // The Agent-level chat-changes guard, applied for every runtime-setting command before its handler runs; a closed conversation takes none.
    if (entry.runtimeChange) {
      const verdict = await settingsChangeVerdict(
        this.host.agents().get(target.agentId),
        this.host.chatSurface(target.agentId, target.integrationId, msg.channel, msg.externallyShared === true),
        async () => await this.host.chatActor(target.agentId, target.integrationId, senderActor(msg))
      )
      if (verdict !== 'allowed') {
        const refused = 'Runtime settings can only be changed by an Agent editor from the Agent page.'
        reply(verdict === 'unlinked' ? `${refused}\n${CHAT_LINK_HINT}` : refused)
        return 'consumed'
      }
    }
    // The entry is the one registered for this exact kind; the union-keyed index can't narrow that.
    return await (entry.run as (c: AgentCommand, x: CommandContext) => Promise<CommandEffect>)(command, ctx)
  }

  /** Per-kind command handlers, plus the shared guards dispatch applies ahead of each. */
  private readonly registry: CommandRegistry = {
    resume: { run: async (_command, ctx) => await this.runResume(ctx) },
    new: { run: async (_command, ctx) => await this.runNew(ctx) },
    stop: { run: async (_command, ctx) => await this.runStop(ctx) },
    cancel: { run: async (_command, ctx) => await this.runCancel(ctx) },
    status: { run: async (_command, ctx) => await this.runStatus(ctx) },
    fast: { runtimeChange: true, run: async (command, ctx) => await this.runFast(command, ctx) },
    model: { runtimeChange: true, run: async (command, ctx) => await this.runSelect(command, ctx) },
    effort: { runtimeChange: true, run: async (command, ctx) => await this.runSelect(command, ctx) },
    permission: { runtimeChange: true, run: async (command, ctx) => await this.runSelect(command, ctx) },
    queue: { run: async (command, ctx) => await this.runQueue(command, ctx) }
  }

  /** `!resume` — reset the latched conversation loop guard and clear a standing thread mute. */
  private async runResume(ctx: CommandContext): Promise<CommandEffect> {
    const { msg, key, thread, replyThread, reply } = ctx
    // Commands sent outside the session thread (notably bare Telegram commands)
    // may have resolved `thread` through latestSession above. Reset the scope the
    // command actually targets, not the fresh command-message thread.
    const directScope =
      thread === replyThread
        ? loopGuardScope(msg)
        : loopGuardScopeFromCoords(msg.platform, msg.channel, thread, msg.isDm, msg.transportScope)
    const topLevelScope = loopGuardScopesFor(msg).coarse
    // A top-level feedback loop posts its warning into the triggering root. A
    // trusted !resume from that warning thread (or elsewhere in the channel)
    // must reset the shared channel circuit, not a never-open per-thread key.
    const scope =
      topLevelScope && (await this.host.store().isLoopGuardOpen(topLevelScope)) ? topLevelScope : directScope
    const stillStopping =
      [...this.host.activeGateEntries().values()].some(
        (entry) => entry.cancelledReason === 'loop protection' && loopGuardScope(entry.msg) === scope
      ) ||
      [...this.host.pending().values()].some((pending) => {
        return pending.outputSuppressed === 'loop protection' && pending.plan.loopGuardScope === scope
      })
    if (stillStopping) {
      reply('Loop protection is still stopping the previous turn. Try `!resume` again in a moment.')
      return 'consumed'
    }
    const wasOpen = await this.host.store().isLoopGuardOpen(scope)
    await this.host.store().resetLoopGuard(scope)
    this.host.clearEnforcedLoopScope(scope)
    const wasMuted = await this.isSessionMuted(key)
    if (wasMuted) await this.setSessionMuted(key, false)
    if (wasOpen || wasMuted) {
      this.host.log().info(`loop guard: explicitly reset ${scope} by ${msg.sender.id}`)
      reply('▶️ Resumed. Loop protection is reset; send a new message to continue.')
      return 'applied'
    }
    reply('Loop protection is not active in this conversation.')
    return 'consumed'
  }

  /** `!stop` — interrupt any in-flight turn AND mute the thread until the agent is @mentioned again. */
  /**
   * `!new` — start over here (channel-session-mode.md §7).
   *
   * The two modes do different things under one gesture because "start over" means
   * different things when a session IS a thread and when it is not. In `append` the
   * conversation rotates onto a fresh coordinate and the retired session keeps everything it
   * had; in `createNew` the thread is not going anywhere, so its session keeps its identity
   * and loses its context.
   */
  private async runNew(ctx: CommandContext): Promise<CommandEffect> {
    const { target, msg, key, thread, typedKey, rec, inflight, reply } = ctx
    if (isAppendCoordinate(thread)) {
      // A running turn finishes on the old coordinate (§7.3); a lost CAS reports the rotation that won (§3.3).
      const next = await this.host
        .store()
        .advanceAppendCoordinate(target.agentId, msg.channel, thread, msg.transportScope)
      const coordinator = isCoordinatorCoordinate(thread)
      if (coordinator && isCoordinatorCoordinate(next) && next !== thread)
        await this.host.adoptCoordinatorTasks(
          target.agentId,
          key,
          sessionKey(msg.platform, msg.channel, next, target.agentId, msg.transportScope)
        )
      this.logSessionAction('new', key, senderActor(msg))
      // Not "the next message": a running turn and anything queued behind it finish on the retired coordinate.
      reply(
        coordinator
          ? threadlessRoom(msg)
            ? `🆕 Started a new session for new messages here. ${THREADLESS_NEW_TASKS_NOTE}`
            : '🆕 Started a new session for new messages here. Tasks keep working in their threads.'
          : '🆕 Started a new session. New messages from here on begin it.'
      )
      return 'applied'
    }
    // BEFORE the in-flight check: a retargeted command would otherwise be told to `!cancel`
    // first, and `!cancel` retargets the same way — so following the instruction would
    // interrupt a turn in a thread the user is not even in.
    //
    // The retarget itself is right for a reversible control like `!stop` and wrong here:
    // `!new` destroys context, and the reply lands on the command's own thread, so the people
    // working in the cleared one would never be told. Make them say it there.
    if (key !== typedKey) {
      reply('Run `!new` in the conversation you want to clear — it only clears the one it is sent in.')
      return 'consumed'
    }
    // Clearing nulls the acpSessionId the running turn is identified by, so it would pull
    // that turn's identity out from under it (§7.3).
    if (inflight) {
      reply('A turn is still running — `!cancel` it first, then `!new`.')
      return 'consumed'
    }
    if (!rec) {
      reply('Nothing to clear here yet — the next message starts a session.')
      return 'consumed'
    }
    // The cursor is "the moment this ran" IN THE PLATFORM'S OWN ID SPACE, derived from the
    // command message exactly as a turn derives its own. A wall-clock stamp is an id the
    // platform never issued, and the replay path discards such a cursor outright
    // (`ordering.coordinate(...) === null` ⇒ catch up from scratch) — which would replay the
    // whole thread and restore precisely what the clear removed.
    // Webchat has no command surface — its transport dispatches straight past the parser —
    // so every message that reaches here carries a platform id.
    const { ts } = transcriptCoords(msg)
    const cleared = await this.host
      .store()
      .clearSessionContext(key, ts, Date.now(), ctx.acpSessionId ?? rec.acpSessionId)
    if (!cleared) {
      // The row went away, or a turn started in the window and minted a different runtime
      // session. Either way this must not report a clear that did not happen.
      reply('A turn started just now — `!cancel` it first, then `!new`.')
      return 'consumed'
    }
    // The pin above covers only the interleaving that CHANGED the runtime id. A turn that
    // started in the same window on an unchanged id has already read the row, and its own
    // end-of-turn write restores what was just cleared — so say so rather than report a
    // success the user will not get. (Closing this properly means running the clear under
    // the session's own gate; §7.2 records that.)
    if (this.gateActiveFor(key)) {
      reply('A turn started while clearing — run `!new` again once it finishes.')
      return 'consumed'
    }
    this.logSessionAction('new', key, senderActor(msg))
    reply(`🆕 Cleared. This ${threadlessRoom(msg) ? 'conversation' : 'thread'} continues with a fresh context.`)
    return 'applied'
  }

  private async runStop(ctx: CommandContext): Promise<CommandEffect> {
    const { target, key, thread, rec, acpSessionId, inflight, reply } = ctx
    // decisions.md §8.3: a stop never waits on Jev, so pending verdicts go first.
    const canceled = (await this.host.cancelDecisionVerdicts?.(target.agentId, ctx.msg, 'stop')) ?? 0
    // Where the conversation appends (§6.3) or its platform keeps no latch, `!stop` only interrupts.
    const mutes = !isAppendCoordinate(thread) && this.host.commandChrome().stopLatchesMute(ctx.msg.platform)
    const coordinator = isCoordinatorCoordinate(thread)
    // A thread stays muted, running turn or not, until someone @mentions the agent there (onInbound clears it).
    if (mutes && (rec || inflight)) await this.setSessionMuted(key, true)
    // A room without threads has no task thread to type `!stop` in (auto-session-mode.md §6.10).
    const roomless = threadlessRoom(ctx.msg)
    const muteNote = mutes
      ? `Muted in this ${roomless ? 'conversation' : 'thread'} — @mention me to resume.`
      : coordinator
        ? roomless
          ? THREADLESS_STOP_TASKS_NOTE
          : 'Tasks keep working; `!stop` in a task’s thread stops that task.'
        : 'This conversation keeps one session, so nothing is muted.'
    if (!inflight) {
      if (canceled > 0) reply(`🛑 Stopped.${rec ? ` ${muteNote}` : ''}`)
      else reply(rec ? `${mutes ? '🔇 ' : ''}Nothing is running. ${muteNote}` : 'Nothing is running to stop.')
      // The mute latch and the cancelled verdicts are the durable effects; with neither, nothing happened.
      return canceled > 0 || (mutes && rec !== undefined) ? 'applied' : 'consumed'
    }
    await this.host.interruptTurn(target.agentId, key, mutes ? 'stop' : 'cancel', acpSessionId ?? undefined, {
      actor: senderActor(ctx.msg),
      ...keepsCoordinatorQueue(thread)
    })
    reply(`🛑 Stopped. ${muteNote}`)
    return 'applied'
  }

  /** `!cancel` — interrupt the in-flight turn without muting the session. */
  private async runCancel(ctx: CommandContext): Promise<CommandEffect> {
    const { target, key, thread, acpSessionId, inflight, reply } = ctx
    const canceled = (await this.host.cancelDecisionVerdicts?.(target.agentId, ctx.msg, 'cancel')) ?? 0
    // No mute, so a follow-up message dispatches normally; idle, it only says so.
    if (!inflight) {
      reply(canceled > 0 ? '🛑 Cancelled.' : 'Nothing is running to cancel.')
      return canceled > 0 ? 'applied' : 'consumed'
    }
    await this.host.interruptTurn(target.agentId, key, 'cancel', acpSessionId ?? undefined, {
      actor: senderActor(ctx.msg),
      ...keepsCoordinatorQueue(thread)
    })
    reply('🛑 Cancelled.')
    return 'applied'
  }

  /** `/status` — reply with the session's model / context / tokens on the platform's own surface. */
  private async runStatus(ctx: CommandContext): Promise<CommandEffect> {
    const { msg, target, conn, chrome, chromeCtx, key, rec, acpSessionId, reply } = ctx
    // `/status` — the on-demand replacement for Telegram's (removed) status bar:
    // reply with the session's model / context / tokens (the latest session in this
    // channel, per the resolution above). No-op note when there's none.
    if (!rec) {
      reply('No active session here yet — send me a message to start one.')
      return 'consumed'
    }
    const info = this.host.statusInfoFrom(target.agentId, key, acpSessionId ?? undefined)
    // The View link goes to the console, which knows this session by its outward id (§1.1).
    const outward = acpSessionId ? await this.host.outwardSessionId(target.agentId, acpSessionId) : undefined
    const link = outward
      ? this.host.sessionLink(outward, this.host.sessionLinkSource(msg.platform, target.integrationId))
      : undefined
    // Presentation is the platform's (§7.4): HTML chrome + View link on Telegram,
    // markdown + a real link button on Discord, plain text + a 🔗 line on Feishu,
    // the compact pipe-linked status line on Slack.
    if (conn) chrome.status(conn, msg, chromeCtx, await info, link)
    // A reply is presentation, not a durable effect: nothing here is promised or replayed.
    return 'consumed'
  }

  /** `/fast on|off` — toggle the session's fast mode. */
  private async runFast(command: Extract<AgentCommand, { kind: 'fast' }>, ctx: CommandContext): Promise<CommandEffect> {
    const { key, rec, reply } = ctx
    // `/fast on|off` — toggle the session's fast mode (the control the status-bar
    // Fast button used to offer). Records the sticky override + applies live if warm.
    if (!rec) {
      reply('No active session here to configure.')
      return 'consumed'
    }
    if (command.enable === null) {
      reply('Usage: `/fast on` or `/fast off`.')
      return 'consumed'
    }
    const applied = await this.setFastByKey(key, command.enable)
    reply(command.enable ? '⚡ Fast mode on.' : '🐢 Fast mode off.')
    return applied ? 'applied' : 'consumed'
  }

  /** `/models` `/effort` `/permission` — list the selectable values or apply the chosen one. */
  private async runSelect(
    command: Extract<AgentCommand, { kind: SelectKind }>,
    ctx: CommandContext
  ): Promise<CommandEffect> {
    const { msg, target, conn, chrome, chromeCtx, key, rec, acpSessionId, reply } = ctx
    // `/models`, `/effort`, `/permission` — on-demand session controls.
    // Telegram status-bar dropdowns. A bare command renders a tappable card on Telegram
    // AND Discord (numbered text list on Slack); an argument selects directly. Records
    // the sticky per-session override + applies it live when the ACP session is warm.
    if (!rec) {
      reply('No active session here to configure.')
      return 'consumed'
    }
    // Platforms with tappable cards render one (§7.4), replied under the command;
    // false falls back to the numbered text list (Slack, or a Discord select over
    // its 25-button ceiling).
    const selectCard = chrome.selectCard?.bind(chrome)
    const renderCard =
      selectCard && conn
        ? (kind: SelectKind, current: string | undefined, options: string[]) =>
            selectCard(conn, msg, chromeCtx, { kind, current, options, header: selectCardText(kind, current) })
        : undefined
    const applied = await this.handleSelectCommand(
      command.kind,
      command.value,
      target.agentId,
      key,
      acpSessionId ?? undefined,
      reply,
      renderCard
    )
    return applied ? 'applied' : 'consumed'
  }

  /** `!queue <text>` — admission through the unified per-sessionKey gate, with the queue ACK wording. */
  private async runQueue(
    command: Extract<AgentCommand, { kind: 'queue' }>,
    ctx: CommandContext
  ): Promise<CommandEffect> {
    const { msg, target, key, thread, sessionChannel, inflight, reply } = ctx
    // queue — now just admission through the UNIFIED per-sessionKey gate (§6.9 #390): the
    // gate itself decides run-now vs enqueue-behind-the-turn; `!queue` only differs in the
    // ACK wording and the queue_full reply. Depth cap + queue-full fast-fail live in the
    // gate (dispatch → QueueFullError), so there is no second FIFO here anymore.
    if (!command.text) {
      reply('Usage: `!queue <message>` — runs when the current turn finishes.')
      return 'consumed'
    }
    // Dispatch/queue into the resolved session (the fallback may have retargeted it from the
    // bare command thread to the channel's latest session). A synthetic coordinate rides
    // `sessionThread`, never `thread`: putting it there would make the reply and the status
    // bar address `append:…` as a platform thread id.
    // The retarget moves only the admission's coordinate: `transcriptCoords(payload).ts` is
    // unchanged, so the admission binds to the step-1 row that still holds `!queue …` as typed.
    // A room a task holds keys on the task's session the same way, and is still where the reply goes.
    const payload: NormalizedMessage =
      isAppendCoordinate(thread) || sessionChannel !== undefined
        ? { ...msg, text: command.text, sessionThread: thread, ...(sessionChannel ? { sessionChannel } : {}) }
        : { ...msg, text: command.text, thread }
    // Reject fast (matching the old depth-cap ACK) before admitting so the user sees the
    // "queue full" note rather than a silent drop; the gate would reject identically.
    if (inflight && (this.host.serialQueue().get(key)?.length ?? 0) >= MAX_QUEUED_PER_SESSION) {
      this.host.log().warn(`command: queue → agent "${target.agentId}" session ${key} full, rejected`)
      reply(`Queue is full (${MAX_QUEUED_PER_SESSION} pending) — wait for the current turn to finish.`)
      return 'consumed'
    }
    void this.host
      .dispatchQueueCommand(target.agentId, payload, target.integrationId, ctx.queueAdmission)
      .catch((err) => {
        if (err instanceof QueueFullError) return // already reported above; race-safe no-op
        this.host.log().error(`queued dispatch failed for agent "${target.agentId}": ${(err as Error).stack ?? err}`)
      })
    if (!inflight) {
      this.host.log().info(`command: queue → agent "${target.agentId}" idle, dispatching now`)
      reply(`▶️ Running now — the session was idle.`)
    } else {
      const depth = this.host.serialQueue().get(key)?.length ?? 0
      this.host.log().info(`command: queue → agent "${target.agentId}" session ${key} (depth ${depth})`)
      reply(`📥 Queued (#${depth}) — will run when the current turn finishes.`)
    }
    // The queued message's admission is what a caller acking from durability waits for.
    return 'admitting'
  }

  /** Sticky-override setters handed to the pure select projections. */
  private readonly selectSetters: SelectSetters = {
    model: async (key, value) => await this.setModelByKey(key, value),
    effort: async (key, value) => await this.setEffortByKey(key, value),
    permission: async (key, value) => await this.setPermissionModeByKey(key, value)
  }

  /**
   * Back the `/models` `/effort` `/permission` commands. A bare command lists the current
   * selectable values — as a tappable inline-keyboard card when `card` is provided
   * (Telegram), else a numbered text list. An argument applies a choice, matched by exact
   * id, unique case-insensitive substring, or 1-based list index. Options come from the
   * live host's config selectors (statusInfoFrom); when the host is cold a given value is
   * accepted optimistically and takes effect on the next turn. True iff a value was applied.
   */
  async handleSelectCommand(
    kind: SelectKind,
    value: string | null,
    agentId: string,
    key: string,
    acpSessionId: string | undefined,
    reply: (text: string) => void,
    renderCard?: (kind: SelectKind, current: string | undefined, options: string[]) => boolean
  ): Promise<boolean> {
    const label = selectLabel(kind)
    const info = this.host.statusInfoFrom(agentId, key, acpSessionId)
    const { current, options } = selectOptions(kind, await info)
    const cmd = kind === 'model' ? 'models' : kind

    const disp = (v: string) => selectDisplay(kind, v)

    if (value === null) {
      if (options.length === 0) {
        reply(
          current
            ? `${label}: ${disp(current)} (no other options offered${kind === 'effort' ? ' — the current model may not support effort' : ''}).`
            : `No ${label.toLowerCase()} options available yet — send me a message first, then try /${cmd} again.`
        )
        return false
      }
      // A tappable card (Telegram / Discord) when available; false ⇒ fall back to text.
      if (renderCard?.(kind, current, options)) return false
      const lines = options.map((o, i) => `${i + 1}. ${disp(o)}${o === current ? '  ✓ (current)' : ''}`)
      reply(`${label} — reply \`/${cmd} <name or number>\`:\n${lines.join('\n')}`)
      return false
    }

    // Resolve the chosen value against the offered options (when we have them). Match
    // the raw value OR its display label, so `/permission full access` resolves too.
    let resolved: string | undefined
    if (options.length === 0) {
      resolved = value.trim() // host cold — accept optimistically, applies next turn
    } else {
      const v = value.trim()
      const idx = Number(v)
      if (Number.isInteger(idx) && idx >= 1 && idx <= options.length) resolved = options[idx - 1]
      else {
        const lc = v.toLowerCase()
        const exact = (o: string) => o.toLowerCase() === lc || disp(o).toLowerCase() === lc
        const partial = (o: string) => o.toLowerCase().includes(lc) || disp(o).toLowerCase().includes(lc)
        resolved = options.find(exact) ?? (options.filter(partial).length === 1 ? options.find(partial) : undefined)
      }
    }
    if (!resolved) {
      reply(
        `Unknown ${label.toLowerCase()} "${value.trim()}".${options.length ? ` Options: ${options.map(disp).join(', ')}` : ''}`
      )
      return false
    }
    if (!(await applySelect(kind, key, resolved, this.selectSetters))) {
      reply('Runtime settings can only be changed by an Agent editor from the Agent page.')
      return false
    }
    reply(
      options.length === 0
        ? `${label} set to ${disp(resolved)} — applies on your next message.`
        : `✅ ${label} set to ${disp(resolved)}.`
    )
    return true
  }

  /**
   * Handle a tapped session-control card button (Telegram inline keyboard). Decodes
   * `<kindCode>:<optionIndex>`, resolves the channel's latest admitted session, applies
   * the picked value, acks the tap, and
   * re-renders the card with the new current marked. Best-effort throughout — a tap
   * must never throw out of the update pump.
   */
  async handleTelegramCallback(cb: TelegramCallback, conn: TelegramConnection): Promise<void> {
    const tap = parseTelegramSelect(cb.data)
    if (!tap) {
      void conn.answerCallback(cb.id)
      return
    }
    const { kind, index: idx } = tap
    const srcIntegrationIds = this.host.srcIntegrationIds(conn)
    const session = await this.commandSessionForLatest(
      cb.channel,
      srcIntegrationIds,
      this.host.transportScopeForIntegrationIds(srcIntegrationIds)
    )
    if (!session) {
      void conn.answerCallback(cb.id, 'No active session here.')
      return
    }
    // Told in the tap's own answer, so it is built to fit an alert rather than cut there.
    const refusal = await this.runtimeSettingsRefusal(
      session.key,
      { userId: cb.userId },
      TELEGRAM_CALLBACK_ANSWER_LIMIT
    )
    if (refusal) {
      // Answered on the tap itself, which only its tapper sees.
      void conn.answerCallback(cb.id, refusal.text, { alert: true })
      return
    }
    const info = await this.host.statusInfoFrom(session.agentId, session.key, session.acpSessionId)
    const { options } = selectOptions(kind, info)
    const value = options[idx]
    if (value === undefined) {
      void conn.answerCallback(cb.id, 'Options changed — reopen the menu.')
      return
    }
    if (!(await applySelect(kind, session.key, value, this.selectSetters))) return
    // Telegram names the tapping user on the callback itself; record only the applied
    // change, matching the other funnels.
    this.logSessionAction(`select:${kind}`, session.key, { userId: cb.userId })
    void conn.answerCallback(cb.id, `${selectLabel(kind)} → ${value}`)
    void conn.editCard(
      cb.channel,
      cb.messageId,
      selectCardText(kind, value),
      telegramSelectButtons(kind, value, options)
    )
  }

  /** The newest addressable session for a platform-scoped interaction (a Telegram
   *  command/callback, a Slack message shortcut): scan the caller's own-platform
   *  integrations, retain conversation routing gates, newest first. The caller is
   *  already platform-specific — it names its platform as data, not as a branch. */
  async latestAdmittedSession(
    platform: string,
    channel: string,
    srcIntegrationIds: readonly string[],
    transportScope?: string,
    thread?: string
  ): Promise<SessionRecord | null> {
    return (await this.admittedSessions(platform, channel, srcIntegrationIds, transportScope, thread))[0] ?? null
  }

  /** A turn currently owns this logical key — the gate's admitted head, or the queue behind
   *  it. True through the cold window too, where no session row exists yet. */
  private gateActiveFor(key: string): boolean {
    return this.host.activeGateEntries().has(key) || (this.host.serialQueue().get(key)?.length ?? 0) > 0
  }

  /** The agents whose own-platform integrations admit this conversation — one entry each,
   *  whichever of its integrations qualified. */
  private admittedAgentIds(platform: string, channel: string, srcIntegrationIds: readonly string[]): string[] {
    const agentIds: string[] = []
    for (const [agentId, agent] of this.host.agents()) {
      for (const integration of agent.integrations) {
        if (integration.platform !== platform || !srcIntegrationIds.includes(integration.id)) continue
        if (!conversationAdmitted(integrationRouting(integration), channel)) continue
        agentIds.push(agentId)
        break
      }
    }
    return agentIds
  }

  /** Every admitted session in the conversation, one per participating agent, newest first. */
  private async admittedSessions(
    platform: string,
    channel: string,
    srcIntegrationIds: readonly string[],
    transportScope?: string,
    thread?: string
  ): Promise<SessionRecord[]> {
    const candidates: SessionRecord[] = []
    for (const agentId of this.admittedAgentIds(platform, channel, srcIntegrationIds)) {
      const session = await this.host.store().latestSessionForTransport(agentId, channel, transportScope, thread)
      if (session) candidates.push(session)
    }
    candidates.sort((a, b) => b.updatedAt - a.updatedAt || a.agentId.localeCompare(b.agentId))
    return candidates
  }

  /** The channel's latest admitted session for a Telegram command/callback. */
  async commandSessionForLatest(
    channel: string,
    srcIntegrationIds: readonly string[],
    transportScope?: string
  ): Promise<{ agentId: string; key: string; acpSessionId?: string } | null> {
    const latest = await this.latestAdmittedSession('telegram', channel, srcIntegrationIds, transportScope)
    return latest ? { agentId: latest.agentId, key: latest.key, acpSessionId: latest.acpSessionId ?? undefined } : null
  }

  /** Resolve a direct Slack message shortcut to the newest addressable session in
   *  that exact bot-scoped conversation, retaining conversation routing gates. */
  async slackShortcutSession(
    shortcut: { channel: string; thread: string },
    srcIntegrationIds: readonly string[]
  ): Promise<string | undefined> {
    const transportScope = this.host.transportScopeForIntegrationIds(srcIntegrationIds)
    return (
      await this.latestAdmittedSession('slack', shortcut.channel, srcIntegrationIds, transportScope, shortcut.thread)
    )?.key
  }

  /** A platform's own "new chat" gesture: rotate each append conversation or coordinator it reaches, as `!new` does; returns how many rotated. */
  async startNewAppendSessions(
    platform: string,
    channel: string,
    srcIntegrationIds: readonly string[],
    actor?: InteractionActor,
    notBefore?: number
  ): Promise<number> {
    const transportScope = this.host.transportScopeForIntegrationIds(srcIntegrationIds)
    let rotated = 0
    for (const [agentId, agent] of this.host.agents()) {
      const integration = agent.integrations.find(
        (candidate) => candidate.platform === platform && srcIntegrationIds.includes(candidate.id)
      )
      if (!integration) continue
      // The gesture names no message, so the channel id alone tells a DM from a room.
      const kind = this.host.rootCoordinateKind(agentId, integration.id, { channel, isDm: false, isGroupDm: false })
      if (kind === undefined || !conversationAdmitted(integrationRouting(integration), channel)) continue
      // An agent that answers only people with access starts a new chat for nobody else (§14.11).
      if (chatRestricted(agent) && (await this.host.chatAccessActor(agentId, integration.id, actor)) !== 'allowed')
        continue
      // Read-only first: a conversation nobody has spoken in has nothing to rotate, and its first message mints anyway.
      const current = await this.host.store().currentAppendCoordinate(agentId, channel, transportScope, kind)
      if (current === undefined) continue
      // A coordinate minted at or after the new conversation began already belongs to it: a replayed event rotates nothing.
      if (notBefore !== undefined && (appendCoordinateTs(current) ?? 0) >= notBefore) continue
      const now = notBefore === undefined ? Date.now() : Math.max(Date.now(), notBefore)
      const next = await this.host.store().advanceAppendCoordinate(agentId, channel, current, transportScope, now)
      const key = sessionKey(platform, channel, current, agentId, transportScope)
      // A new chat resets the coordinator as a root `!new` does: its threaded tasks keep working (auto-session-mode.md §8).
      if (kind === 'coordinator' && isCoordinatorCoordinate(next) && next !== current)
        await this.host.adoptCoordinatorTasks(
          agentId,
          key,
          sessionKey(platform, channel, next, agentId, transportScope)
        )
      this.logSessionAction('new', key, actor)
      rotated++
    }
    return rotated
  }

  /** A webchat conversation's `new_session` (auto-session-mode.md §10): its coordinator rotates as a root `!new` does, an ordinary chat clears in place. */
  async newWebchatSession(
    agentId: string,
    conversationId: string,
    coordinator: string | undefined,
    actor?: InteractionActor
  ): Promise<WebchatNewSessionOutcome> {
    if (coordinator !== undefined) {
      const from = sessionKey('webchat', conversationId, coordinator, agentId)
      // A running turn finishes on the old coordinate, and a lost CAS reports the rotation that won.
      const next = await this.host.store().advanceAppendCoordinate(agentId, conversationId, coordinator, null)
      if (isCoordinatorCoordinate(next) && next !== coordinator)
        await this.host.adoptCoordinatorTasks(agentId, from, sessionKey('webchat', conversationId, next, agentId))
      this.logSessionAction('new', from, actor)
      return 'rotated'
    }
    const key = chatSessionKey(conversationId, agentId)
    // Clearing nulls the runtime id a running turn is identified by (channel-session-mode.md §7.3).
    if (this.gateActiveFor(key)) return 'busy'
    const rec = await this.host.store().getSession(key)
    if (!rec) return 'empty'
    // Rows carry the relay's post clock and the daemon's, so the cursor is the newest recorded row, never this daemon's now.
    const scope = {
      transcriptChannel: transcriptChannelKey(rec.channel, rec.transportScope),
      coordinate: rec.thread,
      sessionKey: key,
      agentId
    }
    const unread = await this.host.store().transcriptSince(scope, rec.lastDeliveredTs)
    const cursor = unread.at(-1)?.ts ?? rec.lastDeliveredTs
    if (cursor === null) return 'empty'
    if (!(await this.host.store().clearSessionContext(key, cursor, Date.now(), rec.acpSessionId))) return 'busy'
    // A turn admitted in the window on an unchanged runtime id restores what was cleared at its end.
    if (this.gateActiveFor(key)) return 'busy'
    this.logSessionAction('new', key, actor)
    return 'cleared'
  }

  /** Every addressable session in one Slack conversation, newest first — the native
   *  session-level Stop must interrupt ALL of the thread's in-flight turns, not one.
   *  A turn owns its logical key from admission, but its row is written only once the
   *  runtime answers `session/new`; the Stop control renders over that whole cold window,
   *  so the gate is read alongside the store or the first click cancels nothing. */
  async slackThreadSessions(
    shortcut: { channel: string; thread: string },
    srcIntegrationIds: readonly string[]
  ): Promise<string[]> {
    const transportScope = this.host.transportScopeForIntegrationIds(srcIntegrationIds)
    const keys: string[] = []
    for (const agentId of this.admittedAgentIds('slack', shortcut.channel, srcIntegrationIds)) {
      // The tapped thread holds no session where the conversation appends — its session is
      // at the coordinate in force — so Stop would cancel nothing. Read-only: a Stop click
      // must not create the conversation it is trying to interrupt.
      const coordinate = await this.host.store().currentAppendCoordinate(agentId, shortcut.channel, transportScope)
      const thread = coordinate ?? shortcut.thread
      const cold = sessionKey('slack', shortcut.channel, thread, agentId, transportScope)
      if (!keys.includes(cold) && this.gateActiveFor(cold)) keys.push(cold)
    }
    for (const session of await this.admittedSessions(
      'slack',
      shortcut.channel,
      srcIntegrationIds,
      transportScope,
      shortcut.thread
    ))
      if (!keys.includes(session.key)) keys.push(session.key)
    return keys
  }
}
