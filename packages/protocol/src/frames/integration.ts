import { z } from 'zod'
import { DecisionBundle, EMPTY_DECISION_BUNDLE } from '../decision.js'
import { Platform } from './route.js'

/**
 * Platform integration distribution (C→D) — the Slack "install" flow.
 *
 * The Control Plane is the source of truth for platform integrations and pushes
 * them to the daemon that owns the integration's agent (`integration/upsert`, and
 * the reconcile snapshot `RegisterOk.integrations[]`). The daemon opens the Socket
 * Mode connection from the delivered config (see slack/connection.ts).
 *
 * SECURITY: `integration/upsert` and `RegisterOk.integrations[]` carry PLAINTEXT
 * platform tokens (botToken/appToken/appSecret). These payloads MUST NEVER be
 * logged — no body dump on decode error, no register/ok snapshot debug dump.
 * CP-owned integrations live only in daemon MEMORY and are re-converged on
 * reconnect; hand-authored agents keep tokens in their own `agent.json` (the
 * same trust boundary as the daemon process).
 *
 * `signingSecret` is intentionally absent: Socket Mode authenticates with the
 * app-level token, so the daemon never needs a signing secret.
 */

/** Trigger match — mirrors the daemon BindRuleConfig.match (agents/agent-schema.ts). */
export const BindMatch = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('mention') }),
  z.object({ kind: z.literal('dm') }),
  z.object({ kind: z.literal('keyword'), value: z.string() }),
  z.object({ kind: z.literal('auto') }),
  // By decision: a human-only Any-message candidate whose question comes from `core.decisions`, never a bot-to-bot rung.
  z.object({ kind: z.literal('decision') })
])
export type BindMatch = z.infer<typeof BindMatch>

/** One channel/thread trigger binding — mirrors the daemon BindRuleConfig. */
export const IntegrationBindRule = z.object({
  channel: z.string().optional(), // absent = any channel
  thread: z.string().optional(),
  match: BindMatch
})
export type IntegrationBindRule = z.infer<typeof IntegrationBindRule>

/**
 * The Slack config payload (no signingSecret). Platform-PRIVATE material only
 * (§6.4): the ingress mode and the routing knobs (`bindRules`/`mutedChannels`/
 * `gated`) live in the CORE ENVELOPE — this block never duplicates them. What
 * the envelope's `mode` means for Slack (shared-bot-relay.md §7.3):
 *
 *  - `direct`: the daemon owns the whole bot — it opens the Socket Mode
 *    connection itself, so the payload carries `appToken`.
 *  - `shared`: the bot's INBOUND lives on a relay (§4.1), so the daemon gets
 *    xoxb ONLY — enough to SEND (`chat.postMessage`, attachment fetch). No
 *    `appToken` (credential domaining: the daemon must not be able to subscribe
 *    the event stream). `botUserId` is optional and lazily resolved by the
 *    daemon via `auth.test` (same as direct) if the sender ever needs it.
 *
 * The direct-mode `appToken` requirement is a cross-field rule with the
 * envelope's `mode`, so the daemon enforces it at its wire ingest, where both
 * are in view (`cp/cp-integration-registry.ts` `toIntegration`) — §6.4 puts
 * per-platform payload validation at the consuming edge.
 */
export const IntegrationSlackConfig = z.object({
  botToken: z.string(), // xoxb-…  (plaintext — never log) — always present (send path)
  appToken: z.string().optional(), // xapp-… (plaintext — never log) — direct only (Socket Mode)
  appId: z.string().optional(), // A… public metadata — permission-update deep link (especially shared mode)
  // Multi-agent opt-in — the bot backs MANY agents, so an in-thread "Switch agent"
  // control is meaningful. ONLY ever true in `shared` mode (an http/relay bot); a
  // non-shareable http bot is still `shared` for routing but has one agent, so the
  // switch control is suppressed. Defaults false (every direct bot decodes as
  // non-shareable).
  shareable: z.boolean().default(false),
  botUserId: z.string().optional() // lazily resolved via auth.test; may be seeded by CP
})
export type IntegrationSlackConfig = z.infer<typeof IntegrationSlackConfig>

export const IntegrationQQConfig = z.object({ appId: z.string().min(1), appSecret: z.string().min(1) })
export type IntegrationQQConfig = z.infer<typeof IntegrationQQConfig>

// DingTalk's two editions run separate organizations and OpenAPI hosts (dingtalk-integration.md §2.1).
export const DingTalkEdition = z.enum(['mainland', 'international'])
export type DingTalkEdition = z.infer<typeof DingTalkEdition>

// The DingTalk payload (dingtalk-integration.md §2): an internal app's credentials, whose Client ID is also the inbound `robotCode`.
export const IntegrationDingTalkConfig = z.object({
  clientId: z.string().min(1), // Client ID (formerly AppKey), semi-public
  clientSecret: z.string().min(1), // Client Secret (plaintext — never log)
  edition: DingTalkEdition.default('mainland') // the app's edition, which picks its API hosts
})
export type IntegrationDingTalkConfig = z.infer<typeof IntegrationDingTalkConfig>

// The quiet intervals a source's Notes may wait for, in minutes (notes.md §6).
export const NOTES_QUIET_MINUTES = [10, 30, 60, 240, 1440] as const
export const NotesQuietMinutes = z.union([z.literal(10), z.literal(30), z.literal(60), z.literal(240), z.literal(1440)])
export type NotesQuietMinutes = z.infer<typeof NotesQuietMinutes>
// Whether notes are written of a source's archived conversations, and after how long quiet (notes.md §6); on, thirty minutes by default.
export const NotesSetting = z.object({ enabled: z.boolean(), quietMinutes: NotesQuietMinutes })
export type NotesSetting = z.infer<typeof NotesSetting>
export const DEFAULT_NOTES_SETTING: NotesSetting = { enabled: true, quietMinutes: 30 }

// The conversation archive's server and its access token, both set or absent, with the archive's Notes setting (wecom-conversation-archive.md §3).
export const IntegrationWeComArchive = z.object({
  serverUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .max(1024), // normalized base URL without trailing slash
  token: z.string().min(1).max(1024), // access token (plaintext — never log, never into a runtime's environment)
  notes: NotesSetting
})
export type IntegrationWeComArchive = z.infer<typeof IntegrationWeComArchive>

// A WeCom bot's self-built app, used only to name people (wecom-integration.md §6); both fields or absent.
export const IntegrationWeComApp = z.object({
  corpId: z.string().min(1).max(128), // the enterprise id, semi-public
  secret: z.string().min(1).max(512) // the app secret (plaintext — never log, never into a runtime's environment)
})
export type IntegrationWeComApp = z.infer<typeof IntegrationWeComApp>

// The WeCom payload: a smart bot's long-connection credentials, sent in `aibot_subscribe`; its BotID is also the inbound `aibotid`.
export const IntegrationWeComConfig = z.object({
  botId: z.string().min(1), // BotID, semi-public
  secret: z.string().min(1), // long-connection Secret (plaintext — never log)
  archive: IntegrationWeComArchive.optional(),
  app: IntegrationWeComApp.optional()
})
export type IntegrationWeComConfig = z.infer<typeof IntegrationWeComConfig>

// The Mattermost payload (self-hosted API v4): WebSocket + REST authenticated by a Bot Account token or PAT.
export const IntegrationMattermostConfig = z.object({
  websocketRepliesOnly: z.boolean().optional(),
  serverUrl: z.string().url({ protocol: /^https?$/ }), // normalized base URL without trailing slash (http or https for self-hosted)
  botToken: z.string().min(1), // Bot Account token or PAT (plaintext — never log)
  botUserId: z.string().min(1).optional(), // resolved via GET /api/v4/users/me; seeded by CP
  botUsername: z.string().min(1).optional(), // resolved via GET /api/v4/users/me; seeded by CP for @username mentions
  actionSecret: z.string().min(32).max(256).optional() // this organization's card-callback HMAC secret (plaintext — never log)
})
export type IntegrationMattermostConfig = z.infer<typeof IntegrationMattermostConfig>

/**
 * The Telegram config payload — long-polling + routing (grammY). Telegram has a
 * SINGLE BotFather HTTP token — no app-level token and no signing secret
 * (long-polling authenticates every getUpdates call with the bot token).
 */
export const IntegrationTelegramConfig = z.object({
  botToken: z.string() // BotFather "123456:ABC…"  (plaintext — never log)
})
export type IntegrationTelegramConfig = z.infer<typeof IntegrationTelegramConfig>

/**
 * The Discord config payload — the Gateway connection (discord.js). Discord
 * authenticates the Gateway with a SINGLE bot token — no Slack-style app-level
 * token and no signing secret. `applicationId` is public metadata (the client
 * id for the OAuth2 bot-invite URL); it is not secret material.
 */
export const IntegrationDiscordConfig = z.object({
  botToken: z.string(), // Bot <token>  (plaintext — never log)
  applicationId: z.string().optional() // client/application id — public, for the invite URL
})
export type IntegrationDiscordConfig = z.infer<typeof IntegrationDiscordConfig>

/**
 * The Feishu / Lark config payload — the long-connection WebSocket
 * (`@larksuiteoapi/node-sdk` `WSClient`) + REST client. A Feishu self-built app
 * authenticates with an `appId` + `appSecret` PAIR — the SDK exchanges them for a
 * short-lived `tenant_access_token` internally (no Slack-style app-level token, no
 * signing secret). `appId` is a semi-public identifier (`cli_…`); `appSecret` is
 * plaintext secret material — NEVER log it. `botOpenId` is the bot's own open_id
 * for @-mention routing; lazily resolved by the daemon via `bot/info` if absent.
 *
 * The envelope's `mode` decides the transport: `direct` opens the SDK long
 * connection on the daemon; `shared` keeps only the authenticated REST client
 * (callbacks arrive through the relay, pre-addressed over rd/*).
 *
 * `region` selects the open-platform gateway the daemon SDK (and CP verifier)
 * talk to — `'feishu'` = mainland China (`open.feishu.cn`, the SDK default) vs
 * `'lark'` = international (`open.larksuite.com`). Same app model, different host;
 * an app is registered in exactly one region. Defaults to `'feishu'` so existing
 * installs are unaffected.
 */
export const FeishuRegion = z.enum(['feishu', 'lark'])
export type FeishuRegion = z.infer<typeof FeishuRegion>

export const IntegrationFeishuConfig = z.object({
  appId: z.string(), // cli_… — app identifier (semi-public), needed for REST and direct WS
  appSecret: z.string(), // app secret (plaintext — never log)
  botOpenId: z.string().optional(), // bot's own open_id; lazily resolved via bot/info
  region: FeishuRegion.default('feishu') // open-platform gateway: feishu.cn vs larksuite.com
})
export type IntegrationFeishuConfig = z.infer<typeof IntegrationFeishuConfig>

// The Linear config payload (linear-integration.md §7.2) — the one platform whose spec carries a
// SHORT-LIVED credential rather than a durable bot token. Ingress is relay-terminated, so the daemon
// gets egress material only: a ≤24 h access token snapshot, refreshed on demand over `linearcred`
// (§7.3) while the CP alone holds the client secret and the rotating refresh token.
// `accessToken` is plaintext secret material — NEVER log it. `workspaceId` is the Linear organization
// id; `appUserId` is the app's own Linear user id, used by the daemon as its self-echo guard.
export const IntegrationLinearConfig = z.object({
  workspaceId: z.string(), // Linear organization id (the connected workspace's identity)
  workspaceName: z.string().optional(), // display label only
  appUserId: z.string().optional(), // the app's Linear user id — self-echo guard
  accessToken: z.string(), // ≤24 h snapshot (plaintext — never log); refreshed via linearcred/request
  accessTokenExpiresAt: z.string().datetime() // ISO expiry of the snapshot above
})
export type IntegrationLinearConfig = z.infer<typeof IntegrationLinearConfig>

const GoogleChatConfigBase = z.object({
  projectId: z.string().min(1), // Google Cloud project ID of the Chat app
  projectNumber: z.string().regex(/^[1-9]\d{0,19}$/), // numeric project number, the app's identity
  // A claimed customer row's tenant keys (§10.3): the daemon lists and writes only inside them; empty for the anchor, which serves none.
  tenantIds: z.array(z.string().min(1)).optional(),
  // A single-tenant row's own keys, recorded from its traffic: Spaces are fenced by its customer, DMs are its own organization's.
  ownTenantIds: z.array(z.string().min(1)).optional(),
  // The relay's public events URL, which every card button names as its function (§11.5); no card is built without it.
  eventsUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .optional()
})

// The Google Chat payload (google-chat-integration.md §3): an organization's own app sends with its own key; the deployment app's customer rows send through the relay (§10.10).
export const IntegrationGoogleChatConfig = z.union([
  GoogleChatConfigBase.extend({
    serviceAccountKey: z.string().min(1) // service-account key JSON for chat.bot calls (plaintext — never log)
  }),
  GoogleChatConfigBase.extend({
    // The deployment app's key never leaves the deployment, so every Chat API call goes through the relay.
    egress: z.literal('relay'),
    botId: z.string().uuid(), // the bot row the relay authorizes the call against
    tenantIds: z.array(z.string().min(1)).min(1)
  })
])
export type IntegrationGoogleChatConfig = z.infer<typeof IntegrationGoogleChatConfig>

const MsTeamsConfigBase = z.object({
  appId: z.string().min(1), // Entra application (client) ID, the bot's ID
  tenantId: z.string().min(1), // Entra tenant ID the bot serves: the relay's fence and the session realm
  // The relay's public messaging endpoint the bot registration names; absent until the relay's origin is known.
  messagesUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .optional()
})

// The Microsoft Teams payload (teams-integration.md §2): an organization's own bot sends with its own secret; the deployment app's rows send through the relay (§8.5).
export const IntegrationMsTeamsConfig = z.union([
  MsTeamsConfigBase.extend({
    clientSecret: z.string().min(1) // Entra client secret (plaintext — never log)
  }),
  MsTeamsConfigBase.extend({
    // The deployment app's secret never leaves the deployment, so every Bot Connector call and Graph token goes through the relay.
    egress: z.literal('relay'),
    botId: z.string().uuid() // the bot row the relay authorizes the call against
  })
])
export type IntegrationMsTeamsConfig = z.infer<typeof IntegrationMsTeamsConfig>

// The personal WeChat payload (wechat-integration.md §2.3): the QR login's bot token and the one WeChat user it binds.
export const IntegrationWeChatConfig = z.object({
  botId: z.string().min(1), // ilink_bot_id (`<hex>@im.bot`), the bot's public identity
  botToken: z.string().min(1), // iLink bot token (plaintext — never log)
  boundUserId: z.string().min(1), // ilink_user_id of the scanner, the bot's only possible counterpart
  // The login's `baseurl` or a deployment override; absent means the public iLink endpoints.
  apiUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .optional(),
  cdnUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .optional()
})
export type IntegrationWeChatConfig = z.infer<typeof IntegrationWeChatConfig>

/** Which session an activation joins (channel-session-mode.md §4): one per thread, the conversation's one session, or the coordinator's pick (auto-session-mode.md), which only a daemon advertising `SESSION_MODE_AUTO_V1_FEATURE` receives. */
export const ChannelSessionMode = z.enum(['createNew', 'append', 'auto'])
export type ChannelSessionMode = z.infer<typeof ChannelSessionMode>

/** One conversation's session mode. Only conversations that depart from the default are sent. */
export const IntegrationSessionMode = z.object({
  channel: z.string(),
  mode: ChannelSessionMode
})
export type IntegrationSessionMode = z.infer<typeof IntegrationSessionMode>

// One conversation's blocked bot senders: a listed bot's posts activate no agent there, and every other bot's reach its Any-message agents.
export const ChannelBlockedBotSenders = z.object({
  channel: z.string(),
  senders: z.array(z.string().min(1)).min(1)
})
export type ChannelBlockedBotSenders = z.infer<typeof ChannelBlockedBotSenders>

/** Who is in a place (assistant-mode.md §5.3): only organization members, or possibly anyone else. */
export const PlaceTrustLevel = z.enum(['internal', 'external'])
export type PlaceTrustLevel = z.infer<typeof PlaceTrustLevel>

/** Why a platform module detected a place as external; names the evidence, never the platform. */
export const PlaceExternalReason = z.enum([
  // The platform says the conversation is shared with another organization; lifted once it no longer does.
  'externallyShared',
  // A guest account joined the conversation; sticky.
  'guestMember',
  // A member of another organization joined the conversation; sticky.
  'externalMember'
])
export type PlaceExternalReason = z.infer<typeof PlaceExternalReason>

/** Whether a detection outlives later reports: only a share is lifted when the platform stops reporting it. */
export function placeExternalReasonSticky(reason: PlaceExternalReason): boolean {
  return reason !== 'externallyShared'
}

/** A place's stored reason after a report (absent keeps it, null lifts it); a sticky reason is never lifted or replaced. */
export function mergePlaceExternalReason(
  stored: PlaceExternalReason | null,
  reported: PlaceExternalReason | null | undefined
): PlaceExternalReason | null {
  if (reported === undefined || (stored !== null && placeExternalReasonSticky(stored))) return stored
  return reported
}

/** Who may take chat actions on an integration: its agent's editors, by linked console identity, when the organization syncs that platform's permissions; else anyone in an open conversation. */
export const ChatAuthority = z.enum(['editors', 'participants'])
export type ChatAuthority = z.infer<typeof ChatAuthority>

/** The longest remark, in characters, after trimming. */
export const PERSON_REMARK_NAME_MAX = 64
/** The most remarks one organization keeps for one platform. */
export const PERSON_REMARKS_MAX = 2000

/** A remark's name: trimmed, one line, at most {@link PERSON_REMARK_NAME_MAX} characters. */
export const PersonRemarkName = z
  .string()
  .trim()
  .min(1)
  .max(PERSON_REMARK_NAME_MAX)
  .regex(/^[^\p{Cc}]*$/u, 'a remark is one line of text')

/** A name an organization owner set for a chat participant, shown in place of the platform's name for them. */
export const PersonRemark = z.object({ id: z.string().min(1).max(512), name: PersonRemarkName })
export type PersonRemark = z.infer<typeof PersonRemark>

// §6.3 core routing envelope: the platform-independent routing, gating, and ingress knobs core reads, never duplicated in `config`.
export const IntegrationCoreEnvelope = z.object({
  mode: z.enum(['direct', 'shared']).default('direct'),
  bindRules: z.array(IntegrationBindRule).default([]),
  mutedChannels: z.array(z.string()).default([]),
  gated: z.boolean().default(false),
  sessionModes: z.array(IntegrationSessionMode).default([]),
  // Sparse; absent reads as none blocked.
  blockedBotSenders: z.array(ChannelBlockedBotSenders).optional(),
  // Conversations the platform detected as external (assistant-mode.md §5.3); every other enabled one is internal.
  externalChannels: z.array(z.string()).optional(),
  // Emitted unconditionally and stripped by readers that predate it; an empty bundle clears every binding.
  decisions: DecisionBundle.default(EMPTY_DECISION_BUNDLE),
  // Absent reads as 'participants': an older CP projects no sync, and an older daemon strips the field.
  chatAuthority: ChatAuthority.optional(),
  // The organization's remarks for this integration's platform, every bot of it alike; absent reads as none.
  personRemarks: z.array(PersonRemark).max(PERSON_REMARKS_MAX).optional()
})
export type IntegrationCoreEnvelope = z.infer<typeof IntegrationCoreEnvelope>

/**
 * One platform integration, owned by exactly one agent. Also the element type of
 * `RegisterOk.integrations[]` (the per-daemon reconcile set) and of
 * `AgentActivate.integrations[]` (the move bundle).
 *
 * §6.4 FINAL SHAPE (S3): one flat object — identity + an OPEN `platform` id +
 * the core envelope + an opaque per-platform `config`. Core never interprets
 * `config`; the consuming platform module validates it against its own schema,
 * resolved through the platform registry on the daemon
 * (`platforms/integration-config.ts`), and the CP's platform provider is the
 * only producer (`projectIntegrationConfig`, §9). The closed four-literal
 * discriminated union this replaces — and the per-variant duplication of the
 * routing knobs inside each config block — was the S1b dual-shape window;
 * pre-release, every deployment cut over in one release, so the legacy shape
 * has no readers or writers left.
 *
 *  - `platform` stays the field name (not §6.4's sketch spelling `platformId`):
 *    every platform-bearing frame on this wire (`SessionKey`, `rc/bot-assign`,
 *    `event/session`, …) spells it `platform`, typed by the open
 *    `Platform = z.string()` (S1a).
 *  - `core` is REQUIRED. Its absence was the dual-shape tolerance; defaulting
 *    it now would silently mint a rule-less integration out of a stale writer,
 *    so a core-less spec fails the frame instead (fail-closed and visible).
 *  - a spec whose `config` is absent or fails the platform module's schema is
 *    rejected by the READER (skip + warn), not the frame schema — one bad spec
 *    must not kill the register/ok snapshot it rides in.
 */
export const IntegrationSpec = z.object({
  orgId: z.string().min(1).max(64).optional(),
  integrationId: z.string().uuid(),
  agentId: z.string().uuid(),
  platform: Platform,
  core: IntegrationCoreEnvelope,
  config: z.unknown().optional(),
  // Daemon features a holder must advertise; the CP removes the integration from a daemon without one instead of sending it.
  requires: z.array(z.string().min(1).max(64)).max(16).optional()
})
export type IntegrationSpec = z.infer<typeof IntegrationSpec>

/** C→D EVT — install/update an integration on the owning agent's daemon. */
export const IntegrationUpsert = IntegrationSpec
export type IntegrationUpsert = z.infer<typeof IntegrationUpsert>

/** C→D EVT — remove an integration from the daemon. */
export const IntegrationRemove = z.object({
  integrationId: z.string().uuid()
})
export type IntegrationRemove = z.infer<typeof IntegrationRemove>

/** Cap on a conversation's icon — a name or one emoji, never a payload. */
const CHANNEL_ICON_MAX = 64

/** A conversation's color as the row stores it: `#rrggbb`, tolerating a missing hash. */
const CHANNEL_COLOR = /^#?[0-9a-fA-F]{6}$/

/**
 * A conversation's glyph pair narrowed to what {@link IntegrationChannel} accepts. Every writer
 * of the row — the daemon's platform reads, the CP's own provider queries — narrows THROUGH this
 * rather than restating the bounds, so a value the schema would refuse is dropped at the source:
 * one oddly spelled conversation costs its own glyph and never the report it rides in.
 */
export function conversationGlyph(icon: unknown, color: unknown): { icon?: string; color?: string } {
  const i = typeof icon === 'string' ? icon.trim() : ''
  const c = typeof color === 'string' ? color.trim() : ''
  return {
    ...(i && i.length <= CHANNEL_ICON_MAX ? { icon: i } : {}),
    ...(c && CHANNEL_COLOR.test(c) ? { color: c } : {})
  }
}

/** Cap on a conversation's platform key — a short handle such as a Linear team's `ENG`. */
const CHANNEL_KEY_MAX = 32

/** Cap on a conversation's own link — a permalink the console opens, never a payload. */
const CHANNEL_URL_MAX = 512

/** Only an `http` or `https` origin is a link here: the console opens it in a new tab (allowing self-hosted servers). */
const CHANNEL_URL = /^https?:\/\/\S+$/

/**
 * A conversation's platform handle and permalink narrowed to what {@link IntegrationChannel}
 * accepts — {@link conversationGlyph}'s sibling, and narrowed at the source for the same reason:
 * one oddly spelled conversation costs its own field and never the report it rides in.
 */
export function conversationLink(key: unknown, url: unknown): { key?: string; url?: string } {
  const k = typeof key === 'string' ? key.trim() : ''
  const u = typeof url === 'string' ? url.trim() : ''
  return {
    ...(k && k.length <= CHANNEL_KEY_MAX ? { key: k } : {}),
    ...(u && u.length <= CHANNEL_URL_MAX && CHANNEL_URL.test(u) ? { url: u } : {})
  }
}

/**
 * One conversation the bot participates in (metadata only — no messages).
 * `kind` distinguishes member channels from direct conversations (resource-
 * visibility.md §14.3): absent = 'channel' for wire compatibility. DM rows
 * (`kind: 'im'`, Slack "D…" ids) are reported for every integration on first
 * inbound DM; their `name` is the counterpart's display name. Group DMs
 * (`kind: 'mpim'`, Slack multi-person DMs) are reported on observation the same
 * way — never enumerated, because Slack does not list them as bot membership —
 * but they behave like a channel: several humans share the room, so the agent
 * stays mention-gated there rather than answering every message.
 *
 * `spaceId`/`space` identify the container the conversation lives in — a Discord
 * GUILD or a Teams TEAM, which a bot in several needs for the channel to be identifiable
 * at all (every server has a "#general", every team a "General"). The ID is the identity: two distinct guilds
 * may carry the SAME name, so grouping on the name alone would merge them and hide
 * the ambiguity it was meant to resolve. `space` is the display label only. Both are
 * absent on platforms with one implicit container per bot (Slack workspace, Telegram,
 * Feishu tenant) and on DM rows.
 *
 * `icon`/`color` are the conversation's own display glyph and tint where the platform
 * has one — a Linear team. Absent everywhere else, and never load-bearing: a row without
 * them renders exactly as it did before they existed. `key`/`url` are the same class of
 * display metadata: the conversation's short platform handle and the page it opens on the
 * platform, carried as their own fields so no reader ever parses them back out of `name`.
 */
export const IntegrationChannel = z.object({
  id: z.string(), // platform conversation id (Slack "C…" / DM "D…")
  name: z.string().optional(), // "#deploys" without the hash (or DM counterpart); absent if lookup failed
  spaceId: z.string().optional(), // enclosing Discord guild or Teams team id — the space's IDENTITY
  space: z.string().optional(), // that space's display name; absent until resolved
  isPrivate: z.boolean().optional(),
  kind: z.enum(['channel', 'im', 'mpim']).optional(), // absent = 'channel'
  isCodeSession: z.boolean().optional(),
  // The conversation's own glyph and tint, where the platform gives one — a Linear team's
  // `icon` (a provider icon name such as "Feather", or an emoji) and `color` (a hex string).
  // Display only: bounded so a hostile provider cannot grow a row, and never parsed for routing.
  icon: z.string().max(CHANNEL_ICON_MAX).optional(),
  color: z.string().regex(CHANNEL_COLOR).optional(),
  // The conversation's short platform handle (a Linear team's `ENG`) and the page it opens
  // on the platform. Display only, bounded the same way, and never a coordinate: `id` is.
  key: z.string().max(CHANNEL_KEY_MAX).optional(),
  url: z.string().max(CHANNEL_URL_MAX).regex(CHANNEL_URL).optional(),
  // The 1:1 DM counterpart's platform member id (§14.8) — control metadata of the same
  // class as `name`, and the only thing that identifies WHO a private agent's DM row is
  // with. Absent on channels and group DMs, whose membership is a room, not a person.
  dmUserId: z.string().optional(),
  // Detected external (assistant-mode.md §5.3): absent is "not checked", null is an enumerating "not external".
  externalReason: PlaceExternalReason.nullable().optional()
})
export type IntegrationChannel = z.infer<typeof IntegrationChannel>

/**
 * D→C EVT — channels observed by an integration's bot (fire-and-forget,
 * latest-wins). Slack reports an authoritative membership snapshot; platforms
 * such as Telegram that cannot enumerate every chat set `authoritative:false`,
 * so the CP upserts what was observed without deleting older rows that are
 * absent from this report. An absent flag means authoritative for wire
 * compatibility. Channel names are control metadata, never message content.
 *
 * `removed` is how a NON-enumerating platform retracts one conversation. Absence
 * from `channels` cannot mean "gone" there — the reported set is incomplete by
 * construction, so a non-authoritative report never deletes — which left a bot
 * that had actually left a group visible in the console forever. Naming the
 * conversation explicitly is the only way to say it. An authoritative reporter
 * needs none of this (its omissions already delete) but may still send it, and
 * a removal is applied even for a conversation absent from `channels`.
 *
 * `migrated` names a conversation that kept its identity but changed id. An older CP
 * strips the field and keeps both rows, which is exactly what it did before.
 */
export const IntegrationChannels = z.object({
  integrationId: z.string().uuid(),
  channels: z.array(IntegrationChannel),
  authoritative: z.boolean().optional(),
  // Optional rather than defaulted: nearly every report has nothing to retract, and
  // an absent field reads the same as an empty one to the CP.
  removed: z.array(z.string()).optional(),
  // A conversation whose platform id changed (a Telegram group upgraded to a supergroup): the CP moves `from`'s settings onto `to`.
  migrated: z.array(z.object({ from: z.string(), to: z.string() })).optional()
})
export type IntegrationChannels = z.infer<typeof IntegrationChannels>

// A bot that posted in a conversation: its platform id with the name and avatar the platform gave. Control metadata, never message content.
export const ChannelBotSender = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120).optional(),
  avatarUrl: z.string().url().max(2048).optional()
})
export type ChannelBotSender = z.infer<typeof ChannelBotSender>

// D→C EVT (fire-and-forget): a direct integration saw another bot post in a conversation. A lost report heals on that bot's next post.
export const IntegrationBotSender = z.object({
  integrationId: z.string().uuid(),
  channel: z.string().min(1),
  sender: ChannelBotSender
})
export type IntegrationBotSender = z.infer<typeof IntegrationBotSender>

/**
 * What a leave targets. Platforms disagree about what a bot can withdraw from, and
 * the difference is not cosmetic — so the caller has to say which it means rather
 * than the daemon guessing from an id:
 *
 *  - `conversation` — one channel/group the bot is a member of (Slack
 *    `conversations.leave`, Telegram `leaveChat`).
 *  - `space` — the whole container. Discord has no per-channel membership for a
 *    bot at all: it is in a GUILD and sees that guild's channels through
 *    permissions, so the only thing it can leave is the entire server. That is a
 *    much larger action than leaving one channel and must be requested as such.
 */
export const IntegrationLeaveTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('conversation'), channel: z.string().min(1) }),
  z.object({ kind: z.literal('space'), spaceId: z.string().min(1) })
])
export type IntegrationLeaveTarget = z.infer<typeof IntegrationLeaveTarget>

/**
 * C→D REQ → `integration/leave/ok` — withdraw the bot from a conversation or space
 * at the PLATFORM. Unlike every other channel control this leaves AgentConnect's own
 * state alone and changes the outside world, so it is a request with a reply: the
 * console reports what the platform actually said rather than assuming.
 *
 * The daemon owns provider egress for both transports (a relay-managed bot still
 * holds send credentials), so this is a daemon call in every topology.
 */
export const IntegrationLeave = z.object({
  integrationId: z.string().uuid(),
  target: IntegrationLeaveTarget
})
export type IntegrationLeave = z.infer<typeof IntegrationLeave>

/**
 * C→D REQ → `ack` — stop REPORTING these conversations; the platform is not touched.
 *
 * The console's Forget needs this for the same reason a leave does. A non-enumerating
 * platform's observed set is rebuilt from session history, so deleting the row in the
 * CP alone lasts only until the daemon's next refresh pushes it back. The daemon holds
 * the suppression durably and lifts it when the conversation talks to it again.
 *
 * Acknowledged rather than fire-and-forget: the suppression is what makes the removal
 * stick, so a daemon that never received it WILL list the conversation again. Reporting
 * that as success would be a lie the operator only discovers later.
 */
export const IntegrationForget = z.object({
  integrationId: z.string().uuid(),
  channels: z.array(z.string()).min(1)
})
export type IntegrationForget = z.infer<typeof IntegrationForget>

/**
 * D→C REP (corr = `integration/leave` id). `ok:false` carries the platform's own
 * refusal so the console can show it verbatim — "last_member", a missing scope, a
 * bot that lacks the right — instead of a generic failure. The daemon reconciles
 * the channel set separately over `integration/channels`; this reply is only the
 * verdict on the platform call.
 */
export const IntegrationLeaveOk = z.object({
  ok: z.boolean(),
  error: z.string().optional()
})
export type IntegrationLeaveOk = z.infer<typeof IntegrationLeaveOk>

/** D→C REQ → `integration/revoked/ok`: a daemon-held socket saw the platform revoke its bot — the daemon twin of the relay's `rc/bot-revoked`. */
export const IntegrationRevoked = z.object({
  // The integrations the socket serves; the daemon's spec carries no bot id, so the CP resolves each one.
  integrationIds: z.array(z.string().uuid()).min(1).max(256),
  // Explicit platform lifecycle events only (`app_uninstalled`, or `tokens_revoked` naming a bot token), never an API error.
  reason: z.enum(['app_uninstalled', 'tokens_revoked']),
  // The platform's own event time in ms — the daemon's only fence, since no credential revision reaches it.
  eventAtMs: z.number().int().nonnegative(),
  // The socket's own identity as the platform reported it; the CP revokes only a bot whose stored identity matches.
  botUserId: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128)
})
export type IntegrationRevoked = z.infer<typeof IntegrationRevoked>

/** D→C EVT: the tenant a daemon-held socket's own traffic named (a DingTalk app's organization); the CP records it and names the integration after it. */
export const IntegrationTenant = z.object({
  // The integrations the socket serves; the daemon's spec carries no bot id, so the CP resolves each one.
  integrationIds: z.array(z.string().uuid()).min(1).max(256),
  // The socket's own bot identity (a DingTalk Client ID), so a report from a superseded bot's socket is refused.
  botUserId: z.string().min(1).max(200),
  tenantId: z.string().min(1).max(200)
})
export type IntegrationTenant = z.infer<typeof IntegrationTenant>

/** An archive server's own `GET /v1/status` (wecom-conversation-archive.md §5): bounded codes and times only, never its free text. */
export const ArchiveServerStatus = z.object({
  state: z.enum(['pulling', 'failing']),
  lastPulledAt: z.string().datetime().nullable(),
  errorCode: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .optional(),
  gap: z.object({ from: z.string().datetime(), to: z.string().datetime() }).optional(),
  // An IP address or CIDR range each, never free text.
  egressAddresses: z
    .array(
      z
        .string()
        .max(64)
        .regex(/^[0-9A-Fa-f:.]{2,45}(\/\d{1,3})?$/)
    )
    .max(16)
})
export type ArchiveServerStatus = z.infer<typeof ArchiveServerStatus>

/** Why the daemon got no status: no answer, the token refused, the address refused by its guard, or an answer outside the contract. */
export const ArchiveCheckFailure = z.enum(['unreachable', 'unauthorized', 'address_refused', 'invalid_response'])
export type ArchiveCheckFailure = z.infer<typeof ArchiveCheckFailure>

/** D→C EVT: the archive server's status as the serving daemon last asked it, when the fields arrive and with the integration's health. */
export const IntegrationArchiveStatus = z.object({
  // The integrations the connection serves; one connection is one bot, so they share one archive.
  integrationIds: z.array(z.string().uuid()).min(1).max(256),
  // The address asked, so a report about a replaced address is dropped.
  serverUrl: z.string().url().max(1024),
  checkedAt: z.string().datetime(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), status: ArchiveServerStatus }),
    z.object({ ok: z.literal(false), failure: ArchiveCheckFailure })
  ])
})
export type IntegrationArchiveStatus = z.infer<typeof IntegrationArchiveStatus>

/** D→C EVT: whether a bot's app credential, as the serving daemon last checked it, gets a token; a bounded code when not. */
export const IntegrationAppStatus = z.object({
  integrationIds: z.array(z.string().uuid()).min(1).max(256),
  // The app checked, so a report about a replaced credential is dropped.
  appId: z.string().min(1).max(128),
  checkedAt: z.string().datetime(),
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true) }),
    z.object({
      ok: z.literal(false),
      failure: z.string().regex(/^[a-z0-9_]{1,64}$/)
    })
  ])
})
export type IntegrationAppStatus = z.infer<typeof IntegrationAppStatus>

/** D→C REQ: a turn of a conversation-gated integration makes a room of its own (a Slack code channel) from `origin`, so the room opens to that agent without an editor (resource-visibility.md §14.10). */
export const IntegrationRoomGrant = z.object({
  integrationId: z.string().uuid(),
  // The conversation the creating turn is live in; the room is opened only where this one is enabled.
  origin: z.string().min(1).max(128),
  // `opening` precedes the platform call, `opened` names the room it made, `abandoned` says it made none.
  phase: z.enum(['opening', 'opened', 'abandoned']),
  channel: z.string().min(1).max(128).optional()
})
export type IntegrationRoomGrant = z.infer<typeof IntegrationRoomGrant>

/** C→D REP (corr = `integration/room-grant` id): whether the room is, or will be, open to the integration's agent. */
export const IntegrationRoomGrantOk = z.object({
  open: z.boolean()
})
export type IntegrationRoomGrantOk = z.infer<typeof IntegrationRoomGrantOk>

/** C→D REP (corr = `integration/revoked` id): a committed verdict, `applied: false` meaning refused or fenced; both are terminal, only a missing reply is retried. */
export const IntegrationRevokedOk = z.object({
  applied: z.boolean()
})
export type IntegrationRevokedOk = z.infer<typeof IntegrationRevokedOk>
