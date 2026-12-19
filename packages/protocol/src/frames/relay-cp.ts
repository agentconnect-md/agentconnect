import { RcCodeHostFeedback, RcCodeHostFeedbackResult, RcCodeHostFeedbackWatch } from './codehost-feedback.js'
import { z } from 'zod'
import { AhpGrant } from '../ahp.js'
import { frameSchema } from '../envelope.js'
import {
  CodeHostExternalId,
  CodeHostProviderString,
  HOOK_KINDS,
  type CodeHostProvider,
  type CodeHostRepoRef
} from '../code-host.js'
import { COMPUTER_TURN_URLS_MAX, ComputerStunUrl, ComputerTurnUrl } from '../computer-viewer.js'
import { ErrorFrame } from './error.js'
import { BindMatch, ChannelBlockedBotSenders, ChannelBotSender, IntegrationChannel } from './integration.js'
import { CronTarget } from './cron.js'
import { Platform } from './route.js'
import { CollabRoutesSnapshot } from './collab.js'
import { FrameFragment } from './fragment.js'
import {
  AzureDevOpsDeliveryKind,
  AzureDevOpsHookMetadata,
  GiteaHookMetadata,
  GithubHookMetadata,
  GitlabHookMetadata,
  HookAnchor,
  HookBigIntString,
  HookInstructions,
  OptionalHookConfigSnapshot
} from './hook.js'
import { WebchatRemoteMcpEntitlement } from './remote-mcp.js'
import { PullRequestFeedbackSignal } from './session.js'
import { FollowUpEventKind, FollowUpWatchSubject, RcFollowUpWatch } from './follow-up-watch.js'
import { AzureDevOpsRepoRouting, ChatCallerRole } from './agent.js'
import { buildEnvelopeRaw, decodeEnvelopeWith, type BuildOpts, type DecodeResultOf } from '../wire.js'

/**
 * relay↔CP control frames (`rc/*`) — shared-bot-relay.md §7.1 / §8.
 *
 * The relay dials OUT to the CP (`/api/v1/relays/ws`) and this wire carries
 * ONLY control signaling: registration, heartbeat, delegated credential
 * verification, and revocation. Message content NEVER crosses it — content
 * flows browser/platform → relay → daemon on the `rd/*` wire.
 *
 * This is a SEPARATE frame union from the daemon↔CP protocol (`frame.ts`) and
 * from the relay↔daemon wire (`relay-daemon.ts`): each socket decodes against
 * its own schema map, so a frame from the wrong family is `UNKNOWN_FRAME`.
 *
 * Milestone A carried the skeleton subset (register / heartbeat / verify /
 * daemon-revoke); milestone B-github adds the hook frames (`rc/hook-assign`,
 * `rc/hook-remove`, `rc/run-report` — webhook-triggers-and-github-events.md).
 * Shared-bot (`rc/bot-assign`…) frames land with milestone B-slack.
 */

/** Subprotocol negotiated on the relay↔CP socket. */
export const RELAY_CP_SUBPROTOCOL = 'agentconnect.rc.v1'

// ── auth (first frame; §8 dual-mode) ─────────────────────────────────────────

// R→C REQ → rc/auth/ok. `token` = deployment-shared secret (`RELAY_TOKEN`, or a
// JWT signed with it — the credential FORM is discriminated by the presence of
// dots, not here); `apikey` = a per-relay ApiKey (kind 'relay', org-less).
// The credential is secret material — NEVER log this frame.
export const RcAuth = z.object({
  method: z.enum(['token', 'apikey']),
  credential: z.string().min(1)
})
export type RcAuth = z.infer<typeof RcAuth>

// The deployment Google Chat app's anchor (google-chat-integration.md §10.4): its project number and the console's claim page.
export const RcGoogleChatAnchor = z.object({
  projectNumber: z.string().regex(/^[1-9]\d{0,19}$/),
  claimUrl: z.string().url({ protocol: /^https$/ })
})
export type RcGoogleChatAnchor = z.infer<typeof RcGoogleChatAnchor>

/** The deployment Google Chat app the relay sends its customer rows' Chat API calls with (google-chat-integration.md §10.10). */
export const RcGoogleChatDeploymentApp = z.object({
  projectNumber: z.string().regex(/^[1-9]\d{0,19}$/),
  /** Service-account key JSON; secret material, never logged. */
  serviceAccountKey: z.string().min(1)
})
export type RcGoogleChatDeploymentApp = z.infer<typeof RcGoogleChatDeploymentApp>

// The deployment Teams app's anchor (teams-integration.md §8.4): it answers a tenant no organization connected, so it carries the app's secret.
export const RcMsTeamsAnchor = z.object({
  appId: z.string().uuid(),
  /** The app's home tenant, which issues every Bot Framework token the anchor sends with. */
  tenantId: z.string().uuid(),
  /** Secret material, never logged. */
  clientSecret: z.string().min(1),
  connectUrl: z.string().url({ protocol: /^https$/ })
})
export type RcMsTeamsAnchor = z.infer<typeof RcMsTeamsAnchor>

/** The agent identity blueprint whose secret obtains every agent bot's Bot Connector token (teams-integration.md §8.6.7). */
export const RcMsTeamsBlueprint = z.object({
  appId: z.string().uuid(),
  /** Secret material, never logged. */
  clientSecret: z.string().min(1)
})
export type RcMsTeamsBlueprint = z.infer<typeof RcMsTeamsBlueprint>

/** The deployment Teams app the relay sends its customer rows' Bot Connector calls and mints their Graph tokens with (teams-integration.md §8.5). */
export const RcMsTeamsDeploymentApp = z.object({
  appId: z.string().uuid(),
  /** The app's home tenant, which issues every Bot Connector token. */
  tenantId: z.string().uuid(),
  /** Secret material, never logged. */
  clientSecret: z.string().min(1),
  /** The base64url key every relay signs and checks conversation tickets with; derived from the CP's token signing root, never logged. */
  ticketKey: z.string().min(43),
  /** Present when the deployment configures agent bots; absent, the relay serves none. */
  blueprint: RcMsTeamsBlueprint.optional()
})
export type RcMsTeamsDeploymentApp = z.infer<typeof RcMsTeamsDeploymentApp>

/** The deployment's mail domain as the relay receives and sends for it (email-integration.md §7): the provider account and its sending token, the ingress Worker's secret, and the key reply tickets are signed with. */
export const RcEmailDeployment = z.object({
  /** The domain every agent address is on, lower-cased. */
  mailDomain: z
    .string()
    .max(253)
    .regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/),
  /** The provider account the sending token belongs to. */
  accountId: z.string().regex(/^[0-9a-f]{32}$/),
  /** The API token that sends as any address on the mail domain; secret material, never logged, and never sent to a daemon. */
  apiToken: z.string().min(1),
  /** The secret the ingress Worker signs each inbound post with; never logged. */
  ingressSecret: z.string().min(32),
  /** The authserv-id whose `Authentication-Results` the relay reads a sender's verdict from (§4 step 2). */
  authservId: z.string().min(1).max(253),
  /** The most messages the whole deployment sends in a day (§6.3); absent, only the per-address and per-organization budgets apply. */
  dailySendLimit: z.number().int().positive().optional(),
  /** The base64url key every relay signs and checks reply tickets with (§6.2); derived from the CP's token signing root, never logged. */
  ticketKey: z.string().min(43)
})
export type RcEmailDeployment = z.infer<typeof RcEmailDeployment>

// C→R REP (corr = rc/auth id). Rejection is a `error` REP + close, not a reply.
// The CP's deployment snapshot, sent on every authentication; the GitHub secret is applied once per relay process, the Google Chat anchor on every registration.
export const RcDeploymentConfig = z.object({
  revision: z.number().int().nonnegative(),
  githubWebhookSecret: z.string().min(1).optional(),
  googleChatAnchor: RcGoogleChatAnchor.optional(),
  googleChatApp: RcGoogleChatDeploymentApp.optional(),
  msTeamsAnchor: RcMsTeamsAnchor.optional(),
  msTeamsApp: RcMsTeamsDeploymentApp.optional(),
  // Present once Setup holds the whole Email configuration; absent, the relay serves no mail.
  email: RcEmailDeployment.optional(),
  // Console links in provider-owned onboarding use the configured origin, without an organization path.
  webAppUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .optional(),
  // The relay pool's public origin (the CP's PUBLIC_RELAY_URL): a provider that signs for its callback URL is checked against it.
  publicRelayUrl: z
    .string()
    .url({ protocol: /^https?$/ })
    .optional()
})
export type RcDeploymentConfig = z.infer<typeof RcDeploymentConfig>

export const RcAuthOk = z.object({
  heartbeatSec: z.number().int(), // cadence the relay must emit rc/heartbeat at
  serverTime: z.string().datetime(),
  deploymentConfig: RcDeploymentConfig.optional(),
  // The secret the CP mints viewer TURN credentials from, so a relay serving TURN can check them; secret, never logged.
  computerTurnSecret: z.string().min(32).max(256).optional(),
  // CP-derived HMAC secret for verifying Mattermost interactive action button callbacks; secret, never logged.
  mattermostActionSecret: z.string().min(32).max(256).optional()
})
export type RcAuthOk = z.infer<typeof RcAuthOk>

// ── registration ─────────────────────────────────────────────────────────────

// R→C REQ → rc/registered. Announces this relay instance and where daemons can
// dial it. Re-sent on every (re)connect; the CP upserts and re-issues the id.
// `daemonUrl` MUST route to THIS instance (per-pod DNS or a relay-id-sticky
// path) — a pool-level random LB breaks the no-cross-pod-forwarding topology
// (design §5). The pool-level public ingress is env-level PUBLIC_RELAY_URL and
// is never registered here.
export const RcRegister = z.object({
  name: z.string().min(1), // deployment-side identity (pod name etc.)
  daemonUrl: z.string().min(1), // per-instance-routable WSS origin daemons dial
  // Relay feature advertisement (e.g. webchat_session_continuation_v1). The
  // default keeps old relays register-compatible; absent ⇒ no features.
  features: z.array(z.string()).default([]),
  // This instance's public STUN address (`stun:<host>:<port>`) for viewer hole punching; absent when it serves none.
  stunUrl: ComputerStunUrl.optional(),
  // This instance's public TURN addresses for viewer media without a punched path; sent only once it holds the TURN secret.
  turnUrls: z.array(ComputerTurnUrl).min(1).max(COMPUTER_TURN_URLS_MAX).optional()
})
export type RcRegister = z.infer<typeof RcRegister>

// C→R REP (corr = rc/register id).
export const RcRegistered = z.object({
  relayId: z.string().uuid(),
  // Optional compatibility discovery for a new relay connected to an older CP.
  serverFeatures: z.array(z.string()).default([])
})
export type RcRegistered = z.infer<typeof RcRegistered>

// `event` names what happened; a `wakeOnly` signal wakes follow-ups alone and resumes no session, and an issue's always is one.
export const RcPullRequestFeedback = PullRequestFeedbackSignal.extend({
  subject: FollowUpWatchSubject.optional(),
  event: FollowUpEventKind.optional(),
  wakeOnly: z.literal(true).optional()
}).refine((signal) => signal.subject !== 'issue' || signal.wakeOnly === true, {
  message: 'an issue signal wakes follow-ups only'
})
export type RcPullRequestFeedback = z.infer<typeof RcPullRequestFeedback>

export const RcPullRequestFeedbackResult = z.object({
  deliveryKey: z.string().min(1).max(200),
  accepted: z.boolean()
})
export type RcPullRequestFeedbackResult = z.infer<typeof RcPullRequestFeedbackResult>

// R→C EVT — liveness; drives `relay.lastSeenAt` and the failover sweeper.
export const RcHeartbeat = z.object({})
export type RcHeartbeat = z.infer<typeof RcHeartbeat>

// ── delegated verification (§9 / §10) ────────────────────────────────────────

/** The longest chat id the agent chat API accepts; `useChat` generates far shorter ones. */
export const AGENT_CHAT_ID_MAX_CHARS = 128

/** Why the CP refused an agent chat key, each of which the relay answers with its own status. */
export const AGENT_CHAT_KEY_REFUSAL = {
  invalidKey: 'invalid key',
  notPermitted: 'key not permitted',
  agentNotFound: 'agent not found',
  agentMoved: 'agent moved',
  agentUnavailable: 'agent unavailable'
} as const

// R→C REQ → rc/verify/ok. The relay holds no database, so it delegates credential
// checks to the CP: a daemon's API key on `rd/hello`, or a browser's CP-minted
// short-lived webchat token. The credential is secret material — NEVER log.
// `conversationBinding` is optional on the wire so a new CP can reject one old
// relay's webchat dial without closing the relay's shared control connection.
export const RcVerify = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ahp-client-key'),
    credential: z.string().min(1),
    agentId: z.string().uuid(),
    // The endpoint the relay advertised as the protected resource; an OAuth token's grant must name it.
    resource: z.string().url().max(2048).optional()
  }),
  z.object({
    kind: z.literal('daemon-key'),
    credential: z.string().min(1)
  }),
  // An in-cluster daemon's projected ServiceAccount token, reviewed against its cluster.
  z.object({
    kind: z.literal('daemon-token'),
    credential: z.string().min(1),
    // The daemonId claimed on `rd/hello`, forwarded unverified. CP binds a pool member token's
    // reviewed Pod UID to one member record and refuses any different claim.
    daemonId: z.string().uuid().optional()
  }),
  z.object({
    kind: z.literal('webchat-token'),
    credential: z.string().min(1),
    conversationBinding: z.literal('v1').optional(),
    protocol: z.literal('ahp').optional(),
    agentId: z.string().uuid().optional()
  }),
  // A desktop daemon's relay-audience channel token on `cr/hello` (computer-use.md §3.7): signed with its live channel key.
  z.object({
    kind: z.literal('computer-relay-token'),
    credential: z.string().min(1).max(2048),
    computerId: z.string().uuid()
  }),
  // An API key on the agent chat API (shared-bot-relay.md §10.4): the CP maps (key owner, agent, chat id) to its conversation.
  z.object({
    kind: z.literal('agent-chat-key'),
    credential: z.string().min(1),
    agentId: z.string().uuid(),
    chatId: z.string().min(1).max(AGENT_CHAT_ID_MAX_CHARS)
  }),
  // An open webchat socket, re-checked by the principal its dial verified: no credential, and the answer is `ok` alone.
  z.object({
    kind: z.literal('webchat-access'),
    orgId: z.string().min(1),
    userId: z.string().min(1),
    agentId: z.string().uuid(),
    conversationId: z.string().uuid()
  })
])
export type RcVerify = z.infer<typeof RcVerify>

// C→R REP (corr = rc/verify id). `ok:false` carries no detail beyond `reason`
// (no existence oracle). On success the identity fields depend on `kind`:
//  - daemon-key     → daemonId + orgId
//  - daemon-token   → daemonId + orgId (same shape; a different credential)
//  - webchat-token  → userId (+ display `user`) + agentId + daemonId + orgId +
//    conversationId, where daemonId is the agent's CURRENT placement and the
//    conversation id is the CP-authorized binding carried by the token.
// One conversation participant, as resolved at verification time. `daemonId` is
// the agent's CURRENT placement; absent when the agent is unplaced or its daemon
// is not READY (the relay then refuses turns targeting it with `no_agent`).
export const RcWebchatParticipant = z.object({
  agentId: z.string().uuid(),
  daemonId: z.string().uuid().optional(),
  // The member that recorded this participant's current session, which is where its content is unless a shared store holds it. The relay carries it on every op so a member that reached the turn another way can refuse it (#2218).
  recordedDaemonId: z.string().uuid().optional(),
  primary: z.boolean().optional(),
  // This participant's own CP-selected continuation target, stamped on its rd/msg only; set on the peers a hook target's conversation brings (#2500).
  targetSessionId: z.string().min(1).optional(),
  // Who the token's user is to this participant; the relay stamps it on the turns and runtime changes it sends there.
  callerRole: ChatCallerRole.optional()
})
export type RcWebchatParticipant = z.infer<typeof RcWebchatParticipant>

export const RcVerifyResult = z.object({
  ahpGrant: AhpGrant.optional(),
  callerRole: ChatCallerRole.optional(),
  ok: z.boolean(),
  reason: z.string().optional(),
  orgId: z.string().optional(),
  daemonId: z.string().uuid().optional(),
  // computer-relay-token → the Computer the desktop proved it holds a live channel key for.
  computerId: z.string().uuid().optional(),
  userId: z.string().optional(),
  user: z.string().optional(), // display handle for the transcript author line
  // The author's public avatar URL, for a platform mirror that renders a per-message identity.
  userPicture: z.string().url().max(2_048).optional(),
  // A session continuation's author on the target session's platform (`<platform>:<tenant>:<memberId>`), from their linked accounts.
  userIdentities: z.array(z.string().min(1).max(512)).max(8).optional(),
  agentId: z.string().uuid().optional(),
  conversationId: z.string().uuid().optional(),
  // The conversation's full roster (multi-agent webchat). Singular agentId/daemonId
  // above stay the PRIMARY's values for rolling compatibility; `participants`
  // always includes the primary. Absent ⇒ single-agent conversation on an older CP.
  participants: z.array(RcWebchatParticipant).max(16).optional(),
  // Session-targeted continuation (webchat-cross-integration-continuation.md):
  // the CP-selected target session, by its outward id (§1.1). The relay copies it verbatim onto
  // every rd/msg for this conversation; it never originates in the browser and
  // is deliberately the only cross-system coordinate on the wire — every local
  // coordinate comes from the daemon's own session row.
  targetSessionId: z.string().min(1).optional(),
  remoteMcp: WebchatRemoteMcpEntitlement.optional(),
  // The primary agent's enabled chat APIs; the relay's chat API refuses a protocol absent here. Plain strings, so a newer CP's protocol never fails an older relay's parse.
  apiProtocols: z.array(z.string().min(1)).max(16).optional(),
  // The API key's owner could decide this agent's approvals in the console, so its calls may decide them too.
  callerApproves: z.boolean().optional()
})
export type RcVerifyResult = z.infer<typeof RcVerifyResult>

// R→C REQ → rc/github-comment-authz/ok. The relay asks the CP (which owns the
// App installation) for a current repository-permission verdict instead of
// treating webhook `author_association` as authority. This frame is deliberately
// metadata-only: authored content must never cross the relay↔CP control plane.
export const RcGithubHookFence = z
  .object({
    hookId: z.string().uuid(),
    configRevision: HookBigIntString,
    dispatchRevision: HookBigIntString
  })
  .strict()
export type RcGithubHookFence = z.infer<typeof RcGithubHookFence>

export const RcGithubCommentAuthz = z
  .object({
    hookId: z.string().uuid(),
    installationId: z.string().regex(/^[1-9]\d*$/),
    repoId: z.string().regex(/^[1-9]\d*$/),
    repoFullName: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
    // Legacy field name: comment deliveries carry `comment.user.login`, not
    // the top-level webhook action sender. Maintainer controls carry the actor.
    senderLogin: z.string().min(1),
    // An unmentioned thread comment may continue automatically only when both
    // its commenter and the issue/PR author still have write authority. An
    // explicit maintainer summon omits this second actor.
    subjectAuthorLogin: z.string().min(1).optional(),
    // Fence authorization to the exact compiled rule that accepted the
    // delivery. A stale relay copy cannot authorize after retarget/reassign.
    configRevision: HookBigIntString,
    dispatchRevision: HookBigIntString,
    // Thread-actor authorization is repository-wide, but every matching sibling
    // must still be fenced against current CP state before one allow verdict
    // can authorize the complete fan-out.
    siblingFences: z.array(RcGithubHookFence).min(1).optional()
  })
  .strict()
export type RcGithubCommentAuthz = z.infer<typeof RcGithubCommentAuthz>

// C→R REP (corr = rc/github-comment-authz id). Do not disclose the user's
// effective permission or which validation failed; the relay needs one bit.
export const RcGithubCommentAuthzResult = z.object({ allowed: z.boolean() }).strict()
export type RcGithubCommentAuthzResult = z.infer<typeof RcGithubCommentAuthzResult>

/** Neutral alias: the fence shape was never GitHub-specific. */
export const RcHookFence = RcGithubHookFence
export type RcHookFence = RcGithubHookFence

// R→C REQ → rc/codehost-membership-authz/ok — metadata-only live membership (gitlab-com-integration.md §12.2), not `.strict()` so it can grow; an older CP fails closed.
export const RcCodeHostMembershipAuthz = z
  .object({
    hookId: z.string().uuid(),
    provider: z.string().min(1), // 'gitlab' today; open string so a new host degrades per-value
    repoExternalId: z.string().regex(/^[1-9]\d*$/), // numeric project/repository id — the match key
    // Sender/actor numeric user id; an Azure DevOps actor is named by `actorIdentityId` instead, exactly one of the two.
    actorExternalId: z
      .string()
      .regex(/^[1-9]\d*$/)
      .optional(),
    // The actor's Azure DevOps identity id (azure-devops-integration.md §11.4); an older CP refuses the frame and the relay fails closed.
    actorIdentityId: z.guid().toLowerCase().optional(),
    // The actor's login for a provider that looks permission up by name (Gitea §8); the CP re-resolves it against the id.
    actorUsername: z.string().min(1).optional(),
    // An unmentioned thread continuation also gates the subject author; an explicit summon omits it.
    subjectAuthorExternalId: z
      .string()
      .regex(/^[1-9]\d*$/)
      .optional(),
    subjectAuthorUsername: z.string().min(1).optional(),
    // Fence authorization to the exact compiled rule that accepted the delivery.
    configRevision: HookBigIntString,
    dispatchRevision: HookBigIntString,
    siblingFences: z.array(RcHookFence).min(1).optional()
  })
  .superRefine((request, ctx) => {
    if ((request.actorExternalId === undefined) === (request.actorIdentityId === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['actorExternalId'],
        message: 'exactly one of actorExternalId and actorIdentityId is required'
      })
    }
  })
export type RcCodeHostMembershipAuthz = z.infer<typeof RcCodeHostMembershipAuthz>

// C→R REP (corr = rc/codehost-membership-authz id). One bit, same as GitHub.
export const RcCodeHostMembershipAuthzResult = z.object({ allowed: z.boolean() })
export type RcCodeHostMembershipAuthzResult = z.infer<typeof RcCodeHostMembershipAuthzResult>

// R→C REQ — signature-verified Check identity, suite identity, or waiting external-PR workflow control.
const GithubNumericId = z.string().regex(/^[1-9]\d*$/)
export const RcGithubRerequest = z.union([
  z
    .object({
      checkRunId: GithubNumericId,
      repoId: GithubNumericId,
      headSha: z.string().min(1),
      deliveryKey: z.string().min(1).max(200),
      // Rolling opt-in: a new CP includes baseSha only when a new relay asks.
      // This keeps replies to older strict-schema relays byte-compatible.
      includeBaseSha: z.literal(true).optional(),
      // An organization App delivered it: the Check must be that App's.
      appId: GithubNumericId.optional()
    })
    .strict(),
  z
    .object({
      scope: z.literal('suite'),
      appId: GithubNumericId,
      installationId: GithubNumericId,
      repoId: GithubNumericId,
      headSha: z.string().min(1),
      deliveryKey: z.string().min(1).max(200)
    })
    .strict(),
  z
    .object({
      scope: z.literal('workflow'),
      installationId: GithubNumericId,
      repoId: GithubNumericId,
      headSha: z.string().min(1),
      pullNumber: z.number().int().positive().optional(),
      deliveryKey: z.string().min(1).max(200)
    })
    .strict()
])
export type RcGithubRerequest = z.infer<typeof RcGithubRerequest>

// C→R REP — a bare denial or durable run targets that relay re-fences against current compiled rules.
const RcGithubRerequestTarget = z
  .object({
    hookId: z.string().uuid(),
    pullNumber: z.number().int().positive(),
    baseSha: z.string().min(1),
    configRevision: HookBigIntString,
    dispatchRevision: HookBigIntString
  })
  .strict()
export const RcGithubRerequestResult = z.union([
  z.object({ allowed: z.literal(false) }).strict(),
  z
    .object({
      allowed: z.literal(true),
      hookId: z.string().uuid(),
      pullNumber: z.number().int().positive(),
      baseSha: z.string().min(1).optional(),
      configRevision: HookBigIntString,
      dispatchRevision: HookBigIntString
    })
    .strict(),
  z
    .object({
      allowed: z.literal(true),
      targets: z.array(RcGithubRerequestTarget).min(1)
    })
    .strict()
])
export type RcGithubRerequestResult = z.infer<typeof RcGithubRerequestResult>

// ── hooks (webhook-triggers-and-github-events.md; pool-wide broadcast) ──────

/** The github member of a compiled rule (P2). */
export const RcGithubHookRule = z.object({
  repoId: z.string(), // GitHub numeric repo id (BigInt as string) — the match key
  repoFullName: z.string(), // display/logs only; never matched on
  // Immutable per-thread session namespace; optional for a CP that predates rename-stable affinity.
  sessionKeyPrefix: z.string().min(1).optional(),
  events: z.array(z.string()), // 'issues:opened' / 'pull_request:*' / …
  labelFilter: z.array(z.string()),
  // Draft PR revisions do not fire; `ready_for_review` reviews the head instead. Absent on a CP that predates it.
  skipDrafts: z.boolean().optional(),
  // Scopes GitHub's shared issue_comment event to the console-selected thread families; absent or empty keeps the legacy repo-wide meaning.
  commentFamilies: z.array(z.enum(['issues', 'pull_request'])).optional(),
  // P3 summon mode: authored text must @-mention this agent or the App; thread events still pass the live maintainer gate.
  mentionOnly: z.boolean(),
  // The broadcast handle: `@<appSlug>` keeps every matching rule in the repo fan-out (compiled from GITHUB_APP_SLUG).
  appSlug: z.string().optional(),
  // The org's other GitHub Apps (the built-in one included): their same-repository pull request revisions are the internal CI lane too.
  internalAppSlugs: z.array(z.string()).optional(),
  // The targeted handle: `@<agentName>` keeps only this agent's rules; optional for a CP that predates targeted mentions.
  agentName: z.string().optional(),
  // The org's valid installation ids (BigInt as string): an event fires only if payload.installation.id is in the set.
  installationIds: z.array(z.string())
})
export type RcGithubHookRule = z.infer<typeof RcGithubHookRule>

/** Relays that fill an installation rule's repository in from each event advertise this (webhook-triggers-and-github-events.md, Installation-Wide Rows). */
export const HOOK_GITHUB_INSTALLATION_V1_FEATURE = 'hook-github-installation-v1'

/** A relay that forwards a generic rule's `webhook.instructions` on each delivery, so the CP may send it one. */
export const HOOK_INSTRUCTIONS_V1_FEATURE = 'hook-instructions-v1'

/** An installation-wide github rule: every repository of one App installation, the event naming the repository; its session prefix is `github:<repoId>`. */
export const RcGithubInstallationHookRule = RcGithubHookRule.omit({
  repoId: true,
  repoFullName: true,
  sessionKeyPrefix: true
}).extend({
  installationId: z.string().regex(/^[1-9]\d*$/), // the covered installation (BigInt as string) — the match key
  accountLogin: z.string().min(1) // display/logs only; never matched on
})
export type RcGithubInstallationHookRule = z.infer<typeof RcGithubInstallationHookRule>

/** The gitlab member of a compiled rule (gitlab-com-integration.md §11.3); it carries the signing token inline, so the rule is NEVER logged. */
export const RcGitlabHookRule = z.object({
  projectId: z.string().regex(/^[1-9]\d*$/), // numeric project id — the match key
  projectPath: z.string().min(1), // display/logs only; never matched on
  sessionKeyPrefix: z.string().min(1), // rename-stable per-thread namespace: gitlab:<projectId>
  events: z.array(z.string()), // 'issues:*' / 'merge_request:*' / 'push:*' …
  // Non-empty ⇒ the subject's CURRENT labels must intersect it (case-insensitive); optional for a CP predating the filter.
  labelFilter: z.array(z.string()).optional(),
  commentFamilies: z.array(z.enum(['issues', 'merge_request'])).optional(),
  mentionOnly: z.boolean(),
  agentName: z.string().optional(),
  // The binding's runtime identity: loop prevention (§12.1) and the mention/reviewer targets.
  serviceAccountUserId: z.string().regex(/^[1-9]\d*$/),
  serviceAccountUsername: z.string().min(1),
  // §12.1 veto set: every managed account bound to the project; additive optional (§17.3), a rule without it vetoes only the account above.
  boundServiceAccountUserIds: z.array(z.string().regex(/^[1-9]\d*$/)).optional(),
  // whsec_ Standard Webhooks signing key for §11.2 verification.
  signingToken: z.string().min(1),
  // The instance this rule addresses (§24.4), copied opaquely onto forwarded metadata as the turn-time host fence; absent means GitLab.com.
  host: z.string().optional()
})
export type RcGitlabHookRule = z.infer<typeof RcGitlabHookRule>

/** The gitea member of a compiled rule (gitea-integration.md §7); it carries the signing key inline, so the rule is NEVER logged. */
export const RcGiteaHookRule = z.object({
  repoId: z.string().regex(/^[1-9]\d*$/), // numeric repository id — the match key
  repoPath: z.string().min(1), // display/logs only; never matched on
  sessionKeyPrefix: z.string().min(1), // rename-stable per-thread namespace: gitea:<repoId>
  events: z.array(z.string()), // 'issues:*' / 'merge_request:*' / 'push:*' …
  // Non-empty ⇒ the subject's CURRENT labels must intersect it (case-insensitive); additive optional, an older relay ignores it.
  labelFilter: z.array(z.string()).optional(),
  // The comment SUBJECT vocabulary (`is_pull`), not the event family: the CP maps a stored `merge_request` scope here.
  commentFamilies: z.array(z.enum(['issues', 'pull_request'])).optional(),
  mentionOnly: z.boolean(),
  agentName: z.string().optional(),
  // The connection's single bot user: the §8 veto set and the mention/reviewer target. Gitea's
  // permission lookup is by username, so the relay forwards the login beside the numeric id.
  botUserId: z.string().regex(/^[1-9]\d*$/),
  botUsername: z.string().min(1),
  // Hex HMAC-SHA256 key for the `X-Gitea-Signature` verification of §7.
  signingKey: z.string().min(1),
  // The successor key mid-rotation (§7): the relay accepts either until the CP promotes it.
  nextSigningKey: z.string().min(1).optional(),
  // The instance this rule addresses (§3), copied opaquely onto forwarded metadata as the turn-time host fence; absent means gitea.com.
  host: z.string().optional()
})
export type RcGiteaHookRule = z.infer<typeof RcGiteaHookRule>

/** The fixed Basic user name every Azure DevOps subscription is created with (azure-devops-integration.md §11.2); the password is the signing key. */
export const AZURE_DEVOPS_HOOK_BASIC_USER = 'agentconnect'

/** One recorded service hook subscription of the binding and the delivery kind it was created for. */
export const RcAzureDevOpsHookSubscription = z.object({
  subscriptionId: z.guid().toLowerCase(),
  kind: AzureDevOpsDeliveryKind
})
export type RcAzureDevOpsHookSubscription = z.infer<typeof RcAzureDevOpsHookSubscription>

/** The azureDevOps member of a compiled rule (azure-devops-integration.md §11.3); it carries the signing keys inline, so the rule is NEVER logged. */
export const RcAzureDevOpsHookRule = z
  .object({
    repoId: z.string().regex(/^[1-9]\d*$/), // the surrogate repository id
    repoPath: z.string().min(1), // organization/project/repository — display/logs only; never matched on
    sessionKeyPrefix: z.string().min(1), // rename-stable per-thread namespace: azure-devops:<repoId>
    ...AzureDevOpsRepoRouting.shape,
    // The organization's collection id, which every delivery names in `resourceContainers.collection`.
    instanceId: z.guid().toLowerCase(),
    // Every subscription the binding records: the relay's lookup key, each with the one kind it delivers.
    subscriptions: z.array(RcAzureDevOpsHookSubscription).min(1).max(16),
    events: z.array(z.string()), // 'merge_request:*' / 'push:*' …; no issues, releases or labels
    commentFamilies: z.array(z.enum(['pull_request'])).optional(),
    mentionOnly: z.boolean(),
    agentName: z.string().optional(),
    // The connection's identity: the §11.4 veto set and the broadcast mention.
    identityId: z.guid().toLowerCase(),
    // The Basic password each subscription sends; mid-rotation the next one verifies too.
    signingKey: z.string().min(1),
    nextSigningKey: z.string().min(1).optional(),
    // The key a promotion replaced, still accepted until its expiry so a queued retry is not refused.
    previousSigningKey: z.string().min(1).optional(),
    previousSigningKeyExpiresAt: z.string().datetime().optional()
  })
  .superRefine((rule, ctx) => {
    if ((rule.previousSigningKey === undefined) !== (rule.previousSigningKeyExpiresAt === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['previousSigningKeyExpiresAt'],
        message: 'previousSigningKey and previousSigningKeyExpiresAt go together'
      })
    }
    const ids = rule.subscriptions.map((subscription) => subscription.subscriptionId)
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: 'custom', path: ['subscriptions'], message: 'a subscription is recorded once' })
    }
  })
export type RcAzureDevOpsHookRule = z.infer<typeof RcAzureDevOpsHookRule>

/** A code-host rule's routing scope: one routing per organization, repository and subject family, hosted by one watching agent. */
export const RcHookRouting = z.object({
  routingId: z.string().uuid(),
  decisionId: z.string().uuid(),
  // The watching agent whose daemon evaluates, and that daemon, so every relay names the same host.
  evaluationAgentId: z.string().uuid(),
  evaluationDaemonId: z.string().uuid()
})
export type RcHookRouting = z.infer<typeof RcHookRouting>

// C→R EVT — one enabled hook's compiled rule, broadcast to the WHOLE pool
// (webhook-type ingress is pool-served, shared-bot-relay.md §5). Upsert
// semantics: the CP re-sends the full frame on hook create/update/enable, on
// agent placement moves, and (github kind) when the org's installation set
// changes; disable/delete send `rc/hook-remove`. After a relay (re)registers
// the CP replays every enabled hook — the relay's table is a memory copy.
// `hmacSecret` is secret material — NEVER log this frame.
export const RcHookAssign = z
  .object({
    hookId: z.string().uuid(),
    kind: z.enum(HOOK_KINDS),
    agentId: z.string().uuid(),
    daemonId: z.string().uuid(), // the agent's CURRENT placement; re-sent on moves
    // R1/R2a rolling fields. Partial/absent remains decodable, but the relay
    // propagates an incomplete tuple with review/reporting forced off.
    ...OptionalHookConfigSnapshot.shape,
    sessionMode: z.enum(['perDelivery', 'perThread', 'perSubject', 'shared']),
    target: CronTarget.optional(), // output anchoring; absent ⇒ headless
    // The repository scope's Decision routing this rule belongs to; its events go once to the evaluation host (code-host-decisions.md §4).
    routing: RcHookRouting.optional(),
    // kind=webhook — required for that kind (enforced at the CP compile site)
    webhook: z
      .object({
        urlToken: z.string().min(1), // ingress routing key (capability URL)
        hmacSecret: z.string().optional(), // optional X-AC-Signature key
        // Only to relays advertising HOOK_INSTRUCTIONS_V1_FEATURE: an older one would drop it and run the payload as the instruction.
        instructions: HookInstructions.optional(),
        // A targeted delivery's anchor is edited to show the run's final reply; an older relay drops it and the anchor stays.
        replyInAnchor: z.boolean().optional()
      })
      .optional(),
    // kind=github (P2) — required for that kind, unless the rule is installation-wide
    github: RcGithubHookRule.optional(),
    // kind=github installation row — only to relays advertising HOOK_GITHUB_INSTALLATION_V1_FEATURE
    githubInstallation: RcGithubInstallationHookRule.optional(),
    // kind=gitlab (gitlab-com-integration.md §11.3) — required for that kind
    gitlab: RcGitlabHookRule.optional(),
    // kind=gitea (gitea-integration.md §7) — required for that kind
    gitea: RcGiteaHookRule.optional(),
    // kind=azure-devops (azure-devops-integration.md §11.3) — required for that kind, only to relays advertising azure-devops-hooks-v1
    azureDevOps: RcAzureDevOpsHookRule.optional()
  })
  .superRefine((rule, ctx) => {
    if (rule.github !== undefined && rule.githubInstallation !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['githubInstallation'],
        message: 'a rule watches a repository or an installation, not both'
      })
    }
    if (rule.dispatchDaemonId !== undefined && rule.dispatchDaemonId !== rule.daemonId) {
      ctx.addIssue({
        code: 'custom',
        path: ['dispatchDaemonId'],
        message: 'dispatchDaemonId must equal daemonId on a compiled rule'
      })
    }
  })
export type RcHookAssign = z.infer<typeof RcHookAssign>

/** The rule member each provider's kind carries; a provider missing here fails to compile below. */
interface CodeHostHookRuleByProvider {
  github: RcGithubHookRule
  gitlab: RcGitlabHookRule
  gitea: RcGiteaHookRule
  'azure-devops': RcAzureDevOpsHookRule
}

/** Decode-time view of a compiled code-host rule (gitea-integration.md §13): `kind` names the provider whose member carries the rule, plus the rename-stable repo key. */
export type CodeHostHookRule<P extends CodeHostProvider = CodeHostProvider> = {
  [K in P]: { provider: K; repo: Required<CodeHostRepoRef>; rule: CodeHostHookRuleByProvider[K] }
}[P]

/** The code-host rule a compiled rule carries; undefined for the generic kind or a kind missing its member. */
export function codeHostHookRuleOf(
  rule: Pick<RcHookAssign, 'kind' | 'github' | 'gitlab' | 'gitea' | 'azureDevOps'>
): CodeHostHookRule | undefined {
  if (rule.kind === 'github' && rule.github) {
    const { repoId: externalId, repoFullName: path } = rule.github
    return { provider: 'github', repo: { provider: 'github', externalId, path }, rule: rule.github }
  }
  if (rule.kind === 'gitlab' && rule.gitlab) {
    const { projectId: externalId, projectPath: path } = rule.gitlab
    return { provider: 'gitlab', repo: { provider: 'gitlab', externalId, path }, rule: rule.gitlab }
  }
  if (rule.kind === 'gitea' && rule.gitea) {
    const { repoId: externalId, repoPath: path } = rule.gitea
    return { provider: 'gitea', repo: { provider: 'gitea', externalId, path }, rule: rule.gitea }
  }
  if (rule.kind === 'azure-devops' && rule.azureDevOps) {
    const { repoId: externalId, repoPath: path } = rule.azureDevOps
    const repo = { provider: 'azure-devops', externalId, path } as const
    return { provider: 'azure-devops', repo, rule: rule.azureDevOps }
  }
  return undefined
}

// C→R EVT — drop one rule (hook disabled / deleted / agent unplaced).
export const RcHookRemove = z.object({
  hookId: z.string().uuid()
})
export type RcHookRemove = z.infer<typeof RcHookRemove>

/** Definite pre-dispatch unavailability: the relay found no live connection for
 * the assigned daemon, so no agent turn or external review effect could start. */
export const HOOK_DELIVERY_REASON_DAEMON_OFFLINE = 'daemon_offline' as const
/** Definite pre-admission refusal while the selected daemon is draining. */
export const HOOK_DELIVERY_REASON_DAEMON_DRAINING = 'rejected:draining' as const
/** Definite pre-admission refusal after no routed daemon acquired the agent duty. */
export const HOOK_DELIVERY_REASON_DAEMON_NOT_HOLDER = 'rejected:not_holder' as const
/** Ambiguous delivery: the daemon may have admitted the message before the ACK
 * was lost. Record it consistently, but do not automatically redeliver it
 * without cross-daemon idempotency or an end-to-end admission fence. */
export const HOOK_DELIVERY_REASON_DISPATCH_TIMEOUT = 'dispatch_timeout' as const
/** A PR authored outside the repository's write boundary is intentionally not
 * dispatched until a maintainer explicitly requests review. The failed
 * delivery-stage row is a metadata-only durable anchor for the actionable
 * informational Check; it does not represent an attempted agent turn. */
export const HOOK_DELIVERY_REASON_REVIEW_REQUEST_REQUIRED = 'review_request_required' as const

/** Identifier returned by GitHub when a maintainer clicks the Check action that
 * opens the first review generation for an external PR. */
export const GITHUB_REQUEST_REVIEW_ACTION = 'request_review' as const

/** Closed set of delivery failures proven to occur before durable daemon admission. */
export const RETRYABLE_HOOK_DELIVERY_REASONS = [
  HOOK_DELIVERY_REASON_DAEMON_OFFLINE,
  HOOK_DELIVERY_REASON_DAEMON_DRAINING,
  HOOK_DELIVERY_REASON_DAEMON_NOT_HOLDER
] as const
export type RetryableHookDeliveryReason = (typeof RETRYABLE_HOOK_DELIVERY_REASONS)[number]

const retryableHookDeliveryReasons = new Set<string>(RETRYABLE_HOOK_DELIVERY_REASONS)

export function isRetryableHookDeliveryReason(reason: unknown): reason is RetryableHookDeliveryReason {
  return typeof reason === 'string' && retryableHookDeliveryReasons.has(reason)
}

// R→C EVT (fire-and-forget) — delivery-stage bookkeeping, pure metadata (no
// payload ever). `accepted` opens the HookRun row (running); `failed` records a
// failed row outright. The daemon's `hook/report` completion EVT (frames/hook.ts,
// the control WS) later closes accepted rows; the HookRunReaper harvests the
// rest. Duplicate reports collapse on the CP's (hookId, deliveryKey) unique key.
export const RcRunReport = z
  .object({
    hookId: z.string().uuid(),
    deliveryKey: z.string().min(1),
    firedAt: z.string().datetime(), // relay ingest time == HookRun.startedAt
    agentId: z.string().uuid(),
    daemonId: z.string().uuid().optional(),
    ...OptionalHookConfigSnapshot.shape,
    event: z.string().min(1).optional(), // 'issues:opened' etc (github); absent for webhook kind
    github: GithubHookMetadata.optional(),
    gitlab: GitlabHookMetadata.optional(),
    gitea: GiteaHookMetadata.optional(),
    azureDevOps: AzureDevOpsHookMetadata.optional(),
    status: z.enum(['accepted', 'failed']),
    reason: z.string().optional() // delivery-stage reason; use isRetryableHookDeliveryReason before redelivery
  })
  .superRefine((report, ctx) => {
    if (
      report.daemonId !== undefined &&
      report.dispatchDaemonId !== undefined &&
      report.daemonId !== report.dispatchDaemonId
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['dispatchDaemonId'],
        message: 'dispatchDaemonId must equal daemonId on a delivery report'
      })
    }
  })
export type RcRunReport = z.infer<typeof RcRunReport>

// R→C EVT (fire-and-forget) — installation doorbell (webhook-triggers decision 11):
// the relay forwards a verified `installation`/`installation_repositories`
// event as a minimal poke; the CP re-pulls `GET /app/installations/{id}` as the
// source of truth (`action` is observational — the CP never writes from it).
// Emitted ONLY after X-Hub-Signature-256 verification. A dropped doorbell is
// safe for a durable claim: the setup callback / scoped manual Sync /
// mint-failure refresh paths converge eventually.
export const RcGithubInstallation = z.object({
  installationId: z.string().min(1), // GitHub numeric id (BigInt as string)
  action: z.string().min(1), // created|deleted|suspend|…|added|removed
  // Set when an organization App delivered it (its GitHub App id): the CP re-pulls that App's roster.
  appId: GithubNumericId.optional()
})
export type RcGithubInstallation = z.infer<typeof RcGithubInstallation>

// R→C EVT — one verified, body-free code-host delivery, matched or not (gitea-integration.md §6, §7): it verifies the binding and promotes a rotated key; a drop is never an error.
export const RcCodeHostDelivery = z.object({
  provider: CodeHostProviderString,
  repoExternalId: CodeHostExternalId,
  deliveryKey: z.string().min(1),
  receivedAt: z.string().datetime(),
  // Which of the rule's signing keys verified the body; absent means the current one. `previous` is Azure DevOps's retry window.
  verifiedWith: z.enum(['current', 'next', 'previous']).optional()
})
export type RcCodeHostDelivery = z.infer<typeof RcCodeHostDelivery>

// ── revocation (§9 revocation loop) ─────────────────────────────────────────

// C→R EVT — the daemon's credential was revoked / membership removed: the relay
// must immediately drop that daemon's connection and stop routing to it.
export const RcDaemonRevoke = z.object({
  daemonId: z.string().uuid()
})
export type RcDaemonRevoke = z.infer<typeof RcDaemonRevoke>

// The Block Kit `action_id` on a shared bot's 👤 switch-agent button (§10.1; older
// posted messages may still carry the same action on their footer). The DAEMON renders
// the button (send-only) and the RELAY receives the click over HTTP interactivity — they're
// different processes, so the id is pinned here as the single source. The `callback_id`
// on the relay-owned default-agent modal shares the same string. Session configuration
// uses `SLACK_STATUS_ACTION.manage` (⚙️) instead.
export const SHARED_CONFIG_ACTION_ID = 'ac_shared_channel_config'

/** The Block Kit `action_id` on a shared status bar's inline agent selector.
 *  The relay owns the shared app's HTTP interaction edge and answers both the
 *  external-select suggestions and the resulting channel-default selection. Keep
 *  this separate from {@link SHARED_CONFIG_ACTION_ID}: older posted messages still
 *  use that id for the legacy 👤 button + modal flow. */
export const SHARED_AGENT_SELECT_ACTION_ID = 'ac_shared_agent_select'

// `SLACK_MANAGE_SESSION_SHORTCUT_CALLBACK_ID` is declared in the app manifest, so
// it lives in `../slack-app-manifest.ts` and is re-exported from the package root
// alongside the ids below. See that file for why it cannot import back into here.

/** Slack action ids shared by the daemon-owned status modal and the relay-owned
 *  HTTP interaction edge. Dedicated bots handle them in the daemon directly; shared bots
 *  forward them from the relay to the target daemon. */
export const SLACK_STATUS_ACTION = {
  more: 'ac_more',
  manage: 'ac_manage',
  setModel: 'ac_set_model',
  setEffort: 'ac_set_effort',
  setPermissionMode: 'ac_set_permission_mode',
  setFast: 'ac_set_fast',
  setOutput: 'ac_set_output',
  cancel: 'ac_cancel',
  view: 'ac_view'
} as const

/** Slack action ids/codecs shared by the daemon-rendered human-input cards and
 * the relay-owned HTTP interaction edge. Keeping them on the wire package prevents
 * direct Socket Mode and HTTP relay mode from interpreting the same card differently. */
export const PERMISSION_ACTION_PREFIX = 'ac_perm'
export const ELICIT_ACTION_PREFIX = 'ac_elicit'
export const ELICIT_DISMISS_ACTION = 'ac_elicit_dismiss'
/** The Confirm button on an elicitation card whose fields are `input` blocks — a select, a
 *  checkbox list or a typed box never submits on its own. Nothing is tracked between the two:
 *  Confirm reads every field out of its OWN payload's message state, so what it submits is the
 *  state that card was in when this reader tapped it. Its `value` is the bare request id. */
export const ELICIT_CONFIRM_ACTION = 'ac_elicit_confirm'

/** The `action_id` every one of those `input` elements carries. One input per block, because
 *  Slack keys the submitted state by BLOCK id — {@link elicitFormBlockId} is that key. */
export const ELICIT_FORM_INPUT_ACTION = 'ac_elicit_input'

const ELICIT_FORM_BLOCK_PREFIX = 'ac_elicit_f'

/** The block id of the card's Nth field. The INDEX rather than the property name: a property
 *  name can outrun Slack's own id length, and the daemon re-derives the field list from the
 *  card's params anyway (#1815), so an index is all the wire has to carry. */
export function elicitFormBlockId(index: number): string {
  return `${ELICIT_FORM_BLOCK_PREFIX}${index}`
}

/** The field index one of those block ids names, or null when the id is not one of ours. */
export function elicitFormBlockIndex(blockId: string): number | null {
  if (!blockId.startsWith(ELICIT_FORM_BLOCK_PREFIX)) return null
  const digits = blockId.slice(ELICIT_FORM_BLOCK_PREFIX.length)
  return /^\d+$/.test(digits) ? Number(digits) : null
}

/** One interactive payload's state — every `input` block of the message, keyed by block then
 *  action id. Slack has carried the full message state on `block_actions` since 2020-09-01, so a
 *  Confirm tap arrives with the same shape a view submission does: a typed `value`, one
 *  `selected_option`, or a list. */
export interface SlackViewState {
  values?:
    | Record<
        string,
        | Record<
            string,
            | {
                value?: unknown
                selected_option?: { value?: unknown } | null
                selected_options?: { value?: unknown }[]
              }
            | undefined
          >
        | undefined
      >
    | undefined
}

/** What the reader typed and picked on a form card, keyed by the field's BLOCK id so a per-field
 *  verdict can name the very same key. A blank input and a cleared select are OMITTED rather than
 *  reported as empty: an untouched optional field is absent from the answer, which is what the
 *  schema means by optional, and the daemon's own accept check is what decides whether a required
 *  one may be missing. Pure. */
export function elicitFormViewValues(state: SlackViewState | undefined): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [blockId, block] of Object.entries(state?.values ?? {})) {
    if (elicitFormBlockIndex(blockId) === null) continue
    const input = block?.[ELICIT_FORM_INPUT_ACTION]
    if (!input) continue
    if (Array.isArray(input.selected_options)) {
      const values = input.selected_options.map((o) => o.value)
      if (values.every((v) => typeof v === 'string')) out[blockId] = values as string[]
      continue
    }
    const picked = input.selected_option?.value
    if (typeof picked === 'string') out[blockId] = picked
    else if (typeof input.value === 'string' && input.value.length) out[blockId] = input.value
  }
  return out
}

/** Encode/decode the choice carried by permission and elicitation buttons. The
 * daemon-generated request id is `|`-free; runtime-owned option values may contain it. */
export function encodePermValue(requestId: string, optionId: string): string {
  return `${requestId}|${optionId}`
}

export function decodePermValue(value: string): { requestId: string; optionId: string } | null {
  const i = value.indexOf('|')
  return i < 0 ? null : { requestId: value.slice(0, i), optionId: value.slice(i + 1) }
}

/** One short choice from the compact Slack status overflow. Slack caps option
 *  values at 150 characters; the longer session target rides in `block_id`. */
export const SlackStatusOverflowAction = z.enum(['switch-agent', 'manage', 'cancel'])
export type SlackStatusOverflowAction = z.infer<typeof SlackStatusOverflowAction>

const LegacySlackStatusOverflowValue = z
  .object({
    v: z.literal(1),
    action: SlackStatusOverflowAction,
    target: z.string().min(1)
  })
  .strict()

export type SlackStatusOverflowValue = {
  action: SlackStatusOverflowAction
  target?: string
}

export function encodeSlackStatusOverflowValue(action: SlackStatusOverflowAction): string {
  return action
}

export function decodeSlackStatusOverflowValue(value: string): SlackStatusOverflowValue | null {
  const compact = SlackStatusOverflowAction.safeParse(value)
  if (compact.success) return { action: compact.data }
  try {
    const legacy = LegacySlackStatusOverflowValue.safeParse(JSON.parse(value))
    return legacy.success ? { action: legacy.data.action, target: legacy.data.target } : null
  } catch {
    return null
  }
}

/** Opaque routing target carried by a shared bot's session-config button and modal.
 *  Slack returns it unchanged in `action.value` / `view.private_metadata`; the relay
 *  validates the agent against its current bot assignment before forwarding. */
export const SharedSlackStatusTarget = z
  .object({
    v: z.literal(1),
    agentId: z.string().min(1),
    integrationId: z.string().min(1),
    sessionKey: z.string().min(1)
  })
  .strict()
export type SharedSlackStatusTarget = z.infer<typeof SharedSlackStatusTarget>

export function encodeSharedSlackStatusTarget(target: Omit<SharedSlackStatusTarget, 'v'>): string {
  return JSON.stringify({ v: 1, ...target })
}

export function decodeSharedSlackStatusTarget(value: string): SharedSlackStatusTarget | null {
  try {
    const parsed = SharedSlackStatusTarget.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

// ── shared-bot assignment + routing (§7.1 / §10) ─────────────────────────────

// One attributed routing rule the relay arbitrates inbound against. Unlike the
// daemon's local BindRule this ALREADY carries its target (agentId + the daemon
// to forward to + the integration id to send the reply back through) — the
// CP→relay protocol is new, so the v1 "owner side can't express attribution"
// blocker is fixed by attaching attribution here (§3). `scope` narrows the rule
// to a channel/thread (channel ownership → per-channel default agent, §10).
export const AttributedRoute = z.object({
  agentId: z.string().uuid(),
  daemonId: z.string().uuid(),
  integrationId: z.string().uuid(),
  scope: z.object({ channel: z.string().optional(), thread: z.string().optional() }).optional(),
  match: BindMatch,
  decisionId: z.string().min(1).max(128).optional() // present exactly when match.kind === 'decision'
})
export type AttributedRoute = z.infer<typeof AttributedRoute>

// Ingress-only credentials handed to the relay. Slack currently keeps its bot
// token here for the existing HTTP interaction/channel APIs. Feishu deliberately
// sends only callback verification material: its app secret and all provider API
// egress stay on the daemon. Secret — NEVER log this frame.
export const RcBotSecrets = z.union([
  // The typed variants keep full validation for today's platforms AND pass unknown
  // keys through (`catchall`): a bag that satisfies a typed prefix may still carry
  // additional credential fields a newer platform module needs — stripping them
  // here would hand the §6.7 platform-module boundary less than what was on the
  // wire. Ordered first so validation still applies during the window.
  z
    .object({
      botToken: z.string(),
      signingSecret: z.string()
    })
    .catchall(z.unknown()),
  z
    .object({
      verificationToken: z.string(),
      encryptKey: z.string().optional()
    })
    .catchall(z.unknown()),
  // §6.7 open reader: a platform this build predates ships an opaque secret bag;
  // the relay's platform module (S3) validates its shape.
  z.record(z.string(), z.unknown())
])
export type RcBotSecrets = z.infer<typeof RcBotSecrets>

// One member agent's display info — the relay holds no DB, so it can't resolve a
// name from an id. Carried so the relay can label the per-channel "default agent"
// picker modal (§10.1 config button). Ids alone aren't enough for a human list.
export const RcAgentDirEntry = z.object({
  agentId: z.string().uuid(),
  name: z.string(), // the slug; the modal shows it (displayName folded in by the CP if set)
  daemonId: z.string().uuid(),
  // Rolling optional: new CPs include the install id so a receive-only relay can
  // hand an unroutable gated callback to the daemon that owns provider egress.
  integrationId: z.string().uuid().optional()
})
export type RcAgentDirEntry = z.infer<typeof RcAgentDirEntry>

// One conversation's DEFAULT agent — the ladder rung consulted after keyword and
// thread continuity and before the group's `defaultAgentId` (linear-integration.md
// §6.2). It is what a conversation row's owner compiles to on a platform whose every
// event already addresses the bot, where a channel-scoped route would instead outrank
// the keyword and continuity rungs. Empty on every platform without that axis.
export const RcConversationDefault = z.object({
  channel: z.string().min(1),
  agentId: z.string().uuid(),
  daemonId: z.string().uuid(),
  integrationId: z.string().uuid()
})
export type RcConversationDefault = z.infer<typeof RcConversationDefault>

// One executable By decision routing conversation and the one daemon that evaluates it (message-intake.md §6).
export const RcRoutedConversation = z.object({
  channel: z.string().min(1),
  decisionId: z.string().min(1).max(128),
  evaluationDaemonId: z.string().uuid(),
  // The agents its routing can select. Saving the routing needs edit rights on each, so it enables a gated (§14)
  // one in this conversation as a channel-scoped route does; absent ⇒ an older CP, only routes enable one
  targetAgentIds: z.array(z.string().uuid()).max(64).optional()
})
export type RcRoutedConversation = z.infer<typeof RcRoutedConversation>

// C→R EVT — load a shared bot's INBOUND routing + credentials onto this relay:
// inbound arrives over the shared HTTP Events API endpoints (`/slack/events`,
// `/slack/interactions`) and is arbitrated against `routes`. Whole-pool: the CP
// BROADCASTS this to EVERY connected relay (any pod may receive an event via the
// stable `PUBLIC_RELAY_URL` LB); there is no per-bot relay placement. `members`
// lists which daemons/agents this bot serves (drives which daemon connections the
// relay expects). NEVER log.
export const RcBotAssign = z.object({
  botId: z.string().uuid(),
  // Console organization path for provider-owned management links; absent from older CPs.
  orgSlug: z.string().min(1).optional(),
  // Bindings outlive daemon availability; an empty array means the installation is disconnected.
  installedAgentIds: z.array(z.string().uuid()).optional(),
  // S1a open reader (route.ts Platform policy). The CP only emits ids the
  // relay build supports; the relay's assign handler already refuses an
  // unsupported platform gracefully ("not yet supported"), never the socket.
  platform: Platform,
  // §6.1: the platform's origin kind, so an older relay can classify an id a
  // newer CP introduces (always 'chat' for a bot assignment today). Overlaid on
  // the relay's built-in seed; absent (older CP) ⇒ the seed answers, and an id
  // neither classifies defaults to 'chat' (fail-closed in coordsDecision).
  originKind: z.string().min(1).optional(),
  // Install GENERATION of the credentials below — advanced by the CP every time a
  // fresh credential lands on this bot. The relay echoes it back in
  // `rc/bot-revoked` so the CP can refuse a revocation observed under a credential
  // that has since been replaced (Slack does not order lifecycle events). Absent
  // ⇒ the CP applies revocations without the revision arm of the fence.
  credentialRevision: z.number().int().nonnegative().optional(),
  secrets: RcBotSecrets,
  // §6.7 opaque INGRESS bag — the ONE carrier of the per-platform demux identity
  // (Slack: apiAppId "A…" + the distributed-install teamId "T…" + botUserId;
  // Feishu: appId "cli_…"). Shape validation belongs to the platform module on
  // both ends (S3): the CP provider's `projectBotAssign` produces it, the
  // relay's `toBotAssignment` / platform ingress plugin consume it. The legacy
  // named top-level twins (`apiAppId`/`teamId`/`botUserId`) left the schema with
  // the S3 protocol cleanup — emission stopped when the bag landed (#556) and
  // the bag-preferring reader shipped before that (#545), so nothing deployed
  // reads or writes them.
  ingress: z.unknown().optional(),
  members: z.array(z.object({ daemonId: z.string().uuid(), agentIds: z.array(z.string().uuid()) })),
  agents: z.array(RcAgentDirEntry).default([]), // member directory (id→name) for the config modal
  routes: z.array(AttributedRoute),
  defaultAgentId: z.string().uuid().optional(), // bare @bot / DM fallback within the group (§10.3)
  defaultDaemonId: z.string().uuid().optional(),
  // Conversation gating (resource-visibility.md §14): member agents whose ingress is
  // fail-closed. The relay's thread-affinity rung honours a binding to a gated agent
  // only while that agent still has a channel-scoped route in the conversation —
  // otherwise a thread bound before the gate was applied would keep routing forever.
  gatedAgentIds: z.array(z.string().uuid()).default([]),
  // Channels switched OFF for this bot. The relay's ladder has rungs no
  // channel-scoped route can suppress — unscoped keyword, the group's
  // `defaultAgentId`, thread continuity — so an Off channel needs a subtractive
  // fence rather than the mere absence of a route. A muted channel resolves to no
  // target at all. Bot-scoped, matching how an HTTP bot's channels converge on one
  // owner, and how the trigger is replicated across its membership rows. Defaults empty.
  mutedChannels: z.array(z.string()).default([]),
  // The muted channels that are Off rather than a held decision: an addressed message there gets the §14.3 notice.
  offChannels: z.array(z.string()).default([]),
  // Per conversation, the bot senders whose posts activate no agent of this bot there.
  blockedBotSenders: z.array(ChannelBlockedBotSenders).optional(),
  // §14.3 gating notice in a CHANNEL: the relay that posts it, since a channel mention's two event copies may land on different pods; absent ⇒ no relay posts.
  noticeAuthority: z.string().uuid().optional(),
  // §14.10: ms left in which a gated member's own new room may still be opening, so an unrouted message in a room this bot owns is retried rather than refused.
  roomOpeningMs: z.number().int().positive().max(120_000).optional(),
  // linear-integration.md §6.2 — the per-conversation default rung's table, keyed by
  // channel id, and the fact the thread-affinity gate reads for a gated agent on an
  // `ownerAsDefault` platform (its grant is the default seat it holds). Empty elsewhere.
  conversationDefaults: z.array(RcConversationDefault).default([]),
  // §9.1's platform axis, projected so the relay can pick the terminal `grant-withdrawn`
  // affinity refusal over Slack's fall-through without ever reading a platform name.
  ownerAsDefault: z.boolean().default(false),
  // Executable routed conversations only (held ones are muted); absent means none, as from an older CP.
  routedConversations: z.array(RcRoutedConversation).default([])
})
export type RcBotAssign = z.infer<typeof RcBotAssign>

// C→R EVT — release a shared bot from this relay (bot un-shared, uninstalled, or
// re-placed onto another relay): close the ingest, drop the routing table.
export const RcBotUnassign = z.object({
  botId: z.string().uuid(),
  // The install GENERATION this release describes. A revocation decides and
  // commits, then broadcasts — and a re-install can land in that gap, commit
  // N+1, and broadcast its own assign FIRST. An unfenced unassign arriving after
  // it would tear down the live ingest of a credential it never described. The
  // relay therefore ignores an unassign whose revision is older than the
  // assignment it currently holds. Absent ⇒ unconditional release (a transport
  // flip, an un-share, the last install removed — none of which race a
  // credential).
  credentialRevision: z.number().int().nonnegative().optional()
})
export type RcBotUnassign = z.infer<typeof RcBotUnassign>

// C→R EVT — hot-update the routing table for an already-assigned bot (channel
// ownership / membership / default-agent change) WITHOUT re-opening the ingest.
export const RcRoutes = z.object({
  botId: z.string().uuid(),
  members: z.array(z.object({ daemonId: z.string().uuid(), agentIds: z.array(z.string().uuid()) })),
  agents: z.array(RcAgentDirEntry).default([]),
  routes: z.array(AttributedRoute),
  defaultAgentId: z.string().uuid().optional(),
  defaultDaemonId: z.string().uuid().optional(),
  gatedAgentIds: z.array(z.string().uuid()).default([]), // §14 — see RcBotAssign.gatedAgentIds
  mutedChannels: z.array(z.string()).default([]), // Off channels — see RcBotAssign.mutedChannels
  offChannels: z.array(z.string()).default([]), // see RcBotAssign.offChannels
  blockedBotSenders: z.array(ChannelBlockedBotSenders).optional(), // see RcBotAssign.blockedBotSenders
  noticeAuthority: z.string().uuid().optional(), // §14.3 — see RcBotAssign.noticeAuthority
  roomOpeningMs: z.number().int().positive().max(120_000).optional(), // §14.10 — see RcBotAssign.roomOpeningMs
  // Rides the hot update too: an owner edit converges through `syncRoutes` without a
  // re-assign, so an already-connected relay would otherwise keep the old default —
  // and with it the old grant fact — after exactly the edit this rung exists for.
  // The immutable `ownerAsDefault` axis stays assignment-scoped.
  conversationDefaults: z.array(RcConversationDefault).default([]),
  routedConversations: z.array(RcRoutedConversation).default([]) // see RcBotAssign.routedConversations
})
export type RcRoutes = z.infer<typeof RcRoutes>

// C→R EVT — durable per-sessionKey thread affinity BROADCAST leg (§10 step 3): the
// CP persists a (botId, sessionKey)→{agentId, daemonId} binding reported by a relay
// via `rc/thread-assign` and broadcasts it to EVERY connected relay, so any pool pod
// that later receives an un-mentioned follow-up routes it to the same agent. A relay
// also learns affinity live from its own routing; this is the authoritative sync +
// the answer to a `rc/thread-lookup` miss.
export const RcAssign = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  agentId: z.string().uuid(),
  daemonId: z.string().uuid()
})
export type RcAssign = z.infer<typeof RcAssign>

// C→R EVT — one durable conversation member. Kept as a distinct frame from
// `rc/assign` so an older relay can never strip a discriminator and accidentally
// replace legacy single-owner affinity with an arbitrary participant.
export const RcParticipantAssign = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  agentId: z.string().uuid(),
  daemonId: z.string().uuid()
})
export type RcParticipantAssign = z.infer<typeof RcParticipantAssign>

// R→C EVT (fire-and-forget) — the operator picked a channel's default agent in the
// in-Slack config modal (§10.1). The CP persists it as the channel's owner
// (IntegrationChannel.agentId on the chosen agent's install for this bot, clearing
// any other install's row for the same channel) and re-compiles the bot's routes
// (rc/routes). A shared channel always has one owner. The relay acks the modal
// immediately; this rides best-effort like other rc EVTs.
export const RcSetChannelAgent = z.object({
  botId: z.string().uuid(),
  channelId: z.string().min(1),
  agentId: z.string().uuid()
})
export type RcSetChannelAgent = z.infer<typeof RcSetChannelAgent>

// R→C EVT (fire-and-forget) — the relay received an HTTP-mode Slack membership
// event for the bot itself, re-listed the bot's complete channel membership via
// users.conversations, and reports that authoritative snapshot to the CP. The CP
// fans it across every active integration of this bot and recompiles channel routes.
// Channel names are control metadata; no message content crosses this wire.
export const RcBotChannels = z.object({
  botId: z.string().uuid(),
  channels: z.array(IntegrationChannel)
})
export type RcBotChannels = z.infer<typeof RcBotChannels>

// A platform's own answer code, recorded beside a revocation or a rejection; bounded so it stays a code, never prose.
export const BotCredentialCode = z.string().min(1).max(64)
export type BotCredentialCode = z.infer<typeof BotCredentialCode>

// How a relay learned a credential is dead: a platform lifecycle `event`, or a `probe` of the credential answering definitively.
export const BotRevocationEvidence = z.enum(['event', 'probe'])
export type BotRevocationEvidence = z.infer<typeof BotRevocationEvidence>

// R→C REQ → rc/bot-revoked/ok — the bot's credential is definitively dead: revoke it, flip its installs, release it; kept queued until acknowledged and fenced against a replaced credential (preset-agents.md §5.3).
export const RcBotRevoked = z.object({
  botId: z.string().uuid(),
  reason: z.enum(['app_uninstalled', 'tokens_revoked']),
  // The generation this relay held when it observed the event (from `rc/bot-assign`); a mismatch refuses the report.
  credentialRevision: z.number().int().nonnegative().optional(),
  // The platform's event time in ms; refuses an event that predates the current credential even when the revision matches.
  eventAtMs: z.number().int().nonnegative().optional(),
  // Recorded with the revocation for the console; absent (an older relay) ⇒ `event`.
  evidence: BotRevocationEvidence.optional(),
  // The platform's own code behind a probe's verdict (e.g. `token_revoked`); absent ⇒ none recorded.
  code: BotCredentialCode.optional()
})
export type RcBotRevoked = z.infer<typeof RcBotRevoked>

// C→R REP (corr = rc/bot-revoked id) — the committed verdict, `applied: false` meaning the fence refused it; both are terminal, only a missing reply is retried.
export const RcBotRevokedOk = z.object({
  botId: z.string().uuid(),
  applied: z.boolean()
})
export type RcBotRevokedOk = z.infer<typeof RcBotRevokedOk>

// Fields every credential check carries, whatever its result.
const RcBotCredentialCheckBase = z.object({
  botId: z.string().uuid(),
  // The generation the relay probed; the CP applies the check only while it is still the bot's current one.
  credentialRevision: z.number().int().nonnegative(),
  // When the relay observed the answer, in ms: a rejection's first-seen time, and the order this relay's checks apply in (older ones are ignored).
  observedAtMs: z.number().int().nonnegative()
})

// R→C REQ → rc/bot-credential-check/ok — this relay's probe answer that is not a revocation (`rejected` is ambiguous, e.g. an IP allowlist); the CP keeps each relay's latest and marks the bot while any is rejected; sent only to a CP advertising `bot-credential-check-v2`.
export const RcBotCredentialCheck = z.discriminatedUnion('result', [
  RcBotCredentialCheckBase.extend({ result: z.literal('ok') }),
  RcBotCredentialCheckBase.extend({ result: z.literal('rejected'), code: BotCredentialCode })
])
export type RcBotCredentialCheck = z.infer<typeof RcBotCredentialCheck>

// C→R REP (corr = rc/bot-credential-check id) — committed; `applied: false` means a replaced credential, an unknown bot or relay, or an observation no newer than this relay's last, and nothing was written.
export const RcBotCredentialCheckOk = z.object({
  botId: z.string().uuid(),
  applied: z.boolean()
})
export type RcBotCredentialCheckOk = z.infer<typeof RcBotCredentialCheckOk>

// R→C REQ → rc/bot-tenant/ok — the tenant key a single-tenant row's own traffic named (google-chat-integration.md §10.3); at-least-once, so the CP deduplicates; sent only to a CP advertising `bot-tenant-v1`.
export const RcBotTenant = z.object({
  botId: z.string().uuid(),
  // The platform's tenant key as the event named it (`customers/…`, `domains/…`); the platform module decides what it records.
  tenantId: z.string().min(1).max(256)
})
export type RcBotTenant = z.infer<typeof RcBotTenant>

// C→R REP (corr = rc/bot-tenant id) — committed and pushed; `applied: false` means the row already knew the key (re-synced all the same), refused it, or is not one that learns, and nothing was written.
export const RcBotTenantOk = z.object({
  botId: z.string().uuid(),
  applied: z.boolean()
})
export type RcBotTenantOk = z.infer<typeof RcBotTenantOk>

// R→C EVT (fire-and-forget) — INCREMENTAL conversation report (resource-visibility
// §14.3): the relay saw an inbound direct conversation to a shared bot. The CP fans
// a per-install row across every member, using each agent's visibility-appropriate
// default. Incremental on purpose — unlike `rc/bot-channels` this must never
// carry full-set semantics (DM rows are never dropped by snapshots). Conversation
// id/name are control metadata; no message content crosses this wire. Loss is
// self-healing: the counterpart's next DM re-reports.
export const RcBotConversation = z.object({
  botId: z.string().uuid(),
  conversation: IntegrationChannel
})
export type RcBotConversation = z.infer<typeof RcBotConversation>

// R→C EVT (fire-and-forget): another bot posted in a conversation of a shared bot. A lost report heals on that bot's next post.
export const RcBotSender = z.object({
  botId: z.string().uuid(),
  channel: z.string().min(1),
  sender: ChannelBotSender
})
export type RcBotSender = z.infer<typeof RcBotSender>

// R→C EVT (fire-and-forget) — durable thread-affinity REPORT leg (§10 step 3, the
// 3-leg affinity dance). The relay tells the CP which agent now owns a (channel,
// thread) `sessionKey` the first time it routes that thread, and again on a
// Switch-agent. The CP is the single writer: it persists the (botId, sessionKey)→
// {agentId, daemonId} binding and BROADCASTS it back to every relay via `rc/assign`.
// Sibling of `rc/set-channel-agent`; rides best-effort like other rc EVTs.
export const RcThreadAssign = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  agentId: z.string().uuid(),
  daemonId: z.string().uuid()
})
export type RcThreadAssign = z.infer<typeof RcThreadAssign>

// R→C EVT — add one durable participant without changing affinity. A distinct
// frame fails closed against an older CP instead of being decoded as owner assignment.
export const RcThreadParticipant = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  agentId: z.string().uuid(),
  daemonId: z.string().uuid()
})
export type RcThreadParticipant = z.infer<typeof RcThreadParticipant>

// R→C REQ → rc/thread-lookup/ok — pull-on-miss BACKSTOP leg. When an un-mentioned
// follow-up arrives for a (channel, thread) the relay has no cached affinity for
// (missed the broadcast, or (re)started before it), the relay asks the CP for the
// persisted owner rather than dropping the message. The relay caches the result.
export const RcThreadLookup = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  // `stop` makes the answer GRANT-BLIND (linear-integration.md §9.3): a stop can only
  // end work, so it must reach the runtime that holds the session even after the
  // conversation's default moved off a gated holder. Absent ⇒ the ordinary gated mode.
  mode: z.literal('stop').optional()
})
export type RcThreadLookup = z.infer<typeof RcThreadLookup>

// R→C REQ → ok: `GET /webhooks/in/:token/deliveries/:deliveryKey` (#3674), answered body-free from the (hookId, deliveryKey) run row.
export const RcHookRunLookup = z.object({
  hookId: z.string().uuid(),
  deliveryKey: z.string().min(1).max(200)
})
export type RcHookRunLookup = z.infer<typeof RcHookRunLookup>

// C→R REP (corr = rc/hook-run-lookup id). `run: null` ⇒ no run row for this delivery (yet).
export const RcHookRunLookupOk = z.object({
  hookId: z.string().uuid(),
  deliveryKey: z.string().min(1).max(200),
  run: z
    .object({
      status: z.enum(['running', 'success', 'failed']),
      // Present once the daemon reported where the turn ran: the anchor post's thread or the named one.
      anchor: HookAnchor.optional()
    })
    .nullable()
})
export type RcHookRunLookupOk = z.infer<typeof RcHookRunLookupOk>

// C→R REP (corr = rc/thread-lookup id). `target: null` ⇒ the CP holds no binding
// for this (botId, sessionKey) — the relay falls back to normal arbitration.
export const RcThreadLookupOk = z.object({
  botId: z.string().uuid(),
  sessionKey: z.string().min(1),
  // `integrationId` is the holder's install ON THIS BOT — carried so a pre-addressed
  // interaction (the Stop-mode lookup, §9.3) needs no second resolution. Optional:
  // an older CP omits it and the relay backfills from its own member directory.
  target: z
    .object({ agentId: z.string().uuid(), daemonId: z.string().uuid(), integrationId: z.string().uuid().optional() })
    .nullable(),
  // Durable room membership is independent of the compatibility owner. Default
  // keeps new relays able to read replies from an older CP during rollout.
  participants: z.array(z.object({ agentId: z.string().uuid(), daemonId: z.string().uuid() })).default([])
})
export type RcThreadLookupOk = z.infer<typeof RcThreadLookupOk>

// C→R EVT — the bot-AGNOSTIC agent-collaboration routing snapshot (agent-collaboration
// §2.3 / §6.2 / §6.5). FULL-REPLACE: the relay swaps its whole `(orgId,platform,channel)
// → agents` table. Unlike `rc/bot-assign` (keyed by botId, can't address cross-bot), this
// lets the relay resolve a cross-daemon `rd/agentmsg` `toAgentId` → owning daemonId and
// authorize caller/target call policy. Bodiless routing/policy metadata only.
export const RcCollabRoutes = CollabRoutesSnapshot
export type RcCollabRoutes = z.infer<typeof RcCollabRoutes>

// C→R EVT — pool-wide MCP proxy binding (centralized-tool-management.md §5.2); `headers` carry the UPSTREAM credential — NEVER log this frame.
/** The longest MCP tool name a decision table or catalog carries. */
export const MCP_TOOL_NAME_MAX = 256
/** The most tools one decision list or one catalog carries. */
export const MCP_TOOL_LIST_MAX = 1_000

const McpToolNames = z.array(z.string().min(1).max(MCP_TOOL_NAME_MAX)).max(MCP_TOOL_LIST_MAX).default([])

/** One restricted grant's per-tool decisions (mcp-tool-permissions.md §6.1); a name in no list is Blocked. */
export const McpToolPolicy = z.object({
  allow: McpToolNames,
  approval: McpToolNames,
  ask: McpToolNames
})
export type McpToolPolicy = z.infer<typeof McpToolPolicy>

/** The relay enforces per-agent tool tables and answers `rc/mcp-catalog` (mcp-tool-permissions.md §6). */
export const MCP_TOOL_POLICY_V1_FEATURE = 'mcp-tool-policy-v1'

/** Stage 6 approvals (mcp-tool-permissions.md §5.6): relays check the approval header, daemons keep `daemon`-custody grants from runtimes. */
export const MCP_TOOL_APPROVAL_V1_FEATURE = 'mcp-tool-approval-v1'

export const RcMcpAssign = z
  .object({
    providerId: z.string().uuid(),
    upstreamUrl: z.string(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
    // sha256 of the active unrestricted grant keys; never empty, because an empty allowlist must not read as "unrestricted".
    grantKeyHashes: z.array(z.string().min(1)).min(1),
    // Deduplicated decision tables, sent only to a relay advertising MCP_TOOL_POLICY_V1_FEATURE.
    toolPolicies: z.array(McpToolPolicy).max(MCP_TOOL_LIST_MAX).optional(),
    // Restricted agent grants: each hash is judged by its table, never treated as unrestricted.
    restrictedGrants: z
      .array(z.object({ grantKeyHash: z.string().min(1), policy: z.number().int().nonnegative() }))
      .max(10_000)
      .optional()
  })
  .superRefine((assign, ctx) => {
    const unrestricted = new Set(assign.grantKeyHashes)
    for (const [i, grant] of (assign.restrictedGrants ?? []).entries()) {
      if (grant.policy >= (assign.toolPolicies?.length ?? 0))
        ctx.addIssue({ code: 'custom', path: ['restrictedGrants', i, 'policy'], message: 'unknown tool policy' })
      if (unrestricted.has(grant.grantKeyHash))
        ctx.addIssue({
          code: 'custom',
          path: ['restrictedGrants', i],
          message: 'a grant is restricted or not, never both'
        })
    }
  })
export type RcMcpAssign = z.infer<typeof RcMcpAssign>

// C→R EVT — drop an MCP proxy binding: whole provider (`{providerId}`, deleted/revoked)
// or a single grant hash (`{providerId, grantKeyHash}`, rotation — old key retired).
export const RcMcpUnassign = z.object({
  providerId: z.string().uuid(),
  grantKeyHash: z.string().optional()
})
export type RcMcpUnassign = z.infer<typeof RcMcpUnassign>

// C→R REQ → rc/mcp-catalog/ok — list a provider's tools through the relay's own binding and egress (mcp-tool-permissions.md §4).
export const RcMcpCatalog = z.object({ providerId: z.string().uuid() })
export type RcMcpCatalog = z.infer<typeof RcMcpCatalog>

/** The longest tool description a catalog carries. */
export const MCP_CATALOG_DESCRIPTION_MAX = 1_000

/** One tool as the console groups it: its name, display text, annotation hints, and whether it renders an interface. */
export const McpCatalogTool = z.object({
  name: z.string().min(1).max(MCP_TOOL_NAME_MAX),
  title: z.string().max(256).optional(),
  description: z.string().max(MCP_CATALOG_DESCRIPTION_MAX).optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
  interactive: z.boolean()
})
export type McpCatalogTool = z.infer<typeof McpCatalogTool>

/** Why a catalog fetch failed; a closed set that never carries a host or a secret. */
export const McpCatalogFailure = z.enum([
  'unknown_provider',
  'misconfigured',
  'blocked_address',
  'unreachable',
  'upstream_rejected',
  'timeout',
  'too_large',
  'invalid_response'
])
export type McpCatalogFailure = z.infer<typeof McpCatalogFailure>

/** The most icons a catalog reply carries from the server's `serverInfo.icons`. */
export const MCP_SERVER_ICON_MAX = 8
/** The longest icon `src` a catalog reply carries; the relay forwards `https:` URLs only. */
export const MCP_SERVER_ICON_SRC_MAX = 2048

/** One icon the server advertises for itself in `serverInfo.icons` (MCP 2025-11-25 `Icon`). */
export const McpServerIcon = z.object({
  src: z.string().min(1).max(MCP_SERVER_ICON_SRC_MAX),
  mimeType: z.string().max(100).optional(),
  sizes: z.array(z.string().max(32)).max(16).optional(),
  theme: z.enum(['light', 'dark']).optional()
})
export type McpServerIcon = z.infer<typeof McpServerIcon>

export const RcMcpCatalogOk = z
  .object({
    tools: z.array(McpCatalogTool).max(MCP_TOOL_LIST_MAX).optional(),
    failure: McpCatalogFailure.optional(),
    /** The server's own icons from `initialize`, empty when it advertises none; absent when the relay did not read them. */
    icons: z.array(McpServerIcon).max(MCP_SERVER_ICON_MAX).optional()
  })
  .refine((ok) => (ok.tools === undefined) !== (ok.failure === undefined), {
    message: 'exactly one of tools or failure'
  })
export type RcMcpCatalogOk = z.infer<typeof RcMcpCatalogOk>

// C→R EVT — purpose-separated external-memory proxy binding. It deliberately
// does not reuse rc/mcp-assign: memory plugin traffic is daemon-private and must
// never enter an agent/model MCP enable-list. Secret header values are relay-only.
export const RcMemoryConnectionAssign = z.object({
  orgId: z.string().min(1).max(64).optional(),
  connectionId: z.string().uuid(),
  // Monotonic durable connection revision. Relays ignore stale assignments so
  // concurrent HTTP mutations cannot roll credentials/config back out of order.
  revision: z.number().int().positive(),
  upstreamUrl: z.string().url().max(2_048),
  headers: z
    .array(z.object({ name: z.string().min(1).max(128), value: z.string().max(16 * 1024) }))
    .max(64)
    .default([]),
  grantKeyHashes: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(64)
})
export type RcMemoryConnectionAssign = z.infer<typeof RcMemoryConnectionAssign>

export const RcMemoryConnectionUnassign = z.object({
  connectionId: z.string().uuid(),
  // Whole-connection delete uses the next revision as a tombstone; a
  // grant-specific retirement uses the revision of the preceding assign.
  revision: z.number().int().positive(),
  grantKeyHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional()
})
export type RcMemoryConnectionUnassign = z.infer<typeof RcMemoryConnectionUnassign>

/** This relay verifies organization GitHub Apps' webhooks, so the CP may send it `rc/github-app-assign`. */
export const GITHUB_APP_WEBHOOK_V1_FEATURE = 'github-app-webhook-v1'

// C→R EVT — one organization App's webhook secret (github-app-git-credentials.md §Organization GitHub Apps); NEVER log this frame.
export const RcGithubAppAssign = z.object({
  githubAppId: z.string().uuid(),
  appId: GithubNumericId,
  webhookSecret: z.string().min(1).max(256)
})
export type RcGithubAppAssign = z.infer<typeof RcGithubAppAssign>

// C→R EVT — the App is gone: its deliveries no longer verify.
export const RcGithubAppUnassign = z.object({ githubAppId: z.string().uuid() })
export type RcGithubAppUnassign = z.infer<typeof RcGithubAppUnassign>

/** Both ends frame a full reconnect replay as one snapshot, so the relay prunes what the replay no longer names. */
export const RELAY_PROJECTION_SNAPSHOT_V1_FEATURE = 'relay-projection-snapshot-v1'

/** At most this many ids ride one `rc/snapshot-end`; a CP that failed on more sends no end, and the relay keeps its copy. */
export const RC_SNAPSHOT_MAX_WITHHELD = 1_000

/** The relay projections a CP replays in full after the relay (re)registers. */
export const RcSnapshotKind = z.enum(['mcp', 'hook', 'memory', 'follow-up-watch', 'github-app'])
export type RcSnapshotKind = z.infer<typeof RcSnapshotKind>

/** C→R EVT: a full replay of one projection starts; the relay keeps serving its current copy meanwhile. */
export const RcSnapshotBegin = z.object({ kind: RcSnapshotKind, snapshotId: z.string().uuid() })
export type RcSnapshotBegin = z.infer<typeof RcSnapshotBegin>

/** C→R EVT: the replay is complete; the relay drops each entry it neither received nor finds `withheld` (items the CP failed to produce). */
export const RcSnapshotEnd = z.object({
  kind: RcSnapshotKind,
  snapshotId: z.string().uuid(),
  withheld: z.array(z.string().uuid()).max(RC_SNAPSHOT_MAX_WITHHELD)
})
export type RcSnapshotEnd = z.infer<typeof RcSnapshotEnd>

// ── computer viewer media metering (computer-use.md §15.5) ───────────────────

/** CP takes `rc/computer-media-usage`; a relay sends it only when the CP advertised this. */
export const COMPUTER_MEDIA_USAGE_FEATURE = 'computer-media-usage-v1'
export const RC_COMPUTER_MEDIA_USAGE_MAX = 1000

// R→C EVT: TURN bytes this relay forwarded per Computer since its last report; best effort, a lost report is lost usage.
export const RcComputerMediaUsage = z.object({
  from: z.string().datetime(),
  to: z.string().datetime(),
  entries: z
    .array(z.object({ computerId: z.string().uuid(), bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }))
    .min(1)
    .max(RC_COMPUTER_MEDIA_USAGE_MAX)
})
export type RcComputerMediaUsage = z.infer<typeof RcComputerMediaUsage>

// ── the wire union ───────────────────────────────────────────────────────────

/** `type` string → payload schema for the relay↔CP wire. */
export const RELAY_CP_SCHEMAS = {
  'rc/auth': RcAuth,
  'rc/auth/ok': RcAuthOk,
  'rc/register': RcRegister,
  'rc/registered': RcRegistered,
  'rc/heartbeat': RcHeartbeat,
  'rc/verify': RcVerify,
  'rc/verify/ok': RcVerifyResult,
  'rc/github-comment-authz': RcGithubCommentAuthz,
  'rc/github-comment-authz/ok': RcGithubCommentAuthzResult,
  'rc/codehost-membership-authz': RcCodeHostMembershipAuthz,
  'rc/codehost-membership-authz/ok': RcCodeHostMembershipAuthzResult,
  'rc/github-rerequest': RcGithubRerequest,
  'rc/github-rerequest/ok': RcGithubRerequestResult,
  'rc/codehost-feedback-watch': RcCodeHostFeedbackWatch,
  'rc/codehost-feedback': RcCodeHostFeedback,
  'rc/codehost-feedback/ok': RcCodeHostFeedbackResult,
  'rc/pull-request-feedback': RcPullRequestFeedback,
  'rc/pull-request-feedback/ok': RcPullRequestFeedbackResult,
  'rc/follow-up-watch': RcFollowUpWatch,
  'rc/hook-assign': RcHookAssign,
  'rc/hook-remove': RcHookRemove,
  'rc/run-report': RcRunReport,
  'rc/github-installation': RcGithubInstallation,
  'rc/codehost-delivery': RcCodeHostDelivery,
  'rc/daemon-revoke': RcDaemonRevoke,
  'rc/bot-assign': RcBotAssign,
  'rc/bot-unassign': RcBotUnassign,
  'rc/routes': RcRoutes,
  'rc/assign': RcAssign,
  'rc/participant-assign': RcParticipantAssign,
  'rc/set-channel-agent': RcSetChannelAgent,
  'rc/bot-channels': RcBotChannels,
  'rc/bot-conversation': RcBotConversation,
  'rc/bot-sender': RcBotSender,
  'rc/bot-revoked': RcBotRevoked,
  'rc/bot-revoked/ok': RcBotRevokedOk,
  'rc/bot-credential-check': RcBotCredentialCheck,
  'rc/bot-credential-check/ok': RcBotCredentialCheckOk,
  'rc/bot-tenant': RcBotTenant,
  'rc/bot-tenant/ok': RcBotTenantOk,
  'rc/thread-assign': RcThreadAssign,
  'rc/thread-participant': RcThreadParticipant,
  'rc/thread-lookup': RcThreadLookup,
  'rc/thread-lookup/ok': RcThreadLookupOk,
  'rc/hook-run-lookup': RcHookRunLookup,
  'rc/hook-run-lookup/ok': RcHookRunLookupOk,
  'rc/collab-routes': RcCollabRoutes,
  'rc/mcp-assign': RcMcpAssign,
  'rc/mcp-unassign': RcMcpUnassign,
  'rc/mcp-catalog': RcMcpCatalog,
  'rc/mcp-catalog/ok': RcMcpCatalogOk,
  'rc/memoryconnection-assign': RcMemoryConnectionAssign,
  'rc/memoryconnection-unassign': RcMemoryConnectionUnassign,
  'rc/github-app-assign': RcGithubAppAssign,
  'rc/github-app-unassign': RcGithubAppUnassign,
  'rc/snapshot-begin': RcSnapshotBegin,
  'rc/snapshot-end': RcSnapshotEnd,
  'rc/fragment': FrameFragment,
  'rc/computer-media-usage': RcComputerMediaUsage,
  error: ErrorFrame
} as const

/** Union of every legal `type` discriminator on the relay↔CP wire. */
export type RelayCpFrameType = keyof typeof RELAY_CP_SCHEMAS

/** All relay↔CP frame `type` strings, as a runtime array (guards / tests). */
export const RELAY_CP_FRAME_TYPES = Object.keys(RELAY_CP_SCHEMAS) as RelayCpFrameType[]

/** The discriminated union of every fully-validated relay↔CP frame. */
export const RelayCpFrame = z.discriminatedUnion('type', [
  frameSchema('rc/auth', RELAY_CP_SCHEMAS['rc/auth']),
  frameSchema('rc/auth/ok', RELAY_CP_SCHEMAS['rc/auth/ok']),
  frameSchema('rc/register', RELAY_CP_SCHEMAS['rc/register']),
  frameSchema('rc/registered', RELAY_CP_SCHEMAS['rc/registered']),
  frameSchema('rc/heartbeat', RELAY_CP_SCHEMAS['rc/heartbeat']),
  frameSchema('rc/verify', RELAY_CP_SCHEMAS['rc/verify']),
  frameSchema('rc/verify/ok', RELAY_CP_SCHEMAS['rc/verify/ok']),
  frameSchema('rc/github-comment-authz', RELAY_CP_SCHEMAS['rc/github-comment-authz']),
  frameSchema('rc/github-comment-authz/ok', RELAY_CP_SCHEMAS['rc/github-comment-authz/ok']),
  frameSchema('rc/codehost-membership-authz', RELAY_CP_SCHEMAS['rc/codehost-membership-authz']),
  frameSchema('rc/codehost-membership-authz/ok', RELAY_CP_SCHEMAS['rc/codehost-membership-authz/ok']),
  frameSchema('rc/github-rerequest', RELAY_CP_SCHEMAS['rc/github-rerequest']),
  frameSchema('rc/github-rerequest/ok', RELAY_CP_SCHEMAS['rc/github-rerequest/ok']),
  frameSchema('rc/codehost-feedback', RELAY_CP_SCHEMAS['rc/codehost-feedback']),
  frameSchema('rc/codehost-feedback/ok', RELAY_CP_SCHEMAS['rc/codehost-feedback/ok']),
  frameSchema('rc/codehost-feedback-watch', RELAY_CP_SCHEMAS['rc/codehost-feedback-watch']),
  frameSchema('rc/pull-request-feedback', RELAY_CP_SCHEMAS['rc/pull-request-feedback']),
  frameSchema('rc/pull-request-feedback/ok', RELAY_CP_SCHEMAS['rc/pull-request-feedback/ok']),
  frameSchema('rc/follow-up-watch', RELAY_CP_SCHEMAS['rc/follow-up-watch']),
  frameSchema('rc/hook-assign', RELAY_CP_SCHEMAS['rc/hook-assign']),
  frameSchema('rc/hook-remove', RELAY_CP_SCHEMAS['rc/hook-remove']),
  frameSchema('rc/run-report', RELAY_CP_SCHEMAS['rc/run-report']),
  frameSchema('rc/github-installation', RELAY_CP_SCHEMAS['rc/github-installation']),
  frameSchema('rc/codehost-delivery', RELAY_CP_SCHEMAS['rc/codehost-delivery']),
  frameSchema('rc/daemon-revoke', RELAY_CP_SCHEMAS['rc/daemon-revoke']),
  frameSchema('rc/bot-assign', RELAY_CP_SCHEMAS['rc/bot-assign']),
  frameSchema('rc/bot-unassign', RELAY_CP_SCHEMAS['rc/bot-unassign']),
  frameSchema('rc/routes', RELAY_CP_SCHEMAS['rc/routes']),
  frameSchema('rc/assign', RELAY_CP_SCHEMAS['rc/assign']),
  frameSchema('rc/participant-assign', RELAY_CP_SCHEMAS['rc/participant-assign']),
  frameSchema('rc/set-channel-agent', RELAY_CP_SCHEMAS['rc/set-channel-agent']),
  frameSchema('rc/bot-channels', RELAY_CP_SCHEMAS['rc/bot-channels']),
  frameSchema('rc/bot-conversation', RELAY_CP_SCHEMAS['rc/bot-conversation']),
  frameSchema('rc/bot-sender', RELAY_CP_SCHEMAS['rc/bot-sender']),
  frameSchema('rc/bot-revoked', RELAY_CP_SCHEMAS['rc/bot-revoked']),
  frameSchema('rc/bot-revoked/ok', RELAY_CP_SCHEMAS['rc/bot-revoked/ok']),
  frameSchema('rc/bot-credential-check', RELAY_CP_SCHEMAS['rc/bot-credential-check']),
  frameSchema('rc/bot-credential-check/ok', RELAY_CP_SCHEMAS['rc/bot-credential-check/ok']),
  frameSchema('rc/bot-tenant', RELAY_CP_SCHEMAS['rc/bot-tenant']),
  frameSchema('rc/bot-tenant/ok', RELAY_CP_SCHEMAS['rc/bot-tenant/ok']),
  frameSchema('rc/thread-assign', RELAY_CP_SCHEMAS['rc/thread-assign']),
  frameSchema('rc/thread-participant', RELAY_CP_SCHEMAS['rc/thread-participant']),
  frameSchema('rc/thread-lookup', RELAY_CP_SCHEMAS['rc/thread-lookup']),
  frameSchema('rc/thread-lookup/ok', RELAY_CP_SCHEMAS['rc/thread-lookup/ok']),
  frameSchema('rc/hook-run-lookup', RELAY_CP_SCHEMAS['rc/hook-run-lookup']),
  frameSchema('rc/hook-run-lookup/ok', RELAY_CP_SCHEMAS['rc/hook-run-lookup/ok']),
  frameSchema('rc/collab-routes', RELAY_CP_SCHEMAS['rc/collab-routes']),
  frameSchema('rc/mcp-assign', RELAY_CP_SCHEMAS['rc/mcp-assign']),
  frameSchema('rc/mcp-unassign', RELAY_CP_SCHEMAS['rc/mcp-unassign']),
  frameSchema('rc/mcp-catalog', RELAY_CP_SCHEMAS['rc/mcp-catalog']),
  frameSchema('rc/mcp-catalog/ok', RELAY_CP_SCHEMAS['rc/mcp-catalog/ok']),
  frameSchema('rc/memoryconnection-assign', RELAY_CP_SCHEMAS['rc/memoryconnection-assign']),
  frameSchema('rc/memoryconnection-unassign', RELAY_CP_SCHEMAS['rc/memoryconnection-unassign']),
  frameSchema('rc/github-app-assign', RELAY_CP_SCHEMAS['rc/github-app-assign']),
  frameSchema('rc/github-app-unassign', RELAY_CP_SCHEMAS['rc/github-app-unassign']),
  frameSchema('rc/snapshot-begin', RELAY_CP_SCHEMAS['rc/snapshot-begin']),
  frameSchema('rc/snapshot-end', RELAY_CP_SCHEMAS['rc/snapshot-end']),
  frameSchema('rc/fragment', RELAY_CP_SCHEMAS['rc/fragment']),
  frameSchema('rc/computer-media-usage', RELAY_CP_SCHEMAS['rc/computer-media-usage']),
  frameSchema('error', RELAY_CP_SCHEMAS['error'])
])
export type RelayCpFrame = z.infer<typeof RelayCpFrame>

/** Runtime guard: is `t` a known relay↔CP frame `type`? */
export function isRelayCpFrameType(t: string): t is RelayCpFrameType {
  return Object.prototype.hasOwnProperty.call(RELAY_CP_SCHEMAS, t)
}

/** Decode one relay↔CP wire frame (envelope + typed payload). */
export function decodeRelayCpFrame(text: string, opts: { maxBytes?: number } = {}): DecodeResultOf<RelayCpFrame> {
  return decodeEnvelopeWith<RelayCpFrame>(RELAY_CP_SCHEMAS, text, opts)
}

/** Build a relay↔CP frame with a compile-time-typed payload. */
export function buildRelayCpFrame<T extends RelayCpFrameType>(
  type: T,
  payload: z.input<(typeof RELAY_CP_SCHEMAS)[T]>,
  opts: BuildOpts = {}
): RelayCpFrame {
  return buildEnvelopeRaw(type, payload, opts) as RelayCpFrame
}
