/**
 * `@agentconnect.md/protocol` — shared daemon, relay, and Control Plane wire
 * contracts. Single source of truth for normalized message schemas, frames,
 * and the `sessionEpoch`/`seq`/`launchId` fencing fields.
 *
 * This barrel re-exports the zod schemas, their inferred types, and the
 * `isFrameType` guard.
 */

export { CommitAuthor, TaskInitiator } from './initiator.js'

// ── cross-package wire + lifecycle constants ──
export {
  AGENT_CONFIG_REVISION_FEATURE,
  AGENT_MEMORY_STORE_V1_FEATURE,
  AGENT_WAKE_FEATURE,
  AZURE_DEVOPS_HOOKS_V1_FEATURE,
  AZURE_DEVOPS_V1_FEATURE,
  PULL_REQUEST_FEEDBACK_FEATURE,
  BOT_CREDENTIAL_CHECK_FEATURE,
  BOT_TENANT_FEATURE,
  WEBCHAT_ACCESS_RECHECK_FEATURE,
  CODEHOST_NOTE_PROJECTION_V1_FEATURE,
  CODEHOST_REVIEW_V1_FEATURE,
  EMAIL_AUTHSERV_ID_DEFAULT,
  EMAIL_INBOUND_PATH,
  EMAIL_SEND_BODY_MAX_BYTES,
  EMAIL_SEND_PATH,
  EMAIL_INGRESS_BODY_MAX_BYTES,
  EMAIL_INGRESS_DEADLINE_MS,
  EMAIL_INGRESS_HEADERS,
  EMAIL_INGRESS_SIGNATURE_VERSION,
  EMAIL_INGRESS_WINDOW_MS,
  EMAIL_MEMBERS_V1_FEATURE,
  SCHEDULE_AUDIENCE_V1_FEATURE,
  NOTES_V1_FEATURE,
  EMAIL_V1_FEATURE,
  MATTERMOST_WEBSOCKET_REPLIES_V1_FEATURE,
  GITCRED_GITHUB_V2_FEATURE,
  GITCRED_PROVIDER_V2_FEATURE,
  GITEA_DEFAULT_BASE_URL,
  GITEA_V1_FEATURE,
  GITLAB_COM_V1_FEATURE,
  GITLAB_DEFAULT_BASE_URL,
  GITLAB_EFFECT_V1_FEATURE,
  GITLAB_INSTANCE_V1_FEATURE,
  GOOGLE_CHAT_ACTION_PARAMETER,
  GOOGLE_CHAT_ELICIT_FUNCTION,
  GOOGLE_CHAT_EVENTS_PATH,
  GOOGLE_CHAT_MEDIA_PATH,
  MSTEAMS_MEDIA_PATH,
  GOOGLE_CHAT_MARKUP,
  GOOGLE_CHAT_RELAY_EGRESS_V1_FEATURE,
  googleChatEventsUrl,
  MSTEAMS_MESSAGES_PATH,
  msTeamsMessagesUrl,
  emailInboundUrl,
  emailIngressSigningPrefix,
  MSTEAMS_RELAY_EGRESS_V1_FEATURE,
  INTEGRATION_REVOKED_FEATURE,
  INTEGRATION_TENANT_FEATURE,
  INTEGRATION_ARCHIVE_STATUS_FEATURE,
  INTEGRATION_APP_STATUS_FEATURE,
  BOT_SENDERS_V1_FEATURE,
  ROOM_GRANT_FEATURE,
  isSelfManagedGitlabHost,
  DAEMON_BOOTSTRAP_PROTOCOL_VERSION,
  DAEMON_BOOTSTRAP_UPGRADE_FEATURE,
  EXECUTOR_PREPARE_RELAY_BUDGET_MS,
  CLOUD_DAEMON_SA_NAME,
  CP_IDENTITY_TOKEN_PATH,
  CP_SUBPROTOCOL,
  CP_TOKEN_AUDIENCE,
  CP_URL_ENV,
  USAGE_REPORTING_ENV,
  WORKSPACE_GIT_ORIGINS_ENV,
  USAGE_COLLECTOR_SA_NAME,
  USAGE_READER_SA_NAME,
  SESSION_POLICY_WRITER_SA_NAME,
  POD_TEMPLATE_HASH_ENV,
  CP_WS_PATH,
  hasReachedAgentCallHopLimit,
  MAX_AGENT_CALL_HOPS,
  MAX_ENVIRONMENT_VALUE_LENGTH,
  WEBCHAT_MULTI_AGENT_FEATURE,
  WEBCHAT_REMOTE_MCP_FEATURE,
  WEBCHAT_MCP_GRANT_RENEW_FEATURE,
  WEBCHAT_SESSION_CONTINUATION_FEATURE,
  WEBCHAT_HOOK_CONTINUATION_FEATURE,
  WEBCHAT_CONTINUATION_ATTACHMENTS_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  MEMORY_PERSON_LAYER_FEATURE,
  MCP_AGENT_DEFS_V1_FEATURE,
  MEMORY_PLACE_CLEAR_FEATURE,
  ORGANIZATION_SUGGESTION_REVIEW_FEATURE,
  RESERVED_RESTART_CODE,
  RUNTIME_COMMANDS_FEATURE,
  RUNTIME_PROBE_FEATURE,
  K8S_SUPERVISOR,
  AGENT_EXISTS_FEATURE,
  AGENT_SKILL_STATUS_V1_FEATURE,
  WEBCHAT_VOICE_USAGE_V1_FEATURE,
  WEBCHAT_VOICE_BUDGET_V1_FEATURE,
  AGENT_PLACEMENT_FEATURE,
  COMPUTER_LEASE_FEATURE,
  COMPUTER_LEASE_QUEUE_FEATURE,
  COMPUTER_CHANNEL_FEATURE,
  COMPUTER_POOL_FEATURE,
  COMPUTER_POOL_QUOTA_FEATURE,
  COMPUTER_POOL_MEMBER_FEATURE,
  APPROVAL_DM_ROUTE_V1_FEATURE,
  CHAT_ACTOR_V1_FEATURE,
  COMPUTER_APPROVERS_V1_FEATURE,
  ASSISTANT_RESPONSIBLE_ROUTE_V1_FEATURE,
  ACTIVITY_EVERY_AGENT_V1_FEATURE,
  READ_ACCESS_V1_FEATURE,
  READ_ACCESS_LINKED_V1_FEATURE,
  READ_ACCESS_BATCH_V1_FEATURE,
  SESSION_EXECUTORS_V1_FEATURE,
  SESSION_MODE_AUTO_V1_FEATURE,
  COORDINATOR_FILTER_V1_FEATURE,
  TASK_PAGE_MESSAGES_FEATURE,
  SESSION_THREAD_READS_FEATURE,
  CHAT_ACCESS_V1_FEATURE,
  SESSION_LIVE_TAIL_FEATURE,
  SESSION_METADATA_ACK_FEATURE,
  SESSION_ADMIT_FEATURE,
  SESSION_ADMIT_REFUSAL_FEATURE,
  ORG_HISTORY_RETENTION_FEATURE,
  CONFIG_KEY_ORG_HISTORY_RETENTION,
  ORG_HISTORY_RECLAIM_FEATURE,
  HISTORY_RETENTION_CONFIRM_FEATURE,
  SESSION_PURGE_FEATURE,
  SESSION_VISIBILITY_FEATURE,
  SESSION_WAKE_FEATURE,
  COORDINATOR_PREWARM_FEATURE,
  SLACK_SESSION_AUDIENCE_FEATURE,
  TASK_LIST_FEATURE,
  AUTO_MERGE_FEATURE,
  AUTO_MERGE_SESSION_FEATURE,
  SANDBOX_KEEP_ALIVE_FEATURE,
  WORKSPACE_GIT_V1_FEATURE,
  WORKSPACE_GIT_MESSAGE_BUDGET_MS,
  WORKSPACE_GIT_MESSAGE_FEATURE,
  WORKSPACE_REPO_CHECK_BUDGET_MS,
  WORKSPACE_REPO_CHECK_FEATURE,
  WORKSPACE_GIT_REVIEW_FEATURE,
  WORKSPACE_GIT_WRITE_FEATURE,
  WORKSPACE_FILE_DOWNLOAD_FEATURE,
  WORKSPACE_REPO_SCOPE_FEATURE,
  SESSION_FILES_FEATURE,
  WORKSPACE_SESSION_READ_FEATURE
} from './consts.js'
export type { EmailIngressAnswer } from './consts.js'

// ── normalized platform-message wire contract ──
export * from './normalized-message.js'
export * from './slack-app-home.js'

// Code-host provider identity (gitlab-com-integration.md §8.1)
export * from './code-host.js'

export * from './provider-key.js'
export * from './mobile-artifact-host.js'
export * from './decision.js'
export * from './decision-api.js'
export * from './auto-upgrade.js'

// ── envelope + control extension ──
export { Envelope, ControlExt, NIL_UUID } from './envelope.js'

// ── frame groups (schemas + inferred types) ──
export * from './frames/auth.js'
export * from './frames/register.js'
export * from './frames/collab.js'
export * from './frames/fragment.js'
export * from './frames/route.js'
export * from './frames/agent.js'
export * from './frames/cron.js'
export * from './frames/duty.js'
export * from './frames/executor.js'
export * from './frames/hook.js'
export * from './frames/codehost-note.js'
export * from './frames/codehost-review.js'
export * from './frames/approval-route.js'
export * from './frames/read-access.js'
export * from './frames/email.js'
export * from './frames/integration.js'
export * from './frames/mcpserver.js'
export * from './frames/memory-binding.js'
export * from './frames/assistant-mode.js'
export * from './assistant-mode-admission.js'
export * from './assistant-permission-modes.js'
export * from './coordinator-model.js'
export * from './frames/skill.js'
export * from './frames/runtime-command.js'
export * from './frames/gitcred.js'
export * from './frames/linearcred.js'
export * from './frames/provider-credentials.js'
export * from './frames/repo-candidates.js'
export * from './frames/session-admit.js'
export * from './frames/history-retention-confirm.js'
export * from './frames/decision.js'
export * from './frames/secrets.js'
export * from './frames/session.js'
export * from './frames/channel.js'
export * from './frames/workspace.js'
export * from './frames/file-transfer.js'
export * from './frames/artifact.js'
export * from './artifact-media-type.js'
export * from './frames/task.js'
export * from './frames/assistant-activity.js'
export * from './frames/automerge.js'
export * from './frames/notes-source.js'
export * from './frames/sandbox-keepalive.js'
export * from './frames/memory.js'
export { memoryChannelKey, memoryPersonKey } from './memory-layer-key.js'
export * from './members-directory.js'
export * from './organization-files.js'
export * from './frames/memory-store.js'
export * from './frames/organization-knowledge.js'
export * from './frames/handbook.js'
export * from './frames/telemetry.js'
export * from './frames/error.js'
export * from './frames/webchat.js'
export * from './frames/remote-mcp.js'

// ── key-server contract (HTTP client seam for the daemon and the CP's standing check; not a CP wire) ──
export * from './key-server.js'
// ── org refusal tag (why an organization was refused, inside any refusal's message) ──
export * from './org-refusal.js'

// ── the union, the type map, and guards ──
export { AnyFrame, FRAME_SCHEMAS, FRAME_TYPES, isFrameType } from './frame.js'
export type { FrameType } from './frame.js'

import { isFrameType, type FrameType, type AnyFrame } from './frame.js'

/**
 * Narrowing guard factory: `isFrame("auth")(frame)` narrows a decoded
 * `AnyFrame` to the member whose `type` matches.
 */
export function isFrame<T extends FrameType>(type: T) {
  return (frame: AnyFrame): frame is Extract<AnyFrame, { type: T }> => frame.type === type
}

/** Re-export under a convenience alias for call sites that prefer it. */
export { isFrameType as isKnownFrameType }

// ── wire codec (shared by daemon + control-plane) ──
export { decodeEnvelope, decodeCpEnvelope, buildEnvelope, encode, MAX_FRAME_BYTES, REPLY_BUDGET } from './codec.js'
export type { DecodeResult, BuildOpts, InboundControlExt } from './codec.js'
// ── one-frame slicing of file bytes, shared by every carrier of the memory-fs op set ──
export { encodedBytes, fitToBudget, utf8Boundary } from './wire-slice.js'
export { CODE_HOST_SUBJECT_MAX_BYTES, codeHostSubjectBody } from './code-host-subject.js'

// ── tolerant reading of a peer-authored payload, for a wire that needs its own reader ──
export { tolerantReader, tolerantSchemas } from './tolerant.js'

// ── which frames carry an organization (k8s-daemon-pool.md M4) ──
export {
  INSTALL_WIDE_FRAME_TYPES,
  GENERIC_REPLY_FRAME_TYPES,
  isInstallWideFrameType,
  checkInboundFrameOrg,
  checkReplyFrameOrg
} from './frame-scope.js'
export type { OrganizationMode, FrameOrgPeer, FrameOrgRef, FrameOrgVerdict } from './frame-scope.js'

// ── relay wires (separate frame unions; shared-bot-relay.md §7/§8) ──
export * from './frames/relay-cp.js'
// An agent's chat APIs and their Decision gates (shared-bot-relay.md §10.4).
export * from './agent-api.js'
// Manifest-declared Slack shortcut id — defined in the bundler-facing
// `./slack-app-manifest.ts` leaf, re-exported here so the package root keeps
// serving it next to the runtime Slack action ids above.
export {
  SLACK_MANAGE_SESSION_SHORTCUT_CALLBACK_ID,
  SLACK_CODE_MODEL_KEY,
  SLACK_CODE_CONTEXT_KEY
} from './slack-app-manifest.js'
export * from './frames/relay-daemon.js'
// An agent's computer use setting (computer-use.md §4.1).
export * from './agent-computer-use.js'
// The meeting notetaker's switch, setting, spec and Computer contract (meeting-notetaker.md).
export * from './meetings.js'
export * from './meeting-schedule.js'
// The standalone meeting service's tokens, tools, runner frames and event relay (google-meeting-service.md §9).
export * from './meeting-service.js'
// The desktop daemon's Computer channel (computer-use.md §3.6, §8.2).
export * from './frames/computer.js'
export { decodeEnvelopeWith, buildEnvelopeRaw } from './wire.js'
export type { DecodeResultOf } from './wire.js'

// ── git repo address helpers (normalize on write, shorten for display) ──
export {
  AZURE_DEVOPS_HOST,
  azureDevOpsRepoAddress,
  type AzureDevOpsRepoAddress,
  DEFAULT_WORKSPACE_GIT_ALLOWED_ORIGINS,
  WORKSPACE_GIT_ANY_ORIGIN,
  DOT_PATH_SEGMENT_RE,
  MAX_GIT_REPO_LENGTH,
  GitCloneUrlError,
  normalizeAllowedWorkspaceGitUrl,
  normalizeGitCloneUrl,
  normalizeGitHubSkillSource,
  normalizeSkillSource,
  isGitHubSkillSource,
  normalizeGithubRepoUrl,
  normalizeGitUrl,
  normalizeWorkspaceGitOrigin,
  redactGitUrlSecrets,
  gitRepoLabel,
  workspaceGitOriginOf
} from './git-url.js'

// ── repository-relative agent working-directory helpers ──
export { MAX_REPO_SUBDIR_LENGTH, RepoSubdirError, normalizeRepoSubdir } from './repo-subdir.js'
export {
  APPEND_COORDINATE_PREFIX,
  COORDINATOR_COORDINATE_PREFIX,
  isAppendCoordinate,
  isCoordinatorCoordinate
} from './append-coordinate.js'
export { coordinatorConversationId } from './coordinator-conversation.js'
export {
  APPROVED_TASK_COORDINATE_PREFIX,
  CALL_COORDINATE_PREFIX,
  CHECK_COORDINATE_PREFIX,
  RESEARCH_COORDINATE_PREFIX,
  SUBSESSION_COORDINATE_PREFIX,
  isCallCoordinate,
  isDelegatedTaskCoordinate,
  isSubsessionCoordinate
} from './subsession-coordinate.js'

// ── §5 platform manifest — pre-dispatch capability table, read by every host ──
export {
  DEFAULT_MANIFEST,
  DINGTALK_PLATFORM,
  EMAIL_PLATFORM,
  GOOGLE_CHAT_PLATFORM,
  MATTERMOST_PLATFORM,
  MSTEAMS_PLATFORM,
  THREADLESS_GROUP_ROOT,
  WECHAT_PLATFORM,
  WECOM_PLATFORM,
  manifestFor,
  isWeComOutsideContactId
} from './platform-manifest.js'
export type { AppendConversationKind, MembershipEnumeration, PlatformManifest } from './platform-manifest.js'
export {
  MATTERMOST_ACTION_PATH,
  MATTERMOST_CARD_NOTE_MAX,
  MattermostActionClaims,
  deriveMattermostOrgActionSecret,
  signMattermostActionToken,
  verifyMattermostActionToken,
  verifyMattermostActionTokenWithMaster
} from './mattermost-action-token.js'

// ── exact money — the decimal amount every reported/stored/served cost uses ──
export {
  DecimalAmount,
  MAX_AMOUNT_INTEGER_DIGITS,
  MAX_AMOUNT_PRECISION,
  MAX_AMOUNT_SCALE,
  ReportedCostAmount,
  canonicalizeDecimalAmount,
  decimalAmountFromNumber,
  normalizeReportedCostAmount,
  scaleAmount,
  sumAmounts,
  unscaleAmount
} from './decimal-amount.js'
export * from './memory-entries.js'

export * from './frames/memory-entries.js'

export * from './frames/memory-transaction.js'

export * from './frames/codehost-feedback.js'

export * from './frames/follow-up-watch.js'

export * from './frames/capability-request.js'

export * from './ahp.js'
