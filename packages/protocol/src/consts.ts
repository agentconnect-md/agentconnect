/**
 * Cross-package wire + lifecycle constants shared by the daemon and the CLI.
 *
 * These are pure data (no zod, no runtime deps) so both `@agentconnect.md/cli`
 * and `@agentconnect.md/daemon` can import them without pulling in each other:
 * the daemon dials the CP with the subprotocol/path, and the CLI's login probe
 * dials the same way; both the daemon (planned-exit code) and the CLI (run
 * respawn shell + generated service units) must agree on the restart exit code.
 */

/**
 * Cap on agent→agent hop depth (agent-collaboration §2.4/§4.5), shared by every
 * component that can admit an agent-to-agent edge.
 *
 * It lives here because send-message-routing-rework.md §4.1 requires ONE budget across
 * transports: "the same `MAX_AGENT_CALL_HOPS`, whether it is a same-daemon internal
 * call, a relayed internal call, a direct-daemon platform mention, or a relayed platform
 * mention". Three independent copies (daemon, relay agent-msg router, relay ingress)
 * could drift, and a relay that allowed one more hop than the daemon would let a relayed
 * chain outlive the budget an internal chain gets — a loop-safety hole that no single
 * package's tests would catch.
 *
 * The value is a runaway-loop backstop, not a conversation-length policy: a healthy
 * exchange terminates because the agents are done, and every extra hop only costs one
 * more turn. It was raised from 8 to 20 because 8 cut ordinary human-started relay games
 * short (a thread rooted in one human message affords exactly this many agent→agent
 * edges), while 20 is still far below anything a real collaboration needs and keeps a
 * genuine A↔B ping-pong bounded within seconds.
 */
export const MAX_AGENT_CALL_HOPS = 20

/**
 * Whether an agent-to-agent delivery has reached the exclusive hop boundary.
 *
 * A delivery at the boundary is not admitted: when the cap is 20, hop 19 is the
 * last agent turn that may run and its reply closes the autonomous exchange.
 * Keeping the comparison beside the shared constant prevents daemon and relay
 * admission paths from drifting on the boundary semantics.
 */
export function hasReachedAgentCallHopLimit(deliveryHopCount: number): boolean {
  return deliveryHopCount >= MAX_AGENT_CALL_HOPS
}

/** The daemon↔CP WebSocket subprotocol negotiated on `ClientTransport.dial`. */
export const CP_SUBPROTOCOL = 'agentconnect.v1'

/** The CP mount path the daemon↔CP WebSocket connects to. */
export const CP_WS_PATH = '/daemon/ws'

/** The relay route Google Chat posts a Workspace add-on's events to (google-chat-integration.md §2); the Setup Server publishes the same path as the app's HTTP endpoint URL. */
export const GOOGLE_CHAT_EVENTS_PATH = '/googlechat/events'

/** The relay route a daemon streams a deployment app's attachment from, with a relay-signed ticket as the last path segment (google-chat-integration.md §5). */
export const GOOGLE_CHAT_MEDIA_PATH = '/googlechat/media'

/** The relay route a daemon streams a deployment Teams app's pasted image from, with a relay-signed ticket as the last path segment (teams-integration.md §4.8). */
export const MSTEAMS_MEDIA_PATH = '/msteams/media'

/** The events URL under a relay's public origin: every request token's audience and every card button's `function` (§11). */
export function googleChatEventsUrl(publicRelayUrl: string): string {
  return `${publicRelayUrl.replace(/\/+$/, '')}${GOOGLE_CHAT_EVENTS_PATH}`
}

/** The relay route the Bot Connector posts a Teams bot's activities to (teams-integration.md §3); the bot registration's messaging endpoint. */
export const MSTEAMS_MESSAGES_PATH = '/msteams/messages'

/** The messaging endpoint under a relay's public origin, which the admin pastes into the bot registration (§5). */
export function msTeamsMessagesUrl(publicRelayUrl: string): string {
  return `${publicRelayUrl.replace(/\/+$/, '')}${MSTEAMS_MESSAGES_PATH}`
}

/** The daemon sends a deployment-owned Teams app's Bot Connector calls through the relay and holds none of its credentials (teams-integration.md §8.5). */
export const MSTEAMS_RELAY_EGRESS_V1_FEATURE = 'msteams-relay-egress-v1'

/** The daemon sends a deployment-owned Google Chat app's Chat API calls through the relay and holds none of its credentials (google-chat-integration.md §10.10). */
export const GOOGLE_CHAT_RELAY_EGRESS_V1_FEATURE = 'googlechat-relay-egress-v1'

/** The relay route the ingress Worker posts each inbound mail to (email-integration.md §7). */
export const EMAIL_INBOUND_PATH = '/email/inbound'

/** The relay route a daemon posts a started mail with attachments to, with a relay-signed ticket as the last path segment (email-integration.md §6.4). */
export const EMAIL_SEND_PATH = '/email/send'

/** The largest body that route takes: a started mail's bodies and its base64 attachments. */
export const EMAIL_SEND_BODY_MAX_BYTES = 6 * 1024 * 1024

/** The inbound route under a relay's public origin, which the operator configures the ingress Worker with (§7). */
export function emailInboundUrl(publicRelayUrl: string): string {
  return `${publicRelayUrl.replace(/\/+$/, '')}${EMAIL_INBOUND_PATH}`
}

/** The headers the ingress Worker sends beside the raw message (§7); the Worker, which imports nothing, mirrors these names. */
export const EMAIL_INGRESS_HEADERS = {
  /** When the Worker signed the post, epoch milliseconds. */
  timestamp: 'x-ac-email-timestamp',
  /** The SMTP envelope sender, percent-encoded; empty on a bounce. */
  from: 'x-ac-email-from',
  /** The SMTP envelope recipient, percent-encoded. */
  to: 'x-ac-email-to',
  /** The message's full size in bytes, which exceeds the body when the Worker cut it. */
  size: 'x-ac-email-size',
  /** `v1=<hex HMAC-SHA256>` over the signing prefix and the body, keyed by the ingress secret. */
  signature: 'x-ac-email-signature'
} as const

export const EMAIL_INGRESS_SIGNATURE_VERSION = 'v1'

/** The most bytes of a message the Worker posts and the relay's route takes (§7). */
export const EMAIL_INGRESS_BODY_MAX_BYTES = 1024 * 1024

/** How far the Worker's timestamp may be from the relay's clock (§7). */
export const EMAIL_INGRESS_WINDOW_MS = 5 * 60_000

/** How long the Worker waits for the relay's answer, and the relay takes to settle one (§5.5). */
export const EMAIL_INGRESS_DEADLINE_MS = 10_000

/** The text the signature covers ahead of the body's bytes: the version and the four header values exactly as sent, one a line. */
export function emailIngressSigningPrefix(sent: { timestamp: string; size: string; from: string; to: string }): string {
  return `${EMAIL_INGRESS_SIGNATURE_VERSION}\n${sent.timestamp}\n${sent.size}\n${sent.from}\n${sent.to}\n`
}

/** The relay's 200 answer to the Worker (§5.5): the message is accepted, or rejected in the SMTP exchange with `reason`. */
export type EmailIngressAnswer = { result: 'accepted' } | { result: 'reject'; reason: string }

/** The authserv-id of the receiving provider's `Authentication-Results`, the only one the relay reads a sender's verdict from (email-integration.md §4 step 2). */
export const EMAIL_AUTHSERV_ID_DEFAULT = 'mx.cloudflare.net'

/** The daemon serves an Email integration, with mail forwarded by the relay and replies sent through it (email-integration.md §8); a spec names it in `requires`. */
export const EMAIL_V1_FEATURE = 'email-v1'

export const MATTERMOST_WEBSOCKET_REPLIES_V1_FEATURE = 'mattermost-websocket-replies-v1'

/** CP answers `agent/email-members`: which addresses are members who may write to an agent (email-integration.md §4). A daemon must not send that REQ before seeing this: a new request type is frame-fatal to an older CP. */
export const EMAIL_MEMBERS_V1_FEATURE = 'email-members-v1'

/** CP gives a run of a schedule it owns that schedule's audience and confirms its memory gate (session-visibility.md §4.6); a daemon starts such a run excluded only after seeing this. */
export const SCHEDULE_AUDIENCE_V1_FEATURE = 'schedule-audience-v1'

/** CP records a notes run's source and gives its session and artifact to organization owners only (notes.md); a daemon starts a notes run only after seeing this. */
export const NOTES_V1_FEATURE = 'notes-v1'

/** The Markdown mode every create and patch names; a patch without it reverts to Chat syntax (google-chat-integration.md §5). */
export const GOOGLE_CHAT_MARKUP = 'MARKUP_SYNTAX_MARKDOWN'

/** The action an elicitation card's buttons invoke; the relay forwards its click to the owning daemon. */
export const GOOGLE_CHAT_ELICIT_FUNCTION = 'agentconnect.elicit'

/** The card-action parameter naming the action, since a button's `function` is the events URL (§11.5). */
export const GOOGLE_CHAT_ACTION_PARAMETER = 'agentconnect.action'

/** CP accepts metadata-only transcript activity invalidations from current daemons. */
export const SESSION_LIVE_TAIL_FEATURE = 'session-live-tail-v1'

/** Daemon resolves workspace list/read/git-status requests against the isolated
 * worktree named by `sessionId` instead of silently falling back to primary. */
export const WORKSPACE_SESSION_READ_FEATURE = 'workspace-session-read-v1'

/** Daemon answers a `workspace/read` with `encoding: 'base64'` as a raw byte slice (the console's file download). */
export const WORKSPACE_FILE_DOWNLOAD_FEATURE = 'workspace-file-download-v1'

/** Daemon resolves every workspace read/git frame against the secondary root named by `repo` —
 * the checkout under `<agentRoot>/repos/<owner>/<repo>`, or that root's per-session worktree. The
 * CP must check this before forwarding a `repo`-scoped request: an older daemon ignores the field
 * and would answer for the PRIMARY workspace, which is the wrong repository's files. */
export const WORKSPACE_REPO_SCOPE_FEATURE = 'workspace-repo-scope-v1'

/** Daemon resolves workspace list/read/upload frames carrying `root` against that area of the session's files directory (inbound-file-attachments.md §2.4); an older daemon ignores the field and would answer for the checkout. */
export const SESSION_FILES_FEATURE = 'session-files-v1'

/** Daemon serves the console's git review reads — `workspace/gitdiff`,
 * `workspace/gitlog`, and per-file `additions`/`deletions` on `workspace/gitstatus`.
 * The CP must check this before sending either new frame: an older daemon ignores
 * an unknown frame silently, so the REQ would burn its whole retransmit budget and
 * then surface as an offline daemon. */
export const WORKSPACE_GIT_REVIEW_FEATURE = 'workspace-git-review-v1'

/** Daemon serves the console's git WRITES — `workspace/gitstage`, `workspace/gitunstage`,
 * `workspace/gitcommit` and `workspace/gitpush`. Checked before sending, for the same reason
 * as the review feature: an older daemon ignores an unknown frame silently, so the REQ would
 * burn its retransmit budget and then read as an offline daemon. The console renders the write
 * controls as ABSENT (not inert) on a daemon without it. */
export const WORKSPACE_GIT_WRITE_FEATURE = 'workspace-git-write-v1'

/** Daemon serves `workspace/gitmessage` — the AI commit-message draft, run on the AGENT's own
 * runtime. Separate from the write feature on purpose: it is not a write, and the console hides one
 * button (the wand) on a daemon without it while keeping stage/commit/push. Checked before sending,
 * like every other new frame: an older daemon ignores it silently and the REQ would burn its
 * retransmit budget before reading as an offline daemon. */
export const WORKSPACE_GIT_MESSAGE_FEATURE = 'workspace-git-message-v1'

/** Daemon serves `workspace/repocheck`, the manual read-access check of one repository; an older daemon drops the frame silently, so the CP checks this first. */
export const WORKSPACE_REPO_CHECK_FEATURE = 'workspace-repo-check-v1'

/** Daemon serves `task/list` — the console Tasks panel's read of one ACP session's background-task
 * lease. Checked before sending, like every other new frame: an older daemon ignores it silently, so
 * the REQ would burn its whole retransmit budget and then read as an offline daemon. The console
 * hides the Tasks tab on a daemon without it rather than showing a tab that can never answer. */
export const TASK_LIST_FEATURE = 'task-list-v1'

/** Daemon serves `automerge/set` + `automerge/state` — the PR panel's merge-when-ready watcher, run at
 * the edge because GitHub's own auto-merge refuses every pull request that is not BLOCKED. Checked
 * before sending, like every other new frame: an older daemon ignores it silently, so the REQ would
 * burn its retransmit budget and then read as an offline daemon. The console disables the box on a
 * daemon without it rather than offering a control that can never arm. */
export const AUTO_MERGE_FEATURE = 'auto-merge-v1'

/** Daemon honours `automerge/set.sessionId` — an isolated session's arm is watched in that session's own pod; an older daemon strips the field and arms in the agent pod, so the CP sends it only to one advertising this. */
export const AUTO_MERGE_SESSION_FEATURE = 'auto-merge-session-v1'

/** Daemon serves `sandbox/keepalive` — an open console page holding a cluster agent's pod against the
 * idle sweep while its worktree is dirty or a merge-when-ready watcher is armed in it. Checked before
 * sending, like every other new frame: an older daemon ignores it silently, so the REQ would burn its
 * retransmit budget and then read as an offline daemon. A console that gets no answer simply stops
 * renewing — the sweep's own rules then apply, which is the pre-feature behaviour. */
export const SANDBOX_KEEP_ALIVE_FEATURE = 'sandbox-keep-alive-v1'

/** Daemon serves `runtime/commands` — the slash commands an agent's ACP runtime advertised it can be
 * asked to run. Checked before sending: an older daemon ignores an unknown frame silently, so the REQ
 * would burn its retransmit budget and then read as an offline daemon. */
export const RUNTIME_COMMANDS_FEATURE = 'runtime-commands-v1'

/** Daemon serves `agent/wake` — the console's "start this agent's sandbox" for a Files/Memory read.
 * Advertised only by a daemon that runs agents in cluster sandboxes: on any other daemon there is
 * nothing to wake, and the CP answers `unsupported` without sending a frame it would ignore. */
export const AGENT_WAKE_FEATURE = 'agent-wake-v1'

/** Daemon honours `agent/wake.sessionId` — resume that session's own pod, never the agent's; an older daemon strips the field and wakes the agent pod, so the CP sends it only to one advertising this. */
export const SESSION_WAKE_FEATURE = 'session-wake-v1'

/** Daemon honours `agent/wake.prewarmCoordinator` — also start that member's coordinator host (auto-session-mode.md §4.9); the CP sends the field only to one advertising this. */
export const COORDINATOR_PREWARM_FEATURE = 'coordinator-prewarm-v1'

/** Daemon serves `daemon/runtimes/probe` (the self-hosted console's "refresh runtimes"); a managed pool refreshes on its timer alone. */
export const RUNTIME_PROBE_FEATURE = 'runtime-probe-v1'

/** Relay reports body-free GitHub feedback and daemon durably continues the linked session. */
export const PULL_REQUEST_FEEDBACK_FEATURE = 'pull-request-feedback-v1'

/** CP keeps each relay's `rc/bot-credential-check` and aggregates the mark, and records `rc/bot-revoked` evidence; a relay sends neither to an older CP and revokes on an ambiguous answer there instead. */
export const BOT_CREDENTIAL_CHECK_FEATURE = 'bot-credential-check-v2'

/** CP records `rc/bot-tenant`, the tenant key a single-tenant Google Chat row learned from its own traffic (google-chat-integration.md §10.3); a relay keeps the fence in memory alone against an older CP. */
export const BOT_TENANT_FEATURE = 'bot-tenant-v1'

/** CP answers `rc/verify(webchat-access)`, the re-check of an open webchat socket; a relay never sends that kind to an older CP. */
export const WEBCHAT_ACCESS_RECHECK_FEATURE = 'webchat-access-recheck-v1'

/** How long the CP must let ONE `workspace/gitmessage` REQ run before giving up, and it must send it
 * single-shot (`{ ackTimeoutMs: WORKSPACE_GIT_MESSAGE_BUDGET_MS, maxTries: 1 }`). The default 5s ack
 * timeout would retransmit an in-flight model pass four times: identical frame ids, so the daemon
 * joins them into one pass, but the CP would still fail the request while the answer was coming.
 * The daemon's own budget is strictly smaller, so the REP always wins this race. */
export const WORKSPACE_GIT_MESSAGE_BUDGET_MS = 75_000

/** The single-shot window of one `workspace/repocheck` REQ: longer than the daemon's credential ask (13 s) plus its `ls-remote` (10 s), so the REP wins. */
export const WORKSPACE_REPO_CHECK_BUDGET_MS = 30_000

/**
 * CP accepts the `event/session-purged` retention-GC receipt (#485) and marks the
 * session's stored metadata content-purged. Advertised by the CP in
 * `register/ok.serverFeatures`; a daemon that does not see it KEEPS its durable
 * receipts instead of emitting a frame an older CP would reject as
 * `UNKNOWN_FRAME` — the report is re-tried once the CP is upgraded.
 */
export const SESSION_PURGE_FEATURE = 'session-purge-v1'

/**
 * CP accepts the correlated `event/session-sync` metadata snapshot. Daemons
 * keep one latest-wins snapshot per session until the CP acknowledges the
 * persistence commit; older CPs continue receiving best-effort `event/session`
 * events while the durable snapshot remains queued for a later upgrade.
 */
export const SESSION_METADATA_ACK_FEATURE = 'session-metadata-ack-v1'

/** CP answers `session/admit`, admitting a new session for its organization; a daemon must not send it to a CP that does not advertise it, since a new request type is frame-fatal to an older CP. */
export const SESSION_ADMIT_FEATURE = 'session-admit-v1'

/** Daemon reads the `session/admit/result` refusal variant; a CP answers a daemon without it with a non-retryable `RATE_LIMITED` error instead. */
export const SESSION_ADMIT_REFUSAL_FEATURE = 'session-admit-refusal-v1'

/** Daemon reads `register/ok.orgHistoryRetention` and the `config/push` key {@link CONFIG_KEY_ORG_HISTORY_RETENTION}; a CP sends neither to a daemon without it. */
export const ORG_HISTORY_RETENTION_FEATURE = 'org-history-retention-v1'

/** `config/push` key carrying one organization's `OrgHistoryRetention` after its session policy changed. */
export const CONFIG_KEY_ORG_HISTORY_RETENTION = 'sessions.orgHistoryRetention'

/** Daemon reads the reclaim switch `register/ok.orgHistoryRetention.reclaim`; a CP sends the switch only to a daemon advertising it. */
export const ORG_HISTORY_RECLAIM_FEATURE = 'org-history-reclaim-v1'

/** CP answers `history-retention/confirm`; a daemon must not send it to a CP that does not advertise it, since a new request type is frame-fatal to an older CP. */
export const HISTORY_RETENTION_CONFIRM_FEATURE = 'history-retention-confirm-v1'

/** CP accepts `integration/revoked`, a daemon socket's explicit credential-lifecycle report; an older CP rejects the frame, so the daemon keeps its reports instead. */
export const INTEGRATION_REVOKED_FEATURE = 'integration-revoked-v1'

/** CP answers `integration/room-grant`, opening a room a conversation-gated agent's own turn makes; a daemon asks only a CP advertising this. */
export const ROOM_GRANT_FEATURE = 'room-grant-v1'

/** CP records the bot senders a daemon or relay saw in a conversation (`integration/bot-sender`, `rc/bot-sender`); each sends only to a CP advertising this. */
export const BOT_SENDERS_V1_FEATURE = 'bot-senders-v1'

/** CP accepts `integration/tenant`, the tenant a daemon socket's own traffic named; the daemon sends it only to a CP advertising this. */
export const INTEGRATION_TENANT_FEATURE = 'integration-tenant-v1'

/** CP records `integration/archive-status`, an archive server's status as a daemon asked it; the daemon sends it only to a CP advertising this. */
export const INTEGRATION_ARCHIVE_STATUS_FEATURE = 'integration-archive-status-v1'

/** CP records `integration/app-status`, whether a bot's app credential gets a token as a daemon checked it; the daemon sends it only to a CP advertising this. */
export const INTEGRATION_APP_STATUS_FEATURE = 'integration-app-status-v1'

/**
 * Daemon understands the `session/visibility` gate pushes + register-time
 * snapshot replay (session-visibility.md §5.1). Advertised by the daemon in
 * `RegisterReq.capabilities.features`; the CP gates all visibility pushes on
 * it so older daemons never see the frames.
 */
export const SESSION_VISIBILITY_FEATURE = 'session-visibility-v1'

/** Daemon/runtime support private, session-scoped remote MCP headers and stable invocation ids. */
export const WEBCHAT_REMOTE_MCP_FEATURE = 'webchat_remote_mcp_v1'

/** CP answers `webchat/mcp-grant/renew`; a daemon must not send it before seeing this, since a new request type is frame-fatal to an older CP. */
export const WEBCHAT_MCP_GRANT_RENEW_FEATURE = 'webchat-mcp-grant-renew-v1'

/**
 * Daemon understands multi-agent webchat conversations: `mentions`/`post` on
 * webchat turns, the transcript-only `context` op, agent-attributed
 * ack/output/done, and `rd/webchat-post` reply fan-out
 * (webchat-multi-agents.md). The CP refuses to CREATE a conversation with more
 * than one agent unless every selected agent's daemon advertises this.
 */
export const WEBCHAT_MULTI_AGENT_FEATURE = 'webchat_multi_agent_v1'

/**
 * Cross-surface session continuation (webchat-cross-integration-continuation.md):
 * the daemon accepts `RdMsgWebchat.targetSessionId` and dispatches the browser
 * turn onto the target session's own local coordinates; a relay advertises the
 * same feature in `rc/register.features` when it preserves the field end to end.
 * The CP refuses to mint a session-targeted webchat token unless the owning
 * daemon AND every live relay advertise it (fail-closed rollout).
 */
export const WEBCHAT_SESSION_CONTINUATION_FEATURE = 'webchat_session_continuation_v1'

/**
 * Hook-origin continuation (webchat-cross-integration-continuation.md §9): the
 * daemon accepts a `targetSessionId` naming a hook-origin session (GitHub,
 * GitLab, a generic webhook, a schedule) and runs the browser turn on it with
 * the console as the ONLY surface — no platform connection, no mirror. The CP
 * refuses to mint a session-targeted token for such a session unless the owning
 * daemon advertises this on top of {@link WEBCHAT_SESSION_CONTINUATION_FEATURE}.
 */
export const WEBCHAT_HOOK_CONTINUATION_FEATURE = 'webchat_hook_continuation_v1'

/** A continued session takes images (mirrored to a chat origin's thread) and, where nothing mirrors, files; the console offers them only toward a daemon advertising it. */
export const WEBCHAT_CONTINUATION_ATTACHMENTS_FEATURE = 'webchat_continuation_attachments_v1'

/** Daemon reads a console user's own memory layer (`personUserId` on `memory/list` and `memory/read`); the CP sends it to no other daemon. */
export const MEMORY_PERSON_LAYER_FEATURE = 'memory-person-layer-v1'

/** The daemon layers agent-scoped MCP definitions over its organization's (mcp-tool-permissions.md §7.1). */
export const MCP_AGENT_DEFS_V1_FEATURE = 'mcp-agent-defs-v1'

/** Daemon deletes one place layer on `memory/channel/clear`; the CP offers clearing a layer only toward a daemon advertising it. */
export const MEMORY_PLACE_CLEAR_FEATURE = 'memory-place-clear-v1'

/** Daemon and Control Plane support Organization Knowledge, Dream suggestions,
 * and immutable managed-skill bundle retrieval. */
export const ORGANIZATION_KNOWLEDGE_FEATURE = 'organization-knowledge-v1'

/** Daemon currently admits staged Dream suggestion content reads and owner
 * review decisions. Omitted while the staged-content security hold is active. */
export const ORGANIZATION_SUGGESTION_REVIEW_FEATURE = 'organization-suggestion-review-v1'

/** Daemon understands externally-bound Slack session audiences, including the
 * `external` visibility value and the stricter shared-memory exclusion bit. */
export const SLACK_SESSION_AUDIENCE_FEATURE = 'slack-session-audience-v1'

/**
 * Daemon persists `AgentSpec.configRevision` and enforces the monotonic
 * comparison before applying a CP-owned snapshot
 * (organization-secrets-and-variables.md §7). Organization environment entries
 * rely on full-map replacement semantics, so a bound agent may only be placed on
 * a daemon that advertises this: without the fence, an older full snapshot that
 * completes late could reinstate a rotated or deleted value.
 */
export const AGENT_CONFIG_REVISION_FEATURE = 'agent-config-revision-v1'

/** Auth-only recovery capability that permits CP to queue an offline daemon upgrade. */
export const DAEMON_BOOTSTRAP_UPGRADE_FEATURE = 'daemon-bootstrap-upgrade-v1'

/** Frozen version of the auth-only bootstrap handshake. */
export const DAEMON_BOOTSTRAP_PROTOCOL_VERSION = 1

/**
 * Per-value ceiling for an environment variable or secret, shared by the agent
 * and organization surfaces so one entry can never be sized past what any
 * resolved `AgentSpec` could carry.
 *
 * 64 KiB is a quarter of `MAX_FRAME_BYTES`: generous for the real payloads
 * (a PEM block, a kubeconfig, a service-account JSON) while leaving room for the
 * rest of the spec. It is a per-VALUE guard only — the authoritative check is the
 * transaction-time admission budget over the whole resolved environment, which
 * the Control Plane applies per affected agent before persisting.
 */
export const MAX_ENVIRONMENT_VALUE_LENGTH = 64 * 1024

/**
 * Exit code a daemon uses for a PLANNED lifecycle exit (drain-then-exit on a
 * `daemon/restart` or `daemon/upgrade`, cli-daemon-split.md §6). It must be
 * non-zero: launchd's `KeepAlive.SuccessfulExit=false` only relaunches on a
 * non-zero exit, so exit 0 would leave the daemon down on macOS. Both
 * supervisors relaunch on it (systemd `Restart=always` covers any code). 75 is
 * EX_TEMPFAIL from sysexits(3) — "temporary failure, retry" — which reads
 * correctly for "the daemon asked to be brought back up".
 *
 * The CLI's `run` respawn shell (§6.1) also keys off this exact code to decide
 * whether to relaunch vs propagate the child's exit.
 */
export const RESERVED_RESTART_CODE = 75

/**
 * `AGENTCONNECT_SUPERVISOR` value a pool member runs under: Kubernetes, where the
 * kubelet takes the place of launchd/systemd AND of the CLI's version store.
 *
 * It supervises restart — `restartPolicy: Always` brings the container back after
 * {@link RESERVED_RESTART_CODE}, in place and in the same pod, which is the same
 * shape as a systemd process restart — but not upgrade: the running version is the
 * image, so only whoever owns the Deployment can change it.
 */
export const K8S_SUPERVISOR = 'k8s'

/**
 * Audience the projected ServiceAccount token an in-cluster daemon authenticates with is
 * restricted to. The shim handshake run one hop up: a sandbox proves itself to the daemon
 * with a token scoped to `SHIM_TOKEN_AUDIENCE`, and here the daemon proves itself to the
 * control plane the same way. The audiences differ, so neither token is accepted at the
 * other end.
 *
 * This and {@link CLOUD_DAEMON_SA_NAME} are the two names the deployment that stamps them and
 * the control plane that checks them must agree on exactly. They live here rather than
 * being configured on each side because a constant kept in two places eventually holds two
 * values: a rename passes every build and every test, since each side stays self-consistent,
 * and fails only at runtime when a real daemon's token is rejected. One definition makes that
 * a compile error instead.
 */
export const CP_TOKEN_AUDIENCE = 'ac-control-plane'

/**
 * ServiceAccount a pool member runs as, and the control plane's second check on a reviewed
 * token, so a later change cannot authenticate some other pod in the same namespace. A pool
 * member serves EVERY org, so it lives in the install's control namespace rather than in an
 * org namespace and no namespace⇒org mapping can name its org — the org is a per-connection
 * selector it declares in `auth`, which is safe precisely because this ServiceAccount is an
 * install-level principal. Shared for the same reason as {@link CP_TOKEN_AUDIENCE}.
 */
export const CLOUD_DAEMON_SA_NAME = 'ac-cloud-daemon'

/**
 * DEFAULT ServiceAccount name for the usage-report collector — the principal allowed to
 * post `gateway`-source session usage to the control plane's batch ingress. A default, not
 * a contract: the collector is not this codebase's pod, so the deployment that runs it
 * names it and tells the control plane through `USAGE_COLLECTOR_SERVICE_ACCOUNT`; this
 * value is what an unconfigured control plane expects. The name stays separate from
 * {@link CLOUD_DAEMON_SA_NAME} on purpose whatever it is set to: both tokens carry
 * {@link CP_TOKEN_AUDIENCE}, so the ServiceAccount is what keeps a daemon's token from
 * writing usage and a collector's token from claiming a daemon identity.
 */
export const USAGE_COLLECTOR_SA_NAME = 'ac-usage-collector'

/**
 * ServiceAccount the org-usage READER runs as — the principal allowed to read an org's
 * usage aggregate without a human's session visibility, so a settlement job can total a
 * closed period. A third name beside {@link USAGE_COLLECTOR_SA_NAME} because the two
 * capabilities are not the same risk: the collector's token can create spend records,
 * this one can only disclose them, and no workload should hold both by accident. They
 * are separate pods, so they are separate ServiceAccounts; if they ever merge, that is a
 * deliberate deployment decision and not something a shared constant did quietly.
 */
export const USAGE_READER_SA_NAME = 'ac-usage-reader'

/** DEFAULT ServiceAccount of the service that delivers per-organization session policies; its own principal, never a usage one. */
export const SESSION_POLICY_WRITER_SA_NAME = 'ac-session-policy-writer'

/** Where the deployment projects that token into the daemon pod, and where the daemon reads it
 *  from. Not part of the verification, but the same two-sided agreement: the mounter and the
 *  reader are both in this repo, so one definition beats a comment asking them to match. */
export const CP_IDENTITY_TOKEN_PATH = '/var/run/ac-cp-identity/token'

/** Env var carrying the control plane's own WebSocket URL into an in-cluster daemon. The pod
 *  has no config file to read it from, and a URL is not a secret. Same two-sided agreement as
 *  the token path: the deployment sets it, the daemon reads it. */
export const CP_URL_ENV = 'AC_CP_URL'
/** Env var switching an in-cluster daemon's usage reporting off, for a deployment that meters
 *  upstream of the daemon and needs that plane to be the single writer. Same reason it is an
 *  env and not a config key alone: an in-cluster daemon has no config file to carry one. Read
 *  as a boolean — `false`/`0` disable, anything else leaves reporting on. */
export const USAGE_REPORTING_ENV = 'AC_USAGE_REPORTING'
/** Env var carrying the operator's workspace clone-origin allowlist into an in-cluster daemon,
 *  comma-separated. The policy is the OPERATOR's — a tenant can never widen it — and in a cluster
 *  the deployment is who that is, with no config file to say it in. Absent leaves the daemon's own
 *  default; a malformed entry is fatal rather than dropped, because a silently missing origin is a
 *  clone refused later with no trace of why. */
export const WORKSPACE_GIT_ORIGINS_ENV = 'AC_WORKSPACE_GIT_ALLOWED_ORIGINS'
/** A pool member's rollout generation (its pod-template hash), reported on register (frames/register.ts). */
export const POD_TEMPLATE_HASH_ENV = 'AC_POD_TEMPLATE_HASH'

/** CP answers the `agent/exists` batch existence query the pool's orphan reconciler
 *  asks before collecting a leaked sandbox object; a daemon that does not see it
 *  skips the sweep rather than emit a frame an older CP rejects as `UNKNOWN_FRAME`. */
export const AGENT_EXISTS_FEATURE = 'agent-exists-v1'

/** CP also answers `agent/exists` with WHERE each surviving agent is placed, so the pool's
 *  reconciler can tell an agent that is gone from one that merely moved off this member set.
 *  A daemon that does not see it omits `placedOnSetId` and sweeps on existence alone — the
 *  pre-placement behavior, which collects strictly less and never more. */
export const AGENT_PLACEMENT_FEATURE = 'agent-placement-v1'

/** CP answers `computer-lease/acquire` and `computer-lease/release` (computer-use.md §4.4); without it a daemon offers no computer tools. */
export const COMPUTER_LEASE_FEATURE = 'computer-lease-v1'

/** CP queues `computer-lease/acquire` calls that carry `waitMs` first come, first served (computer-use.md §4.4). */
export const COMPUTER_LEASE_QUEUE_FEATURE = 'computer-lease-queue-v1'

/** CP answers `computer-channel/grant` with a per-session token for a desktop daemon's `/mcp` (computer-use.md §3.7). */
export const COMPUTER_CHANNEL_FEATURE = 'computer-channel-v1'

/** CP answers `computer-pool/acquire` (computer-use.md §15.1); without it an agent's managed computer setting offers no tools. */
export const COMPUTER_POOL_FEATURE = 'computer-pool-v1'

/** Pool member serves `computer-pool/op`: it creates, suspends, resumes and deletes desktop claims in its sandbox namespace. */
export const COMPUTER_POOL_MEMBER_FEATURE = 'computer-pool-member-v1'

/** Agent daemon reads the `quota_exceeded` refusal of `computer-pool/acquire` (computer-use.md §15.5); older ones get `failed`. */
export const COMPUTER_POOL_QUOTA_FEATURE = 'computer-pool-quota-v1'

// ── GitLab.com code-host features (gitlab-com-integration.md §17.3) ─────────
// Each string is advertised only when its COMPLETE slice is live; the CP must
// never place a GitLab-shaped workspace, grant, or hook on a peer without it.

/** Daemon/relay serves the complete GitLab.com slice: hook normalization, credential
 *  routing, poster, and (relay) signed ingress. Gate for placement, snapshot projection,
 *  and rule broadcast — a GitLab-shaped value sent without it is frame-fatal downstream. */
export const GITLAB_COM_V1_FEATURE = 'gitlab-com-v1'

/** The default value of the GitLab host axis (§24.1). An absent host on a replicated
 *  agent spec, a compiled hook rule, trusted hook metadata, or a credential grant means
 *  this — the default of one axis, never a separate mode. */
export const GITLAB_DEFAULT_BASE_URL = 'https://gitlab.com'

/** Daemon/relay serves the self-managed-instance slice: the host carried per agent rather
 *  than assumed (§24.4). Gates placement, snapshot projection, hook assignment, and hook
 *  dispatch ONLY when the configured host is not `GITLAB_DEFAULT_BASE_URL`; on GitLab.com
 *  nothing is gated. Fail-closed by omission — a peer without it never sees self-managed
 *  work, so it cannot fall back to GitLab.com for it. */
export const GITLAB_INSTANCE_V1_FEATURE = 'gitlab-instance-v1'

/** True when a carried host names an instance other than GitLab.com — the only case anything
 *  gates (§24.4). Absent is the default value of the axis, so it is never self-managed. Lives
 *  here, not in one consumer: the control plane, the relay, and the daemon all read it. */
export function isSelfManagedGitlabHost(host: string | undefined): boolean {
  return host !== undefined && host !== GITLAB_DEFAULT_BASE_URL
}

// ── Gitea code-host features (gitea-integration.md §11) ────────────────────

/** Daemon/relay serves the complete Gitea slice: hook normalization, credential routing,
 *  poster, and (relay) signed ingress. Gate for placement, spec projection, hook assignment,
 *  and the relay's dispatch target, with the same fail-closed-by-omission semantics as the
 *  GitLab bits. One string covers gitea.com and a self-hosted instance: a self-hosted
 *  address is the same code path, so there is no separate instance feature. */
export const GITEA_V1_FEATURE = 'gitea-v1'

/** The default value of the Gitea instance axis (§3). An absent host on a replicated agent
 *  spec, a compiled hook rule, trusted hook metadata, or a credential grant means this — the
 *  default of one axis, never a separate mode. */
export const GITEA_DEFAULT_BASE_URL = 'https://gitea.com'

// ── Azure DevOps code-host feature (azure-devops-integration.md §7) ─────────

/** Daemon serves Azure DevOps workspaces and additional repositories through its credential proxy; gates placement and spec projection, fail-closed by omission. */
export const AZURE_DEVOPS_V1_FEATURE = 'azure-devops-v1'

/** Relay/daemon serves Azure DevOps service hooks (azure-devops-integration.md §11.9): gates the compiled rule's `azureDevOps` member and the relay's dispatch target, fail-closed by omission. */
export const AZURE_DEVOPS_HOOKS_V1_FEATURE = 'azure-devops-hooks-v1'

/** CP serves provider-qualified gitcred v2 request/grant fields. A daemon must not name a
 *  provider before seeing this, and must reject a grant whose provider or numeric repository
 *  id differs from its request (an older CP strips new fields and answers GitHub-shaped). */
export const GITCRED_PROVIDER_V2_FEATURE = 'gitcred-provider-v2'

/** CP accepts an explicitly github-qualified credential request and echoes `provider: 'github'` back. */
export const GITCRED_GITHUB_V2_FEATURE = 'gitcred-github-v2'

/** Provider-routed formal-review surface (`submitCodeReview` and the provider-neutral
 *  review authorization/result frames). */
export const CODEHOST_REVIEW_V1_FEATURE = 'codehost-review-v1'

/** Daemon decodes the host-neutral `mode: 'git'` workspace arm (git-workspace-model.md §8).
 *  The CP dual-encodes: the `git` arm to daemons advertising this, the legacy
 *  `github`/`gitlab` arms to everyone else — the new arm is frame-fatal without it. */
export const WORKSPACE_GIT_V1_FEATURE = 'workspace-git-v1'

/** Informational status-note projection, each side attesting to its own half: the daemon renders
 *  and updates the note (desired/result frame pair), the CP drives the ledger end to end including
 *  the gitlab arm of `hook/start` that records the started head and opens `running`. */
export const CODEHOST_NOTE_PROJECTION_V1_FEATURE = 'codehost-note-projection-v1'

/** CP resolves and revalidates approval-DM recipients (`agent/approval-route`,
 *  slack-approval-dm.md §4.2). A daemon must not send that REQ before seeing this:
 *  a new request type is frame-fatal to an older CP. */
export const APPROVAL_DM_ROUTE_V1_FEATURE = 'approval-dm-route-v1'

/** CP answers an `agent/approval-route` verify that names no console user: whether a chat member is any
 *  editor's linked identity. A daemon must not send that form before seeing this: an older CP refuses it. */
export const CHAT_ACTOR_V1_FEATURE = 'chat-actor-v1'

/** CP answers an `agent/approval-route` naming a `computerId` by that Computer's allowed members; an older CP strips it and asks editors. */
export const COMPUTER_APPROVERS_V1_FEATURE = 'computer-approvers-v1'

/** CP answers the `responsible` form of `agent/approval-route` with the agent's derived responsible user; without it an older CP strips the form and answers its own chain, so a daemon asks nobody. */
export const ASSISTANT_RESPONSIBLE_ROUTE_V1_FEATURE = 'assistant-responsible-route-v1'

/** Daemon serves the Activity read, `stop-subsession` and a draft's `decide-draft` for an agent outside assistant mode: its permission requests, background work and drafts; an older daemon refuses them. */
export const ACTIVITY_EVERY_AGENT_V1_FEATURE = 'activity-every-agent-v1'

/** CP answers `agent/read-access`: which sessions the console user behind an asker could see. A daemon must not send it
 *  before seeing this, since a new request type is frame-fatal to an older CP; until then every cross-platform read is refused. */
export const READ_ACCESS_V1_FEATURE = 'read-access-v1'

/** CP answers `agent/read-access` `linkedOn` with the chat identity the asker's console user linked in that bot's workspace; without it the console's own visibility decides, as before. */
export const READ_ACCESS_LINKED_V1_FEATURE = 'read-access-linked-v1'

/** CP answers `agent/read-access` for up to `READ_ACCESS_BATCH_SESSIONS` sessions at once; an older one rejects a frame naming more than 8, so a daemon sends no more before seeing this. */
export const READ_ACCESS_BATCH_V1_FEATURE = 'read-access-batch-v1'

/** CP mints the §14.2 broker effect lease — `purpose: 'gitlab_effect'` on a gitcred v2 request,
 *  authorized by the agent's GitLab workspace binding or an enabled gitlab hook and clamped by the
 *  grant's echoed access. A daemon must not name that purpose before seeing this: a new enum value
 *  in a daemon→CP frame is frame-fatal to an older CP (§17.3), not a stripped field. */
export const GITLAB_EFFECT_V1_FEATURE = 'gitlab-effect-v1'

/** Session executors (session-executors.md §6): the CP serves `executor/candidates` and relays `executor/prepare` and `executor/release`, a daemon answers the relayed ones; neither end sends an executor frame to a peer without it. */
export const SESSION_EXECUTORS_V1_FEATURE = 'session-executors-v1'

/** How long the CP lets ONE relayed `executor/prepare` (or `executor/release`) run, single-shot: above the pool's 90 s pod-readiness budget, which an executor's own preparation budget must stay under. */
export const EXECUTOR_PREPARE_RELAY_BUDGET_MS = 120_000

/** CP serves the `memory/store` family (memory-evolution.md §3.2.1); a daemon refuses a `control-plane` home without it. */
export const AGENT_MEMORY_STORE_V1_FEATURE = 'agent-memory-store-v1'

/** CP stores `agent/skill-status` reports (source-cache.md §11); a daemon sends none to a CP without it, which would answer UNKNOWN_FRAME. */
export const AGENT_SKILL_STATUS_V1_FEATURE = 'agent-skill-status-v1'

/** CP adds `usage/webchat-voice` reports to an organization's count of voice input (webchat-voice-input.md §5.2); a daemon sends none to a CP without it, which would answer UNKNOWN_FRAME. */
export const WEBCHAT_VOICE_USAGE_V1_FEATURE = 'webchat-voice-usage-v1'

/** CP holds an organization's voice input budget and checks it on a `provider-credentials/request` of purpose `webchat-voice` (webchat-voice-input.md §5.2); toward a CP without it a daemon keeps that budget itself. */
export const WEBCHAT_VOICE_BUDGET_V1_FEATURE = 'webchat-voice-budget-v1'

/** Daemon reads the `auto` session mode (auto-session-mode.md §3.1); the CP refuses `auto` on a row its daemon does not serve with this, and sends that daemon `createNew` instead, since a new enum value is frame-fatal to an older one. */
export const SESSION_MODE_AUTO_V1_FEATURE = 'session-mode-auto-v1'

/** Daemon screens a coordinator's messages with the agent's `coordinatorFilter` (auto-session-mode.md §4.7); the console offers the filter only where its daemon advertises this. */
export const COORDINATOR_FILTER_V1_FEATURE = 'coordinator-filter-v1'

/** Daemon continues a delegated task's session from its console page, console-only (auto-session-mode.md §10); the CP opens a task page's composer only on a daemon with it. */
export const TASK_PAGE_MESSAGES_FEATURE = 'task-page-messages-v1'

/** Daemon answers `session/history` with `view: 'roots'` and `session/thread` (webchat-threads.md §8); the CP sends neither to a daemon without it. */
export const SESSION_THREAD_READS_FEATURE = 'session-thread-reads-v1'

/** Daemon enforces an agent's `chatAccess: 'restricted'` (resource-visibility.md §14.11); the CP refuses that value, and withholds such an agent, where a serving daemon lacks it, since an older one would answer everyone. */
export const CHAT_ACCESS_V1_FEATURE = 'chat-access-v1'
