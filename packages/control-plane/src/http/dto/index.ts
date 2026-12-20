/**
 * REST DTO schemas (design §2.1 `http/dto/`) — request/response zod schemas for
 * the C2 BFF. These are the **HTTP** contract (WebUI ⇄ CP), NOT the daemon wire
 * protocol (`@agentconnect.md/protocol`). Fencing `bigint`s are mapped to `number`
 * at this boundary so responses are plain JSON.
 */
import { z } from 'zod'
import { Cron } from 'croner'
import { RESERVED_ORG_SLUGS } from '@agentconnect.md/protocol/org-slug'
import { RESERVED_AGENT_SLUGS } from '../../domain/reserved-agent-slugs.js'
import {
  COMPUTER_ISOLATIONS,
  COMPUTER_KINDS,
  COMPUTER_OSES,
  COMPUTER_REGISTRATION_MAX_TTL_MINUTES,
  COMPUTER_SESSIONS,
  COMPUTER_STATUSES,
  ComputerCapabilitiesSchema,
  ComputerDoctorReport,
  ComputerPolicySchema,
  ComputerAgentAccess
} from '../../domain/computer.js'
import { COMPUTER_ALLOCATIONS, COMPUTER_POOL_PHASES } from '../../domain/computerPool.js'
import { ComputerQuotaOverrideSchema, ComputerQuotasSchema } from '../../domain/computerQuotas.js'
import { ComputerEgressUpdate } from '../../domain/computerEgress.js'
import {
  SkillSourceFailureCode,
  AgentModelProvider,
  AgentDecisionIds,
  AgentChatAccess,
  ChatActions,
  AssistantModeAdmission,
  AssistantModePolicy,
  AgentComputerUse,
  AgentComputerSetting,
  AgentMeetingsSetting,
  COMPUTER_APPROVAL_RESULTS,
  AgentModelSelection,
  CoordinatorModel,
  AgentRepositorySelector,
  AgentCoordinatorFilter,
  AgentMemoryBinding,
  ChannelDecisionBinding,
  ChannelDecisionGate,
  DaemonLifecyclePhase,
  AgentPermissionDecision,
  AgentPermissionRequestRecord,
  ExternalMemoryBinding,
  ManagedMemoryBinding,
  ManagedMemoryHome,
  RuntimeMemoryBinding,
  CanonicalMemoryRecord,
  DecimalAmount,
  FeishuRegion,
  MemoryFileHistoryEvent,
  MemoryPluginHistoryEvent,
  MemoryPluginOperation,
  PlaceExternalReason,
  ChannelSessionMode,
  RESERVED_MCP_SERVER_NAME,
  SESSION_RETENTION_RE,
  GitCloneUrlError,
  CODE_HOST_PROVIDERS,
  HOOK_KINDS,
  RepoMaterialization,
  RepoSubdirError,
  SessionImageAttachment,
  TRANSCRIPT_IMAGE_MAX_COUNT,
  SharedImage,
  SharedImageResolveOk,
  SessionStayedHomeReason,
  ExecutorStrategyName,
  RuntimeStrategyEntries,
  MAX_WORKSPACE_COMMIT_MESSAGE,
  MAX_WORKSPACE_EDIT_BYTES,
  MAX_WORKSPACE_LOG_COMMITS,
  MAX_WORKSPACE_STAGE_PATHS,
  MAX_WORKSPACE_STAGE_PATH_BYTES,
  WorkspaceGitWriteReason,
  TaskState,
  UsageReport,
  MAX_GIT_REPO_LENGTH,
  MAX_ENVIRONMENT_VALUE_LENGTH,
  normalizeSkillSource,
  normalizeGitCloneUrl,
  redactGitUrlSecrets,
  normalizeRepoSubdir,
  TransferFileName,
  TransferMimeType,
  TransferSha256,
  SessionFileArea,
  HOOK_INSTRUCTIONS_MAX,
  AgentApiProtocol,
  McpCatalogTool,
  ArtifactTitle,
  NotesSourceMessage,
  NotesSourceMessagesReq,
  NOTES_SOURCE_PAGE_DEFAULT,
  NOTES_SOURCE_PAGE_MAX,
  NOTES_SOURCE_MEETING_PAGE_MAX,
  MeetingState,
  MeetingTranscriptSegment,
  NotesSourceMeetingReq,
  PersonRemarkName,
  MeetingJoinMode,
  HandbookTopicDescription
} from '@agentconnect.md/protocol'
import { HEX_COLOR_RE, AGENT_ICON_GLYPHS } from '../../agents/agent-icon.js'
import { CP_PLATFORM_IDS } from '../../platforms/ids.js'
import { ARTIFACT_KINDS } from '../../artifacts/kind.js'
import { NOTES_FOLDER_KINDS } from '../../authorization/artifact-policy.js'
import { MAX_USAGE_WINDOW_DAYS } from '../../persistence/ports.js'

// ── per-resource visibility / sharing (docs/designs/resource-visibility.md) ──
/** 'org' = visible to every org member (default); 'restricted' = the complete
 *  non-empty `sharedWith` audience. */
export const ResourceVisibilityEnum = z.enum(['org', 'restricted'])
/** Per-SESSION visibility (docs/designs/session-visibility.md §1) — a different
 *  tier vocabulary from `ResourceVisibilityEnum`: sessions have no share set,
 *  their owner is a namespaced identity string (§2). */
export const SessionVisibilityEnum = z.enum(['private', 'org', 'external', 'editors', 'schedule'])
/** Only identity-owned direct sessions can be reclassified manually; an `editors` session follows its agent's editors, a `schedule` one its schedule. */
export const MutableSessionVisibilityEnum = z.enum(['private', 'org'])
/** Who a `schedule` session's schedule shows it to now: every member, its Selected audience, or organization owners once it is gone (§4.6). */
export const ScheduleAudienceEnum = z.enum(['everyone', 'selected', 'owners'])
/** Whether a visibility change has reached the daemons that enforce it (§5.1). */
export const SessionVisibilityStateEnum = z.enum(['pending', 'applied'])
/** Resource sharing changes use the same canEdit gate as content changes. */
export const SetSharingBody = z
  .object({
    visibility: ResourceVisibilityEnum,
    // Explicit current-member audience; preserved while org-visible, with owner access independent of this list.
    sharedWith: z.array(z.string()).default([])
  })
  .strict()
export type SetSharingBodyT = z.infer<typeof SetSharingBody>

// Who an agent answers in a channel or group chat (resource-visibility.md §14.11).
export const AgentChatAccessEnum = AgentChatAccess.describe(
  '`conversation`: the agent answers anyone in a conversation it is turned on in. `restricted`: in a channel or group chat it answers only people with access to it, recognized by the chat account they linked, and tells anyone else they do not have access.'
)
// What "Everyone in the organization" grants on an org-visible agent (resource-visibility.md §14.12).
export const AgentOrgAccessEnum = z
  .enum(['edit', 'chat'])
  .describe(
    'What every organization member gets while the agent is visible to everyone. `edit`: they can change its configuration and sharing. `chat`: they can see it and talk to it, but not change it.'
  )
// Members of the audience who may chat but not edit (resource-visibility.md §14.12).
export const AgentChatOnlyList = z
  .array(z.string())
  .describe(
    'Members in `sharedWith` who can only chat: they can view and talk to the agent, but cannot change its configuration or sharing. Everyone else in `sharedWith` can edit. IDs outside `sharedWith` are dropped.'
  )
// An agent's sharing adds who it answers in chat and each person's role; omitted ⇒ see the route description.
export const SetAgentSharingBody = SetSharingBody.extend({
  chatAccess: AgentChatAccessEnum.optional(),
  chatOnly: AgentChatOnlyList.optional(),
  orgAccess: AgentOrgAccessEnum.optional()
}).strict()
export type SetAgentSharingBodyT = z.infer<typeof SetAgentSharingBody>

// ── Agent visibility UI / directional sub-agent call policy ──
export const AgentCallPolicyEnum = z.enum(['all', 'selected'])
// Which organization knowledge an agent reads (organization-knowledge.md §17).
export const AgentKnowledgeScopeEnum = z.enum(['all', 'selected'])
export const AGENT_KNOWLEDGE_ENTRIES_MAX = 1000
export const SetAgentCallPolicyBody = z
  .object({
    callPolicy: AgentCallPolicyEnum,
    // agent.id set. The route intersects this with visible same-org peer agents
    // and always drops the target agent itself.
    allowedCallerAgentIds: z.array(z.string().uuid()).default([]),
    // Optional for compatibility with clients that predate outbound visibility.
    // When omitted, the route preserves the existing outbound half.
    outboundPolicy: AgentCallPolicyEnum.optional(),
    allowedTargetAgentIds: z.array(z.string().uuid()).optional()
  })
  .strict()
export type SetAgentCallPolicyBodyT = z.infer<typeof SetAgentCallPolicyBody>

// ── daemons (read model) ──────────────────────────────────────────────────

/** An effective strategy table (session-executors.md §5): each strategy with the reason it cannot run, when it cannot. */
export const StrategyTableDto = z.record(
  z.string(),
  z.union([z.object({ available: z.literal(true) }), z.object({ available: z.literal(false), reason: z.string() })])
)

/** What a daemon offers the sessions of its group (session-executors.md §10); the listener's address is topology and is not here. */
export const DaemonExecutorDto = z.object({
  enabled: z.boolean(),
  strategies: StrategyTableDto.optional(),
  /** The daemon's own session ceiling (`limits.maxConcurrentSessions`). */
  capacity: z.number().int().min(0).optional()
})

export const DaemonCapabilitiesDto = z.object({
  platforms: z.array(z.string()),
  runtimes: z.array(z.string()),
  acp: z.boolean(),
  features: z.array(z.string()),
  /** What this daemon offers the group's sessions (session-executors.md §10); absent while its executor facet is off. */
  executor: DaemonExecutorDto.optional(),
  /** Where this daemon's own sessions can run (§5), which the agent's `execution` is checked against; absent for a daemon that predates it. */
  strategies: StrategyTableDto.optional()
})
export const DaemonLoadDto = z.object({ cpu: z.number(), mem: z.number(), agents: z.number() })

/** One thought-level (reasoning-effort) choice a model offers — `value` is the
 *  wire vocabulary the runtime accepts; name/description are display metadata. */
export const EffortOptionDto = z.object({
  value: z.string(),
  name: z.string().optional(),
  description: z.string().optional()
})

/** One runtime permission-mode choice and its runtime-owned display metadata. */
export const PermissionModeOptionDto = z.object({
  value: z.string(),
  name: z.string().optional(),
  description: z.string().optional()
})

/** Per-model capability entry of a runtime's model catalog. `efforts: []` = the
 *  model has no effort selector; absent = not yet discovered. */
export const RuntimeModelCapabilityDto = z.object({
  id: z.string(), // model-selector value
  name: z.string().optional(), // display name (sent only when it differs from id)
  description: z.string().optional(), // the runtime's own model blurb — the picker's tooltip
  efforts: z.array(EffortOptionDto).optional(),
  defaultEffort: z.string().optional(),
  fastMode: z.boolean().optional()
})

/** A runtime's discovered model × config capability matrix — mirrors the
 *  protocol `RuntimeModelCatalog` (one shape shared by the wire, the CP JSONB
 *  column, and this DTO; runtime-model-catalog.md §5). */
export const RuntimeModelCatalogDto = z.object({
  modelSwitching: z.boolean().optional(),
  models: z.array(RuntimeModelCapabilityDto),
  defaultModel: z.string().optional(), // resolved concrete model id (never the literal "default")
  permissionModes: z.array(PermissionModeOptionDto).optional(),
  // The runtime's own default permission mode (mode select currentValue on a
  // fresh probe session); absent ⇒ not observed.
  defaultPermissionMode: z.string().optional(),
  source: z.enum(['native', 'acp']), // native = catalog driver, acp = per-model enumeration / probe seed
  observedAt: z.string() // ISO-8601 — when the daemon discovered the catalog
})

/** Observed runtime capability (from `facts/runtime-profile`); `models` drives the console picker. */
export const RuntimeProfileDto = z.object({
  runtime: z.string(),
  aliasOf: z.string().nullable().optional(),
  version: z.string(),
  hostVersion: z.string().nullable().optional(),
  hostAvailable: z.boolean().nullable().optional(),
  credentialsConfigured: z.boolean().nullable().optional(),
  models: z.array(z.string()),
  contextWindow: z.number().int().nullable(),
  acpSupport: z.string(),
  acpProtocolVersion: z.number().int().nullable(),
  toolCalling: z.boolean(),
  // MCP transports advertised at ACP initialize; null ⇒ not probed / older
  // daemon (the console assumes stdio-only).
  mcpCapabilities: z.object({ http: z.boolean(), sse: z.boolean() }).nullable(),
  // Discovered model × config capability matrix; null ⇒ the daemon has no
  // catalog for this runtime (the console falls back to its static tables).
  modelCatalog: RuntimeModelCatalogDto.nullable(),
  // Provenance of `models[]`: 'cached' (hydrated last-good, permissive for
  // capability gates) | 'probed'; null ⇒ older daemon (probed semantics).
  modelsSource: z.string().nullable(),
  // The daemon's last probe was rejected with the ACP auth-required error: the
  // runtime is installed but needs a login on the daemon host. Drives the
  // console's per-runtime "Login required" warning.
  authRequired: z.boolean(),
  unavailableReason: z.enum(['image-binary-missing', 'host-binary-missing']).nullable().optional(),
  // The runtime under each strategy the daemon offers (session-executors.md §5); null ⇒ an older daemon.
  strategies: RuntimeStrategyEntries.nullable().optional(),
  // ISO-8601 — when the daemon last reported this profile.
  observedAt: z.string().nullable()
})

/** One daemon-configured MCP server (`facts/daemon-runtimes.mcpServers`), name +
 *  transport only — derived from daemon config, not probed. Definitions
 *  (commands, URLs, headers) stay daemon-local. */
export const McpServerFactDto = z.object({
  name: z.string(), // config key; what an agent's mcpServers list references
  transport: z.enum(['stdio', 'http', 'sse'])
})

/** A CP-commanded daemon restart/upgrade (cli-daemon-split.md §7). Returned by the
 *  upgrade/restart POSTs so the console can track ITS command by `id`, and embedded in
 *  the fleet read model as each daemon's most-recent op. `status` is expiry-projected. */
/** `POST /daemons/pool/runtime-probe` — `probing` names the members that accepted; `unsupported` = no member takes requests. */
export const PoolRuntimeProbeDto = z.object({
  state: z.enum(['probing', 'unsupported']),
  members: z.number().int().nonnegative()
})

export const DaemonLifecycleOpDto = z.object({
  id: z.string(),
  op: z.enum(['restart', 'upgrade']),
  /** `manual` for a console command, `auto` for the daemon's own auto-upgrader (daemon-auto-upgrade.md §6). */
  trigger: z.enum(['manual', 'auto']),
  status: z.enum(['pending', 'succeeded', 'failed']),
  phase: DaemonLifecyclePhase.nullable(),
  /** The version an `upgrade` drives toward; null for restart. */
  targetVersion: z.string().nullable(),
  /** Short closure detail (decline reason / timeout); null while pending / on success. */
  outcome: z.string().nullable()
})

/** `GET /daemons/:id/lifecycle/:opId` — any op by id, including an automatic upgrade the daemon `deferred` while busy. */
export const DaemonLifecycleOpByIdDto = DaemonLifecycleOpDto.extend({
  status: z.enum(['pending', 'succeeded', 'failed', 'deferred'])
})

/** The daemon's most recent automatic upgrade that ran (deferred attempts excluded), for the console's last-outcome line. */
export const DaemonLastAutoUpgradeDto = z.object({
  id: z.string(),
  /** Expiry-projected like `lifecycleOp.status`. */
  status: z.enum(['pending', 'succeeded', 'failed']),
  targetVersion: z.string().nullable(),
  /** Closure detail, e.g. `rolled back: …`; null while pending / on success. */
  outcome: z.string().nullable(),
  /** ISO-8601 when it left `pending`; null while pending. */
  settledAt: z.string().nullable()
})

export const DaemonViewDto = z.object({
  daemonId: z.string(),
  host: z.string().nullable(),
  /** Human-assigned display name (console-set); null until named. */
  name: z.string().nullable(),
  agentVersion: z.string().nullable(),
  /** The deployment's daemon release channel (npm dist-tag, e.g. `latest`/`rc`) that
   *  `latestVersion` was resolved from. Same for every daemon in the deployment. */
  releaseChannel: z.string(),
  /** Latest daemon version published in `releaseChannel`; null when unresolved (npm
   *  unreachable / cold start). The console compares it against `agentVersion` to
   *  flag an available upgrade. */
  latestVersion: z.string().nullable(),
  /** Every version published behind a dist-tag (the upgrade picker's options),
   *  newest-first; empty when unresolved. Same for every daemon in the deployment. */
  availableVersions: z.array(z.string()),
  /** The most recent CP-commanded restart/upgrade op for THIS daemon (cli-daemon-split.md
   *  §7), or null when the daemon has never had one. `status` is expiry-projected — a
   *  still-`pending` op past its deadline reads `failed` here even before it's swept. The
   *  console tracks its OWN command by `id` and renders terminal state from `status`. */
  lifecycleOp: DaemonLifecycleOpDto.nullable(),
  /** Console-set auto-upgrade switch (daemon-auto-upgrade.md §3). */
  autoUpgrade: z.boolean(),
  /** The daemon advertises `daemon-auto-upgrade-v1`, so the switch can be turned on. */
  autoUpgradeSupported: z.boolean(),
  /** Why the daemon cannot upgrade itself (`cli-not-found`, `no-supervisor`, `image-managed`); null when it can or did not say. */
  autoUpgradeBlocked: z.string().nullable(),
  /** The most recent automatic upgrade that ran, or null when none has. */
  lastAutoUpgrade: DaemonLastAutoUpgradeDto.nullable(),
  /** Live connection status overlaid from the in-memory index (not the stale durable field). */
  status: z.string(),
  /** An install-wide pool member (`Daemon.orgId === null`, one row per pool member Pod):
   *  managed infrastructure every org shares, not a machine this org connected. The console
   *  collapses the whole pool into its single "AgentConnect Cloud" entry. */
  cloud: z.boolean(),
  health: z.string(),
  capabilities: DaemonCapabilitiesDto,
  /** Observed runtime profiles (per installed runtime); empty until the daemon reports any. */
  runtimeProfiles: z.array(RuntimeProfileDto),
  /** Daemon-configured MCP servers (name + transport); empty until the daemon reports any. */
  mcpServers: z.array(McpServerFactDto),
  load: DaemonLoadDto.nullable(),
  sessionEpoch: z.number(),
  maxAgents: z.number().int(),
  activeSessions: z.number().int(),
  /** Session environments live on this machine, whoever holds them — its own plus any it hosts for
   *  the group (session-executors.md §6). Null until the daemon reports one. */
  hostedSessions: z.number().int().nullable(),
  lastSeenAt: z.string().nullable(),
  createdAt: z.string(), // ISO-8601
  createdBy: z.string().nullable(), // creator's userId (web resolves to a name / "You"); null for CLI/self-registered
  lastModifiedAt: z.string(), // ISO-8601; last human edit, defaults to createdAt
  lastModifiedBy: z.string().nullable(), // editor's userId (web resolves to a name / "You"); null for system rows
  /** How long a finished session's row and transcript stay on the daemon: 'never' or a day count as '<n>d'. */
  sessionRetention: z.string().regex(SESSION_RETENTION_RE),
  /** How long a finished session's workspace, sandbox and runtime home stay, never past its row: 'never' or '<n>d'. */
  workspaceRetention: z.string().regex(SESSION_RETENTION_RE),
  /** The member set this daemon belongs to (docs/designs/daemon-groups.md §2), or null when it
   *  owns its agents outright. A member serves only what it holds a duty lease for, so this is
   *  what says whether an agent may be pinned here or must be placed on the set. */
  memberSetId: z.string().nullable(),
  /** Whether an agent may be given a `daemon` placement naming THIS daemon (daemon-groups.md §3).
   *  False for a member of the install-wide managed pool: the reconciler retires those Pods without
   *  notice, so a pin outlives what it names — such an agent belongs on the pool itself. An org's
   *  own machines stay pinnable whether or not they have joined a group. */
  pinnable: z.boolean(),
  // ── visibility / sharing (docs/designs/resource-visibility.md) ──
  visibility: ResourceVisibilityEnum,
  sharedWith: z.array(z.string()), // explicit app_user.id audience; owners also have access
  canEdit: z.boolean(), // visible + non-viewer; gates non-sharing edits
  canManageSharing: z.boolean(), // visible + non-viewer; gates the sharing control
  // The same policy as key issuance; gates Reconnect without deriving authority from display-only creator data.
  canIssueKey: z.boolean(),
  approval: z.object({
    status: z.enum(['pending', 'approved', 'revoked']),
    revision: z.number().int(),
    source: z.string().nullable(),
    changedAt: z.string().nullable(),
    changedBy: z.string().nullable()
  }),
  canManageApproval: z.boolean(),
  /** Whether the CALLER may command restart/upgrade on this daemon (org OWNER only, §7).
   *  Gates the console's lifecycle controls so non-owners never see an action they'd 403 on. */
  canManageLifecycle: z.boolean()
})
// The fleet read splits by CHANGE RATE, not by "summary vs detail": the console polls
// liveness every few seconds, while a daemon's capability moves only when it connects,
// upgrades, or re-probes, and its per-model matrix is read one daemon at a time.

/** `GET /daemons` — the liveness row. Capability lives at `/daemons/capabilities`. */
export const DaemonFleetDto = DaemonViewDto.omit({ capabilities: true, runtimeProfiles: true, mcpServers: true })
export const DaemonFleetListDto = z.array(DaemonFleetDto)

/** The catalog a fleet-wide read carries: its runtime-level answers — default model,
 *  permission modes and their default, which the console's read-only model/permission
 *  labels resolve against for EVERY agent at once — and an empty `models`, because that
 *  per-model matrix is 75% of a catalog and its only readers configure one daemon.
 *  Enforced here rather than trusted: the response schema rejects a populated list. */
export const RuntimeModelCatalogSummaryDto = RuntimeModelCatalogDto.extend({
  models: z.array(RuntimeModelCapabilityDto).max(0)
})

/** A runtime profile whose catalog is that summary — everything a reader that needs EVERY
 *  daemon at once uses: the pickers' runtime list, `authRequired`, MCP transports. */
export const RuntimeProfileSummaryDto = RuntimeProfileDto.extend({
  modelCatalog: RuntimeModelCatalogSummaryDto.nullable()
})

/** `GET /daemons/capabilities` — what each daemon can run, for the whole fleet. */
export const DaemonCapabilityDto = z.object({
  daemonId: z.string(),
  capabilities: DaemonCapabilitiesDto,
  runtimeProfiles: z.array(RuntimeProfileSummaryDto),
  mcpServers: z.array(McpServerFactDto)
})
export const DaemonCapabilityListDto = z.array(DaemonCapabilityDto)

// ── member sets (docs/designs/daemon-groups.md) ──
// A named set of this organization's daemons within which an agent's duty may be claimed. The
// install-wide pool is the org-less set and is never one of these — it belongs to no organization.

/** One of an organization's member sets, with its current members. */
export const MemberSetDto = z.object({
  setId: z.string().uuid(),
  name: z.string(),
  /** Daemon ids currently enrolled. A daemon is in at most one set. */
  memberDaemonIds: z.array(z.string().uuid()),
  /** Agents placed on this set. The console shows the same count on the install-wide pool and on
   *  a cluster, so a set that cannot answer it cannot be presented beside them. */
  agentCount: z.number().int(),
  /** Whether the set's agents may run their sessions on members other than their holder. Off by default; each machine's own `sandbox.share` is the other consent. */
  spreadSessions: z.boolean()
})
export const MemberSetListDto = z.array(MemberSetDto)

export const MemberSetBody = z.object({ name: z.string().trim().min(1).max(64) })

/** `PUT …/member-sets/:id/spread-sessions` — the set's session-spreading switch. */
export const MemberSetSpreadSessionsBody = z.object({ enabled: z.boolean() })

/** `…/member-sets/:id/members/:daemonId` — the enrolment target. */
export const MemberSetMemberParams = z.object({ id: z.string(), daemonId: z.string() })

/** `PATCH /daemons/:id` — console daemon settings: a human-friendly display name
 *  and/or the finished-session retention window ("Expire sessions"). */
export const UpdateDaemonBody = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    /** How long a finished session's row and transcript stay: 'never' or '<n>d'. */
    sessionRetention: z.string().regex(SESSION_RETENTION_RE).optional(),
    /** How long a finished session's workspace and sandbox stay, never past its row: 'never' or '<n>d'. */
    workspaceRetention: z.string().regex(SESSION_RETENTION_RE).optional(),
    /** Follow the deployment's announced release unattended; true requires the daemon to advertise `daemon-auto-upgrade-v1`. */
    autoUpgrade: z.boolean().optional()
  })
  .refine(
    (b) =>
      b.name !== undefined ||
      b.sessionRetention !== undefined ||
      b.workspaceRetention !== undefined ||
      b.autoUpgrade !== undefined,
    { message: 'nothing to update' }
  )

/** `POST /daemons/:id/upgrade` — the version the daemon should install + relaunch on. */
// The version is forwarded to the daemon, which spawns the CLI with it as the
// `--to` VALUE. Constrain it to a plain version token here, at the boundary where
// the untrusted value enters: a leading `-` would make it a second option rather
// than a value, and no real version needs anything outside this charset.
export const DaemonUpgradeBody = z.object({
  version: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, 'must be a plain version (no leading "-")')
})

// ── daemon onboarding (API key + copy-paste start command) ─────────────────
// The full `apiKey` plaintext is returned exactly once; `displayTail` is the
// non-secret label shown everywhere afterward.
export const DaemonConnectDto = z.object({
  daemonId: z.string(),
  apiKey: z.string(),
  displayTail: z.string(),
  command: z.string()
})

// ── api keys (per-daemon credential management) ─────────────────────────────
/** Console view of a key — never the secret or hash. */
export const ApiKeyDto = z.object({
  id: z.string(),
  displayTail: z.string(),
  name: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable()
})
export const ApiKeyListDto = z.array(ApiKeyDto)

/** Mint / regenerate response — the one-time key plaintext + a ready-to-run command. */
export const MintedKeyDto = z.object({
  apiKeyId: z.string(),
  apiKey: z.string(),
  displayTail: z.string(),
  command: z.string()
})

// ── agents ────────────────────────────────────────────────────────────────
/** Response-only git address codec. Historical rows stay readable even when
 * they predate clone-target validation; the total sanitizer only removes URL
 * secrets and never rejects an old value during response serialization. */
const GitRepoOutput = z.codec(z.string(), z.string(), {
  decode: redactGitUrlSecrets,
  encode: redactGitUrlSecrets
})

/** Who vouches for the workspace repository (git-workspace-model.md §5, read shape):
 *  provenance fixed at the last workspace write, never a live re-derivation. */
export const AgentWorkspaceCredentialDto = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('github'), access: z.enum(['read', 'write']) }),
  z.object({
    provider: z.literal('gitlab'),
    access: z.enum(['read', 'write']),
    projectId: z.string() // rename-stable numeric project id (workspaceRepoId)
  }),
  z.object({
    provider: z.literal('gitea'),
    access: z.enum(['read', 'write']),
    repoId: z.string() // rename-stable numeric repository id (workspaceRepoId)
  }),
  z.object({
    provider: z.literal('azure-devops'),
    access: z.enum(['read', 'write']),
    repoId: z.string(), // the surrogate numeric id (azure-devops-integration.md §4)
    connectionId: z.string(),
    azureDevOps: z.object({ organization: z.string(), projectId: z.string(), repositoryId: z.string() })
  })
])
export type AgentWorkspaceCredentialDtoT = z.infer<typeof AgentWorkspaceCredentialDto>

/** Where the agent runs (inline; path is daemon-generated). Mirrors the domain
 *  AgentWorkspace (git-workspace-model.md §5). Reused as the response shape inside
 *  `AgentDto` — new fields round-trip automatically. Absent credential ⇒ anonymous. */
export const AgentWorkspaceBody = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('scratch') }),
  z.object({
    mode: z.literal('git'),
    worktree: z.boolean(),
    gitRepo: GitRepoOutput,
    gitBranch: z.string().optional(),
    agentDir: z.string().optional(),
    credential: AgentWorkspaceCredentialDto.optional()
  })
])

function normalizeAgentDir(value: string, ctx: z.RefinementCtx): string | undefined {
  try {
    return normalizeRepoSubdir(value)
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof RepoSubdirError ? err.message : 'invalid working subdirectory'
    })
    return undefined
  }
}

function normalizeAgentGitRepo(value: string, ctx: z.RefinementCtx): string {
  try {
    return normalizeGitCloneUrl(value)
  } catch (err) {
    if (!(err instanceof GitCloneUrlError)) throw err
    // Deliberately do not include the supplied URL or the thrown message: URL
    // userinfo/query fields may contain a credential.
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'gitRepo must be a credential-free HTTPS or SSH repository URL, or owner/repo shorthand'
    })
    return z.NEVER
  }
}

// `.max` before the transform: zod runs checks in order, so an oversized value is
// rejected without normalization ever scanning it.
const GitRepoInput = z.string().min(1).max(MAX_GIT_REPO_LENGTH).transform(normalizeAgentGitRepo)
const AgentDirCreateInput = z.string().transform(normalizeAgentDir)
const AgentDirPatchInput = z
  .union([z.string(), z.null()])
  .transform((value, ctx) => (value === null ? null : (normalizeAgentDir(value, ctx) ?? null)))

// The ONE workspace input shape, shared verbatim by creation and replacement (§5):
// provenance is server-derived from the address (no installationId/projectId input),
// `access` is a request the derived credential records (unstated ⇒ the target's
// highest tier). Strict, so a legacy host-shaped payload fails loudly.
export const AgentWorkspaceInputBody = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('scratch') }).strict(),
  z
    .object({
      mode: z.literal('git'),
      // FULL cloneable address; bare `owner/repo` stays GitHub-only sugar.
      gitRepo: GitRepoInput,
      gitBranch: z.string().min(1).optional(),
      agentDir: AgentDirCreateInput.optional(),
      // Product-facing boolean; the domain stores the generic isolation policy.
      // Omitted clients get the new-agent default in the route.
      worktree: z.boolean().optional(),
      access: z.enum(['read', 'write']).optional()
    })
    .strict()
])

// Agent `name` is a slug: lowercase letters/digits/hyphens, no leading/trailing
// or consecutive hyphens (e.g. "acme-network-bot"). The console derives it
// from `displayName`; the CP only validates + dedups ((orgId, name) unique).
const AgentSlug = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'name must be a slug: lowercase letters, digits, and single hyphens')
  // Preset-agent slugs are not impersonable (preset-agents.md §3.3): provisioning
  // writes them through its own seam, never this DTO, and existing rows are
  // grandfathered (this validation is create-time only; the slug is immutable).
  .refine((s) => !RESERVED_AGENT_SLUGS.has(s), 'this name is reserved for AgentConnect built-in agents')

/** A legal environment-variable name — the daemon passes these to the spawned ACP child. */
const ENV_VAR_NAME = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'invalid env var name')
/** One variable/secret value. Shared with the organization registry so a single
 *  entry cannot be sized past what any resolved AgentSpec could carry; the
 *  authoritative whole-environment budget is enforced transactionally. */
const ENV_VAR_VALUE = z.string().max(MAX_ENVIRONMENT_VALUE_LENGTH)
/** Extra env injected into the runtime (AgentSpec.env), replaced wholesale. */
const AgentEnvBody = z.record(ENV_VAR_NAME, ENV_VAR_VALUE)
/** Secret env vars, INITIAL set (create only). Values are write-only — the DTO
 *  returns only their key names. See {@link AgentSecretsPatchBody} for the edit shape. */
const AgentSecretsCreateBody = z.record(ENV_VAR_NAME, ENV_VAR_VALUE)
/** Secret env vars, PATCH shape. Unlike `env` (replaced wholesale), secrets are
 *  merged key-by-key because the client never holds the existing values: a string
 *  sets/replaces that secret, `null` deletes it, and an omitted key is left as-is. */
const AgentSecretsPatchBody = z.record(ENV_VAR_NAME, ENV_VAR_VALUE.nullable())
/** Live secrets (capability-requests.md §4.9.2), merged key-by-key like `secrets`: an object sets one, `null` deletes it. Values are write-only. */
const AgentLiveSecretsPatchBody = z.record(
  z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'a live secret is named like A_NAME: capital letters, digits and _'),
  z
    .object({ value: ENV_VAR_VALUE.min(1), description: z.string().max(200).optional() })
    .strict()
    .nullable()
)
const McpServerNamesBody = z.array(
  z
    .string()
    .min(1)
    .refine((n) => n !== RESERVED_MCP_SERVER_NAME, { message: `"${RESERVED_MCP_SERVER_NAME}" is reserved` })
)
// A skills-source name: the org-unique reference key AND the prefix of the
// "<source>/<skill>" enable-ref, so it must be slash-free (a "/" would corrupt
// parseSkillRef) and free of whitespace/wildcards.
const SKILL_SOURCE_NAME = /^[A-Za-z0-9._-]+$/
const SkillSourceName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(SKILL_SOURCE_NAME, { message: 'name may contain only letters, digits, dot, underscore, or hyphen' })

// A skill name that becomes a `-s <name>` argument to the exact skills CLI.
// Match the daemon publisher's bundle grammar so every API-valid name remains
// installable instead of invalidating a later AgentSpec/reconcile.
const SkillFilterName = z.string().regex(/^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_])?$/, {
  message: 'skill name must be the canonical lowercase CLI name without a trailing dot or hyphen'
})

// A credential-free source string parsed by the bounded GitHub acquisition
// boundary. The CLI sees only the resulting local snapshot. Reject
// option-looking values before the source reaches either boundary.
//
// Also reject secret carriers. A skill source is org metadata: it travels inline on
// every referring AgentSpec and is shown next to the agents that install it (see
// shared-skills.md), so it must never hold a credential — a private repo needs a
// real grant, which this release does not have, and create already rejects a
// confirmed private repo. Two forms are refused:
//
//   - userinfo — `https://<token>@host/repo`, `https://user:pw@host/repo`. The
//     authority match is greedy so `user:p@ss@host` is caught by its LAST `@`. The
//     scp-like `git@github.com:owner/repo` form has no `://` and is unaffected;
//     `ssh://git@host/repo` names a ROLE, so colon-free userinfo stays allowed there.
//   - query/fragment — `?access_token=…`, `#…`. Acquisition has no use for either,
//     and both are places a token hides in plain sight.
const SkillSourceArg = z
  .string()
  .trim()
  .min(1)
  .max(MAX_GIT_REPO_LENGTH)
  .refine((s) => !s.startsWith('-'), { message: 'source must not start with "-"' })
  .refine((s) => !s.includes('?') && !s.includes('#'), {
    message: 'source must not carry a query or fragment; they can hide a credential'
  })
  .refine(
    (s) => {
      const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/]*)@/.exec(s)
      if (!m) return true
      return !s.toLowerCase().startsWith('http') && !m[1]!.includes(':')
    },
    { message: 'source must not embed credentials; use a public repository' }
  )
  .refine(
    (s) => {
      try {
        normalizeSkillSource(s)
        return true
      } catch {
        return false
      }
    },
    { message: 'source must be a bounded GitHub repository source or an HTTPS Git address' }
  )

const SkillSourceRef = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine((s) => !/[\0\r\n]/.test(s), { message: 'ref must be a single line' })

const SkillSourceSubDir = z
  .string()
  .trim()
  .min(1)
  .max(1_024)
  // A pasted path often ends in "/"; drop it instead of reading an empty final segment.
  .transform((s) => s.replace(/\/+$/, ''))
  .refine(
    (s) =>
      !s.startsWith('/') &&
      !s.includes('\\') &&
      !/[\0\r\n]/.test(s) &&
      s.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..'),
    { message: 'subDir must be a safe relative path' }
  )

// Enabled shared-skills (docs/designs/shared-skills.md): each entry is
// "<sourceName>/<skillName>", "<sourceName>/*" (the whole source), or a bare
// "<sourceName>". The source segment mirrors SkillSourceName; the skill segment
// uses the same installable SkillFilterName grammar.
const SkillEnableBody = z
  .array(
    z
      .string()
      .max(193)
      .regex(/^[A-Za-z0-9._-]+(\/([a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_])?|\*))?$/, {
        message: 'must be "<source>", "<source>/<canonical-lowercase-skill>", or "<source>/*"'
      })
  )
  .max(64)
  .refine((refs) => new Set(refs).size === refs.length, { message: 'skill enablement refs must be unique' })
const ManagedSkillEnableBody = z
  .array(z.string().uuid())
  .max(64)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'managed skill ids must be unique' })
// Memory backend selection (design: docs/designs/memory-evolution.md). External
// carries only a connection reference + product policy; credentials and plugin
// transport stay on the daemon-private connection data plane.
const MemoryConfigBody = AgentMemoryBinding
// The INPUT shape (memory-evolution.md §3.2.1/§6): `home` has no default here — absent means "keep the current home"
// on an edit and "resolve it" on create — and the CP-owned `homeMigration` is never accepted from a client. Reusing
// the wire binding would turn every console save from a Control-Plane-homed agent into a forbidden reverse change.
const ManagedMemoryConfigInput = ManagedMemoryBinding.omit({ home: true, homeMigration: true })
  .extend({ home: ManagedMemoryHome.optional() })
  .strict()
export const MemoryConfigInputBody = z.union([ManagedMemoryConfigInput, RuntimeMemoryBinding, ExternalMemoryBinding])
export type MemoryConfigInputBodyT = z.infer<typeof MemoryConfigInputBody>

// Console avatar (docs: the "Agent Avatar" picker), INPUT shape (create/update body).
// Only `runtime` and `glyph` are settable via a JSON body — the glyph color is
// validated `#rrggbb` here because it is inlined into SVG `fill=` at the icon
// endpoint. `image` is NOT accepted: an uploaded avatar is set exclusively by the
// icon upload route (it carries bytes), so a body can never assert `{kind:'image'}`.
export const AgentIconBody = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('runtime') }),
  z.object({ kind: z.literal('glyph'), glyph: z.enum(AGENT_ICON_GLYPHS), color: z.string().regex(HEX_COLOR_RE) })
])

// The OUTPUT shape a stored icon can take — adds `image` (an uploaded avatar whose
// bytes live in the object store; the display URL is the sibling DTO `iconUrl`).
export const AgentIconDto = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('runtime') }),
  z.object({ kind: z.literal('glyph'), glyph: z.enum(AGENT_ICON_GLYPHS), color: z.string().regex(HEX_COLOR_RE) }),
  z.object({ kind: z.literal('image') })
])

// The repository selector's evaluator (multi-repository-workspaces.md decision 15); the routes check it answers Choice.
const RepositorySelectorBody = AgentRepositorySelector.strict()
const CoordinatorFilterBody = AgentCoordinatorFilter.strict()

/** What an agent's new rooms and group DMs start at: Auto, Mention on Per thread, or Off. */
export const NewConversationMode = z.enum(['auto', 'mention', 'off'])

export const CreateAgentBody = z.object({
  name: AgentSlug,
  displayName: z.string().min(1).optional(),
  icon: AgentIconBody.optional(), // absent ⇒ the CP assigns a random glyph+color
  description: z.string().optional(),
  runtime: z.string().min(1),
  model: z.string().optional(),
  modelProvider: AgentModelProvider.optional(),
  reasoningEffort: z.string().min(1).optional(),
  outputMode: z.enum(['none', 'minimal', 'low', 'medium', 'high']).optional(), // platform output verbosity ('none' = session-only)
  showFooter: z.boolean().optional(), // attribution/session footer (absent ⇒ default true)
  showStatusBar: z.boolean().optional(), // persistent Slack session status row (absent ⇒ default false)
  fastMode: z.boolean().optional(), // runtime fast mode toggle
  permissionMode: z.string().min(1).optional(), // runtime permission/approval mode
  chatActions: ChatActions.optional(), // what people can do in chat; absent ⇒ 'approve'
  pause: z.boolean().optional(), // operational message-processing toggle (#288)
  introduceOnJoin: z.boolean().optional(), // #536: self-introduce to peers on a genuine channel join
  // Its knowledge suggestions are published without review (organization-knowledge.md §16.2); true is an owner's only.
  autoPublishKnowledge: z.boolean().optional(),
  newConversationMode: NewConversationMode.optional(), // what its new rooms and group DMs start at; absent ⇒ the platform default
  computerUse: AgentComputerSetting.optional(), // the managed computer mode (computer-use.md §4.1); access is set on each Computer
  // The strategy sessions run in (session-executors.md §5), checked against the placement's table; absent ⇒ host where it runs, else the first available sandbox.
  execution: ExecutorStrategyName.optional(),
  env: AgentEnvBody.optional(),
  secrets: AgentSecretsCreateBody.optional(), // write-only secret env vars (values never returned)
  // Names of daemon-configured MCP servers to attach at session/new; the daemon
  // resolves them to definitions locally. Absent/empty ⇒ none. The bridge name
  // is rejected here so a misconfiguration fails at the API, not as a daemon warn.
  mcpServers: McpServerNamesBody.optional(),
  skills: SkillEnableBody.optional(),
  managedSkills: ManagedSkillEnableBody.optional(),
  decisionIds: AgentDecisionIds.optional(),
  modelSelection: AgentModelSelection.optional(),
  coordinatorModel: CoordinatorModel.optional(), // the `auto` coordinator's model; absent ⇒ Default
  coordinatorDisabled: z.boolean().optional(), // true turns the coordinator off: no Auto, and its Auto rows run Single session
  coordinatorFilter: CoordinatorFilterBody.optional(), // the Decision provider and model that screen messages before the coordinator
  repositorySelector: RepositorySelectorBody.optional(),
  // Memory backend; absent ⇒ managed default. The CP resolves `home`: `control-plane` on a member set (`daemon` refused), else the given value or `daemon`.
  memory: MemoryConfigInputBody.optional(),
  // Placement at create. `set` uses `setId`; `daemon` (the default) uses `daemonId`. `pool` is
  // accepted API sugar for "the org-less set" and is resolved to it at the edge.
  placementKind: z.enum(['daemon', 'pool', 'set']).optional(),
  daemonId: z.string().optional(), // the owning daemon, if chosen at create
  setId: z.string().uuid().optional(), // the owning member set, for a `set` placement
  workspace: AgentWorkspaceInputBody.optional(), // absent ⇒ scratch; the cold editor can replace either mode later
  capabilities: z.array(z.string()).default([]),
  // Initial visibility (absent ⇒ 'org', visible to all members); `sharedWith` is
  // intersected with current org members in the route. Lets a create be restricted
  // in one call instead of create-then-share.
  visibility: ResourceVisibilityEnum.optional(),
  sharedWith: z.array(z.string()).optional(),
  chatAccess: AgentChatAccessEnum.optional(), // who it answers in chat; absent ⇒ 'conversation' (§14.11)
  chatOnly: AgentChatOnlyList.optional(), // absent ⇒ everyone on the list can edit (§14.12)
  orgAccess: AgentOrgAccessEnum.optional(), // absent ⇒ 'edit' (§14.12)
  // Initial agent-call policy (absent ⇒ the organization's default); `allowedCallerAgentIds` is
  // intersected with visible same-org peers in the route (same rule as the
  // dedicated call-policy PUT). Lets a create restrict callers in one request.
  callPolicy: AgentCallPolicyEnum.optional(),
  allowedCallerAgentIds: z.array(z.string().uuid()).optional(),
  // Outbound half of the same policy (absent ⇒ the organization's default), intersected the same way.
  outboundPolicy: AgentCallPolicyEnum.optional(),
  allowedTargetAgentIds: z.array(z.string().uuid()).optional()
})

/** `PATCH /agents/:id` — edit the spec; pushes `agent/upsert` if the daemon is connected.
 *  `name` (the slug) is IMMUTABLE — it is not accepted here; `.strict()` rejects it (and
 *  any other unknown field) with 400. Workspace conversion is a separate cold action. */
export const UpdateAgentBody = z
  .object({
    displayName: z.string().min(1).nullable().optional(),
    icon: AgentIconBody.nullable().optional(), // null clears back to the runtime-mark default
    description: z.string().nullable().optional(),
    runtime: z.string().min(1).optional(),
    capabilities: z.array(z.string()).optional(),
    model: z.string().nullable().optional(),
    modelProvider: AgentModelProvider.nullable().optional(),
    reasoningEffort: z.string().min(1).nullable().optional(),
    outputMode: z.enum(['none', 'minimal', 'low', 'medium', 'high']).nullable().optional(),
    showFooter: z.boolean().optional(),
    showStatusBar: z.boolean().optional(),
    fastMode: z.boolean().nullable().optional(),
    permissionMode: z.string().min(1).nullable().optional(),
    chatActions: ChatActions.optional(),
    pause: z.boolean().nullable().optional(), // operational toggle (#288); null clears
    introduceOnJoin: z.boolean().optional(), // #536: self-introduce to peers on a genuine channel join
    // Off→on is an owner's only (403 otherwise); anyone who may edit the agent may save it on or turn it off (§16.2).
    autoPublishKnowledge: z.boolean().optional(),
    // `selected` narrows what it reads to knowledgeEntryIds (§17); ids that name no entry of the organization are dropped.
    knowledgeScope: AgentKnowledgeScopeEnum.optional(),
    knowledgeEntryIds: z.array(z.string().uuid()).max(AGENT_KNOWLEDGE_ENTRIES_MAX).optional(),
    newConversationMode: NewConversationMode.nullable().optional(), // what new rooms start at; null restores the platform default
    computerUse: AgentComputerSetting.nullable().optional(), // the managed computer mode (computer-use.md §4.1); null clears
    // meeting-notetaker.md §8: replaced wholesale, null clears; `acknowledged` is the Control Plane's and ignored here.
    meetings: AgentMeetingsSetting.nullable().optional(),
    acknowledge: z.boolean().optional(), // confirms the one-time Meetings notice when this write first turns Meetings on
    execution: ExecutorStrategyName.optional(), // the strategy sessions run in, checked against the placement's table
    // Same-repository capability widening only. Workspace identity/conversion
    // stays on the dedicated cold action, and downgrades are deliberately not
    // exposed here because enabled review hooks may depend on write access.
    gitAccess: z.literal('write').optional(),
    agentDir: AgentDirPatchInput.optional(), // GitHub-only ACP cwd; null/root sentinel clears to repo root
    env: AgentEnvBody.nullable().optional(), // replaced wholesale; null clears
    // Merged key-by-key (NOT wholesale): string sets/replaces a secret, null deletes
    // it, an omitted key is left untouched — the client never holds existing values.
    secrets: AgentSecretsPatchBody.optional(),
    // Fetched by the agent's own shell at use time, never in its environment; a name may not repeat an env var or secret.
    liveSecrets: AgentLiveSecretsPatchBody.optional(),
    mcpServers: McpServerNamesBody.nullable().optional(), // replaced wholesale; null clears
    skills: SkillEnableBody.nullable().optional(), // enabled skills; replaced wholesale; null clears
    managedSkills: ManagedSkillEnableBody.nullable().optional(), // accepted managed-skill ids; null clears
    decisionIds: AgentDecisionIds.nullable().optional(),
    modelSelection: AgentModelSelection.nullable().optional(),
    coordinatorModel: CoordinatorModel.nullable().optional(), // null returns it to Default
    coordinatorDisabled: z.boolean().optional(), // true turns the coordinator off; false turns it back on
    coordinatorFilter: CoordinatorFilterBody.nullable().optional(), // null removes the filter
    repositorySelector: RepositorySelectorBody.nullable().optional(), // null clears
    // Memory backend; null clears to managed. `home` moves one way to `control-plane`; back only with `force`, never on a member set or in assistant mode.
    memory: MemoryConfigInputBody.nullable().optional(),
    // Assistant mode (assistant-mode.md §5.1), replaced wholesale; null clears. Turning it on runs admission and moves a `daemon` memory home to the CP.
    assistantMode: AssistantModePolicy.nullable().optional(),
    // Confirms the one destructive edit: returning a memory home from the Control Plane to the daemon keeps nothing.
    force: z.boolean().optional()
  })
  .strict()
  .refine((b) => Object.entries(b).some(([key, v]) => key !== 'force' && v !== undefined), {
    message: 'no fields to update'
  })

/** Explicit cold placement move. Kept separate from spec PATCH because it
 * drains one daemon, reprovisions another, and does not migrate local state.
 * `force` is the explicit disaster-recovery path for a source that cannot ACK
 * its detach; every target-side admission check still applies. */
export const SetAgentDaemonBody = z
  .object({
    // The placement TARGET. `daemon` names one machine through `daemonId`; `set` names a member
    // set through `setId` — whichever member holds the agent's duty serves it, so pinning one here
    // is exactly the dead-Pod pointer this replaced. `pool` stays accepted API sugar for "the
    // org-less set" (daemon-groups.md §4) and is resolved at the edge. Omitted ⇒ `daemon`, so an
    // existing client that sends only `daemonId` still means what it meant.
    placementKind: z.enum(['daemon', 'pool', 'set']).optional(),
    daemonId: z.string().uuid().optional(),
    setId: z.string().uuid().optional(),
    force: z.boolean().optional()
  })
  .strict()
  .refine((b) => (b.placementKind === 'set' ? b.setId !== undefined : b.setId === undefined), {
    message: 'setId is required for a set placement and must be omitted otherwise'
  })
  .refine(
    (b) =>
      b.placementKind === 'pool' || b.placementKind === 'set' ? b.daemonId === undefined : b.daemonId !== undefined,
    {
      message: 'daemonId is required for a daemon placement and must be omitted for a set placement'
    }
  )

/** Full desired workspace definition for the acknowledged cold edit path —
 *  the SAME shape agent creation takes (git-workspace-model.md §5). */
export const SetAgentWorkspaceBody = AgentWorkspaceInputBody

/** `GET /orgs/:orgId/git/resolve` answer (git-workspace-model.md §5): the same
 *  derivation the write paths run, for the authenticated caller — the picker's
 *  badges and branch defaults come from it, so picking cannot disagree with the
 *  write path about what a pick means. Never consulted to display a stored workspace. */
export const GitResolveDto = z.object({
  /** Who would vouch for this address if written now; 'anonymous' ⇒ read-only clone. */
  provider: z.enum(['github', 'gitlab', 'gitea', 'azure-devops', 'anonymous']),
  /** Canonical cloneable address the write would persist. */
  gitRepo: z.string(),
  /** The acting caller's access ceiling on this target. */
  access: z.enum(['read', 'write']),
  defaultBranch: z.string().optional(),
  /** For an anonymous outcome: which managed host the target sits on ('other' ⇒ none of them). */
  host: z.enum(['github', 'gitlab', 'gitea', 'azure-devops', 'other']).optional()
})
export type GitResolveDtoT = z.infer<typeof GitResolveDto>

export const AgentDto = z.object({
  id: z.string(),
  orgId: z.string(),
  name: z.string(),
  displayName: z.string().nullable(),
  /** True for a built-in preset agent (preset-agents.md §3): the console shows a
   *  "builtin" label and the CP refuses to delete it. */
  builtin: z.boolean(),
  icon: AgentIconDto.nullable(), // console avatar; null ⇒ legacy default (runtime mark)
  // Resolved absolute URL for an uploaded `image` icon (object-store public URL,
  // cache-busted). Null for glyph/runtime (the console renders those locally) and
  // when no object store is configured. Distinct from the daemon-facing AgentSpec.iconUrl.
  iconUrl: z.string().nullable(),
  description: z.string().nullable(),
  /** Null ⇒ deferred exec config (an unplaced preset, preset-agents.md §3.2):
   *  the console renders "—" and choosing a runtime happens at placement. */
  runtime: z.string().nullable(),
  model: z.string().nullable(),
  modelProvider: AgentModelProvider.nullable().optional(),
  reasoningEffort: z.string().nullable(),
  outputMode: z.string().nullable(),
  showFooter: z.boolean(),
  showStatusBar: z.boolean(),
  fastMode: z.boolean().nullable(), // null ⇒ never set (runtime default)
  permissionMode: z.string().nullable(), // null ⇒ never set (runtime default)
  chatActions: ChatActions,
  pause: z.boolean().nullable(), // null ⇒ not paused (#288)
  // The agent's OWN variables. Unchanged meaning: a row here may be inactive while
  // a same-key organization entry is assigned (the console marks it "Overridden by
  // Organization"), and becomes effective again when that assignment goes away.
  env: z.record(z.string(), z.string()),
  // Names of the agent's write-only secret env vars, sorted. Values are NEVER
  // returned — set/replace them via the PATCH `secrets` body; the console masks them.
  secretKeys: z.array(z.string()),
  // The agent's live secrets by name and description, on a single agent's read and edit; values are NEVER returned.
  liveSecrets: z.array(z.object({ name: z.string(), description: z.string().nullable() })).optional(),
  // ── organization-owned rows assigned to THIS agent (design §6/§8.2) ──
  // Read-only here: the agent editor cannot change an organization entry or its
  // audience. Scoped per agent, so viewing agent A reveals nothing about entries
  // assigned only to agent B. Organization variable VALUES are ordinary
  // configuration and visible; organization secrets contribute key names only.
  organizationVariables: z.array(z.object({ key: z.string(), value: z.string() })),
  organizationSecretKeys: z.array(z.string()),
  mcpServers: z.array(z.string()), // enabled daemon-configured MCP server names ([] ⇒ none)
  skills: z.array(z.string()), // enabled shared-skills "<source>/<skill>" / "<source>/*" ([] ⇒ none)
  managedSkills: z.array(z.string().uuid()), // explicitly enabled accepted managed-skill ids
  decisionIds: AgentDecisionIds,
  modelSelection: AgentModelSelection.nullable(),
  coordinatorModel: CoordinatorModel.nullable(), // null ⇒ Default, a small model of the runtime (auto-session-mode.md §5.4)
  coordinatorDisabled: z.boolean(), // the coordinator is off: Auto is refused and Auto rows run Single session (§3.6)
  coordinatorFilter: AgentCoordinatorFilter.nullable(), // screens messages before the coordinator (§4.7); null ⇒ none
  repositorySelector: AgentRepositorySelector.nullable(), // the repository selector's evaluator; null ⇒ none
  // Memory backend (null ⇒ managed default). A managed binding carries its resolved `home` and, while a
  // `daemon` → `control-plane` copy is under way, the read-only `homeMigration: 'pending'`.
  memory: MemoryConfigBody.nullable(),
  assistantMode: AssistantModePolicy.nullable(), // null ⇒ never configured, off
  status: z.string(),
  // What the placement NAMES. `set` carries a null `daemonId` on purpose: no member id is
  // durable, so the console must read readiness from `placementReady` rather than from a machine.
  placementKind: z.enum(['daemon', 'set']),
  daemonId: z.string().nullable(),
  daemonName: z.string().nullable(), // display-only placement metadata; does not grant daemon access
  setId: z.string().nullable(), // the `set`-kind ref; null for a `daemon` placement
  /** Can a session start right now? For a `daemon` placement that is its daemon's liveness; for a
   *  `set` placement it is "some live member could serve this", which is the question the console
   *  was answering with a dead Pod's id (#987). */
  placementReady: z.boolean(),
  // Can a new Webchat with this agent attach over AHP right now? The console uses AHP only where every participant can.
  ahpWebchat: z.boolean().optional(),
  // A group agent's confirmed duty holder: the member its next turn reaches, so a session recorded there can resume. Absent for a daemon or pool placement.
  holderDaemonId: z.string().nullable().optional(),
  workspace: AgentWorkspaceBody,
  /** Rename-proof numeric identity of the GitHub workspace repository. Null
   * for scratch/anonymous or legacy rows that have not been repaired yet. */
  workspaceRepoId: z.string().nullable(),
  capabilities: z.array(z.string()),
  createdAt: z.string(), // ISO-8601
  createdBy: z.string().nullable(), // creator's userId (web resolves to a name / "You"); null for daemon/CLI-created
  lastModifiedAt: z.string(), // ISO-8601; last human edit, defaults to createdAt
  lastModifiedBy: z.string().nullable(), // editor's userId (web resolves to a name / "You"); null for daemon/CLI-created
  // ── visibility / sharing (docs/designs/resource-visibility.md) ──
  visibility: ResourceVisibilityEnum,
  sharedWith: z.array(z.string()), // explicit app_user.id audience; owners also have access
  chatAccess: AgentChatAccessEnum,
  chatOnly: AgentChatOnlyList,
  orgAccess: AgentOrgAccessEnum,
  canEdit: z.boolean(), // visible + non-viewer + an edit role (§14.12); gates non-sharing edits
  canManageSharing: z.boolean(), // visible + non-viewer; gates sharing
  callPolicy: AgentCallPolicyEnum, // which peer agents may call this agent as a sub-agent
  allowedCallerAgentIds: z.array(z.string()), // agent.id set, meaningful when callPolicy='selected'
  outboundPolicy: AgentCallPolicyEnum, // which peer agents this agent may discover/call
  allowedTargetAgentIds: z.array(z.string()), // agent.id set, meaningful when outboundPolicy='selected'
  introduceOnJoin: z.boolean(), // #536: self-introduce to peers on a genuine channel join
  autoPublishKnowledge: z.boolean(), // its knowledge suggestions are published without review (organization-knowledge.md §16.2)
  knowledgeScope: AgentKnowledgeScopeEnum, // 'selected' ⇒ it reads only knowledgeEntryIds, besides the entries naming it (§17)
  knowledgeEntryIds: z.array(z.string()), // entry ids chosen for it; kept but not read under 'all'
  /** What a new room or group DM of its installs starts at; null ⇒ the platform default (Auto where the daemon reads it, else Mention). Existing conversations and DMs keep theirs. */
  newConversationMode: NewConversationMode.nullable(),
  githubAppId: z.string().nullable(), // the agent's dedicated GitHub App; null ⇒ the deployment App
  computerUse: AgentComputerUse.nullable(), // derived (computer-use.md §4.1): the Computers granting it and its managed mode; null ⇒ none
  meetings: AgentMeetingsSetting.nullable().optional(), // meeting-notetaker.md §8: null ⇒ never set; absent while the deployment's switch is off
  // The strategy sessions run in (session-executors.md §5).
  execution: ExecutorStrategyName,
  // What the placement offers `execution`: its daemon's table, or for a group what one ready member offers; only `host` for an unplaced agent.
  strategies: StrategyTableDto,
  // Distinct kinds of ENABLED inbound triggers on this agent — one mark per kind in the
  // list's integrations cell, without an org-wide hook list existing anywhere.
  hookKinds: z.array(z.enum(HOOK_KINDS)),
  // The chat APIs the agent accepts calls on — one API mark in the list's integrations cell.
  apiProtocols: z.array(AgentApiProtocol)
})
export const AgentListDto = z.array(AgentDto)

/** Whether the agent may switch assistant mode on as it stands, and every reason it may not. */
export const AssistantModeAdmissionDto = AssistantModeAdmission

/** The member an assistant-mode agent asks when no person is behind the work; null when no member may edit it. */
export const AssistantResponsibleUserDto = z.object({ userId: z.string().nullable() })

/** Live, daemon-owned approval queue exposed only to editors of the Agent. */
/** A request as the console reads it: a join confirmation's askers decide who may answer, and never leave the Control Plane. */
export const AgentPermissionRequestDto = AgentPermissionRequestRecord.omit({ joinAskers: true })
export const AgentPermissionRequestPageDto = z.object({ requests: z.array(AgentPermissionRequestDto) })

/** A daemon's request without the join askers the console never sees. */
export function toPermissionRequestDto(
  request: z.infer<typeof AgentPermissionRequestRecord>
): z.infer<typeof AgentPermissionRequestDto> {
  const { joinAskers: _askers, ...dto } = request
  return dto
}
export const AgentPermissionDecisionBody = z
  .object({ decision: z.enum(['allow', 'deny']), optionId: AgentPermissionDecision.shape.optionId })
  .strict()

/** Agent-create response; includes a daemon `connect` block when `?connect=true`. */
export const AgentCreatedDto = AgentDto.extend({
  connect: DaemonConnectDto.optional()
})

// ── bots + integrations ─────────────────────────────────────────────────────
/** The `POST /integrations` create body is COMPOSED from the platform registry
 *  (§9) rather than declared here — see `dto/create-integration-body.ts`
 *  (`buildCreateIntegrationBody`), which the create route folds from
 *  `deps.platforms` at container-build time. */

/** `POST /integrations/telegram/check` — preflight a pasted BotFather token
 * without storing it. */
export const TelegramBotCheckBody = z.object({ botToken: z.string().min(1) }).strict()
export const TelegramBotCheckDto = z.object({
  status: z.enum(['ready', 'privacy_enabled', 'invalid', 'unreachable'])
})

/** One conversation the integration's bot is in + how it activates there.
 *  `off` = conversation gating (resource-visibility.md §14): the agent does not
 *  activate there — the default for every conversation of a restricted agent.
 *  `kind: 'im'` rows are DM conversations and `kind: 'mpim'` rows are Slack group
 *  DMs. Both are observed rather than enumerated, for every agent visibility. */
export const IntegrationChannelDto = z.object({
  channelId: z.string(),
  name: z.string().nullable(), // "#deploys" without the hash (or DM counterpart); null if lookup failed
  /** Enclosing space (Discord server) — one bot spans several servers, each with its
   *  own "#general". `spaceId` is the identity the console groups on (two servers may
   *  share a name); `space` is the label. Null on single-container platforms, on DMs,
   *  and until resolved. */
  spaceId: z.string().nullable(),
  space: z.string().nullable(),
  /** The conversation's own display glyph and tint, where the platform gives it one — a Linear
   *  team's icon (a provider icon name such as "Feather", or an emoji) and hex color. The
   *  console draws a colored mark from the pair; null on every platform without the notion. */
  icon: z.string().nullable(),
  color: z.string().nullable(),
  /** The conversation's short platform handle and the page it opens there — a Linear team's
   *  key, printed after the name, and the team URL the name links to. Null elsewhere. */
  key: z.string().nullable(),
  url: z.string().nullable(),
  isPrivate: z.boolean(),
  isCodeSession: z.boolean(),
  kind: z.enum(['channel', 'im', 'mpim']),
  trigger: z.enum(['off', 'mention', 'any', 'decision']),
  /** The By decision consumer (a gate, or the bot's shared router); present exactly when `trigger` is 'decision'. */
  decisionBinding: ChannelDecisionBinding.nullable(),
  /** The effective By decision consumer and its deployment readiness; null for any other trigger. */
  decision: z
    .object({
      consumer: z.enum(['gate', 'shared_bot_routing']).optional(),
      id: z.string(),
      name: z.string().nullable(), // null when the caller cannot view the Decision
      enabled: z.boolean(),
      disabledReason: z.enum(['needs_review', 'access_revoked', 'paused']).optional(),
      readiness: z.object({
        status: z.enum(['ready', 'pending_sync', 'needs_review', 'daemon_offline', 'unsupported']),
        reason: z.string().optional()
      })
    })
    .nullable(),
  /** Which session a message here joins: one per thread, the conversation's one session, or the coordinator's pick (auto-session-mode.md). */
  sessionMode: ChannelSessionMode,
  /** Bot sender ids whose posts activate no agent here; every other bot's reach an Any-message agent. */
  blockedBotSenders: z.array(z.string()),
  /** Effective per-conversation owner for a shared bot (§10.1); null before convergence
   *  or when ownership does not apply. */
  agentId: z.string().nullable(),
  /** Why the platform detected this place as external (assistant-mode.md §5.3); null when it detected nothing. */
  externalReason: PlaceExternalReason.nullable()
})

/** Console view of an integration — metadata only, NEVER the tokens. */
export const IntegrationDto = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  agentId: z.string(),
  botId: z.string(),
  status: z.string(),
  region: FeishuRegion.optional(), // feishu integrations only: 'feishu' | 'lark' gateway
  createdAt: z.string(), // ISO-8601
  channels: z.array(IntegrationChannelDto),
  disconnected: z
    .boolean()
    .optional()
    .describe('A live daemon reports that this integration cannot receive messages: its inbound connection is down.')
})
export const IntegrationListDto = z.array(IntegrationDto)

// ── MCP providers (centralized-tool-management.md §4-§7) ─────────────────────
/** One upstream auth header the CP injects on the relay's outbound call. The VALUE
 *  is a secret (apikey etc.) — it goes in on create/update and NEVER comes back
 *  (the DTO exposes only the header names).
 *
 *  The `x-oomol-connector-*` names are RESERVED: they mark an open_connector binding at
 *  the relay (which selects the synthesized-MCP + open-connector-egress path from headers
 *  alone), so a `custom` provider must not be able to carry them — otherwise it could
 *  impersonate an open_connector binding and reach that path with an attacker-chosen
 *  service/profile. The connectors route sets them server-side; this edge rejects them. */
const McpHeaderBody = z.object({
  name: z
    .string()
    .min(1)
    .max(256)
    .refine((n) => !/^x-oomol-connector-/i.test(n), { message: 'header name "x-oomol-connector-*" is reserved' }),
  value: z.string().min(1)
})

/** `POST /mcp-providers` — register an org-level upstream MCP server. v1 accepts
 *  `transport:'http'` and `visibility:'org'` only (the route 400s anything else);
 *  the `url` passes a static SSRF gate. Header values go in, never come back. */
export const CreateMcpProviderBody = z
  .object({
    // Reject the reserved bridge name here too (symmetry with the agent enable-list),
    // so a provider that could never be enabled/pushed can't be created either.
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine((n) => n !== RESERVED_MCP_SERVER_NAME, { message: `"${RESERVED_MCP_SERVER_NAME}" is reserved` }),
    url: z.string().min(1),
    transport: z.enum(['http', 'sse']).optional(), // v1: http only (route rejects sse)
    // MCP Apps (webchat-mcp-apps.md §4): host this provider on the DAEMON rather than attaching it
    // to the runtime, so its `ui://` interfaces render in webchat. Absent ⇒ false, which is what
    // every provider was before the flag existed.
    ui: z.boolean().optional(),
    // Initial console visibility (absent ⇒ 'org', visible to all members); `sharedWith`
    // is intersected with current org members and only meaningful when 'restricted'.
    visibility: ResourceVisibilityEnum.optional(),
    sharedWith: z.array(z.string()).optional(),
    // `oauth2` defers the credential to the authorization funnel: the row is created with
    // no upstream credential at all and only becomes callable once a grant lands, so
    // `headers` must be empty for it (the route 400s otherwise).
    auth: z.enum(['headers', 'oauth2']).optional(),
    headers: z.array(McpHeaderBody).max(50).default([])
  })
  .strict()

/** `PATCH /mcp-providers/:id` — edit url / upstream headers. At least one field.
 *  `headers` REPLACES the stored set wholesale. Name, transport, and visibility are
 *  immutable through this surface: agents bind a provider by NAME and there is no
 *  atomic rename (it would orphan every agent's stored selection + the pushed daemon
 *  def), so v1 fixes the name at create — recreate under a new name to change it. */
export const UpdateMcpProviderBody = z
  .object({
    url: z.string().min(1).optional(),
    headers: z.array(McpHeaderBody).max(50).optional(),
    // Re-homes the provider: hosted by the daemon rather than attached to the runtime. Also renames
    // its tools (`<server>__<tool>`), which is why it is set deliberately and never inferred.
    ui: z.boolean().optional()
  })
  .strict()
  .refine((b) => b.url !== undefined || b.headers !== undefined || b.ui !== undefined, {
    message: 'no fields to update'
  })

/** Console view of an MCP provider — metadata + the upstream header NAMES only.
 *  NEVER the header values and NEVER the grant key. */
export const McpProviderDto = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string(), // 'custom' | 'open_connector'
  transport: z.string(),
  url: z.string(),
  // Open-connector service slug (e.g. "stripe") for kind='open_connector' — the
  // non-secret binding marker, surfaced so the console can show the provider's icon.
  service: z.string().optional(),
  // The server's own `serverInfo.icons` icon, served from the icon store (mcp-tool-permissions.md §4.1).
  iconUrl: z.string().optional(),
  connectorStatus: z.enum(['connected', 'reauth_required', 'pending', 'unknown']).optional(),
  visibility: z.string(), // 'org' | 'restricted'
  sharedWith: z.array(z.string()), // explicit app_user.id audience; owners also have access
  // MCP Apps (webchat-mcp-apps.md §4): the owning daemon hosts this provider itself so it can
  // render the server's `ui://` interfaces in webchat. Explicit rather than probed — see the
  // wire field's own note; flipping it also renames the provider's tools.
  ui: z.boolean(),
  createdBy: z.string().nullable(), // immutable creator audit; null when unknown
  canEdit: z.boolean(), // visible + non-viewer; gates non-sharing edits
  canManageSharing: z.boolean(), // whether THIS caller may change the provider's sharing
  headerNames: z.array(z.string()), // upstream auth header keys; values are secret and never returned
  auth: z.string(), // 'headers' | 'oauth2'
  // Present only for auth='oauth2'. Non-secret state the console needs to explain the
  // provider: NEVER the tokens, and never the client secret.
  oauth: z
    .object({
      status: z.string(), // 'pending' | 'connected' | 'reauth_required'
      issuer: z.string(),
      scopes: z.array(z.string()),
      clientSource: z.string(), // 'preregistered' | 'metadata_document' | 'dynamic'
      expiresAt: z.string().nullable() // ISO-8601 access-token expiry, when advertised
    })
    .optional(),
  createdAt: z.string() // ISO-8601
})
export const McpProviderListDto = z.array(McpProviderDto)
export type McpProviderDtoT = z.infer<typeof McpProviderDto>

/** `POST /mcp-providers` response — the provider plus its freshly-minted grant key,
 *  returned EXACTLY ONCE (like a personal API key). Never retrievable on later reads. */
export const McpProviderCreatedDto = McpProviderDto.extend({
  grantKey: z.string()
})

/** One per-tool decision (mcp-tool-permissions.md §3.2). */
const McpToolDecisionEnum = z.enum(['allow', 'approval', 'ask', 'block'])
const McpToolGroupsBody = z.object({
  readOnly: McpToolDecisionEnum,
  write: McpToolDecisionEnum,
  other: McpToolDecisionEnum
})

/** `PUT /agents/:agentId/mcp-tool-policies/:providerId` — a decision per group plus per-tool overrides; the CP expands the table on save. */
export const SaveAgentMcpToolPolicyBody = z
  .object({
    groups: McpToolGroupsBody,
    overrides: z
      .record(z.string().min(1).max(256), McpToolDecisionEnum)
      .default({})
      .refine((overrides) => Object.keys(overrides).length <= 1000, { message: 'at most 1000 overrides' })
  })
  .strict()

/** One agent's policy for one provider: the saved decisions, the expanded table, and drift against the current catalog. */
export const AgentMcpToolPolicyDto = z.object({
  providerId: z.string(),
  providerName: z.string(),
  groups: McpToolGroupsBody,
  overrides: z.record(z.string(), McpToolDecisionEnum),
  allowTools: z.array(z.string()),
  approvalTools: z.array(z.string()),
  askTools: z.array(z.string()),
  catalogFetchedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  updatedAt: z.string(),
  // Null without a catalog snapshot; otherwise what a re-save would change, never applied by itself (§5.3).
  drift: z
    .object({ newTools: z.array(z.string()), changedTools: z.array(z.string()), missingTools: z.array(z.string()) })
    .nullable()
})

const McpToolGroupEnum = z.enum(['readOnly', 'write', 'other'])

/** A provider's catalog snapshot (§4): each tool with the group a policy sorts it into, per-group counts, and the last failure. */
export const McpToolCatalogDto = z.object({
  tools: z.array(McpCatalogTool.extend({ group: McpToolGroupEnum })),
  // Null until a fetch succeeds; a later failure keeps the previous tools and this time.
  fetchedAt: z.string().nullable(),
  // A closed code: the relay's (`unreachable`, `timeout`, …) or the CP's `relay_unavailable` / `relay_timeout`.
  failure: z.string().nullable(),
  groups: z.object({
    readOnly: z.number().int().nonnegative(),
    write: z.number().int().nonnegative(),
    other: z.number().int().nonnegative()
  })
})

/** Every policy of an agent, plus the peers that cannot enforce one yet (§8). */
export const AgentMcpToolPoliciesDto = z.object({
  policies: z.array(AgentMcpToolPolicyDto),
  compatibility: z.object({
    // Daemons serving the agent without agent definitions: a restricted provider is not attached there.
    daemonsWithoutAgentDefinitions: z.array(z.string()),
    // Connected relays without tool policies: a restricted agent's calls through them are refused.
    relaysWithoutToolPolicies: z.number().int().nonnegative(),
    // Daemons serving the agent without approvals: approval-gated tools are refused there.
    daemonsWithoutApprovals: z.array(z.string()),
    // Connected relays without approvals: approval-gated calls through them are refused.
    relaysWithoutApprovals: z.number().int().nonnegative()
  })
})

/** `POST /mcp-providers/:id/oauth/start` — begin the authorization funnel. Supplying a
 *  `clientId` selects pre-registration over dynamic registration for this provider. */
export const StartMcpProviderOauthBody = z
  .object({
    returnPath: z.string().max(512).optional(),
    clientId: z.string().min(1).max(512).optional(),
    clientSecret: z.string().min(1).max(2048).optional()
  })
  .strict()

/** The URL the console opens in a popup. The funnel continues on the CP's public origin. */
export const McpProviderOauthStartDto = z.object({ url: z.string() })

// ── shared-skills sources (docs/designs/shared-skills.md) ────────────────────

/** A GitHub repository's numeric id as a decimal string (BigInt on the wire).
 *  Must be a positive integer within signed 64-bit range: GitHub ids are stored
 *  as PostgreSQL BIGINT, so reject 0, negatives, non-numeric input, and values
 *  above 2^63-1 that a row could never hold. */
const MAX_BIGINT = 9223372036854775807n
const GithubRepoId = z
  .string()
  .regex(/^[1-9]\d*$/, 'githubRepoId must be a positive integer')
  // zod runs refinements even after the regex fails, so guard the BigInt parse:
  // a non-numeric value would otherwise throw out of safeParse.
  .refine((value) => {
    try {
      return BigInt(value) <= MAX_BIGINT
    } catch {
      return false
    }
  }, 'githubRepoId exceeds the maximum repository id')

/** `POST /skill-sources` — register an org-level public GitHub skill source.
 *  `source` is a bounded acquisition input (owner/repo | canonical GitHub URL |
 *  tree/<ref>/<subdir>); the CLI receives only a local snapshot. `skills` empty
 *  ⇒ install every skill the source exposes. */
export const CreateSkillSourceBody = z
  .object({
    name: SkillSourceName,
    source: SkillSourceArg,
    // Exact decimal identity (BigInt on the wire). Optional because the route
    // resolves it from `source`; supplying it only overrides that lookup.
    githubRepoId: GithubRepoId.optional(),
    ref: SkillSourceRef.optional(),
    subDir: SkillSourceSubDir.optional(),
    skills: z
      .array(SkillFilterName)
      .max(64)
      .refine((skills) => new Set(skills).size === skills.length, { message: 'skill filters must be unique' })
      .default([]),
    visibility: ResourceVisibilityEnum.optional(),
    sharedWith: z.array(z.string()).optional()
  })
  .strict()

/** `PATCH /skill-sources/:id` — edit source/ref/subDir/skill filter. At least one
 *  field. `skills` REPLACES the stored filter wholesale. Name is immutable (agents
 *  bind by name); recreate under a new name to rename. */
export const UpdateSkillSourceBody = z
  .object({
    source: SkillSourceArg.optional(),
    // `null` parses so the route can answer it with a 400 rather than a schema
    // error: clearing the identity is exactly the non-installable state.
    githubRepoId: GithubRepoId.nullable().optional(),
    ref: SkillSourceRef.nullable().optional(),
    subDir: SkillSourceSubDir.nullable().optional(),
    skills: z
      .array(SkillFilterName)
      .max(64)
      .refine((skills) => new Set(skills).size === skills.length, { message: 'skill filters must be unique' })
      .optional()
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'no fields to update' })

/** `POST /skill-sources/preview` — best-effort scan for the import dialog: a GitHub installation + repo, or a `source` address (GitLab is scanned, any other host is never contacted). */
export const PreviewSkillSourceBody = z.union([
  z
    .object({
      installationId: z.string(),
      owner: z.string().min(1),
      repo: z.string().min(1),
      ref: z.string().optional()
    })
    .strict(),
  // An HTTPS address (source-cache.md §11): scanned through the GitLab API on the deployment's instance, never read elsewhere.
  z.object({ source: SkillSourceArg, ref: SkillSourceRef.optional(), subDir: SkillSourceSubDir.optional() }).strict()
])

export const SkillSourcePreviewDto = z.object({
  // False when the CP did not read the repository (another host, or a failed GitLab scan): the lists are then empty and the client offers whole-source enablement or a typed skill filter.
  resolvable: z.boolean(),
  branches: z.array(z.string()),
  tags: z.array(z.string()),
  skills: z.array(z.object({ name: z.string(), dirPath: z.string() }))
})

/** `GET /skill-sources/registry/search` — public skills.sh index lookup for the
 *  "Install from skills.sh" flow. Discovery only: nothing is persisted, and the
 *  caller still POSTs a normal source create with the hit it picked. */
export const SkillRegistrySearchQuery = z.object({
  q: z.string().trim().min(1).max(120),
  /** Narrow to one GitHub owner (the index's own `--owner` filter). */
  owner: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, { message: 'owner must be a valid GitHub owner' })
    .optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10)
})

/** `reachable:false` (with an empty list) means the index could not be read —
 *  distinct from "searched fine, matched nothing", so the UI can say which. */
export const SkillRegistrySearchDto = z.object({
  reachable: z.boolean(),
  skills: z.array(
    z.object({
      id: z.string(), // registry slug `<owner>/<repo>/<skill>` (the skills.sh page)
      name: z.string(), // skill dir name — becomes the source's one-entry `skills` filter
      source: z.string(), // `owner/repo` — becomes the source string
      installs: z.number().nullable()
    })
  )
})

/** `GET /skill-sources/:id/skills` — the source's discovered SKILL.md manifest for
 *  the agent editor's per-skill picker. Best-effort: `resolvable:false` (empty
 *  skills) when the source isn't a scannable GitHub repo or no installation covers
 *  it, so the UI falls back to whole-source enablement. */
export const SkillSourceSkillsDto = z.object({
  resolvable: z.boolean(),
  skills: z.array(z.object({ name: z.string(), dirPath: z.string() }))
})

/** Console view of a skills source — pure metadata (nothing secret). */
export const SkillSourceDto = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  githubRepoId: z.string().nullable(), // BigInt rendered as string
  ref: z.string().nullable(),
  subDir: z.string().nullable(),
  skills: z.array(z.string()), // the source's own skill filter ([] ⇒ all)
  private: z.boolean(), // repo was private at bind time ⇒ acquired through the org GitHub App
  // Who vouches for the source: a provider-qualified repository/project id; null ⇒ anonymous.
  credential: z.object({ provider: z.enum(['github', 'gitlab']), repoId: z.string() }).nullable(),
  visibility: z.string(), // 'org' | 'restricted'
  sharedWith: z.array(z.string()),
  createdBy: z.string().nullable(),
  canEdit: z.boolean(),
  canManageSharing: z.boolean(),
  createdAt: z.string() // ISO-8601
})
export const SkillSourceListDto = z.array(SkillSourceDto)
export type SkillSourceDtoT = z.infer<typeof SkillSourceDto>

/** `GET /agents/:id/skill-sources` — the registry rows this agent's enable-list
 *  actually references, resolved for anyone who can view the AGENT rather than the
 *  source. A current-valid bound definition rides inline on AgentSpec regardless
 *  of source visibility, so a source restricted away from the caller still
 *  resolves here — otherwise the console can only show a bare name. A historical
 *  unbound/invalid row may still be shown for repair even though strict projection
 *  omits it. Slimmer than {@link SkillSourceDto}: no visibility/share fields, since
 *  seeing an agent does not entitle the caller to the source's own share set. */
export const AgentSkillSourceDto = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  ref: z.string().nullable(),
  subDir: z.string().nullable(),
  skills: z.array(z.string()), // the source's own skill filter ([] ⇒ all)
  private: z.boolean(),
  // Which code host's credential acquires it; null ⇒ anonymous (the console marks an anonymous off-GitHub source "trusted by URL").
  credential: z.object({ provider: z.enum(['github', 'gitlab']) }).nullable()
})
export const AgentSkillSourceListDto = z.array(AgentSkillSourceDto)

/** `GET /agents/:id/skill-source-status` — each enabled Source's latest install failure as its daemon reported it (source-cache.md §11). */
export const AgentSkillSourceStatusDto = z.object({
  sources: z.array(
    z.object({
      name: z.string(),
      code: SkillSourceFailureCode,
      reportedAt: z.string() // ISO-8601, the Control Plane's receipt time
    })
  )
})

// ── organization environment: variables & secrets ──────────────────────────
// docs/designs/organization-secrets-and-variables.md §6. Owner-only registry.
// Secret VALUES are write-only: they are accepted on create/replace and never
// appear in a response, log, audit payload, or error.

export const OrganizationEnvironmentKindDto = z.enum(['variable', 'secret'])
export const OrganizationEnvironmentAudienceDto = z.enum(['all', 'selected'])

/**
 * Cap on the INITIAL selection a create request may carry. Bindings are edited
 * incrementally through the per-agent endpoints afterwards (§6), so this only
 * bounds one request body; it is not a limit on how many agents an entry reaches.
 */
const MAX_ENVIRONMENT_INITIAL_AGENTS = 256

/** The metadata-only list row. No secret value, ever. */
export const OrganizationEnvironmentEntryDto = z.object({
  id: z.string().uuid(),
  key: z.string(),
  kind: OrganizationEnvironmentKindDto,
  /** Present only for variables — ordinary configuration, readable by owners. */
  variableValue: z.string().optional(),
  /** Present only for secrets: whether material is stored. NEVER the value. */
  secretConfigured: z.boolean().optional(),
  audience: OrganizationEnvironmentAudienceDto,
  /**
   * Explicit bindings whose agents the CALLER can view. Bindings to other
   * restricted agents are neither returned nor removed when the owner edits this
   * selection, and their existence is not disclosed either way (§4).
   */
  visibleAgentIds: z.array(z.string().uuid()),
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export const OrganizationEnvironmentListDto = z.array(OrganizationEnvironmentEntryDto)
export type OrganizationEnvironmentEntryDtoT = z.infer<typeof OrganizationEnvironmentEntryDto>

export const CreateOrganizationEnvironmentEntryBody = z.object({
  key: ENV_VAR_NAME,
  kind: OrganizationEnvironmentKindDto,
  // Empty strings keep the same validity semantics as existing agent variables
  // and secrets, so no `.min(1)` here.
  value: ENV_VAR_VALUE,
  audience: OrganizationEnvironmentAudienceDto,
  /** Initial `resource.edit`-authorized selection; `selected` audience only.
   *  Larger selections are built up through the idempotent per-agent endpoints. */
  agentIds: z.array(z.string().uuid()).max(512).optional()
})

export const UpdateOrganizationEnvironmentEntryBody = z.object({
  /** Editor-conflict fence: a competing edit returns 409 rather than losing a
   *  secret rotation or an audience change. */
  expectedVersion: z.number().int().positive(),
  /** Replacement value. Omitted ⇒ unchanged (an empty secret field in the
   *  Console's "Replace value" flow keeps the current secret). */
  value: ENV_VAR_VALUE.optional(),
  audience: OrganizationEnvironmentAudienceDto.optional()
})
// `key` and `kind` are deliberately absent: both are immutable, so renaming or
// converting an entry is an explicit delete-and-create (§3.1).

export const OrganizationEnvironmentEntryParam = z.object({ entryId: z.string().uuid() })
export const OrganizationEnvironmentAgentParam = z.object({
  entryId: z.string().uuid(),
  agentId: z.string().uuid()
})

// ── organization Knowledge + managed Agent Skills ─────────────────────────

export const OrganizationArtifactSourceDto = z.enum(['manual', 'dream', 'agent', 'migration', 'promotion'])
export const OrganizationKnowledgePublicationDto = z.enum(['manual', 'reviewed', 'automatic', 'unknown'])
export const OrganizationKnowledgeKindDto = z
  .enum(['entry', 'organization', 'channels', 'people', 'topic'])
  .describe(
    '`entry` is an ordinary entry; `organization`, `channels` and `people` are the organization record (About, Channels, People); `topic` is a Handbook topic page.'
  )
export const OrganizationKnowledgeVisibilityDto = z
  .enum(['all', 'selected'])
  .describe('Which agents read the entry: every agent of the organization, or the agents in `readers`.')
export const OrganizationKnowledgeWriterKindDto = z.enum(['research', 'getting-to-know', 'conversation', 'person'])

export const OrganizationKnowledgeDto = z.object({
  id: z.string().uuid(),
  title: z.string(),
  content: z.string(),
  summary: z.string().nullable(),
  tags: z.array(z.string()),
  currentRevision: z.number().int().positive(),
  digest: z.string(),
  source: OrganizationArtifactSourceDto,
  writerKind: OrganizationKnowledgeWriterKindDto.nullable(),
  sourceAgentId: z.string().nullable(),
  sourceDreamId: z.string().nullable(),
  sourceSessionIds: z.array(z.string()),
  createdByUserId: z.string().nullable(),
  reviewedByUserId: z.string().nullable(),
  autoPublished: z
    .boolean()
    .describe(
      'The current revision was published without review; its agent keeps it up to date for every agent that reads it.'
    ),
  kind: OrganizationKnowledgeKindDto,
  visibility: OrganizationKnowledgeVisibilityDto,
  readers: z.array(z.string()).describe('Agent ids that read the entry under `selected`; empty under `all`.'),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  revisionCreatedAt: z.string(),
  canManage: z.boolean()
})
export const OrganizationKnowledgeListDto = z.array(OrganizationKnowledgeDto)

export const OrganizationKnowledgeRevisionDto = z.object({
  knowledgeId: z.string().uuid(),
  revision: z.number().int().positive(),
  content: z.string(),
  summary: z.string().nullable(),
  tags: z.array(z.string()),
  digest: z.string(),
  source: OrganizationArtifactSourceDto,
  writerKind: OrganizationKnowledgeWriterKindDto.nullable(),
  sourceAgentId: z.string().nullable(),
  sourceDreamId: z.string().nullable(),
  sourceSessionIds: z.array(z.string()),
  createdByUserId: z.string().nullable(),
  reviewedByUserId: z.string().nullable(),
  autoPublished: z.boolean().describe('Published without review, by the agent in `sourceAgentId`.'),
  createdAt: z.string()
})
export const OrganizationKnowledgeRevisionListDto = z.array(OrganizationKnowledgeRevisionDto)

export const HandbookFactStatusDto = z.enum(['active', 'disputed', 'stale', 'retired'])
export const HandbookAudienceDto = z.enum(['members', 'outsiders', 'unknown'])

export const HandbookTopicDto = z.object({
  id: z.string().uuid(),
  slug: z.string().describe("The topic's name, unique in the organization; agents read the page by it."),
  title: z.string(),
  description: z.string().nullable().describe('The line the topic map shows.'),
  visibility: OrganizationKnowledgeVisibilityDto,
  readers: z.array(z.string()).describe('Agent ids that read the page under `selected`; empty under `all`.'),
  currentRevision: z.number().int().positive(),
  changedAt: z.string().describe('When the current revision was written.'),
  factCount: z
    .number()
    .int()
    .nonnegative()
    .describe('Facts in the current revision that are neither retired nor stale.'),
  disputedCount: z.number().int().nonnegative(),
  staleCount: z.number().int().nonnegative(),
  reads: z.number().int().nonnegative().describe("Every agent's reads of the page in the last 30 days."),
  archivedAt: z.string().nullable().describe('When an owner archived the topic; null while it is in use.'),
  pinned: z.boolean().describe("Whether an owner keeps the topic above the cut-off of every reader's map."),
  pinnedAt: z.string().nullable().describe('Since when; pins hold their place in the order they were made.'),
  waiting: z
    .number()
    .int()
    .nonnegative()
    .describe(
      'Observations waiting to join the page that have not expired: for more evidence, for a person, or held by the daily limit or the page size. A count only; a waiting sentence is shown nowhere.'
    ),
  needsPerson: z
    .object({
      disputedProtected: z
        .number()
        .int()
        .nonnegative()
        .describe(
          "Disputed lines a person's edit or restore protects: no evidence retires one, so it stays marked until a person removes the marker or the line."
        ),
      waitingOnRetired: z
        .number()
        .int()
        .nonnegative()
        .describe(
          'Waiting observations that say what a fact a person retired said. The automation does not add such a line back; restoring the fact does.'
        ),
      full: z
        .boolean()
        .describe(
          'The page is at its size limit: a fact line of the greatest length no longer fits inside 16 KB, so observations for it are held until a person makes room.'
        )
    })
    .describe('What on this topic waits for a person; the automation does not resolve any of it.')
})
export const HandbookTopicListDto = z.array(HandbookTopicDto)
export const HandbookTopicListQuery = z.object({
  includeArchived: z.stringbool().default(false).describe('Also list archived topics, which no agent reads.')
})

export const HandbookFactDto = z.object({
  id: z.string().uuid().describe('Stable across rewrites of the page; a reworded line is a new fact.'),
  line: z.number().int().positive().describe('Where the fact first stands in the current revision, counted from 1.'),
  section: z.string().describe('The section the line stands under; empty before the first.'),
  text: z.string(),
  source: z
    .string()
    .describe(
      'As written on the line: a channel, a repository path, a knowledge entry title, `self`, or a web address.'
    ),
  date: z.string().describe('`YYYY-MM-DD`, as written on the line.'),
  status: HandbookFactStatusDto,
  protectedBy: z.string().nullable().describe('The person whose edit or restore made the line theirs.'),
  firstSeenAt: z.string(),
  lastConfirmedAt: z.string().nullable()
})

export const HandbookRetiredFactDto = z.object({
  id: z.string().uuid(),
  section: z.string().describe('The section the line stood under; empty before the first.'),
  text: z.string(),
  source: z.string(),
  date: z.string(),
  retiredAt: z.string().nullable(),
  retiredBy: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('person'), userId: z.string() }),
      z.object({ kind: z.literal('evidence') })
    ])
    .nullable()
    .describe(
      'A person, whose retirement the automation never reverses, or evidence against the line; null when it is not known.'
    )
})

export const HandbookTopicPageDto = HandbookTopicDto.omit({ reads: true }).extend({
  content: z.string().describe("The current revision's text, which is what agents read."),
  source: OrganizationArtifactSourceDto,
  createdAt: z.string(),
  facts: z.array(HandbookFactDto).describe('The facts of the current revision, in line order.'),
  retiredFacts: z
    .array(HandbookRetiredFactDto)
    .describe('The facts that left the page and were not brought back, most recently retired first.')
})

export const HandbookPinBody = z.object({ pinned: z.boolean() }).strict()

export const HandbookChangeKindDto = z.enum([
  'topic_created',
  'topic_edited',
  'topic_archived',
  'topic_unarchived',
  'fact_added',
  'fact_changed',
  'fact_disputed',
  'fact_retired',
  'fact_restored'
])

export const HandbookChangeDto = z.object({
  id: z.string().uuid(),
  at: z.string(),
  kind: HandbookChangeKindDto.describe(
    '`fact_added`: a line took effect. `fact_disputed`: it was marked disputed. `fact_retired`: it left the page. `fact_restored`: a retired line came back. `fact_changed`: its source, date or markers changed, a cleared dispute included. `topic_created`, `topic_archived`, `topic_unarchived`: the page itself. `topic_edited`: a person wrote a revision that changed no fact.'
  ),
  topic: z.object({
    id: z.string().uuid(),
    slug: z.string(),
    title: z.string(),
    archived: z.boolean()
  }),
  fact: z
    .object({
      id: z.string().uuid().nullable(),
      text: z.string(),
      source: z.string().describe('The source label the line carries, as written on it.'),
      date: z.string(),
      status: HandbookFactStatusDto.nullable().describe("The fact's state now, which may have moved on since.")
    })
    .nullable()
    .describe('The line as the change left it; null for a change to the page alone.'),
  revision: z.number().int().positive().nullable().describe('The page revision the change wrote; null for an archive.'),
  publication: OrganizationKnowledgePublicationDto.describe(
    "`manual` for a person's act in the console; `automatic` for a change nobody reviewed, a person's statement in a channel included."
  ),
  actor: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('person'), userId: z.string() }),
    z.object({
      kind: z.literal('automatic'),
      agentId: z
        .string()
        .uuid()
        .nullable()
        .describe(
          'The agent whose submission applied the change; null when there is none or the caller cannot see it.'
        ),
      evidence: z
        .object({
          stated: z.number().int().nonnegative().describe('Statements a person made on their own turn in a channel.'),
          witnesses: z.number().int().nonnegative().describe("People's messages in members-only public channels."),
          privateShares: z
            .number()
            .int()
            .nonnegative()
            .describe('Sentences a person shared from a private conversation.')
        })
        .describe('How many pieces of evidence the change rested on, by class; never a message.')
    })
  ]),
  undoes: z.string().uuid().nullable().describe('The change this one reversed.'),
  undone: z.object({ at: z.string(), byUserId: z.string().nullable() }).nullable(),
  undoable: z
    .boolean()
    .describe(
      'An automatic `fact_added`, `fact_restored`, `fact_disputed` or `fact_retired` that is the last change to its line, the line still as it left it, on a topic that is not archived.'
    )
})

export const HandbookChangeListDto = z.object({
  items: z.array(HandbookChangeDto),
  cursor: z.string().nullable().describe('Pass it back to read the older changes; null when none was listed.'),
  more: z.boolean()
})

export const HandbookChangesQuery = z.object({
  cursor: z
    .string()
    .regex(/^\d{1,19}$/)
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  topicId: z.string().uuid().optional().describe('Only the changes of this topic.')
})

export const HandbookMapQuery = z.object({
  agentId: z.string().uuid().describe('The reader the map is rendered for.'),
  audience: HandbookAudienceDto.default('members').describe(
    'The conversation the map would be given in; anything but `members` withholds it.'
  )
})

export const HandbookMapDto = z.object({
  agentId: z.string().uuid(),
  audience: HandbookAudienceDto,
  withheld: z
    .boolean()
    .describe('True for an audience with people from outside, or an unknown one: the agent gets no map there.'),
  text: z.string().describe('The literal text the agent receives; empty when withheld or when it reads no topic.'),
  bytes: z.number().int().nonnegative(),
  budgetBytes: z.number().int().positive(),
  shown: z
    .number()
    .int()
    .nonnegative()
    .describe('How many of `topics`, from the first, have a line in `text`; the rest are found by search only.'),
  topics: z
    .array(
      HandbookTopicDto.extend({
        readerReads: z.number().int().nonnegative().describe("This reader's reads of the page in the last 30 days."),
        inMap: z
          .boolean()
          .describe(
            'False below the cut-off; a pinned topic is below it only when the pins before it used the budget up.'
          )
      })
    )
    .describe("Every topic the reader may read, in the order of this reader's map.")
})

const OrganizationKnowledgeBodyBase = z.object({
  title: z.string().trim().min(1).max(128),
  content: z
    .string()
    .min(1)
    .max(262_144)
    .refine((content) => Buffer.byteLength(content, 'utf8') <= 262_144, {
      message: 'content must be at most 262144 UTF-8 bytes'
    }),
  summary: z.string().trim().max(1024).optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(16).default([])
})

export const UpdateKnowledgeVisibilityBody = z
  .object({
    visibility: OrganizationKnowledgeVisibilityDto,
    readers: z
      .array(z.string().uuid())
      .max(500)
      .default([])
      .describe('Agent ids under `selected`; ignored under `all`.')
  })
  .strict()

export const CreateOrganizationKnowledgeBody = OrganizationKnowledgeBodyBase.extend({
  visibility: OrganizationKnowledgeVisibilityDto.optional(),
  readers: z.array(z.string().uuid()).max(500).optional()
}).strict()

export const UpdateOrganizationKnowledgeBody = OrganizationKnowledgeBodyBase.extend({
  expectedRevision: z.number().int().positive(),
  description: HandbookTopicDescription.nullable()
    .optional()
    .describe('A Handbook topic page only: the line the topic map shows. Any other entry refuses it.')
}).strict()

export const KnowledgeVisibilityDto = z.object({
  visibility: OrganizationKnowledgeVisibilityDto,
  readers: z.array(z.string()),
  canManage: z
    .boolean()
    .describe('False for About and Channels, whose visibility is fixed, and for anyone but an owner.')
})

export const OrganizationRecordDto = z.object({
  research: z.object({
    agentId: z.string().nullable().describe('The agent that researched the organization, or holds its research.'),
    researchedAt: z.string().nullable().describe('When research last wrote the record.'),
    runningSince: z.string().nullable().describe('Set while a research round is running.')
  }),
  entries: z.array(OrganizationKnowledgeDto).describe('About, Channels and People, once the record exists.')
})

export const PeopleEntryDto = z.object({ key: z.string(), text: z.string() })
export const MyPeopleEntriesDto = z.object({
  revision: z.number().int().positive(),
  entries: z
    .array(PeopleEntryDto)
    .describe("The caller's own entries: under their console key and each chat identity they linked."),
  keys: z.array(z.string()).describe('The keys the caller may write their own entry under.')
})
export const PeopleEntryBody = z
  .object({
    text: z
      .string()
      .min(1)
      .max(8192)
      .describe('One entry: its "## <name> (<handles>) `<key>`" heading and at most ten field lines.'),
    expectedRevision: z.number().int().positive()
  })
  .strict()
export const PeopleWriteDto = z.object({ revision: z.number().int().positive(), cleared: z.boolean().optional() })
export const PeopleKeyParam = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(512).describe("The entry's identity key, as its heading ends.")
})

export const SetOrganizationArtifactArchivedBody = z.object({ archived: z.boolean() }).strict()

export const ManagedSkillDto = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  currentRevision: z.number().int().positive(),
  digest: z.string(),
  compressedBytes: z.number().int().nonnegative(),
  expandedBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  manifest: z.record(z.string(), z.unknown()),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canManage: z.boolean()
})
export const ManagedSkillListDto = z.array(ManagedSkillDto)

export const ManagedSkillRevisionDto = z.object({
  managedSkillId: z.string().uuid(),
  revision: z.number().int().positive(),
  digest: z.string(),
  compressedBytes: z.number().int().nonnegative(),
  expandedBytes: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  manifest: z.record(z.string(), z.unknown()),
  source: OrganizationArtifactSourceDto,
  sourceAgentId: z.string().nullable(),
  sourceDreamId: z.string().nullable(),
  sourceSessionIds: z.array(z.string()),
  createdByUserId: z.string().nullable(),
  reviewedByUserId: z.string().nullable(),
  createdAt: z.string()
})
export const ManagedSkillRevisionListDto = z.array(ManagedSkillRevisionDto)

export const OrganizationSuggestionDto = z.object({
  id: z.string().uuid(),
  sourceAgentId: z.string().uuid(),
  sourceAgentName: z.string().nullable(),
  sourceDaemonId: z.string().nullable(),
  dreamId: z.string(),
  candidateId: z.string().uuid(),
  // `agent`: written by the agent in a turn, `dreamId` and `sessionIds` naming that session (organization-knowledge.md §16.1).
  source: z.enum(['dream', 'agent']),
  autoPublish: z
    .boolean()
    .describe(
      'Published without review: its agent’s switch was on when it was indexed, and no owner accepted it themselves.'
    ),
  kind: z.enum(['knowledge', 'skill']),
  operation: z.enum(['create', 'update']),
  targetArtifactId: z.string().nullable(),
  targetRevision: z.number().int().nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  tags: z.array(z.string()),
  digest: z.string(),
  contentBytes: z.number().int().nonnegative(),
  sessionIds: z.array(z.string()),
  state: z.enum(['pending', 'accepted', 'rejected']),
  contentAvailable: z.boolean(),
  reviewedAt: z.string().nullable(),
  reviewReason: z.string().nullable(),
  acceptedArtifactId: z.string().nullable(),
  acceptedArtifactRevision: z.number().int().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export const OrganizationSuggestionListDto = z.array(OrganizationSuggestionDto)

export const OrganizationSuggestionListQuery = z.object({
  kind: z.enum(['knowledge', 'skill']).optional(),
  state: z.enum(['pending', 'accepted', 'rejected']).optional(),
  query: z.string().trim().max(128).optional()
})

export const SkillBundleFileDto = z.object({
  path: z.string(),
  encoding: z.enum(['utf8', 'base64']),
  content: z.string()
})
export const OrganizationSuggestionContentDto = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('knowledge'),
    digest: z.string(),
    snapshotToken: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    content: z.string(),
    summary: z.string().nullable(),
    tags: z.array(z.string())
  }),
  z.object({
    kind: z.literal('skill'),
    digest: z.string(),
    snapshotToken: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    files: z.array(SkillBundleFileDto)
  })
])

export const ReviewOrganizationSuggestionBody = z.discriminatedUnion('decision', [
  z
    .object({
      decision: z.literal('accept'),
      snapshotToken: z.string().regex(/^sha256:[0-9a-f]{64}$/)
    })
    .strict(),
  z
    .object({
      decision: z.literal('reject'),
      reason: z.string().trim().max(1024).optional()
    })
    .strict()
])

// ── open-connector connectors (docs: connectors integration) ─────────────────
/** Whether the open-connector integration is configured on this CP (drives the
 *  console's "Add connectors" menu item). */
export const ConnectorsConfigDto = z.object({ enabled: z.boolean() })

/** One browsable open-connector provider. `auth` is passed through verbatim (the
 *  console's new-connection form reads its per-method credential-field shape), and
 *  `actions` are stripped upstream to keep the (potentially ~1k-entry) catalog lean. */
export const ConnectorProviderDto = z.object({
  service: z.string(),
  displayName: z.string(),
  description: z.string().optional(),
  categories: z.array(z.string()),
  authTypes: z.array(z.string()),
  auth: z.array(z.unknown()),
  homepageUrl: z.string().optional(),
  iconUrl: z.string().optional()
})
export const ConnectorCatalogDto = z.object({ providers: z.array(ConnectorProviderDto) })

/** `POST /connectors/connections` — create a new open-connector connection. The CP
 *  namespaces it as an open-connector connection PROFILE and records it as an
 *  `open_connector` MCP provider named `connectionName` (org-unique). */
export const CreateConnectorConnectionBody = z
  .object({
    service: z.string().min(1),
    // The org-unique connection name — also the MCP provider `name`. Restricted so the
    // composed open-connector profile `<orgHash>--<userHash>--<name>` fits its 64-char limit.
    connectionName: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'letters, digits, _ or - only; must start alphanumeric'),
    authType: z.enum(['oauth2', 'api_key', 'custom_credential', 'no_auth']),
    values: z.record(z.string(), z.string()).optional(),
    // Initial console visibility of the recorded open_connector provider (absent ⇒ 'org');
    // `sharedWith` is intersected with current org members and only bites when 'restricted'.
    visibility: ResourceVisibilityEnum.optional(),
    sharedWith: z.array(z.string()).optional()
  })
  .strict()

/** `POST /connectors/connections` response — the created MCP provider (+ grant key
 *  once), plus an `authorizationUrl` to open in a popup when authType is oauth2. */
export const ConnectorConnectionCreatedDto = McpProviderCreatedDto.extend({
  authorizationUrl: z.string().optional()
})

/** `POST /connectors/connections/:id/reconnect` — re-run authorization / re-save
 *  credentials for an EXISTING open_connector connection (its OAuth token expired or
 *  was revoked, or the api-key rotated upstream). Only the upstream credential is
 *  refreshed; the provider row, grant key, and relay binding are untouched — so unlike
 *  create there is no connectionName/visibility here. `values` is required for the
 *  credential auth types and ignored for oauth2/no_auth. */
export const ReconnectConnectorConnectionBody = z
  .object({
    authType: z.enum(['oauth2', 'api_key', 'custom_credential', 'no_auth']),
    values: z.record(z.string(), z.string()).optional()
  })
  .strict()

/** `POST /connectors/connections/:id/reconnect` response — an `authorizationUrl` to
 *  open in a popup when authType is oauth2; empty for the credential auth types. */
export const ReconnectConnectorConnectionDto = z.object({
  authorizationUrl: z.string().optional()
})

// ── External-memory plugin control plane (memory-evolution M-5A) ──

export const MemoryPluginSecretHeaderBody = z
  .object({
    name: z.string().min(1).max(128),
    header: z.string().min(1).max(128),
    required: z.boolean().default(true)
  })
  .strict()

export const CreateMemoryPluginInstallationBody = z
  .object({
    pluginId: z
      .string()
      .max(255)
      .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/, 'pluginId must be reverse-DNS-like'),
    transport: z.enum(['streamable-http', 'stdio']).default('streamable-http'),
    endpoint: z.string().max(2048).url().optional(),
    commandRef: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'commandRef must be an operator allowlist key')
      .optional(),
    pinnedProfileMajor: z.literal(1).default(1),
    expectedManifestDigest: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .optional(),
    secretHeaders: z.array(MemoryPluginSecretHeaderBody).max(64).default([])
  })
  .strict()
  .superRefine((body, ctx) => {
    if (body.transport === 'streamable-http' && !body.endpoint) {
      ctx.addIssue({ code: 'custom', path: ['endpoint'], message: 'a remote installation requires endpoint' })
    }
    if (body.transport === 'streamable-http' && body.commandRef) {
      ctx.addIssue({ code: 'custom', path: ['commandRef'], message: 'a remote installation cannot set commandRef' })
    }
    if (body.transport === 'stdio' && !body.commandRef) {
      ctx.addIssue({ code: 'custom', path: ['commandRef'], message: 'a stdio installation requires commandRef' })
    }
    if (body.transport === 'stdio' && body.endpoint) {
      ctx.addIssue({ code: 'custom', path: ['endpoint'], message: 'a stdio installation cannot set endpoint' })
    }
  })

export const MemoryPluginInstallationDto = z.object({
  id: z.string().uuid(),
  pluginId: z.string(),
  transport: z.enum(['streamable-http', 'stdio']),
  endpoint: z.string().nullable(),
  commandRef: z.string().nullable(),
  pinnedProfileMajor: z.literal(1),
  expectedManifestDigest: z.string().nullable(),
  secretHeaders: z.array(MemoryPluginSecretHeaderBody),
  createdBy: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})
export const MemoryPluginInstallationListDto = z.array(MemoryPluginInstallationDto)
export type MemoryPluginInstallationDtoT = z.infer<typeof MemoryPluginInstallationDto>

const ExternalMemorySecretsBody = z.record(
  z.string().min(1).max(128),
  z
    .string()
    .min(1)
    .max(16 * 1024)
)

export const CreateExternalMemoryConnectionBody = z
  .object({
    installationId: z.string().uuid(),
    config: z.record(z.string(), z.unknown()).default({}),
    secrets: ExternalMemorySecretsBody.default({})
  })
  .strict()

export const UpdateExternalMemoryConnectionBody = z
  .object({
    config: z.record(z.string(), z.unknown()).optional(),
    // Replaces the complete logical secret set; omitted leaves it unchanged.
    secrets: ExternalMemorySecretsBody.optional()
  })
  .strict()
  .refine((body) => body.config !== undefined || body.secrets !== undefined, { message: 'no fields to update' })

export const ExternalMemoryConnectionDto = z.object({
  id: z.string().uuid(),
  installationId: z.string().uuid(),
  config: z.record(z.string(), z.unknown()),
  secretKeys: z.array(z.string()),
  status: z.enum(['probing', 'ready', 'degraded', 'invalid']),
  revision: z.number().int().positive(),
  probedRevision: z.number().int().positive().nullable(),
  pluginVersion: z.string().nullable(),
  profile: z.string().nullable(),
  manifestDigest: z.string().nullable(),
  capabilities: z.record(z.string(), z.unknown()).nullable(),
  configSchema: z.record(z.string(), z.unknown()).nullable(),
  declaredEgressHosts: z.array(z.string()),
  reasonCode: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime()
})
export const ExternalMemoryConnectionListDto = z.array(ExternalMemoryConnectionDto)
export type ExternalMemoryConnectionDtoT = z.infer<typeof ExternalMemoryConnectionDto>

// ── Slack config-token auto-install funnel (docs/designs/slack-install-smoothing.md §Tier B) ──

/** `POST /integrations/slack/app` — start the auto-install: the CP creates the app
 *  from a manifest using the ORG's stored App Configuration token (Settings). */
export const SlackAppStartBody = z.object({
  agentId: z.string().min(1), // install target; must be placed on a daemon
  name: z.string().min(1).optional(), // app name; when omitted, derived at finalize
  /** Slack inbound transport (slack-http-mode). 'http' ⇒ the CP builds an Events-API
   *  manifest and captures the signing secret from apps.manifest.create, so finalize
   *  needs no manual paste; 'socket' ⇒ classic Socket Mode (finalize pastes the xapp).
   *  Default 'socket'. (The `shareable` choice rides the finalize body, not this one.) */
  transport: z.enum(['socket', 'http']).optional()
})

/** `PUT /slack/config` — store (or replace) the CALLER's Slack App Configuration token.
 *  The access (config) token (`xoxe.xoxp-…`) is required and enough on its own for
 *  installs while it is fresh (~12h). The refresh token (`xoxe-…`) is OPTIONAL: when
 *  provided the pair auto-rotates so it never expires; when omitted the caller re-enters
 *  the access token once it lapses. */
export const SlackConfigBody = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional()
})

/** `GET /slack/config` — whether the CALLER has stored their own config token, and
 *  whether this deployment can auto-install at all (funnel enabled). NEVER returns
 *  the tokens. Per-user: the status reflects the signed-in caller, not the org. */
export const SlackConfigDto = z.object({
  configured: z.boolean(), // the caller has stored their own token
  /** A refresh token is stored ⇒ the pair auto-rotates and never needs re-entry. When
   *  false, the stored token is access-only and lapses at `accessExpiresAt`. */
  durable: z.boolean(),
  funnelEnabled: z.boolean(), // deployment supports auto-install (public callback)
  /** funnelEnabled AND the stored token is usable right now (durable, or the access
   *  token is still fresh) — drives the modal's forced auto/manual mode. */
  autoAvailable: z.boolean(),
  /** ISO-8601 expiry of the stored access token; drives the "expires / expired" copy
   *  on the config card. Null when unconfigured. (Meaningful mainly when !durable.) */
  accessExpiresAt: z.string().nullable(),
  /** HTTP callback delivery is offerable here: PUBLIC_RELAY_URL is set AND ≥1
   *  relay is connected to receive platform callbacks. */
  relayAvailable: z.boolean(),
  /** The relay pool's public HTTPS base (PUBLIC_RELAY_URL, ws→http normalized) —
   *  the console derives each platform's callback URL from it. Null when
   *  PUBLIC_RELAY_URL is unset. */
  relayPublicUrl: z.string().nullable(),
  /** The platform-published "Add to Slack" app is installable here: SLACK_PLATFORM_*
   *  + PUBLIC_CP_URL are configured AND the relay precondition above holds
   *  (preset-agents.md §5.3). Drives the console's one-click Slack entry. */
  platformInstallAvailable: z.boolean(),
  updatedAt: z.string().nullable() // ISO-8601 of the caller's last save/rotate; null when unconfigured
})

/** Response to a started funnel — the new app id + the browser install link. NEVER tokens. */
export const SlackAppStartDto = z.object({
  installId: z.string(), // opaque pending-session id (doubles as the OAuth state)
  appId: z.string(), // A… — for the app-level-token deep link
  installUrl: z.string(), // Slack OAuth authorize URL the user clicks "Allow" on
  // The transport the app was CREATED as — the console pins its later steps to this
  // (not to a still-editable selector), so a post-start switch can't drive the wrong path.
  transport: z.enum(['socket', 'http'])
})

/** Start Feishu/Lark's one-click self-built app registration. The provider
 * returns a deeplink; App ID/Secret stay server-side and are installed when
 * authorization completes. `region` selects the user-facing launcher and is
 * the gateway fallback when tenant_brand is omitted. */
export const FeishuAppRegistrationStartBody = z.object({
  agentId: z.string().uuid(),
  name: z.string().min(1).optional(),
  region: FeishuRegion.default('lark'),
  transport: z.enum(['socket', 'http']).default('socket')
})

export const FeishuAppRegistrationStartDto = z.object({
  id: z.string().uuid(),
  authorizationUrl: z.string().url(),
  expiresAt: z.string().datetime(),
  transport: z.enum(['socket', 'http'])
})

export const FeishuAppRegistrationStatusDto = z.object({
  id: z.string().uuid(),
  status: z.enum(['pending', 'completed', 'failed']),
  failureReason: z
    .enum(['denied', 'expired', 'agent_unavailable', 'invalid_credentials', 'org_mismatch', 'setup_failed'])
    .nullable(),
  integrationId: z.string().uuid().nullable(),
  expiresAt: z.string().datetime()
})

/** `POST /integrations/slack/platform-install` (preset-agents.md §5.3) — mint a
 *  pending install of the PLATFORM-published Slack app. A generic install may
 *  target an agent (or default to the org preset); Settings reauthorization
 *  supplies a botId so OAuth is fenced to that existing workspace without
 *  changing its agent memberships. */
export const SlackPlatformInstallStartBody = z
  .object({
    agentId: z.string().uuid().optional(),
    botId: z.string().uuid().optional()
  })
  .refine((body) => !(body.agentId && body.botId), {
    message: 'agentId and botId are mutually exclusive'
  })

/** The pending platform install: its state id + the slack.com authorize URL. */
export const SlackPlatformInstallStartDto = z.object({
  id: z.string(), // opaque pending-install id (doubles as the OAuth state)
  installUrl: z.string() // https://slack.com/oauth/v2/authorize?… the console opens
})

/**
 * `GET /integrations/slack/platform-install/:id` — the console's completion
 * poll while the Slack authorize tab is open. The row's own terminal state is
 * the signal: a successful RE-authorization of a workspace the agent already
 * has rotates the token WITHOUT creating an integration, so watching the
 * integration list for growth would hang forever on that (common) path.
 */
export const SlackPlatformInstallStatusDto = z.object({
  id: z.string(),
  status: z.enum(['pending', 'completed', 'failed']),
  /** Short code identifying the failure ('denied' | 'expired' |
   *  'workspace_taken' | 'workspace_mismatch' | 'agent_taken' |
   *  'missing_scopes' | 'error') — the console renders a message from it. Null
   *  unless `failed`. */
  failureReason: z.string().nullable(),
  /** The required bot scopes Slack did not grant, when `failureReason` is
   *  'missing_scopes'. Empty on every other outcome. */
  missingScopes: z.array(z.string()),
  /** The expected workspace bot during a Settings reauthorization, or the
   *  installed bot after a generic install; null otherwise. */
  botId: z.string().nullable()
})

/** `GET /integrations/slack/app/:installId` — funnel progress poll. NEVER tokens. */
export const SlackAppStatusDto = z.object({
  installId: z.string(),
  appId: z.string(),
  // awaiting_oauth ⇒ user hasn't approved yet; bot_ready ⇒ bot token in hand. For socket
  // the console then pastes the app-level token; for http it finalizes with no paste.
  status: z.enum(['awaiting_oauth', 'bot_ready']),
  transport: z.enum(['socket', 'http'])
})

/** `POST /integrations/slack/app/:installId/finalize`. For SOCKET the CP combines the
 *  operator-pasted app-level token with the OAuth bot token; for HTTP the signing secret
 *  was captured at app-create so `appToken` is not required. `shareable` (http multi-agent)
 *  is re-sent here rather than persisted on the pending row (it isn't secret). */
export const SlackAppFinalizeBody = z.object({
  appToken: z.string().min(1).optional(), // xapp-… — required for socket transport only
  shareable: z.boolean().optional() // http multi-agent opt-in; coerced off for socket
})

/** A bot seen posting in a conversation: its platform id, and the name and avatar the platform gave. */
export const ChannelBotSenderDto = z.object({
  id: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable()
})
export const ChannelBotSenderListDto = z.array(ChannelBotSenderDto)

/** `PATCH /integrations/:id/channels/:channelId` — per-conversation trigger
 *  ('off' disables the conversation, §14) and/or the shared-bot default agent.
 *  At least one field; an active shared channel always has an owner. */
export const UpdateIntegrationChannelBody = z
  .object({
    trigger: z.enum(['off', 'mention', 'any', 'decision']).optional(),
    // The complete By decision gate; required with, and only with, trigger 'decision'.
    decisionBinding: ChannelDecisionGate.safeExtend({ decisionId: z.string().uuid() }).optional(),
    // `auto` is refused (409 SESSION_MODE_UNSUPPORTED) unless every connected daemon serving the conversation advertises it.
    sessionMode: ChannelSessionMode.optional(),
    // Replaces the conversation's blocked bot senders: platform bot ids whose posts activate no agent here.
    blockedBotSenders: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    agentId: z.string().min(1).optional()
  })
  .refine(
    (b) =>
      b.trigger !== undefined ||
      b.sessionMode !== undefined ||
      b.blockedBotSenders !== undefined ||
      b.agentId !== undefined,
    { message: 'provide trigger, sessionMode, blockedBotSenders and/or agentId' }
  )
  .refine((b) => (b.trigger === 'decision') === (b.decisionBinding !== undefined), {
    message: "decisionBinding is required with, and only with, trigger 'decision'",
    path: ['decisionBinding']
  })

/**
 * `POST /integrations/:id/leave` — what to withdraw from at the platform.
 *
 * Discriminated rather than a bare id because the platforms mean different things
 * by "leave": Slack and Telegram leave one conversation, while a Discord bot has no
 * per-channel membership and can only leave a whole server (taking every channel of
 * it along). Making the caller say which keeps the larger action from being reached
 * by accident.
 */
export const LeaveIntegrationConversationBody = z.object({
  target: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('conversation'), channel: z.string().min(1) }),
    z.object({ kind: z.literal('space'), spaceId: z.string().min(1) })
  ])
})

/** `PATCH /bots/:id` — flip the shared-bot opt-in (shared-bot-relay.md §4.1); an unknown field is dropped. */
export const UpdateBotBody = z.object({ shareable: z.boolean() })

/** Console view of a bot identity — metadata only, NEVER the tokens. */
export const BotDto = z.object({
  id: z.string(),
  name: z.string(),
  platform: z.string(),
  prebuilt: z.boolean(),
  /** Slack app id (A…) — deep-links "manage / delete the app on Slack" to api.slack.com/apps/{id}. */
  slackAppId: z.string().nullable(),
  /** Discord application (client) id — lets the console build a ready-made "Add to Discord" invite URL. */
  discordAppId: z.string().nullable(),
  /** Feishu/Lark app id (cli_…) — deep-links to this app in the matching developer console. */
  feishuAppId: z.string().nullable(),
  /** Feishu/Lark developer-console region; null for other platforms. */
  feishuRegion: FeishuRegion.nullable(),
  createdBy: z.string().nullable(), // creator's userId (web resolves to a name / "You"); null for prebuilt/CLI
  /** Shared-bot (multi-agent) opt-in (§4.1): when true the bot may serve many agents
   *  at once. Only meaningful for `transport: 'http'`. */
  shareable: z.boolean(),
  /** Slack inbound transport (slack-http-mode): 'http' ⇒ relay-pool Events API
   *  ingress; 'socket' ⇒ classic daemon Socket Mode. Immutable post-create. */
  transport: z.enum(['socket', 'http']),
  /** Classic-bot occupancy: the single agent holding it, or null (free). ALWAYS
   *  null for a shareable bot — sharing lifts the 1-install cap. */
  inUseByAgentId: z.string().nullable(),
  /** Every agent currently installed on the bot (a shareable bot may have many). */
  agentIds: z.array(z.string()),
  /** Removing its last integration deletes the bot instead of keeping it freed for reuse, as its platform decides. */
  releasedWhenFreed: z.boolean(),
  /** Stamped when the bot was last freed ("last used 12d ago"); null ⇒ never used. */
  lastUsedAt: z.string().nullable(), // ISO-8601
  /** Agent the bot was last freed from ("freed from support-bot"). */
  freedFromAgent: z.string().nullable(),
  /** Slack workspace id (T…) — set for platform-app installs (preset-agents.md §5.3). */
  teamId: z.string().nullable(),
  /** External workspace metadata used only to label/group bots in the Console. */
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  /** The credential was definitively revoked; a fresh credential clears it. ISO-8601, null ⇒ live. */
  revokedAt: z.string().nullable(),
  /** How that revocation was learned: the lifecycle reason, a platform `event` or a `probe`, and the platform's own code; null when not recorded. */
  revokedReason: z.enum(['app_uninstalled', 'tokens_revoked']).nullable(),
  revokedEvidence: z.enum(['event', 'probe']).nullable(),
  revokedCode: z.string().nullable(),
  /** The platform rejected the current credential on an ambiguous check (first seen, ISO-8601); the bot stays live. Null ⇒ no mark. */
  credentialRejectedAt: z.string().nullable(),
  /** The platform's own code behind that rejection. */
  credentialRejectedCode: z.string().nullable(),
  /** The platform's public app identity (D6), such as a Google Chat app's project number; null on legacy rows. */
  externalAppId: z.string().nullable(),
  /** The tenant half of that identity, such as a Teams bot's Microsoft 365 tenant; null on a tenantless platform or a legacy row. */
  externalTenantId: z.string().nullable(),
  /** The platform's public row metadata (string values only), such as a Google Chat app's project ID. */
  platformConfig: z.record(z.string(), z.string()).nullable(),
  createdAt: z.string() // ISO-8601
})
export const BotListDto = z.array(BotDto)

/** `POST /bots/:id/slack/refresh` — outcome of syncing the current AgentConnect
 * manifest into an existing Slack app and checking the workspace installation's
 * actually granted bot scopes. URLs are public Slack settings deep links only. */
export const SlackBotRefreshDto = z.object({
  /** `deployment_update_required`: a built-in app's manifest, audited read-only, lacks required scopes; the Setup Server fixes it. */
  manifest: z.enum(['synced', 'manual_update_required', 'deployment_update_required', 'unknown']),
  /** The required bot scopes the manifest does not declare (`deployment_update_required` only). */
  manifestMissingScopes: z.array(z.string()),
  authorization: z.enum(['current', 'reinstall_required', 'invalid', 'app_mismatch', 'unknown']),
  /** Slack's own code behind `invalid` (`invalid_auth`, `token_revoked`, …): the diagnosis, since `invalid_auth` also answers an IP-allowlisted caller. Null otherwise. */
  rejection: z.string().nullable(),
  missingScopes: z.array(z.string()),
  settingsUrl: z.string(),
  manifestUrl: z.string(),
  /** Slack's OAuth & Permissions editor for changing requested scopes. */
  permissionsUrl: z.string(),
  /** Slack's direct install/reinstall flow for the app. */
  reinstallUrl: z.string()
})

/** `POST /bots/:id/slack/token` — a custom Slack app's new Bot User OAuth Token (write-only). */
export const ReplaceSlackBotTokenBody = z.object({
  botToken: z.string().trim().startsWith('xoxb-')
})

// ── github app (github-app workspaces) ────────────────────────────────────
/** Deployment GitHub App status + the org-bound install deep link. NEVER key material. */
/** An agent account's own health: the §8.2 binding vocabulary plus §24.3's
 *  withdrawn-authority state, which a binding has no equivalent of. */
export const GitlabAccountStateSchema = z.enum([
  'provisioning',
  'ready',
  'admin_degraded',
  'runtime_degraded',
  'cleanup_pending',
  'service_account_creation_forbidden'
])

/** One organization GitLab OAuth connection — administration identity, no token material. */
export const GitlabConnectionDto = z.object({
  id: z.string(),
  gitlabUserId: z.string(), // numeric GitLab.com user id, losslessly as a string
  gitlabUsername: z.string(),
  state: z.enum(['connected', 'reauth_required', 'disconnected']),
  scopes: z.array(z.string()),
  connectedBy: z.string().nullable(), // AgentConnect user id; null after user deletion
  /** Whether the CALLER owns this connection: takeover and reconnect are their
   *  own account's actions, so the console needs the answer without comparing ids. */
  mine: z.boolean(),
  accessExpiresAt: z.string().nullable(),
  /** Managed projects this connection still administers (§7.1). A released
   *  connection with none can be removed; with any, removal is refused. */
  assignedProjects: z.number().int(),
  /** The instance this deployment talks to (§24.1) — non-secret, the same for
   *  every connection, because one deployment has exactly one host axis. */
  instanceUrl: z.string(),
  /** The version last observed on that instance (§24.2); null until first contact. */
  instanceVersion: z.string().nullable(),
  /** Whether that observation clears the floor (§24.2). Null until first contact;
   *  the Control Plane answers so no second version parser lives in a browser. */
  instanceVersionSupported: z.boolean().nullable(),
  /** The `MAJOR.MINOR` floor this deployment enforces, so the console names it. */
  instanceVersionFloor: z.string(),
  createdAt: z.string()
})
export type GitlabConnectionDtoT = z.infer<typeof GitlabConnectionDto>

export const GitlabConnectionListDto = z.object({ connections: z.array(GitlabConnectionDto) })

/** Deleting a connection twice means two things (§9.4): the first call releases
 *  it and returns the retained row, the second removes the row entirely. */
export const GitlabConnectionDeleteDto = z.object({
  removed: z.boolean(),
  connection: GitlabConnectionDto.nullable()
})

/** The begin URL the browser must visit to continue the OAuth flow on GitLab.com. */
export const GitlabOauthStartDto = z.object({ url: z.string() })

/** One accessible GitLab.com project for the picker — metadata only (§10.1). */
export const GitlabProjectDto = z.object({
  projectId: z.string(), // numeric id, losslessly as a string
  path: z.string(), // current namespaced path — display only
  defaultBranch: z.string().nullable(),
  lastActivityAt: z.string().nullable()
})

export const GitlabProjectPageDto = z.object({
  projects: z.array(GitlabProjectDto),
  nextPage: z.number().int().nullable()
})

/** One managed project binding — §8.2 lifecycle states, no secret material. */
export const GitlabProjectBindingDto = z.object({
  id: z.string(),
  projectId: z.string(),
  projectPath: z.string(),
  defaultBranch: z.string().nullable(),
  state: z.enum(['provisioning', 'ready', 'admin_degraded', 'runtime_degraded', 'cleanup_pending']),
  stateReason: z.string().nullable(),
  /** The OAuth connection administering this project (§7.1); null once it was
   *  removed. Its state decides whether repair, removal, or takeover can run. */
  installerConnectionId: z.string().nullable(),
  /** The per-agent service accounts bound to this project (§7.2): each agent
   *  acts as its own GitLab user, so the project has a member list, not one bot. */
  accounts: z.array(
    z.object({
      agentId: z.string(),
      username: z.string(),
      displayName: z.string().nullable(),
      userId: z.string().nullable(),
      /** The account's OWN health: an agent's identity can be broken on a project
       *  whose binding is ready. Carries the one authority state a binding has no
       *  equivalent of (§24.3), which still serves until its credentials expire. */
      state: GitlabAccountStateSchema,
      stateReason: z.string().nullable()
    })
  ),
  /** The managed webhook's state (§11.1). `not_needed` is NORMAL — a project with no enabled
   *  trigger wants no ingress — so the console badges only the two that need attention. */
  webhookState: z.enum(['not_needed', 'installed', 'repairing', 'failed']),
  credentialEpoch: z.string(),
  createdAt: z.string()
})
export type GitlabProjectBindingDtoT = z.infer<typeof GitlabProjectBindingDto>

export const GitlabProjectBindingListDto = z.object({ bindings: z.array(GitlabProjectBindingDto) })

export const CreateGitlabProjectBody = z.object({
  connectionId: z.string().uuid(),
  projectId: z.string().regex(/^[1-9]\d*$/) // numeric id as a string; the server re-fetches and validates
})

/** One organization bot for the Integrations card (§18.1): the service account an agent acts as,
 *  one per top-level group it has a bound project in, plus the projects it is a member of.
 *  No token material. */
export const GitlabOrgAccountDto = z.object({
  id: z.string(),
  /** The agent whose identity this is; the console joins it to that agent's own name, icon, and page. */
  agentId: z.string(),
  rootGroupId: z.string(), // numeric top-level group id, losslessly as a string
  /** Current path of that top-level group, read off a bound project; null while none is bound. */
  rootGroupPath: z.string().nullable(),
  username: z.string(),
  displayName: z.string().nullable(),
  userId: z.string().nullable(), // numeric GitLab user id; null until the account exists
  /** The §8.2 lifecycle vocabulary the binding uses plus the §24.3 authority
   *  state, so the console translates one set. */
  state: GitlabAccountStateSchema,
  stateReason: z.string().nullable(),
  /** `retiring` once the agent's last project in the group went away (§7.2). */
  lifecycle: z.enum(['active', 'retiring']),
  /** The bound projects this account is a member of. The console manages a project where it is
   *  used, so this says only WHICH — enough to tell an orphaned binding from a held one. */
  bindingIds: z.array(z.string())
})
export type GitlabOrgAccountDtoT = z.infer<typeof GitlabOrgAccountDto>

export const GitlabOrgAccountListDto = z.object({
  accounts: z.array(GitlabOrgAccountDto),
  /** Whether account convergence still owes this organization work: an account mid-flight, a
   *  membership no consumer justifies, or a consumer with none yet. The console cannot judge
   *  this — it cannot see an agent's hooks or workspace — so it polls on this answer. */
  converging: z.boolean()
})

// ── gitea (gitea-integration.md §4, §5, §12) ─────────────────────────────────
/** The organization's Gitea bot connection — identity facts only, NEVER the token. */
export const GiteaConnectionDto = z.object({
  id: z.string(),
  botUserId: z.string(), // numeric Gitea user id, losslessly as a string
  botUsername: z.string(),
  botDisplayName: z.string().nullable(),
  state: z.enum(['connected', 'token_rejected', 'disconnecting']),
  connectedBy: z.string().nullable(), // AgentConnect user id; null after user deletion
  credentialEpoch: z.string(),
  /** Managed repositories this connection administers; removal walks each one (§6). */
  boundRepositories: z.number().int(),
  /** The instance this deployment talks to (§3) — the same for every connection. */
  instanceUrl: z.string(),
  /** What the instance last reported through this connection; null until first contact. */
  instanceVersion: z.string().nullable(),
  instanceVersionSupported: z.boolean().nullable(),
  /** The product that version names (§3), so the console draws its mark; `gitea` until first contact. */
  instanceProduct: z.enum(['gitea', 'forgejo']),
  /** The `MAJOR.MINOR` floor this deployment enforces, so the console names it. */
  instanceVersionFloor: z.string(),
  /** The token scopes the connect step verifies (§4.1); the console shows them beside the input. */
  requiredScopes: z.array(z.string()),
  lastVerifiedAt: z.string().nullable(),
  createdAt: z.string()
})
export type GiteaConnectionDtoT = z.infer<typeof GiteaConnectionDto>

// `instanceUrl` is the deployment's instance (§3), so the card can name it before any connection exists.
export const GiteaConnectionListDto = z.object({ connections: z.array(GiteaConnectionDto), instanceUrl: z.string() })

/** The bot token, write-only: it is verified, sealed, and never echoed by any route. */
export const ConnectGiteaBody = z.object({ token: z.string().trim().min(1).max(512) })

/** Removal walks every binding first (§6): `removed` is true only once the row itself is gone. */
export const GiteaConnectionDeleteDto = z.object({
  removed: z.boolean(),
  /** Bindings still parked in cleanup_pending, whose webhook removal is owed. */
  pendingRepositories: z.number().int(),
  connection: GiteaConnectionDto.nullable()
})

/** One repository the bot administers, for the picker (§6) — metadata only. */
export const GiteaRepositoryDto = z.object({
  repoId: z.string(), // numeric id, losslessly as a string
  path: z.string(), // current owner/repo — display only
  cloneUrl: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  private: z.boolean()
})

export const GiteaRepositoryListDto = z.object({ repositories: z.array(GiteaRepositoryDto) })

/** One managed repository binding — the §5 lifecycle states, no secret material. */
export const GiteaRepositoryBindingDto = z.object({
  id: z.string(),
  connectionId: z.string(),
  repoId: z.string(),
  repoPath: z.string(),
  cloneUrl: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  state: z.enum(['provisioning', 'ready', 'admin_degraded', 'runtime_degraded', 'cleanup_pending']),
  /** `token_rejected`, `admin_lost`, `webhook_unverified`, or another bounded repair category. */
  stateReason: z.string().nullable(),
  /** The managed webhook's state (§7). `not_needed` is NORMAL — no enabled trigger wants ingress. */
  webhookState: z.enum(['not_needed', 'installed', 'repairing', 'failed']),
  /** When the relay last verified a delivery for this repository; null until the test delivery arrived. */
  lastVerifiedDeliveryAt: z.string().nullable(),
  createdAt: z.string()
})
export type GiteaRepositoryBindingDtoT = z.infer<typeof GiteaRepositoryBindingDto>

export const GiteaRepositoryBindingListDto = z.object({ bindings: z.array(GiteaRepositoryBindingDto) })

export const CreateGiteaRepositoryBody = z.object({
  repoId: z.string().regex(/^[1-9]\d*$/) // numeric id as a string; the server re-fetches and validates
})

/** The rotation outcome (§7): `promoted` says whether the relay already verified a delivery under the successor's key and retired the old webhook. */
export const GiteaWebhookRotationDto = z.object({
  rotated: z.boolean(),
  promoted: z.boolean(),
  reason: z.string().nullable()
})

// ── azure devops (azure-devops-integration.md §3, §5, §8) ────────────────────
/** One Azure DevOps connection — identity facts only, NEVER a secret or token. */
export const AzureDevOpsConnectionDto = z.object({
  id: z.string(),
  organization: z.string(),
  organizationInstanceId: z.string(),
  tenantId: z.string(),
  identityId: z.string(),
  identityName: z.string().nullable(),
  credentialSource: z.enum(['deployment', 'own']),
  /** The own application's client ID; null for the deployment application. */
  clientId: z.string().nullable(),
  state: z.enum(['connected', 'degraded']),
  stateReason: z.enum(['secret_rejected', 'access_revoked', 'repository_unavailable']).nullable(),
  credentialEpoch: z.string(),
  boundRepositories: z.number().int(),
  connectedBy: z.string().nullable(),
  lastVerifiedAt: z.string().nullable(),
  createdAt: z.string()
})
export type AzureDevOpsConnectionDtoT = z.infer<typeof AzureDevOpsConnectionDto>

export const AzureDevOpsConnectionListDto = z.object({
  connections: z.array(AzureDevOpsConnectionDto),
  /** Whether the deployment's Microsoft application can connect, so the card offers Connect with Microsoft. */
  deploymentApplication: z.boolean()
})

const AzureDevOpsOrganizationName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/, 'expected an Azure DevOps organization name')

/** "Use your own application instead" (§3.2): the secret is write-only — verified, sealed, never echoed. */
export const ConnectAzureDevOpsBody = z.strictObject({
  organization: AzureDevOpsOrganizationName,
  tenantId: z.guid(),
  clientId: z.guid(),
  clientSecret: z.string().trim().min(1).max(1024)
})

export const ReplaceAzureDevOpsSecretBody = z.strictObject({ clientSecret: z.string().trim().min(1).max(1024) })

/** One repository the identity can see (§5), keyed by GUID; `repoId` is set once it was ever bound on this deployment. */
export const AzureDevOpsRepositoryDto = z.object({
  repositoryId: z.string(),
  projectId: z.string(),
  path: z.string(), // {organization}/{project}/{repository}, decoded — display only
  cloneUrl: z.string(),
  defaultBranch: z.string().nullable(),
  repoId: z.string().nullable(),
  /** The binding through this connection, when the repository is bound; an unbound row is bound on save. */
  bindingId: z.string().nullable()
})

export const AzureDevOpsRepositoryListDto = z.object({ repositories: z.array(AzureDevOpsRepositoryDto) })

/** One bound repository (§5): a catalog row and an identity, no webhook. */
export const AzureDevOpsRepositoryBindingDto = z.object({
  id: z.string(),
  connectionId: z.string(),
  repoId: z.string(),
  repositoryId: z.string(),
  projectId: z.string(),
  repoPath: z.string(),
  cloneUrl: z.string(),
  defaultBranch: z.string().nullable(),
  state: z.enum(['ready', 'runtime_degraded']),
  stateReason: z.enum(['secret_rejected', 'access_revoked', 'repository_unavailable']).nullable(),
  /** Why the service hook subscriptions are not known to deliver (§11.2); null when healthy or when no trigger needs them. */
  hookReason: z
    .enum(['webhook_unverified', 'triggers_not_allowed', 'relay_url_unconfigured', 'subscriptions_failed'])
    .nullable(),
  /** When the relay last verified a delivery for this repository. */
  lastVerifiedDeliveryAt: z.string().nullable(),
  /** The subscriptions the Control Plane manages for it: one per delivery kind its triggers need. */
  subscriptions: z.array(z.object({ kind: z.string(), status: z.string().nullable() })),
  createdAt: z.string()
})
export type AzureDevOpsRepositoryBindingDtoT = z.infer<typeof AzureDevOpsRepositoryBindingDto>

export const AzureDevOpsRepositoryBindingListDto = z.object({ bindings: z.array(AzureDevOpsRepositoryBindingDto) })

/** A rotation's progress (§11.2): promotion follows the first delivery verified under the next key once every subscription switched. */
export const AzureDevOpsHookKeyRotationDto = z.object({
  rotated: z.boolean(),
  switched: z.number().int(),
  total: z.number().int(),
  reason: z.string().nullable()
})

/** Connect with Microsoft (§3.2 step 1); a connection id starts Manage project access for that connection. */
export const StartAzureDevOpsConnectBody = z.strictObject({
  connectionId: z.uuid().optional().describe('An existing connection made with Microsoft: Manage project access.')
})
export const AzureDevOpsAuthorizeDto = z.object({
  authorizeUrl: z.url().describe('Microsoft’s sign-in page to send the browser to.')
})
export const AzureDevOpsConnectCallbackBody = z.strictObject({
  state: z.string().min(1).max(2048).describe('The state Microsoft returned to the connect page.'),
  code: z.string().min(1).max(4096).optional().describe('The authorization code, when Microsoft returned one.'),
  error: z.string().max(256).optional().describe('The error Microsoft returned instead of a code.'),
  error_description: z.string().max(4096).optional().describe('Microsoft’s description of that error.')
})
export const AzureDevOpsConnectFlowDto = z.object({
  flowId: z.string().describe('Names the flow in the paths of the later steps.'),
  ticket: z
    .string()
    .describe(
      'An opaque, encrypted, short-lived ticket sent back as the `x-azure-devops-flow-ticket` header; the Control Plane keeps no copy.'
    ),
  tenantId: z.string(),
  connectionId: z.string().nullable().describe('Set for Manage project access.'),
  organization: z.string().nullable().describe('Set for Manage project access: the connection’s organization.'),
  expiresAt: z.string()
})
/** The flow ticket rides in a header, never the path, so it stays out of request logs. */
export const AzureDevOpsFlowHeaders = z.object({ 'x-azure-devops-flow-ticket': z.string().min(1).max(16_384) })
export const AzureDevOpsFlowParams = z.object({ flow: z.uuid() })
export const AzureDevOpsMemberOrganizationsDto = z.object({
  organizations: z.array(z.object({ id: z.string(), name: z.string() }))
})
export const ChooseAzureDevOpsOrganizationBody = z.strictObject({ organization: AzureDevOpsOrganizationName })
export const AzureDevOpsProjectsDto = z.object({
  ticket: z.string().describe('The ticket with the organization recorded; send it with the next step.'),
  organization: z.string(),
  projects: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      access: z
        .object({ group: z.enum(['readers', 'contributors']), allowTriggers: z.boolean() })
        .optional()
        .describe(
          'What the application already holds in the project; absent when it holds nothing or it cannot be read.'
        )
    })
  ),
  allProjects: z
    .object({ group: z.enum(['readers', 'contributors']), allowTriggers: z.boolean() })
    .optional()
    .describe('Access to every project, including ones created later, when the application holds it.')
})
export const ApplyAzureDevOpsProjectsBody = z
  .strictObject({
    projects: z
      .array(
        z.strictObject({
          projectId: z.guid(),
          group: z.enum(['readers', 'contributors']),
          allowTriggers: z
            .boolean()
            .optional()
            .describe(
              'Allow triggers (§11.1): give the application View and Edit subscriptions on the project. Absent ⇒ on for Contributors, off for Readers.'
            )
        })
      )
      .max(100),
    allProjects: z
      .strictObject({ group: z.enum(['readers', 'contributors']), allowTriggers: z.boolean() })
      .optional()
      .describe('Every project, including ones created later, granted at the organization roots.')
  })
  .refine((body) => body.projects.length > 0 || body.allProjects !== undefined, {
    message: 'choose at least one project, or all projects'
  })
export const AzureDevOpsMembershipDto = z.object({
  projectId: z.string(),
  projectName: z.string(),
  group: z.enum(['readers', 'contributors']),
  outcome: z.enum(['added', 'already_member', 'refused', 'failed', 'group_missing', 'not_attempted'])
})
export const AzureDevOpsTriggerGrantDto = z.object({
  projectId: z.string(),
  projectName: z.string(),
  outcome: z.enum(['granted', 'refused', 'failed'])
})
export const AzureDevOpsConnectResultDto = z.object({
  connection: AzureDevOpsConnectionDto,
  memberships: z.array(AzureDevOpsMembershipDto),
  /** One entry per project with Allow triggers on; a refusal does not fail the step. */
  triggers: z.array(AzureDevOpsTriggerGrantDto),
  /** What is left to do by hand, such as Allow triggers the caller's role could not grant. */
  checklist: z.array(z.string()).optional()
})

export const GithubAppDto = z.object({
  enabled: z.boolean(),
  /** github.com/apps/<slug>; null when the feature is disabled. */
  slug: z.string().nullable(),
  appId: z.number().nullable(), // GitHub-side App id; its logo is avatars.githubusercontent.com/in/<appId>
  /** `https://github.com/apps/<slug>/installations/new?state=…` — one-shot, org-bound. */
  installUrl: z.string().nullable()
})

/** An organization GitHub App (github-app-git-credentials.md §Organization GitHub Apps): one agent at a time, free when `agentId` is null. */
export const GithubOrgAppDto = z.object({
  id: z.string(),
  appId: z.number(), // GitHub-side App id
  slug: z.string(), // github.com/apps/<slug>; the bot login is `<slug>[bot]`
  botUserId: z.number().nullable(),
  agentId: z.string().nullable(), // the agent working through it; null ⇒ free
  /** Live installations of this App. */
  installations: z.array(
    z.object({
      id: z.string(),
      installationId: z.number(),
      accountLogin: z.string(),
      accountType: z.string(),
      repositorySelection: z.string(),
      suspended: z.boolean()
    })
  ),
  createdAt: z.string() // ISO-8601
})
export const GithubOrgAppListDto = z.array(GithubOrgAppDto)
export const AgentGithubAppDto = z.object({ app: GithubOrgAppDto.nullable() })
/** What the agent works on through GitHub, and whether one App reaches each. */
export const GithubAppCoverageItemDto = z.object({
  target: z.string(), // `owner/repo`, or an account login for installation-wide grants and reviews
  kind: z.enum(['workspace', 'repository', 'review', 'installation']),
  covered: z.boolean()
})
export const GithubAppCoverageDto = z.object({ coverage: z.array(GithubAppCoverageItemDto) })
export const SwitchAgentGithubAppBody = z.object({
  /** A free organization App, or null for the built-in App. */
  githubAppId: z.string().uuid().nullable()
})
export const GithubAppSwitchRefusedDto = z.object({
  error: z.string(),
  statusCode: z.number(),
  message: z.string(),
  reason: z.enum(['not_covered', 'app_in_use', 'agent_changed']),
  coverage: z.array(GithubAppCoverageItemDto).optional()
})
/** The form to POST to GitHub: `manifest` as JSON in a field named `manifest`, to `action`. */
export const GithubAppManifestDto = z.object({ action: z.string(), manifest: z.record(z.string(), z.unknown()) })

/** One installation of the deployment App, claimed by this org. Infrastructure-class
 *  in the visibility taxonomy (like bots): org-visible, never restricted. */
export const GithubInstallationDto = z.object({
  id: z.string(), // our row id — what an agent references as provenance
  installationId: z.number(), // GitHub-side id (~1e9; well within 2^53)
  accountLogin: z.string(),
  accountType: z.string(), // "Organization" | "User"
  repositorySelection: z.string(), // "all" | "selected"
  suspended: z.boolean(),
  /** GitHub's live verdict for whether this installation has accepted the
   *  App's latest permission set. `unknown` is a transient upstream failure. */
  permissionsStatus: z.enum(['current', 'outdated', 'unknown']),
  /** Installation-effective permission returned by GitHub, independent of the
   * App-level outdated probe. Legacy `{}` is unknown and fails closed. */
  pullRequestsPermission: z.enum(['read', 'write', 'missing', 'unknown']),
  checksPermission: z.enum(['write', 'missing', 'unknown']),
  /** Canonical GitHub installation settings page — GitHub itself enforces who
   *  may approve updated permissions or reinstall the App. */
  settingsUrl: z.string().url(),
  createdAt: z.string() // ISO-8601
})
export const GithubInstallationListDto = z.array(GithubInstallationDto)

/** Repo-picker row (`GET /installation/repositories` passthrough, trimmed). */
export const GithubRepoDto = z.object({
  repoId: z.string(), // GitHub numeric id as a lossless wire string
  fullName: z.string(), // owner/repo
  private: z.boolean(),
  /** Preselect this in the branch picker — never assume 'main'. */
  defaultBranch: z.string(),
  description: z.string().nullable(),
  /** Last push (falls back to updated_at) — the picker's "updated 3d ago" line. */
  updatedAt: z.string().nullable()
})
export const GithubRepoPageDto = z.object({
  repos: z.array(GithubRepoDto),
  /** Total the installation can reach (GitHub `total_count`) — drives pager UI. */
  totalCount: z.number(),
  /** Public rows are still returned; this tells the picker why private rows
   *  are absent and lets it offer the explicit Profile-linking action. */
  privateReposHidden: z.boolean()
})

export const GithubBranchListDto = z.array(z.object({ name: z.string() }))

/** The caller's own effective access to one repo (per-user authz preflight).
 *  Served only when the identity-assertion gate is configured — the console
 *  treats a 404 on this route as "no per-user gating on this deployment". */
export const GithubRepoAccessDto = z.object({
  permission: z.enum(['admin', 'write', 'read', 'none']),
  canRead: z.boolean(),
  canWrite: z.boolean(),
  /** Public read may succeed without a linked GitHub identity. This remains
   *  true so write controls can explain what the caller must link. */
  identityRequired: z.boolean()
})

export const GithubRepoPageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(100)
})

export const GithubOwnerRepoParam = z.object({ id: z.string(), owner: z.string(), repo: z.string() })

// ── agent repo authorizations (issue #457, agent-multi-repo-authorization.md) ─
/** Access tier of one grant: `comment` = contents:read + issues/PR:write (the
 *  hook write-back shape); `read`/`write` are uniform across capabilities. */
export const RepoAccessDto = z.enum(['read', 'comment', 'write'])
/** How a session stands in the repository (multi-repository-workspaces.md decision 13): `always` clones it as a
 *  secondary root, `decision` offers it to the per-session selector, `on-demand` grants credentials only. */
export const RepoMaterializationDto = RepoMaterialization

/** One explicit repository grant on an agent (the Repositories card). */
export const AgentRepoAuthDto = z.object({
  id: z.string(),
  /** The host that numbers `repoId` — identity is the pair, never the id alone (§8.1). */
  provider: z.enum(CODE_HOST_PROVIDERS),
  repoId: z.string(), // rename-proof numeric repository/project id
  repoFullName: z.string(), // owner/repo as GitHub cases it, or the GitLab project path (refreshed on rename)
  access: RepoAccessDto,
  materialize: RepoMaterializationDto,
  createdBy: z.string().nullable(), // app_user id (member directory resolves display)
  createdAt: z.string(), // ISO-8601
  /** Set while re-attestation finds the grant's attester below its tier or its repository out of the installation's reach; the grant is not honored meanwhile. */
  stale: z
    .object({
      since: z.string(), // ISO-8601
      reason: z.enum(['access_lost', 'identity_unlinked', 'attester_removed', 'repository_unreachable'])
    })
    .nullable(),
  /** The connection an `azure-devops` grant is served through (azure-devops-integration.md §3.2); absent on every other host. */
  connectionId: z.string().optional()
})
export const AgentRepoAuthListDto = z.array(AgentRepoAuthDto)
export type AgentRepoAuthDtoT = z.infer<typeof AgentRepoAuthDto>

/** `POST /agents/:agentId/repos` — one arm per code host, keyed by `provider`.
 *  A github repository is named by full name and the server resolves its numeric id
 *  through an org installation; a gitlab project is named by the numeric project id
 *  alone (§10.1 — the client never supplies facts, and a namespaced project path is
 *  not `owner/repo` shaped).
 *
 *  Plain `z.union`, not `discriminatedUnion`: `provider` STAYS OPTIONAL on the github
 *  arm because the published body never carried it, and a versioned surface must not
 *  400 yesterday's valid body — a defaulted discriminator does not match an absent key. */
export const CreateAgentRepoAuthBody = z.union([
  z.strictObject({
    provider: z.literal('gitlab'),
    projectId: z.string().regex(/^[1-9]\d*$/),
    access: RepoAccessDto.default('read'),
    materialize: RepoMaterializationDto.default('always')
  }),
  // A managed Gitea repository by its numeric id (gitea-integration.md §5); the tier is a local clamp only.
  z.strictObject({
    provider: z.literal('gitea'),
    repoId: z.string().regex(/^[1-9]\d*$/),
    access: RepoAccessDto.default('read'),
    materialize: RepoMaterializationDto.default('always')
  }),
  // An Azure DevOps repository by GUID through one connection (azure-devops-integration.md §5); it is bound on first use.
  z.strictObject({
    provider: z.literal('azure-devops'),
    connectionId: z.uuid(),
    repositoryId: z.guid(),
    access: RepoAccessDto.default('read'),
    materialize: RepoMaterializationDto.default('always')
  }),
  z.strictObject({
    provider: z.literal('github').default('github'),
    repoFullName: z
      .string()
      .trim()
      .regex(/^[^/\s]+\/[^/\s]+$/, 'expected "owner/repo"'),
    access: RepoAccessDto.default('read'),
    materialize: RepoMaterializationDto.default('always')
  })
])

/** `PATCH /agents/:agentId/repos/:repoAuthId` — raise an existing grant's tier and/or change how it materializes. */
export const UpdateAgentRepoAuthBody = z
  .strictObject({ access: RepoAccessDto.optional(), materialize: RepoMaterializationDto.optional() })
  .refine((b) => b.access !== undefined || b.materialize !== undefined, { message: 'nothing to update' })

export const AgentRepoAuthParam = z.object({ agentId: z.string(), repoAuthId: z.string() })

// ── agent installation grants (agent-multi-repo-authorization.md decision 10) ─
/** How an installation grant materializes (multi-repository-workspaces.md decision 14): never `always`, so the schema refuses it. */
export const InstallationMaterializationDto = z.enum(['decision', 'on-demand'])

/** One installation grant on an agent: every repository the installation covers, at one tier. */
export const AgentInstallationAuthDto = z.object({
  id: z.string(),
  provider: z.literal('github'),
  installationId: z.number(), // GitHub-side id, as the organization's installation list reports it
  accountLogin: z.string(),
  access: RepoAccessDto,
  materialize: InstallationMaterializationDto,
  createdBy: z.string().nullable(), // app_user id (member directory resolves display)
  createdAt: z.string() // ISO-8601
})
export const AgentInstallationAuthListDto = z.array(AgentInstallationAuthDto)
export type AgentInstallationAuthDtoT = z.infer<typeof AgentInstallationAuthDto>

/** `POST /agents/:agentId/installations` — one of the organization's installations by its GitHub-side id. */
export const CreateAgentInstallationAuthBody = z.strictObject({
  installationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  access: RepoAccessDto.default('read'),
  materialize: InstallationMaterializationDto.default('on-demand')
})

/** `PATCH /agents/:agentId/installations/:id` — raise the tier and/or change how it materializes. */
export const UpdateAgentInstallationAuthBody = z
  .strictObject({ access: RepoAccessDto.optional(), materialize: InstallationMaterializationDto.optional() })
  .refine((b) => b.access !== undefined || b.materialize !== undefined, { message: 'nothing to update' })

export const AgentInstallationAuthParam = z.object({ agentId: z.string(), id: z.string() })

// ── trusted users (webhook-triggers-and-github-events.md, "Trusted users") ──
/** One vouched-for user on the hook's repository. `actorId` is the host's numeric user id — the
 *  authority the gates match; `login` is display only and refreshes on re-add. */
export const TrustedActorDto = z.object({
  id: z.string(),
  provider: z.enum(CODE_HOST_PROVIDERS),
  repoId: z.string(), // rename-proof numeric repository/project id the list belongs to
  actorId: z.string(),
  login: z.string(),
  addedBy: z.string().nullable(), // app_user id (member directory resolves display)
  createdAt: z.string() // ISO-8601
})
export const TrustedActorListDto = z.array(TrustedActorDto)
export type TrustedActorDtoT = z.infer<typeof TrustedActorDto>
/** `POST /hooks/:hookId/trusted-actors` — the login as the maintainer knows it; the server resolves the id. */
export const AddTrustedActorBody = z.strictObject({ login: z.string().trim().min(1).max(100) })
export const TrustedActorHookParam = z.object({ hookId: z.string() })
export const TrustedActorParam = z.object({ hookId: z.string(), actorId: z.string() })

// ── me (the caller's own profile) ────────────────────────────────────────
/** `GET /me` / `PATCH /me` — the signed-in user. */
export const MeDto = z.object({
  userId: z.string(),
  /** Immutable through this surface — the OIDC provider owns it. Null while
   *  only a synthetic placeholder is known. */
  email: z.string().nullable(),
  name: z.string().nullable(), // displayName
  /** Active avatar URL: a custom uploaded photo when present, otherwise the OIDC `picture` claim. */
  picture: z.string().nullable(),
  /** Whether the active preference is a user-uploaded photo (rather than the OIDC fallback). */
  pictureCustom: z.boolean(),
  /** Whether this deployment has the object store required to upload profile photos. */
  pictureUploadEnabled: z.boolean()
})

/** `PATCH /me` — display name only. STRICT on purpose: email (and any unknown
 * field) is not modifiable — a request carrying `email` must 400, not be silently
 * dropped. Profile-photo bytes have a dedicated raw-image route. */
export const UpdateMeBody = z.strictObject({
  name: z.string().trim().min(1).max(120)
})

// ── closed-beta admission (`/me/access`, `/waitlist*`) — waitlist-and-login.md ──
/** `GET /me/access` — the signed-in user's admission state. `status` drives the
 *  console's post-login routing (§5): `active` ⇒ enter the app; anything else ⇒
 *  `/waitlist`. When `waitlistMode` is false the status is always `active`. `email`
 *  is the user's VERIFIED address read from trusted persistence (null when only a
 *  synthetic placeholder is known); it is NEVER taken from a request header (§8). */
export const MeAccessDto = z.object({
  waitlistMode: z.boolean(),
  status: z.enum(['active', 'approved', 'pending', 'none']),
  activated: z.boolean(), // User.activatedAt != null
  orgCount: z.number().int(),
  email: z.string().nullable()
})

/** `POST /waitlist` applicant intake — self-submitted context stored as a note on the
 *  entry (waitlist-and-login.md §5). The email is NEVER taken from here — it always
 *  comes from the verified OIDC identity; these are just applicant metadata for the
 *  admin app. Name / company / team-size / at least one platform are REQUIRED (the
 *  console form gates them, and this contract mirrors that); only the use-case is
 *  optional. Unknown fields are stripped. Auth runs in `preValidation` so an
 *  unauthenticated caller is rejected BEFORE this schema validates (auth-first). */
export const WaitlistJoinBody = z.object({
  name: z.string().trim().min(1).max(120),
  company: z.string().trim().min(1).max(120),
  /**
   * DECIDED (audit F11): marketing intake TRACKS THE REGISTRY.
   *
   * The question this answers is "which of the platforms AgentConnect serves
   * will your team use", so its vocabulary is the served set — there is no
   * separate marketing vocabulary here, no demand-signal option for a platform
   * we do not run, and no served platform deliberately withheld. The hand copy
   * proved that by drifting: it stayed at three ids after Feishu shipped, so a
   * Feishu team simply could not say so, and the `.max(3)` cap was a second
   * spelling of the same count. Both now come from the registry declaration.
   *
   * Widening is the safe direction for an intake enum — the server accepts a
   * superset of what any client sends, so a console still offering three
   * chips keeps working. (The console's own chip list is web-owned and is
   * still three; that is a display gap, not a rejection.)
   */
  platform: z.array(z.enum(CP_PLATFORM_IDS)).min(1).max(CP_PLATFORM_IDS.length),
  teamSize: z.string().trim().min(1).max(40),
  useCase: z.string().trim().max(2000).optional()
})
export type WaitlistJoinBodyT = z.infer<typeof WaitlistJoinBody>

/** `POST /waitlist` response — the entry status after adding the caller (their own
 *  verified email is used; the body is optional applicant metadata only). */
export const WaitlistJoinDto = z.object({
  status: z.enum(['pending', 'approved', 'rejected'])
})

/** `POST /waitlist/redeem` — the join-link plaintext token from the activation URL. */
export const WaitlistRedeemBody = z.object({
  token: z.string().min(1).max(200),
  /**
   * The OIDC subject the CLIENT believes it is redeeming as. Optional, and never a
   * credential — the identity still comes from the verified bearer. It exists because
   * a browser's token store is shared across tabs: another tab can sign in as a
   * different account between the moment the activation page established its identity
   * and the moment this request is sent, and a bearer (email-less) link would happily
   * activate that other account. When present and it disagrees with the token's `sub`,
   * the request is refused rather than redeemed as somebody else.
   */
  expectSubject: z.string().min(1).max(255).optional()
})

/** `POST /waitlist/redeem` success — the user is now a formal (activated) user. */
export const WaitlistRedeemDto = z.object({
  activated: z.literal(true)
})

// ── personal API keys (`/me/keys` — the caller's own credentials) ───────────
/** What a key may do (daemon-api-key-auth.md §6): `full` is the default; `read` admits reads only; `agent:chat` admits the agent chat API for the selected agents. */
export const ApiKeyPermissionDto = z.enum(['full', 'read', 'agent:chat'])

/** The permission and, for an agent-level permission, the agent selection a key carries. `full` and `read` always cover every agent. */
const ApiKeyPermissionFields = {
  permission: ApiKeyPermissionDto,
  allAgents: z.boolean(),
  agentIds: z.array(z.string())
}

/** A selected agent as the key list names it; a deleted agent's row is already gone. */
export const ApiKeyAgentRefDto = z.object({ id: z.string(), name: z.string(), displayName: z.string().nullable() })

/** Console view of a personal key — never the secret/hash; carries the org it
 *  acts in (a user's keys span every org they belong to). */
export const UserApiKeyDto = z.object({
  id: z.string(),
  displayTail: z.string(),
  name: z.string().nullable(),
  orgId: z.string(),
  orgSlug: z.string(),
  orgName: z.string().nullable(), // null ⇒ the console falls back to the slug
  ...ApiKeyPermissionFields,
  agents: z.array(ApiKeyAgentRefDto),
  createdAt: z.string(), // ISO-8601
  lastUsedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable()
})
export const UserApiKeyListDto = z.array(UserApiKeyDto)

/** `POST /me/keys` response — the one-time plaintext (shown once, never retrievable). */
export const MintedUserKeyDto = z.object({
  apiKeyId: z.string(),
  apiKey: z.string(),
  displayTail: z.string(),
  ...ApiKeyPermissionFields
})

const KeyMintFields = {
  name: z.string().trim().min(1).max(120).optional(),
  // Bounded fixed lifetime, or `null` for a non-expiring key. The UI defaults to 90.
  expiresInDays: z.number().int().min(1).max(365).nullable().default(90),
  permission: ApiKeyPermissionDto.default('full'),
  // Required for an agent-level permission (`all`, or agent ids in the key's org); rejected for `full` and `read`, which cover every agent.
  agents: z.union([z.literal('all'), z.array(z.string().uuid()).min(1).max(200)]).optional()
}

function refineKeySelection(body: { permission: string; agents?: unknown }, ctx: z.RefinementCtx): void {
  const agentLevel = body.permission === 'agent:chat'
  if (agentLevel && body.agents === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['agents'],
      message: `agents is required for the ${body.permission} permission`
    })
  }
  if (!agentLevel && body.agents !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['agents'], message: `agents applies only to an agent-level permission` })
  }
}

/** `POST /me/keys` body — mint a personal key in ONE of the caller's orgs. The
 *  key then acts as the caller, with their role, in that org. */
export const CreateUserKeyBody = z
  .object({
    orgId: z.string().min(1), // must be an org the caller is a member of (verified in the route)
    ...KeyMintFields
  })
  .superRefine(refineKeySelection)

/** `POST /service-accounts/:id/keys` body — the `/me/keys` mint without `orgId`, which the path fixes. */
export const CreateServiceAccountKeyBody = z.object(KeyMintFields).superRefine(refineKeySelection)

/** `PATCH /me/keys/:id` body — settings only, never the secret; `name: null` clears; the route judges `agents` against the permission after the edit. */
export const UpdateUserKeyBody = z
  .object({
    name: z.string().trim().min(1).max(120).nullable().optional(),
    expiresInDays: z.number().int().min(1).max(365).nullable().optional(),
    permission: ApiKeyPermissionDto.optional(),
    agents: z.union([z.literal('all'), z.array(z.string().uuid()).min(1).max(200)]).optional()
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), { message: 'nothing to change' })

// ── members + orgs (Settings page, org picker) ───────────────────────────
/** Membership role (Prisma `OrgRole`): owner | collaborator | viewer (§3.2). */
export const MemberRole = z.enum(['owner', 'collaborator', 'viewer'])

/** One org member — the membership joined with its user. Never `oidcSubject`. */
export const MemberDto = z.object({
  userId: z.string(),
  email: z.string().nullable(), // real email; null while only a synthetic placeholder is known
  name: z.string().nullable(), // displayName
  picture: z.string().nullable(), // OIDC `picture` avatar URL; null until they've signed in with one
  role: MemberRole,
  isCurrentUser: z.boolean(),
  joinedAt: z.string() // ISO-8601 — when they joined THIS org
})
export const MemberListDto = z.array(MemberDto)

/** `GET /members/:id/removal-preview` — what leaving/removal would do, for the
 *  confirmation dialog. Advisory: nothing is locked, and the real decision is
 *  re-derived inside the DELETE transaction. */
export const MemberRemovalPreviewDto = z.object({
  // Added only to Selected audiences that would otherwise become empty. Null
  // when removal would be refused anyway (the final owner has no successor).
  replacement: MemberDto.nullable(),
  resources: z.array(
    z.object({
      kind: z.enum(['agent', 'daemon', 'cron', 'mcpProvider', 'skillSource', 'decision', 'computer']),
      // Selected resources whose explicit audience contains the departing member.
      selected: z.number().int(),
      // The subset with no other current member; `replacement` is added to these.
      reassigned: z.number().int()
    })
  ),
  // Chat access that ends with the membership: bots bound to the member, and DM conversations opened for them.
  chat: z.object({ bots: z.number().int(), directMessages: z.number().int() })
})

/** `PATCH /members/:id` — change a member's role (owner-only; multiple owners OK). */
export const UpdateMemberBody = z.object({
  role: MemberRole
})

/** A service account is never an owner (daemon-api-key-auth.md §6). */
export const ServiceAccountRole = z.enum(['collaborator', 'viewer'])

/** One service account; `name` is fixed because it is part of `email`. */
export const ServiceAccountDto = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  displayName: z.string(),
  role: ServiceAccountRole,
  createdAt: z.string() // ISO-8601
})
export const ServiceAccountListDto = z.array(ServiceAccountDto)

/** `POST /service-accounts` — `name` becomes the fixed address `<name>-<6 random>@sa.agentconnect.md`. */
export const CreateServiceAccountBody = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(23)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lowercase letters, digits, and single hyphens'),
  role: ServiceAccountRole.default('collaborator')
})

/** `PATCH /service-accounts/:id` — the display name and role; the name is fixed. */
export const UpdateServiceAccountBody = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    role: ServiceAccountRole.optional()
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), { message: 'nothing to change' })

/** `…/service-accounts/:id/keys/:keyId` path params. */
export const ServiceAccountKeyParam = z.object({ id: z.string(), keyId: z.string() })

/** `POST /members` — add a member directly by email (owner-only; no email sent).
 *  An unknown address becomes an invited user row, claimed on first SSO sign-in. */
export const AddMemberBody = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  role: MemberRole.default('collaborator')
})

// One fixed-policy link per org: collaborator, seven days, unlimited users.
export const OrgInviteLinkDto = z.object({
  id: z.string(),
  displayTail: z.string(),
  status: z.enum(['active', 'expired', 'revoked']),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  createdAt: z.string()
})

/** `POST /invite-links` reveals the token exactly once. */
export const CreatedOrgInviteLinkDto = OrgInviteLinkDto.extend({ token: z.string() })

/** No policy knobs: role and seven-day lifetime are deliberately server-fixed. */
export const CreateOrgInviteLinkBody = z.object({}).strict()

// A domain an organization claims for single sign-on, with the DNS record that proves it.
export const OrgSsoDomainDto = z.object({
  id: z.string(),
  domain: z.string(),
  status: z.enum(['pending', 'verified']),
  record: z.object({ type: z.literal('TXT'), name: z.string(), value: z.string() }),
  challengeExpiresAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  lastCheckedAt: z.string().nullable(),
  lastCheckOk: z.boolean().nullable()
})
export type OrgSsoDomainDtoT = z.infer<typeof OrgSsoDomainDto>

// The service-provider values an owner enters at the identity provider; which pair depends on the protocol.
export const OrgSsoServiceProviderDto = z.union([
  z.object({ redirectUri: z.string() }),
  z.object({ assertionConsumerServiceUrl: z.string(), entityId: z.string() })
])

// `settings` and `needsConfiguration` are read from the identity service only by an owner's GET; other responses carry null and false.
export const OrgSsoConnectionDto = z.object({
  id: z.string(),
  /** The identity service's connector, which a direct sign-in through the connection names. */
  connectorId: z.string(),
  protocol: z.enum(['oidc', 'saml']),
  status: z.enum(['draft', 'tested', 'active']),
  tested: z.boolean(),
  testedAt: z.string().nullable(),
  activatedAt: z.string().nullable(),
  /** Set while members inside the verified domains must open the organization from a session signed in through the connection. */
  enforcedAt: z.string().nullable(),
  configChangedAt: z.string(),
  serviceProvider: OrgSsoServiceProviderDto,
  needsConfiguration: z.boolean(),
  settings: z
    .union([
      z.object({ issuer: z.string(), clientId: z.string(), scope: z.string(), hasClientSecret: z.boolean() }),
      z.object({
        metadataUrl: z.string().nullable(),
        metadata: z.string().nullable(),
        attributeMapping: z.object({
          id: z.string().optional(),
          email: z.string().optional(),
          name: z.string().optional()
        })
      })
    ])
    .nullable()
})
export type OrgSsoConnectionDtoT = z.infer<typeof OrgSsoConnectionDto>

export const OrgMemberSourceDto = z.enum(['invite', 'domain'])

export const PutOrgMemberSourceBody = z.strictObject({ memberSource: OrgMemberSourceDto })

export const OrgMemberSourceStateDto = z.object({ memberSource: OrgMemberSourceDto })

/** `connection` is null until one is configured, and on a deployment that cannot manage connections. */
export const OrgSsoStateDto = z.object({
  domains: z.array(OrgSsoDomainDto),
  /** `domain`: an account whose address is on a verified domain becomes a collaborator when it signs in. */
  memberSource: OrgMemberSourceDto,
  connection: OrgSsoConnectionDto.nullable(),
  /** Owner view of an active connection: whether this caller could enforce it now, or what stands in the way. */
  enforce: z.enum(['ready', 'outside_domains', 'sign_in_required']).optional(),
  /** Whether the organization's plan includes single sign-on; false ⇒ setting it up is refused and any connection stays inactive. */
  included: z.boolean()
})

/** The client secret is forwarded to the identity service and not kept here; an OIDC save may leave it out to keep the stored one when the issuer is unchanged. */
export const PutOrgSsoConnectionBody = z.discriminatedUnion('protocol', [
  z.strictObject({
    protocol: z.literal('oidc'),
    issuer: z.string().trim().min(1).max(2_000),
    clientId: z.string().trim().min(1).max(500),
    clientSecret: z.string().min(1).max(10_000).optional(),
    scope: z.string().trim().max(500).optional()
  }),
  z.strictObject({
    protocol: z.literal('saml'),
    metadataUrl: z.string().trim().min(1).max(2_000).optional(),
    metadata: z.string().trim().min(1).max(200_000).optional(),
    attributeMapping: z
      .strictObject({
        id: z.string().trim().min(1).max(500).optional(),
        email: z.string().trim().min(1).max(500).optional(),
        name: z.string().trim().min(1).max(500).optional()
      })
      .optional()
  })
])

export const OrgSsoServiceProviderBody = z.strictObject({ protocol: z.enum(['oidc', 'saml']) })

export const OrgSsoPreparedDto = z.object({ serviceProvider: OrgSsoServiceProviderDto })

/** The nonce is shown once; the landing page presents it after the test sign-in. */
export const OrgSsoTestDto = z.object({ nonce: z.string(), connectorId: z.string(), expiresAt: z.string() })

export const OrgSsoTestResultBody = z.object({ nonce: z.string().min(1).max(200) }).strict()

export const OrgSsoTestResultDto = z.object({ tested: z.boolean() })

/** The organizations the caller just became a member of; empty on every sign-in after the first. */
export const OrgSsoJoinDto = z.object({ joined: z.array(z.string()) })

export const SignInLookupBody = z.object({ email: z.string().min(3).max(320) }).strict()

/** `connector` is the one to start a sign-in against; null means the address signs in by the other methods. */
export const SignInLookupDto = z.object({
  connector: z.object({ connectorId: z.string() }).nullable()
})

export const AddOrgSsoDomainBody = z.object({ domain: z.string().min(1).max(253) }).strict()

/** `check` is what the lookup just found; `domain.status` only changes on `ok`. */
export const VerifiedOrgSsoDomainDto = z.object({
  domain: OrgSsoDomainDto,
  check: z.enum(['ok', 'not_found', 'mismatch', 'lookup_failed'])
})

/** Root-scoped accept body; token stays out of the request URL/access log. */
export const AcceptOrgInviteLinkBody = z.object({ token: z.string().min(1).max(256) }).strict()

export const AcceptedOrgInviteLinkDto = z.object({
  status: z.enum(['accepted', 'already_member']),
  org: z.object({ id: z.string(), slug: z.string(), name: z.string().nullable() })
})

/** Lowercase letters, digits and hyphens — the org-slug shape shown in URLs. */
const OrgSlugShape = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/, 'lowercase letters, digits and hyphens')

/** A new organization's slug: never a first segment the console or a gateway owns (`RESERVED_ORG_SLUGS`). */
export const OrgSlug = OrgSlugShape.refine((s) => !RESERVED_ORG_SLUGS.has(s), 'this name is reserved')

/** An org's display name — optional; a blank value is normalized to null (the
 *  console then falls back to the slug for display). */
export const OrgName = z
  .string()
  .trim()
  .max(80)
  .transform((s) => s || null)

/** One org from the caller's perspective (`GET /orgs`, the console picker). */
export const OrgDto = z.object({
  id: z.string(),
  /** null ⇒ the console shows `slug` instead. */
  name: z.string().nullable(),
  slug: z.string(),
  /** Console avatar descriptor; null ⇒ generated default (rendered by the org icon endpoint). */
  icon: AgentIconDto.nullable(),
  /** Applied to both directional policies when a new agent does not explicitly choose one. */
  defaultAgentVisibility: AgentCallPolicyEnum,
  /** Auto-upgrade switch that daemons created in this org from now on start with. */
  defaultDaemonAutoUpgrade: z.boolean(),
  /** Mobile push notifications leave the conversation title out. */
  pushHideTitles: z.boolean(),
  /** Console onboarding wizard done (finish OR skip) — an owner of a false org lands in the wizard. */
  onboardingCompleted: z.boolean(),
  /** Getting-started tutorial position: checklist steps passed (completed or skipped via Next). */
  gettingStartedStep: z.number().int(),
  /** Resolved URL for an uploaded `image` org icon (object-store public URL); null for
   *  glyph/default (the console renders those locally) or when no store is configured. */
  iconUrl: z.string().nullable(),
  /** Whether the object store is configured — the console shows the Upload control only when true. */
  iconUploadEnabled: z.boolean(),
  /** The CALLER's role in this org. */
  role: MemberRole,
  memberCount: z.number().int(),
  /** Registered daemons in this org (any status) — lets the console skip the
   *  onboarding redirect when ANY of the caller's orgs already runs a daemon. */
  daemonCount: z.number().int(),
  /** In `GET /orgs`: the SSO connection this browser session must sign in through before it opens the organization; null when it may. */
  ssoSignIn: z.object({ connectorId: z.string() }).nullable().optional(),
  /** In `GET /orgs`: how the deployment's own SSO connector admits new members, on the one organization they join; absent elsewhere. */
  deploymentMemberSource: z.enum(['invite', 'domain']).nullable().optional(),
  createdAt: z.string() // ISO-8601
})
export const OrgListDto = z.array(OrgDto)

/** `POST /orgs` — create an org; the caller becomes its first owner. The
 *  display name is optional — omit it (or send blank) to fall back to the slug. */
export const CreateOrgBody = z.object({
  name: OrgName.optional(),
  slug: OrgSlug
})

/** `PATCH /orgs/:id` — update organization settings (owner-only). At least one field.
 *  A blank `name` clears the display name (back to the slug fallback). */
export const UpdateOrgBody = z
  .object({
    name: OrgName.optional(),
    // Reserved names are refused by the route, and only when they differ from the organization's own slug.
    slug: OrgSlugShape.optional(),
    // Glyph/runtime icon via JSON (the picker's non-upload path); an uploaded `image`
    // icon goes through PUT /orgs/:id/icon, so it is not accepted here. null ⇒ default.
    icon: AgentIconBody.nullable().optional(),
    // Seeds both inbound and outbound policies for future agents only.
    defaultAgentVisibility: AgentCallPolicyEnum.optional(),
    // Seeds the auto-upgrade switch of future daemons only.
    defaultDaemonAutoUpgrade: z.boolean().optional(),
    // Leave conversation titles out of mobile push notifications (mobile-push.md §5.3).
    pushHideTitles: z.boolean().optional(),
    // One-way: the onboarding wizard marks the org onboarded on finish or skip.
    onboardingCompleted: z.literal(true).optional(),
    // Getting-started tutorial position — the console's drawer advances it as steps
    // complete or are skipped via Next. Monotonic: the DB clamps to max(stored, sent),
    // so a stale tab/device can never move shared progress backward.
    gettingStartedStep: z.number().int().min(0).max(100).optional()
  })
  .refine(
    (b) =>
      b.name !== undefined ||
      b.slug !== undefined ||
      b.icon !== undefined ||
      b.defaultAgentVisibility !== undefined ||
      b.defaultDaemonAutoUpgrade !== undefined ||
      b.pushHideTitles !== undefined ||
      b.onboardingCompleted !== undefined ||
      b.gettingStartedStep !== undefined,
    {
      message: 'nothing to update'
    }
  )

// ── crons ────────────────────────────────────────────────────────────────
/** The cron/hook OUTPUT-ANCHOR vocabulary: which platform a scheduled or
 *  webhook-triggered run may post its anchor into. That is the set of platforms
 *  this build can deliver to, so it tracks the platform registry (through its
 *  static declaration — this schema is built at module load, before any
 *  container exists) instead of a fourth hand-written union. `hooks.ts` and
 *  `mcp/tools.ts` read the same declaration; nothing re-spells it. */
export const Platform = z.enum(CP_PLATFORM_IDS)

/** `schedule` must parse as a croner expression — the documented field contract
 *  (§3.11 "croner expr"). Rejecting here keeps a def no daemon could ever
 *  schedule out of C6 (it would error the `cron/upsert` REP forever). */
const cronerSchedule = z
  .string()
  .min(1)
  .refine(
    (s) => {
      try {
        new Cron(s, { paused: true }).stop()
        return true
      } catch {
        return false
      }
    },
    { message: 'not a valid croner schedule expression' }
  )

const ianaTimezone = z
  .string()
  .min(1)
  .refine(
    (timezone) => {
      try {
        const canonical = new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone
        // ECMA-402 also accepts fixed-offset identifiers such as "+01:00".
        // They are useful time zones, but they are not IANA names and do not
        // carry daylight-saving transitions.
        return !canonical.startsWith('+') && !canonical.startsWith('-')
      } catch {
        return false
      }
    },
    { message: 'not a valid IANA timezone' }
  )

export const UpsertCronBody = z.object({
  agentId: z.string().uuid(), // the agent this cron drives — required (§3.11)
  // Display name ("weekly-deploy-report"); a targeted fire's channel anchor shows it instead of the prompt.
  name: z.string().trim().min(1).max(120).optional(),
  schedule: cronerSchedule,
  // Omitted ⇒ UTC on create, and on an edit the zone the schedule already has. The server never
  // guesses one: a caller states the zone its user lives in, and omission is never a way to move a
  // live schedule. Required by the MCP tool, where the caller has a person to ask.
  timezone: ianaTimezone.optional(),
  // The MEMBERS track the registry; the DEFAULT does not, and must not. A cron
  // created before `targetPlatform` existed reads back as Slack, so `'slack'`
  // here is an envelope legacy value (audit §6.8 / ambiguous row 7) that names
  // the historical shape of stored rows — not a statement that Slack is first
  // among platforms. Deriving it from the registry would make an unrelated
  // registration order silently rewrite what a legacy row means.
  targetPlatform: Platform.default('slack'),
  // Optional output routing: post the trigger there and thread the agent's
  // replies under it. Absent/empty ⇒ headless fire.
  targetChannel: z.string().min(1).optional(),
  // The agent integration whose connection posts the anchor — must be one of
  // the cron's agent's integrations (validated in the route); the stored
  // platform is derived from it. Meaningful only with a targetChannel.
  targetIntegrationId: z.string().uuid().optional(),
  trigger: z.string().min(1),
  enabled: z.boolean().default(true),
  // The schedule's end: its last run is the last one at or before this, after which it stays, ended. Null clears it; omitted keeps the one it has.
  until: z.string().datetime({ offset: true }).nullable().optional(),
  // Initial visibility — honored only on CREATE (a fresh cron id); on an EDIT it is
  // ignored (sharing changes go through PUT /crons/:id/sharing). `sharedWith` is
  // intersected with current org members in the route.
  visibility: ResourceVisibilityEnum.optional(),
  sharedWith: z.array(z.string()).optional()
})

export const CronDto = z.object({
  id: z.string(),
  orgId: z.string(),
  agentId: z.string().nullable(), // null ⇒ orphaned by agent delete (inert)
  name: z.string().nullable(), // console display name; null for legacy/CLI rows
  schedule: z.string(),
  timezone: z.string(),
  targetPlatform: Platform,
  targetChannel: z.string().nullable(),
  targetIntegrationId: z.string().nullable(), // null ⇒ legacy / integration uninstalled
  trigger: z.string(),
  enabled: z.boolean(),
  until: z.string().nullable(), // its last run is the last one at or before this; after it the cron stays, ended. Null ⇒ no end
  lastRunAt: z.string().nullable(),
  createdBy: z.string().nullable(), // creator's userId (web resolves to a name / "You"); null for CLI/legacy
  createdAt: z.string(),
  lastModifiedBy: z.string().nullable(), // editor's userId (web resolves to a name / "You"); null for CLI/legacy
  lastModifiedAt: z.string(),
  // ── visibility / sharing (docs/designs/resource-visibility.md) ──
  visibility: ResourceVisibilityEnum,
  sharedWith: z.array(z.string()), // explicit app_user.id audience; owners also have access
  canEdit: z.boolean(), // visible + non-viewer; gates non-sharing edits
  canManageSharing: z.boolean(), // visible + non-viewer; gates the sharing control
  // Set while the latest closed run failed: the failures since the last success (skipped runs aside), and the latest reason.
  failing: z.object({ streak: z.number().int(), since: z.string(), reason: z.string().nullable() }).nullable()
})

// One daemon-reported fire (console run history): `running` until its outcome arrives, or until the CronRunReaper fails a lost one; `skipped` = due but deliberately not run.
export const CronRunDto = z.object({
  id: z.string(),
  startedAt: z.string(),
  status: z.enum(['running', 'success', 'failed', 'skipped']),
  durationMs: z.number().int().nullable(),
  sessionId: z.string().nullable(), // ACP session id (console deep-link)
  reason: z.string().nullable()
})
export const CronRunListDto = z.array(CronRunDto)
export type CronRunDtoT = z.infer<typeof CronRunDto>
export const CronListDto = z.array(CronDto)

// ── hooks (inbound-webhook triggers; the relay pool is the ingress) ─────────
// webhook-triggers-and-github-events.md. Two kinds, discriminated on `kind`:
// the generic `webhook` (P1) and the GitHub event subscription (P2).

export const HookSessionModeEnum = z.enum(['perDelivery', 'perThread', 'perSubject', 'shared'])

/** `event:action` with an `event:*` family wildcard; only the subscribed events are accepted (the relay
 *  routes nothing else to the matcher). The action part is deliberately loose — a new GitHub action must
 *  not 400 — and a `deployment_status` action is the status STATE (`success`, `failure`, …). */
export const HookEventPattern =
  /^(issues|pull_request|issue_comment|pull_request_review_comment|push|deployment|deployment_status|release):([a-z_]+|\*)$/
export const GithubCommentFamily = z.enum(['issues', 'pull_request'])
const GithubCommentFamilies = z.array(GithubCommentFamily).max(2)
export const HookReviewPolicyEnum = z.enum(['off', 'comment', 'request_changes', 'full'])
export const HookReportingModeEnum = z.enum(['off', 'check', 'status'])
export const HookGateModeEnum = z.enum(['informational', 'required'])

const HookBodyBase = z.object({
  agentId: z.string().uuid(), // the agent this hook fires — required
  name: z.string().trim().min(1).max(120),
  enabled: z.boolean().default(true),
  // Optional output anchoring (same trio as crons; absent ⇒ headless fire).
  // `'slack'` is the same envelope legacy default the cron body carries — a
  // stored-row compatibility value, not a registry read (audit §6.8).
  targetPlatform: Platform.default('slack'),
  targetChannel: z.string().min(1).optional(),
  targetIntegrationId: z.string().uuid().optional()
  // No visibility: a hook is subordinate to its agent (like an Integration) and
  // inherits the agent's visibility — access is gated by the agent, not the hook.
})

export const CreateWebhookHookBody = HookBodyBase.extend({
  kind: z.literal('webhook'),
  // perThread is code-host-only (source-thread affinity needs a thread key);
  // perSubject is the generic equivalent — the caller keys it via X-AC-Session-Key.
  sessionMode: z.enum(['perDelivery', 'perSubject', 'shared']).default('perDelivery'),
  instructions: z
    .string()
    .trim()
    .max(HOOK_INSTRUCTIONS_MAX)
    .nullable()
    .optional()
    .describe(
      'What the agent should do with each delivery. When set, the request body is passed after it as data rather than read as the instruction; empty or null clears it, and omitting it on update keeps the stored value.'
    ),
  // Mint a per-hook HMAC signing secret (X-AC-Signature); echoed EXACTLY ONCE in
  // the create response, never retrievable after.
  hmac: z.boolean().default(false)
})

/** The subject family one row covers. A row is `(agent, repo, family)`: each
 *  family carries its own cadence and its own mention gate, so a repository the
 *  agent watches for both PRs and issues is TWO rows. Immutable after create. */
export const GithubHookFamily = z.enum(['pull_request', 'issues', 'push', 'deployment', 'release'])
export const GitlabHookFamily = z.enum(['merge_request', 'issues', 'push', 'release'])

/** Label names the subject's CURRENT labels must intersect (case-insensitively, at the relay); empty = any label. */
export const HookLabelFilter = z.array(z.string().trim().min(1).max(100)).max(20)

export const CreateGithubHookBody = HookBodyBase.extend({
  kind: z.literal('github'),
  family: GithubHookFamily,
  // No sessionMode: github is perThread by definition (same issue/PR continues
  // one session). No hmac: the App webhook secret signs deliveries pool-wide.
  // Resolved server-side to the numeric repoId through the org's installation; exactly one of repoFullName and githubAccount.
  repoFullName: z
    .string()
    .trim()
    .regex(/^[^/\s]+\/[^/\s]+$/, 'expected "owner/repo"')
    .optional(),
  // An installation row: every repository of the account's App installation, gated on the agent's installation grant.
  githubAccount: z.string().trim().min(1).max(100).optional(),
  // Every pattern must belong to `family`; `issue_comment` and
  // `pull_request_review_comment` ride the thread families that own them.
  events: z.array(z.string().regex(HookEventPattern)).min(1).max(20),
  // GitHub emits one issue_comment family for both issue and PR conversations,
  // so a row carrying such a subscription must scope it to its own family.
  commentFamilies: GithubCommentFamilies.default([]),
  labelFilter: HookLabelFilter.default([]),
  // Pull-request rows only: draft revisions do not fire, and marking the PR ready reviews its head.
  skipDrafts: z.boolean().default(false),
  // P3 summon mode: every event's authored text must @-mention the assigned
  // agent or the App (thread actors also pass the relay's live maintainer gate).
  mentionOnly: z.boolean().default(false),
  reviewPolicy: HookReviewPolicyEnum.default('off'),
  reportingMode: HookReportingModeEnum.default('off'),
  gateMode: HookGateModeEnum.default('informational')
})

/** GitLab and Gitea family:action patterns (§12): the subscribed families only; a release normalizes to `published` / `edited`. */
export const GitlabHookEventPattern = /^(issues|merge_request|push|release):([a-z_]+|\*)$/
export const GitlabCommentFamily = z.enum(['issues', 'merge_request'])

export const CreateGitlabHookBody = HookBodyBase.extend({
  kind: z.literal('gitlab'),
  // perThread by definition, like github (one issue/MR continues one session).
  // The project must already be a managed binding in this organization; the
  // numeric id is validated against it server-side (never trusted for facts).
  projectId: z.string().regex(/^[1-9]\d*$/),
  family: GitlabHookFamily,
  events: z.array(z.string().regex(GitlabHookEventPattern)).min(1).max(20),
  // Note events for this row's own subject family (§12); empty = no comments.
  commentFamilies: z.array(GitlabCommentFamily).max(2).default([]),
  labelFilter: HookLabelFilter.default([]),
  mentionOnly: z.boolean().default(false),
  // The two effect axes github carries; `check` is the §16 run note. No gateMode — GitLab has no required gate.
  reviewPolicy: HookReviewPolicyEnum.default('off'),
  reportingMode: HookReportingModeEnum.default('off')
})

/** Gitea rows speak the GitLab family vocabulary (gitea-integration.md §8): a pull request is the merge_request family. */
export const CreateGiteaHookBody = HookBodyBase.extend({
  kind: z.literal('gitea'),
  // perThread by definition; the repository must already be a managed binding in this organization.
  repoId: z.string().regex(/^[1-9]\d*$/),
  family: GitlabHookFamily,
  events: z.array(z.string().regex(GitlabHookEventPattern)).min(1).max(20),
  commentFamilies: z.array(GitlabCommentFamily).max(2).default([]),
  labelFilter: HookLabelFilter.default([]),
  mentionOnly: z.boolean().default(false),
  // `status` is the Control-Plane-written commit status (§10.4); no gateMode — a required check is the operator's choice.
  reviewPolicy: HookReviewPolicyEnum.default('off'),
  reportingMode: HookReportingModeEnum.default('off')
})

/** Azure DevOps families (azure-devops-integration.md §11.4): pull requests and pushes only; no issues, releases or labels. */
export const AzureDevOpsHookFamily = z.enum(['merge_request', 'push'])
export const AzureDevOpsHookEventPattern = /^(merge_request:(opened|synchronize|review_requested|reopened|\*)|push:\*)$/

/** Azure DevOps rows speak the GitLab family vocabulary like Gitea's; the repository is the surrogate numeric id of a bound repository. */
export const CreateAzureDevOpsHookBody = HookBodyBase.extend({
  kind: z.literal('azure-devops'),
  // perThread by definition; the repository must already be bound in this organization and authorized for the agent.
  repoId: z.string().regex(/^[1-9]\d*$/),
  family: AzureDevOpsHookFamily,
  events: z.array(z.string().regex(AzureDevOpsHookEventPattern)).min(1).max(10),
  // The pull-request comment family; empty = no comments.
  commentFamilies: z.array(z.literal('merge_request')).max(1).default([]),
  mentionOnly: z.boolean().default(false),
  // Formal reviews and the run status land with their writers; until then only `off` is accepted.
  reviewPolicy: HookReviewPolicyEnum.default('off'),
  reportingMode: HookReportingModeEnum.default('off')
})

export const CreateHookBody = z.discriminatedUnion('kind', [
  CreateWebhookHookBody,
  CreateGithubHookBody,
  CreateGitlabHookBody,
  CreateGiteaHookBody,
  CreateAzureDevOpsHookBody
])

// PUT: `kind` discriminates the body but STAYS OPTIONAL for webhook updates —
// the P1-published contract had no `kind` on PUT, and a versioned surface must
// not 400 yesterday's valid body (a kind-less PUT can only be a webhook hook:
// no github hook predates this schema). Plain z.union: the github member wins
// on its `kind:'github'` literal, everything else falls to the webhook member,
// and the route still rejects a kind flip. Immutable through PUT: the ingress
// URL (urlToken) and signing secret — the capability URL must survive edits,
// secret rotation is a delete/re-create. The github repo IS re-targetable
// (repoId re-resolved).
// `family` is absent from every update member: it is immutable, so a retarget
// keeps the row's own family and a client echoing it back changes nothing.
export const UpdateHookBody = z.union([
  CreateGitlabHookBody.omit({ family: true }).extend({
    enabled: z.boolean().optional(),
    commentFamilies: z.array(GitlabCommentFamily).max(2).optional(),
    // Optional on PUT: a client predating the filter echoes the row without it and must not clear a stored one.
    labelFilter: HookLabelFilter.optional(),
    mentionOnly: z.boolean().optional(),
    // Optional on whole-definition PUT so a client predating these axes preserves the stored policy.
    reviewPolicy: HookReviewPolicyEnum.optional(),
    reportingMode: HookReportingModeEnum.optional()
  }),
  CreateGiteaHookBody.omit({ family: true }).extend({
    enabled: z.boolean().optional(),
    commentFamilies: z.array(GitlabCommentFamily).max(2).optional(),
    labelFilter: HookLabelFilter.optional(),
    mentionOnly: z.boolean().optional(),
    reviewPolicy: HookReviewPolicyEnum.optional(),
    reportingMode: HookReportingModeEnum.optional()
  }),
  CreateAzureDevOpsHookBody.omit({ family: true }).extend({
    enabled: z.boolean().optional(),
    commentFamilies: z.array(z.literal('merge_request')).max(1).optional(),
    mentionOnly: z.boolean().optional(),
    reviewPolicy: HookReviewPolicyEnum.optional(),
    reportingMode: HookReportingModeEnum.optional()
  }),
  // mentionOnly OPTIONAL on update (unlike create's default-false): a pre-P3
  // client echoing a hook back must not silently downgrade mention mode — the
  // route falls back to the stored value when the key is absent.
  CreateGithubHookBody.omit({ family: true }).extend({
    // Unlike create's default-true, omission on whole-definition UPDATE means
    // preserve the stored enablement state. Old web clients did not echo it.
    enabled: z.boolean().optional(),
    commentFamilies: GithubCommentFamilies.optional(),
    skipDrafts: z.boolean().optional(),
    mentionOnly: z.boolean().optional(),
    // Whole-definition PUT remains backward-compatible: clients predating R1
    // omit these keys and the route preserves the stored policy.
    reviewPolicy: HookReviewPolicyEnum.optional(),
    reportingMode: HookReportingModeEnum.optional(),
    gateMode: HookGateModeEnum.optional()
  }),
  CreateWebhookHookBody.omit({ hmac: true }).extend({
    kind: z.literal('webhook').default('webhook'),
    enabled: z.boolean().optional()
  })
])

export const HookDto = z.object({
  id: z.string(),
  orgId: z.string(),
  agentId: z.string().nullable(), // null ⇒ legacy inert row
  kind: z.enum(HOOK_KINDS),
  name: z.string(),
  sessionMode: HookSessionModeEnum,
  enabled: z.boolean(),
  instructions: z.string().nullable(), // webhook kind only; null ⇒ the payload is the instruction
  // The full ingress URL (PUBLIC_RELAY_URL-based). A capability URL — surfaced
  // only to callers with edit rights (configuring senders needs it); null otherwise.
  // The full ingress URL (PUBLIC_RELAY_URL-based) — a capability URL, surfaced to
  // any caller who can reach the hook (which already means they can view/edit the
  // owning agent); null when the relay ingress isn't configured.
  url: z.string().nullable(),
  hmacConfigured: z.boolean(), // a signing secret exists (the secret itself is never returned)
  // ── github kind (P2; read-side seats) ──
  repoId: z.string().nullable(), // rename-proof GitHub numeric id; null for webhook kind and an installation row
  repoFullName: z.string().nullable(),
  // An installation row's App installation and account login; null on every other row.
  installationId: z.string().nullable(),
  installationAccount: z.string().nullable(),
  // The one subject family this row covers; null for webhook kind and for a
  // legacy row the split could not place.
  family: z.string().nullable(),
  events: z.array(z.string()),
  // The stored union across code hosts; each row carries its own host's subset.
  commentFamilies: z.array(z.enum(['issues', 'pull_request', 'merge_request'])),
  labelFilter: z.array(z.string()),
  skipDrafts: z.boolean(),
  mentionOnly: z.boolean(),
  configRevision: z.string(),
  reviewPolicy: HookReviewPolicyEnum,
  reportingMode: HookReportingModeEnum,
  gateMode: HookGateModeEnum,
  // ── output anchoring ──
  targetPlatform: Platform,
  targetChannel: z.string().nullable(),
  targetIntegrationId: z.string().nullable(),
  lastFiredAt: z.string().nullable(),
  // Set while the Control Plane holds the hook paused after its runs kept failing for this cause; `POST /hooks/{id}/resume` clears it.
  pausedReason: z.string().nullable(),
  pausedAt: z.string().nullable(),
  createdBy: z.string().nullable(), // creator's userId (web resolves to a name / "You")
  createdAt: z.string(),
  lastModifiedBy: z.string().nullable(),
  lastModifiedAt: z.string()
  // No visibility/sharedWith/canManageSharing: a hook has no visibility of its
  // own — it inherits the owning agent's (see CreateHookBody).
})
export const HookListDto = z.array(HookDto)
export type HookDtoT = z.infer<typeof HookDto>

/** Create response: the DTO plus the ONE-TIME signing-secret echo (null unless
 *  `hmac:true` was requested). Never appears on any other route. */
export const CreatedHookDto = HookDto.extend({ hmacSecret: z.string().nullable() })

// One delivery's run row. `running` = the relay accepted the dispatch, the
// daemon's completion report hasn't landed (or was lost — the HookRunReaper
// closes those to failed/orphaned).
export const HookRunDto = z.object({
  id: z.string(),
  deliveryKey: z.string(),
  event: z.string().nullable(), // 'issues:opened' etc (github kind); null for webhook kind
  startedAt: z.string(),
  status: z.enum(['running', 'success', 'failed']),
  durationMs: z.number().int().nullable(),
  sessionId: z.string().nullable(), // Console session id when the delivery has one
  reason: z.string().nullable(),
  redeliveryAttempts: z.number().int().nonnegative(),
  redeliveryLastRequestedAt: z.string().nullable()
})
export const HookRunListDto = z.array(HookRunDto)
export type HookRunDtoT = z.infer<typeof HookRunDto>

// ── sessions (CP-stored metadata; transcript bodies remain daemon-local) ──
export const SessionKeyDto = z.object({
  platform: z.string(),
  channel: z.string(),
  thread: z.string().optional()
})
/** Per-session token accounting surfaced to the console (see protocol `SessionUsage`).
 *  Token counts are session-cumulative; context/cost are the latest snapshot. */
export const SessionUsageDto = z.object({
  reportedAt: z.string().optional(),
  totalTokens: z.number().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  thoughtTokens: z.number().optional(),
  cachedReadTokens: z.number().optional(),
  cachedWriteTokens: z.number().optional(),
  contextUsed: z.number().optional(),
  contextSize: z.number().optional(),
  costAmount: z.number().optional(),
  costCurrency: z.string().optional()
})
/** `SessionMeta.activityState`; only `awaiting_permission`/`idle` are emitted today (slack-approval-dm.md §7). */
export const ActivityStateEnum = z.enum(['thinking', 'tool_call', 'awaiting_permission', 'idle'])
export const SessionDto = z.object({
  sessionId: z.string(),
  sessionKey: SessionKeyDto,
  agentId: z.string(),
  /** Session-scoped display projection. It does not grant access to the Agent. */
  agentName: z.string().nullable(),
  title: z.string().nullable(),
  status: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  usage: SessionUsageDto.nullable(),
  triggeredBy: z.string().nullable(),
  // Stable source kind for hook-triggered sessions. null for non-hook or a
  // deleted/legacy hook whose definition can no longer be resolved.
  hookKind: z.enum(HOOK_KINDS).nullable(),
  // Daemon-resolved display names (pure passthrough — the raw ids above stay
  // canonical; null when the daemon hasn't resolved them).
  channelName: z.string().nullable(),
  triggeredByName: z.string().nullable(),
  triggeredByUserId: z.string().optional(), // the console member who linked the triggering chat account
  // Platform-native deep link back to the source message/thread, captured or
  // derived by the daemon; null when unavailable. Pure passthrough.
  threadUrl: z.string().nullable(),
  // Execution-config snapshot the session actually ran with (daemon-reported;
  // daemonId is CP-stamped from the reporting WS connection). null ⇒ never
  // reported (legacy row) — the console falls back to the owning agent's
  // current config. A null value on a reported row ⇒ the runtime's own default.
  runtime: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  fastMode: z.boolean().nullable(),
  // Effective session permission preset reported by the daemon; Codex Auto may be composite.
  permissionMode: z.string().nullable(),
  outputMode: z.string().nullable(),
  daemonId: z.string().nullable(),
  /** The shared-store pool set holding this session's rows (`domain/session-content.ts`); null ⇒ the recorder's private store. */
  contentSetId: z.string().nullable(),
  workspaceIsolation: z.enum(['shared', 'session']).nullable(),
  visibility: SessionVisibilityEnum,
  /** Set on a `schedule` session only. */
  scheduleAudience: ScheduleAudienceEnum.optional(),
  externalProvider: z.string().nullable(),
  externalResolution: z.enum(['pending', 'settled', 'invalid']).nullable(),
  /** Retention GC (#485): when the owning daemon deleted this session's local
   *  content. Non-null ⇒ the transcript is gone for good; this metadata is all
   *  that remains, and the console marks the row instead of offering a replay. */
  contentPurgedAt: z.string().nullable(),
  /** Live wait state from `agent/activity` (slack-approval-dm.md §7); `awaiting_permission` feeds the console bell. */
  activityState: ActivityStateEnum,
  /** A webchat session with activity, its own or a task's it owns, after the caller last had it open; absent means read. */
  unread: z.boolean().optional(),
  /** A GitHub pull request is linked to this session from Postgres alone (a pull-request hook run, or one it opened); a head-branch link is not counted. Absent from a CP that predates it. */
  pullRequestLinked: z.boolean().optional()
})
export const SessionListDto = z.array(SessionDto)
export const SessionFacetsDto = z.object({
  agents: z.array(z.string()),
  /** Session-scoped labels for the returned facet ids. They do not imply that
   *  the corresponding Agent resource is visible. */
  agentNames: z.record(z.string(), z.string()),
  integrations: z.array(z.string()),
  channels: z.array(
    z.object({
      value: z.string(),
      platform: z.string(),
      integration: z.string(),
      name: z.string().nullable(),
      triggeredByName: z.string().nullable()
    })
  ),
  triggers: z.array(
    z.object({
      value: z.string(),
      integration: z.string(),
      name: z.string().nullable(),
      hookKind: z.enum(HOOK_KINDS).nullable(),
      githubRepoId: z.string().nullable(),
      userId: z.string().optional() // the console member who linked the triggering chat account
    })
  )
})
/** One grouped-list row (merged-conversation-view.md §5.2): a conversation and
 *  its current member sessions. */
export const ConversationDto = z.object({
  /** §5.1 encoded key — null for singleton conversations (no groupable
   *  channel/thread), which are not key-addressable. */
  key: z.string().nullable(),
  platform: z.string().nullable(),
  channel: z.string().nullable(),
  thread: z.string().nullable(),
  /** Current member sessions, representative (the caller's newest visible
   *  member) first, one row per agent. Singleton conversations carry exactly
   *  one session; its row renders like the flat list's. */
  sessions: SessionListDto,
  /** Every member session the caller can see, newest first, one per agent —
   *  INCLUDING the members an `agentId` filter left out of `sessions`. A filter
   *  narrows which rows are returned, not who took part, and a client that read
   *  membership off `sessions` would lose track of a conversation the moment the
   *  filter hid the member it had been identifying it by. Ids only: the metadata
   *  of a filtered-out member is not part of the answer. */
  memberSessionIds: z.array(z.string()),
  /** Key-addressed resolver only: the member in `sessions` that stays the page's representative whatever replies last. */
  representativeSessionId: z.string().optional(),
  /** A multi-agent webchat conversation's title, its primary participant's (webchat-multi-agents.md §8): null while that session has none, when a client shows the representative's; absent where the representative's own title stands. */
  title: z.string().nullable().optional()
})

/** Safe, requester-scoped explanation for a failed-closed external access check.
 *  It intentionally excludes upstream response bodies, account ids, and tokens. */
export const SessionAccessIssueDto = z.object({
  provider: z.string().min(1),
  region: z.string().min(1).optional(),
  reason: z.enum(['authorization', 'app_authorization', 'quota', 'unavailable'])
})

export const SessionListPageDto = z.object({
  /** `view=flat`: the raw session rows (the pre-grouped list shape). */
  sessions: SessionListDto.optional(),
  /** Default (grouped) view: one row per conversation, newest-first. */
  conversations: z.array(ConversationDto).optional(),
  // Counting is skipped on cursor pages; the first page remains authoritative.
  // Grouped pages count conversations, flat pages count session rows.
  total: z.number().int().nonnegative().nullable(),
  nextCursor: z.string().nullable(),
  // Org-level "any session exists" boolean (first page only) — deliberately a bare
  // boolean so the getting-started checklist can derive its conversation step
  // org-wide without exposing metadata of sessions the caller cannot see.
  orgHasSessions: z.boolean().optional(),
  /** True when any provider membership decision failed closed for this page. */
  accessSyncDegraded: z.boolean().optional(),
  accessIssues: z.array(SessionAccessIssueDto).optional()
})

/** `GET /sessions/:id` — the deep-link detail view, served from CP-stored
 *  `SessionMeta` (synced via the `event/session` EVT). Metadata only. */
export const SessionRelationDto = z.object({
  id: z.string(),
  agentId: z.string(),
  /** Session-scoped display projection. It does not grant access to the Agent. */
  agentName: z.string().nullable(),
  platform: z.string(),
  title: z.string().nullable(),
  subsession: z
    .boolean()
    .describe(
      'True when the linked session is a task (a delegated task, a follow-up (including a getting-to-know task) or an approved proposal) rather than a conversation of its own: one running on a `subsession:` thread, or a threaded task some session currently owns.'
    )
})

export const SessionDetailDto = z.object({
  id: z.string(),
  parentSession: SessionRelationDto.nullable(),
  task: z
    .boolean()
    .optional()
    .describe(
      'True when this session is a task (a delegated task, a follow-up, an approved proposal, or a threaded task some session owns) rather than a conversation of its own; `parentSession` then names its owner when the caller may see it.'
    ),
  siblingSessions: z.array(SessionRelationDto),
  childSessions: z.array(SessionRelationDto),
  agentId: z.string(),
  /** Session-scoped display projection. It does not grant access to the Agent. */
  agentName: z.string().nullable(),
  launchId: z.string().nullable(),
  platform: z.string().nullable(),
  channel: z.string().nullable(),
  thread: z.string().nullable(),
  phase: z.string(),
  link: z.string().nullable(),
  summary: z.string().nullable(),
  title: z.string().nullable(),
  status: z.string().nullable(),
  lastActivityAt: z.string(),
  usage: SessionUsageDto.nullable(),
  triggeredBy: z.string().nullable(),
  hookKind: z.enum(HOOK_KINDS).nullable(),
  channelName: z.string().nullable(),
  triggeredByName: z.string().nullable(),
  triggeredByUserId: z.string().optional(), // the console member who linked the triggering chat account
  threadUrl: z.string().nullable(),
  runtime: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  fastMode: z.boolean().nullable(),
  // Effective session permission preset reported by the daemon; Codex Auto may be composite.
  permissionMode: z.string().nullable(),
  outputMode: z.string().nullable(),
  daemonId: z.string().nullable(),
  /** The shared-store pool set holding this session's rows (`domain/session-content.ts`); null ⇒ the recorder's private store. */
  contentSetId: z.string().nullable(),
  workspaceIsolation: z.enum(['shared', 'session']).nullable(),
  /** The group member executing this session (session-executors.md §7); null ⇒ its holder runs it. */
  executorDaemonId: z.string().nullable(),
  /** Why it stayed with its holder — recorded at birth, so "everything still runs on one machine" has an answer. Null once an executor took it, and on a session born before the feature. */
  stayedHomeReason: SessionStayedHomeReason.nullable(),
  activityState: z.string(),
  // ── session visibility (docs/designs/session-visibility.md) ──
  visibility: SessionVisibilityEnum,
  /** Set on a `schedule` session only. */
  scheduleAudience: ScheduleAudienceEnum.optional(),
  externalProvider: z.string().nullable(),
  externalResolution: z.enum(['pending', 'settled', 'invalid']).nullable(),
  /** Feishu/Lark share one protocol provider. A settled external scope carries
   *  the verified open-platform region used for the source conversation. */
  feishuRegion: FeishuRegion.nullable(),
  /** Members a direct `private` session is shared with beside its owner; kept but not in effect while `org` (§3). */
  sharedWith: z.array(z.string()),
  ownerUserId: z
    .string()
    .nullable()
    .describe(
      'The organization member who owns the session, when its recorded owner is a console member identity; null for an owner known only by a chat account and for a session with no recorded owner.'
    ),
  /** §5.1 cutover: `pending` until every affected daemon has acked the change —
   *  CP read gates apply at commit, the memory boundary at acknowledgement. */
  visibilityState: SessionVisibilityStateEnum,
  /** Whether THIS caller may use `PUT /sessions/:id/visibility` (§4.3). Computed
   *  server-side; the console never re-derives permissions from identity. */
  canChangeVisibility: z.boolean(),
  /** Whether THIS caller may continue this session from the console composer
   *  (webchat-cross-integration-continuation.md §6.5). Server-computed. */
  canContinue: z.boolean(),
  /** Whether THIS caller may use `PUT /sessions/:id/title`: whoever may send in the session (session-concept.md §1.2). Server-computed. */
  canRename: z.boolean(),
  /** Bounded product-language reason when `canContinue` is false; null when
   *  continuable. Never exposes component names. */
  continuationUnavailableReason: z
    .enum(['unauthorized', 'content_purged', 'unsupported_platform', 'agent_moved', 'daemon_offline', 'unavailable'])
    .nullable(),
  /** What a continued turn may carry: images (mirrored to a chat thread) or, where nothing mirrors, files too; null ⇒ text only. */
  continuationAttachments: z.enum(['images', 'images_and_files']).nullable(),
  /** Whether THIS caller owns this webchat conversation, whatever their role: what people can do in chat at the agent's level is theirs here. Server-computed. */
  ownsConversation: z.boolean(),
  accessSyncDegraded: z.boolean(),
  accessIssues: z.array(SessionAccessIssueDto).optional(),
  /** Live multi-agent webchat roster in pick order (§3.1), also kept when removals shrank it to one (§3.1a); null otherwise, and `name` is null only for an unresolvable Agent. */
  participants: z
    .array(z.object({ agentId: z.string(), name: z.string().nullable(), primary: z.boolean() }))
    .nullable(),
  /** Durable workspace/tenant scope (merged-conversation-view.md §5.1) — lets the
   *  console compute this session's conversation key without a second lookup. */
  tenantScope: z.string().nullable(),
  /** Retention GC (#485): when the owning daemon deleted this session's local
   *  content (and any per-session worktree). Non-null ⇒ `/messages` has nothing
   *  left to proxy, and the detail view explains the gap instead of replaying. */
  contentPurgedAt: z.string().nullable(),
  contentPurgedReason: z.string().nullable(),
  startedAt: z.string(), // ISO-8601
  endedAt: z.string().nullable()
})

/** `PUT /sessions/read-state`: the sessions the caller has open now. */
export const MarkSessionsReadBody = z.object({ sessionIds: z.array(z.string().min(1)).min(1).max(50) }).strict()

/** The longest manual session title, as an artifact title's. */
export const SESSION_TITLE_MAX = 200

/** `PUT /sessions/:id/title` (session-concept.md §1.2): an empty title clears the rename. */
export const SetSessionTitleBody = z.object({ title: z.string().trim().max(SESSION_TITLE_MAX) }).strict()

export const SessionTitleDto = z.object({
  id: z.string(),
  /** The title the session is shown by now: the rename, or the automatic title after a clear. */
  title: z.string().nullable(),
  /** Whether a person's rename is in force. */
  manual: z.boolean()
})

/** `PUT /sessions/:id/visibility` (session-visibility.md §4.3). */
export const SetSessionVisibilityBody = z
  .object({
    visibility: MutableSessionVisibilityEnum,
    // Members who see and continue a private session beside its owner; omitted keeps the stored list.
    sharedWith: z.array(z.string()).optional()
  })
  .strict()
export type SetSessionVisibilityBodyT = z.infer<typeof SetSessionVisibilityBody>

export const SessionVisibilityDto = z.object({
  id: z.string(),
  visibility: SessionVisibilityEnum,
  visibilityRev: z.number().int().nonnegative(),
  /** Members the session is shared with beside its owner; in effect only while `private` (§3). */
  sharedWith: z.array(z.string()),
  /** Descendants a tightening cascade rewrote (§4.5); empty when widening. */
  cascadedSessionIds: z.array(z.string()),
  state: SessionVisibilityStateEnum
})

export const SessionExternalAccessStateEnum = z.enum(['disabled', 'enabling', 'enabled', 'degraded'])
export const SessionExternalAccessProviderEnum = z.enum([
  'slack',
  'github',
  'gitlab',
  'feishu',
  'telegram',
  'discord',
  'googlechat',
  'msteams',
  'mattermost'
])
export const SessionExternalAccessDto = z.object({
  provider: SessionExternalAccessProviderEnum,
  /** False when this deployment cannot resolve linked provider identities and
   *  current external membership. An already-enabled policy still reads
   *  fail-closed and may be disabled while unavailable. */
  available: z.boolean(),
  enabled: z.boolean(),
  state: SessionExternalAccessStateEnum,
  currentRevision: z.string().regex(/^\d+$/),
  readFenceRevision: z.string().regex(/^\d+$/).nullable(),
  /** Owner-only migration diagnostic; omitted for other members. */
  hiddenSessions: z.number().int().nonnegative().optional()
})
export const SetSessionExternalAccessBody = z.object({ enabled: z.boolean() }).strict()

/** One message page returned by `GET /sessions/:id/messages` (proxied from the daemon).
 *  The tool-body fields are optional (text/reasoning rows and old daemons omit them);
 *  they MUST be declared here or Fastify's response schema strips them before the browser. */
export const SessionMessageDto = z.object({
  seq: z.number(),
  sender: z.string(),
  senderName: z.string().optional(), // daemon-resolved display name; absent if unknown
  senderAvatarUrl: z.string().url().optional(), // public provider-hosted profile image
  senderUserId: z.string().optional(), // the console member who linked this sender's chat account
  senderAgentId: z.string().optional(), // the agent this sender's bot speaks for
  trustedAgentBot: z.boolean().optional(), // daemon-verified AgentConnect Slack bot provenance
  ts: z.string(),
  // Normalized chronological coordinate (epoch µs) from the daemon's
  // event-time axis; provider-authoritative when the platform supplied its
  // send time. Absent on legacy rows.
  eventTimeUs: z.number().optional(),
  // Canonical webchat post identity (merged-conversation-view.md §6) — identical
  // on every participant's copy; absent on non-webchat and pre-upgrade rows.
  postId: z.string().optional(),
  kind: z.string(),
  text: z.string(),
  attachments: z.array(SessionImageAttachment).max(TRANSCRIPT_IMAGE_MAX_COUNT).optional(),
  // A shared image's preview and original descriptor (webchat-generated-images.md §4); never a signed URL.
  sharedImage: SharedImage.optional(),
  // ── tool-body enrichment (mirrors protocol SessionMessage; tool and app rows) ──
  toolCallId: z.string().optional(),
  toolStatus: z.string().optional(),
  toolKind: z.string().optional(),
  body: z.string().optional(), // JSON.stringify(ToolBody / PlanBody / ElicitBody); may be a truncated-but-valid-JSON preview
  bodyTruncated: z.boolean().optional(), // preview shrunk for the frame; full body via /sessions/:id/tool-body
  bodyBytes: z.number().optional(), // full (untruncated) body byte length
  thread: z.string().optional(), // `view=roots` alone: the root id of the thread this row is a reply in
  handedTo: z.string().optional() // a webchat root handed into a task's thread: that thread's root id; the row stays at the root
})
/** `POST /sessions/:id/shared-images/:attachmentId/original` — the original's state and, when ready, a temporary GET. */
export const SharedImageOriginalDto = SharedImageResolveOk

const SessionThreadAuthorDto = z.object({
  sender: z.string(),
  senderName: z.string().optional(),
  senderAvatarUrl: z.string().optional(), // must be declared, or the response schema drops the platform's picture
  senderUserId: z.string().optional(), // as on a message
  senderAgentId: z.string().optional()
})

/** One thread footer (webchat-threads.md §5.3); `readable` false ⇒ a task the caller may not view holds it, or one still `starting`, so its excerpts and task title are left out (§7.1). */
export const SessionThreadSummaryDto = z.object({
  rootId: z.string(),
  rootExcerpt: z.string().optional(),
  replies: z.number().int().nonnegative(),
  lastReplyAt: z.string().optional(),
  lastReply: SessionThreadAuthorDto.extend({ excerpt: z.string().optional() }).optional(),
  participants: z.array(SessionThreadAuthorDto),
  task: z
    .object({
      sessionId: z.string().optional(),
      title: z.string().optional(),
      state: z.enum(['open', 'done', 'failed']),
      starting: z.literal(true).optional() // no session row for the task yet: unread because it is starting, not withheld
    })
    .optional(),
  running: z.boolean().optional(),
  readable: z.boolean()
})

export const SessionHistoryDto = z.object({
  sessionId: z.string(),
  messages: z.array(SessionMessageDto),
  nextCursor: z.string().nullable(),
  liveCursor: z.string().nullable(),
  liveMore: z.boolean(),
  threads: z.array(SessionThreadSummaryDto).optional() // `view=roots` alone
})

/** `GET /sessions/:id/threads/:rootId/messages`: one page of a thread's record and its footer; no messages when the footer is not `readable`. */
export const SessionThreadMessagesDto = z.object({
  sessionId: z.string(),
  rootId: z.string(),
  messages: z.array(SessionMessageDto),
  nextCursor: z.string().nullable(),
  liveCursor: z.string().nullable(),
  liveMore: z.boolean(),
  summary: SessionThreadSummaryDto
})

/** `GET /sessions/:id/tool-body` query — one byte slice of a tool call's full ToolBody JSON. */
export const SessionToolBodyQueryDto = z.object({
  toolCallId: z.string(),
  offset: z.coerce.number().int().nonnegative().optional() // byte offset into the full body JSON
})

/** One chunk returned by `GET /sessions/:id/tool-body` (mirrors protocol SessionToolBodyChunk).
 *  `nextOffset` is nullable in the HTTP shape (absent ⇒ null ⇒ last chunk). */
export const SessionToolBodyChunkDto = z.object({
  sessionId: z.string(),
  toolCallId: z.string(),
  data: z.string(), // UTF-8-boundary-safe byte slice of the full ToolBody JSON
  totalBytes: z.number(),
  nextOffset: z.number().nullable() // null ⇒ this is the last chunk
})

// ── workspace files (pulled live from the owning daemon — the CP stores no bodies) ──
/** Which of the agent's workspace roots a request addresses. Shared by every read that has no
 *  session scope of its own (today: the pull). */
export const WorkspaceRepoScopeQueryDto = z.object({
  /** `owner/repo` of one of the agent's authorized additional repositories, selecting that
   * secondary workspace root. Omit for the agent's primary workspace. */
  repo: z.string().min(1).max(256).optional()
})

/** `GET /agents/:id/workspace/files` query — one page of a directory listing. */
export const WorkspaceScopeQueryDto = WorkspaceRepoScopeQueryDto.extend({
  /** ACP session id selecting an authorized isolated worktree. Omit for the
   * agent's primary checkout. */
  sessionId: z.string().min(1).optional()
})

/** A file read's scope: a checkout, or with `root` one area of the session's files directory (requires sessionId, excludes repo). */
export const WorkspaceFileScopeQueryDto = WorkspaceScopeQueryDto.extend({
  root: SessionFileArea.optional()
})

export const WorkspaceFilesQueryDto = WorkspaceFileScopeQueryDto.extend({
  path: z.string().optional(), // workspace-relative POSIX path; absent/'' ⇒ workspace root
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(500).optional()
})

export const WorkspaceEntryDto = z.object({
  name: z.string(),
  type: z.enum(['dir', 'file', 'symlink', 'other']),
  size: z.number().nullable(), // regular files only
  mtime: z.string().nullable() // RFC3339
})
export const WorkspaceFilesDto = z.object({
  path: z.string(),
  exists: z.boolean(), // false ⇒ workspace root or the dir does not exist (data, not an error)
  entries: z.array(WorkspaceEntryDto),
  nextCursor: z.string().nullable()
})

/** `GET /agents/:id/workspace/file` query — one byte slice of a file. */
export const WorkspaceFileQueryDto = WorkspaceFileScopeQueryDto.extend({
  path: z.string().min(1), // workspace-relative POSIX path to a file
  offset: z.coerce.number().int().nonnegative().optional(), // byte offset
  limit: z.coerce.number().int().positive().max(65536).optional() // byte count per slice
})

export const WorkspaceFileDto = z.object({
  path: z.string(),
  exists: z.boolean(), // false ⇒ the file does not exist (data, not an error)
  type: z.enum(['file', 'dir']).nullable(), // what the path IS; 'dir' ⇒ no content (null from an older daemon)
  size: z.number().nullable(),
  mtime: z.string().nullable(), // RFC3339
  encoding: z.enum(['utf8', 'none']).nullable(), // 'none' ⇒ binary detected, content omitted
  content: z.string().nullable(), // utf8 text slice
  offset: z.number().nullable(), // byte offset this slice starts at
  nextOffset: z.number().nullable(), // byte offset to request next; clients must NOT recompute from content
  truncated: z.boolean().nullable() // true ⇒ nextOffset < size (more bytes remain)
})

/** `GET /agents/:id/workspace/file/download` query — one session file's bytes. */
export const WorkspaceDownloadQueryDto = WorkspaceFileScopeQueryDto.extend({
  path: z.string().min(1).max(4096), // workspace-relative POSIX path
  sha256: z
    .string()
    .regex(/^[0-9a-fA-F]{16,64}$/)
    .optional() // the digest prefix a share recorded; the bytes must still match it
})

/** Which file to hand out through the Source Cache bucket: the same scope as a workspace read. */
export const WorkspaceTransferBody = z
  .object({
    sessionId: z.string().min(1).optional(),
    repo: z.string().min(1).optional(),
    root: SessionFileArea.optional(), // one area of the session's files directory; requires sessionId, excludes repo
    path: z.string().min(1).max(4096),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{16,64}$/)
      .optional(), // the digest prefix a share recorded; the bucket's bytes must still match it
    poll: z.boolean().optional() // answer 202 with an operationId while the daemon uploads, instead of holding the request
  })
  .strict()

export const WorkspaceTransferDto = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  url: z.string(), // presigned GET; downloads the file as an attachment until expiresAt
  expiresAt: z.string(),
  cached: z.boolean() // the bucket already held this revision
})

/** A workspace transfer whose upload is still running; poll its operation. */
export const WorkspaceTransferPendingDto = z.object({
  operationId: z.string().uuid(), // GET /agents/:id/workspace/file/transfer/:operationId
  path: z.string(),
  size: z.number().int().nonnegative()
})

export const WorkspaceTransferOperationParams = z.object({
  id: z.string(),
  operationId: z.string().uuid()
})

export const WorkspaceTransferOperationQuery = z
  .object({
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{16,64}$/)
      .optional() // as on the POST: the bucket's bytes must still match this digest prefix
  })
  .strict()

/** A multipart upload's cut: `partBytes` per part but the last, and each part's base64 SHA-256 in order. */
const FileUploadParts = z
  .object({
    partBytes: z.number().int().positive(),
    sha256: z.array(TransferSha256).min(1).max(10_000)
  })
  .strict()

/** One file the console is about to upload for a webchat turn; the browser hashes it first. */
export const FileUploadBody = z
  .object({
    name: TransferFileName,
    mimeType: TransferMimeType,
    size: z.number().int().positive(),
    sha256: TransferSha256, // the file's digest, or with `parts` the composite of the part digests
    parts: FileUploadParts.optional() // upload in parts (runtime config's `fileTransfer.partBytes` is the largest part)
  })
  .strict()

const SignedRequestDto = z.object({
  url: z.string(),
  headers: z.record(z.string(), z.string()) // send exactly these (a browser sets content-length itself)
})

const PartUrlDto = SignedRequestDto.extend({ partNumber: z.number().int().positive() })

const FileUploadMultipartDto = z.object({
  multipartId: z.string(), // names the store's multipart upload in `…/uploads/:uploadId/parts`
  parts: z.array(PartUrlDto), // the first parts' PUTs; ask `…/parts` for the rest and before these expire
  complete: SignedRequestDto // POST the CompleteMultipartUpload XML (each part's ETag and checksum) here
})

export const FileUploadDto = z.union([
  // One PUT: name `uploadId` in the webchat turn's `files` once it succeeded.
  SignedRequestDto.extend({ uploadId: z.string(), expiresAt: z.string() }),
  // In parts: name `uploadId` once the complete succeeded.
  z.object({ uploadId: z.string(), expiresAt: z.string(), multipart: FileUploadMultipartDto })
])

export const FileUploadPartsParams = z.object({ id: z.string(), uploadId: z.string().uuid() })

/** More, or fresh, part URLs for a multipart upload: the same cut it was reserved with, and the parts wanted now. */
export const FileUploadPartsBody = z
  .object({
    multipartId: z.string().min(1).max(1024),
    size: z.number().int().positive(),
    partBytes: z.number().int().positive(),
    parts: z.array(z.object({ partNumber: z.number().int().positive(), sha256: TransferSha256 }).strict()).max(100)
  })
  .strict()

export const FileUploadPartsDto = z.object({
  parts: z.array(PartUrlDto),
  complete: SignedRequestDto,
  expiresAt: z.string()
})

/** The download's 200 for the docs: the file's raw bytes, not JSON. */
export const WorkspaceDownloadBody = {
  description: 'The file’s bytes, sent as an attachment.',
  content: { 'application/octet-stream': { schema: z.string().meta({ format: 'binary' }) } }
}

/** `PUT /agents/:id/workspace/file` query — one scratch-workspace file. */
export const PutWorkspaceFileQueryDto = z.object({
  path: z.string().min(1).max(4096)
})
/** Omit `ifMatchMtime` for exclusive create; provide it for optimistic replace.
 * Byte length is rechecked because zod counts characters, not encoded bytes. */
export const PutWorkspaceFileBody = z
  .object({
    content: z.string().max(MAX_WORKSPACE_EDIT_BYTES),
    ifMatchMtime: z.string().datetime().optional()
  })
  .strict()
export const WorkspaceFileWriteDto = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  mtime: z.string()
})

/** `DELETE /agents/:id/workspace/file` query — one unchanged scratch file. */
export const DeleteWorkspaceFileQueryDto = z.object({
  path: z.string().min(1).max(4096),
  ifMatchMtime: z.string().datetime()
})
export const WorkspaceFileDeleteDto = z.object({
  path: z.string()
})

/** `POST /agents/:id/workspace/dir` query — one new, empty scratch-workspace directory. */
export const CreateWorkspaceDirQueryDto = z.object({
  path: z.string().min(1).max(4096)
})
export const WorkspaceDirCreateDto = z.object({
  path: z.string()
})

// ── agent memory (a directory at the agent root: MEMORY.md index + topic files; proxied daemon-local) ──
/** One file in the memory dir. */
export const MemoryFileEntryDto = z.object({
  name: z.string(),
  size: z.number(),
  mtime: z.string() // RFC3339
})
/** `GET /agents/:id/memory/files` — the files in the memory dir (index + topics). */
export const MemoryFilesDto = z.object({
  exists: z.boolean(), // false ⇒ the memory dir does not exist yet
  files: z.array(MemoryFileEntryDto)
})
/** What naming a place layer means, for every route that takes one. */
export const PLACE_LAYER_KEY_DESCRIPTION =
  "A place layer's key, from GET /agents/:id/memory/channels; absent means the shared layer. A layer whose conversation shows the caller no session in the console answers 404, as an absent one does."
/** A place layer's folder key; absent ⇒ the shared layer. */
const MemoryChannelKeyQuery = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9._-]+$/)
  .describe(PLACE_LAYER_KEY_DESCRIPTION)
  .optional()
/** Query for listing memory files, optionally scoped to one channel folder. */
export const MemoryFilesQueryDto = z.object({ channelKey: MemoryChannelKeyQuery })
/** One conversation's place layer in the console's layer picker. */
export const MemoryChannelDto = z.object({
  channelKey: z.string(),
  channel: z.string().nullable(),
  transportScope: z.string().nullable(),
  /** The conversation's platform id, when the daemon or one of its sessions names it. */
  platform: z.string().nullable(),
  /** The conversation's display name, from the daemon or else from the agent's sessions there. */
  name: z.string().nullable(),
  /** False for an organization owner's entry of a layer whose conversation shows them no session: listed, never readable. */
  visible: z.boolean(),
  /** The caller may clear this layer: an organization owner, toward a daemon that can. */
  clearable: z.boolean()
})
export const MemoryChannelsDto = z.object({ channels: z.array(MemoryChannelDto) })
/** `DELETE /agents/:id/memory/channels/:channelKey` — whether there was a layer to clear; never its content. */
export const MemoryChannelClearDto = z.object({ cleared: z.boolean() })
/** Query for reading one memory file: `path` (defaults to the MEMORY.md index) + slice. */
export const MemoryFileQueryDto = z.object({
  channelKey: MemoryChannelKeyQuery,
  path: z.string().min(1).optional(), // memory-dir-relative file name; defaults to MEMORY.md
  offset: z.coerce.number().int().nonnegative().optional(), // byte offset
  limit: z.coerce.number().int().positive().max(65536).optional() // byte count per slice
})
/** Query for reading one file of the caller's own memory layer: the same slice, and never a place layer. */
export const MyMemoryFileQueryDto = MemoryFileQueryDto.omit({ channelKey: true })
/** Query for reading one file a dream staged: the same slice, and never a place layer, since dreams consolidate the shared one. */
export const DreamFileQueryDto = MemoryFileQueryDto.omit({ channelKey: true })
/** `GET /agents/:id/memory[/file]` — one byte slice of a memory file. A
 *  not-yet-created file is data (`exists:false`), not an error. Always utf8 text. */
export const AgentMemoryDto = z.object({
  path: z.string(),
  exists: z.boolean(),
  size: z.number().nullable(),
  mtime: z.string().nullable(), // RFC3339
  content: z.string().nullable(), // utf8 text slice
  offset: z.number().nullable(), // byte offset this slice starts at
  nextOffset: z.number().nullable(), // byte offset to request next; clients must NOT recompute from content
  truncated: z.boolean().nullable() // true ⇒ nextOffset < size (more bytes remain)
})
/** Write query: which memory file to replace (defaults to the MEMORY.md index). */
export const PutMemoryFileQueryDto = z.object({ channelKey: MemoryChannelKeyQuery, path: z.string().min(1).optional() })
/** `PUT /agents/:id/memory[/file]` — replace the whole named memory file.
 *  `ifMatchMtime` (optional) is optimistic concurrency: the mtime the client last
 *  read; the write 409s if the file changed under it. */
export const PutAgentMemoryBody = z.object({ content: z.string(), ifMatchMtime: z.string().optional() }).strict()
/** The written state, so the console can refresh. */
export const AgentMemoryWriteDto = z.object({
  path: z.string(),
  size: z.number(),
  mtime: z.string() // RFC3339
})

/** `GET /agents/:id/memory/history` — newest-first provenance for one managed file. */
export const MemoryHistoryQueryDto = z.object({
  channelKey: MemoryChannelKeyQuery,
  path: z.string().min(1).max(255),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().positive().max(5).optional()
})
export const MemoryHistoryPageDto = z.object({
  events: z.array(MemoryFileHistoryEvent).max(5),
  nextCursor: z.string().uuid().nullable()
})

/** Provider-neutral external-memory administration. Surface discovery carries
 * no plugin/backend identity or connection detail; record responses retain only
 * the canonical profile's bounded provenance. */
export const MemorySurfaceDto = z.object({
  shape: z.enum(['files', 'records', 'none']),
  capabilities: z.array(MemoryPluginOperation)
})
export const MemoryRecordDto = CanonicalMemoryRecord
export const MemoryRecordPageDto = z.object({
  records: z.array(MemoryRecordDto),
  nextCursor: z.string().nullable()
})
export const MemoryRecordResultDto = z.object({ record: MemoryRecordDto })
export const MemoryRecordGetResultDto = z.object({ record: MemoryRecordDto.nullable() })
export const MemoryRecordDeleteResultDto = z.object({ id: z.string(), deleted: z.boolean() })
export const MemoryRecordHistoryPageDto = z.object({
  events: z.array(MemoryPluginHistoryEvent),
  nextCursor: z.string().nullable()
})
export const MemoryRecordSearchBodyDto = z.object({
  query: z.string().min(1).max(32768),
  topK: z.coerce.number().int().positive().max(20).optional(),
  maxBytes: z.coerce.number().int().positive().max(32768).optional()
})
export const MemoryRecordPageQueryDto = z.object({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().positive().max(20).optional()
})
export const MemoryRecordParamDto = z.object({ id: z.string().uuid(), recordId: z.string().min(1).max(512) })
const MemoryRecordMetadataDto = z.record(z.string(), z.unknown()).superRefine((metadata, ctx) => {
  try {
    if (Buffer.byteLength(JSON.stringify(metadata)) <= 64 * 1024) return
  } catch {
    // HTTP JSON cannot contain cycles/BigInt, but keep the schema safe for
    // direct/internal callers too.
  }
  ctx.addIssue({ code: 'custom', message: 'metadata exceeds the 64 KiB encoded limit' })
})
const MemoryRecordTextDto = z
  .string()
  .min(1)
  .max(128 * 1024)
  .refine((text) => Buffer.byteLength(text) <= 128 * 1024, 'text exceeds the 128 KiB encoded limit')
export const CreateMemoryRecordBody = z
  .object({ text: MemoryRecordTextDto, metadata: MemoryRecordMetadataDto.optional() })
  .strict()
export const UpdateMemoryRecordBody = z
  .object({
    text: MemoryRecordTextDto,
    metadata: MemoryRecordMetadataDto.optional(),
    version: z.string().min(1).max(512).optional()
  })
  .strict()
export const DeleteMemoryRecordBody = z.object({ version: z.string().min(1).max(512).optional() }).strict()

// ── memory dreaming (docs/designs/memory-dreaming.md §10) — job metadata + staged review ──
/** One mined skill candidate's review state (D-3; present once skill mining ships). */
export const DreamSkillDto = z.object({
  name: z.string(),
  description: z.string(),
  state: z.enum(['proposed', 'accepted', 'dismissed'])
})
/** A dream job's metadata (never staged bodies). Mirrors protocol `DreamInfo`. */
export const DreamDto = z.object({
  dreamId: z.string(),
  agentId: z.string(),
  status: z.enum(['pending', 'running', 'completed', 'failed', 'canceled', 'adopted', 'discarded', 'superseded']),
  trigger: z.enum(['manual', 'schedule', 'auto']),
  sessionIds: z.array(z.string()),
  snapshotDigest: z.string(),
  executionSessionId: z.string().nullable(),
  runtime: z.string().nullable(),
  model: z.string().nullable(),
  stopReason: z.string().nullable(),
  instructions: z.string().nullable(),
  skills: z.array(DreamSkillDto).nullable(),
  usage: SessionUsageDto.extend({ inputBytes: z.number(), outputBytes: z.number() }).nullable(),
  error: z.object({ type: z.string(), message: z.string() }).nullable(),
  createdAt: z.string(), // RFC3339
  endedAt: z.string().nullable() // RFC3339
})
/** `GET …/dreams` — the agent's dream jobs, newest first. */
export const DreamListDto = z.object({ dreams: z.array(DreamDto) })
/** Body for starting a dream: per-run overrides of the agent's dreaming policy. */
export const StartDreamBody = z
  .object({
    sessionWindow: z.number().int().min(1).max(100).optional(),
    instructions: z.string().max(4096).optional()
  })
  .strict()
/** Body for adopting a dream: fenced by default; `force` overrides the snapshot fence. */
export const AdoptDreamBody = z
  .object({
    force: z.boolean().optional(),
    /** Same-bytes review fence (task #36 Phase B): echo `DreamFilesDto.reviewToken`
     *  from the review read to bind adoption to the exact bytes reviewed. */
    reviewToken: z.string().optional()
  })
  .strict()
/** `GET …/dreams/:dreamId/files` — the staged output store's files (index + topics). */
export const DreamFilesDto = z.object({
  exists: z.boolean(), // false ⇒ nothing staged (yet)
  files: z.array(MemoryFileEntryDto),
  /** Same-bytes review fence token (task #36 Phase B); present only when `exists`. */
  reviewToken: z.string().optional()
})
/** `GET …/dreams/:dreamId/revisions` — why the dream changed each file it named; `problem` set means not applied. */
export const DreamRevisionsDto = z.object({
  exists: z.boolean(), // false ⇒ no revisions log kept for this dream
  revisions: z.array(
    z.object({
      path: z.string(),
      change: z.enum(['corrected', 'dropped', 'moved']),
      why: z.enum(['contradicted', 'transient', 'expired', 'secret']).optional(),
      note: z.string(),
      sessionIds: z.array(z.string()),
      into: z.array(z.string()),
      problem: z.string().optional()
    })
  )
})
/** `GET …/dreams/:dreamId/file` — one byte slice of a staged file (memory/read semantics). */
export const DreamFileDto = z.object({
  path: z.string(),
  exists: z.boolean(),
  size: z.number().nullable(),
  mtime: z.string().nullable(),
  content: z.string().nullable(),
  offset: z.number().nullable(),
  nextOffset: z.number().nullable(),
  truncated: z.boolean().nullable()
})
export const DreamSkillContentDto = z.object({
  name: z.string(),
  exists: z.boolean(),
  skill: z.string().nullable(),
  scripts: z.array(z.object({ path: z.string(), content: z.string() })),
  /** Same-bytes review fence token (task #36 Phase B); present only when `exists`. */
  reviewToken: z.string().optional()
})
/** `POST …/dreams/:dreamId/skills/:name/accept` body — the review fence token. */
export const AcceptDreamSkillBody = z
  .object({
    /** Echo `DreamSkillContentDto.reviewToken` from the skill review read to bind
     *  publication to the exact bytes reviewed (task #36 Phase B). */
    reviewToken: z.string().optional()
  })
  .strict()
export const DreamSkillParam = z.object({
  id: z.string().uuid(),
  dreamId: z.string().min(1).max(128),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
})
export const DreamIdParam = z.object({ id: z.string().uuid(), dreamId: z.string().min(1).max(128) })

/** One skill an agent's workspace can load, tagged by where it came from. */
export const LocalSkillEntryDto = z.object({
  name: z.string(),
  description: z.string().nullable(),
  origin: z.enum(['dream-accepted', 'managed', 'git-source', 'repo']),
  path: z.string()
})
/** `GET /agents/:id/skills/local` — the workspace skill inventory. `materialized`
 *  is false when the workspace has not been prepared yet, so an empty list then
 *  means "unknown", not "no skills". */
export const LocalSkillsDto = z.object({
  materialized: z.boolean(),
  skills: z.array(LocalSkillEntryDto)
})

/** One slash command the agent's runtime advertised over ACP. */
export const RuntimeCommandDto = z.object({
  name: z.string(),
  description: z.string(),
  hint: z.string().nullable(),
  /** Record-time skill classification (see protocol RuntimeCommand.skill); absent on older daemons. */
  skill: z.boolean().optional()
})
/** `GET /agents/:id/commands` — what the agent's runtime can be asked to run. `reported` is false
 *  until a session has advertised a list, so an empty list then means "unknown", not "none". */
export const RuntimeCommandsDto = z.object({
  reported: z.boolean(),
  updatedAt: z.string().optional(),
  sessionId: z.string().optional(),
  commands: z.array(RuntimeCommandDto)
})

export const WorkspaceGitFileDto = z.object({
  path: z.string(),
  index: z.string(), // staged (X) status char
  workingDir: z.string(), // unstaged (Y) status char
  additions: z.number().nullable(), // `git diff HEAD --numstat` lines added; null ⇒ untracked / binary / older daemon
  deletions: z.number().nullable() // …and lines removed
})

export const WorkspaceGitCommitDto = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
  committedAt: z.string() // RFC3339
})

/** `GET /agents/:id/workspace/gitstatus` — repo/branch/commit + is the tree clean?
 *  `repo`/`agentDir` come from the agent config (CP); the rest is live from the
 *  owning daemon's checkout. */
export const WorkspaceGitStatusDto = z.object({
  isRepo: z.boolean(), // false ⇒ from-scratch workspace (no .git); git ops are N/A
  clean: z.boolean(), // true ⇒ no staged / unstaged / untracked changes
  repo: z.string().nullable(), // full remote address (github mode); null ⇒ unknown
  agentDir: z.string().nullable(), // subdir within the repo the agent runs in
  branch: z.string().nullable(),
  tracking: z.string().nullable(), // upstream ref, if tracked
  ahead: z.number().nullable(),
  behind: z.number().nullable(),
  files: z.array(WorkspaceGitFileDto), // changed paths (bounded; see `truncated`)
  truncated: z.boolean(), // true ⇒ the `files` list was capped
  lastCommit: WorkspaceGitCommitDto.nullable(), // HEAD commit; null ⇒ no commits yet
  lastFetchAt: z.string().nullable() // RFC3339; when the checkout last fetched/pulled
})

/** `GET /agents/:id/workspace/gitdiff` query. `scope` is a closed vocabulary, not a
 *  boolean: a querystring `staged=false` coerces to `true` and shows the wrong side. */
export const WorkspaceGitDiffQueryDto = WorkspaceScopeQueryDto.extend({
  path: z.string().min(1).max(4096), // workspace-relative POSIX path (a directory diffs its subtree)
  scope: z.enum(['unstaged', 'staged']).default('unstaged') // 'staged' ⇒ index vs HEAD; 'unstaged' ⇒ worktree vs index
})

/** `GET /agents/:id/workspace/gitdiff` — one path's unified diff, or the data saying
 *  why there is none (`diff:null` + `exists:true` + `binary:false` ⇒ no changes). */
export const WorkspaceGitDiffDto = z.object({
  path: z.string(),
  isRepo: z.boolean(), // false ⇒ from-scratch workspace (no .git); nothing to diff
  exists: z.boolean(), // false ⇒ the path is neither changed nor present in the workspace
  diff: z.string().nullable(), // unified-diff text as git emits it (bounded; see `truncated`)
  binary: z.boolean(), // true ⇒ git reports a binary change, so there is no text to show
  truncated: z.boolean() // true ⇒ `diff` is only the head of a bigger diff
})

/** `GET /agents/:id/workspace/gitlog` query — the newest commits of the checkout. */
export const WorkspaceGitLogQueryDto = WorkspaceScopeQueryDto.extend({
  limit: z.coerce.number().int().positive().max(MAX_WORKSPACE_LOG_COMMITS).optional()
})

export const WorkspaceGitLogCommitDto = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
  author: z.string(),
  committedAt: z.string(), // RFC3339
  pushed: z.boolean() // true ⇒ reachable from the branch's upstream ref
})

/** `GET /agents/:id/workspace/gitlog` — newest-first commits; an empty repo is data
 *  (`commits: []`). `tracking` null ⇒ tracks nothing, so every `pushed` reads false. */
export const WorkspaceGitLogDto = z.object({
  isRepo: z.boolean(), // false ⇒ from-scratch workspace (no .git); no log
  commits: z.array(WorkspaceGitLogCommitDto),
  truncated: z.boolean(), // true ⇒ this range has more commits than the requested limit
  tracking: z.string().nullable(), // upstream ref `pushed` was computed against
  // The base ref the listing excludes (`<base>..HEAD`), so the commits are this branch's own work;
  // null ⇒ the checkout sits on the base branch itself and the list is its full history.
  base: z.string().nullable()
})

/** `POST /agents/:id/workspace/gitpull` — outcome of a forced ff-only pull. A
 *  pull that can't fast-forward is `ok:false` (data), not an HTTP error. */
export const WorkspaceGitPullDto = z.object({
  isRepo: z.boolean(),
  ok: z.boolean(), // true ⇒ fast-forwarded or already up to date
  detail: z.string().nullable(), // human summary or failure reason
  changed: z.number().nullable(), // files changed by the pull
  insertions: z.number().nullable(),
  deletions: z.number().nullable()
})

// ── workspace git writes (executed only on the owning daemon; the CP stores nothing) ──
/** `POST /agents/:id/workspace/gitstage|gitunstage` body — the paths to move across the
 *  index. An empty list is accepted and answers with the fresh status, because staging
 *  nothing is data, not a bad request. The byte total is rechecked because zod counts
 *  characters while the wire cap counts encoded bytes. */
export const WorkspaceGitStageBody = z
  .object({
    paths: z
      .array(z.string().min(1).max(4096))
      .max(MAX_WORKSPACE_STAGE_PATHS)
      .refine(
        (paths) =>
          paths.reduce((total, path) => total + Buffer.byteLength(path, 'utf8'), 0) <= MAX_WORKSPACE_STAGE_PATH_BYTES,
        { message: `paths exceed ${MAX_WORKSPACE_STAGE_PATH_BYTES} bytes in total` }
      )
  })
  .strict()

/** `POST /agents/:id/workspace/gitcommit` body — the message git receives verbatim. */
export const WorkspaceGitCommitBody = z
  .object({
    message: z.string().min(1).max(MAX_WORKSPACE_COMMIT_MESSAGE) // subject + optional body
  })
  .strict()

/** `POST /agents/:id/workspace/gitcommit` — outcome of one commit. Nothing staged, a
 *  blank message, a daemon with no registered commit identity and a git refusal are all
 *  `ok:false` + `reason` (data), not HTTP errors. */
export const WorkspaceGitCommitResultDto = z.object({
  isRepo: z.boolean(), // false ⇒ from-scratch workspace (no .git); nothing to commit
  ok: z.boolean(), // true ⇒ a commit was created
  sha: z.string().nullable(), // full hash of the new commit; null unless ok
  detail: z.string().nullable(), // human summary or refusal reason (daemon-scrubbed)
  reason: WorkspaceGitWriteReason.nullable() // machine reason; null when ok
})

/** `POST /agents/:id/workspace/gitpush` — outcome of one push. A diverged branch, a
 *  detached HEAD, a branch with no upstream and a remote rejection are all `ok:false` +
 *  `reason` (data); a push with nothing to send is `ok:true` with `ahead:0`. */
export const WorkspaceGitPushResultDto = z.object({
  isRepo: z.boolean(), // false ⇒ from-scratch workspace (no .git); nothing to push
  ok: z.boolean(), // true ⇒ the remote now has every local commit on this branch
  detail: z.string().nullable(), // human summary or refusal reason (daemon-scrubbed)
  ahead: z.number().nullable(), // commits STILL ahead of the upstream (0 once pushed)
  reason: WorkspaceGitWriteReason.nullable() // machine reason; null when ok
})

/** `POST /agents/:id/workspace/gitmessage` — a commit message drafted on the AGENT's own
 *  runtime (the CP never calls a model provider). Every way the draft can fail to appear
 *  is data (`ok:false` + `detail`): nothing staged, a runtime that declines, a timeout. */
export const WorkspaceGitMessageResultDto = z.object({
  ok: z.boolean(), // true ⇒ `message` is present and usable
  message: z.string().nullable(), // conventional-commit subject + optional body
  detail: z.string().nullable() // human explanation of a refusal
})

// ── agent background tasks (projected live from the owning daemon's lease; nothing stored) ──
/** `GET /agents/:id/tasks` query. `sessionId` is REQUIRED, unlike every workspace read: the
 *  daemon's background-task lease is keyed per (agent, ACP session) and there is no per-agent
 *  aggregate but a boolean, so an unscoped list would have nothing to answer with. */
export const AgentTasksQueryDto = z.object({
  sessionId: z.string().min(1) // ACP session id (== the CP session row's id)
})

/** One background task of one ACP session. `state` is the daemon's closed vocabulary: no
 *  `queued` (the lifecycle feed's only start edge is `task_started`), and `done` means
 *  "settled with no reported failure" because most settle edges carry no status at all. */
export const AgentTaskDto = z.object({
  id: z.string(), // runtime-local task id
  description: z.string().nullable(), // null ⇒ the runtime named none
  state: TaskState,
  subagent: z.boolean(), // the runtime's own internal Task invocation — carried, filtered at render
  startedAt: z.string(), // RFC3339
  endedAt: z.string().nullable(), // RFC3339; null ⇒ still running
  detail: z.string().nullable() // the terminal status the runtime reported, when it named one
})

// One check on the PR's head commit, over one vocabulary regardless of which kind of check reported it.
export const SessionPullRequestCheckDto = z.object({
  name: z.string(),
  state: z.enum(['success', 'failure', 'pending', 'skipped', 'neutral']),
  detail: z.string().nullable(), // GitHub's own word for it, verbatim
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  url: z.string().nullable()
})

// One reviewer's CURRENT review, not one review event; `isBot` ⇒ a GitHub App identity, not a person.
export const SessionPullRequestReviewDto = z.object({
  author: z.string(),
  state: z.enum(['approved', 'changes_requested', 'commented', 'dismissed', 'pending']),
  isBot: z.boolean()
})

// One UNRESOLVED review thread. Bodies are user content: proxied, never persisted.
export const SessionPullRequestThreadDto = z.object({
  location: z.string(), // `path:line`, the path alone, or a PR-level thread
  body: z.string(),
  author: z.string(),
  isOutdated: z.boolean()
})

// `?refresh=true` bypasses the projection's TTL but not its in-flight coalescing (a double press is
// one GitHub read). `z.stringbool()`, NOT `z.coerce.boolean()` — the latter truthy-coerces "false".
export const SessionPullRequestQueryDto = z.object({
  refresh: z.stringbool().optional()
})

// `GET /sessions/:id/pull-request` — identity from Postgres survives a GitHub failure (`degraded`
// says why, the live lists empty, the nullable fields below fall back to what Postgres knows).
export const SessionPullRequestDto = z.object({
  // The code host this pull request lives on, so a client names it ("View on GitHub") without assuming; GitHub only today.
  provider: z.enum(['github']),
  repoFullName: z.string(),
  pullNumber: z.number().int(),
  title: z.string(),
  body: z.string(), // the PR description as plain text; empty while degraded
  state: z.enum(['open', 'closed', 'merged']).nullable(), // null only degraded with no Postgres fact
  isDraft: z.boolean().nullable(),
  url: z.string(),
  headRef: z.string(),
  // The head commit this answer describes; a merge sends it back as `expectedHeadOid` to merge only what was shown. Null when degraded.
  headOid: z.string().nullable(),
  baseRef: z.string(),
  additions: z.number().int().nullable(), // null while degraded — no stored line counts to fall back on
  deletions: z.number().int().nullable(),
  reviewDecision: z.enum(['approved', 'changes_requested', 'review_required']).nullable(),
  checks: z.array(SessionPullRequestCheckDto),
  checksTruncated: z.boolean(),
  reviews: z.array(SessionPullRequestReviewDto),
  threads: z.array(SessionPullRequestThreadDto),
  unresolvedCount: z.number().int(), // a floor when `threadsTruncated`
  threadsTruncated: z.boolean(),
  // Whether a merge-when-ready watcher is armed for this pull request RIGHT NOW, read live from the
  // edge that would perform the merge. null ⇒ nobody could be asked (no live daemon, or one too old
  // to serve the frame), which is different from a confident "not armed".
  autoMergeArmed: z.boolean().nullable(),
  // Where that watcher runs, and therefore how long it lives: `sandbox` dies with the agent's pod,
  // `daemon` with the daemon process. Null when nothing is armed.
  autoMergePlacement: z.enum(['sandbox', 'daemon']).nullable(),
  // The watcher's own last verdict — "checks running: build", "changes requested", "conflicts with
  // the base branch". The answer GitHub's auto-merge never gave; null when it has none.
  autoMergeWaitingOn: z.string().nullable(),
  // A GitHub refusal or an unreachable GitHub on the last tick. The watcher stays ARMED through it:
  // the usual cure is the next commit, so this is a status line, not a terminal state.
  autoMergeError: z.string().nullable(),
  // true ⇒ an arm from this session names it (its agent is the pull request's and the serving daemon places arms by session), so this session's wake starts the pod a sleeping arm is refused for.
  autoMergeSessionPlaced: z.boolean(),
  // Whether the owning agent may merge or arm: write-tier and the installation accepted pull_requests:write. Postgres-only, so a read-tier agent renders a disabled control.
  canArmAutoMerge: z.boolean(),
  // Whether THIS caller may merge or arm/disarm merge-when-ready: anyone who may send messages in this session, never an org viewer.
  canMerge: z.boolean(),
  degraded: z.boolean(),
  degradedReason: z.enum(['rate_limited', 'denied', 'unreachable']).nullable(),
  // The agent's own recorded review, present ONLY on a degraded answer — GitHub's list is authoritative when it answered.
  agentReview: z.enum(['approved', 'changes_requested', 'commented']).nullable(),
  // Which identity source named this pull request: the owning review `run`, or the session worktree's
  // own head branch. The panel says so, because the two answer different questions about the session.
  linkedBy: z.enum(['run', 'head-branch']),
  // The head branch a `head-branch` link resolved through; null for a run-linked PR.
  linkBranch: z.string().nullable(),
  // Whose checkout that branch was read from: this session's own worktree, or the agent's `shared`
  // primary tree, where every session on the agent works and the PR is not exclusively this session's.
  linkScope: z.enum(['session', 'shared']).nullable(),
  // true ⇒ that branch has more than one OPEN pull request and this is the first of them.
  linkAmbiguous: z.boolean()
})
export type SessionPullRequestDtoT = z.infer<typeof SessionPullRequestDto>

export const SessionPullRequestAutoMergeBodyDto = z.object({ enabled: z.boolean() })
/** `POST /sessions/:id/pull-request/auto-merge` — the edge watcher's state after the call
 *  (idempotent). `waitingOn` is what it is holding for on its first tick, when it already knows. */
export const SessionPullRequestAutoMergeDto = z.object({
  armed: z.boolean(),
  placement: z.enum(['sandbox', 'daemon']).nullable(),
  waitingOn: z.string().nullable(),
  error: z.string().nullable()
})
/** `POST /sessions/:id/sandbox-keep-alive` — whether the agent's pod is being held for this page,
 *  and why. `held:false` with no reasons is the ordinary answer for a clean tree and no armed merge;
 *  `asleep` means the pod is already suspended (a keep-alive never wakes one). */
export const SessionSandboxKeepAliveDto = z.object({
  held: z.boolean(),
  reasons: z.array(z.enum(['uncommitted-files', 'auto-merge-armed'])),
  ttlMs: z.number().int().positive().nullable(),
  placement: z.enum(['sandbox', 'daemon']).nullable(),
  asleep: z.boolean()
})

/** `POST /sessions/:id/pull-request/merge` — the merged outcome after the call (idempotent on an already-merged PR). */
export const SessionPullRequestMergeDto = z.object({ merged: z.boolean() })
/** `POST /sessions/:id/pull-request/merge` body — the head the caller was shown (the GET's `headOid`); omitted pins the CP's current projection. */
export const SessionPullRequestMergeBodyDto = z
  .object({ expectedHeadOid: z.string().min(1).max(64).optional() })
  .nullish()

/** `GET /agents/:id/tasks` — live tasks first, then the daemon's bounded settled history.
 *  `tracked:false` means the owning daemon holds no lease for this session (a non-Claude
 *  runtime, an adapter without the lifecycle extension, or nothing emitted yet), which is a
 *  different statement from "this session has no background tasks". */
export const AgentTasksDto = z.object({
  sessionId: z.string(),
  tracked: z.boolean(),
  tasks: z.array(AgentTaskDto),
  truncated: z.boolean() // true ⇒ the daemon held more tasks than this page carries
})

/** `POST /agents/:id/wake` — what the serving daemon observed. `running` = the sandbox is reachable
 *  now; `starting` = the resume is in flight, poll the read; `unsupported` = nothing to wake (a
 *  machine-placed agent, or a daemon that runs no sandboxes). */
export const AgentWakeDto = z.object({ state: z.enum(['running', 'starting', 'unsupported']) })

/** `POST /agents/:id/wake` query — the isolated session whose own sandbox to wake; omit for the agent's. */
export const AgentWakeQueryDto = z.object({ sessionId: z.string().min(1).optional() })

// ── usage report ingress (the non-daemon adapter of the report interface) ──
/** The batch body of the service-authenticated usage endpoint. Its element IS the
 *  daemon EVT's payload schema, deliberately: one payload, two authenticated
 *  adapters, one writer — reusing the wire schema is what keeps them from drifting.
 *  The report never names its own source; the adapter stamps it.
 *
 *  Two fields are narrowed for this ingress, because its reports are what gets
 *  BILLED: the cost is the exact decimal string only (never a JSON number, so no
 *  amount reaches billing through a float), and both the amount and its currency are
 *  mandatory. A missing amount must not be read as zero spend, so one bad report
 *  fails the whole batch — which the caller then retries in full. */
export const UsageReportBatchBody = z.object({
  reports: z
    .array(
      UsageReport.extend({
        usage: UsageReport.shape.usage.extend({ costAmount: DecimalAmount, costCurrency: z.string().min(1) })
      })
    )
    .min(1)
    .max(1000)
})
export type UsageReportBatchBodyT = z.infer<typeof UsageReportBatchBody>

// ── usage dashboard (aggregated from the persisted per-session usage store) ──
/** The window is the CALLER's to choose, as an explicit half-open `[from, to)` in UTC.
 *  The console's 24h/7d/30d/90d buttons are presets it turns into one of these, and a
 *  billing period is another — so one route serves both instead of the API owning a
 *  fixed menu of windows. Both ends are required: an implied "until now" would quietly
 *  give a closed accounting period a moving edge. */
export const UsageQueryDto = z
  .object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    /** One ingress, or both when omitted. Scopes totals, every breakdown, and the series. */
    source: z.enum(['daemon', 'gateway']).optional(),
    // Client timezone offset in minutes, as `Date.prototype.getTimezoneOffset()`
    // reports it (UTC − local; e.g. UTC-8 ⇒ 480). Aligns the spend-over-time
    // buckets to the viewer's local day/hour instead of UTC. Defaults to 0 (UTC).
    tz: z.coerce.number().int().min(-900).max(900).default(0)
  })
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), {
    message: '`from` must be strictly before `to`',
    path: ['from']
  })
  // The series is one bucket per day (per hour under two days), so the window's width
  // bounds an allocation. Refuse an over-wide span instead of building it.
  .refine((q) => Date.parse(q.to) - Date.parse(q.from) <= MAX_USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000, {
    message: `the window may span at most ${MAX_USAGE_WINDOW_DAYS} days`,
    path: ['to']
  })

/** An amount in an aggregate RESPONSE. A plain string, not `DecimalAmount`: these are
 *  derived by subtraction, so a downward correction can still make one negative, and a
 *  reader is better served by the real figure than by a schema that refuses to send it. */
const AggregateAmountDto = z.string()

/** Per-agent rollup over the selected range (summed tokens/cost + session count). */
export const UsageAgentDto = z.object({
  agentId: z.string(),
  sessions: z.number(),
  totalTokens: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  thoughtTokens: z.number(),
  cachedReadTokens: z.number(),
  cachedWriteTokens: z.number(),
  costAmount: AggregateAmountDto
})
export const UsageModelDto = UsageAgentDto.omit({ agentId: true }).extend({
  model: z.string().nullable()
})
/** Per-ingress rollup — which authenticated ingress metered the sessions. */
export const UsageSourceDto = UsageAgentDto.omit({ agentId: true }).extend({
  source: z.enum(['daemon', 'gateway'])
})
export const UsageDto = z.object({
  /** The window actually aggregated, echoed back as the caller sent it. */
  from: z.string(),
  to: z.string(),
  accessSyncDegraded: z.boolean().optional(),
  accessIssues: z.array(SessionAccessIssueDto).optional(),
  // Every amount is an exact decimal string: this aggregate is what billing reads, so
  // the roll-up never rounds and the console only formats what it is given.
  totals: z.object({
    sessions: z.number(),
    totalTokens: z.number(),
    costAmount: AggregateAmountDto,
    costCurrency: z.string().nullable()
  }),
  agents: z.array(UsageAgentDto),
  models: z.array(UsageModelDto),
  sources: z.array(UsageSourceDto),
  // Usage withheld from attribution by either resource or session access; absent for owners and settlement workloads.
  // The independent rollup has no agent or session IDs and is present even when withheld rows cost zero.
  unattributed: UsageAgentDto.omit({ agentId: true }).optional(),
  // Each agent's coordinator sessions under Auto, a part of that agent's row, only where the reader may attribute them.
  coordinators: z.array(UsageAgentDto).optional(),
  // Zero-filled hourly (up to two days) or daily buckets; start is a UTC ISO instant and model '' means unreported.
  // Agent and model groupings include only nonzero deltas.
  // Series follows attribution: complete for owners, otherwise excluding the unattributed residual from every bucket.
  // Caller-chosen windows can still reveal the residual timeline by differencing totals; see session-visibility.md.
  series: z.object({
    bucket: z.enum(['hour', 'day']),
    points: z.array(
      z.object({
        start: z.string(),
        costAmount: AggregateAmountDto,
        byAgent: z.record(z.string(), AggregateAmountDto),
        byModel: z.record(z.string(), AggregateAmountDto)
      })
    )
  })
})

// ── shared ────────────────────────────────────────────────────────────────
export const IdParam = z.object({ id: z.string() })
export const HealthDto = z.object({ status: z.literal('ok') })
/** Liveness (`/livez`): the process is up. Static — stays green through drain. */
export const LivezDto = z.object({ status: z.literal('ok') })
/** Readiness (`/readyz`): `ok` when serving; `shutting_down`/`db_unreachable`
 *  accompany a 503 so K8s drops the pod from the Service during a rolling update. */
export const ReadyzDto = z.object({ status: z.enum(['ok', 'shutting_down', 'db_unreachable']) })
/** An agent's Google Meeting integration (google-meeting-service.md §14); null when the agent does not have it. */
export const AgentMeetingIntegrationDto = z.object({
  integration: z
    .object({
      /** How the bot joins: signed in with an AgentConnect Google account, or anonymously as a guest. */
      joinMode: MeetingJoinMode,
      /** When whoever added it confirmed the one-time notice. */
      noticeAcceptedAt: z.string(),
      addedByUserId: z.string().nullable(),
      addedAt: z.string()
    })
    .nullable()
})
export type AgentMeetingIntegrationDtoT = z.infer<typeof AgentMeetingIntegrationDto>

export const PutAgentMeetingIntegrationBody = z
  .object({
    /** Absent keeps the stored mode, or `account` when adding. */
    joinMode: MeetingJoinMode.optional(),
    /** Confirms the one-time notice; needed when adding. */
    acceptNotice: z.boolean().optional()
  })
  .strict()

export const ErrorDto = z.object({
  error: z.string(),
  statusCode: z.number(),
  message: z.string(),
  /** Machine-readable denial reason where the console branches on it (e.g.
   *  github user-authz: GITHUB_IDENTITY_REQUIRED vs USER_NO_ACCESS). */
  code: z.string().optional(),
  /** Field-level validation problems, e.g. a Decision condition that does not fit its question. */
  issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).optional(),
  /** What a refusal names beyond its code; declared here because the serializer drops any key a response schema omits. */
  details: z.record(z.string(), z.unknown()).optional()
})

/** The Slack install funnels' error shape. A refusal carrying
 *  `code: 'SLACK_MISSING_SCOPES'` also names the required bot scopes the
 *  workspace authorization did not grant — the console renders THAT list, since
 *  "reinstall the app" is only actionable when it says what is absent. Every
 *  other refusal from those routes omits the field and reads as a plain
 *  {@link ErrorDto}. */
export const SlackInstallErrorDto = ErrorDto.extend({
  missingScopes: z.array(z.string()).optional()
})

// Inferred response types — route handlers return these so the zod type provider
// type-checks the handler's payload against its declared response schema.
export type DaemonViewDtoT = z.infer<typeof DaemonViewDto>
export type DaemonFleetDtoT = z.infer<typeof DaemonFleetDto>
export type DaemonCapabilityDtoT = z.infer<typeof DaemonCapabilityDto>
export type ApiKeyDtoT = z.infer<typeof ApiKeyDto>
export type AgentDtoT = z.infer<typeof AgentDto>
export type IntegrationDtoT = z.infer<typeof IntegrationDto>
export type IntegrationChannelDtoT = z.infer<typeof IntegrationChannelDto>
export type BotDtoT = z.infer<typeof BotDto>
export type SlackBotRefreshDtoT = z.infer<typeof SlackBotRefreshDto>
export type MeDtoT = z.infer<typeof MeDto>
export type MeAccessDtoT = z.infer<typeof MeAccessDto>
export type UserApiKeyDtoT = z.infer<typeof UserApiKeyDto>
export type MemberDtoT = z.infer<typeof MemberDto>
export type MemberRemovalPreviewDtoT = z.infer<typeof MemberRemovalPreviewDto>
export type OrgInviteLinkDtoT = z.infer<typeof OrgInviteLinkDto>
export type AcceptedOrgInviteLinkDtoT = z.infer<typeof AcceptedOrgInviteLinkDto>
export type OrgDtoT = z.infer<typeof OrgDto>
export type CronDtoT = z.infer<typeof CronDto>
export type SessionDtoT = z.infer<typeof SessionDto>
export type WorkspaceFilesDtoT = z.infer<typeof WorkspaceFilesDto>
export type WorkspaceFileDtoT = z.infer<typeof WorkspaceFileDto>
export type AgentMemoryDtoT = z.infer<typeof AgentMemoryDto>
export type AgentMemoryWriteDtoT = z.infer<typeof AgentMemoryWriteDto>
export type MemoryFilesDtoT = z.infer<typeof MemoryFilesDto>
export type MemoryHistoryPageDtoT = z.infer<typeof MemoryHistoryPageDto>
export type MemorySurfaceDtoT = z.infer<typeof MemorySurfaceDto>
export type MemoryRecordPageDtoT = z.infer<typeof MemoryRecordPageDto>
export type MemoryRecordResultDtoT = z.infer<typeof MemoryRecordResultDto>
export type MemoryRecordGetResultDtoT = z.infer<typeof MemoryRecordGetResultDto>
export type MemoryRecordDeleteResultDtoT = z.infer<typeof MemoryRecordDeleteResultDto>
export type MemoryRecordHistoryPageDtoT = z.infer<typeof MemoryRecordHistoryPageDto>
export type DreamDtoT = z.infer<typeof DreamDto>
export type DreamListDtoT = z.infer<typeof DreamListDto>
export type DreamFilesDtoT = z.infer<typeof DreamFilesDto>
export type DreamRevisionsDtoT = z.infer<typeof DreamRevisionsDto>
export type DreamFileDtoT = z.infer<typeof DreamFileDto>
export type WorkspaceGitStatusDtoT = z.infer<typeof WorkspaceGitStatusDto>
export type WorkspaceGitDiffDtoT = z.infer<typeof WorkspaceGitDiffDto>
export type WorkspaceGitLogDtoT = z.infer<typeof WorkspaceGitLogDto>
export type WorkspaceGitPullDtoT = z.infer<typeof WorkspaceGitPullDto>
export type WorkspaceGitCommitResultDtoT = z.infer<typeof WorkspaceGitCommitResultDto>
export type WorkspaceGitPushResultDtoT = z.infer<typeof WorkspaceGitPushResultDto>
export type WorkspaceGitMessageResultDtoT = z.infer<typeof WorkspaceGitMessageResultDto>
export type AgentTasksDtoT = z.infer<typeof AgentTasksDto>
export type AgentWakeDtoT = z.infer<typeof AgentWakeDto>
export type ErrorDtoT = z.infer<typeof ErrorDto>

// ── computers (computer-use.md §2.2, §3.6, §4.1) ─────────────────────────
export const ComputerDto = z.object({
  id: z.string(),
  name: z.string(),
  ownerUserId: z.string(),
  kind: z.enum(COMPUTER_KINDS),
  isolation: z.enum(COMPUTER_ISOLATIONS),
  os: z.enum(COMPUTER_OSES),
  osVersion: z.string(),
  session: z.enum(COMPUTER_SESSIONS),
  /** `offline` also when a live status went stale: the desktop's channel stopped without a clean close. */
  status: z.enum(COMPUTER_STATUSES),
  capabilities: ComputerCapabilitiesSchema,
  /** The last `doctor` report from the Computer channel, each failure with its fix; null until it first connects. */
  doctor: ComputerDoctorReport.nullable(),
  desktopDaemonVersion: z.string(),
  driverVersion: z.string(),
  policy: ComputerPolicySchema,
  visibility: ResourceVisibilityEnum,
  sharedWith: z.array(z.string()),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  /** Set while a console Stop holds it paused (computer-use.md §6); only the policy's editor may resume it. */
  stoppedAt: z.string().nullable(),
  stoppedByUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The caller may stop, revoke, delete or re-share it. */
  canEdit: z.boolean(),
  /** Days screenshots of this Computer are kept now: its policy's value or the deployment default; 0 stores none. */
  screenshotRetentionDays: z.number().int(),
  /** The caller may change how it is used: the registrant of a self-hosted computer, or an editor of a managed one. */
  canEditPolicy: z.boolean(),
  /** Which agents may use it (computer-use.md §4.1): none, the selected agents, or every agent of the organization. */
  agentAccess: ComputerAgentAccess,
  /** The caller may give it to an agent or take it away: any editor, except of a per-agent or ephemeral computer, which follows its agent. */
  canEditAgentAccess: z.boolean(),
  /** A managed computer's allocation mode (computer-use.md §15.1); null for a self-hosted one. */
  allocation: z.enum(COMPUTER_ALLOCATIONS).nullable(),
  /** The agent a `per-agent` or `ephemeral` computer was made for. */
  ownerAgentId: z.string().nullable(),
  /** The session an `ephemeral` computer was made for. */
  poolSessionId: z.string().nullable(),
  /** Where the pool has the computer: provisioning, registering, awake, sleeping, waking, failed or reclaiming. */
  poolPhase: z.enum(COMPUTER_POOL_PHASES).nullable(),
  /** Why the pool's last step for it failed, if it did. */
  poolError: z.string().nullable(),
  /** The pool actions the caller may take now (computer-use.md §10): wake, sleep and reset a `per-agent` or `manual` computer. */
  poolActions: z.object({ wake: z.boolean(), sleep: z.boolean(), reset: z.boolean() }),
  /** The session that holds its control lease now (computer-use.md §4.4), if any. */
  lease: z
    .object({ sessionId: z.string(), agentId: z.string(), agentName: z.string().nullable(), acquiredAt: z.string() })
    .nullable(),
  /** The sessions waiting in line for the lease, first in line first. */
  waiting: z.array(z.object({ sessionId: z.string(), agentId: z.string(), since: z.string() })),
  /** Its running agent desktops (computer-use.md §3.9), each with its own lease and line; null while agents share one desktop. */
  desktops: z
    .array(
      z.object({
        /** The desktop daemon's id for it, which a viewer token's `desktop` names. */
        id: z.string(),
        agentId: z.string(),
        status: z.enum(COMPUTER_STATUSES),
        lease: z
          .object({
            sessionId: z.string(),
            agentId: z.string(),
            agentName: z.string().nullable(),
            acquiredAt: z.string()
          })
          .nullable(),
        waiting: z.array(z.object({ sessionId: z.string(), agentId: z.string(), since: z.string() }))
      })
    )
    .nullable()
})
export type ComputerDtoT = z.infer<typeof ComputerDto>

/** `POST /computers/pool`: a `manual` managed computer from the Kubernetes pool (computer-use.md §15.1). */
export const CreatePoolComputerBody = z
  .object({
    name: z.string().trim().min(1).max(120),
    /** How it is used; omitted fields take the managed defaults. */
    policy: ComputerPolicySchema.optional(),
    /** Which agents may use it; absent means none until someone grants them. */
    agentAccess: ComputerAgentAccess.optional(),
    /** Who sees it, and so who may give it to their agents; everyone in the organization when omitted. */
    visibility: ResourceVisibilityEnum.optional(),
    sharedWith: z.array(z.string()).optional()
  })
  .strict()

/** `GET /computers/pool`: whether this deployment runs managed computers and can start one now (computer-use.md §15.1). */
/** An organization's managed computer quotas (computer-use.md §15.5): the deployment's defaults, its override and what applies. */
export const ComputerQuotaStatusDto = z.object({
  defaults: ComputerQuotasSchema,
  override: ComputerQuotaOverrideSchema.nullable(),
  limits: ComputerQuotasSchema,
  /** What the organization uses now; monthly figures are for the current UTC month. */
  used: z.object({
    runningDesktops: z.number().int(),
    desktops: z.number().int(),
    storageGib: z.number(),
    monthlyDesktopHours: z.number(),
    modes: z.record(
      z.enum(COMPUTER_ALLOCATIONS),
      z.object({ runningDesktops: z.number().int(), desktops: z.number().int() })
    ),
    viewers: z.number().int(),
    monthlyViewerGib: z.number(),
    screenshotStorageGib: z.number()
  }),
  /** One managed desktop's volume, in GiB. */
  volumeGib: z.number(),
  /** Whether the caller may change the override: a deployment administrator. */
  canEdit: z.boolean()
})
export const SetComputerQuotasBody = z.object({ override: ComputerQuotaOverrideSchema.nullable() }).strict()

/** Where an organization's managed desktops' browser traffic leaves (§15.4); never the proxy password. */
export const ComputerEgressDto = z.object({
  /** `deployment`: the deployment's own (data-centre) egress; `proxy`: the organization's proxy. */
  mode: z.enum(['deployment', 'proxy']),
  url: z.string().nullable(),
  username: z.string().nullable(),
  passwordSet: z.boolean(),
  /** Whether this deployment lets an organization use its own proxy. */
  orgProxyAllowed: z.boolean(),
  /** The deployment's note about its own egress, such as its region. */
  description: z.string().nullable(),
  canEdit: z.boolean()
})
export const SetComputerEgressBody = ComputerEgressUpdate

const ComputerUsageRowDto = z.object({
  runningSeconds: z.number().int(),
  sleepingSeconds: z.number().int(),
  /** Kept volume size times the time it was held. */
  volumeGibSeconds: z.number().int(),
  /** Viewer media the relays forwarded over TURN. */
  relayedBytes: z.number().int()
})
/** Metered Computer use in [from, to) by UTC day (computer-use.md §15.5), with screenshot storage. */
export const ComputerUsageDto = z.object({
  from: z.string(),
  to: z.string(),
  totals: ComputerUsageRowDto,
  /** By allocation mode; a self-hosted Computer's TURN bytes count under `self-hosted`. */
  allocations: z.array(ComputerUsageRowDto.extend({ allocation: z.string() })),
  days: z.array(ComputerUsageRowDto.extend({ day: z.string() })),
  /** Per Computer; `name` is null for one removed since, or one the caller cannot see. */
  computers: z.array(
    ComputerUsageRowDto.extend({
      computerId: z.string(),
      name: z.string().nullable(),
      kind: z.string(),
      allocation: z.string().nullable()
    })
  ),
  screenshots: z.object({
    written: z.object({ count: z.number().int(), bytes: z.number().int() }),
    stored: z.object({ count: z.number().int(), bytes: z.number().int() })
  })
})

export const ComputerPoolStatusDto = z.object({
  /** The deployment runs the pool (`COMPUTER_POOL_ENABLED`). */
  enabled: z.boolean(),
  /** A pool member that can start, wake or sleep a desktop is connected now. */
  available: z.boolean()
})

/** `PUT /computers/:id/agent-access`: the whole agent access (computer-use.md §4.1). */
export const SetComputerAgentAccessBody = ComputerAgentAccess.strict()

/** One agent on a Computer's Selected agent access. */
export const ComputerAgentParams = z.object({ id: z.string(), agentId: z.uuid() })
export const ComputerListDto = z.array(ComputerDto)

/** One call a desktop daemon served, or a watching from an app device (`viewer.watch`) (computer-use.md §8.2); typed text appears only as `textLength`. */
export const ComputerAuditEntryDto = z.object({
  id: z.string(),
  at: z.string(),
  tool: z.string(),
  /** The caller: `agentId/sessionId` for an agent session, `app-device:<deviceId>` for a device watching, else a local client or viewer name. */
  client: z.string(),
  agentId: z.string().nullable(),
  sessionId: z.string().nullable(),
  outcome: z.enum(['ok', 'error']),
  code: z.string().nullable(),
  /** How the call was approved; null for a call that did not come from an agent session. */
  approval: z.enum(COMPUTER_APPROVAL_RESULTS).nullable(),
  args: z.record(z.string(), z.unknown()),
  textLength: z.number().int().nullable(),
  ms: z.number().int(),
  screenshotRef: z.string().nullable(),
  /** The desktop daemon's id for the agent desktop that served it (§3.9); null for the main desktop. */
  desktop: z.string().nullable()
})
export const ComputerAuditPageDto = z.object({
  entries: z.array(ComputerAuditEntryDto),
  /** Pass back as `cursor` for older entries; null on the last page. */
  nextCursor: z.string().nullable()
})
/** `POST /computers/:id/viewer` query: the agent desktop to watch (computer-use.md §3.9); absent or `main`, the main desktop. */
export const ComputerViewerQuery = z.object({
  desktop: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .optional(),
  mode: z
    .literal('view')
    .optional()
    .describe('Ask for a watch-only token even when the caller could take control; the mobile app always sends it.')
})

export const ComputerAuditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(200).optional(),
  agentId: z.uuid().optional(),
  sessionId: z.string().min(1).max(256).optional()
})

/** One stored screenshot of a session (computer-use.md §9), with a short-lived signed URL to read it. */
export const ComputerScreenshotDto = z.object({
  /** The reference the tool result in the session timeline carries: `sha256:<hex>`. */
  ref: z.string(),
  sha256: z.string(),
  computerId: z.string(),
  agentId: z.string(),
  takenAt: z.string(),
  bytes: z.number().int(),
  contentType: z.string(),
  /** When retention removes it. */
  expiresAt: z.string(),
  url: z.string(),
  urlExpiresAt: z.string()
})
export const ComputerScreenshotPageDto = z.object({
  screenshots: z.array(ComputerScreenshotDto),
  /** Pass back as `cursor` for later screenshots; null on the last page. */
  nextCursor: z.string().nullable()
})
export const ComputerScreenshotListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().min(1).max(200).optional()
})
export const ComputerScreenshotParams = z.object({
  sessionId: z.string().min(1).max(256),
  sha256: z.string().regex(/^[0-9a-f]{64}$/)
})
export const ComputerScreenshotSessionParam = z.object({ sessionId: z.string().min(1).max(256) })
/** A shared file's snapshot (agent-authored-attachments.md §4.1): its session and the digest prefix its share marker records. */
export const SessionSharedFileParams = z.object({
  sessionId: z.string().min(1).max(256),
  sha256: z.string().regex(/^[0-9a-f]{16,64}$/)
})
export const SessionSharedFileQuery = z.object({ name: z.string().min(1).max(255).optional() })
export const SessionSharedFileDto = z.object({
  name: z.string(),
  bytes: z.number().int(),
  url: z.string(),
  expiresAt: z.string()
})
// ── Artifacts (artifacts.md §4, §8.1): metadata, one revision's manifest, and one file's signed GET ──
export const ArtifactParams = z.object({ artifactId: z.string().uuid() })
export const ArtifactRevisionParams = ArtifactParams.extend({ revision: z.coerce.number().int().positive() })
export const ArtifactFileQuery = z.object({ path: z.string().min(1).max(1024) })
const ArtifactProducerDto = z.object({ agentId: z.string(), name: z.string() })
export const ArtifactManifestFileDto = z.object({
  path: z.string(),
  sha256: z.string(),
  bytes: z.number().int(),
  mediaType: z.string(),
  /** `recording` for a meeting's call audio in its notes (meeting-notetaker.md §6). */
  role: z.enum(['recording']).optional()
})
export const ArtifactRevisionSummaryDto = z.object({
  number: z.number().int(),
  entry: z.string(),
  entryMediaType: z.string(),
  fileCount: z.number().int(),
  totalBytes: z.number().int(),
  producedBy: ArtifactProducerDto,
  /** Null for revision 1 of a fork made at the click, which no session published (artifacts.md §11.7). */
  producedInSessionId: z.string().nullable(),
  createdAt: z.string()
})
/** The Open session or Fork button for the caller on the latest revision (artifacts.md §11.7, D29, D49); an older revision is always Fork. */
export const ArtifactEditDto = z.object({
  /** `edit` (owner and editors) is Open session on the latest revision; `fork` (viewers) copies the revision shown into an artifact of the caller's; `none` offers neither. */
  action: z.enum(['edit', 'fork', 'none']),
  /** Why `agentId` is null for Edit or Fork: the producing agent was deleted, or the caller cannot use it, so they pick one. */
  reason: z.enum(['agent-deleted', 'agent-unavailable']).nullable(),
  /** The agent to open a session with, and a fork's producer; null when the caller must pick one, or for `none`. */
  agentId: z.string().nullable(),
  /** For `edit`: the caller's own web conversation of the newest revision they started, a task's climbed to its conversation; null opens a new web session with `agentId`. */
  session: z.object({ id: z.string(), conversationId: z.string() }).nullable()
})
/** A person as the artifact routes show one; `userId` is null for someone known only by a platform identity. */
const ArtifactPersonDto = z.object({
  userId: z.string().nullable(),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  platform: z.string().nullable()
})
const ArtifactGrantRoleDto = z.enum(['viewer', 'editor'])
const ArtifactGeneralAccessTierDto = z.enum(['restricted', 'conversation', 'organization', 'link'])
/** A People-with-access principal as a request names it (artifacts.md §4.1, §6.4). */
export const ArtifactPrincipalBody = z.discriminatedUnion('kind', [
  /** `user:<id>` for a member, or `<platform>:<workspace>:<uid>` for a chat identity that may not be linked yet. */
  z.object({ kind: z.literal('identity'), identity: z.string().min(1).max(512) }).strict(),
  z.object({ kind: z.literal('organization') }).strict(),
  /** One conversation scope of the organization: its provider and scope id. */
  z
    .object({ kind: z.literal('conversation'), provider: z.string().min(1).max(64), scopeId: z.string().uuid() })
    .strict(),
  /** An agent's editors; only an existing entry's role can be changed. */
  z.object({ kind: z.literal('agentEditors'), agentId: z.string().uuid() }).strict()
])
/** One People-with-access entry; `key` names it to `removeArtifactAccess`. */
const ArtifactAccessEntryDto = z.object({
  key: z.string(),
  principal: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('identity'), identity: z.string(), person: ArtifactPersonDto }),
    z.object({ kind: z.literal('organization') }),
    z.object({ kind: z.literal('conversation'), provider: z.string(), scopeId: z.string() }),
    /** `agentName` is null once the agent was deleted. */
    z.object({ kind: z.literal('agentEditors'), agentId: z.string(), agentName: z.string().nullable() })
  ]),
  role: ArtifactGrantRoleDto
})
/** The artifact's sharing (artifacts.md §6.1, §6.2): owner, general access, the editors-can-share switch and People with access. */
const ArtifactSharingDto = z.object({
  owner: ArtifactPersonDto.nullable(),
  /** `role` is meaningless for `restricted`; `listed` is true only for an `organization` tier on the Artifacts page. */
  generalAccess: z.object({
    tier: ArtifactGeneralAccessTierDto,
    role: ArtifactGrantRoleDto,
    listed: z.boolean(),
    inherited: z.boolean().optional(),
    sourceFolderId: z.string().nullable().optional(),
    linkPath: z.string().nullable().optional()
  }),
  editorsCanShare: z.boolean(),
  /** The effective conversation scope, inherited or recorded at creation; null when neither is available. */
  conversation: z
    .object({ provider: z.string(), scopeId: z.string(), displayName: z.string().nullable().optional() })
    .nullable(),
  entries: z.array(ArtifactAccessEntryDto)
})
export const ArtifactDto = z.object({
  id: z.string(),
  title: z.string(),
  audience: z.object({
    visibility: z.enum(['private', 'org', 'external', 'editors']),
    externalProvider: z.string().nullable(),
    editorsAgentId: z.string().nullable()
  }),
  /** Null for an artifact organization owners manage; `userId` is null for an owner known only by a platform identity. */
  owner: ArtifactPersonDto.nullable(),
  viewerIsOwner: z.boolean(),
  /** The caller's role (artifacts.md §6.1); these reads need a view, so it is set. */
  role: z.enum(['owner', 'editor', 'viewer']).nullable(),
  sharing: ArtifactSharingDto,
  /** The folder it is in, only when the caller can view that folder; null at the top level or otherwise (artifacts.md §15). */
  folder: z.object({ id: z.string(), name: z.string() }).nullable(),
  originSessionId: z.string().nullable(),
  /** Whether `originSessionId` still exists and the caller can view it, for the link back to the session (artifacts.md §11.3). */
  originSessionVisible: z.boolean(),
  latestRevision: z.number().int(),
  /** Null unless a fork (artifacts.md §7.4): its source and the revision it was built on; `title` only when the caller can view the source. */
  forkedFrom: z.object({ artifactId: z.string(), revision: z.number().int(), title: z.string().nullable() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** What the caller may do (artifacts.md §6.3); `revokeShares` also resets links and deletes, and one's own link may be turned off without it. */
  permissions: z.object({
    rename: z.boolean(),
    changeAudience: z.boolean(),
    sharePublic: z.boolean(),
    revokeShares: z.boolean(),
    /** Change People with access and general access. */
    share: z.boolean(),
    transferOwnership: z.boolean(),
    /** Switch "Editors can change permissions and share". */
    setEditorsCanShare: z.boolean(),
    delete: z.boolean(),
    /** Turn links off and reset them. */
    moderateLinks: z.boolean(),
    /** Move it into a folder or out of one (artifacts.md §6.1 rule 11); the destination is checked when moving. */
    move: z.boolean(),
    /** Restore an older revision as the new latest (artifacts.md D46): the owner and editors, never on notes. */
    restore: z.boolean()
  }),
  edit: ArtifactEditDto,
  notes: z
    .boolean()
    .describe(
      'True when the artifact is the notes of an archived conversation or a meeting (notes.md); the console shows it with no remote image.'
    ),
  /** Notes only: the agent that writes them, the integration whose archive holds the conversation and its kind, or a meeting with no integration. */
  notesSource: z
    .discriminatedUnion('kind', [
      z.object({ agentId: z.string(), integrationId: z.string(), kind: z.enum(['group', 'direct']) }),
      z.object({ agentId: z.string(), integrationId: z.null(), kind: z.literal('meeting'), meetingId: z.string() })
    ])
    .nullable(),
  /** Ready revisions, newest first. */
  revisions: z.array(ArtifactRevisionSummaryDto)
})
export const SessionArtifactParams = z.object({ sessionId: z.string().min(1).max(256) })
const SESSION_ARTIFACT_PAGE_MAX = 50
export const SessionArtifactListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(SESSION_ARTIFACT_PAGE_MAX).default(25),
  cursor: z.string().min(1).max(200).optional()
})
/** `getArtifact`'s fields without the revision list, plus the latest ready revision. */
export const SessionArtifactDto = ArtifactDto.omit({
  revisions: true,
  notes: true,
  notesSource: true,
  originSessionVisible: true
}).extend({
  latest: ArtifactRevisionSummaryDto
})
export const SessionArtifactPageDto = z.object({
  artifacts: z.array(SessionArtifactDto),
  /** Pass back as `cursor` for older artifacts; null on the last page. */
  nextCursor: z.string().nullable()
})
// ── The organization's Artifacts page (artifacts.md §6.3, §11.5): list, rename and audience change ──
const ARTIFACT_PAGE_MAX = 50
export const ArtifactKindDto = z.enum(ARTIFACT_KINDS)
export const ArtifactListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(ARTIFACT_PAGE_MAX).default(25),
  cursor: z.string().min(1).max(200).optional(),
  /** `mine`, `shared` (the organization tier included) or `org` (artifacts.md §11.5); absent is everything the caller can view. */
  place: z.enum(['mine', 'shared', 'org']).optional(),
  /** For older clients: `mine` is `place=mine`, `org` is everything the caller can view; `place` wins when both are given. */
  scope: z.enum(['mine', 'org']).optional(),
  /** Artifacts with a ready revision this agent produced. */
  agentId: z.string().uuid().optional(),
  /** The latest revision's entry opens as this kind. */
  type: ArtifactKindDto.optional(),
  /** Only artifacts with an active `public` share. */
  publiclyShared: z.enum(['true']).optional(),
  /** Only artifacts directly in this folder, which the caller must be able to view; `root` is the top level (artifacts.md §15). */
  folderId: z.union([z.literal('root'), z.string().uuid()]).optional()
})
/** A list row: `listSessionArtifacts`'s fields plus what the Artifacts page shows. */
export const OrgArtifactDto = SessionArtifactDto.extend({
  /** How the latest revision's entry opens (artifacts.md §9). */
  kind: ArtifactKindDto,
  /** Whether the artifact has any active share, and any active `public` share. */
  shared: z.object({ any: z.boolean(), public: z.boolean() }),
  /** Whether `originSessionId` still exists and the caller can view it, for the link back to the session. */
  originSessionVisible: z.boolean()
})
export const OrgArtifactPageDto = z.object({
  artifacts: z.array(OrgArtifactDto),
  /** Pass back as `cursor` for older artifacts; null on the last page. */
  nextCursor: z.string().nullable()
})
// ── Notes (notes.md §7.2): the notes artifacts the caller can view, by source ──
export const NotesListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(ARTIFACT_PAGE_MAX).default(25),
  cursor: z.string().min(1).max(200).optional(),
  /** Only notes of group conversations, of direct ones, or of meetings. */
  kind: z.enum(['group', 'direct', 'meeting']).optional()
})
export const NotesEntryDto = z.object({
  artifactId: z.string().uuid(),
  /** The notes' title: the source conversation's name until a person renames them. */
  title: z.string(),
  agentId: z.string().uuid(),
  /** The bot's integration for an archived conversation; null for a meeting. */
  integrationId: z.string().uuid().nullable(),
  /** The archived conversation's id, or a meeting's `meetingId`. */
  conversationId: z.string(),
  kind: z.enum(['group', 'direct', 'meeting']),
  /** Meeting notes only: the meeting, as the agent's daemon records it. */
  meetingId: z.string().uuid().optional(),
  latestRevision: z.number().int(),
  /** When the latest revision was written. */
  writtenAt: z.string()
})
export const NotesPageDto = z.object({
  notes: z.array(NotesEntryDto),
  /** Pass back as `cursor` for older notes; null on the last page. */
  nextCursor: z.string().nullable()
})
export const NotesSourceMediaParams = ArtifactParams.extend({ messageId: z.string().min(1).max(512) })
export const NotesSourceQuery = z.object({
  limit: z.coerce.number().int().min(1).max(NOTES_SOURCE_PAGE_MAX).default(NOTES_SOURCE_PAGE_DEFAULT),
  cursor: NotesSourceMessagesReq.shape.cursor
})
export const NotesTranscriptQuery = z.object({
  limit: z.coerce.number().int().min(1).max(NOTES_SOURCE_MEETING_PAGE_MAX).default(NOTES_SOURCE_PAGE_DEFAULT),
  cursor: NotesSourceMeetingReq.shape.cursor
})
export const NotesTranscriptPageDto = z.object({
  /** Newest first: each transcribed span with its caption speaker when one overlapped it. */
  segments: z.array(MeetingTranscriptSegment),
  /** Pass back as `cursor` for earlier segments; absent on the last page. */
  nextCursor: z.string().optional(),
  /** Spans of the meeting that were not transcribed, as ISO times. */
  gaps: z.array(z.object({ from: z.string(), to: z.string() })).optional(),
  /** The meeting's state as its daemon holds it. */
  state: MeetingState,
  /** The meeting's title, when the daemon has one. */
  title: z.string().optional()
})
export const NotesSourceMessageDto = NotesSourceMessage.extend({
  /** The organization's remark for a human sender, shown in place of `senderName`, which stays the platform's. */
  remark: z.string().optional()
})
export const NotesSourcePageDto = z.object({
  /** Newest first; `text` only on a text message. */
  messages: z.array(NotesSourceMessageDto),
  /** The platform of the notes' bot, which keys its senders' remarks. */
  platform: z.string(),
  /** Whether the caller may set or clear a sender's remark: organization owners only. */
  canEditRemarks: z.boolean(),
  /** Pass back as `cursor` for older messages; absent on the last page. */
  nextCursor: z.string().optional(),
  /** A span the archive reports it did not keep, as ISO times. */
  gap: z.object({ from: z.string(), to: z.string() }).optional()
})
// ── Person remarks: names organization owners set for chat participants, per platform ──
export const PersonRemarkParams = z.object({
  platform: z.string().min(1).max(64),
  personId: z.string().min(1).max(512)
})
export const SetPersonRemarkBody = z.object({ name: PersonRemarkName }).strict()
export const PersonRemarkDto = z.object({ platform: z.string(), personId: z.string(), name: z.string() })
export const UpdateArtifactBody = z
  .object({ title: ArtifactTitle.optional(), audience: z.enum(['private', 'org']).optional() })
  .strict()
  .refine((body) => body.title !== undefined || body.audience !== undefined, 'name a title, an audience or both')
export const SetArtifactAccessBody = z.object({ principal: ArtifactPrincipalBody, role: ArtifactGrantRoleDto }).strict()
export const RemoveArtifactAccessQuery = z.object({ key: z.string().min(1).max(600) })
export const SetArtifactGeneralAccessBody = z
  .object({
    tier: ArtifactGeneralAccessTierDto,
    /** The role the tier gives; ignored for `restricted`. */
    role: ArtifactGrantRoleDto.default('viewer'),
    /** "Listed on the Artifacts page"; only the `organization` tier keeps it. */
    listed: z.boolean().default(false)
  })
  .strict()
export const SetArtifactEditorsCanShareBody = z.object({ enabled: z.boolean() }).strict()
// ── Folders (artifacts.md §4.1, §15): the same owner, list and general access as an artifact, and a parent ──
export const ArtifactFolderParams = z.object({ folderId: z.string().uuid() })
const ArtifactFolderRefDto = z.object({ id: z.string(), name: z.string() })
export const ArtifactFolderDto = z.object({
  id: z.string(),
  name: z.string(),
  /** The folders above it that the caller can view, top first; it stops below the first one they cannot view (§15). */
  path: z.array(ArtifactFolderRefDto),
  /** Null for a folder organization owners manage. */
  owner: ArtifactPersonDto.nullable(),
  viewerIsOwner: z.boolean(),
  role: z.enum(['owner', 'editor', 'viewer']).nullable(),
  /** As an artifact's; `link` general access is reserved for the folder's public page and cannot be set yet. */
  sharing: ArtifactSharingDto,
  /** `notes` or `meeting-notes` for the organization's Notes or Meeting Notes folder, which can only be viewed: every permission but viewing is false (notes.md D12). */
  kind: z.enum(NOTES_FOLDER_KINDS).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  permissions: z.object({
    /** Create a folder in it or put an artifact or folder in it. */
    addTo: z.boolean(),
    rename: z.boolean(),
    share: z.boolean(),
    move: z.boolean(),
    transferOwnership: z.boolean(),
    setEditorsCanShare: z.boolean(),
    delete: z.boolean()
  })
})
const ARTIFACT_FOLDER_PAGE_MAX = 100
export const ArtifactFolderListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(ARTIFACT_FOLDER_PAGE_MAX).default(50),
  cursor: z.string().min(1).max(1200).optional(),
  /** The folder whose subfolders to list, which the caller must be able to view; `root` is the top level. */
  parentId: z.union([z.literal('root'), z.string().uuid()]).optional(),
  /** `mine`, `shared` (the organization tier included) or `org`; absent is every folder the caller can view. */
  place: z.enum(['mine', 'shared', 'org']).optional()
})
export const ArtifactFolderPageDto = z.object({
  folders: z.array(ArtifactFolderDto),
  /** Pass back as `cursor` for the next folders by name; null on the last page. */
  nextCursor: z.string().nullable()
})
export const CreateArtifactFolderBody = z
  .object({
    name: ArtifactTitle,
    /** The folder to create it in; absent or null is the caller's top level. */
    parentId: z.string().uuid().nullable().optional()
  })
  .strict()
export const RenameArtifactFolderBody = z.object({ name: ArtifactTitle }).strict()
export const MoveArtifactFolderBody = z
  .object({
    /** The destination folder; null is the folder owner's top level. */
    parentId: z.string().uuid().nullable(),
    /** Check the move and list who would lose access, without moving. */
    dryRun: z.boolean().default(false)
  })
  .strict()
export const MoveArtifactBody = z
  .object({
    /** The destination folder; null is the artifact owner's top level. */
    folderId: z.string().uuid().nullable(),
    dryRun: z.boolean().default(false)
  })
  .strict()
/** One grant a folder being left gave and nothing at the destination or on the item itself still gives (artifacts.md §6.1 rule 11). */
const ArtifactLostAccessDto = z.object({
  folder: ArtifactFolderRefDto,
  /** `entry`: a People-with-access entry; `generalAccess`: the folder's tier; `owner`: the folder's owner, who edits what is in it. */
  source: z.enum(['entry', 'generalAccess', 'owner']),
  /** The entry's principal, or the owner as an identity; null for `generalAccess`. */
  principal: ArtifactAccessEntryDto.shape.principal.nullable(),
  /** The tier for `generalAccess`; null otherwise. */
  tier: ArtifactGeneralAccessTierDto.nullable(),
  role: ArtifactGrantRoleDto
})
export const ArtifactMoveDto = z.object({
  dryRun: z.boolean(),
  losesAccess: z.array(ArtifactLostAccessDto),
  /** `getArtifact`'s body after the move while the caller can still view it; null for a dry run or otherwise. */
  artifact: ArtifactDto.nullable()
})
export const ArtifactFolderMoveDto = z.object({
  dryRun: z.boolean(),
  losesAccess: z.array(ArtifactLostAccessDto),
  /** `getArtifactFolder`'s body after the move while the caller can still view it; null for a dry run or otherwise. */
  folder: ArtifactFolderDto.nullable()
})
export const TransferArtifactOwnershipBody = z.object({ userId: z.string().min(1).max(256) }).strict()
export const CreateArtifactForkBody = z
  .object({
    /** The ready revision to copy: the one the caller is looking at. */
    revision: z.number().int().positive(),
    /** Required when the producing agent was deleted or the caller cannot use it; otherwise absent or that agent. */
    agentId: z.string().uuid().optional(),
    /** One per confirmation; repeating it returns the same fork. */
    idempotencyKey: z.string().min(8).max(128)
  })
  .strict()
export const RestoreArtifactRevisionBody = z
  .object({
    /** The latest revision the caller saw; the restore is refused once another is the latest (artifacts.md §5.6). */
    baseRevision: z.number().int().positive(),
    /** One per confirmation; repeating it returns the same restored revision. */
    idempotencyKey: z.string().min(8).max(128)
  })
  .strict()
/** `getArtifact`'s body once the restored revision is the latest, and its number. */
export const ArtifactRestoreDto = ArtifactDto.extend({ restoredRevision: z.number().int() })
/** `getArtifact`'s body for the new fork, its console path, and the agent to open a session with. */
export const ArtifactForkDto = ArtifactDto.extend({ linkPath: z.string(), agentId: z.string() })
export const ArtifactRevisionDto = ArtifactRevisionSummaryDto.extend({
  artifactId: z.string(),
  latestRevision: z.number().int(),
  manifest: z.object({ entry: z.string(), files: z.array(ArtifactManifestFileDto) })
})
export const ArtifactFileUrlDto = ArtifactManifestFileDto.extend({ url: z.string(), expiresAt: z.string() })
/** At most this many paths per batch signing request, one site's first screen and more (mobile-artifacts.md S2). */
export const ARTIFACT_SIGN_BATCH_MAX = 200
const ArtifactSignPaths = z
  .array(z.string().min(1).max(1024))
  .min(1)
  .max(ARTIFACT_SIGN_BATCH_MAX)
  .refine((paths) => new Set(paths).size === paths.length, { message: 'paths must be distinct' })
export const ArtifactFilesSignBody = z.object({ paths: ArtifactSignPaths }).strict()
/** One signed download per requested path, in request order. */
export const ArtifactFileUrlListDto = z.object({ files: z.array(ArtifactFileUrlDto) })
// ── Artifact links (artifacts.md §4, §8.3): the artifact's `latest` link, `public` or `org`; revision links are gone (D45) ──
export const ArtifactShareAudienceDto = z.enum(['public', 'org'])
export const ArtifactShareKindDto = z.enum(['latest', 'revision'])
export const ArtifactShareParams = ArtifactParams.extend({ shareId: z.string().uuid() })
export const CreateArtifactShareBody = z
  .object({
    /** Refused with 410 `ARTIFACT_REVISION_LINKS_REMOVED`: no link stays on one revision (artifacts.md D45). */
    revision: z.number().int().positive().optional(),
    /** The audience an off or new link is turned on with; a live link keeps its own. */
    audience: ArtifactShareAudienceDto
  })
  .strict()
export const UpdateArtifactShareBody = z.object({ audience: ArtifactShareAudienceDto }).strict()
const ArtifactSharePersonDto = z.object({
  userId: z.string().nullable(),
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  platform: z.string().nullable()
})
/** One link as its managers see it; the address only for a caller who can view the artifact. */
export const ArtifactShareDto = z.object({
  id: z.string(),
  artifactId: z.string(),
  /** `latest` opens the newest ready revision when it is opened; `revision` stays on `revision`. */
  kind: ArtifactShareKindDto,
  /** The link's own revision; null for a `latest` link. */
  revision: z.number().int().nullable(),
  audience: ArtifactShareAudienceDto,
  /** Whether the link opens; an off link answers 410 until it is turned on again. */
  live: z.boolean(),
  /** Made before D27: its address was never stored, so it can be turned off but not on, copied or reset. */
  legacy: z.boolean(),
  /** The token's last six characters behind an ellipsis, to tell links apart. */
  displayTail: z.string(),
  /** Who last turned it on or switched its audience; `userId` is null for one known only by a platform identity. */
  enabledBy: ArtifactSharePersonDto,
  /** Who created the row. */
  createdBy: ArtifactSharePersonDto,
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Null while the link is on. */
  revokedAt: z.string().nullable(),
  /** The link token; null for a legacy link, in moderation lists and for a caller who cannot view the artifact. */
  token: z.string().nullable(),
  /** The console path that opens the link, `/share/<token>`; null with `token`. */
  linkPath: z.string().nullable(),
  /** `linkPath` on the console origin; null with `token` or when the deployment does not know that origin. */
  link: z.string().nullable()
})
export const ArtifactShareListDto = z.object({ shares: z.array(ArtifactShareDto) })
export const OrgArtifactShareListQuery = z.object({
  /** Only `public` shares are moderated (artifacts.md §6.3). */
  audience: z.enum(['public']).default('public'),
  limit: z.coerce.number().int().min(1).max(ARTIFACT_PAGE_MAX).default(25),
  cursor: z.string().min(1).max(200).optional()
})
/** A moderated link: the link and its artifact's metadata, never its manifest, files or address. */
export const OrgArtifactShareDto = ArtifactShareDto.extend({
  artifact: z.object({
    id: z.string(),
    title: z.string(),
    owner: ArtifactDto.shape.owner,
    /** Whether the caller is in the artifact's audience and may open it. */
    viewerCanView: z.boolean()
  })
})
export const OrgArtifactSharePageDto = z.object({
  shares: z.array(OrgArtifactShareDto),
  /** Pass back as `cursor` for older shares; null on the last page. */
  nextCursor: z.string().nullable()
})
export const CreatedArtifactShareDto = ArtifactShareDto.extend({
  /** Whether this request turned the link on; false when it was already live and kept its audience. */
  turnedOn: z.boolean()
})
/** The share token travels in the body so it stays out of request URLs, traces and access logs. */
export const SharedArtifactBody = z.object({ token: z.string().min(1).max(256) }).strict()
export const SharedArtifactFileBody = z
  .object({
    token: z.string().min(1).max(256),
    path: z.string().min(1).max(1024),
    /** The revision the page read; a `latest` link that has moved on since answers 409 rather than mix revisions. */
    revision: z.number().int().positive().optional()
  })
  .strict()
export const SharedArtifactFilesBody = z
  .object({
    token: z.string().min(1).max(256),
    paths: ArtifactSignPaths,
    /** As in `SharedArtifactFileBody`. */
    revision: z.number().int().positive().optional()
  })
  .strict()
/** What a share link shows (artifacts.md §8.3): the artifact and one revision, no session, owner or conversation. */
export const SharedArtifactDto = z.object({
  /** Names the revision's content-domain origin (§5.5); grants nothing by itself. */
  artifactId: z.string(),
  title: z.string(),
  /** Always `latest` since D45: `revision` is the newest ready revision at this request. */
  kind: ArtifactShareKindDto,
  audience: ArtifactShareAudienceDto,
  /** The source organization's display name, for the user-generated-content banner. */
  organization: z.object({ name: z.string() }),
  sharedAt: z.string(),
  /** The artifact is notes (notes.md), shown with no remote image. */
  notes: z.boolean(),
  revision: z.object({
    number: z.number().int(),
    entry: z.string(),
    entryMediaType: z.string(),
    fileCount: z.number().int(),
    totalBytes: z.number().int(),
    createdAt: z.string(),
    manifest: z.object({ entry: z.string(), files: z.array(ArtifactManifestFileDto) })
  })
})
// ── A folder's public address (artifacts.md §4.1, §15): one `public` link per folder, live while it is Anyone with the link ──
export const ArtifactFolderShareParams = ArtifactFolderParams.extend({ shareId: z.string().uuid() })
/** A folder's address as its managers see it; the same fields as an artifact's `latest` link, with its folder. */
export const ArtifactFolderShareDto = ArtifactShareDto.omit({
  artifactId: true,
  kind: true,
  revision: true,
  legacy: true
}).extend({
  folderId: z.string(),
  /** The console path that opens it, `/share/folders/<token>`; null with `token`. */
  linkPath: z.string().nullable()
})
export const ArtifactFolderShareListDto = z.object({ shares: z.array(ArtifactFolderShareDto) })
export const OrgArtifactFolderShareListQuery = OrgArtifactShareListQuery.omit({ audience: true })
/** A moderated folder address: the address's fields and its folder's name and owner, never its content or address. */
export const OrgArtifactFolderShareDto = ArtifactFolderShareDto.extend({
  folder: z.object({
    id: z.string(),
    name: z.string(),
    owner: ArtifactDto.shape.owner,
    /** Whether the caller may open the folder in the console. */
    viewerCanView: z.boolean()
  })
})
export const OrgArtifactFolderSharePageDto = z.object({
  shares: z.array(OrgArtifactFolderShareDto),
  nextCursor: z.string().nullable()
})
/** A folder's share page read: the token, the folder below the shared one to open (absent: the shared one) and a page cursor. */
export const SharedArtifactFolderBody = z
  .object({
    token: z.string().min(1).max(256),
    folderId: z.string().uuid().optional(),
    cursor: z.string().min(1).max(400).optional()
  })
  .strict()
const SharedFolderRefDto = z.object({ id: z.string(), name: z.string() })
/** What a folder's public address shows (§15): one folder under the shared one, its subfolders then its artifacts, no owner or list. */
export const SharedArtifactFolderDto = z.object({
  /** The shared folder, which the address opens. */
  root: SharedFolderRefDto,
  /** The folder read now: `root` or one in it. */
  folder: SharedFolderRefDto,
  /** From `root` down to `folder`, both included. */
  path: z.array(SharedFolderRefDto),
  organization: z.object({ name: z.string() }),
  sharedAt: z.string(),
  /** The folders in `folder` on this page, by name; they come before any artifact. */
  folders: z.array(SharedFolderRefDto.extend({ updatedAt: z.string() })),
  /** The artifacts in `folder` on this page, newest-updated first, each with its newest ready revision. */
  artifacts: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      /** As `listArtifacts`' `kind`: what the console renders it as. */
      kind: z.string(),
      updatedAt: z.string(),
      revision: z.object({ number: z.number().int(), entry: z.string(), entryMediaType: z.string() })
    })
  ),
  /** Pass back as `cursor` for the rest of the folder; null on the last page. */
  nextCursor: z.string().nullable()
})
/** One artifact in a public folder, by the folder's token. */
export const SharedFolderArtifactBody = z
  .object({ token: z.string().min(1).max(256), artifactId: z.string().uuid() })
  .strict()
export const SharedFolderArtifactFileBody = SharedArtifactFileBody.extend({ artifactId: z.string().uuid() }).strict()
export const SharedFolderArtifactFilesBody = SharedArtifactFilesBody.extend({ artifactId: z.string().uuid() }).strict()
/** `readSharedArtifact`'s body for an artifact in a public folder, with the folder it is directly in. */
export const SharedFolderArtifactDto = SharedArtifactDto.extend({ folder: SharedFolderRefDto })
/** Screenshot storage an organization used (computer-use.md §9): bytes written in the window and held now. */
export const ComputerScreenshotUsageDto = z.object({
  from: z.string(),
  to: z.string(),
  /** Screenshots stored in the window, counted per UTC day; kept after the screenshots themselves expire. */
  written: z.object({ count: z.number().int(), bytes: z.number().int() }),
  /** Screenshots held now, not yet expired. */
  stored: z.object({ count: z.number().int(), bytes: z.number().int() })
})
/** Sessions the organization started this UTC month beside its session policy (org-session-policy.md). */
export const SessionMonthUsageDto = z.object({
  /** Sessions the Control Plane first recorded since `monthStart`. */
  used: z.number().int(),
  /** The policy's monthly session limit; null when there is no limit or no policy. */
  limit: z.number().int().nullable(),
  /** The stored policy revision; null when the organization has no policy. */
  policyRevision: z.number().int().nullable(),
  /** Whether new sessions past `limit` are refused now; false without an enforced limit or while the install counts only. */
  enforcing: z.boolean(),
  monthStart: z.string().datetime(),
  resetsAt: z.string().datetime(),
  asOf: z.string().datetime()
})
export const ComputerScreenshotUsageQuery = z
  .object({ from: z.string().datetime({ offset: true }), to: z.string().datetime({ offset: true }) })
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), {
    message: '`from` must be strictly before `to`',
    path: ['from']
  })

export const CreateComputerRegistrationBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    ttlMinutes: z.number().int().min(5).max(COMPUTER_REGISTRATION_MAX_TTL_MINUTES).optional(),
    /** Who sees the new Computer; Selected with only the registrant when omitted, who always stays in a Selected audience. */
    visibility: ResourceVisibilityEnum.optional(),
    sharedWith: z.array(z.string()).optional()
  })
  .strict()

export const ComputerRegistrationDto = z.object({
  registrationId: z.string(),
  /** One-time registration token, shown exactly once. */
  token: z.string(),
  displayTail: z.string(),
  name: z.string().nullable(),
  expiresAt: z.string(),
  /** Where the desktop daemon exchanges the token for its Computer key. */
  exchangeUrl: z.string(),
  /** The computer image reference for a Docker Computer, at the version this CP runs. */
  computerImage: z.string(),
  /** The npm channel of this CP's release, which the console's CLI command pins (`latest` for stable, `rc` otherwise). */
  cliChannel: z.enum(['stable', 'rc'])
})

/** A short-lived viewer credential for the console's embedded viewer (computer-use.md §7, §10). */
export const ComputerViewerGrantDto = z.object({
  /** Bearer for the desktop's viewer API through a relay; a credential, never logged. Renew before `expiresAt`. */
  token: z.string(),
  expiresAt: z.string(),
  /** The token's lifetime from minting; renew from this, since the browser clock may disagree with `expiresAt`. */
  expiresInMs: z.number().int(),
  /** `view` watches only; `control` may also take over input. */
  mode: z.enum(['view', 'control']),
  /** Relay origins to try in order; the desktop is attached to each relay it dialed. */
  relays: z.array(z.string()),
  /** TURN servers with short-lived credentials for media without a direct UDP path; empty when none are configured. */
  iceServers: z.array(z.object({ urls: z.array(z.string()), username: z.string(), credential: z.string() })),
  /** The relays' `stun:` addresses for hole punching media peer to peer; empty when none serve STUN or the policy turns it off. */
  stunUrls: z.array(z.string()),
  /** False when the desktop has no UDP a browser can reach (a managed computer's pod), so the viewer starts at TURN. */
  directMedia: z.boolean()
})

/** Whether a desktop daemon has spent a registration token yet, for the console's Add Computer dialog. */
export const ComputerRegistrationStatusDto = z.object({
  registrationId: z.string(),
  expiresAt: z.string(),
  consumedAt: z.string().nullable(),
  /** The Computer the token registered; null until it is spent. */
  computerId: z.string().nullable()
})

export const RegisterComputerBody = z
  .object({
    token: z.string().min(1).max(256),
    name: z.string().trim().min(1).max(120),
    isolation: z.enum(COMPUTER_ISOLATIONS).default('none'),
    os: z.enum(COMPUTER_OSES),
    osVersion: z.string().trim().min(1).max(120),
    session: z.enum(COMPUTER_SESSIONS),
    capabilities: ComputerCapabilitiesSchema.default(ComputerCapabilitiesSchema.parse({})),
    desktopDaemonVersion: z.string().trim().min(1).max(64),
    driverVersion: z.string().trim().min(1).max(64)
  })
  .strict()

export const RegisteredComputerDto = z.object({
  computerId: z.string(),
  orgId: z.string(),
  apiKeyId: z.string(),
  /** The Computer key, shown exactly once; it authenticates only the Computer channel. */
  apiKey: z.string(),
  displayTail: z.string(),
  /** The Computer channel (WebSocket) the desktop daemon dials with the key. */
  channelUrl: z.string()
})

export const HandbookLearningDto = z.object({
  enabled: z
    .boolean()
    .describe(
      'Whether the Handbook learns by itself. Off: the Control Plane takes no observation into the pool and makes nothing a fact.'
    ),
  changedAt: z.string().nullable().describe('When an owner last turned the switch; null when nobody has.'),
  changedByUserId: z.string().nullable().describe('Who last turned it.')
})

export const HandbookLearningPut = z.object({ enabled: z.boolean() }).strict()
