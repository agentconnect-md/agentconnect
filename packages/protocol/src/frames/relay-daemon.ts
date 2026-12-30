import { z } from 'zod'
import { COMPUTER_FORM_FIELDS_MAX, ComputerFormValue } from '../computer-form-fill.js'
import { TaskInitiator } from '../initiator.js'
import { GOOGLE_CHAT_MARKUP } from '../consts.js'
import { MATTERMOST_CARD_NOTE_MAX } from '../mattermost-action-token.js'
import { RdAhpOpen, RdAhpOpened, RdAhpAuthorize, RdAhpAuthorized, RdAhpMessage, RdAhpClose } from '../ahp.js'
import { CodeHostReplyTarget } from '../code-host.js'
import { ExternalSessionAudience } from './telemetry.js'
import {
  NormalizedPlatformMessageSchema,
  PlatformAttachmentSchema,
  type NormalizedPlatformMessage,
  type PlatformAttachment
} from '../normalized-message.js'
import { frameSchema } from '../envelope.js'
import { ErrorFrame } from './error.js'
import {
  ELICIT_FORM_WIRE_FIELD_CAP,
  McpAppRpc,
  WebchatDone,
  WebchatImageAttachment,
  WebchatOutput,
  WebchatPost,
  WEBCHAT_IMAGES_FEATURE,
  WebchatImageUpdate,
  WEBCHAT_PROMPT_SUGGESTION_FEATURE,
  WebchatPromptSuggestion,
  WebchatThreadId,
  WEBCHAT_VOICE_FEATURE,
  WebchatVoiceCallId,
  WebchatVoiceClip,
  TurnThreadId
} from './webchat.js'
import {
  AzureDevOpsHookMetadata,
  GiteaHookMetadata,
  GitlabHookMetadata,
  GithubHookMetadata,
  HookContext,
  HookInstructions,
  OptionalHookConfigSnapshot
} from './hook.js'
import { WEBCHAT_FILES_MAX, WebchatFileAttachment, chatAttachmentsWithinBudget } from './file-transfer.js'
import { CronTarget } from './cron.js'
import { Platform } from './route.js'
import { WebchatRemoteMcpEntitlement } from './remote-mcp.js'
import { buildEnvelopeRaw, decodeEnvelopeWith, type BuildOpts, type DecodeResultOf } from '../wire.js'
import { CodeHostRoutingFamily, DecisionAnswer, DecisionQuestion } from '../decision.js'
import { AgentApiProtocolName } from '../agent-api.js'
import { ChatCallerRole } from './agent.js'
import { DECISION_ROUTING_FORWARD_V1_FEATURE } from './decision.js'

/**
 * relay↔daemon frames (`rd/*`) — shared-bot-relay.md §7.2.
 *
 * The daemon dials OUT to every relay in its roster (one WS per (daemon, relay)
 * pair, multiplexing every source). This wire CARRIES MESSAGE CONTENT — it is
 * the ingress data plane — so nothing on it is ever logged with its payload.
 *
 * Direction per frame:
 *  - `rd/hello` (+ `rd/hello/ok`)  D→R REQ / R→D REP — authenticate the dial-in
 *  - `rd/msg`                      R→D REQ — one inbound item, already routed
 *  - `rd/ack`                      D→R REP — receipt (+ webchat turn verdict)
 *  - `rd/route` (+ `/ack`)          D→R REQ / R→D REP — a routed target forward (§6)
 *  - `rd/route/report` (+ `/ack`)   D→R REQ / R→D REP — a selection's owner + participants
 *  - `rd/platform/request` (+ `/reply`) D→R REQ / R→D REP — a provider call made with relay-held credentials
 *  - `rd/chat`                     D→R EVT — webchat output stream back to the
 *                                  browser (webchat is the one BIDIRECTIONAL
 *                                  source: its far end hangs off the relay)
 *
 * Milestone A carried the webchat slice; milestone B-github adds the `hook`
 * member (webhook-triggers-and-github-events.md). The `im` (shared bot) member
 * joins the `rd/msg` union with milestone B-slack.
 */

/** Subprotocol negotiated on the relay↔daemon socket. */
export const RELAY_DAEMON_SUBPROTOCOL = 'agentconnect.rd.v1'

/** The canonical path the relay mounts its daemon-facing `rd/*` server at, and
 *  the daemon appends to a roster `daemonUrl` origin when dialing (mirrors the
 *  daemon↔CP `/daemon/ws` convention). A roster url already ending in it is used
 *  verbatim. */
export const RELAY_DAEMON_WS_PATH = '/rd/ws'

// ── hello (first frame; §9) ──────────────────────────────────────────────────

/**
 * Optional behaviors a daemon advertises at hello so the relay can refuse — rather
 * than silently degrade — a delivery the target cannot honor
 * (send-message-routing-rework.md §8.4). Unknown strings are ignored, so a newer
 * daemon may advertise capabilities an older relay has never heard of.
 *
 * `headless-agent-delivery-v1`: this daemon understands the `session-reply` delivery
 * kind — it dispatches the reply into the parent session named by `lineageReplyTo`
 * (which §7 then resumes as an ordinary turn) instead of keying by coordinates. Without
 * it, such a reply must FAIL (retryable/unsupported) rather than land in the wrong
 * session. The name is historical: the kind once also required muting the parent turn.
 */
export const RD_HEADLESS_AGENT_DELIVERY_V1 = 'headless-agent-delivery-v1'

/** Both relay and daemon preserve immutable code-host reply targets across delegation and return. */
export const RD_CODEHOST_REPLY_TARGET_V1 = 'codehost-reply-target-v1'

/** This daemon admits a `session-call` into the exact existing session `targetSessionId` names, under its own session-participation rule (send-message-guide.md §9.2). */
export const RD_AGENT_SESSION_CALL_V1 = 'agent-session-call-v1'

/** This daemon records `messageId` on what it admits and accepts an `inReplyTo` reply only into the session that sent that message (send-message-guide.md §9.3–§9.4). */
export const RD_SESSION_MESSAGE_V1 = 'session-message-v1'

/**
 * `agent-implicit-routing-v1`: this daemon understands {@link RdMsgIm.trustedRouteVia}
 * and applies its `!stop` thread mute to an implicitly-selected per-target delivery.
 *
 * Without it the relay must NOT forward such a continuation at all: an older daemon
 * ignores the field and can treat an implicit peer copy as an explicit mention, which
 * would clear the mute — so during a mixed-version rollout the one control a human has
 * over a runaway agent exchange would silently stop working. Refusing to forward
 * degrades to the pre-change behavior (the agent conversation simply does not continue
 * through that daemon), which is the fail-closed direction.
 */
export const RD_AGENT_IMPLICIT_ROUTING_V1 = 'agent-implicit-routing-v1'

/**
 * `github-thread-worktree-cleanup-v2`: this daemon treats the relay-authored
 * `pull_request:merged`, `issues:closed`, and `issues:deleted` hook events as
 * maintenance only. It never opens a model turn and applies the existing safe
 * retention deletion.
 *
 * A relay must not send those synthetic events to a daemon without this
 * capability: an older daemon would otherwise interpret them as ordinary hook
 * prompts during a mixed-version rollout. V1 is not equivalent because it did
 * not cover `issues:deleted`.
 */
export const RD_GITHUB_THREAD_WORKTREE_CLEANUP_V2 = 'github-thread-worktree-cleanup-v2'

/**
 * `hook-notice-v1`: this daemon treats a hook delivery carrying {@link RdMsgHook.notice}
 * as a fixed-text post on the thread — no model turn, no prompt, no agent output.
 *
 * A relay must not send one to a daemon without it: an older daemon ignores the
 * optional field and would run the delivery as an ordinary hook prompt — which is
 * exactly the actor the notice exists to say was NOT admitted.
 */
export const RD_HOOK_NOTICE_V1 = 'hook-notice-v1'

/** `hook-instructions-v1`: this daemon puts `RdMsgHook.instructions` ahead of a fenced payload; an older one would ignore them and run the payload as the instruction. */
export const RD_HOOK_INSTRUCTIONS_V1 = 'hook-instructions-v1'

/** `hook-target-thread-v1`: this daemon runs `RdMsgHook.targetThread` in that thread's session; an older one would open a new anchor. */
export const RD_HOOK_TARGET_THREAD_V1 = 'hook-target-thread-v1'

/** `codehost-release-v1`: this daemon decodes a GitLab/Gitea `release` target; an older one rejects the member, so a relay never sends it one. */
export const RD_CODEHOST_RELEASE_V1 = 'codehost-release-v1'

/** `platform-request-v1`: this relay answers `rd/platform/request`, a provider call a platform module makes for a daemon with credentials the daemon never holds. */
export const RD_PLATFORM_REQUEST_V1 = 'platform-request-v1'

/** `email-attachments-v1`: this relay signs `send-ticket` and takes a started mail with `attachments` at `EMAIL_SEND_PATH`; an older one would drop them and send the mail bare. */
export const RD_EMAIL_ATTACHMENTS_V1 = 'email-attachments-v1'

/** `email-calendar-v1`: this daemon reads `adapterExt.email.calendar`; the relay sends the member to no other daemon. */
export const RD_EMAIL_CALENDAR_V1 = 'email-calendar-v1'

/** `email-automatic-cancel-v1`: this daemon settles a mail marked `adapterExt.email.automatic` without a turn or an answer; the relay sends one to no other daemon. */
export const RD_EMAIL_AUTOMATIC_CANCEL_V1 = 'email-automatic-cancel-v1'

/** The fixed-text posts a relay can ask for; each is a daemon-authored constant, never wire text. */
export const RdHookNotice = z.enum(['actor_not_trusted'])
export type RdHookNotice = z.infer<typeof RdHookNotice>

/**
 * `webchat-attach-v1`: this daemon answers the webchat `attach` probe — naming the
 * live reply stream for (conversation, agent) so a browser that reloaded mid-turn
 * can rediscover and resume it. The relay refuses the probe locally
 * (`attached {reason:'unsupported'}`) for a daemon without it, instead of
 * forwarding an op an older daemon cannot parse.
 */
export const RD_WEBCHAT_ATTACH_V1 = 'webchat-attach-v1'

/** `webchat-thread-scope-v1`: this daemon scopes `attach` and `cancel` by their `thread`, a webchat root or `null` for the root; for a daemon without it the relay sends a cancel unscoped and refuses a thread's probe. */
export const RD_WEBCHAT_THREAD_SCOPE_V1 = 'webchat-thread-scope-v1'

/** `im-admission-v1`: this daemon fills `routeAdmission`/`recoverable` beside the unchanged `accepted`/`reason` on every `im` ack answered through a platform strategy with an admission member; the shared best-effort path acks on dispatch and carries no verdict, which the relay's strict forward reads as `unsupported`, as it does a daemon without this feature. */
export const RD_IM_ADMISSION_V1 = 'im-admission-v1'

/** `webchat-images-v1`: the peer carries `image` events, post images and `rd/webchat-image-update`; the relay advertises it for its own console. */
export const RD_WEBCHAT_IMAGES_V1 = WEBCHAT_IMAGES_FEATURE

/** `webchat-prompt-suggestion-v1`: the relay delivers `rd/webchat-prompt-suggestion` to its console's browsers. */
export const RD_WEBCHAT_PROMPT_SUGGESTION_V1 = WEBCHAT_PROMPT_SUGGESTION_FEATURE

/** `webchat-voice-v1`: this daemon serves the webchat `transcribe` op; for a daemon without it the relay answers `unavailable` itself. */
export const RD_WEBCHAT_VOICE_V1 = WEBCHAT_VOICE_FEATURE

// D→R REQ → rd/hello/ok. The daemon presents the same credential it uses on the CP
// socket — an API key, or an in-cluster daemon's projected ServiceAccount token. The
// relay holds no database, so it delegates either to the CP via `rc/verify` and caches
// the verdict until this connection closes. Secret material — NEVER log.
export const RdHello = z.object({
  apiKey: z.string().min(1).optional(),
  // Projected ServiceAccount token of an operator-provisioned daemon pod, audience-scoped
  // to CP_TOKEN_AUDIENCE. Takes precedence over `apiKey`; verified by the CP, never here.
  serviceAccountToken: z.string().min(1).optional(),
  daemonId: z.string().uuid(),
  // Bounded so a hostile/buggy daemon cannot grow the relay's per-connection state.
  // Absent ⇒ an older daemon that advertises nothing; the relay must then assume the
  // capability is UNSUPPORTED rather than optimistically forwarding.
  capabilities: z.array(z.string().min(1)).max(32).optional()
})
export type RdHello = z.infer<typeof RdHello>

// R→D REP (corr = rd/hello id). Echoes the relay's identity so the daemon can
// confirm it reached the roster entry it dialed: roster `url`s must be
// per-instance routable (design §5), so a relayId mismatch means the deployment
// put a random LB in front of the daemon dial path — the daemon MUST treat it
// as a misroute (close + backoff), never silently continue on the wrong
// instance. Rejection is an `error` REP + close, not a reply.
export const RdHelloOk = z.object({
  relayId: z.string().uuid(),
  capabilities: z.array(z.string().min(1)).max(32).optional()
})
export type RdHelloOk = z.infer<typeof RdHelloOk>

// ── inbound delivery (R→D) ───────────────────────────────────────────────────

// The webchat operations a browser can issue, folded into one payload union so
// the wire stays at the four designed frames. `turn` is the user message; the
// rest are the session controls the old daemon↔CP webchat EVTs carried.
//
export const WebchatRuntimeConfig = z.object({
  runtime: z.string().min(1).max(128).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  permissionMode: z.string().min(1).optional(),
  fastMode: z.boolean().optional()
})
export type WebchatRuntimeConfig = z.infer<typeof WebchatRuntimeConfig>

/** A browser's IANA time zone name (`Asia/Shanghai`), shape-checked only; the daemon checks it against its own Intl. */
export const WebchatTimeZone = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_+\-/]+$/)

export const RelayWebchatOp = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('turn'),
      text: z.string(),
      // The author's mutable display handle — the transcript author line and the name a
      // session worktree's branch is cut under.
      user: z.string().optional(),
      // The author's STABLE CP principal, which is what the daemon records as the
      // transcript sender so a display-name change never re-identifies past rows.
      // Absent on frames from an older relay; the daemon then falls back to `user`.
      userId: z.string().optional(),
      // The author's public avatar URL from the verified CP verdict; a Slack mirror posts under it.
      userPicture: z.string().url().max(2_048).optional(),
      // The author's linked chat identities (`<platform>:<tenant>:<memberId>`) from the verified CP verdict, so a continuation can address the author on its own platform.
      userIdentities: z.array(z.string().min(1).max(512)).max(8).optional(),
      // The author is a person who signed in interactively, from the verified CP verdict and never the browser; absent means unknown.
      signedInPerson: z.boolean().optional(),
      // New browsers allocate this before sending so a pre-ack reconnect can name
      // the exact turn. Optional for older clients; the daemon allocates a fallback.
      turnId: z.string().uuid().optional(),
      // Structured mentions from the composer (agent ids ⊆ the conversation roster).
      // The daemon maps them onto `mentionedBots` so a mentioned agent activates
      // with `trigger:'mention'`. Targeting is separate: the relay already picked
      // THIS frame's target (RdMsgWebchat.agentId); mentions are prompt context.
      mentions: z.array(z.string().uuid()).max(16).optional(),
      // Canonical post identity, minted ONCE by the relay when it accepts the turn
      // and shared by every per-target copy — see WebchatPost. Absent on frames
      // from an older relay; the daemon then mints locally (single-agent shape).
      post: z.object({ postId: z.string().uuid(), at: z.number().int() }).optional(),
      // The thread this turn replies in, a root's `postId` or a continued coordinator's platform root; absent ⇒ a root. An older daemon ignores it.
      thread: TurnThreadId.optional(),
      attachments: z.array(WebchatImageAttachment).max(1).optional(),
      // Files the browser already PUT to the Source Cache bucket; the daemon hands the agent presigned GETs.
      files: z.array(WebchatFileAttachment).max(WEBCHAT_FILES_MAX).optional(),
      // A fresh Playground has no daemon session to receive standalone `set_*`
      // operations yet. Carry only the settings the user changed with its first turn.
      runtime: WebchatRuntimeConfig.optional(),
      // Per-conversation workspace override. The daemon honors it only while
      // creating the logical session; later turns cannot move an existing session.
      worktree: z.boolean().optional(),
      // Steer-or-refuse (#1847): the browser sent this while a turn was running and keeps its
      // own queue, so the daemon steers it into that turn or refuses `busy` — never parks it.
      steer: z.boolean().optional(),
      // The chat API the turn came through; the daemon evaluates that API's Decision gate before admitting it.
      origin: AgentApiProtocolName.optional(),
      // The author's browser time zone, so an assistant-mode agent reasons in their local time; an older daemon ignores it.
      timeZone: WebchatTimeZone.optional(),
      // Stamped by the relay from the verified verdict; absent from an older relay or Control Plane.
      callerRole: ChatCallerRole.optional()
    })
    .refine(
      (turn) => chatAttachmentsWithinBudget({ images: turn.attachments, files: turn.files }),
      'attachments exceed the message budget'
    ),
  // A conversation post another participant produced (a user turn targeted
  // elsewhere, or a peer agent's reply), fanned out by the relay so THIS frame's
  // agent sees the full conversation. The daemon always records it (deduplicated
  // by postId). A USER-authored post stays transcript-only (user turns activate
  // via pre-addressed `turn` frames); an AGENT-authored post carrying a usable
  // `author.hopCount` additionally CONTINUES the conversation for this
  // pre-addressed participant — the #549 parity of webchat-multi-agents.md §5.2a,
  // bounded by the hop transition, exactly-once admission, and call policy on the
  // receiving daemon. An agent post without a depth stays transcript-only.
  z.object({
    op: z.literal('context'),
    post: WebchatPost
  }),
  // A peer's shared image changed original state; the daemon applies it to its copy by revision, never as a turn.
  z.object({
    op: z.literal('image_update'),
    update: WebchatImageUpdate
  }),
  // Rebind an in-flight/recent turn to this relay connection and replay every
  // output after the browser's contiguous cursor. The generation monotonically
  // fences delayed resume requests from older browser connections.
  // `agentId` addresses the stream's owner in a multi-agent conversation (streams
  // are keyed per (turnId, agentId)); absent ⇒ the conversation's sole agent.
  z.object({
    op: z.literal('resume'),
    turnId: z.string().uuid(),
    agentId: z.string().uuid().optional(),
    generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    afterIndex: z.number().int().min(-1)
  }),
  // Cold-load stream discovery (a page reload lost the browser's turn state): name
  // the LIVE stream for (conversation, agent). Read-only — the accepted ack carries
  // the stream's turnId + current resume generation, and the browser follows with an
  // ordinary `resume` from scratch; nothing rebinds until that resume lands.
  // `thread` scopes it: a root names a stream answering in that thread, `null` one at the conversation's root.
  z.object({
    op: z.literal('attach'),
    agentId: z.string().uuid().optional(),
    thread: WebchatThreadId.nullable().optional()
  }),
  // Each runtime change carries the author's verified role, stamped as a turn's is.
  z.object({ op: z.literal('set_model'), model: z.string(), callerRole: ChatCallerRole.optional() }),
  z.object({ op: z.literal('set_effort'), effort: z.string(), callerRole: ChatCallerRole.optional() }),
  z.object({
    op: z.literal('set_permission_mode'),
    permissionMode: z.string(),
    callerRole: ChatCallerRole.optional()
  }),
  z.object({ op: z.literal('set_fast'), fastMode: z.boolean(), callerRole: ChatCallerRole.optional() }),
  // Start over: a coordinator conversation rotates its coordinator, an ordinary one clears its context (auto-session-mode.md §10).
  z.object({ op: z.literal('new_session'), userId: z.string().optional(), callerRole: ChatCallerRole.optional() }),
  // `agentId` cancels one participant's live turn; absent ⇒ every live turn in
  // the conversation (and the sole agent's, in a single-agent conversation).
  // `thread` scopes it as it does `attach`: a root cancels the turn answering in that thread, `null` the root's.
  z.object({
    op: z.literal('cancel'),
    agentId: z.string().uuid().optional(),
    thread: WebchatThreadId.nullable().optional()
  }),
  // The answer to an in-band elicitation card (the `elicitation` WebchatEvent). `value`
  // is the chosen option's wire value and `null` is Dismiss — the same shape as the Slack
  // `elicitation-choice` action below, so the two wires stay recognizably one design.
  // A multi-select card answers with the LIST of chosen values: widening this field rather
  // than adding a second one keeps the failure closed, since a daemon predating multi-select
  // rejects the whole op (the card stays live) instead of reading a stripped list as Dismiss.
  // A number card answers with a real number for the same reason it is one on the wire: the
  // accepted content must be the schema's type, and a numeric string would be a different one.
  // A multi-field FORM card answers with a value per field, keyed by property name — widening
  // this same field again for the same reason: a daemon predating forms rejects the record
  // outright (its card stays live) instead of reading a stripped sibling field as Dismiss.
  // `agentId` names the participant whose card this is; absent ⇒ the sole agent.
  z.object({
    op: z.literal('elicitation_choice'),
    requestId: z.string().min(1).max(200),
    value: z.union([
      z.string(),
      z.number(),
      z.array(z.string()).max(100),
      z
        .record(z.string().min(1).max(200), z.union([z.string(), z.number(), z.array(z.string()).max(100)]))
        // EMPTY is a real answer: a form of nothing but optional fields, all left alone, is
        // schema-valid content and the daemon's own accept check already takes it.
        .refine((v) => Object.keys(v).length <= ELICIT_FORM_WIRE_FIELD_CAP),
      z.null()
    ]),
    agentId: z.string().uuid().optional()
  }),
  // An API caller's answer to a `permission` event, stamped by the relay with the key's owner and whether that owner may allow it.
  z.object({
    op: z.literal('permission_choice'),
    requestId: z.string().uuid(),
    allow: z.boolean(),
    // False ⇒ an allow waits for an Agent editor instead; a refusal is always the caller's to make.
    mayAllow: z.boolean(),
    user: z.string().optional(),
    userId: z.string().optional(),
    agentId: z.string().uuid().optional()
  }),
  // A person's answer to a Fill card (computer-form-fill-and-vault.md §6): the values go to the desktop, never to the
  // model, the transcript or the CP. The relay stamps the author from its verified verdict; `cancel` declines.
  z.object({
    op: z.literal('fill_submit'),
    requestId: z.string().uuid(),
    values: z.array(ComputerFormValue).max(COMPUTER_FORM_FIELDS_MAX).optional(),
    cancel: z.literal(true).optional(),
    user: z.string().optional(),
    userId: z.string().optional(),
    // Stamped by the relay: the answering person's linked chat identities, matched against a chat requester.
    userIdentities: z.array(z.string().min(1).max(512)).max(8).optional(),
    agentId: z.string().uuid().optional()
  }),
  // The console's request to show a Fill card asked on a chat platform (§6): the daemon answers on this op's stream
  // with the card only for the person who asked, matched through the relay-stamped linked identities.
  z.object({
    op: z.literal('fill_open'),
    requestId: z.string().uuid(),
    user: z.string().optional(),
    userId: z.string().optional(),
    userIdentities: z.array(z.string().min(1).max(512)).max(8).optional(),
    agentId: z.string().uuid().optional()
  }),
  // One MCP App view's request to the daemon (webchat-mcp-apps.md §5). `callId` is browser-minted
  // and correlates the `app_rpc_result` event that answers it; `appId` names the live card the
  // view belongs to, and the daemon resolves BOTH against its own record of that conversation's
  // cards — the payload names what to do, never what it is allowed to reach.
  z.object({
    op: z.literal('app_rpc'),
    appId: z.string().min(1).max(200),
    callId: z.string().min(1).max(64),
    rpc: McpAppRpc,
    // Stamped by the RELAY from its verified verdict, exactly as a `turn`'s are and for the same
    // reason: a `ui/message` is delivered as the reader's own post, so its author may not be
    // something the frame — which is agent-authored HTML — gets to name.
    user: z.string().optional(),
    userId: z.string().optional(),
    agentId: z.string().uuid().optional()
  }),
  // The reader closed a frame. Distinct from a turn ending: the card settles as `closed` and its
  // bridge stops being served, which is the only way a view stops on the reader's say-so.
  z.object({
    op: z.literal('app_close'),
    appId: z.string().min(1).max(200),
    agentId: z.string().uuid().optional()
  }),
  // One dictated clip to transcribe (webchat-voice-input.md §4.1); `callId` is the RELAY's own id on this hop, which the daemon answers under.
  z.object({
    op: z.literal('transcribe'),
    callId: WebchatVoiceCallId,
    audio: WebchatVoiceClip,
    // Stamped by the RELAY from its verified verdict, as a `turn`'s are; the daemon counts use against them.
    user: z.string().optional(),
    userId: z.string().optional()
  }),
  z.object({ op: z.literal('close') })
])
export type RelayWebchatOp = z.infer<typeof RelayWebchatOp>

// R→D REQ → rd/ack. One inbound item, already routed: the relay names the target
// agent, so the daemon takes the explicit-agent short-circuit into dispatch —
// no local trigger arbitration (same precedent as webchat today).
export const RdMsgWebchat = z.object({
  source: z.literal('webchat'),
  agentId: z.string().uuid(), // explicit target (webchat names its agent)
  // Dedup scope: the daemon drops an already-seen (sessionKey, msgId). For
  // webchat, sessionKey == chatId (the conversation IS the session).
  sessionKey: z.string().min(1),
  msgId: z.string().min(1), // relay-minted idempotency key (unique per op)
  chatId: z.string().uuid(), // == conversationId (SessionKey.channel for 'webchat')
  // Session-targeted continuation: the CP-verified target session by its outward id (§1.1),
  // copied verbatim from the rc/verify verdict. Absent ⇒ today's behavior
  // (conversation-derived webchat session). Never originates in the browser.
  targetSessionId: z.string().min(1).optional(),
  // The member that recorded this conversation's session for the target agent (#2218): a daemon that is neither it nor a holder of the store it wrote to refuses the op rather than opening a fresh session under the same conversation. Absent ⇒ no session yet, or a relay that predates the field.
  recordedDaemonId: z.string().uuid().optional(),
  remoteMcp: WebchatRemoteMcpEntitlement.optional(),
  payload: RelayWebchatOp
})
export type RdMsgWebchat = z.infer<typeof RdMsgWebchat>

// ── shared-bot inbound (`im`) ────────────────────────────────────────────────

// ── shared-bot By decision routing (message-intake.md §6, decisions.md §7.4) ──

/** The relay advertises this in `rd/hello/ok` once it forwards routed conversations and serves `rd/route`. */
export const RD_DECISION_ROUTE_V1 = DECISION_ROUTING_FORWARD_V1_FEATURE

/** One agent placement on a shared bot as the relay resolved it from its own directory. */
export const RdRouteAgentRef = z.object({
  agentId: z.string().uuid(),
  daemonId: z.string().uuid(),
  integrationId: z.string().uuid()
})
export type RdRouteAgentRef = z.infer<typeof RdRouteAgentRef>

/** A constrained recipient, flagged participant from the relay's participant set (message-intake.md §6 step 3). */
export const RdRoutingConstraintEntry = RdRouteAgentRef.extend({
  participant: z.boolean(),
  via: z.enum(['mention', 'implicit'])
})
export type RdRoutingConstraintEntry = z.infer<typeof RdRoutingConstraintEntry>

/** Relay-minted on the one copy of a routed human message sent to its evaluation host. */
export const RdRoutingDisposition = z.object({
  evaluationDaemonId: z.string().uuid(),
  decisionId: z.string().min(1).max(128),
  constraint: z.array(RdRoutingConstraintEntry).max(64),
  // The bot's member directory for this conversation after the mute and gating fences.
  candidates: z.array(RdRouteAgentRef).max(64),
  relayId: z.string().uuid().optional()
})
export type RdRoutingDisposition = z.infer<typeof RdRoutingDisposition>

export const RdRouteEffect = z.enum([
  'participant',
  'kept',
  'selected',
  'default_agent',
  'fallback_constrained',
  'fallback_default'
])
export type RdRouteEffect = z.infer<typeof RdRouteEffect>

export const RdRouteResult = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('answered'),
    answer: DecisionAnswer,
    matchedRuleIds: z.array(z.string().min(1).max(128)).max(32),
    matchedKeys: z.array(z.string().min(1).max(64)).max(64),
    usedOtherwise: z.boolean()
  }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.enum(['timeout', 'capacity', 'credentials', 'provider', 'invalid_response', 'unsupported_input']),
    recovered: z.boolean().optional()
  }),
  z.object({ status: z.literal('not_evaluated'), reason: z.literal('all_participants') })
])
export type RdRouteResult = z.infer<typeof RdRouteResult>

/** The host's selection evidence for one forwarded target; usage stays on the host verdict so it counts once. */
export const RdRouteSelectionBody = z.object({
  selectionId: z.string().min(1).max(256),
  hostSeq: z.number().int().nonnegative(),
  decisionId: z.string().min(1).max(128),
  question: DecisionQuestion,
  requestedModel: z.string().min(1).max(128),
  actualModel: z.string().max(256).optional(),
  result: RdRouteResult,
  effect: RdRouteEffect,
  constrained: z.boolean(),
  targetAgentIds: z.array(z.string().min(1).max(128)).max(64),
  evaluatedMessageId: z.string().max(256),
  partial: z.object({
    partial: z.boolean(),
    reasons: z.array(z.string().max(64)).max(8),
    omittedMessages: z.number().int().nonnegative()
  })
})
export type RdRouteSelectionBody = z.infer<typeof RdRouteSelectionBody>

const BACKFILL_TEXT_MAX_BYTES = 16 * 1024
const BACKFILL_MAX_BYTES = 32 * 1024
const utf8Bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength

/** One observation-window row the host resends so a remote target's §5.2 background is complete. */
export const RdRouteBackfillRow = z.object({
  ts: z.string().min(1).max(128),
  thread: z.string().max(512).nullable(),
  sender: z.string().min(1).max(256),
  text: z.string().refine((text) => new TextEncoder().encode(text).byteLength <= BACKFILL_TEXT_MAX_BYTES),
  eventTimeUs: z.number().int().nonnegative().optional(),
  quoted: z.object({ sender: z.string().max(256).optional(), text: z.string().max(BACKFILL_TEXT_MAX_BYTES) }).optional()
})
export type RdRouteBackfillRow = z.infer<typeof RdRouteBackfillRow>

export const RdRouteBackfill = z
  .array(RdRouteBackfillRow)
  .max(50)
  .refine((rows) => utf8Bytes(rows) <= BACKFILL_MAX_BYTES, { message: 'Backfill must fit within 32 KiB.' })

/** Stamped by the relay on the target's `rd/msg`; `hostDaemonId` comes from the authenticated socket, never a frame. */
export const RdRouteSelection = RdRouteSelectionBody.extend({ hostDaemonId: z.string().uuid() })
export type RdRouteSelection = z.infer<typeof RdRouteSelection>

// Provider attachment metadata. The bytes NEVER cross this wire (or the relay):
// the daemon fetches them directly with its assigned provider token.
export const WireAttachment = PlatformAttachmentSchema
export type WireAttachment = PlatformAttachment

// The relay and direct daemon adapters share this pure normalized message model.
// The daemon explicitly enriches it with local-only runtime fields after receipt.
export const WireNormalizedMessage = NormalizedPlatformMessageSchema
export type WireNormalizedMessage = NormalizedPlatformMessage

// R→D REQ → rd/ack. One shared-bot inbound the relay already arbitrated: it names
// the target `agentId` + the `integrationId` the daemon replies through, so the
// daemon takes the explicit-agent short-circuit into dispatch (no local
// arbitration — the routing happened in the relay, §10). `msgId` is the platform
// event id (Slack event_id / TG update_id) — the idempotency key that survives a
// relay re-assign (§12). Dedup scope is (botId, sessionKey, msgId): separate bot
// assignments may receive the same platform event and must wake independently.
//
// When the sender is a VERIFIED AgentConnect agent, the relay additionally mints the
// `trusted*` block below. It lives OUTSIDE `payload` on purpose: `payload` carries the
// provider's own (untrusted) `agentAuthorship` claim, and the target must always be
// able to tell a relay assertion apart from a provider field (§8.2).
export const RdMsgIm = z.object({
  source: z.literal('im'),
  agentId: z.string().uuid(),
  sessionKey: z.string().min(1),
  msgId: z.string().min(1),
  botId: z.string().uuid(),
  integrationId: z.string().uuid(),
  chatId: z.string().optional(), // platform channel id (observability)
  payload: WireNormalizedMessage,
  // Slack's ephemeral proof that a USER ACTION triggered a search — the only way a bot token
  // may call the Data Access API. It rides OUTSIDE `payload` for the reason the `trusted*`
  // block does, and one more: the target persists `payload` to its durable inbox and replays
  // it after a restart, and a credential must never be written there. The target parks it in
  // memory, scoped to the message it arrived with, and forwards it to nobody.
  searchActionToken: z.string().min(1).optional(),
  // The bound Decision of a By decision candidate; only daemons advertising decision-trigger-v1 receive one.
  decisionId: z.string().min(1).max(128).optional(),
  // The author the relay VERIFIED after checking the provider event, the sending app's
  // AgentConnect ownership in this org+conversation, and that the claimed author is one
  // of the agents that identity represents. Absent ⇒ not an agent-authored message, or
  // authorship could not be proven exactly (a shared bot with no exact claim fails
  // closed and is never promoted to call-policy identity, §4).
  trustedFromAgentId: z.string().uuid().optional(),
  // The verified logical response this physical message belongs to, and the target(s)
  // the relay minted for this pre-addressed edge. The target never trusts provider
  // metadata to substitute a different agent; ordinary participant selection already
  // happened at the relay, while paired delivery keeps its exact tool-named target.
  trustedResponseId: z.string().min(1).optional(),
  trustedRecipientAgentIds: z.array(z.string().uuid()).max(64).optional(),
  // Correlates the visible half of a paired `toAgent + channel` send with the internal
  // wake that carries the authoritative call envelope (§3.2). The relay forwards the
  // verified pairing id but NEVER synthesizes or stores the envelope itself; the target
  // daemon owns the durable rendezvous, because both observations converge there.
  trustedAgentCallDeliveryId: z.string().min(1).optional(),
  // The DELIVERY depth for this edge, computed by the relay exactly once as verified
  // source depth + 1 and already cap-checked (§4.1 step 4). The target TERMINAL-verifies
  // its range and installs it as trusted active-turn call metadata WITHOUT incrementing
  // it a second time — double-counting here would halve the effective hop budget.
  trustedDeliveryHopCount: z.number().int().nonnegative().optional(),
  // WHICH cause applies to THIS target, because one body can explicitly join one agent
  // while existing peers receive implicit copies. The causes are not interchangeable at
  // `!stop`: a human mention clears the named target's mute, while implicit participants
  // stay silenced. Absent ⇒ 'mention' for compatibility with older relay frames.
  trustedRouteVia: z.enum(['mention', 'implicit']).optional(),
  // Routed conversation, relay → evaluation host only: the host records, evaluates once, and distributes.
  trustedRouting: RdRoutingDisposition.optional(),
  // Routed forward, relay → target: admit without evaluating; only daemons advertising decision-routing-v1 get one.
  trustedRouteSelection: RdRouteSelection.optional(),
  // With a routed forward: the host's observation-window rows, recorded before the message itself.
  backfill: RdRouteBackfill.optional()
})
export type RdMsgIm = z.infer<typeof RdMsgIm>

// One daemon-owned Slack interaction received by the shared app's relay HTTP edge.
// It remains typed inside rd/msg so status controls and message-card choices reuse the
// existing receipt, dedup, and relay→daemon delivery path.
export const RdSlackAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('app-home-opened'), channelId: z.string().min(1) }),
  // Slack's Assistant "new chat" in a DM: the daemon starts a fresh session where that DM appends.
  z.object({ kind: z.literal('assistant-thread-started'), channelId: z.string().min(1), threadTs: z.string().min(1) }),
  // Someone other than the bot joined a channel; the owning daemon checks whether it turned external (assistant-mode.md §5.3).
  z.object({
    kind: z.literal('member-joined'),
    channelId: z.string().min(1),
    userId: z.string().min(1),
    externallyShared: z.boolean().optional()
  }),
  // The bot itself joined a channel; the owning daemon may take a getting-to-know task (assistant-mode.md §5.13).
  z.object({ kind: z.literal('bot-joined'), channelId: z.string().min(1), inviter: z.string().min(1).optional() }),
  z.object({ kind: z.literal('open-config'), triggerId: z.string().min(1) }),
  z.object({
    kind: z.literal('open-config-for-thread'),
    triggerId: z.string().min(1),
    channelId: z.string().min(1),
    threadTs: z.string().min(1)
  }),
  // Slack's native agent-session Stop, addressed by conversation: the relay never sees a session
  // key on the event, so the daemon resolves the owning session exactly as Socket Mode does.
  z.object({
    kind: z.literal('agent-session-stopped'),
    channelId: z.string().min(1),
    threadTs: z.string().min(1),
    // The channel was archived, which also closes the task it holds; an older relay never says so.
    archived: z.literal(true).optional()
  }),
  z.object({ kind: z.literal('set-model'), model: z.string().min(1) }),
  z.object({ kind: z.literal('set-effort'), effort: z.string().min(1) }),
  z.object({ kind: z.literal('set-permission-mode'), permissionMode: z.string().min(1) }),
  z.object({ kind: z.literal('set-fast'), fastMode: z.boolean() }),
  z.object({ kind: z.literal('set-output'), outputMode: z.enum(['none', 'minimal', 'low', 'medium', 'high']) }),
  z.object({ kind: z.literal('cancel') }),
  z.object({ kind: z.literal('permission-choice'), requestId: z.string().min(1), optionId: z.string() }),
  z.object({ kind: z.literal('elicitation-choice'), requestId: z.string().min(1), value: z.string().nullable() }),
  // An input-block card's Confirm: a select, a checkbox list and a typed box each never submit on
  // their own, so the reader taps a button and `fields` is every field read out of THAT tap's own
  // message state (`elicitFormViewValues`), keyed by the field's own block id. Carrying the
  // snapshot is what makes the verb self-contained — nothing is tracked between interactions, so
  // one reader's entries can never be submitted as another's answer, and the ordering of two
  // interactions cannot change what is confirmed. The relay forwards no field CHANGE at all: it
  // acks Slack and keeps nothing. A blank optional input is simply absent, and the record is
  // re-validated whole against the card, so nothing here is trusted.
  z.object({
    kind: z.literal('elicitation-confirm'),
    requestId: z.string().min(1),
    fields: z
      .record(z.string().min(1).max(200), z.union([z.string(), z.array(z.string()).max(100)]))
      .refine((v) => Object.keys(v).length <= ELICIT_FORM_WIRE_FIELD_CAP)
  })
])
export type RdSlackAction = z.infer<typeof RdSlackAction>

/** The provider-authenticated body of one Lark / Feishu `card.action.trigger`.
 * The daemon deliberately resolves the opaque message id against its local active-card
 * map instead of trusting relay-supplied session coordinates. */
export const WireFeishuCardActionTarget = z.object({
  v: z.literal(1),
  agentId: z.string().uuid(),
  integrationId: z.string().uuid()
})
export type WireFeishuCardActionTarget = z.infer<typeof WireFeishuCardActionTarget>

export const WireFeishuCardActionValue = z.object({
  action: z.string(),
  target: WireFeishuCardActionTarget.optional()
})
export type WireFeishuCardActionValue = z.infer<typeof WireFeishuCardActionValue>

export const WireFeishuCardActionEvent = z.object({
  context: z
    .object({
      open_message_id: z.string().optional(),
      open_chat_id: z.string().optional()
    })
    .optional(),
  open_message_id: z.string().optional(),
  open_chat_id: z.string().optional(),
  operator: z
    .object({
      open_id: z.string().optional(),
      user_id: z.string().optional(),
      union_id: z.string().optional(),
      name: z.string().optional()
    })
    .optional(),
  action: z
    .object({
      value: z.unknown().optional(),
      tag: z.string().optional(),
      name: z.string().optional(),
      option: z.string().optional(),
      /** Every named control inside a submitted CardKit `form`, keyed by its own `name`. Present
       *  only on a form submit; a plain button carries its payload in `value` as it always has.
       *  Values are unknown by design — a text input answers with a string, a select with one or
       *  a list — and the FIELD each belongs to is what says which. */
      form_value: z.record(z.string(), z.unknown()).optional()
    })
    .optional()
})
export type WireFeishuCardActionEvent = z.infer<typeof WireFeishuCardActionEvent>

export const WireFeishuCardActionResponse = z.object({
  toast: z
    .object({
      type: z.enum(['info', 'success', 'warning', 'error']),
      content: z.string()
    })
    .optional()
})
export type WireFeishuCardActionResponse = z.infer<typeof WireFeishuCardActionResponse>

/** A verified Google Chat click on an elicitation card, as the relay forwards it in a `platform_action` payload. */
export const WireGoogleChatCardAction = z.object({
  /** The action the button's `agentconnect.action` parameter named. */
  function: z.string().min(1),
  parameters: z.record(z.string(), z.string()),
  /** Every input widget on the card, by its `name`, as `commonEventObject.formInputs` carried it. */
  formInputs: z.record(z.string(), z.array(z.string())),
  /** The card message's `spaces/…/messages/…` name, when the event carried it. */
  message: z.string().min(1).optional(),
  /** The clicking user's display name, which a settled card names them by. Presentation only. */
  userName: z.string().min(1).max(256).optional()
})
export type WireGoogleChatCardAction = z.infer<typeof WireGoogleChatCardAction>

/** The longest relay conversation ticket (teams-integration.md §8.5): a conversation ID and service URL, encoded, plus a MAC. */
export const MSTEAMS_TICKET_MAX = 2048

/** A verified Microsoft Teams `adaptiveCard/action` invoke, as the relay forwards it in a `platform_action` payload (teams-integration.md §4.4). */
export const WireMsTeamsCardAction = z.object({
  /** The `Action.Execute` verb the button named. */
  verb: z.string().min(1).max(256),
  /** The button's `data` as the card carried it; the daemon re-checks its token before acting on it. */
  data: z.record(z.string(), z.unknown()),
  /** The card's own activity ID (the invoke's `replyToId`), the message the daemon replaces. */
  cardActivityId: z.string().min(1),
  /** The raw conversation ID, `;messageid=<root>` included for a channel thread. */
  conversationId: z.string().min(1),
  /** The regional Bot Connector origin the token vouched for, where the card update goes. */
  serviceUrl: z.string().url(),
  /** The clicker's Entra object ID, the tenant-scoped person; absent records an unknown actor. */
  aadObjectId: z.string().min(1).optional(),
  /** The clicker's bot-specific `29:…` ID. */
  userId: z.string().min(1),
  /** The clicker's display name, which a settled card names them by. Presentation only. */
  userName: z.string().min(1).max(256).optional(),
  /** The relay's ticket for the conversation, on a deployment app's row only (§8.5). */
  ticket: z.string().min(1).max(MSTEAMS_TICKET_MAX).optional()
})
export type WireMsTeamsCardAction = z.infer<typeof WireMsTeamsCardAction>

/** R→D `platform_action` payload for a person's answer to a bot's file consent card in a 1:1 chat (teams-integration.md §4.8). */
export const WireMsTeamsFileConsent = z.object({
  kind: z.literal('file-consent'),
  action: z.enum(['accept', 'decline']),
  /** The daemon's own ID for the pending file, which the card's accept and decline contexts carried back. */
  uploadId: z.string().min(1).max(128),
  /** The 1:1 chat's conversation ID, which must be the one the card was posted in. */
  conversationId: z.string().min(1),
  /** The regional Bot Connector origin the token vouched for, where the file card goes. */
  serviceUrl: z.string().url(),
  /** The answering person's bot-specific `29:…` ID. */
  userId: z.string().min(1),
  /** On accept: the person's OneDrive upload session and the file's place there. */
  upload: z
    .object({
      uploadUrl: z.string().url().max(4096),
      contentUrl: z.string().url().max(4096),
      name: z.string().min(1).max(256),
      uniqueId: z.string().min(1).max(256).optional(),
      fileType: z.string().min(1).max(32).optional()
    })
    .optional(),
  /** The relay's ticket for the conversation, on a deployment app's row only (§8.5). */
  ticket: z.string().min(1).max(MSTEAMS_TICKET_MAX).optional()
})
export type WireMsTeamsFileConsent = z.infer<typeof WireMsTeamsFileConsent>

/** The most people one forwarded Teams member join names; Teams batches a roster change into one activity. */
export const MSTEAMS_MEMBERS_ADDED_MAX = 50

/** R→D `platform_action` payload for people added to a Teams conversation, each looked up for a guest or another organization (assistant-mode.md §5.3). */
export const WireMsTeamsMembersAdded = z.object({
  kind: z.literal('members-added'),
  /** The conversation the roster changed in, `;messageid=` stripped: a channel, a chat, or the team's General channel. */
  conversationId: z.string().min(1),
  /** The regional Bot Connector origin the token vouched for, where the member lookup goes. */
  serviceUrl: z.string().url(),
  /** The team, when the change was to a team or one of its channels. */
  teamId: z.string().min(1).optional(),
  /** Whether people joined the whole team, which reaches every standard channel, rather than one channel or chat. */
  teamWide: z.boolean(),
  /** Each added person's bot-specific `29:…` ID, and their Entra object ID where Teams sent one. */
  members: z
    .array(z.object({ id: z.string().min(1), aadObjectId: z.string().min(1).optional() }))
    .min(1)
    .max(MSTEAMS_MEMBERS_ADDED_MAX),
  /** The relay's tickets for the conversation and its team, on a deployment app's row only (§8.5). */
  ticket: z.string().min(1).max(MSTEAMS_TICKET_MAX).optional(),
  teamTicket: z.string().min(1).max(MSTEAMS_TICKET_MAX).optional()
})
export type WireMsTeamsMembersAdded = z.infer<typeof WireMsTeamsMembersAdded>

/** R→D `platform_action` payload for the bot itself being added to a Teams conversation, which the daemon welcomes once. */
export const WireMsTeamsBotAdded = z.object({
  kind: z.literal('bot-added'),
  /** The conversation the bot joined, `;messageid=` stripped: a 1:1 chat, a group chat, or the channel it was added in. */
  conversationId: z.string().min(1),
  /** The regional Bot Connector origin the token vouched for, where the welcome is posted. */
  serviceUrl: z.string().url(),
  scope: z.enum(['personal', 'groupChat', 'channel']),
  /** The team, when the bot was added to a team or one of its channels. */
  teamId: z.string().min(1).optional(),
  /** Whether the bot was added to the whole team, which puts it in every standard channel; absent from older relays. */
  teamWide: z.boolean().optional(),
  /** The person who added the bot, whom a group or channel welcome mentions. */
  addedBy: z.object({ id: z.string().min(1), name: z.string().min(1).max(256).optional() }).optional(),
  /** The relay's tickets for the conversation and its team, on a deployment app's row only (§8.5). */
  ticket: z.string().min(1).max(MSTEAMS_TICKET_MAX).optional(),
  teamTicket: z.string().min(1).max(MSTEAMS_TICKET_MAX).optional()
})
export type WireMsTeamsBotAdded = z.infer<typeof WireMsTeamsBotAdded>

const MsTeamsTicket = z.string().min(1).max(MSTEAMS_TICKET_MAX)
// A path segment the relay encodes; a dot segment would be collapsed out of the operation's path.
const msTeamsSegment = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value !== '.' && value !== '..', 'a dot segment is not an ID')
const MsTeamsConversationId = msTeamsSegment(512)
const MsTeamsItemId = msTeamsSegment(256)

/** A deployment Teams app's Bot Connector call in an `rd/platform/request` (teams-integration.md §8.5): a fixed set, whose URL and body the relay builds from the ticket. */
export const WireMsTeamsCall = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('post-activity'),
    ticket: MsTeamsTicket,
    conversationId: MsTeamsConversationId,
    activity: z.record(z.string(), z.unknown())
  }),
  z.object({
    op: z.literal('update-activity'),
    ticket: MsTeamsTicket,
    conversationId: MsTeamsConversationId,
    activityId: MsTeamsItemId,
    activity: z.record(z.string(), z.unknown())
  }),
  z.object({
    op: z.literal('delete-activity'),
    ticket: MsTeamsTicket,
    conversationId: MsTeamsConversationId,
    activityId: MsTeamsItemId
  }),
  z.object({
    op: z.literal('get-member'),
    ticket: MsTeamsTicket,
    conversationId: MsTeamsConversationId,
    memberId: MsTeamsItemId
  }),
  z.object({
    op: z.literal('get-paged-members'),
    ticket: MsTeamsTicket,
    conversationId: MsTeamsConversationId,
    continuationToken: z.string().min(1).max(4096).optional()
  }),
  z.object({ op: z.literal('get-team'), ticket: MsTeamsTicket, teamId: MsTeamsConversationId }),
  z.object({ op: z.literal('get-team-conversations'), ticket: MsTeamsTicket, teamId: MsTeamsConversationId }),
  // A 1:1 chat with one member; the relay names the bot and the row's tenant itself.
  z.object({ op: z.literal('create-conversation'), ticket: MsTeamsTicket, memberId: MsTeamsItemId }),
  // An app-only Microsoft Graph token for the row's own tenant, which the daemon then calls Graph with.
  z.object({ op: z.literal('graph-token') })
])
export type WireMsTeamsCall = z.infer<typeof WireMsTeamsCall>

/** What the relay answers a {@link WireMsTeamsCall} with: Microsoft's status and JSON body, and tickets for conversations the answer named. */
export const WireMsTeamsCallResult = z.object({
  status: z.number().int().min(100).max(599),
  body: z.record(z.string(), z.unknown()).optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  /** Conversation ID → ticket, for a conversation the call opened or a team's channel it listed. */
  tickets: z.record(z.string(), MsTeamsTicket).optional()
})
export type WireMsTeamsCallResult = z.infer<typeof WireMsTeamsCallResult>

/** The most bytes one pasted image's download carries, whatever a daemon's own limit. */
export const MSTEAMS_MEDIA_MAX_BYTES = 64 * 1024 * 1024

/** A deployment app's row asks the relay for a short-lived URL to stream one pasted image (teams-integration.md §4.8); `ticket` is the relay's own signature over the image's URL, from the message that carried it. */
export const WireMsTeamsMediaTicketCall = z.object({
  op: z.literal('media-ticket'),
  url: z.string().url().max(4096),
  ticket: MsTeamsTicket,
  maxBytes: z.number().int().positive().max(MSTEAMS_MEDIA_MAX_BYTES)
})
export type WireMsTeamsMediaTicketCall = z.infer<typeof WireMsTeamsMediaTicketCall>

/** The relay's answer: the URL to GET the bytes from. */
export const WireMsTeamsMediaTicketResult = z.object({ url: z.string().url().max(8192) })
export type WireMsTeamsMediaTicketResult = z.infer<typeof WireMsTeamsMediaTicketResult>

// The alphabet the message normalizer takes Google's names in; a whole dot segment would be collapsed out of the operation's path.
const GOOGLE_CHAT_SEGMENT = '[A-Za-z0-9._-]{1,256}'
const googleChatName = (pattern: string) =>
  z
    .string()
    .regex(new RegExp(`^${pattern}$`))
    .refine((name) => name.split('/').every((part) => part !== '.' && part !== '..'), 'a dot segment is not an ID')
const GoogleChatSpaceName = googleChatName(`spaces/${GOOGLE_CHAT_SEGMENT}`)
const GoogleChatMessageName = googleChatName(`spaces/${GOOGLE_CHAT_SEGMENT}/messages/${GOOGLE_CHAT_SEGMENT}`)
const GoogleChatThreadName = googleChatName(`spaces/${GOOGLE_CHAT_SEGMENT}/threads/${GOOGLE_CHAT_SEGMENT}`)
const GoogleChatUserName = googleChatName(`users/${GOOGLE_CHAT_SEGMENT}`)
const GoogleChatAttachmentName = googleChatName(
  `spaces/${GOOGLE_CHAT_SEGMENT}/messages/${GOOGLE_CHAT_SEGMENT}/attachments/${GOOGLE_CHAT_SEGMENT}`
)
const GoogleChatClientId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
const GoogleChatCards = z.array(z.record(z.string(), z.unknown())).max(100)
const GoogleChatText = z.string().max(40_000)

/** A deployment Google Chat app's Chat API call in an `rd/platform/request` (google-chat-integration.md §10.10): a fixed set, whose URL and body the relay builds, each inside the row's own Workspace customer. */
export const WireGoogleChatCall = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('create-message'),
    space: GoogleChatSpaceName,
    requestId: GoogleChatClientId,
    messageId: GoogleChatClientId.optional(),
    thread: GoogleChatThreadName.optional(),
    text: GoogleChatText.optional(),
    cardsV2: GoogleChatCards.optional(),
    fallbackText: GoogleChatText.optional(),
    privateViewer: GoogleChatUserName.optional()
  }),
  z.object({ op: z.literal('patch-text'), message: GoogleChatMessageName, text: GoogleChatText }),
  z.object({ op: z.literal('patch-cards'), message: GoogleChatMessageName, cardsV2: GoogleChatCards }),
  z.object({ op: z.literal('delete-message'), message: GoogleChatMessageName }),
  z.object({ op: z.literal('get-message'), message: GoogleChatMessageName }),
  z.object({ op: z.literal('get-attachment'), attachment: GoogleChatAttachmentName }),
  z.object({ op: z.literal('get-space'), space: GoogleChatSpaceName }),
  z.object({ op: z.literal('list-dm-humans'), space: GoogleChatSpaceName }),
  z.object({
    op: z.literal('list-members'),
    space: GoogleChatSpaceName,
    pageToken: z.string().min(1).max(4096).optional()
  }),
  z.object({ op: z.literal('find-direct-message'), user: GoogleChatUserName }),
  z.object({ op: z.literal('list-spaces'), pageToken: z.string().min(1).max(4096).optional() })
])
export type WireGoogleChatCall = z.infer<typeof WireGoogleChatCall>

/** What the relay answers a {@link WireGoogleChatCall} with: Google's status and JSON body. */
export const WireGoogleChatCallResult = z.object({
  status: z.number().int().min(100).max(599),
  body: z.record(z.string(), z.unknown()).optional(),
  retryAfterMs: z.number().int().nonnegative().optional()
})
export type WireGoogleChatCallResult = z.infer<typeof WireGoogleChatCallResult>

/** A Google Chat attachment's resource name, by which a direct download and a relay ticket both name the file. */
export const WireGoogleChatAttachmentName = GoogleChatAttachmentName

/** The most bytes one attachment download carries, whatever a daemon's own limit. */
export const GOOGLE_CHAT_MEDIA_MAX_BYTES = 64 * 1024 * 1024

/** A deployment app's row asks the relay for a short-lived ticket to stream one uploaded attachment (§5); the relay fences the attachment's Space first. */
export const WireGoogleChatMediaTicketCall = z.object({
  op: z.literal('media-ticket'),
  attachment: GoogleChatAttachmentName,
  maxBytes: z.number().int().positive().max(GOOGLE_CHAT_MEDIA_MAX_BYTES)
})
export type WireGoogleChatMediaTicketCall = z.infer<typeof WireGoogleChatMediaTicketCall>

/** The relay's answer: the URL to GET the bytes from on success, else Google's own status for the attachment read. */
export const WireGoogleChatMediaTicketResult = z.object({
  status: z.number().int().min(100).max(599),
  url: z.string().url().max(8192).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
  retryAfterMs: z.number().int().nonnegative().optional()
})
export type WireGoogleChatMediaTicketResult = z.infer<typeof WireGoogleChatMediaTicketResult>

/** An attachment resource's uploaded-content reference; a Drive file has none (§5). */
export function googleChatUploadedResourceName(attachment: Record<string, unknown> | undefined): string | undefined {
  if (!attachment || attachment.source === 'DRIVE_FILE') return undefined
  const ref = attachment.attachmentDataRef
  const name =
    ref !== null && typeof ref === 'object' && !Array.isArray(ref)
      ? (ref as Record<string, unknown>).resourceName
      : undefined
  return typeof name === 'string' && /^\S{1,4096}$/.test(name) ? name : undefined
}

/** The `media.download` request for an uploaded attachment's resource name. */
export function googleChatMediaRequest(resourceName: string): GoogleChatHttpRequest {
  return { method: 'GET', path: `media/${encodeGoogleChatName(resourceName)}`, query: { alt: 'media' } }
}

/** One Chat API request, relative to the API root. */
export interface GoogleChatHttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  path: string
  query?: Record<string, string>
  body?: Record<string, unknown>
}

const GOOGLE_CHAT_SPACES_PAGE_SIZE = 100
const encodeGoogleChatName = (name: string) => name.split('/').map(encodeURIComponent).join('/')

/** The one request each call makes, on the daemon with an organization's own key and on the relay with the deployment's: a call never names a path. */
export function googleChatCallRequest(call: WireGoogleChatCall): GoogleChatHttpRequest {
  switch (call.op) {
    case 'create-message':
      return {
        method: 'POST',
        path: `${encodeGoogleChatName(call.space)}/messages`,
        query: {
          ...(call.messageId ? { messageId: call.messageId } : {}),
          requestId: call.requestId,
          ...(call.thread ? { messageReplyOption: 'REPLY_MESSAGE_OR_FAIL' } : {})
        },
        body: {
          ...(call.text !== undefined ? { text: call.text, markupSyntax: GOOGLE_CHAT_MARKUP } : {}),
          ...(call.cardsV2 ? { cardsV2: call.cardsV2 } : {}),
          ...(call.fallbackText ? { fallbackText: call.fallbackText } : {}),
          ...(call.thread ? { thread: { name: call.thread } } : {}),
          ...(call.privateViewer ? { privateMessageViewer: { name: call.privateViewer } } : {})
        }
      }
    case 'patch-text':
      return {
        method: 'PATCH',
        path: encodeGoogleChatName(call.message),
        query: { updateMask: 'text' },
        body: { text: call.text, markupSyntax: GOOGLE_CHAT_MARKUP }
      }
    case 'patch-cards':
      return {
        method: 'PATCH',
        path: encodeGoogleChatName(call.message),
        query: { updateMask: 'cardsV2' },
        body: { cardsV2: call.cardsV2 }
      }
    case 'delete-message':
      return { method: 'DELETE', path: encodeGoogleChatName(call.message) }
    case 'get-message':
      return { method: 'GET', path: encodeGoogleChatName(call.message) }
    case 'get-attachment':
      return { method: 'GET', path: encodeGoogleChatName(call.attachment) }
    case 'get-space':
      return { method: 'GET', path: encodeGoogleChatName(call.space) }
    case 'list-dm-humans':
      return {
        method: 'GET',
        path: `${encodeGoogleChatName(call.space)}/members`,
        query: { pageSize: '2', filter: 'member.type = "HUMAN"' }
      }
    case 'list-members':
      return {
        method: 'GET',
        path: `${encodeGoogleChatName(call.space)}/members`,
        query: {
          pageSize: '100',
          filter: 'member.type = "HUMAN"',
          ...(call.pageToken ? { pageToken: call.pageToken } : {})
        }
      }
    case 'find-direct-message':
      return { method: 'GET', path: 'spaces:findDirectMessage', query: { name: call.user } }
    case 'list-spaces':
      return {
        method: 'GET',
        path: 'spaces',
        query: {
          pageSize: String(GOOGLE_CHAT_SPACES_PAGE_SIZE),
          ...(call.pageToken ? { pageToken: call.pageToken } : {})
        }
      }
  }
}

/** The longest relay mail ticket (email-integration.md §6.2): an encoded thread key, an issue time and a MAC. */
export const EMAIL_TICKET_MAX = 2048
/** The longest message ID the wire carries; a longer one is dropped from a chain and refused as a mail's own. */
export const EMAIL_MESSAGE_ID_MAX = 512
/** The most message IDs of one `References` chain the wire carries, and the most a reply sends (§6.1). */
export const EMAIL_REFERENCES_MAX = 50
/** The most `To` and `Cc` addresses of one mail together, the provider's limit on a send (§2.1). */
export const EMAIL_RECIPIENTS_MAX = 50
/** The most attachments of one mail the wire names; none is delivered (§5.4). */
export const EMAIL_ATTACHMENTS_MAX = 50
/** The most characters of a mail's calendar part the wire carries; the relay drops a part over this many UTF-8 bytes, never cuts it. */
export const EMAIL_CALENDAR_TEXT_MAX = 65_536
/** The longest calendar `METHOD` the wire carries, upper-cased (`REQUEST`, `CANCEL`). */
export const EMAIL_CALENDAR_METHOD_MAX = 32
export const EMAIL_CALENDAR_METHOD_PATTERN = /^[A-Z0-9-]+$/
/** The most characters of a reply's plain text and of its HTML; the frame limit still bounds the whole request. */
export const EMAIL_SEND_TEXT_MAX = 40_000
export const EMAIL_SEND_HTML_MAX = 120_000
/** The most files one started mail carries (§6.4). */
export const EMAIL_SEND_ATTACHMENTS_MAX = 10
/** Their decoded bytes together, so the mail stays under the provider's 5 MiB message limit with its bodies and base64's growth. */
export const EMAIL_SEND_ATTACHMENT_BYTES_MAX = 3 * 1024 * 1024
const EMAIL_SEND_ATTACHMENT_BASE64_MAX = Math.ceil(EMAIL_SEND_ATTACHMENT_BYTES_MAX / 3) * 4

/** A canonical address: lower-cased ASCII `local@domain` with no display name and no quoting, so it can key a conversation. */
export const EMAIL_ADDRESS_PATTERN = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/
/** A message ID without its angle brackets, which RFC 5322 does not count as part of the ID. */
export const EMAIL_MESSAGE_ID_PATTERN = /^[^\s<>]+$/

const EmailAddress = z.string().max(320).regex(EMAIL_ADDRESS_PATTERN)
const EmailMessageId = z.string().max(EMAIL_MESSAGE_ID_MAX).regex(EMAIL_MESSAGE_ID_PATTERN)
// One header's text; a line break in it would add a header to the mail the relay builds.
const emailHeaderText = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[^\r\n]*$/)

/** One file of a started mail, its bytes in standard base64; the relay hands it to the provider as an attachment. */
export const WireEmailAttachment = z.object({
  name: emailHeaderText(256).min(1),
  type: emailHeaderText(128).min(1),
  content: z
    .string()
    .min(1)
    .max(EMAIL_SEND_ATTACHMENT_BASE64_MAX)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
})
export type WireEmailAttachment = z.infer<typeof WireEmailAttachment>

/** The relay's ticket for one mail thread (§6.2): `e1.<thread key, base64url>.<issue time, epoch milliseconds>.<MAC, base64url>`; only the relay mints and verifies one. */
export const WireEmailTicket = z
  .string()
  .max(EMAIL_TICKET_MAX)
  .regex(/^e1\.[A-Za-z0-9_-]+\.[0-9]{1,15}\.[A-Za-z0-9_-]+$/)
export type WireEmailTicket = z.infer<typeof WireEmailTicket>

/** The subaddress tag a daemon mints for a mail its agent starts (§6.4): 20 lower-case base32 characters, which fit beside the longest name in a 64-character local part. */
export const EMAIL_STARTED_TAG_PATTERN = /^[a-z2-7]{20}$/
export const WireEmailStartedTag = z.string().regex(EMAIL_STARTED_TAG_PATTERN)
export type WireEmailStartedTag = z.infer<typeof WireEmailStartedTag>

/** One address of a mail's `From`, `To` or `Cc`, with the display name its header carried. Presentation only. */
export const WireEmailMailbox = z.object({ address: EmailAddress, name: emailHeaderText(256).optional() })
export type WireEmailMailbox = z.infer<typeof WireEmailMailbox>

/** The first `text/calendar` or `application/ics` part of a mail, inline or attached, as text with its `method` parameter (meeting-notetaker.md §7). */
export const WireEmailCalendar = z.object({
  method: z.string().min(1).max(EMAIL_CALENDAR_METHOD_MAX).regex(EMAIL_CALENDAR_METHOD_PATTERN).optional(),
  text: z.string().min(1).max(EMAIL_CALENDAR_TEXT_MAX)
})
export type WireEmailCalendar = z.infer<typeof WireEmailCalendar>

/** A mail's header fields as the relay parsed them, carried as `adapterExt.email` (§5.1, §5.2, §5.4); the daemon resolves the thread and the conversation from these. */
export const WireEmailAdapterExt = z.object({
  from: WireEmailMailbox,
  to: z.array(WireEmailMailbox).max(EMAIL_RECIPIENTS_MAX),
  cc: z.array(WireEmailMailbox).max(EMAIL_RECIPIENTS_MAX),
  /** How many `To` and `Cc` entries could not be read as an address: each still makes the thread a group, and none can be sent a reply (§5.2). */
  unreadableRecipients: z.number().int().positive().max(EMAIL_RECIPIENTS_MAX).optional(),
  subject: emailHeaderText(998),
  /** The `Date` header as written: the sender's clock, never an ordering input. */
  date: emailHeaderText(128).optional(),
  messageId: EmailMessageId,
  inReplyTo: EmailMessageId.optional(),
  /** The `References` chain, oldest first. */
  references: z.array(EmailMessageId).max(EMAIL_REFERENCES_MAX),
  /** The message or its body was cut before the agent read it. */
  truncated: z.boolean().optional(),
  attachments: z
    .array(z.object({ name: emailHeaderText(256), type: emailHeaderText(128), size: z.number().int().nonnegative() }))
    .max(EMAIL_ATTACHMENTS_MAX),
  /** The mail's calendar part; sent only to a daemon listing `email-calendar-v1`. */
  calendar: WireEmailCalendar.optional(),
  /** An automatic mail, forwarded only because its calendar part cancels an event (§4 step 1): never a turn, never answered. */
  automatic: z.literal(true).optional(),
  /** The relay's ticket for the thread, which a reply is sent with; never set by the normalizer. */
  ticket: WireEmailTicket.optional(),
  /** The envelope recipient's subaddress tag, when it has the shape of one a daemon mints for a started mail (§5.1); set by the relay. */
  tag: WireEmailStartedTag.optional(),
  /** Set by the daemon when it admits the sender as someone outside the organization (§4.1); never by the relay. */
  outsider: z.literal(true).optional()
})
export type WireEmailAdapterExt = z.infer<typeof WireEmailAdapterExt>

/** A mail call in an `rd/platform/request` (email-integration.md §6.2): the relay builds the provider request itself and takes `From` from the assignment. */
export const WireEmailCall = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('send'),
    ticket: WireEmailTicket,
    /** The answered mail's sender and recipients the ticket was minted over, restated because the ticket carries only their MAC. */
    audience: z
      .array(EmailAddress)
      .min(1)
      .max(EMAIL_RECIPIENTS_MAX + 1),
    to: z.array(EmailAddress).min(1).max(EMAIL_RECIPIENTS_MAX),
    cc: z.array(EmailAddress).max(EMAIL_RECIPIENTS_MAX - 1),
    /** The agent's name, shown beside the assignment's address in `From` (§6.1); the address is never the request's. */
    fromName: emailHeaderText(256).optional(),
    subject: emailHeaderText(998),
    inReplyTo: EmailMessageId,
    /** The answered mail's chain with its own ID appended, oldest first. */
    references: z.array(EmailMessageId).max(EMAIL_REFERENCES_MAX),
    text: z.string().min(1).max(EMAIL_SEND_TEXT_MAX),
    html: z.string().min(1).max(EMAIL_SEND_HTML_MAX),
    /** The reply reaches someone outside the organization, so it draws on the outside budget, not the member reply budgets (§6.4). */
    outside: z.boolean().optional()
  }),
  // A mail the agent starts (§6.4): no ticket, so the relay bounds it by its recipient rules and the outside budget, and builds `From` and `Reply-To` itself.
  z.object({
    op: z.literal('start'),
    /** The tag of the new thread, which the relay puts in `Reply-To` as `<name>+<tag>@<domain>`. */
    tag: WireEmailStartedTag,
    to: z.array(EmailAddress).min(1).max(EMAIL_RECIPIENTS_MAX),
    cc: z.array(EmailAddress).max(EMAIL_RECIPIENTS_MAX - 1),
    fromName: emailHeaderText(256).optional(),
    subject: emailHeaderText(998).min(1),
    text: z.string().min(1).max(EMAIL_SEND_TEXT_MAX),
    html: z.string().min(1).max(EMAIL_SEND_HTML_MAX),
    /** Only in a body posted to `EMAIL_SEND_PATH`, never in a frame. */
    attachments: z
      .array(WireEmailAttachment)
      .min(1)
      .max(EMAIL_SEND_ATTACHMENTS_MAX)
      .refine(
        (files) => files.reduce((sum, file) => sum + file.content.length, 0) <= EMAIL_SEND_ATTACHMENT_BASE64_MAX,
        'the attachments exceed the size limit'
      )
      .optional()
  })
])
export type WireEmailCall = z.infer<typeof WireEmailCall>

/** A daemon's ask for a ticket to post one started mail with attachments over HTTP (§6.4), since its files do not fit a frame. */
export const WireEmailSendTicketCall = z.object({
  op: z.literal('send-ticket'),
  /** The started mail's tag; the ticket admits a post of that mail alone. */
  tag: WireEmailStartedTag
})
export type WireEmailSendTicketCall = z.infer<typeof WireEmailSendTicketCall>

/** The relay's answer to `send-ticket`: the URL to post the `start` call to, which answers with the `rd/platform/reply` a frame would have carried. */
export const WireEmailSendTicketResult = z.object({ url: z.string().url().max(8192) })
export type WireEmailSendTicketResult = z.infer<typeof WireEmailSendTicketResult>

/** The longest note a Teams card click's ack may hand the relay to show the clicker. */
export const MSTEAMS_CARD_NOTE_MAX = 500

/** The `rd/ack` `response` for a Teams card click: the words only the clicker is told under the card, in place of the generic note. */
export const WireMsTeamsCardActionResponse = z.object({
  note: z.string().min(1).max(MSTEAMS_CARD_NOTE_MAX)
})
export type WireMsTeamsCardActionResponse = z.infer<typeof WireMsTeamsCardActionResponse>

/** R→D `platform_action` payload for a clicked Mattermost interactive attachment button. */
export const WireMattermostCardAction = z.object({
  postId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  channelId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  teamId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  userId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  userName: z.string().max(128).optional(),
  kind: z.enum(['approval', 'elicit', 'capability', 'draft']),
  requestId: z.string().min(1).max(128),
  option: z.number().int().min(0).max(99).optional(),
  token: z.string().max(128).nullable().optional(),
  cardId: z.string().uuid().optional(),
  generation: z.number().int().positive().optional()
})
export type WireMattermostCardAction = z.infer<typeof WireMattermostCardAction>

/** The `rd/ack` `response` for a Mattermost button click: ephemeral text shown only to the clicker. */
export const WireMattermostCardActionResponse = z.object({
  ephemeralText: z.string().min(1).max(MATTERMOST_CARD_NOTE_MAX).optional()
})
export type WireMattermostCardActionResponse = z.infer<typeof WireMattermostCardActionResponse>

/**
 * R→D REQ → rd/ack (§6.6). The ONE platform-interaction envelope replacing the
 * per-platform `slack_action` / `feishu_action` members: the ENVELOPE is
 * core-typed — the routing fields relay core needs plus the dedup identity —
 * and the PAYLOAD is opaque to relay core. The relay-side platform module
 * parsed the provider interaction and minted `msgId`; the SAME platform's
 * daemon-side module decodes `payload` into StatusAction / PermissionChoice /
 * Elicitation calls. Reader-first: this build ACCEPTS the member while the
 * relay keeps emitting the legacy members; the emission flips after the next
 * fleet cycle and the legacy members retire after that. Dedup scope is
 * (botId, sessionKey, msgId), identical to the legacy members — the daemon
 * replays the prior ack on retransmit, and fencing is unaffected.
 */
export const RdMsgPlatformAction = z.object({
  source: z.literal('platform_action'),
  platformId: z.string().min(1),
  agentId: z.string().uuid(),
  sessionKey: z.string().min(1),
  msgId: z.string().min(1),
  botId: z.string().uuid(),
  integrationId: z.string().uuid(),
  // The platform user who tapped it (attribution); optional — absent records as
  // an unknown actor, never a fabricated one.
  userId: z.string().min(1).optional(),
  payload: z.unknown()
})
export type RdMsgPlatformAction = z.infer<typeof RdMsgPlatformAction>

/** The `perSubject` namespace inside a webhook affinity key — minted by the relay, read back by the
 *  daemon's normalizer, so the one grammar both sides depend on lives in one place. */
export const HOOK_SUBJECT_SEGMENT = 'subject'

/** The `perSubject` affinity key for one caller-named subject. */
export function hookSubjectSessionKey(hookId: string, subjectKey: string): string {
  return `${hookId}:${HOOK_SUBJECT_SEGMENT}:${subjectKey}`
}

/** One watching hook a routed event would fire; the Decision chooses among them, a mention included. */
export const RdHookRouteCandidate = z.object({
  hookId: z.string().uuid(),
  agentId: z.string().uuid()
})
export type RdHookRouteCandidate = z.infer<typeof RdHookRouteCandidate>

export const RdHookRouting = z.object({
  routingId: z.string().uuid(),
  decisionId: z.string().uuid(),
  // Empty ⇒ record-only: the event joins the thread's history and fires nobody.
  candidates: z.array(RdHookRouteCandidate).max(64)
})
export type RdHookRouting = z.infer<typeof RdHookRouting>

/** Why a routed hook fired: the Decision's answer, Otherwise, or a provider failure. */
export const HookRouteSelection = z.object({
  routingId: z.string().uuid(),
  decisionId: z.string().uuid(),
  reason: z.enum(['decision', 'otherwise', 'unavailable']),
  // The host's verdict row, for Recent evaluations; absent on the relay's host-unavailable fallback.
  verdictSeq: z.number().int().nonnegative().optional(),
  // The routed repository and family the relay stamps, so the fired session can link its verdict; absent from older relays.
  scope: z.object({ repoId: z.string().min(1).max(32), family: CodeHostRoutingFamily }).optional(),
  question: DecisionQuestion.optional(),
  answer: DecisionAnswer.optional(),
  matchedKeys: z.array(z.string()).max(32).optional(),
  model: z.string().max(128).optional(),
  unavailableReason: z.string().max(64).optional()
})
export type HookRouteSelection = z.infer<typeof HookRouteSelection>

// R→D REQ → rd/ack. One already-adjudicated trigger delivery: the relay matched
// the hook rule and names the target agent (explicit-agent short-circuit, same
// as webchat — no local trigger arbitration). The daemon synthesizes a
// NormalizedMessage from `prompt` + `context` (fencing the context as untrusted
// external content) and dispatches; the turn's outcome goes to the CP as a
// `hook/report` EVT on the control WS, NOT back over this wire.
export const RdMsgHook = z.object({
  source: z.literal('hook'),
  agentId: z.string().uuid(),
  // (sessionKey, msgId) is the daemon's dedup key. msgId folds in the hookId:
  // one GitHub delivery fanning out to two hooks on the same agent+repo must
  // not swallow each other.
  sessionKey: z.string().min(1), // relay-computed: github perThread '<stable-prefix>#42'; webhook
  // perDelivery '<hookId>:<deliveryKey>' / perSubject '<hookId>:subject:<key>' / shared '<hookId>'
  msgId: z.string().min(1), // `${hookId}:${deliveryKey}`
  hookId: z.string().uuid(),
  deliveryKey: z.string().min(1),
  firedAt: z.string().datetime(), // relay ingest time
  // Rolling-compatible policy + durable dispatch fence. Older rules omit
  // these; the daemon must then keep review/reporting off while still running
  // the ordinary hook turn.
  ...OptionalHookConfigSnapshot.shape,
  event: z.string().min(1).optional(), // normalized 'family:action' (or bare push)
  // Signature-verified, rule-fenced metadata. Kept outside HookContext because
  // the latter contains model-visible, attacker-authored excerpts.
  github: GithubHookMetadata.optional(),
  // GitLab counterpart (gitlab-com-integration.md §12.3): the daemon's trusted
  // normalization discriminator. Optional member — an older daemon never sees
  // it (dispatch is gated on the daemon advertising gitlab-com-v1).
  gitlab: GitlabHookMetadata.optional(),
  // Gitea counterpart (gitea-integration.md §8); dispatch is gated on the daemon advertising gitea-v1.
  gitea: GiteaHookMetadata.optional(),
  // Azure DevOps counterpart (azure-devops-integration.md §11.4); dispatch is gated on the daemon advertising azure-devops-hooks-v1.
  azureDevOps: AzureDevOpsHookMetadata.optional(),
  context: HookContext.optional(), // trimmed envelope; message extraction/fencing happens on the daemon
  // A generic hook's owner-authored instructions; when present the payload is fenced data. Dispatch is gated on `hook-instructions-v1`.
  instructions: HookInstructions.optional(),
  target: CronTarget.optional(), // output anchoring; absent ⇒ headless
  // A thread in `target.channel` (Slack: its ts) whose session the turn joins with no anchor; needs a target and `hook-target-thread-v1`.
  targetThread: z.string().min(1).max(200).optional(),
  // A generic hook's anchor is edited to the run's final reply; an older daemon ignores it.
  replyInAnchor: z.boolean().optional(),
  // The evaluation host's copy of a routed event (code-host-decisions.md §5): recorded, then judged for `candidates`; never run itself.
  routing: RdHookRouting.optional(),
  // A routed fire to a selected agent: why it was chosen, rendered as evidence beside the event.
  routeSelection: HookRouteSelection.optional(),
  // A relay-authored maintenance post instead of a model turn: an explicit @-mention by an actor
  // the CP did not admit gets one fixed-text reply on its thread so the silence is explained.
  // The delivery is body-free — no excerpt, no author — and dispatch is gated on `hook-notice-v1`.
  notice: RdHookNotice.optional()
})
export type RdMsgHook = z.infer<typeof RdMsgHook>

// Shared-bot IM + status actions and webhook fires join the webchat union.
// The platform-named interaction members (`slack_action` / `feishu_action`)
// RETIRED here (S1b cleanup): nothing has emitted them since the relay's §6.6
// flip shipped a release earlier, so the union now carries the one
// platform_action envelope. A frame from an older relay fails the decode and is
// dropped with a log — never crashing the pipe.
export const RdMsg = z.discriminatedUnion('source', [RdMsgWebchat, RdMsgIm, RdMsgPlatformAction, RdMsgHook])
export type RdMsg = z.infer<typeof RdMsg>

// D→R REP (corr = rd/msg id). Receipt for dedup/ack bookkeeping; for a webchat
// `turn` it also carries the dispatch verdict the relay forwards to the browser
// (`turnId` correlates the `rd/chat` stream; `reason` e.g. 'no_agent'|'paused').
/** The one refusal reason the ROUTER acts on rather than reports: this daemon
 *  does not hold the target agent's duty, so the trigger must be re-routed to
 *  `holderDaemonId` (design §4.4). Every other reason stays a free-form string
 *  the relay forwards or logs — this is deliberately not a closed enum, so a
 *  daemon can keep minting new descriptive reasons without a wire revision. */
export const RD_ACK_NOT_HOLDER = 'not_holder'

export const RdAck = z.object({
  msgId: z.string(),
  accepted: z.boolean(),
  /** A routed hook host copy's verdict: the hooks to fire, each with its selection. */
  hookRoute: z
    .object({ targets: z.array(z.object({ hookId: z.string().uuid(), selection: HookRouteSelection })).max(64) })
    .optional(),
  turnId: z.string().uuid().optional(),
  reason: z.string().optional(),
  /** Bounded human-readable cause for a refusal the browser should explain (see WebchatAck.detail). */
  detail: z.string().max(240).optional(),
  /** Webchat `turn` verdicts only: delivered into the running turn (see WebchatAck.steered). */
  steered: z.boolean().optional(),
  /** `attach` verdicts only: the named stream's current resume generation — the browser
   *  seeds its cursor from it so the follow-up `resume` outruns pre-reload generations. */
  generation: z.number().int().min(0).optional(),
  /** Set with `reason: 'not_holder'`: the member that holds the duty now, as the
   *  losing claimant learned it from the CP. Absent when even the CP could not
   *  name one — the router then retries rather than re-routing. */
  holderDaemonId: z.string().uuid().optional(),
  /** §6.6 opaque interaction response for a `platform_action` — the payload the
   *  relay-side platform module surfaces on the synchronous HTTP body (Feishu
   *  toast, Slack block_suggestion options). Decoded only by the platform
   *  module. (The Feishu-named `feishuCardAction` slot retired with the legacy
   *  interaction members.) */
  response: z.unknown().optional(),
  /** The strict verdict of a routed target, or of a pre-addressed `im` behind `im-admission-v1`: admitted, or rejected with `reason`. */
  routeAdmission: z.enum(['admitted', 'rejected']).optional(),
  /** Set with a rejection the sender may retry with the same delivery id. */
  recoverable: z.boolean().optional()
})
export type RdAck = z.infer<typeof RdAck>

// ── cross-daemon agent→agent (`rd/agentmsg`) ─────────────────────────────────

/**
 * What kind of delivery a cross-daemon agent message is
 * (send-message-routing-rework.md §8.3). It selects the target's AUTOMATIC-OUTPUT
 * behavior. Ordinary wakes require directional call policy; parent replies require
 * source-validated origin authority, authenticated same-org routing, and target-session ownership.
 *
 *  - `wake` — the ordinary postless `toAgent` call. The woken child is headless in the
 *    existing sense: nothing is posted to any channel on its behalf.
 *  - `session-reply` — a `sendMessage({sessionId})` injection into the caller's
 *    authorized parent session (§7). The target dispatches it into the named
 *    `lineageReplyTo` session instead of keying by coordinates. What stays invisible is
 *    the REPORT: no component publishes the injected body to a platform. The resumed
 *    parent then runs an ORDINARY turn and may answer in its own thread — muting it hid
 *    delegated outcomes from the humans watching that thread whenever the child had
 *    answered elsewhere or nowhere.
 *
 *  - `session-call` — a `callAgent` with `sessionId` into the target's existing session
 *    `targetSessionId` names (send-message-guide.md §9.2): never a coordinate-keyed wake and never a
 *    replacement session. An older relay cannot decode this value, so it fails closed; a newer one
 *    forwards it only to a daemon that advertised {@link RD_AGENT_SESSION_CALL_V1}.
 *
 * A relay still MUST NOT forward `session-reply` to a daemon that has not advertised
 * {@link RD_HEADLESS_AGENT_DELIVERY_V1}, and returns `unsupported` (§8.4). That gate is
 * now a LEGACY fence, kept because such a daemon predates the delivery kind entirely;
 * it no longer guards a silence requirement. Absent ⇒ `wake`, which is what every older
 * daemon means.
 */
export const RdAgentMsgDeliveryKind = z.enum(['wake', 'session-reply', 'session-call'])
export type RdAgentMsgDeliveryKind = z.infer<typeof RdAgentMsgDeliveryKind>

/** What a session message is (send-message-guide.md §9.3); its receiver records it with the message. */
export const RdSessionMessageKind = z.enum(['call', 'taskInput', 'reply', 'report'])
export type RdSessionMessageKind = z.infer<typeof RdSessionMessageKind>

/** One person a calling turn speaks for, as the read rule names them (assistant-mode.md §5.5). */
export const AgentCallAsker = z.union([
  z.object({
    kind: z.literal('member'),
    platform: z.string().min(1).max(64),
    integrationId: z.string().min(1).max(256),
    userId: z.string().min(1).max(256)
  }),
  z.object({ kind: z.literal('console'), userId: z.string().min(1).max(256) })
])
export type AgentCallAsker = z.infer<typeof AgentCallAsker>

/** Who is asking on the calling turn, which a `session-call` target judges participation by. */
export const AgentCallAskers = z.object({ people: z.array(AgentCallAsker).max(32), nobody: z.boolean() })
export type AgentCallAskers = z.infer<typeof AgentCallAskers>

/**
 * D→R REQ → `rd/agentmsg/ack`. A cross-daemon `messageAgent` (agent-collaboration
 * §2.3 / §6.2): the SOURCE daemon found the target is not local and routes over the
 * relay data plane (the body NEVER touches the CP).
 *
 * `claimedFromAgentId` is UNTRUSTED (§2.5/§6.2): a daemon hosts many agents, and the
 * `rd/hello` handshake only authenticates the socket's `daemonId` — it cannot prove
 * WHICH agent originated the call. The relay binds the request to the socket's
 * AUTHENTICATED daemonId, validates `claimedFromAgentId` actually belongs to that
 * daemon AND is in `coords` via the collaboration snapshot, checks caller outbound
 * and target inbound policies, resolves `toAgentId → daemonId`, and only then
 * forwards a TRUSTED claim (`RdAgentMsgFwd.trustedFromAgentId`) to the owning daemon.
 *
 * `deliveryId` is stable end-to-end (dedup at each hop, §6.3/§6.7). `hopCount` is
 * the depth of the SOURCE turn; the relay/target reject `hopCount + 1 >= cap` (§2.4).
 */
export const RdAgentMsg = z.object({
  claimedFromAgentId: z.string().uuid(), // UNTRUSTED self-claim — relay validates against the socket daemonId
  toAgentId: z.string().uuid(),
  text: z.string(),
  coords: z.object({
    // S1a open reader (route.ts Platform policy): an unknown chat-shaped id
    // decodes fine and is refused fail-closed by `coordsDecision`, never by
    // the schema (refusing here would kill the frame, not the item).
    platform: Platform,
    channel: z.string().min(1),
    thread: z.string().optional()
  }),
  hopCount: z.number().int().nonnegative(),
  deliveryId: z.string().min(1),
  // When this cross-daemon wake was preceded by a VISIBLE channel post (a `toAgent`+`channel`
  // `sendMessage`), the post's real platform `ts`. The target daemon stamps it as the woken
  // turn's `transcriptTs` so its transcript row collapses onto the SAME (channel, thread, ts)
  // primary key it fetches for the visible post via `conversations.replies` — no duplicate
  // hand-off, canonical read cursor. Optional: a postless wake / old daemon omits it.
  transcriptTs: z.string().min(1).optional(),
  // session-concept §5.3: the WAKING session's lineage, so the woken child can reply
  // back to it via `sendMessage`'s SessionTarget even across daemons/platforms.
  // `originSessionId` is the stable acpSessionId the child surfaces as its `Parent session`
  // (§2.3); `originCoords` are the origin session's landing coords, used to route a reply
  // when the origin lives on another daemon (no sessionId→daemon registry on the relay).
  // Both optional — a root / self-introduce wake has no origin, and old daemons omit them.
  originSessionId: z.string().min(1).optional(),
  // A null snapshot preserves a Console-only origin even when a later hook has a public target.
  originCodeHostReplyTarget: CodeHostReplyTarget.nullable().optional(),
  // Public attribution inherited from the sending task, never an authorization identity.
  initiator: TaskInitiator.optional(),
  originCoords: z
    .object({
      platform: Platform, // S1a open reader (route.ts policy)
      channel: z.string().min(1),
      thread: z.string().optional()
    })
    .optional(),
  // Immutable external source inherited from the caller's Session. The relay
  // forwards it opaquely; the target daemon uses it only for its local
  // pre-prompt source-binding gate.
  externalOrigin: ExternalSessionAudience.optional(),
  // session-concept §5.3 lineage REPLY (SessionTarget): when set, this delivery is a
  // reply INTO the named existing session on the target daemon (its acpSessionId) —
  // never a wake that may mint one. The sender's daemon enforced origin-only
  // authorization (the replier's turn originated from exactly this session), and
  // possession of the high-entropy id — handed out only through wake lineage — is the
  // cross-daemon capability. The target daemon terminally validates the session
  // exists and is owned by `toAgentId`, dispatches into it, and NAKs `not_found`
  // when it is gone; it never substitutes a synthetic coordinate for a lineage
  // reply (a channel-free origin's coordinate is not its key). Absent = ordinary
  // coordinate-keyed wake.
  lineageReplyTo: z.string().min(1).optional(),
  // Echo the delegating turn's snapshot; never resolve the parent session's latest destination.
  codeHostReplyTarget: CodeHostReplyTarget.nullable().optional(),
  // session-concept §5.4: the caller asked the woken session to report its outcome back into
  // `originSessionId` (`sendMessage`'s `toAgent.needsReply`). The target daemon turns this into a
  // standing directive on the child; it is never part of the delivered `text`. Meaningless without
  // an origin to report to, so the target ignores it when `originSessionId` is absent. Optional —
  // an ordinary fire-and-forget wake and any older daemon omit it.
  needsReply: z.boolean().optional(),
  // session-visibility.md §5.1: the ORIGIN session's current privacy bit, so the
  // target daemon can seed the woken child's memory-capture gate without a CP
  // round-trip. TIGHTEN-ONLY: `true` excludes the child immediately; `false` or
  // absent must NEVER enable capture — an A2A child always starts excluded and
  // opens only on CP confirmation. Optional — old daemons omit it.
  parentPrivate: z.boolean().optional(),
  // send-message-routing-rework.md §8.3. Absent ⇒ `wake` (what every older daemon
  // means). `session-reply` dispatches into `lineageReplyTo` — see
  // {@link RdAgentMsgDeliveryKind}.
  deliveryKind: RdAgentMsgDeliveryKind.optional(),
  // send-message-guide.md §9.2, `session-call` only: the target's existing session by its key or outward id.
  targetSessionId: z.string().min(1).max(1024).optional(),
  // `session-call` only: the calling turn's people, asserted by the authenticated source daemon like its lineage.
  callerAskers: AgentCallAskers.optional(),
  // send-message-guide.md §9.3: the session message's id, minted by the sending daemon; forwarded only to a session-message-v1 target.
  messageId: z.string().min(1).max(256).optional(),
  messageKind: RdSessionMessageKind.optional(),
  // §9.4: the message a reply answers, which the receiving daemon checks against its own sent-message record.
  inReplyTo: z.string().min(1).max(256).optional()
})
export type RdAgentMsg = z.infer<typeof RdAgentMsg>

/** R→D REQ → `rd/agentmsg/ack`: the validated call with the relay-minted caller claim, which the target re-verifies; `coords` is the asserted delivery coordinate, never proof of a shared channel, and both sides check it with one `coordsDecision` (agent-collaboration-implementation.md §2.5). */
export const RdAgentMsgFwd = z.object({
  trustedFromAgentId: z.string().uuid(), // minted by the relay — the target may trust this
  // Org ids are opaque strings (normally cuid()), not UUIDs.
  orgId: z.string().min(1), // org the relay asserted the caller belongs to (cross-org guard)
  toAgentId: z.string().uuid(),
  integrationId: z.string().uuid().optional(), // DEFINITE target reply integration (§6.2)
  text: z.string(),
  coords: z.object({
    platform: Platform, // S1a open reader (route.ts policy); coordsDecision fail-closes unknown chat ids
    channel: z.string().min(1),
    thread: z.string().optional()
  }),
  hopCount: z.number().int().nonnegative(), // already incremented by the relay
  deliveryId: z.string().min(1),
  // Forwarded verbatim from RdAgentMsg: the visible post's real platform `ts` (if any), so the
  // target stamps it as the woken turn's `transcriptTs` and dedups against the post it fetches
  // from the shared thread. The relay neither mints nor validates it.
  transcriptTs: z.string().min(1).optional(),
  // Carried through from RdAgentMsg (session-concept §5.3): the origin session the woken
  // child may reply into. The relay forwards these opaquely — they are the caller's own
  // lineage, not a claim the relay mints or validates.
  originSessionId: z.string().min(1).optional(),
  // A null snapshot preserves a Console-only origin even when a later hook has a public target.
  originCodeHostReplyTarget: CodeHostReplyTarget.nullable().optional(),
  // Public attribution inherited from the sending task, never an authorization identity.
  initiator: TaskInitiator.optional(),
  originCoords: z
    .object({
      platform: Platform, // S1a open reader (route.ts policy)
      channel: z.string().min(1),
      thread: z.string().optional()
    })
    .optional(),
  // Forwarded verbatim from RdAgentMsg. It is daemon-authored lineage metadata,
  // never inferred from model text or target coordinates.
  externalOrigin: ExternalSessionAudience.optional(),
  // Forwarded verbatim from RdAgentMsg (§5.3 lineage reply): the target session's
  // acpSessionId this delivery replies into. Opaque to the relay — the TARGET
  // daemon terminally validates it with an AGENT-SCOPED lookup (ACP ids are
  // runtime/agent-local) and dispatches into the existing session instead of
  // coordinate keying. Both the relay and the target SKIP the wake-coordinate
  // membership gate for lineage replies: nothing is keyed or created from
  // `coords` on this path, so the aliasing threat that gate closes is absent,
  // and membership would wrongly reject a replier that does not share the
  // origin's channel. Authenticated org routing and the origin session capability
  // (possession of the id + ownership by `toAgentId`) still gate delivery.
  lineageReplyTo: z.string().min(1).optional(),
  // Echo the delegating turn's snapshot; never resolve the parent session's latest destination.
  codeHostReplyTarget: CodeHostReplyTarget.nullable().optional(),
  // Forwarded verbatim from RdAgentMsg (session-concept §5.4): the caller's request that the woken
  // session report its outcome back into `originSessionId`. Opaque to the relay — it is the
  // caller's own instruction about its own lineage, not a claim the relay mints or validates.
  needsReply: z.boolean().optional(),
  // Forwarded verbatim from RdAgentMsg (session-visibility.md §5.1): the origin session's
  // privacy bit, a TIGHTEN-ONLY hint for the target's memory-capture gate. Opaque to the
  // relay — the caller's own statement about its own session, not a claim the relay mints
  // or validates; an `org`/absent value never opens capture on the target.
  parentPrivate: z.boolean().optional(),
  // Forwarded verbatim from RdAgentMsg (§8.3). The relay does not merely pass this
  // through: for `session-reply` it first checks the TARGET daemon advertised
  // `headless-agent-delivery-v1` at hello, and refuses with `unsupported` when it did not
  // — a legacy fence against a daemon that predates this delivery kind altogether.
  deliveryKind: RdAgentMsgDeliveryKind.optional(),
  // Forwarded verbatim from RdAgentMsg for `session-call`; the target resolves and admits it itself.
  targetSessionId: z.string().min(1).max(1024).optional(),
  callerAskers: AgentCallAskers.optional(),
  // Forwarded verbatim from RdAgentMsg (send-message-guide.md §9.3–§9.4), only to a target that advertised session-message-v1.
  messageId: z.string().min(1).max(256).optional(),
  messageKind: RdSessionMessageKind.optional(),
  inReplyTo: z.string().min(1).max(256).optional()
})
export type RdAgentMsgFwd = z.infer<typeof RdAgentMsgFwd>

/** The typed admission verdict for an agent-call (§6.4). The ACK is returned after the
 *  TARGET daemon durably admits/enqueues the turn (P4-gate) — NOT after the model turn.
 *  `reason` is only set when `delivered:false`. */
// `unsupported` is the §8.4 refusal: the delivery required a capability the target
// daemon has not advertised (today, `session-reply`). It is deliberately distinct from
// `offline` — the target IS reachable, it is simply too old to honor this delivery kind,
// so the caller learns the reply was refused rather than having it land in the wrong
// session.
// `not_ready` is the one RETRYABLE verdict: the target is known but nobody is addressable for it YET (an
// unconfirmed pool grant, a lapsed lease awaiting a claim, a lagging directory copy). No hop caches it
// against the `deliveryId`; the SOURCE daemon re-sends the same id with backoff for a bounded window.
export const RdAgentMsgReason = z.enum([
  'busy',
  'offline',
  'queue_full',
  'not_allowed',
  'not_found',
  'hop_limit',
  'unsupported',
  'not_ready'
])
export type RdAgentMsgReason = z.infer<typeof RdAgentMsgReason>

/** The retryable `rd/agentmsg/ack` reason — see {@link RdAgentMsgReason}. */
export const RD_AGENTMSG_NOT_READY = 'not_ready' satisfies RdAgentMsgReason

export const RdAgentMsgAck = z.object({
  deliveryId: z.string().min(1),
  delivered: z.boolean(),
  reason: RdAgentMsgReason.optional(),
  // session-concept §5.4: the CANONICAL logical session key the target computed for the woken
  // child. The source cannot derive this itself — the target's key includes a transport scope
  // derived from the reply integration the RELAY chose, which the source never sees — so without
  // it a `childSessionId` handed to the caller could never match the child's real row. Returned on
  // admission (before the row exists), and optional so an older target daemon simply yields no
  // followable handle rather than a wrong one.
  childSessionId: z.string().min(1).optional()
})
export type RdAgentMsgAck = z.infer<typeof RdAgentMsgAck>

/** Is this admission verdict one the sender should retry (same `deliveryId`) rather than record? */
export function isRetryableAgentMsgAck(ack: Pick<RdAgentMsgAck, 'delivered' | 'reason'>): boolean {
  return !ack.delivered && ack.reason === RD_AGENTMSG_NOT_READY
}

// ── host → target routed forward (`rd/route`) ────────────────────────────────

// D→R REQ → rd/route/ack: the host asks the relay to deliver one frozen target; the relay stores no content, so it rides here.
export const RdRoute = z.object({
  // `<botId>:<payload.msgId>#<agentId>`, identical on every retry of this target.
  deliveryId: z.string().min(1).max(640),
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  toAgentId: z.string().uuid(),
  frozenDaemonId: z.string().uuid(),
  payload: WireNormalizedMessage,
  selection: RdRouteSelectionBody,
  // The target's own cause: a mention clears its `!stop` mute, an implicit selection never does.
  via: z.enum(['mention', 'implicit']).optional(),
  backfill: RdRouteBackfill.optional()
})
export type RdRoute = z.infer<typeof RdRoute>

export const RdRouteReason = z.enum([
  'not_host',
  'not_member',
  'stale',
  'unsupported',
  'offline',
  'not_ready',
  'muted',
  'stopped',
  'off',
  'routing_disabled',
  'capacity',
  'durability',
  'draining',
  'no_agent',
  'rejected'
])
export type RdRouteReason = z.infer<typeof RdRouteReason>

export const RdRouteAck = z.object({
  deliveryId: z.string().min(1).max(640),
  disposition: z.enum(['admitted', 'rejected', 'retry']),
  reason: RdRouteReason.optional(),
  // The daemon the relay resolved and delivered to.
  daemonId: z.string().uuid().optional()
})
export type RdRouteAck = z.infer<typeof RdRouteAck>

const RETRYABLE_ROUTE_REASONS: ReadonlySet<RdRouteReason> = new Set(['offline', 'not_ready', 'durability', 'draining'])

/** Should the host re-send this target with the same delivery id? `not_host` only while its config still converges. */
export function isRetryableRouteAck(
  ack: Pick<RdRouteAck, 'disposition' | 'reason'>,
  opts: { converging?: boolean } = {}
): boolean {
  if (ack.disposition === 'admitted') return false
  if (ack.disposition === 'retry') return true
  if (ack.reason === 'not_host') return opts.converging === true
  return ack.reason !== undefined && RETRYABLE_ROUTE_REASONS.has(ack.reason)
}

const RouteMember = z.object({ agentId: z.string().uuid(), daemonId: z.string().uuid() })

/** D→R REQ → `rd/route/report/ack`: a finished selection's owner and admitted participants, via rc/thread-assign and rc/thread-participant. */
export const RdRouteReport = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  channel: z.string().min(1),
  owner: RouteMember.optional(),
  participants: z.array(RouteMember).max(64)
})
export type RdRouteReport = z.infer<typeof RdRouteReport>

export const RdRouteReportAck = z.object({ accepted: z.boolean(), reason: z.string().max(64).optional() })
export type RdRouteReportAck = z.infer<typeof RdRouteReportAck>

// ── platform requests (D→R) ──────────────────────────────────────────────────

// D→R REQ → rd/platform/reply: one provider call the bot's relay-side platform module makes for this daemon; the relay checks the socket's daemon is a member of `botId`'s assignment, and the module checks the rest.
export const RdPlatformRequest = z.object({
  platformId: z.string().min(1).max(64),
  botId: z.string().uuid(),
  payload: z.unknown()
})
export type RdPlatformRequest = z.infer<typeof RdPlatformRequest>

// `refused` and `unavailable` both mean the provider was never called; `retryable` marks a refusal another relay, or this one once its assignments converge, may not repeat.
export const RdPlatformReply = z.object({
  outcome: z.enum(['ok', 'refused', 'unavailable']),
  reason: z.string().max(64).optional(),
  retryable: z.boolean().optional(),
  payload: z.unknown().optional()
})
export type RdPlatformReply = z.infer<typeof RdPlatformReply>

/** The relay answers an `rd/platform/request` within this, provider calls and token requests included; a daemon waits longer. */
export const RD_PLATFORM_REQUEST_BUDGET_MS = 12_000

// ── webchat output stream (D→R) ──────────────────────────────────────────────

// One item of a webchat reply stream. Reuses the webchat frame payloads verbatim
// (they already carry conversationId/turnId/index) so the daemon-side emitters
// and the browser-facing shapes migrate unchanged.
export const RdChatEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('output'), output: WebchatOutput }),
  z.object({ kind: z.literal('done'), done: WebchatDone })
])
export type RdChatEvent = z.infer<typeof RdChatEvent>

// D→R EVT — streamed back to the browser hanging off the relay. `seq` is a
// per-chat monotonic counter (the relay forwards in arrival order; the browser
// renders by arrival, `seq` is for observability/assembly only).
export const RdChat = z.object({
  chatId: z.string().uuid(),
  seq: z.number().int(),
  event: RdChatEvent
})
export type RdChat = z.infer<typeof RdChat>

// D→R EVT — one completed conversation post from a participant agent (its
// canonical identity was minted by the owning daemon at the reply-record
// boundary). The relay (a) delivers it to the browser sink when one is
// connected — the live stream already showed the text, so this is the
// canonical `(postId, at)` the browser keys the message by — and (b) fans it
// as a `context` op to every OTHER participant's daemon so the whole roster
// sees the conversation at its next activation. Fire-and-forget with `postId`
// dedup downstream.
export const RdWebchatPost = z.object({
  conversationId: z.string().uuid(),
  agentId: z.string().uuid(), // authoring participant (== post.author.agentId)
  post: WebchatPost,
  // Set only when this turn had NO live rd/chat stream of its own — an agent
  // waking another agent (or its own lineage reply) inside a webchat
  // conversation (#753). The browser renders a post carrying this marker as a
  // fresh transcript step; every other post is the canonical record of a
  // reply it already rendered live and is dropped to avoid double-rendering.
  initiator: z.literal('agent').optional()
})
export type RdWebchatPost = z.infer<typeof RdWebchatPost>

// D→R EVT — a published image's original changed state; browsers get it whole, peer daemons as the `image_update` op without its signed URL.
export const RdWebchatImageUpdate = WebchatImageUpdate
export type RdWebchatImageUpdate = z.infer<typeof RdWebchatImageUpdate>

// D→R EVT — a webchat conversation's predicted next prompt; browsers only, never peer daemons or the CP.
export const RdWebchatPromptSuggestion = WebchatPromptSuggestion
export type RdWebchatPromptSuggestion = z.infer<typeof RdWebchatPromptSuggestion>

// ── the wire union ───────────────────────────────────────────────────────────

/** `type` string → payload schema for the relay↔daemon wire. */
export const RELAY_DAEMON_SCHEMAS = {
  'rd/ahp/open': RdAhpOpen,
  'rd/ahp/opened': RdAhpOpened,
  'rd/ahp/authorize': RdAhpAuthorize,
  'rd/ahp/authorized': RdAhpAuthorized,
  'rd/ahp/message': RdAhpMessage,
  'rd/ahp/close': RdAhpClose,
  'rd/hello': RdHello,
  'rd/hello/ok': RdHelloOk,
  'rd/msg': RdMsg,
  'rd/ack': RdAck,
  'rd/agentmsg': RdAgentMsg,
  'rd/agentmsg/fwd': RdAgentMsgFwd,
  'rd/agentmsg/ack': RdAgentMsgAck,
  'rd/route': RdRoute,
  'rd/route/ack': RdRouteAck,
  'rd/route/report': RdRouteReport,
  'rd/route/report/ack': RdRouteReportAck,
  'rd/platform/request': RdPlatformRequest,
  'rd/platform/reply': RdPlatformReply,
  'rd/chat': RdChat,
  'rd/webchat-post': RdWebchatPost,
  'rd/webchat-image-update': RdWebchatImageUpdate,
  'rd/webchat-prompt-suggestion': RdWebchatPromptSuggestion,
  error: ErrorFrame
} as const

/** Union of every legal `type` discriminator on the relay↔daemon wire. */
export type RelayDaemonFrameType = keyof typeof RELAY_DAEMON_SCHEMAS

/** All relay↔daemon frame `type` strings, as a runtime array (guards / tests). */
export const RELAY_DAEMON_FRAME_TYPES = Object.keys(RELAY_DAEMON_SCHEMAS) as RelayDaemonFrameType[]

/** The discriminated union of every fully-validated relay↔daemon frame. */
export const RelayDaemonFrame = z.discriminatedUnion('type', [
  frameSchema('rd/ahp/open', RELAY_DAEMON_SCHEMAS['rd/ahp/open']),
  frameSchema('rd/ahp/opened', RELAY_DAEMON_SCHEMAS['rd/ahp/opened']),
  frameSchema('rd/ahp/authorize', RELAY_DAEMON_SCHEMAS['rd/ahp/authorize']),
  frameSchema('rd/ahp/authorized', RELAY_DAEMON_SCHEMAS['rd/ahp/authorized']),
  frameSchema('rd/ahp/message', RELAY_DAEMON_SCHEMAS['rd/ahp/message']),
  frameSchema('rd/ahp/close', RELAY_DAEMON_SCHEMAS['rd/ahp/close']),

  frameSchema('rd/hello', RELAY_DAEMON_SCHEMAS['rd/hello']),
  frameSchema('rd/hello/ok', RELAY_DAEMON_SCHEMAS['rd/hello/ok']),
  frameSchema('rd/msg', RELAY_DAEMON_SCHEMAS['rd/msg']),
  frameSchema('rd/ack', RELAY_DAEMON_SCHEMAS['rd/ack']),
  frameSchema('rd/agentmsg', RELAY_DAEMON_SCHEMAS['rd/agentmsg']),
  frameSchema('rd/agentmsg/fwd', RELAY_DAEMON_SCHEMAS['rd/agentmsg/fwd']),
  frameSchema('rd/agentmsg/ack', RELAY_DAEMON_SCHEMAS['rd/agentmsg/ack']),
  frameSchema('rd/route', RELAY_DAEMON_SCHEMAS['rd/route']),
  frameSchema('rd/route/ack', RELAY_DAEMON_SCHEMAS['rd/route/ack']),
  frameSchema('rd/route/report', RELAY_DAEMON_SCHEMAS['rd/route/report']),
  frameSchema('rd/route/report/ack', RELAY_DAEMON_SCHEMAS['rd/route/report/ack']),
  frameSchema('rd/platform/request', RELAY_DAEMON_SCHEMAS['rd/platform/request']),
  frameSchema('rd/platform/reply', RELAY_DAEMON_SCHEMAS['rd/platform/reply']),
  frameSchema('rd/chat', RELAY_DAEMON_SCHEMAS['rd/chat']),
  frameSchema('rd/webchat-post', RELAY_DAEMON_SCHEMAS['rd/webchat-post']),
  frameSchema('rd/webchat-image-update', RELAY_DAEMON_SCHEMAS['rd/webchat-image-update']),
  frameSchema('rd/webchat-prompt-suggestion', RELAY_DAEMON_SCHEMAS['rd/webchat-prompt-suggestion']),
  frameSchema('error', RELAY_DAEMON_SCHEMAS['error'])
])
export type RelayDaemonFrame = z.infer<typeof RelayDaemonFrame>

/** Runtime guard: is `t` a known relay↔daemon frame `type`? */
export function isRelayDaemonFrameType(t: string): t is RelayDaemonFrameType {
  return Object.prototype.hasOwnProperty.call(RELAY_DAEMON_SCHEMAS, t)
}

/** Decode one relay↔daemon wire frame (envelope + typed payload). */
export function decodeRelayDaemonFrame(text: string): DecodeResultOf<RelayDaemonFrame> {
  return decodeEnvelopeWith<RelayDaemonFrame>(RELAY_DAEMON_SCHEMAS, text)
}

/** Build a relay↔daemon frame with a compile-time-typed payload. */
export function buildRelayDaemonFrame<T extends RelayDaemonFrameType>(
  type: T,
  payload: z.input<(typeof RELAY_DAEMON_SCHEMAS)[T]>,
  opts: BuildOpts = {}
): RelayDaemonFrame {
  return buildEnvelopeRaw(type, payload, opts) as RelayDaemonFrame
}
