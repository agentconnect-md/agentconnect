/**
 * Repository ports — the Red-Green seam (design §3.14 / §2.3).
 *
 * Services (C3/C4/C5) and edges depend on these INTERFACES, never on
 * `PrismaClient`. Methods are shaped around the frame handlers so tests drive
 * them with protocol payloads. The only implementors are
 * `persistence/repositories/*.repo.ts`.
 *
 * Record types are lightweight, domain-facing shapes (NOT raw Prisma models) so
 * nothing above this layer imports `@prisma/client`.
 */
import type { MemoryHomeUpdate } from '../agent-memory/home.js'
import type {
  McpCatalogTool,
  SkillSourceFailureCode,
  AgentModelProvider,
  AgentApiGates,
  AgentChatAccess,
  ChatActions,
  AgentApiProtocol,
  AuthReq,
  ProviderKeyProvider,
  SetProviderKeyInput,
  MemoryTransactionReq,
  MemoryTransactionResult,
  DaemonLifecyclePhase,
  DaemonLifecycleProgress,
  RegisterReq,
  Heartbeat,
  FactsRuntimeProfile,
  FactsMcpServer,
  RuntimeModelCatalog,
  SecretsRequest,
  CronUpsert,
  Platform,
  FeishuRegion,
  BindRule,
  AgentIcon,
  AgentMemoryBinding,
  AgentComputerSetting,
  AgentMeetingsSetting,
  MeetingAcknowledgement,
  AssistantModePolicy,
  AssistantOnboarding,
  AssistantOnboardingHints,
  AgentModelSelection,
  CoordinatorModel,
  AgentRepositorySelector,
  AgentCoordinatorFilter,
  DecimalAmount,
  CodeHostNoteState,
  GithubPublishedComment,
  OrganizationSuggestionInfo,
  CodeHostReviewLeasePhase,
  CodeHostReviewOpKind,
  CodeHostReviewOpMethod,
  CodeHostReviewOpOutcome,
  CodeHostReviewOpState,
  CodeHostReviewState,
  CodeHostProvider,
  AzureDevOpsDeliveryKind,
  AzureDevOpsRepoRouting,
  FollowUpEventKind,
  FollowUpWatchSubject,
  HookKind as WireHookKind,
  PullRequestFeedbackSignal,
  SessionStayedHomeReason,
  BotRevocationEvidence,
  PlaceExternalReason,
  RuntimeStrategyEntries,
  TransferUploadOutcome,
  ComputerApprovalResult,
  ComputerScreenshotContentType,
  CapabilityAskers,
  CapabilityDecider,
  CapabilityKind,
  CapabilityRequestStatus,
  MeetingJoinMode
} from '@agentconnect.md/protocol'
import type {
  CodeHostReviewLockReason,
  CodeHostReviewOpRefusal,
  CodeHostReviewTransferCondition
} from '../domain/code-host-review.js'
import type {
  DaemonId,
  AgentId,
  LaunchId,
  LeaseId,
  CronId,
  HookId,
  IntegrationId,
  BotId,
  SessionId,
  OrgId,
  ComputerId
} from '../domain/ids.js'
import type {
  ComputerCapabilities,
  ComputerDoctorReport,
  ComputerIsolation,
  ComputerKind,
  ComputerLiveStatus,
  ComputerOs,
  ComputerPolicy,
  ComputerAgentAccess,
  ComputerSession,
  ComputerStatus,
  StoredDesktop
} from '../domain/computer.js'
import type { ControlLease, LeaseComputer, LeaseStep } from '../domain/computerLease.js'
import type { LeaseWaiter } from '../domain/computerLeaseQueue.js'
import type { ComputerAllocation, ComputerPoolPhase } from '../domain/computerPool.js'
import type { SessionKey } from '../domain/sessionKey.js'
import type {
  ArtifactAudience,
  ArtifactNotesSource,
  ArtifactReachSession,
  ArtifactViewer,
  SessionNotesSource
} from '../authorization/artifact-policy.js'
import type {
  ArtifactAccessEntry,
  ArtifactGeneralAccess,
  ArtifactGrantRole,
  ArtifactPlace,
  MigratedSharing,
  SharingState
} from '../authorization/artifact-roles.js'
import type { RevisionRetentionFacts, UnfinishedRevisionFacts } from '../artifacts/retention.js'
import type { ApiKeyPermission } from '../domain/api-key-permission.js'
import type { DutyMemberKey, DutyReconcilePlan, DutyEdge, AgentSeed } from '../domain/duty.js'
import type { PlacementKind, PlacementRef, PlacementTarget } from '../domain/placement.js'
import type {
  OrganizationEnvironmentAudience,
  OrganizationEnvironmentKind,
  OrganizationEnvironmentValues
} from '../orchestrator/organizationEnvironment.js'

export type {
  OrganizationEnvironmentAudience,
  OrganizationEnvironmentKind,
  OrganizationEnvironmentValues
} from '../orchestrator/organizationEnvironment.js'

// ───────────────────────────────────────────────────────────────────────────
// Shared enums (string unions mirroring the Prisma enums; kept transport-free)
// ───────────────────────────────────────────────────────────────────────────

export type DaemonStatus = 'provisioned' | 'authenticating' | 'ready' | 'draining' | 'unreachable' | 'disabled'
export type HealthState = 'ok' | 'degraded'
/** Per-resource visibility (docs/designs/resource-visibility.md). Mirrors the
 *  Prisma `ResourceVisibility` enum. */
export type ResourceVisibility = 'org' | 'restricted'
/** Which peers may call a target agent as a sub-agent. */
export type AgentCallPolicy = 'all' | 'selected'
/** Which organization knowledge an agent reads: all it may, or only the entries chosen for it (organization-knowledge.md §17). */
export type AgentKnowledgeScope = 'all' | 'selected'

/** Cross-process critical section for one Logto user's social-identity mutations. */
export interface SocialIdentityMutationGate {
  runExclusive<T>(oidcSubject: string, mutation: () => Promise<T>): Promise<T>
}

export interface GithubRepoIdentityRecord {
  userId: string
  githubUserId: bigint
  login: string
}

export interface GithubRepoIdentityStateRecord {
  nonce: string
  userId: string
  verifier: string
  expiresAt: Date
}

export interface GithubRepoIdentityStore {
  findBySubject(sub: string): Promise<GithubRepoIdentityRecord | null>
  clearBySubject(sub: string): Promise<void>
  createState(state: GithubRepoIdentityStateRecord, now: Date): Promise<void>
  findState(userId: string, nonce: string, now: Date): Promise<GithubRepoIdentityStateRecord | null>
  completeState(nonce: string, identity: GithubRepoIdentityRecord, now: Date): Promise<boolean>
}

export interface AzureDevOpsUserIdentityRecord {
  userId: string
  tenantId: string
  linkedObjectId: string
  objectId: string
  clientId: string
  refreshToken: string
}

export interface AzureDevOpsUserIdentityState {
  nonce: string
  userId: string
  orgId: string
  connectionId: string
  tenantId: string
  linkedObjectId: string
  clientId: string
  verifier: string
  expiresAt: Date
}

export interface AzureDevOpsUserIdentityStore {
  find(userId: string, tenantId: string): Promise<AzureDevOpsUserIdentityRecord | null>
  clearBySubject(sub: string): Promise<void>
  createState(state: AzureDevOpsUserIdentityState, now: Date): Promise<void>
  findState(userId: string, nonce: string, now: Date): Promise<AzureDevOpsUserIdentityState | null>
  completeState(nonce: string, identity: AzureDevOpsUserIdentityRecord, now: Date): Promise<boolean>
  refresh(previous: AzureDevOpsUserIdentityRecord, sealedToken: string): Promise<boolean>
}

/** The caller identity the OSS authorization policy needs: their id + org role.
 *  Built from `req.orgCtx` by `http/rbac.ts#ctxOf`. */
export interface ViewCtx {
  userId: string
  role: OrgMemberRole
}

/** The visibility-bearing fields every shareable resource carries. Selected
 *  resources store their complete current-member audience in `sharedWith`. */
export interface Shareable {
  visibility: ResourceVisibility
  sharedWith: string[]
  /** Agent only: members of `sharedWith` who may view and chat but not edit (resource-visibility.md §14.12). */
  chatOnly?: string[]
  /** Agent only: what an org-visible agent grants every member; `chat` ⇒ view and chat without edit. */
  orgAccess?: AgentOrgAccess
}

/** What "Everyone in the organization" grants on an org-visible agent (resource-visibility.md §14.12). */
export type AgentOrgAccess = 'edit' | 'chat'
export type AssignmentState = 'active' | 'draining' | 'released' | 'frozen'
export type SessionPhase = 'start' | 'plan' | 'problem' | 'end'
export type ActivityState = 'thinking' | 'tool_call' | 'awaiting_permission' | 'idle'
/** Per-session visibility tier (session-visibility.md §1); `editors` and `schedule` are read from the agent's edit grants and the schedule's audience at read time. */
export type SessionVisibility = 'private' | 'org' | 'external' | 'editors' | 'schedule'
export type ExternalResolution = 'pending' | 'settled' | 'invalid'
export type ExternalAccessPolicyState = 'disabled' | 'enabling' | 'enabled' | 'degraded'
/** How a session's visibility was determined — the §4.5 A2A reconciliation
 *  state marker; `explicit` pins the row against settlement (not cascades). */
export type VisibilitySource = 'default' | 'inherited_pending' | 'inherited' | 'explicit'
/** Daemon-reported conversation shape (session-visibility.md §4.1) — the
 *  ingest classification input. NOT the Slack-flavored `ConversationKind`
 *  ('channel'|'im'|'mpim') used by integration-channel rows. */
export type SessionConversationKind = 'dm' | 'group_dm' | 'channel'
export type LaunchMode = 'long_lived' | 'per_turn'
export type LaunchStatus = 'launching' | 'running' | 'stopped' | 'crashed'
export type LeaseStatus = 'active' | 'expired' | 'revoked'
export type AcpSupport = 'full' | 'partial' | 'none'
export type AuditKind =
  | 'daemon_approval'
  | 'daemon_auth'
  | 'daemon_register'
  | 'daemon_unreachable'
  | 'route_assign'
  | 'route_release'
  | 'drain'
  | 'agent_launch'
  | 'agent_stop'
  | 'scope_denied'
  | 'secret_grant'
  | 'secret_revoke'
  | 'cron_change'
  | 'hook_change'
  | 'agent_repo_change'
  | 'org_invite_change'
  | 'org_sso_change'
  | 'member_change'
  | 'integration_recovery'
  | 'protocol_error'
  | 'api_key_create'
  | 'api_key_rotate'
  | 'api_key_update'
  | 'api_key_revoke'
  | 'mcp_tool_call'
  | 'agent_api_change'
  | 'memory_change'
  | 'computer_change'
  | 'device_sign_in'
  | 'device_sign_out'
  | 'pull_request_merge'
  | 'pull_request_auto_merge'

// ───────────────────────────────────────────────────────────────────────────
// DaemonRepo (C4) — fleet registry & fencing root (§3.3)
// ───────────────────────────────────────────────────────────────────────────

/** What `auth` carries that the persistence layer needs (§3.3). */
export interface AuthReqInput {
  daemonId: DaemonId
  orgId: OrgId | null
  agentVersion: AuthReq['agentVersion']
  machineId?: string
  tokenFp?: string
}

/** What `register` carries (§3.3). */
export interface RegisterReqInput {
  host: RegisterReq['host']
  capabilities: RegisterReq['capabilities']
  maxAgents: RegisterReq['maxAgents']
  /** Rollout generation (pod-template hash); absent ⇒ stored null. */
  generation?: RegisterReq['generation']
  /** The registering process's boot identity; absent ⇒ stored null. */
  bootId?: RegisterReq['bootId']
}

export interface DaemonApproval {
  status: 'pending' | 'approved' | 'revoked'
  revision: number
  source: string | null
  changedAt: Date | null
  changedBy: string | null
}

export interface DaemonAdmissionRepo {
  allowed(daemonIds: readonly string[]): Promise<string[]>
  connection(
    input: { daemonId: string; orgId: string | null; sessionEpoch: number; apiKeyId: string | null; revision: number },
    now: Date
  ): Promise<'approved' | 'pending' | 'revoked' | 'stale'>
  change(
    input: {
      orgId: OrgId
      daemonId: DaemonId
      actorUserId?: string
      status: 'approved' | 'revoked'
      revision: number
      sessionEpoch: number
    },
    now: Date
  ): Promise<DaemonApproval>
}

export interface DaemonRecord {
  approval: DaemonApproval
  id: DaemonId
  /** Null only for an install-wide pool member. */
  orgId: OrgId | null
  host: string | null
  /** Human-assigned display name (console-set); null until a user names it. */
  name: string | null
  agentVersion: string | null
  capabilities: unknown
  /** Stored `facts/daemon-runtimes.mcpServers` snapshot (FactsMcpServer[] as JSON; `[]` until reported). */
  mcpServers: unknown
  maxAgents: number
  sessionEpoch: bigint
  routingEpoch: bigint
  /** The boot identity of the process that last registered; null for an older daemon. */
  bootId?: string | null
  status: DaemonStatus
  health: HealthState
  /** Last reported `Heartbeat.load` {cpu,mem,agents}; null before the first beat. */
  load: unknown
  activeSessions: number
  /** Last reported `Heartbeat.hostedSessions`, or a relayed prepare's `liveCount`; null before either. */
  hostedSessions: number | null
  degradedScopes: string[]
  lastSeenAt: Date | null
  unreachableAt: Date | null
  createdAt: Date
  createdBy: AgentCreator | null // null for CLI/self-registered daemons (no WebUI principal)
  /** Raw immutable creator FK scalar, independent of joined `createdBy`. */
  createdByUserId: string | null
  visibility: ResourceVisibility
  sharedWith: string[] // complete app_user.id audience when visibility='restricted'
  /** Console-set retention of a finished session's row and transcript ('never' | '<n>d'). */
  sessionRetention: string
  /** Console-set retention of a finished session's workspace and sandbox ('never' | '<n>d'). */
  workspaceRetention: string
  /** Console-set auto-upgrade switch (daemon-auto-upgrade.md §3). */
  autoUpgrade: boolean
  lastModifiedAt: Date // last human edit (provision/rename); defaults to createdAt
  lastModifiedBy: AgentCreator | null // WebUI user who last edited it; null ⇒ never edited by a human
  /** The member set this daemon is in (daemon-groups.md §2); null ⇒ it owns its agents outright. */
  memberSetId: string | null
}

export interface DaemonRepo {
  /**
   * Insert a fresh daemon row in `provisioned` status at `sessionEpoch = 0` (schema
   * default) — the FK anchor an `ApiKey` points at, created at onboarding (§4.1). First
   * `auth` then takes `upsertOnAuth`'s increment branch → epoch 1, identical to before.
   * `createdByUserId` stamps the WebUI principal who provisioned it (console "Created" row).
   */
  provision(daemonId: DaemonId, orgId: OrgId, createdByUserId?: string): Promise<DaemonRecord>
  /** Resolve one install-wide pool member by its reviewed ServiceAccount subject and Pod UID. */
  resolvePoolClusterIdentity(clusterIdentity: string, clusterPodUid: string): Promise<DaemonRecord>
  /**
   * Idempotent on `daemonId`. Bumps `sessionEpoch` (the fencing root) in ONE
   * transaction and sets status `authenticating`. Returns the new strictly-
   * increasing epoch. First call for a daemon creates the row.
   */
  upsertOnAuth(input: AuthReqInput): Promise<{ daemon: DaemonRecord; sessionEpoch: bigint }>
  /**
   * Undo the automatic pool enrollment for a connection that registered as an OBSERVER, and
   * backdate its liveness so the pool-member reaper retires the row on its next sweep. An
   * observer holds no membership, so `claimVacant`'s eligibility gate can never reach it.
   */
  withdrawObserver(daemonId: DaemonId): Promise<void>
  /** Also records `generation`, stamping `generationSince` only when the value changes. */
  applyRegister(daemonId: DaemonId, reg: RegisterReqInput, now: Date): Promise<DaemonRecord>
  /** Full-replace the stored capabilities from a mid-connection `capabilities/update`. */
  setCapabilities(daemonId: DaemonId, capabilities: RegisterReqInput['capabilities']): Promise<void>
  /** Replace the daemon-level MCP-server list (`facts/daemon-runtimes.mcpServers`) wholesale. */
  setMcpServers(daemonId: DaemonId, servers: FactsMcpServer[]): Promise<void>
  touchHeartbeat(daemonId: DaemonId, hb: Heartbeat, at: Date): Promise<void>
  /** Refresh the hosted-session count between beats, from a relayed `executor/prepare` reply; a missing row is a no-op. */
  setHostedSessions(daemonId: DaemonId, hostedSessions: number): Promise<void>
  markUnreachable(daemonId: DaemonId, at: Date): Promise<void>
  /** Set the console-assigned display name (a human edit — stamps last-modified
   *  audit). `byUserId` is the editing WebUI principal (absent under devAuth).
   *  Org-fenced (docs/designs/org-scoped-data-layer.md §3): a cross-org id
   *  throws the same missing-row error as an absent row. */
  rename(orgId: OrgId, daemonId: DaemonId, name: string, byUserId?: string): Promise<DaemonRecord>
  /** Set the console's finished-session retention window (a human edit — stamps
   *  last-modified audit). Org-fenced like {@link DaemonRepo.rename}. */
  setSessionRetention(
    orgId: OrgId,
    daemonId: DaemonId,
    sessionRetention: string,
    byUserId?: string
  ): Promise<DaemonRecord>
  /** Set the console's workspace retention window (a human edit — stamps last-modified audit). Org-fenced like {@link DaemonRepo.rename}. */
  setWorkspaceRetention(
    orgId: OrgId,
    daemonId: DaemonId,
    workspaceRetention: string,
    byUserId?: string
  ): Promise<DaemonRecord>
  /** Set the console's auto-upgrade switch (a human edit when `byUserId` is given). Org-fenced like {@link DaemonRepo.rename}. */
  setAutoUpgrade(orgId: OrgId, daemonId: DaemonId, autoUpgrade: boolean, byUserId?: string): Promise<DaemonRecord>
  /** Set the visibility + share set (the dedicated `/sharing` write path). Stamps
   *  the last-modified audit; `byUserId` is the editing WebUI principal (absent
   *  under devAuth). Org-fenced like {@link DaemonRepo.rename}. */
  setSharing(
    orgId: OrgId,
    daemonId: DaemonId,
    sharing: { visibility: ResourceVisibility; sharedWith: string[] },
    byUserId?: string
  ): Promise<DaemonRecord>
  /**
   * Hard-delete a daemon (DELETE /daemons/:id). FK referential actions cascade its
   * api-keys / leases / launches / runtime-profiles and null out agents/assignments
   * (those become unplaced). Org-fenced: a cross-org id throws Prisma P2025
   * exactly like an absent row (→ 404).
   */
  delete(orgId: OrgId, daemonId: DaemonId): Promise<void>
  /**
   * Install-wide pool members nothing has been heard from since `cutoff` — the rows left
   * behind by replaced Pods, which no org's DELETE can reach because no org owns them
   * (k8s-daemon-pool.md §3 "Identity is per Pod, not per org": a replacement Pod gets a new
   * daemon ID). System-tier and deliberately fleet-wide, like
   * {@link DaemonRepo.findReassignable}. Never-connected rows are judged by `createdAt`.
   */
  findRetiredPoolMembers(cutoff: Date): Promise<DaemonRecord[]>
  /**
   * Retire ONE install-wide pool member: the fenced delete (cascading exactly like
   * {@link DaemonRepo.delete}) plus the database-side settlement of every agent it hosted, in
   * one transaction — so no crash can leave an agent unplaced but still `active`.
   *
   * A compare-and-delete, not a delete: the whole fence rides one statement — the org-less
   * pool shape (so it cannot touch an org's own daemon), the same `retiredBefore` cutoff the
   * worklist selected on, and the `sessionEpoch` observed there, which a (re)auth bumps before
   * the first heartbeat moves `lastSeenAt`. A row that stopped matching yields
   * `deleted: false`, having written nothing, so nothing downstream runs for a member that
   * came back. `settled` is the agents this call actually unplaced — the audience for the
   * out-of-database pushes that follow, excluding any a concurrent writer had already moved.
   */
  retirePoolMember(
    daemonId: DaemonId,
    fence: { retiredBefore: Date; sessionEpoch: bigint }
  ): Promise<{ deleted: boolean; settled: { id: AgentId; orgId: OrgId }[] }>
  /** Bump THIS daemon's `routingEpoch` atomically; returns the new value (§4.11).
   *  System-tier: the orchestrator drives it from a routing decision it already
   *  resolved, so an org parameter would be tautological (§3.4). */
  bumpRoutingEpoch(daemonId: DaemonId): Promise<bigint>
  /** Daemons unreachable for longer than `graceSec` — reassignment candidates (§4.9).
   *  System-tier: the watchdog's worklist is deliberately fleet-wide. */
  findReassignable(graceSec: number, now: Date): Promise<DaemonRecord[]>
  /** Org-owned point read; shared pool members are deliberately absent. */
  get(orgId: OrgId, daemonId: DaemonId): Promise<DaemonRecord | null>
  /** Placement/display read admitting both org-owned daemons and install-wide pool members. */
  getAvailable(orgId: OrgId, daemonId: DaemonId): Promise<DaemonRecord | null>
  /** Tenancy-UNSCOPED read for internal trust domains — WS handlers resolving
   *  their own connection's daemon, orchestration/placement resolving a daemon
   *  from a routing row, the watchdog. Never call this from the HTTP surface;
   *  lint enforces it (org-scoped-data-layer.md §6). */
  getUnscoped(daemonId: DaemonId): Promise<DaemonRecord | null>
  /** Owned fleet, optionally filtered to one org; undefined is the internal fleet-wide read. */
  list(orgId?: OrgId, viewer?: ViewCtx): Promise<DaemonRecord[]>
  /** Display/placement fleet including install-wide pool members. */
  listAvailable(orgId: OrgId, viewer?: ViewCtx): Promise<DaemonRecord[]>
  /** Which of these integrations a daemon of the org or the pool, heartbeating since `since`, reports as disconnected. */
  disconnectedIntegrations(orgId: OrgId, integrationIds: readonly string[], since: Date): Promise<Set<string>>
}

// ───────────────────────────────────────────────────────────────────────────
// DaemonLifecycleOpRepo — CP-commanded restart/upgrade tracking (cli-daemon-split.md §7)
// ───────────────────────────────────────────────────────────────────────────

export type DaemonLifecycleOpType = 'restart' | 'upgrade'
export type DaemonLifecycleOpStatus = 'pending' | 'succeeded' | 'failed' | 'deferred'
/** A console command (`manual`) or the daemon's own auto-upgrader (`auto`, daemon-auto-upgrade.md §6). */
export type DaemonLifecycleOpTrigger = 'manual' | 'auto'

export interface OpenLifecycleOpInput {
  daemonId: DaemonId
  op: DaemonLifecycleOpType
  /** Defaults to `manual`. */
  trigger?: DaemonLifecycleOpTrigger
  /** Opened already armed — the daemon itself started an automatic op. */
  acceptedAt?: Date
  /** The version the daemon must reach for an upgrade to close `succeeded`; omit for restart. */
  targetVersion?: string
  /** app_user.id that commanded it (audit); absent under devAuth / system. */
  initiator?: string
  /** The daemon `sessionEpoch` at command-send time. The op settles only on a READY at a
   *  STRICTLY GREATER epoch (a re-auth after drain+relaunch), never a same-epoch reconnect. */
  commandEpoch: bigint
  /** The daemon boot a restart is sent to; the op then settles only once a different boot registers. */
  commandBootId?: string
  /** When a still-`pending` op is considered failed (drain + relaunch budget). */
  deadline: Date
}

export interface DaemonLifecycleOpRecord {
  id: string
  daemonId: DaemonId
  op: DaemonLifecycleOpType
  trigger: DaemonLifecycleOpTrigger
  targetVersion: string | null
  initiator: string | null
  status: DaemonLifecycleOpStatus
  phase: DaemonLifecyclePhase | null
  commandEpoch: bigint
  commandBootId?: string | null
  /** Set once the daemon ACKs `accepted:true` — the op is "armed". A READY before this
   *  must not settle it (the command hadn't been accepted/executed yet). */
  acceptedAt: Date | null
  startedAt: Date
  deadline: Date
  outcome: string | null
  settledAt: Date | null
}

export interface DaemonLifecycleOpRepo {
  recordProgress(daemonId: DaemonId, epoch: bigint, progress: DaemonLifecycleProgress, at: Date): Promise<boolean>
  /** Open a `pending` op. Throws Prisma P2002 (the partial unique index) when the
   *  daemon already has one in flight — the route maps that to 409. */
  open(input: OpenLifecycleOpInput): Promise<DaemonLifecycleOpRecord>
  /** Arm an op once the daemon ACKed `accepted:true`: set `acceptedAt` AND overwrite
   *  `commandEpoch` with the epoch the command was ACTUALLY sent on (the live connection's
   *  epoch at send time, from the ControlSender), replacing the pre-send estimate. Only an
   *  armed op may settle on a subsequent READY. No-op if the row is no longer pending. */
  markAccepted(id: string, at: Date, commandEpoch: bigint): Promise<void>
  /** Fetch one op by id — the console's poll-by-id endpoint (survives a newer op becoming
   *  the daemon's latest). Null when absent. */
  getById(id: string): Promise<DaemonLifecycleOpRecord | null>
  /** The single pending op for a daemon, or null. */
  pendingForDaemon(daemonId: DaemonId): Promise<DaemonLifecycleOpRecord | null>
  /** The most recent non-deferred op for a daemon, or null — terminal ops stay observable to the console. */
  latestForDaemon(daemonId: DaemonId): Promise<DaemonLifecycleOpRecord | null>
  /** The most recent non-deferred op per daemon across a set — the batched fleet read (no N+1). */
  latestForDaemons(daemonIds: DaemonId[]): Promise<DaemonLifecycleOpRecord[]>
  /** The most recent non-deferred `auto` op per daemon across a set — the console's last automatic outcome. */
  latestAutoForDaemons(daemonIds: DaemonId[]): Promise<DaemonLifecycleOpRecord[]>
  /** Delete `deferred` rows settled before `cutoff`; returns how many. */
  deleteDeferredBefore(cutoff: Date): Promise<number>
  /** Fail every `pending` op past its `deadline` (optionally scoped to one daemon) — the
   *  clock-driven expiry that unblocks a daemon whose command was accepted but which never
   *  re-registered. Returns the number expired. */
  expireOverdue(now: Date, daemonId?: DaemonId): Promise<number>
  /** Close an op to a terminal status with an optional detail. Transitions ONLY a row
   *  still `pending` (so a late register can't reopen one a decline already failed).
   *  Returns whether a row was transitioned. */
  settle(id: string, status: 'succeeded' | 'failed', outcome: string | null, at: Date): Promise<boolean>
}

// ───────────────────────────────────────────────────────────────────────────
// ApiKeyRepo (C4) — long-lived, revocable daemon/user credential (§3.3a)
// ───────────────────────────────────────────────────────────────────────────

export type PrincipalType = 'daemon' | 'user' | 'relay' | 'oauth' | 'computer'

export interface CreateApiKeyInput {
  principalType: PrincipalType
  /** Org for daemon/user/oauth keys; null for relay keys (deployment-level infra, not tenant-scoped). */
  orgId: OrgId | null
  daemonId?: DaemonId
  /** Set iff principalType='computer' — the one Computer the key may act as. */
  computerId?: ComputerId
  userId?: string
  /** `HMAC-SHA256(secret, pepper)` hex — the unique lookup key. Plaintext is never stored. */
  hash: string
  displayTail: string
  name?: string
  scopes?: string[]
  /** What the key may do (daemon-api-key-auth.md §6); defaults to `full`. */
  permission?: ApiKeyPermission
  /** The agent selection an agent-level permission applies to; defaults to no agent. */
  allAgents?: boolean
  agentIds?: readonly string[]
  createdByUserId?: string
  /** Set iff principalType='oauth' — links the access token to its OAuthGrant. */
  oauthGrantId?: string
  /** null = non-expiring (daemon default); a Date for user/oauth keys. */
  expiresAt?: Date | null
}

/** Settings a key may change after minting (daemon-api-key-auth.md §6); the hash is never among them. */
export interface UpdateApiKeyInput {
  name?: string | null
  expiresAt?: Date | null
  permission?: ApiKeyPermission
  /** Given together: the replacement selection (the rows are swapped, not merged). */
  allAgents?: boolean
  agentIds?: readonly string[]
}

/** A selected agent as the key list names it; the row cascades away with the agent. */
export interface ApiKeyAgentRef {
  id: string
  name: string
  displayName: string | null
}

/** Domain view of an `api_key` row. NEVER carries the hash or any secret material. */
export interface ApiKeyRecord {
  id: string
  principalType: PrincipalType
  orgId: OrgId | null // null iff principalType='relay'
  daemonId: DaemonId | null
  computerId: ComputerId | null // set iff principalType='computer'
  userId: string | null
  displayTail: string
  name: string | null
  scopes: string[]
  permission: ApiKeyPermission
  /** The agent selection (daemon-api-key-auth.md §6): meaningful for an agent-level permission only. */
  allAgents: boolean
  agentIds: string[]
  agents: ApiKeyAgentRef[]
  oauthGrantId: string | null // set iff principalType='oauth'
  createdAt: Date
  lastUsedAt: Date | null
  expiresAt: Date | null
  revokedAt: Date | null
}

/** A personal (`principalType='user'`) key joined with its org's display fields —
 *  the profile "API keys" list, where one row can belong to any of the user's orgs. */
export interface UserApiKeyRecord extends ApiKeyRecord {
  orgId: OrgId // user keys are always org-scoped — narrowed from the nullable base
  orgSlug: string
  orgName: string | null
}

export interface ApiKeyRepo {
  create(input: CreateApiKeyInput): Promise<ApiKeyRecord>
  /** Indexed point-lookup by the unique peppered hash — the credential verification site. */
  findByHash(hash: string): Promise<ApiKeyRecord | null>
  /** A row by id, revoked or not, so a long-lived grant can recheck the credential behind it. */
  findById(id: string): Promise<ApiKeyRecord | null>
  /** Throttled liveness write on successful auth. */
  touchLastUsed(id: string, at: Date): Promise<void>
  /** Kill switch: set `revokedAt` (+ reason). Checked on every auth.
   *  System-tier (docs/designs/org-scoped-data-layer.md §3.4): this one method
   *  revokes daemon, user, oauth AND relay keys, and relay keys are org-less
   *  deployment infrastructure by design (§7 non-goals). Each caller proves
   *  ownership on a STRONGER axis first — the org-fenced daemon roster
   *  ({@link ApiKeyRepo.listForDaemon}) or the caller's own key list
   *  ({@link ApiKeyRepo.listForUser}) — so an org parameter here would be both
   *  wrong for relay keys and weaker than the fence already in place. */
  revoke(id: string, reason: string, at: Date): Promise<ApiKeyRecord>
  /** Edit settings in place; the hash is untouched, so the key keeps working. System-tier like `revoke`: callers prove ownership first. */
  update(id: string, patch: UpdateApiKeyInput): Promise<ApiKeyRecord>
  /** Swap the secret under the same row: new hash and tail, settings kept, liveness reset. The old value stops verifying at once. */
  replaceSecret(id: string, secret: { hash: string; displayTail: string }): Promise<ApiKeyRecord>
  /** Revoke every live oauth access token minted under a grant — the "disconnect"
   *  cascade so a Profile revoke kills outstanding tokens now, not in ≤1h. Returns count. */
  revokeByOAuthGrant(grantId: string, reason: string, at: Date): Promise<number>
  /** Delete oauth access tokens that expired or were revoked before `before`, keeping any a webchat conversation still names. Returns count. */
  reapOAuthAccessTokens(before: Date): Promise<number>
  /** All keys (including revoked) for a daemon — the console key list, and the
   *  ownership proof the revoke route binds a raw key id against. Org-fenced
   *  (§3): a daemon outside `orgId` yields no keys at all, so that proof cannot
   *  admit a cross-tenant kill even if a route forgot to resolve the daemon. */
  listForDaemon(orgId: OrgId, daemonId: DaemonId): Promise<ApiKeyRecord[]>
  /** A user's personal keys (all their orgs, active-only by default), joined with each
   *  key's org label — the profile "API keys" list, newest first.
   *  System-tier: fenced by the caller's own identity, which spans organizations
   *  by design (a personal key list is per-user, not per-org). */
  listForUser(userId: string, opts?: { includeRevoked?: boolean }): Promise<UserApiKeyRecord[]>
}

// ───────────────────────────────────────────────────────────────────────────
// ComputerRepo — registered desktops agents may be granted (computer-use.md §2.2, §3.6)
// ───────────────────────────────────────────────────────────────────────────

/** Domain view of a `computer` row. */
export interface ComputerRecord extends Shareable {
  id: ComputerId
  orgId: OrgId
  name: string
  ownerUserId: string
  kind: ComputerKind
  isolation: ComputerIsolation
  os: ComputerOs
  osVersion: string
  session: ComputerSession
  status: ComputerStatus
  capabilities: ComputerCapabilities
  /** The last `doctor` report from the Computer channel; null until the desktop daemon first connects. */
  doctor: ComputerDoctorReport | null
  desktopDaemonVersion: string
  driverVersion: string
  policy: ComputerPolicy
  /** Which agents may use it (computer-use.md §4.1); the one relation both the Computer and the agent pages edit. */
  agentAccess: ComputerAgentAccess
  lastSeenAt: Date | null
  revokedAt: Date | null
  /** A console Stop that stands until someone resumes the Computer there (computer-use.md §6). */
  stoppedAt: Date | null
  stoppedByUserId: string | null
  /** Managed only (computer-use.md §15.1); null for a self-hosted Computer. */
  allocation: ComputerAllocation | null
  /** The agent a per-agent or ephemeral computer was made for. */
  ownerAgentId: string | null
  /** The one session an ephemeral computer serves. */
  poolSessionId: string | null
  poolPhase: ComputerPoolPhase | null
  poolPhaseAt: Date | null
  poolActiveAt: Date | null
  poolError: string | null
  /** Desktop time is metered up to here (computer-use.md §15.5); absent outside the store. */
  poolMeteredAt?: Date | null
  /** The agent desktops its last heartbeat reported (§3.9); null or absent while agents share one desktop. */
  desktops?: StoredDesktop[] | null
  createdAt: Date
  updatedAt: Date
}

export interface CreateComputerRegistrationInput {
  orgId: OrgId
  createdByUserId: string
  /** `HMAC-SHA256(secret, pepper)` hex of the one-time token. */
  hash: string
  displayTail: string
  name?: string
  expiresAt: Date
  /** A managed computer's own row: spending the token keys that row instead of creating one. */
  computerId?: ComputerId
  /** The console visibility the new Computer takes; absent means Selected with only its registrant. */
  sharing?: { visibility: ResourceVisibility; sharedWith: string[] }
}

export interface CreateManagedComputerInput {
  id: ComputerId
  orgId: OrgId
  name: string
  ownerUserId: string
  allocation: ComputerAllocation
  ownerAgentId?: string
  poolSessionId?: string
  policy: ComputerPolicy
  agentAccess: ComputerAgentAccess
  /** Who sees it; everyone in the organization when absent. */
  sharing?: { visibility: ResourceVisibility; sharedWith: string[] }
  now: Date
}

/** A Computer that grants agents, as an agent's derived Computer list reads it (computer-use.md §4.1). */
export interface ComputerAgentGrant {
  id: ComputerId
  agentAccess: ComputerAgentAccess
}

/** Which live managed computer an agent already has: its own, or its session's. */
export type ManagedComputerKey =
  | { allocation: 'per-agent'; ownerAgentId: string }
  | { allocation: 'ephemeral'; ownerAgentId: string; poolSessionId: string }

export interface PoolPhaseWrite {
  phase: ComputerPoolPhase
  at: Date
  /** Applied only while the row is in one of these phases. */
  from?: readonly ComputerPoolPhase[]
  /** null clears it; undefined keeps it. */
  error?: string | null
  /** The status to show with the phase, such as `sleeping`. */
  status?: 'sleeping' | 'offline'
  /** Applied only while the row's activity is still this, so a use after an idle decision cancels it. */
  activeAt?: Date | null
}

export interface ComputerRegistrationRecord {
  id: string
  orgId: OrgId
  createdByUserId: string
  displayTail: string
  name: string | null
  expiresAt: Date
  consumedAt: Date | null
  computerId: ComputerId | null
  createdAt: Date
}

/** What the desktop daemon reports about itself when it exchanges its registration token. */
export interface ComputerProfile {
  name: string
  kind: ComputerKind
  isolation: ComputerIsolation
  os: ComputerOs
  osVersion: string
  session: ComputerSession
  capabilities: ComputerCapabilities
  desktopDaemonVersion: string
  driverVersion: string
}

export interface RegisterComputerInput {
  /** Hash of the presented registration token. */
  registrationHash: string
  now: Date
  computerId: ComputerId
  profile: ComputerProfile
  /** The fresh computer API key's stored half. */
  key: { hash: string; displayTail: string }
}

/** What one Computer-channel heartbeat may change on the row; absent fields keep their stored value. */
export interface ComputerLiveReport {
  status: ComputerLiveStatus
  osVersion?: string
  session?: ComputerSession
  desktopDaemonVersion?: string
  driverVersion?: string
  capabilities?: ComputerCapabilities
  doctor?: ComputerDoctorReport
  /** Behind `computer-desktops-v1`: the agent desktops it runs, or null when agents share one desktop; absent leaves them. */
  desktops?: StoredDesktop[] | null
}

export interface ComputerRepo {
  createRegistration(input: CreateComputerRegistrationInput): Promise<ComputerRegistrationRecord>
  /** Consume a live registration token, create its Computer and mint the Computer's key in one transaction; null when the token is unknown, spent, expired, or its registrant left the org. */
  register(input: RegisterComputerInput): Promise<{ computer: ComputerRecord; apiKeyId: string } | null>
  get(orgId: OrgId, id: ComputerId): Promise<ComputerRecord | null>
  /** Internal read for the Computer channel's key verification, where the org comes from the key row. */
  getUnscoped(id: ComputerId): Promise<ComputerRecord | null>
  list(orgId: OrgId, viewer?: ViewCtx): Promise<ComputerRecord[]>
  /** The registration a member minted, for the console to see when its desktop daemon spent it. */
  getRegistration(orgId: OrgId, id: string): Promise<ComputerRegistrationRecord | null>
  /** Set or clear the console Stop; null when the Computer is missing or revoked. */
  setStop(
    orgId: OrgId,
    id: ComputerId,
    stop: { at: Date; byUserId: string | null } | null
  ): Promise<ComputerRecord | null>
  /** Replace the policy; null when the Computer is missing or revoked. */
  setPolicy(orgId: OrgId, id: ComputerId, policy: ComputerPolicy): Promise<ComputerRecord | null>
  /** Change the agent access under the row lock from what it is now; null when the Computer is missing or revoked. */
  updateAgentAccess(
    orgId: OrgId,
    id: ComputerId,
    next: (current: ComputerAgentAccess) => ComputerAgentAccess
  ): Promise<{ before: ComputerAgentAccess; computer: ComputerRecord } | null>
  /** The org's live Computers an agent may be listed on, oldest first: not revoked, not `none`, not per-agent or ephemeral. */
  listAgentGrants(orgId: OrgId): Promise<ComputerAgentGrant[]>
  setSharing(
    orgId: OrgId,
    id: ComputerId,
    sharing: { visibility: ResourceVisibility; sharedWith: string[] },
    byUserId?: string
  ): Promise<ComputerRecord>
  /** Mark the Computer revoked and revoke every live key it holds; idempotent. Returns the revoked key ids beside the row. */
  revoke(
    orgId: OrgId,
    id: ComputerId,
    reason: string,
    at: Date
  ): Promise<{ computer: ComputerRecord; revokedKeyIds: string[] }>
  /** Apply a Computer-channel report and stamp `lastSeenAt`; false when the Computer or the presented key was revoked or removed. */
  recordLive(orgId: OrgId, id: ComputerId, apiKeyId: string, report: ComputerLiveReport, at: Date): Promise<boolean>
  /** Mark a disconnected Computer offline unless it was revoked meanwhile. */
  markOffline(orgId: OrgId, id: ComputerId, at: Date): Promise<void>
  /** The Computer's live key that signs its channel tokens, most recently used first; null once revoked. */
  liveKeyId(id: ComputerId, at: Date): Promise<string | null>
  /** Delete registration rows that expired before the cutoff; returns how many. */
  reapRegistrations(expiredBefore: Date): Promise<number>
  /** Delete the row; its keys cascade. Throws P2025 for a missing or foreign id. */
  delete(orgId: OrgId, id: ComputerId): Promise<void>
  /** Create a managed computer's row in `provisioning`; null when the agent or session already has its live one. */
  createManaged(input: CreateManagedComputerInput): Promise<ComputerRecord | null>
  /** The agent's live (not reclaiming) per-agent computer, or its session's ephemeral one; else the newest reclaiming one. */
  findManaged(orgId: OrgId, key: ManagedComputerKey): Promise<ComputerRecord | null>
  /** Move a managed row to a phase; false when it is gone or not in `from`. */
  setPoolPhase(id: ComputerId, write: PoolPhaseWrite): Promise<boolean>
  /** Stamp use, so idle detection starts over. */
  touchPoolActive(id: ComputerId, at: Date): Promise<void>
  /** Every managed row with a pool phase, across organizations, for the controller's sweep. */
  listPool(): Promise<ComputerRecord[]>
  /** Who owns a pool computer made for an agent with no creator: the organization's earliest owner. */
  orgOwnerUserId(orgId: OrgId): Promise<string | null>
}

/** One stored audit entry (computer-use.md §8.2): what a desktop daemon served, typed text by its length only. */
export interface ComputerAuditRecord {
  id: string
  computerId: ComputerId
  at: Date
  tool: string
  client: string
  agentId: string | null
  sessionId: string | null
  outcome: 'ok' | 'error'
  code: string | null
  approval: ComputerApprovalResult | null
  args: Record<string, unknown>
  textLength: number | null
  ms: number
  screenshotRef: string | null
  /** The agent desktop that served it (§3.9); null or absent for the main desktop. */
  desktop?: string | null
}

export interface ComputerAuditQuery {
  limit: number
  /** Entries strictly older than this cursor (`at`, then `id`), newest first. */
  before?: { at: Date; id: string }
  agentId?: string
  sessionId?: string
}

export interface ComputerAuditRepo {
  /** Store a desktop's batch, skipping ids it already sent, and drop that Computer's entries older than `keepAfter`; returns how many were new. */
  append(
    orgId: OrgId,
    computerId: ComputerId,
    entries: Omit<ComputerAuditRecord, 'computerId'>[],
    keepAfter: Date
  ): Promise<number>
  /** One Computer's entries, newest first. */
  list(orgId: OrgId, computerId: ComputerId, query: ComputerAuditQuery): Promise<ComputerAuditRecord[]>
}

/** One stored screenshot's metadata (computer-use.md §9); the bytes live in the object store under `objectKey`. */
export interface ComputerScreenshotRecord {
  id: string
  orgId: string
  computerId: string
  sessionId: string
  agentId: string
  sha256: string
  bytes: number
  contentType: ComputerScreenshotContentType
  objectKey: string
  takenAt: Date
  createdAt: Date
  storedAt: Date | null
  expiresAt: Date
}

/** One shared file's snapshot (agent-authored-attachments.md §4.1); the bytes live in the transfer bucket under `objectKey`. */
export interface SessionFileSnapshotRecord {
  id: string
  orgId: string
  agentId: string
  sessionId: string
  /** Lower-case hex SHA-256 of the bytes. */
  sha256: string
  bytes: number
  /** A document's file name; null for an image original. */
  name: string | null
  objectKey: string
  createdAt: Date
}

/** Screenshot bytes an organization wrote in a window, and what it holds now. */
export interface ComputerScreenshotUsageTotals {
  written: { count: number; bytes: number }
  stored: { count: number; bytes: number }
}

/** One accrual of a managed desktop's time (computer-use.md §15.5): from its last metered instant to `to`. */
export interface ComputerAccrual {
  computerId: string
  orgId: string
  allocation: string | null
  /** The row's `poolMeteredAt` this accrual starts from; it applies only while the row still holds it. */
  meteredAt: Date | null
  /** Where metering starts when the row was never metered. */
  since: Date
  to: Date
  state: 'running' | 'sleeping' | null
  volumeGib: number
}

/** Metered Computer use in a window: totals, by allocation, by UTC day and by Computer. */
export interface ComputerUsageRow {
  runningSeconds: number
  sleepingSeconds: number
  volumeGibSeconds: number
  relayedBytes: number
}
export interface ComputerUsageTotals {
  totals: ComputerUsageRow
  allocations: Array<ComputerUsageRow & { allocation: string }>
  days: Array<ComputerUsageRow & { day: string }>
  computers: Array<ComputerUsageRow & { computerId: string; kind: string; allocation: string | null }>
}

/** An organization's managed computer settings row, the proxy password still sealed. */
export interface ComputerOrgSettingsRecord {
  orgId: string
  quotas: unknown
  egress: unknown
  egressProxyPassword: string | null
  updatedAt: Date
}

export interface ComputerUsageRepo {
  /** Bill [meteredAt ?? since, to) to the desktop's day rows and move `poolMeteredAt`; false when another sweep got there first. */
  accrue(accrual: ComputerAccrual): Promise<boolean>
  /** Add TURN bytes per Computer on `at`'s day; unknown Computers are dropped. Returns how many were counted. */
  addRelayed(entries: ReadonlyArray<{ computerId: string; bytes: number }>, at: Date): Promise<number>
  /** Managed desktops held now, by allocation and phase, reclaiming ones left out. */
  desktopPhases(orgId: string): Promise<Array<{ allocation: string; phase: string; count: number }>>
  /** Running seconds and relayed bytes of managed desktops metered since `from`. */
  since(orgId: string, from: Date): Promise<{ runningSeconds: number; relayedBytes: number }>
  usage(orgId: string, window: { from: Date; to: Date }): Promise<ComputerUsageTotals>
  /** Note a viewer token's lifetime, so viewer quotas count it until it lapses. */
  touchViewer(orgId: string, computerId: string, userId: string, expiresAt: Date): Promise<void>
  /** Live viewings other than `userId`'s on `computerId`: in the organization and on that Computer. */
  viewers(orgId: string, computerId: string, userId: string, now: Date): Promise<{ org: number; computer: number }>
  /** Drop viewings that lapsed before `before`; returns how many. */
  reapViewers(before: Date): Promise<number>
  settings(orgId: string): Promise<ComputerOrgSettingsRecord | null>
  setQuotas(orgId: string, quotas: unknown): Promise<ComputerOrgSettingsRecord>
  setEgress(orgId: string, egress: unknown, sealedPassword: string | null): Promise<ComputerOrgSettingsRecord>
}

export interface SessionFileSnapshotRepo {
  /** Record a snapshot's key; an existing row for the same key is returned instead. */
  reserve(row: Omit<SessionFileSnapshotRecord, 'createdAt'>): Promise<SessionFileSnapshotRecord>
  /** A session's snapshots whose digest starts with `sha256Prefix`, newest first. */
  findByDigest(orgId: string, sessionId: string, sha256Prefix: string): Promise<SessionFileSnapshotRecord[]>
  /** Rows to release: their session's content is purged, or the session row has been gone since before `missingBefore`. */
  reapable(missingBefore: Date, limit: number): Promise<SessionFileSnapshotRecord[]>
  delete(id: string): Promise<void>
}

/** One file of an artifact revision (artifacts.md §4); `path` is relative POSIX (§5.4). */
export interface ArtifactManifestFile {
  path: string
  /** Lower-case hex SHA-256 of the bytes. */
  sha256: string
  bytes: number
  mediaType: string
  /** A meeting's call recording in its notes, outside the revision's byte limit (§10.2). */
  role?: 'recording'
}

/** What one revision holds: its entry path, which is one of `files`. */
export interface ArtifactManifest {
  entry: string
  files: ArtifactManifestFile[]
}

export type ArtifactStorageMode = 'signed'
export type ArtifactRevisionState = 'pending' | 'ready' | 'closed'

/** A folder's own sharing as an artifact's or a folder's chain carries it (artifacts.md §4.1, §15). */
export interface ArtifactFolderSharingRecord {
  id: string
  orgId: string
  name: string
  ownerIdentity: string | null
  generalAccess: ArtifactGeneralAccess
  generalAccessRole: ArtifactGrantRole
  generalAccessOverride?: boolean
  generalAccessProvider?: string | null
  generalAccessScopeId?: string | null
  generalAccessSourceId?: string | null
  listed: boolean
  editorsCanShare: boolean
  externalProvider: string | null
  externalScopeId: string | null
  accessEntries: readonly ArtifactAccessEntry[]
  /** `notes` or `meeting-notes` for a folder the product keeps, which can only be viewed (notes.md D12); null for any other folder. */
  kind?: string | null
}

/** A folder of artifacts (artifacts.md §15) with the folders above it, nearest first. */
export interface ArtifactFolderRecord extends ArtifactFolderSharingRecord {
  parentId: string | null
  folders: readonly ArtifactFolderSharingRecord[]
  createdAt: Date
  updatedAt: Date
}

/** An agent-published deliverable (artifacts.md §4); its audience was copied from the session at creation. */
export interface ArtifactRecord extends ArtifactAudience {
  id: string
  title: string
  /** General access and People with access (artifacts.md §4.1). */
  generalAccess: ArtifactGeneralAccess
  generalAccessRole: ArtifactGrantRole
  generalAccessOverride?: boolean
  generalAccessProvider?: string | null
  generalAccessScopeId?: string | null
  generalAccessSourceId?: string | null
  listed: boolean
  editorsCanShare: boolean
  accessEntries: readonly ArtifactAccessEntry[]
  /** The folder it is in, null at its owner's top level, and the folders above it, nearest first (§15). */
  folderId: string | null
  folders: readonly ArtifactFolderSharingRecord[]
  originSessionId: string | null
  /** The agent that produced revision 1, which alone may change the artifact (§7.2); null only for a row with no revision. */
  producedByAgentId: string | null
  /** The newest ready revision's number; 0 until the first one is ready. */
  latestRevision: number
  /** The artifact this one was forked from, which may since be gone, and the revision it was built on (§7.4). */
  forkedFromArtifactId: string | null
  forkedFromRevision: number | null
  createdAt: Date
  updatedAt: Date
}

/** One immutable publication of an artifact (artifacts.md §4). */
export interface ArtifactRevisionRecord {
  id: string
  artifactId: string
  number: number
  manifest: ArtifactManifest
  storageMode: ArtifactStorageMode
  storagePrefix: string
  producedByAgentId: string
  producedByAgentName: string
  /** Null for a fork made at the click, which has no publishing session (§11.7). */
  producedInSessionId: string | null
  initiatedBy: string | null
  totalBytes: number
  fileCount: number
  state: ArtifactRevisionState
  /** The revision an update was built on; null for revision 1 and a replacement (§5.6). */
  baseRevision: number | null
  /** Null once the revision is closed, which releases the key. */
  idempotencyKey: string | null
  createdAt: Date
}

/** A new artifact; its id is minted by the repository. */
export interface NewArtifact extends ArtifactAudience {
  title: string
  originSessionId: string | null
  /** Set for a fork: its source and the revision the update was built on (§7.4). */
  forkedFrom?: { artifactId: string; revision: number }
  /** Its general access and list; absent, the audience's §16.1 mapping, which keeps what the audience allowed. */
  sharing?: MigratedSharing
  /** The folder it is published into; a folder gone by then leaves it at its owner's top level (§15). */
  folderId?: string | null
}

/** A revision to record as pending; its size and file count come from the manifest. */
export interface NewArtifactRevision {
  manifest: ArtifactManifest
  storageMode: ArtifactStorageMode
  /** The revision's key prefix, minted once its artifact id and number are known. */
  storagePrefix: (at: { artifactId: string; number: number }) => string
  producedByAgentId: string
  producedByAgentName: string
  producedInSessionId: string | null
  initiatedBy: string | null
  idempotencyKey: string
  /** The revision an update is built on, compared with `latestRevision` at begin and completion; null for a replacement (§5.6). */
  baseRevision: number | null
  /** The daemon publishing it, whose `sessions.retention` the repository snapshots beside it (§10.1). */
  publishedByDaemonId?: string
  /** When its PUTs are signed; the reaper removes it once they have expired if it never becomes ready (§10.1). */
  uploadsSignedAt: Date
}

/** What completing a revision settled: `ready`, or `closed` because its base is stale or a higher revision is ready. */
export interface ArtifactCompletion {
  artifact: ArtifactRecord
  state: Exclude<ArtifactRevisionState, 'pending'>
}

export interface ArtifactPublishResult {
  artifact: ArtifactRecord
  revision: ArtifactRevisionRecord
  /** True when the idempotency key had already recorded this revision. */
  replayed: boolean
}

/** A deleted artifact's or expired revision's object keys, kept until the bucket no longer holds them (artifacts.md §5.6, §10.1). */
export interface ArtifactDeletionRecord {
  id: string
  orgId: string
  objectKeys: string[]
  deletedAt: Date
  /** When upload URLs signed before the deletion have expired. */
  purgeAfter: Date
  sweptAt: Date | null
}

/** One revision of one artifact, as the retention sweep names it. */
export interface ArtifactRevisionKey {
  orgId: string
  artifactId: string
  number: number
}

/** Newest-updated first; the cursor is the last row of the previous page. */
export interface ArtifactPageQuery {
  limit: number
  cursor?: { updatedAt: Date; id: string }
}

/** Narrows an artifact list on top of the viewer's audience (artifacts.md §11.5). */
export interface ArtifactListFilter {
  /** Only the artifacts in one of the viewer's places on the Artifacts page (§11.5). */
  place?: ArtifactPlace
  /** Only artifacts with a ready revision this agent produced. */
  producedByAgentId?: string
  /** Only artifacts with an active `public` share. */
  publiclyShared?: boolean
  /** Only artifacts directly in this folder; null keeps those at their owner's top level (§15). */
  folderId?: string | null
  /** `false` leaves notes out; an object keeps notes only, of one kind when given, and no meeting's with `meetings: false` (notes.md §7.2). */
  notes?: false | { kind?: 'group' | 'direct' | 'meeting'; meetings?: boolean }
}

/** The copied audiences an organization's artifacts name, so a viewer can be resolved for all of them at once. */
export interface ArtifactAudienceKeys {
  externalScopeIds: string[]
  editorsAgentIds: string[]
}

/** A change to an artifact's title or `private`/`org` audience (artifacts.md §6.3). */
export interface ArtifactChange {
  title?: string
  visibility?: 'private' | 'org'
}

/** The organization total a new revision is held to under the org's lock; past it throws `ArtifactOrgLimitError` (§10.2). */
export interface ArtifactPublishLimits {
  /** Bytes of all the org's ready and pending revisions, this one included; null is no limit. */
  orgBytesLimit: number | null
}

/** A transfer's outcome: done, or why not (the owner changed, or `to` is not on the list or not a member). */
export type ArtifactTransferResult =
  { state: 'transferred'; artifact: ArtifactRecord } | { state: 'changed' | 'not-on-list' | 'not-a-member' }

export interface ArtifactRepo {
  /** Create an artifact with pending revision 1; a replayed key returns what that agent recorded under it. */
  create(
    artifact: NewArtifact,
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult>
  /** Append a pending revision; null when gone, a key used elsewhere throws `ArtifactIdempotencyConflictError`, a stale base `ArtifactStaleBaseError`. */
  appendRevision(
    orgId: string,
    artifactId: string,
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult | null>
  /** Create a fork made at the click with pending revision 1, holding `source` under its row lock; null when the source revision is gone (§11.7). Its key is replayed whichever agent produced it. */
  createFork(
    source: ArtifactRevisionKey,
    artifact: NewArtifact & { forkedFrom: { artifactId: string; revision: number } },
    revision: NewArtifactRevision,
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult | null>
  /** Append a pending revision restoring `source`'s content, on `revision.baseRevision` (§5.6, D46); null when the artifact or the source revision is gone. A key is replayed by itself and throws `ArtifactIdempotencyConflictError` for another artifact. */
  restoreRevision(
    source: ArtifactRevisionKey,
    revision: NewArtifactRevision & { baseRevision: number },
    limits?: ArtifactPublishLimits
  ): Promise<ArtifactPublishResult | null>
  /** `markReady` for a fork made at the click, only while its source revision still exists; `source-gone` otherwise (D13). */
  markForkReady(
    orgId: string,
    artifactId: string,
    source: ArtifactRevisionKey
  ): Promise<ArtifactCompletion | 'source-gone' | null>
  /** What the agent already recorded under an idempotency key, with its artifact; null when nothing is. */
  recorded(producedByAgentId: string, idempotencyKey: string): Promise<ArtifactPublishResult | null>
  /** Under the artifact's row lock, mark a pending revision ready or close it when a newer one got there first (§5.6); null when gone. */
  markReady(orgId: string, artifactId: string, number: number): Promise<ArtifactCompletion | null>
  get(orgId: string, id: string): Promise<ArtifactRecord | null>
  /** Apply `change` under the row lock, given the live `latest` link's audience then (§4.1); writes nothing for no change; null when gone. */
  changeSharing(
    orgId: string,
    id: string,
    change: (state: SharingState, latestLink: ArtifactShareAudience | null) => SharingState,
    byIdentity?: string
  ): Promise<ArtifactRecord | null>
  /** §6.4's transfer under the row lock, while the owner is still `from` and `to` a member with an entry of their own; null when gone. */
  transferOwnership(orgId: string, id: string, from: string | null, to: string): Promise<ArtifactTransferResult | null>
  /** Put the artifact in a folder of the organization, or at its owner's top level (null); the caller decided rule 11. */
  moveToFolder(orgId: string, id: string, folderId: string | null): Promise<ArtifactRecord | 'folder-gone' | null>
  getRevision(orgId: string, artifactId: string, number: number): Promise<ArtifactRevisionRecord | null>
  /** Ready revisions, newest first. */
  listRevisions(orgId: string, artifactId: string): Promise<ArtifactRevisionRecord[]>
  rename(orgId: string, id: string, title: string): Promise<ArtifactRecord | null>
  /** Move between `private` and `org` only (artifacts.md §6.3); null when the artifact is gone or has another audience. */
  setVisibility(orgId: string, id: string, visibility: 'private' | 'org'): Promise<ArtifactRecord | null>
  /** Apply `change` only while the audience is still `expected`, which the caller authorized against; null otherwise or when gone. */
  update(
    orgId: string,
    id: string,
    expected: Pick<ArtifactAudience, 'visibility' | 'ownerIdentity'>,
    change: ArtifactChange
  ): Promise<ArtifactRecord | null>
  /** Record every revision's object keys and delete the rows, revisions and shares, at once; null when the artifact is gone. */
  deleteRecording(
    orgId: string,
    id: string,
    at: { deletedAt: Date; purgeAfter: Date }
  ): Promise<ArtifactDeletionRecord | null>
  /** Ready revisions older than their installation's retention, neither latest nor actively shared, oldest first (§10.1). */
  expiredRevisions(now: Date, limit: number): Promise<ArtifactRevisionKey[]>
  /** Re-check `expired` under the artifact's row lock, then record the revision's object keys and delete its row; null when kept or gone. */
  expireRecording(
    key: ArtifactRevisionKey,
    at: { deletedAt: Date; purgeAfter: Date },
    expired: (facts: RevisionRetentionFacts) => boolean
  ): Promise<ArtifactDeletionRecord | null>
  /** Stamp a pending revision's PUTs as signed again at `at` before a replay signs them; false when it is no longer pending. */
  touchUploads(orgId: string, artifactId: string, number: number, at: Date): Promise<boolean>
  /** Pending or closed revisions whose PUTs were last signed before `signedBefore`, oldest first (§10.1). */
  unfinishedRevisions(signedBefore: Date, limit: number): Promise<ArtifactRevisionKey[]>
  /** Re-check `expired` under the artifact's row lock, then record the keys and delete the row, and a never-ready artifact left empty. */
  removeUnfinished(
    key: ArtifactRevisionKey,
    at: { deletedAt: Date; purgeAfter: Date },
    expired: (facts: UnfinishedRevisionFacts) => boolean
  ): Promise<ArtifactDeletionRecord | null>
  /** Deletions whose first sweep has not succeeded, or whose `purgeAfter` has passed, oldest first. */
  dueDeletions(now: Date, limit: number): Promise<ArtifactDeletionRecord[]>
  markDeletionSwept(id: string, at: Date): Promise<void>
  /** Drop a deletion record once its last sweep succeeded. */
  dropDeletion(id: string): Promise<void>
  /** Artifacts with a ready revision that `viewer` can view (`canViewArtifact`), narrowed by `filter`. */
  listVisible(viewer: ArtifactViewer, page: ArtifactPageQuery, filter?: ArtifactListFilter): Promise<ArtifactRecord[]>
  /** The distinct external scopes and editors agents the organization's artifacts were given. */
  audienceKeys(orgId: string): Promise<ArtifactAudienceKeys>
  /** Each artifact's `latestRevision` row, in no particular order. */
  latestRevisions(
    orgId: string,
    artifacts: ReadonlyArray<Pick<ArtifactRecord, 'id' | 'latestRevision'>>
  ): Promise<ArtifactRevisionRecord[]>
  /** Ready revisions of these artifacts that one of `identities` started in a session, newest first (§11.7, D49). */
  revisionsInitiatedBy(
    orgId: string,
    artifactIds: readonly string[],
    identities: Iterable<string>
  ): Promise<ArtifactRevisionRecord[]>
  /** Artifacts with a ready revision an agent in `session` can reach (`agentCanReachArtifact`). */
  listReachable(
    session: ArtifactReachSession,
    sessionOwner: ArtifactViewer | undefined,
    page: ArtifactPageQuery
  ): Promise<ArtifactRecord[]>
  /** The notes of one source, with or without a ready revision (notes.md §5). */
  findNotes(orgId: string, source: ArtifactNotesSource): Promise<ArtifactRecord | null>
  /** Ready public artifacts directly in `folderId`, reached through a public path from `publicRootId`, newest first. */
  listInFolder(
    orgId: string,
    folderId: string,
    page: ArtifactPageQuery,
    publicRootId: string
  ): Promise<ArtifactRecord[]>
  /** A ready artifact with its own live public source and a public folder path from the root. */
  getPublicInFolder(orgId: string, publicRootId: string, id: string): Promise<ArtifactRecord | null>
  /** Artifacts with a ready revision published in `sessionId`, unfiltered by audience; the caller checks each. */
  listProducedInSession(orgId: string, sessionId: string, page: ArtifactPageQuery): Promise<ArtifactRecord[]>
}

/** Who a share link admits (artifacts.md §8.3). */
export type ArtifactShareAudience = 'public' | 'org'

export type ArtifactShareKind = 'latest' | 'revision'

/** What every link row has, an artifact's or a folder's (artifacts.md §4.1, §8.3). */
export interface ArtifactLinkRecord {
  id: string
  orgId: string
  displayTail: string
  audience: ArtifactShareAudience
  /** Made before D27; its token was never stored. */
  legacy: boolean
  /** The token sealed under the organization's secret scope; null for a legacy link. */
  sealedToken: string | null
  createdByIdentity: string
  enabledByIdentity: string
  createdAt: Date
  updatedAt: Date
  revokedAt: Date | null
}

/** One link of an artifact (artifacts.md §4, §8.3). */
export interface ArtifactShareRecord extends ArtifactLinkRecord {
  artifactId: string
  kind: ArtifactShareKind
  /** Null for a `latest` link. */
  revisionNumber: number | null
}

/** A folder's public address (artifacts.md §4.1, §15): always `public`, live while the folder is Anyone with the link. */
export interface ArtifactFolderShareRecord extends ArtifactLinkRecord {
  folderId: string
}

/** Which of an artifact's links: its `latest` one, or one revision's. */
export type ArtifactShareTarget = { kind: 'latest' } | { kind: 'revision'; revisionNumber: number }

/** A folder to create (artifacts.md §15): at its owner's top level, or in `parentId`. */
export interface NewArtifactFolder {
  orgId: string
  name: string
  ownerIdentity: string | null
  parentId: string | null
  /** The conversation Anyone in the conversation refers to; only a folder an agent creates in a channel has one. */
  externalProvider: string | null
  externalScopeId: string | null
  /** Its general access and list; absent, Restricted with only the owner (§15). */
  sharing?: MigratedSharing
}

/** Which folders a list reads: children of one folder (null: the top level), within one place, or both. */
export interface ArtifactFolderListQuery {
  parentId?: string | null
  place?: ArtifactPlace
}

/** A position in a folder list, which pages by name, then id. */
export interface ArtifactFolderCursor {
  name: string
  id: string
}

export type ArtifactFolderTransferResult =
  { state: 'transferred'; folder: ArtifactFolderRecord } | { state: 'changed' | 'not-on-list' | 'not-a-member' }

/** Folders and the tree's closure (artifacts.md §15); every read carries the folders above, nearest first. */
export interface ArtifactFolderRepo {
  /** `parent-gone` when the parent is not in the organization, `too-deep` past MAX_FOLDER_DEPTH levels. */
  create(folder: NewArtifactFolder): Promise<ArtifactFolderRecord | 'parent-gone' | 'too-deep'>
  get(orgId: string, id: string): Promise<ArtifactFolderRecord | null>
  rename(orgId: string, id: string, name: string): Promise<ArtifactFolderRecord | null>
  /** Into `parentId` or the top level, or only checked when `dryRun`; `cycle` into itself or a folder in it, `too-deep` past the cap; null when gone. */
  move(
    orgId: string,
    id: string,
    parentId: string | null,
    dryRun?: boolean
  ): Promise<ArtifactFolderRecord | 'parent-gone' | 'cycle' | 'too-deep' | null>
  /** Deletes only the folder: what was directly in it goes to the top level (§15); null when gone. */
  delete(orgId: string, id: string): Promise<{ artifacts: number; folders: number } | null>
  /** The folders the viewer can view that match `query`, by name. */
  list(
    viewer: ArtifactViewer,
    query: ArtifactFolderListQuery,
    page: { limit: number; cursor?: ArtifactFolderCursor }
  ): Promise<ArtifactFolderRecord[]>
  /** As `ArtifactRepo.changeSharing`, given whether the folder's public address is live then (§15). */
  changeSharing(
    orgId: string,
    id: string,
    change: (state: SharingState, link: 'public' | null) => SharingState,
    byIdentity?: string
  ): Promise<ArtifactFolderRecord | null>
  /** Public folders directly in `parentId`, with a public path from the root, by name (§15). */
  listChildren(
    orgId: string,
    parentId: string,
    page: { limit: number; cursor?: ArtifactFolderCursor },
    publicRootId: string
  ): Promise<ArtifactFolderRecord[]>
  /** A folder with a live public source at every segment from the public root. */
  getPublicDescendant(orgId: string, publicRootId: string, id: string): Promise<ArtifactFolderRecord | null>
  transferOwnership(
    orgId: string,
    id: string,
    from: string | null,
    to: string
  ): Promise<ArtifactFolderTransferResult | null>
}

/** A token minted for a new row or a reset: its hash, its sealed form and its tail. */
export interface ArtifactShareToken {
  tokenHash: string
  sealedToken: string
  displayTail: string
}

export interface ArtifactShareTurnOn {
  orgId: string
  artifactId: string
  target: ArtifactShareTarget
  audience: ArtifactShareAudience
  enabledByIdentity: string
  /** False when the caller may only get a live link, not turn one on with this audience. */
  mayTurnOn: boolean
  /** The token a new row gets; absent, a missing row answers `needs-token`. */
  fresh?: ArtifactShareToken
  /** General access chose Anyone with the link: turn on, or switch to `public`, only while it still says so under the lock (§8.3). */
  forLinkTier?: boolean
}

export type ArtifactShareTurnOnResult =
  /** The artifact, its ready revision for a `revision` link, or any ready revision, is gone. */
  | { state: 'gone' }
  /** The link is off or missing and `mayTurnOn` was false. */
  | { state: 'forbidden' }
  /** No row exists and no `fresh` token was given, or a concurrent change means the caller should start over. */
  | { state: 'needs-token' }
  | { state: 'live'; share: ArtifactShareRecord; turnedOn: boolean }

export interface ArtifactShareRepo {
  /** Turn a link on or return it live, under the artifact's share lock so a retention sweep cannot remove its revision meanwhile. */
  turnOn(input: ArtifactShareTurnOn): Promise<ArtifactShareTurnOnResult>
  /** The non-legacy row of one link, live or off. */
  find(orgId: string, artifactId: string, target: ArtifactShareTarget): Promise<ArtifactShareRecord | null>
  /** The unrevoked `latest` link of one artifact, if any; revision links never open (D45). */
  listActive(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]>
  /** The artifact's `latest` link, live or off (D45). */
  listForArtifact(orgId: string, artifactId: string): Promise<ArtifactShareRecord[]>
  get(orgId: string, artifactId: string, id: string): Promise<ArtifactShareRecord | null>
  /** Change a live link's audience and record who did; null when it is gone or off. */
  setAudience(
    orgId: string,
    artifactId: string,
    id: string,
    audience: ArtifactShareAudience,
    enabledByIdentity: string
  ): Promise<ArtifactShareRecord | null>
  /** Turn off once; an off link keeps its first `revokedAt`, and null means no such link. */
  revoke(orgId: string, artifactId: string, id: string, at: Date): Promise<ArtifactShareRecord | null>
  /** Turn off every live `latest` link of the artifact, legacy ones included, except those of `keep`; how many were turned off. */
  /** Turn the `latest` link off as general access says now, read under the artifact's lock: none under Anyone with the link, `org` kept under the organization. */
  revokeLatestForTier(orgId: string, artifactId: string, at: Date): Promise<number>
  /** Give a non-legacy link a new token, retiring the old one's hash; `legacy` for a legacy link, null when there is none. */
  reset(
    orgId: string,
    artifactId: string,
    id: string,
    token: ArtifactShareToken,
    at: Date
  ): Promise<ArtifactShareRecord | 'legacy' | null>
  /** The link holding `tokenHash`, off or not, with its artifact or its folder. */
  findByTokenHash(tokenHash: string): Promise<ArtifactLinkByToken | null>
  /** Whether `tokenHash` is a token a reset replaced. */
  isRetiredToken(tokenHash: string): Promise<boolean>
  /** The audiences of the given artifacts' unrevoked `latest` links, one row per artifact and audience. */
  activeAudiences(
    orgId: string,
    artifactIds: readonly string[]
  ): Promise<Array<{ artifactId: string; audience: ArtifactShareAudience }>>
  /** As `turnOn` for a folder's public address, only while the folder's general access is Anyone with the link under its lock (§15). */
  turnOnFolder(input: {
    orgId: string
    folderId: string
    enabledByIdentity: string
    fresh?: ArtifactShareToken
  }): Promise<
    | { state: 'gone' | 'forbidden' | 'needs-token' }
    | { state: 'live'; share: ArtifactFolderShareRecord; turnedOn: boolean }
  >
  /** The folder's public address, live or off. */
  findFolder(orgId: string, folderId: string): Promise<ArtifactFolderShareRecord | null>
  getFolder(orgId: string, folderId: string, id: string): Promise<ArtifactFolderShareRecord | null>
  /** Turn the folder's address off once, as `revoke`. */
  revokeFolder(orgId: string, folderId: string, id: string, at: Date): Promise<ArtifactFolderShareRecord | null>
  /** Turn the folder's address off unless its general access, read under the folder's lock, is Anyone with the link. */
  revokeFolderForTier(orgId: string, folderId: string, at: Date): Promise<number>
  /** As `reset`, for the folder's address. */
  resetFolder(
    orgId: string,
    folderId: string,
    id: string,
    token: ArtifactShareToken,
    at: Date
  ): Promise<ArtifactFolderShareRecord | null>
  /** Every live folder address in the organization, newest first, with its folder, for the public-links review (§6.3). */
  listActiveFoldersInOrg(
    orgId: string,
    page: ArtifactSharePageQuery
  ): Promise<Array<{ share: ArtifactFolderShareRecord; folder: ArtifactFolderRecord }>>
  /** Every unrevoked `latest` link of one audience in the organization, newest first, with its artifact. */
  listActiveInOrg(
    orgId: string,
    audience: ArtifactShareAudience,
    page: ArtifactSharePageQuery
  ): Promise<Array<{ share: ArtifactShareRecord; artifact: ArtifactRecord }>>
}

/** What a token names: an artifact's link with its artifact, or a folder's address with its folder. */
export type ArtifactLinkByToken =
  | { object: 'artifact'; share: ArtifactShareRecord; artifact: ArtifactRecord }
  | { object: 'folder'; share: ArtifactFolderShareRecord; folder: ArtifactFolderRecord }

/** Newest-created first; the cursor is the last row of the previous page. */
export interface ArtifactSharePageQuery {
  limit: number
  cursor?: { createdAt: Date; id: string }
}

export interface ComputerScreenshotRepo {
  /** Reserve a row for one upload; an existing row for the same Computer, session and hash is returned instead. */
  reserve(row: Omit<ComputerScreenshotRecord, 'storedAt'>): Promise<ComputerScreenshotRecord>
  get(computerId: string, sessionId: string, sha256: string): Promise<ComputerScreenshotRecord | null>
  /** Mark a reserved row stored and count its bytes toward the day's usage; false when it was already stored or is gone. */
  markStored(id: string, orgId: string, bytes: number, at: Date): Promise<boolean>
  /** A session's stored screenshots with this hash, newest first. */
  findStored(orgId: string, sessionId: string, sha256: string, now: Date): Promise<ComputerScreenshotRecord[]>
  /** A session's stored screenshots, oldest first. */
  listStored(
    orgId: string,
    sessionId: string,
    now: Date,
    page: { limit: number; after?: { takenAt: Date; id: string } }
  ): Promise<ComputerScreenshotRecord[]>
  /** Rows to collect: expired, unconfirmed since before `pendingBefore`, or of a Computer that no longer exists. */
  reapable(now: Date, pendingBefore: Date, limit: number): Promise<ComputerScreenshotRecord[]>
  /** Shorten rows kept past their Computer's retention now (its policy's days, else `defaultDays`, capped at `maxDays`). */
  /** With `orgId` and `capDays`, the organization's managed desktops only, also held to that many days. */
  clampExpiry(retention: {
    defaultDays: number
    maxDays: number
    computerId?: string
    orgId?: string
    capDays?: number
  }): Promise<number>
  /** Organizations holding stored, unexpired screenshots of a managed desktop. */
  managedOrgs(now: Date): Promise<string[]>
  deleteRows(ids: string[]): Promise<number>
  usage(orgId: string, window: { from: Date; to: Date }, now: Date): Promise<ComputerScreenshotUsageTotals>
  /** Bytes of the organization's stored, unexpired screenshots of managed desktops, which its quota holds. */
  storedBytes(orgId: string, now: Date): Promise<number>
}

/** A Computer's control lease row (computer-use.md §4.4); the decisions live in `domain/computerLease.ts`. */
/** Which desktop's lease a step is for: an agent's (its own desktop when the Computer runs per-agent desktops) or a named one. */
export type LeaseTarget = { agentId: string } | { desktop: string }

export interface ComputerLeaseRepo {
  /** The desktops of this Computer that have a lease row ('' is the main desktop). */
  desktops(computerId: ComputerId): Promise<string[]>
  /** Lock the Computer row, read it and one desktop's lease and wait queue, and apply `decide`'s changes in the same transaction. */
  step<R>(
    orgId: OrgId,
    computerId: ComputerId,
    target: LeaseTarget,
    decide: (
      computer: LeaseComputer | null,
      lease: ControlLease | null,
      queue: LeaseWaiter[],
      desktop: string
    ) => LeaseStep<R>
  ): Promise<R>
  /** The leases one session holds, at most one per Computer. */
  listBySession(sessionId: string): Promise<ControlLease[]>
  /** The queues one session waits in, at most one place per Computer. */
  listWaitingBySession(sessionId: string): Promise<LeaseWaiter[]>
  /** The lease rows and wait queues of these Computers, read without a lock for display. */
  listOccupancy(computerIds: readonly ComputerId[]): Promise<{ leases: ControlLease[]; waiters: LeaseWaiter[] }>
  /** Stamp `renewedAt` on every lease the daemon took whose holder was still alive at `aliveSince`; returns how many. */
  renewByDaemon(daemonId: string, at: Date, aliveSince: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// OAuthRepo — the embedded OAuth 2.1 AS's protocol state (agent-assistant.md §7)
// ───────────────────────────────────────────────────────────────────────────

export interface OAuthClientRecord {
  clientId: string
  clientName: string | null
  redirectUris: string[]
  grantTypes: string[]
  createdAt: Date
  expiresAt: Date
}

export interface CreateOAuthClientInput {
  clientId: string
  clientName?: string
  redirectUris: string[]
  grantTypes: string[]
  expiresAt: Date
}

export interface CreateOAuthCodeInput {
  codeHash: string
  clientId: string
  redirectUri: string
  userId: string
  orgId: OrgId
  scopes: string[]
  codeChallenge: string
  codeChallengeMethod: string
  resource?: string | null
  expiresAt: Date
  /** The consent page showed the device notice (mobile-devices-qr-login.md §5.3). */
  device?: boolean
  signInSubject?: string | null
  signInSsoConnector?: string | null
}

export interface OAuthCodeRecord {
  codeHash: string
  clientId: string
  redirectUri: string
  userId: string
  orgId: string
  scopes: string[]
  codeChallenge: string
  codeChallengeMethod: string
  resource: string | null
  expiresAt: Date
  consumedAt: Date | null
  device: boolean
  signInSubject: string | null
  signInSsoConnector: string | null
}

export interface CreateOAuthGrantInput {
  userId: string
  orgId: OrgId
  clientId: string
  scopes: string[]
  resource?: string | null
  rtHash: string
  rtExpiresAt: Date
}

export interface OAuthGrantRecord {
  id: string
  userId: string
  orgId: string
  clientId: string
  scopes: string[]
  resource: string | null
  rtHash: string | null
  prevRtHash: string | null
  rtExpiresAt: Date | null
  createdAt: Date
  lastUsedAt: Date | null
  revokedAt: Date | null
  /** Set only on a console-approved device sign-in (mobile-devices-qr-login.md §5.3). */
  deviceId: string | null
  method: DeviceGrantMethod | null
  canSwitch: boolean
  signInSubject: string | null
  signInSsoConnector: string | null
}

export type DevicePlatform = 'ios' | 'android' | 'macos'
export type DeviceGrantMethod = 'qr' | 'browser' | 'switch'
/** Who ended a device's sign-in (§4.4). */
export type DeviceSignOutBy = 'console' | 'app' | 'membership' | 'expired'

/** What the app reports about itself; only ever shown as plain text (mobile-devices-qr-login.md §3.4). */
export interface DeviceInfoInput {
  installationId: string
  name: string
  platform: DevicePlatform
  model?: string | null
  osVersion?: string | null
  appId?: string | null
  appVersion?: string | null
}

/** One `app_device` row (§5.2). Holds no secrets. */
export interface AppDeviceRecord {
  id: string
  userId: string
  installationId: string
  name: string
  platform: DevicePlatform
  model: string | null
  osVersion: string | null
  appId: string | null
  appVersion: string | null
  clientId: string
  signInMethod: 'qr' | 'browser'
  createdAt: Date
  lastSeenAt: Date
}

/** A device with its live grants in organizations the member still belongs to (§5.4). */
export interface AppDeviceListing extends AppDeviceRecord {
  grants: Array<{
    grantId: string
    orgId: string
    orgName: string | null
    scopes: string[]
    method: DeviceGrantMethod
    signedInAt: Date
    lastUsedAt: Date | null
    push: boolean
  }>
}

export interface CreateDeviceGrantInput extends CreateOAuthGrantInput {
  device: DeviceInfoInput
  method: DeviceGrantMethod
  canSwitch: boolean
  signInSubject: string | null
  signInSsoConnector: string | null
  now: Date
}

export type DeviceLinkStatus = 'waiting' | 'claimed' | 'approved' | 'redeemed' | 'denied' | 'cancelled' | 'expired'

/** One QR sign-in attempt (mobile-devices-qr-login.md §3.4). Holds only the code's HMAC. */
export interface DeviceLinkRecord {
  id: string
  codeHash: string
  userId: string
  orgId: string
  scopes: string[]
  status: DeviceLinkStatus
  createdAt: Date
  expiresAt: Date
  heartbeatAt: Date
  /** Opened on the phone itself, so the dialog's heartbeat is not required (mobile-devices-qr-login.md §3.3). */
  sameDevice: boolean
  lastPolledAt: Date | null
  pollInterval: number
  signInSubject: string | null
  signInSsoConnector: string | null
  clientId: string | null
  codeChallenge: string | null
  device: DeviceInfoInput | null
  deviceId: string | null
  /** The two-digit number the claiming phone shows, and the console's three choices that include it (§4.1). */
  matchNumber: number | null
  matchChoices: number[]
}

/** What a conditional transition may write besides the new status. */
export type DeviceLinkPatch = Partial<
  Pick<
    DeviceLinkRecord,
    | 'expiresAt'
    | 'heartbeatAt'
    | 'lastPolledAt'
    | 'pollInterval'
    | 'signInSubject'
    | 'signInSsoConnector'
    | 'clientId'
    | 'codeChallenge'
    | 'device'
    | 'deviceId'
    | 'matchNumber'
    | 'matchChoices'
  >
> & { status?: DeviceLinkStatus }

/** The guard a conditional transition holds: the row's status is one of `from`, and optionally owner and liveness. */
export interface DeviceLinkGuard {
  from: DeviceLinkStatus[]
  userId?: string
  /** Every deadline still ahead of `now`: the step, creation + max age, and (unless omitted) the dialog's heartbeat. */
  alive?: { now: Date; createdAfter: Date; heartbeatAfter?: Date }
}

export interface OAuthRepo {
  createClient(input: CreateOAuthClientInput): Promise<OAuthClientRecord>
  getClient(clientId: string): Promise<OAuthClientRecord | null>
  createCode(input: CreateOAuthCodeInput): Promise<void>
  /** Non-consuming read of a code by hash — the AS reads the PKCE challenge before
   *  the exchange consumes it (SDK `challengeForAuthorizationCode`). */
  getCode(codeHash: string): Promise<OAuthCodeRecord | null>
  /** Atomically consume an unexpired, unconsumed code — returns the row ONLY to the
   *  single caller that won the single-use race (else null). */
  consumeCode(codeHash: string, now: Date): Promise<OAuthCodeRecord | null>
  createGrant(input: CreateOAuthGrantInput): Promise<OAuthGrantRecord>
  /** Match a live grant by its current OR previous refresh-token hash (two-generation window). */
  findGrantByRefreshHash(rtHash: string): Promise<OAuthGrantRecord | null>
  /** CAS rotate: advance the refresh token only if the grant's current hash still equals
   *  `expectedCurrentRtHash` and it isn't revoked. Returns the updated row, or null on miss. */
  rotateGrant(
    id: string,
    expectedCurrentRtHash: string | null,
    next: { rtHash: string; prevRtHash: string | null; rtExpiresAt: Date; lastUsedAt: Date }
  ): Promise<OAuthGrantRecord | null>
  getGrant(id: string): Promise<OAuthGrantRecord | null>
  /** A user's active (non-revoked) grants — the Profile "Connected AI tools" list. */
  listGrantsForUser(userId: string): Promise<OAuthGrantRecord[]>
  /** Revoke a grant (idempotent); a device left with no live grant goes in the same transaction (mobile-devices-qr-login.md §5.4). */
  /** `farewell` queues a signed-out push to the grant's registrations first (§7.3); the app's own sign-out skips it. */
  revokeGrant(id: string, at: Date, opts?: { farewell?: boolean }): Promise<OAuthGrantRecord | null>
  /** Upsert the device, replace its live grant in the organization (tokens and push rows too) and create the new grant, in one transaction (§5.3). */
  createDeviceGrant(
    input: CreateDeviceGrantInput
  ): Promise<{ grant: OAuthGrantRecord; device: AppDeviceRecord; replacedGrantIds: string[]; created: boolean }>
  /** The grant an access token (by its peppered hash) was minted under, if it is an OAuth token. */
  grantIdForAccessHash(hash: string): Promise<string | null>
  /** The grant an `api_key` row was minted under, if it is an OAuth token. */
  grantIdForApiKey(apiKeyId: string): Promise<string | null>
  getDevice(id: string): Promise<AppDeviceRecord | null>
  /** The member's devices with at least one live grant in an organization they still belong to (§5.4). */
  listDevicesForUser(userId: string, now: Date): Promise<AppDeviceListing[]>
  /** A device's live grants (not revoked, refresh not expired). */
  liveDeviceGrants(deviceId: string, now: Date): Promise<OAuthGrantRecord[]>
  /** Rename and/or refresh what the app reports; bumps `lastSeenAt` when `seenAt` is given. */
  updateDevice(
    id: string,
    patch: { name?: string; appVersion?: string | null; osVersion?: string | null; seenAt?: Date }
  ): Promise<AppDeviceRecord | null>
  createDeviceLink(input: {
    codeHash: string
    userId: string
    orgId: string
    scopes: string[]
    sameDevice?: boolean
    expiresAt: Date
    now: Date
  }): Promise<DeviceLinkRecord>
  getDeviceLink(id: string): Promise<DeviceLinkRecord | null>
  getDeviceLinkByCode(codeHash: string): Promise<DeviceLinkRecord | null>
  /** Links of a member created after `since`, and how many of them are still in progress at `now`. */
  countDeviceLinks(userId: string, since: Date, now: Date): Promise<{ created: number; open: number }>
  /** One conditional `UPDATE … WHERE status IN from …`; true only for the single caller whose update landed. */
  transitionDeviceLink(id: string, guard: DeviceLinkGuard, patch: DeviceLinkPatch): Promise<boolean>
  /** Delete links created before `before` (mobile-devices-qr-login.md §3.4). */
  reapDeviceLinks(before: Date): Promise<number>
  /** Delete codes and clients dead before `before`, and devices whose grants all expired unused (audited); grants are never touched. */
  reapExpired(before: Date): Promise<{ codes: number; clients: number; devices: number }>
}

// ───────────────────────────────────────────────────────────────────────────
// RelayRepo (shared-bot-relay.md §6) — the DB-less relay's durable identity
//   A `relay` row is upserted by its unique `name` on `rc/register` (the
//   stateless relay reclaims the same row + relayId after a restart), bumped by
//   `rc/heartbeat`, and swept when its heartbeat lapses (its bots' credential
//   observations cascade with it). No org, no
//   secret material — deployment infra serving every tenant.
// ───────────────────────────────────────────────────────────────────────────

/** Domain view of a `relay` row. */
export interface RelayRecord {
  id: string
  name: string
  /** Per-instance-routable address daemons dial (never a pool LB — design §5). */
  daemonUrl: string
  /** Advertised relay features (rc/register.features), refreshed on register. */
  features: string[]
  /** This instance's public STUN address (rc/register.stunUrl), or null when it serves none. */
  stunUrl: string | null
  /** This instance's public TURN addresses (rc/register.turnUrls), empty when it serves none. */
  turnUrls: string[]
  lastSeenAt: Date | null
  createdAt: Date
}

export interface RelayRepo {
  /** Upsert by the unique `name` (the relay's stable identity): create with a fresh
   *  id or reclaim the existing row, refreshing `daemonUrl` + `lastSeenAt` to `at`.
   *  Atomic on the unique name so a restart racing the sweeper can't duplicate a pod. */
  upsertByName(
    name: string,
    daemonUrl: string,
    at: Date,
    features?: string[],
    stunUrl?: string | null,
    turnUrls?: string[]
  ): Promise<RelayRecord>
  /** Bump `lastSeenAt` on `rc/heartbeat` (liveness for the failover sweeper). Returns
   *  false when the row is gone (already swept) — the caller forces a re-register so a
   *  relay swept during a stall doesn't linger connected-but-absent from the roster. */
  touchLastSeen(id: string, at: Date): Promise<boolean>
  /** Relays seen at/after `since` — the roster source (`register/ok.relays` + `relay/roster`). */
  listAlive(since: Date): Promise<RelayRecord[]>
  /** Failover sweep: delete relays not seen since `staleBefore` (or never seen and older), their credential observations with them, and re-aggregate the marks those held; returns the number swept. */
  sweepStale(staleBefore: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// AgentRepo (C6/C4) — agent definition + inline workspace (§3.6, §3.5)
// ───────────────────────────────────────────────────────────────────────────

/** Where the agent runs (inline on the agent; path is daemon-generated). */
export type WorkspaceIsolation = 'shared' | 'session'

/** Who vouches for a git workspace's repository (git-workspace-model.md §2):
 *  the second, orthogonal axis of the workspace model. Absent ⇒ anonymous clone,
 *  which is why "anonymous + write" is unrepresentable — `access` (the ceiling
 *  for minted tokens) lives inside the credential. */
export type AgentWorkspaceCredential =
  | {
      provider: 'github'
      /** The GithubInstallation row id picked at write time. A PROVENANCE HINT
       *  only — minting re-resolves the live installation by repo owner, so
       *  uninstall→reinstall self-heals. */
      installationId: string
      access: 'read' | 'write'
    }
  | {
      /** A managed GitLab project binding vouches (gitlab-com-integration.md §13):
       *  credentials come from the binding's purpose-separated PATs, never a
       *  per-agent installation. `workspaceRepoId` holds the numeric project id. */
      provider: 'gitlab'
      access: 'read' | 'write'
    }
  | {
      /** A managed Gitea repository binding vouches (gitea-integration.md §5): the organization's
       *  one bot token serves it, and `workspaceRepoId` holds the numeric repository id. */
      provider: 'gitea'
      access: 'read' | 'write'
    }
  | {
      /** A binding through one connection vouches (azure-devops-integration.md §4); routing is read from the binding. */
      provider: 'azure-devops'
      access: 'read' | 'write'
      connectionId: string
      azureDevOps: AzureDevOpsRepoRouting
      attestedByUserId: string | null
    }

export type AgentWorkspace =
  | { mode: 'scratch'; isolation?: WorkspaceIsolation }
  | {
      mode: 'git'
      isolation?: WorkspaceIsolation
      gitRepo: string
      gitBranch?: string
      agentDir?: string
      /** Absent ⇒ anonymous clone; the daemon's operator-owned origin policy still gates the host. */
      credential?: AgentWorkspaceCredential
    }
export type GitAgentWorkspace = Extract<AgentWorkspace, { mode: 'git' }>

export interface CreateAgentInput {
  id: AgentId
  orgId: OrgId
  name: string // slug (unique per org)
  displayName?: string // human-readable original
  description?: string
  /** Absent ⇒ deferred exec config (preset-agents.md §3.2): the agent is created
   *  unplaced with no runtime; choosing one happens at placement. The public
   *  create route still requires a runtime — only preset provisioning defers. */
  runtime?: string
  model?: string
  modelProvider?: AgentModelProvider
  reasoningEffort?: string
  outputMode?: string // platform output verbosity: low | medium | high
  showFooter?: boolean // render platform attribution/session footers (default true)
  showStatusBar?: boolean // render Slack's persistent session status row (default false)
  fastMode?: boolean // runtime fast mode toggle
  permissionMode?: string // runtime permission/approval mode
  chatActions?: ChatActions // what people can do in chat; absent ⇒ 'approve'
  pause?: boolean // operational message-processing toggle (#288); true ⇒ daemon skips all turns
  introduceOnJoin?: boolean // #536: self-introduce to peers on a genuine channel join (absent ⇒ DB default false)
  autoPublishKnowledge?: boolean // its knowledge suggestions are published without review (organization-knowledge.md §16.2); absent ⇒ off
  newConversationMode?: NewConversationMode // what its new rooms and group DMs start at; absent ⇒ the platform default
  computerUse?: AgentComputerSetting // the managed computer mode (computer-use.md §4.1); absent ⇒ none
  execution?: string // the strategy slug sessions run in (session-executors.md §5); absent ⇒ DB default host
  env?: Record<string, string> // extra env injected into the runtime (AgentSpec.env)
  // NOTE: write-only secret env vars are NOT part of the agent row — they live behind
  // the AgentSecretStore seam (routes write them there after create).
  mcpServers?: string[] // daemon-configured MCP server names to attach at session/new (AgentSpec.mcpServers)
  decisionIds?: string[] // explicitly enabled saved Decisions
  modelSelection?: AgentModelSelection
  coordinatorModel?: CoordinatorModel
  coordinatorDisabled?: boolean // the coordinator is off (auto-session-mode.md §3.6)
  coordinatorFilter?: AgentCoordinatorFilter // screens messages before the coordinator (§4.7)
  repositorySelector?: AgentRepositorySelector // the repository selector's evaluator (multi-repository-workspaces.md decision 15)
  skills?: string[] // enabled skills, "<sourceName>/<skillName>" or "<sourceName>/*" (shared-skills.md)
  managedSkills?: string[] // accepted managed_skill ids, explicitly enabled
  memory?: AgentMemoryBinding // memory backend
  icon?: AgentIcon // console avatar; absent ⇒ the repo assigns a random glyph+color combo
  /** Placement at create time: `set` needs `setId`, `daemon` needs `daemonId`. Absent ⇒ unplaced. */
  placementKind?: PlacementKind
  daemonId?: DaemonId // the owning machine, if chosen at create time
  setId?: string // the owning member set, if placed on one at create time
  workspace?: AgentWorkspace // absent ⇒ scratch
  /** Rename-proof numeric identity of the github workspace repository. This is
   *  control-plane metadata only and never rides AgentWorkspace on the wire. */
  workspaceRepoId?: bigint
  capabilities?: string[]
  createdByUserId?: string // WebUI principal who created it (audit); null ⇒ daemon/CLI-created
  /** Initial visibility (absent ⇒ DB default 'org', visible to all org members). */
  visibility?: ResourceVisibility
  /** Initial complete audience (app_user.id); only meaningful with visibility='restricted'. */
  sharedWith?: string[]
  /** Who it answers in chat (absent ⇒ DB default 'conversation', resource-visibility.md §14.11). */
  chatAccess?: AgentChatAccess
  /** Members of sharedWith who may chat but not edit (absent ⇒ none, §14.12). */
  chatOnly?: string[]
  /** What an org-visible agent grants every member (absent ⇒ DB default 'edit', §14.12). */
  orgAccess?: AgentOrgAccess
  /** Initial agent-call policy (absent ⇒ the organization's default). */
  callPolicy?: AgentCallPolicy
  /** Initial caller allow-list (agent.id set); only meaningful with callPolicy='selected'. */
  allowedCallerAgentIds?: string[]
  /** Initial outbound policy (absent ⇒ the organization's default). */
  outboundPolicy?: AgentCallPolicy
  /** Initial target allow-list (agent.id set); only meaningful with outboundPolicy='selected'. */
  allowedTargetAgentIds?: string[]
}

export interface UpdateAgentInput {
  // NOTE: `name` (the slug) is intentionally NOT here — it is immutable after create.
  displayName?: string | null
  icon?: AgentIcon | null // console avatar; null clears back to the runtime-mark default
  description?: string | null
  runtime?: string
  capabilities?: string[]
  model?: string | null
  modelProvider?: AgentModelProvider | null
  reasoningEffort?: string | null
  outputMode?: string | null
  showFooter?: boolean
  showStatusBar?: boolean
  fastMode?: boolean | null
  permissionMode?: string | null
  chatActions?: ChatActions
  pause?: boolean | null // operational message-processing toggle (#288); null clears
  introduceOnJoin?: boolean // #536: self-introduce to peers on a genuine channel join
  autoPublishKnowledge?: boolean // turning it on takes `opts.mayTurnOnAutoPublishKnowledge` (§16.2)
  knowledgeScope?: AgentKnowledgeScope // written with knowledgeEntryIds, resolved by the route (§17)
  knowledgeEntryIds?: string[] // ids of this organization's entries; [] under 'all'
  newConversationMode?: NewConversationMode | null // what its new rooms and group DMs start at; null restores the platform default
  computerUse?: AgentComputerSetting | null // the managed computer mode (computer-use.md §4.1); replaced wholesale, null clears
  meetings?: AgentMeetingsSetting | null // meeting-notetaker.md §8: replaced wholesale, its acknowledgement kept; null clears the rest
  meetingsAcknowledgement?: MeetingAcknowledgement // the one-time notice confirmed by this write, recorded only on a first switch-on
  execution?: string // the strategy slug, resolved by the route against the placement's table
  /** Widen an existing App-backed GitHub workspace from read to write. */
  gitAccess?: 'write'
  /** GitHub workspace-relative ACP cwd; null restores repository root. */
  agentDir?: string | null
  env?: Record<string, string> | null // replaced wholesale when provided; null clears
  // NOTE: write-only secrets are NOT a repo patch field — the PATCH route merges
  // them through the AgentSecretStore seam (key-by-key; see AgentSecretStore.merge).
  mcpServers?: string[] | null // replaced wholesale when provided; null clears
  decisionIds?: string[] | null // replaced wholesale; null clears
  modelSelection?: AgentModelSelection | null
  coordinatorModel?: CoordinatorModel | null // null returns it to Default
  coordinatorDisabled?: boolean // false turns the coordinator back on
  coordinatorFilter?: AgentCoordinatorFilter | null // null removes the filter
  apiGates?: AgentApiGates | null // replaced wholesale; null or {} clears
  repositorySelector?: AgentRepositorySelector | null // null clears
  skills?: string[] | null // enabled skills; replaced wholesale when provided; null clears
  managedSkills?: string[] | null // accepted managed_skill ids; replaced wholesale when provided; null clears
  memory?: AgentMemoryBinding | null // memory backend
  assistantMode?: AssistantModePolicy | null // replaced wholesale; null clears
  // Workspace repository identity is not a generic PATCH field. The dedicated
  // cold editor drains the daemon and reconciles its local materialization;
  // gitAccess above remains the contextual integration-upgrade shortcut.
  /** WebUI user performing this edit → stamps the last-modified audit (absent under devAuth). */
  lastModifiedByUserId?: string
}

/** Display info for a WebUI user attached to a resource (creator or last-modifier;
 *  joined from `app_user`). Shared by agent / daemon / cron records. */
export interface AgentCreator {
  userId: string
  displayName: string | null
  email: string
}

export interface AgentRecord {
  id: AgentId
  orgId: OrgId
  name: string
  displayName: string | null
  // True when a preset_agent row references this agent (preset-agents.md §3):
  // a built-in preset — labeled "builtin" in the console and protected from delete.
  builtin: boolean
  icon: AgentIcon | null // console avatar descriptor; null ⇒ legacy default (runtime mark)
  description: string | null
  runtime: string | null // null ⇒ deferred exec config (unplaced preset; set at placement)
  model: string | null // from runtimeOverrides.model
  modelProvider?: AgentModelProvider | null
  reasoningEffort: string | null // from runtimeOverrides.reasoningEffort
  outputMode: string | null // from runtimeOverrides.outputMode
  showFooter: boolean // from runtimeOverrides.showFooter (default true)
  showStatusBar: boolean // from runtimeOverrides.showStatusBar (default false)
  fastMode: boolean | null // from runtimeOverrides.fastMode (null ⇒ runtime default)
  permissionMode: string | null // from runtimeOverrides.permissionMode (null ⇒ runtime default)
  chatActions: ChatActions // from runtimeOverrides (absent ⇒ 'talk')
  pause: boolean | null // from runtimeOverrides.pause (null ⇒ not paused) (#288)
  env: Record<string, string> // from runtimeOverrides.env ({} when unset)
  // NOTE: write-only secret env vars are deliberately NOT on the record (accidental-
  // serialization guard, like BotSecret): key names come from AgentSecretStore.keys,
  // values only from AgentSecretStore.get on the wire-projection paths.
  mcpServers: string[] // from runtimeOverrides.mcpServers ([] when unset ⇒ none attached)
  decisionIds?: string[] // from runtimeOverrides.decisionIds; absent means none
  modelSelection?: AgentModelSelection
  coordinatorModel?: CoordinatorModel // from runtimeOverrides.coordinatorModel; absent means Default
  coordinatorDisabled?: true // from runtimeOverrides.coordinatorDisabled; absent means the coordinator is on
  coordinatorFilter?: AgentCoordinatorFilter // from runtimeOverrides.coordinatorFilter; absent means none
  apiGates?: AgentApiGates // from runtimeOverrides.apiGates: the Decision gate on each chat API the agent added
  repositorySelector?: AgentRepositorySelector // from the repositorySelector* columns; absent means none
  skills: string[] // from runtimeOverrides.skills — enabled "<source>/<skill>" / "<source>/*" ([] ⇒ none)
  managedSkills: string[] // accepted managed_skill ids ([] ⇒ none)
  memory: AgentMemoryBinding | null // runtimeOverrides.memory
  assistantMode?: AssistantModePolicy // assistant-mode.md §5.1; absent ⇒ never configured, off
  assistantOnboarding?: AssistantOnboarding // assistant-mode.md §5.15: the first switch-on; absent ⇒ none recorded
  status: 'active' | 'inactive' | 'paused'
  /** What placement NAMES (domain/placement.ts): `daemon` resolves through `daemonId`, `set`
   *  resolves through `setId`. Never branch on it directly. */
  placementKind: PlacementKind
  /** The `daemon`-kind ref, and null for every other kind — placement, never "who serves it now".
   *  Ask {@link PlacementResolver} for that. */
  daemonId: DaemonId | null
  /** The `set`-kind ref, null for a `daemon` placement. Which MEMBER serves it is the ledger's. */
  setId: string | null
  /** When the placement above last changed. The one clock a reader that was not here to see it
   *  move can trust — the pool's orphan reconciler dates a departure from it (k8s-daemon-pool §4). */
  placementChangedAt: Date
  workspace: AgentWorkspace
  /** Nullable on scratch/anonymous and pre-R2a rows; action-time authorization
   *  fails closed until a legacy github workspace is lazily repaired. */
  workspaceRepoId?: bigint
  /** The agent's dedicated GitHub App (GithubApp.id); absent/null ⇒ the deployment App. */
  githubAppId?: string | null
  capabilities: string[]
  createdAt: Date
  createdBy: AgentCreator | null // null for daemon/CLI-created agents (no WebUI principal)
  /** Raw immutable creator FK scalar, independent of joined `createdBy`. */
  createdByUserId: string | null
  visibility: ResourceVisibility
  sharedWith: string[] // complete app_user.id audience when visibility='restricted'
  chatAccess: AgentChatAccess // who it answers in chat (resource-visibility.md §14.11)
  chatOnly: string[] // members of sharedWith who may view and chat but not edit (§14.12)
  orgAccess: AgentOrgAccess // what an org-visible agent grants every member (§14.12)
  callPolicy: AgentCallPolicy
  allowedCallerAgentIds: string[] // agent.id set; meaningful only when callPolicy='selected'
  outboundPolicy: AgentCallPolicy
  allowedTargetAgentIds: string[] // agent.id set; meaningful only when outboundPolicy='selected'
  introduceOnJoin: boolean // #536: self-introduce to peers on a genuine channel join (default false)
  autoPublishKnowledge: boolean // its knowledge suggestions are published without review (organization-knowledge.md §16.2)
  knowledgeScope: AgentKnowledgeScope // 'selected' ⇒ only knowledgeEntryIds, besides the entries naming it (§17)
  knowledgeEntryIds: string[] // organization_knowledge ids chosen for it; kept but not read under 'all'
  newConversationMode: NewConversationMode | null // what its new rooms and group DMs start at; null ⇒ the platform default (Auto where the daemon reads it, else Mention)
  computerUse?: AgentComputerSetting // from runtimeOverrides.computerUse: the managed mode only, access lives on each Computer
  meetings?: AgentMeetingsSetting // from runtimeOverrides.meetings (meeting-notetaker.md §8); shown and projected only while the switch is on
  execution: string // the strategy slug sessions run in (session-executors.md §5)
  lastModifiedAt: Date // last human edit (create/PATCH); defaults to createdAt
  lastModifiedBy: AgentCreator | null // WebUI user who last edited it; null ⇒ never edited by a human
  /**
   * Monotonic revision of this agent's fully resolved CP-owned configuration
   * (organization-secrets-and-variables.md §5). ONE ordering domain per agent:
   * every durable mutation that can change a field assembled into `AgentSpec`
   * bumps it through {@link bumpAgentConfigRevisions}, so an organization-derived
   * change and an ordinary agent edit cannot mint competing revisions. The daemon
   * refuses a snapshot older than the greatest it applied, which is what makes
   * full-map env/secret replacement safe.
   */
  configRevision: bigint
}

/**
 * The skill-source fence an agent write carries when its submitted enable-list
 * references shared-skills sources. Inside the write's transaction the repo
 * takes the (orgId, name) advisory scope of every named source (sorted — see
 * persistence/skill-source-lock.ts), reads the viewer-visible source names
 * under those scopes, and calls `authorize` with the agent's committed
 * enable-list — so the visibility decision, the reference it authorizes, and
 * the row write cannot be separated by a concurrent source delete, same-name
 * create, or sharing flip, across control-plane instances. A throw aborts the
 * transaction.
 */
export interface AgentSkillSourceFence {
  orgId: OrgId
  /** Source names the submitted refs point at (deduplication is the repo's job). */
  names: readonly string[]
  /** Visibility principal for the in-scope source read; undefined ⇒ unfiltered. */
  viewer?: ViewCtx
  authorize: (committedHeld: readonly string[], visibleSourceNames: ReadonlySet<string>) => void
}

export interface AgentUpdateOpts {
  authorizeMcpServers?: (currentlyHeld: readonly string[]) => void
  skillSources?: AgentSkillSourceFence
  /** Resolve the managed memory `home` against the binding under the row lock, not the caller's earlier read — so an
   *  ordinary save cannot restore a flag `memory/home/migrated` cleared in between. It decides the stored binding
   *  (`patch.memory` still names the target for the external-connection fence), throws `MemoryHomeRefusedError`,
   *  and on the forced return drops the agent's CP tree and change log in the same transaction. */
  memoryHome?: MemoryHomeUpdate
  /** Research hints recorded if this edit is the agent's first switch-on of assistant mode (assistant-mode.md §5.15). */
  assistantOnboardingHints?: AssistantOnboardingHints
  /** An owner's edit: off→on of `autoPublishKnowledge`, judged against the locked row, throws `AutoPublishKnowledgeOwnerOnly` without it (§16.2). */
  mayTurnOnAutoPublishKnowledge?: boolean
}

export interface AgentMoveOpts {
  /** Switch a `daemon` managed home to the Control Plane with the placement — an unplaced agent landing on a member set. */
  memoryHome?: 'control-plane'
}

export interface AgentCreateOpts {
  skillSources?: AgentSkillSourceFence
}

export interface AgentRepo {
  /** `opts.skillSources` fences the initial enable-list inside the create
   *  transaction (see {@link AgentSkillSourceFence}). A create binding external
   *  memory also try-locks that connection's advisory mutation scope and
   *  re-verifies the connection inside the transaction — MemoryConnectionBusy /
   *  MemoryConnectionMissing abort it. */
  create(input: CreateAgentInput, opts?: AgentCreateOpts): Promise<AgentRecord>
  /** Org-fenced point read (docs/designs/org-scoped-data-layer.md §3): a
   *  cross-org id reads as absent, exactly like a missing row. This is the
   *  only agent read the HTTP/MCP surface may use. */
  get(orgId: OrgId, agentId: AgentId): Promise<AgentRecord | null>
  /** Tenancy-UNSCOPED read for internal trust domains — orchestration,
   *  reconciliation, WS handlers, platform machinery — which resolve an agent
   *  from system state (a run row, an integration row, signed claims) and
   *  derive the org from the returned record. Never call this from the HTTP
   *  surface; lint enforces it (org-scoped-data-layer.md §6). */
  getUnscoped(agentId: AgentId): Promise<AgentRecord | null>
  /** `opts.authorizeMcpServers` / `opts.skillSources.authorize` (only
   *  meaningful when the patch includes `mcpServers` / `skills`) run INSIDE the
   *  row-locked transaction, right after the committed runtimeOverrides read,
   *  with the agent's currently-held MCP list / skill-ref list — the one atomic
   *  point where an enable-list authorization decision and the write it guards
   *  cannot be separated by a concurrent removal. A throw aborts the
   *  transaction. A patch touching the external-memory binding additionally
   *  try-locks the old+new connections' advisory mutation scopes and
   *  re-verifies a newly bound connection inside the transaction
   *  (MemoryConnectionBusy / MemoryConnectionMissing).
   *
   *  Org-fenced: throws {@link AgentMissing} when `agentId` does not exist in
   *  `orgId` — a cross-org id is indistinguishable from a missing row. */
  update(orgId: OrgId, agentId: AgentId, patch: UpdateAgentInput, opts?: AgentUpdateOpts): Promise<AgentRecord>
  /** Clear `homeMigration` once the daemon reports the copy done (memory-evolution.md §3.2.1), atomically against the
   *  binding it reads: `conflict` when the home is no longer the Control Plane; an already-clear flag is `cleared`. */
  settleMemoryHomeMigration(orgId: OrgId, agentId: AgentId): Promise<'cleared' | 'conflict' | 'missing'>
  /** Compare-and-set a workspace edit. The caller has already drained/proved
   *  an owning daemon when one exists. Org-fenced: a cross-org id misses the
   *  CAS exactly like a stale expectation (null). */
  setWorkspace(
    orgId: OrgId,
    agentId: AgentId,
    expectedLastModifiedAt: Date,
    expectedMode: AgentWorkspace['mode'],
    workspace: AgentWorkspace,
    workspaceRepoId?: bigint,
    byUserId?: string
  ): Promise<AgentRecord | null>
  /** Compensation for a daemon NACK whose non-activation is known.
   *  Org-fenced like {@link AgentRepo.setWorkspace}; the orchestrator passes
   *  the org of the record it holds. */
  restoreWorkspace(
    orgId: OrgId,
    agentId: AgentId,
    expectedLastModifiedAt: Date,
    expectedWorkspace: AgentWorkspace,
    expectedWorkspaceRepoId: bigint | undefined,
    workspace: AgentWorkspace,
    workspaceRepoId?: bigint,
    byUserId?: string
  ): Promise<AgentRecord | null>
  /** Lazy rename-proof identity repair after resolving the configured workspace
   *  through GitHub. Atomically removes a legacy additional grant for the same
   *  numeric repo without tombstoning projections: workspace authority remains
   *  live. A concurrently deleted or differently repaired agent is a no-op. */
  setWorkspaceRepoId(agentId: AgentId, repoId: bigint): Promise<boolean>
  /** Converge everything a gitlab project path is replicated into after a binding
   *  path refresh (rename): gitlab-workspace clone URLs AND every explicit
   *  authorization's display path, which is how the daemon maps a named project
   *  back to its numeric id. Bumps configRevision once per agent so the fenced
   *  spec push replicates. Returns the affected agent ids. `cloneUrl` is the
   *  provider's own value (§24.1) — omitted ⇒ only display paths converge. */
  refreshGitlabProjectPath(orgId: OrgId, projectId: bigint, projectPath: string, cloneUrl?: string): Promise<AgentId[]>
  /** The same convergence for any managed host's numeric repository (gitea-integration.md §6). */
  refreshCodeHostRepositoryPath(
    orgId: OrgId,
    provider: CodeHostProvider,
    repoId: bigint,
    repoPath: string,
    cloneUrl?: string
  ): Promise<AgentId[]>
  /** Set the visibility + share set (the dedicated `/sharing` write path, kept
   *  separate from content `update`). An org→restricted transition atomically
   *  closes known direct-conversation rows. Stamps the last-modified audit;
   *  `byUserId` is the editing WebUI principal (absent under devAuth).
   *  The flags and `previousSharedWith` come from the row this write locked, never a caller's earlier read:
   *  `chatAccessChanged` (configRevision advanced), `visibilityChanged`, and the audience it replaced.
   *  Org-fenced: a cross-org id surfaces as the missing-row error. */
  setSharing(
    orgId: OrgId,
    agentId: AgentId,
    sharing: {
      visibility: ResourceVisibility
      sharedWith: string[]
      chatAccess?: AgentChatAccess
      chatOnly?: string[]
      orgAccess?: AgentOrgAccess
    },
    byUserId?: string
  ): Promise<{
    agent: AgentRecord
    chatAccessChanged: boolean
    visibilityChanged: boolean
    previousSharedWith: string[]
  }>
  /** Set both directions of the agent-call policy. Stamps last-modified audit
   *  because it is a human configuration edit. Org-fenced: a cross-org id
   *  surfaces as the missing-row error. */
  setCallPolicy(
    orgId: OrgId,
    agentId: AgentId,
    policy: {
      callPolicy: AgentCallPolicy
      allowedCallerAgentIds: string[]
      outboundPolicy?: AgentCallPolicy
      allowedTargetAgentIds?: string[]
    },
    byUserId?: string
  ): Promise<AgentRecord>
  /** The one-time `execution` migration (session-executors.md §5): null sandboxed rows placed on this daemon or its set, each bumping configRevision. */
  /** Serialize on the Agent row. A real placement change atomically revokes all
   *  active webchat MCP delegations; a same-placement write does not. */
  setPlacement(agentId: AgentId, target: PlacementTarget): Promise<void>
  /**
   * Atomically move an agent only when its current placement still matches `expected` — the whole
   * target, so moving between a set and a machine is fenced exactly like moving between two
   * machines. Returns the updated row, or null when another move won the compare-and-set race. A
   * real move revokes active webchat MCP authority in the same transaction. This is the
   * persistence fence for the explicit cold placement-switch action. `memoryHome` rewrites the
   * managed binding's home in the same write, resolved from the binding under the row lock.
   */
  movePlacement(
    agentId: AgentId,
    expected: PlacementTarget,
    target: PlacementTarget,
    byUserId?: string,
    opts?: AgentMoveOpts
  ): Promise<AgentRecord | null>
  /** Atomically enumerate the agent's HookDefs, tombstone their durable review
   *  projections, and delete the Agent (cascading the HookDefs). The returned
   *  snapshots let the route remove the corresponding relay rules.
   *  Org-fenced: a cross-org id preserves the missing-row error semantics. */
  delete(orgId: OrgId, agentId: AgentId): Promise<HookRecord[]>
  /** The org's agents. Every supplied human principal is resource-filtered;
   *  undefined is reserved for unfiltered internal reads
   *  (authorization/policy.ts#visibilityWhere). */
  list(orgId: OrgId, viewer?: ViewCtx): Promise<AgentRecord[]>
  /** Agents placed on a specific daemon — the reconcile roster (`register/ok.agents`).
   *  A daemon only ever receives the specs of the agents it owns (1 agent : 1 machine). */
  listForDaemon(daemonId: DaemonId): Promise<AgentRecord[]>
  /** Agents placed on any member set — unscoped, for the boot-time memory-home pass. */
  listSetPlaced(): Promise<AgentRecord[]>
  /** Agents with assistant mode on — unscoped, for the same pass. */
  listAssistantModeOn(): Promise<AgentRecord[]>
  /** Unscoped batch read by id — the duty half of the reconcile roster, whose
   *  agents are named by the ledger rather than by placement. */
  listByIds(agentIds: readonly AgentId[]): Promise<AgentRecord[]>
  /** Per-agent grant stamps — the freshness signal (`configRevision`) and the drain class
   *  (`placementKind`) stamped onto a duty grant's agent members (orchestrator/dutyLease.ts). */
  grantStamps(
    agentIds: readonly AgentId[]
  ): Promise<Map<string, { configRevision: bigint; placementKind: 'daemon' | 'set' }>>
  /**
   * The org's PEER directory: every agent, with only the fields the collaboration
   * roster filter needs. This is the channel-free discovery/authorization input —
   * an agent with no IM integration (webchat, hook, dream, memory-only) reaches
   * peers through this list and appears in NO channel-keyed structure at all.
   *
   * Deliberately NOT {@link AgentRepo.list}: that applies `visibilityWhere(viewer)`.
   * `ResourceVisibility` governs HUMAN console access only — a `restricted` agent is
   * still discoverable and callable by its peers. The only gate here is the
   * directional agent-call policy, applied by the caller over the returned rows.
   */
  orgDirectory(orgId: OrgId): Promise<OrgAgentRecord[]>
}

/** One agent in the org peer directory — {@link ChannelAgentRecord} (so the roster
 *  filter is literally the same code in both the org-wide and channel-filtered
 *  scopes) plus the owning daemon, which the flat `CollabRoutesSnapshot.agents[]`
 *  entry routes on. `daemonId` is null for an unplaced agent (not routable). */
export interface OrgAgentRecord extends ChannelAgentRecord {
  /** The placement columns, so a consumer can resolve the serving daemon (domain/placement.ts). */
  placementKind: PlacementKind
  daemonId: string | null
  setId: string | null
  /** Message processing is switched off (`runtimeOverrides.pause`); absent means it is on. */
  paused?: boolean
}

// ───────────────────────────────────────────────────────────────────────────
// AssignmentRepo (C3) — the routing table (§3.7)
// ───────────────────────────────────────────────────────────────────────────

export interface AssignmentRecord {
  id: string
  platform: Platform
  channel: string
  thread: string | null
  agentId: AgentId
  daemonId: DaemonId | null
  workspaceId: string
  assignedEpoch: bigint
  assignedSeq: bigint | null
  routingEpoch: bigint
  state: AssignmentState
  bindRules: unknown
}

export interface AssignmentRepo {
  /**
   * Claim a session for `(agentId,daemonId)` under `epoch`. Throws
   * {@link OwnerConflict} when the partial-unique index rejects a second active
   * owner for the same sessionKey (§3.7). A `released` row does NOT collide.
   */
  assign(
    key: SessionKey,
    agentId: AgentId,
    daemonId: DaemonId,
    workspaceId: string,
    epoch: bigint,
    routingEpoch: bigint,
    bindRules?: BindRule[]
  ): Promise<AssignmentRecord>
  /** The active set for a daemon — the `register/ok` reconcile snapshot (§3.3). */
  activeForDaemon(daemonId: DaemonId): Promise<AssignmentRecord[]>
  /** The active owner of a sessionKey, if any. */
  ownerOf(key: SessionKey): Promise<AssignmentRecord | null>
  /** drain/done → mark released (becomes reassignable under a NEW epoch). */
  release(key: SessionKey, at: Date): Promise<void>
  /** Cold agent move → release every old-owner affinity in one update. */
  releaseForAgent(agentId: AgentId, daemonId: DaemonId, at: Date): Promise<SessionKey[]>
  /** watchdog → freeze a daemon's active assignments (no reassignment yet, §4.9). */
  freeze(daemonId: DaemonId): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// SessionRepo (C6) — converged milestones, NO bodies (§3.8)
// ───────────────────────────────────────────────────────────────────────────

/** From `event/session` (§3.8). Metadata-only list/detail snapshot plus sessionKey echo. */
export interface EventSessionInput {
  sessionId: SessionId
  parentSessionId?: SessionId
  /** The session owning this one as a task now (auto-session-mode.md §6.2); null clears it, absent keeps it. */
  taskParentSessionId?: SessionId | null
  agentId: AgentId
  launchId?: LaunchId // absent for Slack/Discord-created sessions (no CP launch fence)
  phase: SessionPhase
  link?: string
  summary?: string
  title?: string
  status?: string
  lastActivityAt?: Date
  /** When the agent last posted here; null for not yet, absent from an older daemon (mobile-push.md §2.1). */
  lastReplyAt?: Date | null
  triggeredBy?: string
  channelName?: string
  triggeredByName?: string
  threadUrl?: string
  // Effective execution-config snapshot. `model: null` is an explicit runtime
  // observation of an opaque/default model; absent keeps the prior value for
  // mixed-version refreshes.
  runtime?: string
  model?: string | null
  effort?: string
  fastMode?: boolean
  permissionMode?: string
  outputMode?: string
  workspaceIsolation?: 'shared' | 'session'
  // Birth verdict (session-executors.md §7): whichever of the two is reported replaces the other.
  executorDaemonId?: DaemonId
  stayedHomeReason?: SessionStayedHomeReason
  // The daemon that reported the milestone — stamped by the WS handler from the
  // authenticated connection, never taken from the frame payload.
  daemonId?: DaemonId
  platform?: Platform
  channel?: string
  thread?: string
  // ── visibility classification inputs (session-visibility.md §4.1) ──
  // All optional ⇒ old daemons stay compatible: absent conversationKind means
  // channel behavior ('org'); absent transportScope/launchCorrelationId means
  // no owner is recorded (fail closed).
  conversationKind?: SessionConversationKind
  transportScope?: string // durable tenant scope for ownerIdentity (§2), NOT the credential-derived hash
  launchCorrelationId?: string // Web API launch provenance (§4.4)
  /** Validated supported shared input. Presence is the durable candidate marker;
   *  an unresolved binding stays pending/invalid rather than falling back to a
   *  direct session. */
  externalCandidate?: {
    provider: string
    resolution: ExternalResolution
    scope?: {
      realmKey: string
      resourceKind: string
      resourceKey: string
      credentialKind?: string
      credentialId?: string
    }
  }
  /** The §4.2 verdict the ingest handler computed (its ownership lookups are
   *  already resolved). Absent ⇒ the row is classified `org` with no owner —
   *  the pre-visibility behavior, kept for internal callers and fixtures. */
  classification?: SessionClassification
  /** A notes run's validated source (notes.md §5, meeting-notetaker.md §6); recorded when the row is first inserted, never after. */
  notesSource?: SessionNotesSource
  at: Date
}

/** A settled §4.2 classification, or the marker that the row inherits from its
 *  parent — which the repo resolves under a row lock (§4.5). Structurally
 *  identical to `domain/session-visibility.ts#SessionClassification`; declared
 *  here so the port layer does not depend on the domain module. */
export type SessionClassification =
  | { inherit: true }
  | {
      inherit?: false
      visibility: SessionVisibility
      ownerIdentity: string | null
      source: VisibilitySource
      cronId?: string | null
    }

/** What one `event/session` upsert changed. `recorded: false` means the session
 *  id is already bound to a different agent (nothing was written). `settled`
 *  carries the A2A children this milestone resolved out of `inherited_pending`
 *  (§4.5) — the CP owes each of them a §5.1 gate push. */
/** Why a milestone of a never-recorded id may not record it while its org enforces (org-session-policy.md, Enforcement). */
export type MilestoneAdmissionRefusal =
  { reason: 'session_limit_reached'; limit: number; used: number; resetsAt: Date } | { reason: 'other_agent' }

export interface SessionMilestoneResult {
  recorded: boolean
  session: SessionMetaRecord | null
  settled: SessionMetaRecord[]
  /** Nothing was written: the org enforces its limit and a never-admitted id met it, or another agent admitted the id (org-session-policy.md). */
  refused?: MilestoneAdmissionRefusal
}

/** Outcome of a §4.3 visibility change: the target row plus every descendant a
 *  tightening cascade rewrote. Empty `affected` ⇒ the request was a no-op. */
export interface SessionVisibilityChange {
  /** Rows whose capture gate revision moved; each is owed a §5.1 push. */
  affected: SessionMetaRecord[]
  /** Rows whose member list alone changed: no revision, no push. */
  listed?: SessionMetaRecord[]
  /** The lock-time re-authorization refused the change (§4.3 ownership moved). */
  forbidden?: boolean
}

/** One entry of the §5.1 register-time gate snapshot. */
export interface SessionVisibilityState {
  orgId: OrgId
  agentId: AgentId
  sessionId: SessionId
  visibility: SessionVisibility
  sharedMemoryExcluded: boolean
  visibilityRev: number
  /** A `schedule` row whose schedule is set to Everyone now, which the daemon is told as `org` (§4.6). */
  scheduleEveryone: boolean
}

export interface ExternalScopeRecord {
  id: string
  orgId: OrgId
  provider: string
  realmKey: string
  resourceKind: string
  resourceKey: string
  credentialKind: string | null
  credentialId: string | null
  aclRevision: bigint
  revokedAt: Date | null
}

/** A name an organization owner set for a chat participant on one platform. */
export interface PersonRemarkRecord {
  personId: string
  name: string
}

/** Remarks per (organization, platform, person id); one applies to every bot of that platform in the organization. */
export interface PersonRemarkRepo {
  /** The organization's remarks for one platform, by person id. */
  listForPlatform(orgId: OrgId, platform: string): Promise<PersonRemarkRecord[]>
  /** Save a remark; `full` when the platform already holds `max` remarks and this person has none. */
  set(
    input: { orgId: OrgId; platform: string; personId: string; name: string; updatedBy: string },
    max: number
  ): Promise<'saved' | 'full'>
  /** Remove a remark; false when there was none. */
  remove(orgId: OrgId, platform: string, personId: string): Promise<boolean>
}

export interface SessionExternalAccessPolicyRecord {
  orgId: OrgId
  provider: string
  state: ExternalAccessPolicyState
  currentRev: bigint
  readFenceRev: bigint | null
}

/** One request-local external authorization snapshot. Scope allows are tied to
 *  the exact ACL revision observed during provider resolution. */
export interface SessionExternalAccessSnapshot {
  policies: Array<{ provider: string; readFenceRev: bigint | null }>
  allowedScopes: Array<{ id: string; aclRevision: bigint }>
  decisionAt: Date
}

export interface SessionMetaRecord {
  id: SessionId
  parentSessionId: SessionId | null
  /** The session owning this one as a task now, which its daemon moves or clears (auto-session-mode.md §6.2). */
  taskParentSessionId?: SessionId | null
  agentId: AgentId
  launchId: LaunchId | null
  platform: Platform | null
  channel: string | null
  thread: string | null
  /** Durable workspace/tenant scope (merged-conversation-view.md §5.1). */
  tenantScope: string | null
  phase: SessionPhase
  link: string | null
  summary: string | null
  title: string | null
  status: string | null
  lastActivityAt: Date
  triggeredBy: string | null
  channelName: string | null
  triggeredByName: string | null
  /** Creation-time hook-kind snapshot, so a deleted hook cannot rewrite this session's
   *  source. Null on rows written before the column; those resolve through the live hook. */
  hookKind: HookKind | null
  threadUrl: string | null
  runtime: string | null
  model: string | null
  effort: string | null
  fastMode: boolean | null
  permissionMode: string | null
  outputMode: string | null
  daemonId: DaemonId | null
  /** The member set whose shared store holds this session's content; null ⇒ the recorder kept a
   *  private one. Session-bound provenance that outlives `daemonId` (domain/session-content.ts). */
  contentSetId: string | null
  /** The recorder's shared store id, stamped beside `contentSetId`; null ⇒ none reported. */
  contentStoreId: string | null
  workspaceIsolation: 'shared' | 'session' | null
  /** Birth verdict (session-executors.md §7): the group member executing this session, or the reason
   *  it stayed with its holder. At most one is ever set; both null on a session born before the feature. */
  executorDaemonId: DaemonId | null
  stayedHomeReason: SessionStayedHomeReason | null
  activityState: ActivityState
  // ── session visibility (session-visibility.md §3) ──
  orgId: OrgId // denormalized from agent.orgId at ingest
  visibility: SessionVisibility
  ownerIdentity: string | null // §2 namespaced identity; null for automation/legacy/unresolved-owner rows (NOT a §2 owner-orphan, whose tuple is stored but unmatched)
  sharedWith: string[] // app_user.id members who see and continue a direct `private` row beside its owner (§3); inert while `org`
  visibilitySource: VisibilitySource
  visibilityRev: number // bumped in the same tx as any visibility change (§5.1)
  visibilityAckedRev: number // daemon-ack watermark; 'applied' once >= visibilityRev
  externalProvider: string | null
  externalScopeId: string | null
  externalResolution: ExternalResolution | null
  /** Already unresolved when THIS org enabled the policy — expected history
   *  rather than a live failure, and inherited with the audience by A2A
   *  descendants. "legacy" is relative to the enable, not to any release: every
   *  enable re-stamps from scratch, so this stays live for as long as an org can
   *  turn external access on. */
  legacyUnresolved: boolean
  classifiedPolicyRev: bigint | null
  /** The schedule a `schedule` row takes its audience from (§4.6); null once it is gone, and on every other tier. */
  cronId: string | null
  /** The source of a notes run (notes.md §5, meeting-notetaker.md §6); null or absent for every other session. */
  notesSource?: SessionNotesSource | null
  /** Retention GC (#485): when the owning daemon deleted this session's local
   *  content. Non-null ⇒ the transcript is gone for good and `/messages` has
   *  nothing left to proxy; the metadata here is the whole remaining record. */
  contentPurgedAt: Date | null
  contentPurgedReason: string | null
  startedAt: Date
  endedAt: Date | null
}

export interface SessionListRecord extends SessionMetaRecord {
  usage: SessionUsageCounts | null
}

export interface SessionQuery {
  agentId?: AgentId
  agentIds?: AgentId[]
  platform?: Platform
  channel?: string
  limit?: number
  cursor?: { activityMs: number; startedMs: number; id: string }
}

/** What a session row is to a list: a conversation, a task (a `subsession:` thread or a session-owned threaded task), or a memory dream (the `dream` platform). */
export const SESSION_KINDS = ['conversation', 'task', 'dream'] as const
export type SessionKind = (typeof SESSION_KINDS)[number]

export interface SessionFilterQuery extends SessionQuery {
  integration?: Platform | CodeHostProvider
  /** Rows started by any of these senders — one person's ids, e.g. a member's user id and email. */
  triggeredBy?: readonly string[]
  /** Also the rows shared with this member by name (session-visibility.md §3), beside `triggeredBy`'s. */
  orSharedWith?: string
  /** Live wait state (slack-approval-dm.md §7) — the console bell asks for `awaiting_permission`. */
  activityState?: ActivityState
  /** Only rows of these kinds; unset lists every kind. */
  kinds?: readonly SessionKind[]
  /** Code-host hook ids keyed by provider: each provider is promoted out of the generic
   *  hook bucket into its own integration, and `integration: 'hook'` excludes them all.
   *  Keyed rather than one field per host, so a new provider needs no new field here. */
  codeHostHookIds?: Partial<Record<CodeHostProvider, HookId[]>>
  hookTriggerIds?: HookId[]
  /** With `hookTriggerIds`, also the sessions these installation rows opened on one repository, whose channel is `github:<repoId>`. */
  hookTriggerInstallationChannel?: { hookIds: HookId[]; channel: string }
  /** Agents whose sessions count as conversation MEMBERS, when the caller may see
   *  more than the filter returns. Absent ⇒ `agentIds`, i.e. membership and row
   *  scope are the same set. Only widens membership — which conversations qualify,
   *  their order, and the rows returned all stay on `agentIds`.
   *
   *  It widens EXTERNAL SCOPE resolution with it. A member visible only through a
   *  provider audience is authorized by a scope the caller's viewer snapshot has
   *  to carry; resolving scopes over the narrower set would leave the membership
   *  query unable to authorize the very rows it was widened to find, and drop
   *  them again for a reason that has nothing to do with visibility. */
  memberAgentIds?: AgentId[]
  /** Conversation-participant filter: keep only rows whose CONVERSATION
   *  (merged-conversation-view.md §5.1 key) carries a visible session for every
   *  listed agent. `agentIds` still decides which rows come back; this decides
   *  which conversations qualify at all, which is the only way to ask for a
   *  thread several agents worked in — no single row is owned by all of them.
   *  Fewer than two ids is a no-op: one participant is already implied by the
   *  row's own `agentId`. */
  conversationAgentIds?: AgentId[]
  /** Session-visibility predicate inputs (session-visibility.md §5): human
   *  viewers see baseline `org`, identity-owned `private`, and request-resolved
   *  provider `external` rows. Absent ⇒ no session predicate — the internal
   *  fail-open, mirroring `visibilityWhere(undefined)`. */
  viewer?: {
    /** The viewer's console user id, which an `editors` row matches against its agent's edit grants. */
    userId: string
    role: OrgMemberRole
    identitySet: string[]
    externalAccess?: SessionExternalAccessSnapshot
  }
}

export interface SessionPageQuery extends SessionFilterQuery {
  limit: number
  includeTotal: boolean
}

export type SessionFacetQuery = Omit<SessionFilterQuery, 'cursor' | 'limit'>

export interface SessionPageRecord {
  sessions: SessionListRecord[]
  total: number | null
  hasMore: boolean
}

/** One conversation grouping key (merged-conversation-view.md §5.1). Legacy
 *  NULL-platform rows read as 'slack'. A row with a NULL channel or thread
 *  never groups — it is its own singleton conversation, and its key carries
 *  the null through. */
export interface ConversationKey {
  platform: string
  tenantScope: string | null
  channel: string | null
  thread: string | null
}

export interface ConversationRecord {
  key: ConversationKey
  /** Current member sessions, newest-first under the page's total order and
   *  collapsed to ONE row per agentId (superseded ACP session rows are
   *  history, not members). The first entry is the conversation's
   *  representative — the caller's newest visible member row. */
  sessions: SessionListRecord[]
  /** The same collapse over every member the caller may see, ids only — the
   *  members an agent filter kept out of `sessions` included. Who took part is a
   *  property of the conversation, not of the filter reading it. */
  memberSessionIds: string[]
  /** The conversation's own title where it differs in kind from its members': a multi-agent webchat conversation's primary participant's. */
  title?: string | null
}

export interface ConversationPageRecord {
  conversations: ConversationRecord[]
  total: number | null
  hasMore: boolean
}

export interface SessionFacetRecord {
  id: SessionId
  agentId: AgentId
  platform: Platform | null
  channel: string | null
  triggeredBy: string | null
  channelName: string | null
  triggeredByName: string | null
  /** Creation-time hook-kind snapshot; null on rows written before it existed. */
  hookKind: HookKind | null
  lastActivityAt: Date
  startedAt: Date
}

/** One conversation the query admits a session in: its platform (a legacy NULL reads as 'slack') and the newest name a session there carries. */
export interface SessionConversationRecord {
  channel: string
  platform: string
  channelName: string | null
}

export interface SessionFacetIndex {
  agents: AgentId[]
  integrations: SessionFacetRecord[]
  channels: SessionFacetRecord[]
  triggers: SessionFacetRecord[]
}

/** One sighting of where a session key runs: a relayed ready `prepare` (CP clock) or a reported verdict (the report's `ts`). */
export interface ExecutorObservation {
  agentId: AgentId
  key: SessionKey
  executorDaemonId: DaemonId | null
  /** The birth strategy a prepare named; a report carries none and keeps the recorded one. */
  strategy?: string
  at: Date
  source: 'prepare' | 'report'
}

/** Where a session key last ran, with the strategy it was born with when a relayed prepare recorded one. */
export interface ExecutorHint {
  executorDaemonId: DaemonId
  strategy: string | null
}

export interface SessionRepo {
  /** Upsert the converged milestone for a session (advance `phase`; NO message body).
   *  `recorded: false` means the global session id is already bound to a different
   *  agent. Classification is first-wins: an existing row keeps the visibility it
   *  was ingested with (§4.2), and an A2A child resolves its parent under a shared
   *  row lock, settling any `inherited_pending` children of its own (§4.5). */
  recordMilestone(ev: EventSessionInput): Promise<SessionMilestoneResult>
  /** Stamp the retention-GC receipt (#485) on rows the REPORTING agent owns: the
   *  daemon deleted their local content, so the metadata row is now all that is
   *  left of them. Idempotent and first-wins — an at-least-once re-report keeps
   *  the original `contentPurgedAt`, so the console never shows a moving date.
   *  Rows bound to another agent are skipped, not rejected: a session id is only
   *  a purge claim for the agent it is bound to. Returns the ids actually
   *  stamped by THIS call (already-purged and foreign ids are absent). */
  markContentPurged(
    agentId: AgentId,
    sessionIds: SessionId[],
    reason: string,
    at: Date,
    /** Only rows this daemon recorded — a recorder that no longer holds the agent purges its own content alone (#2246). */
    recordedBy?: DaemonId
  ): Promise<{ marked: SessionId[]; alreadyPurged: number }>
  /** Filter, keyset-page, and order in Postgres; usage is hydrated only for the
   *  returned page. `total` is computed only when explicitly requested. */
  listPage(q: SessionPageQuery): Promise<SessionPageRecord>
  /** Persist one session's `agent/activity` state, fenced to its reporting agent (slack-approval-dm.md §7); false ⇒ no such row. */
  setActivityState(sessionId: SessionId, agentId: AgentId, state: ActivityState): Promise<boolean>
  /** Reset a gone daemon's `awaiting_permission` rows to `idle`, returning them so the SSE feed can be told. */
  clearAwaitingPermissionForDaemon(daemonId: DaemonId): Promise<Array<{ id: SessionId; agentId: AgentId }>>
  /** The grouped list (merged-conversation-view.md §5.2): one row per
   *  conversation, newest-first, emit-at-max pagination — a scanned row yields
   *  its conversation only when it is the newest same-key row under the full
   *  (lastActivityAt, startedAt, id) order AND the caller's own predicate.
   *  Cursor semantics match `listPage` (the cursor is the previous page's last
   *  representative row). */
  listConversationPage(q: SessionPageQuery): Promise<ConversationPageRecord>
  /** Bounded key-addressed member resolution for a direct conversation load
   *  (merged-conversation-view.md §5.2): every visible row matching the key,
   *  collapsed to the current session per agent. Grouped keys only — callers
   *  resolve singletons through the ordinary session detail route. */
  listConversationMembers(q: SessionFacetQuery, key: ConversationKey): Promise<SessionListRecord[]>
  /** Org-level "any session exists" — a bare boolean over the org's FULL session set
   *  (no visibility predicate), safe to return to any org member: it reveals nothing
   *  about sessions the caller can't see. Drives the getting-started conversation step. */
  orgHasAny(orgId: OrgId): Promise<boolean>
  /** Move a member's read watermark on these sessions up to `at`; it never moves back. The caller has already checked the member may view them. */
  markRead(userId: string, sessionIds: SessionId[], at: Date): Promise<void>
  /** Which of `sessionIds` show activity after the member's read watermark, counting the tasks each one owns; a session they never opened is not among them. */
  unreadAmong(userId: string, sessionIds: string[]): Promise<Set<string>>
  /** Which of `sessionIds` a GitHub pull request is linked to from Postgres alone: a pull-request hook run, or one the session opened (feedback capture). A head-branch link is not among them. */
  pullRequestLinkedAmong(orgId: OrgId, sessionIds: string[]): Promise<Set<string>>
  /** The most recently active session of one agent, org-fenced. For the shared-checkout PR link: an
   *  agent with one checkout has one branch, so that branch only speaks for the session using it now
   *  (webchat-side-panels.md §12.6). Rides `session_meta_agent_activity_page_idx`. */
  latestSessionIdForAgent(orgId: OrgId, agentId: AgentId): Promise<SessionId | null>
  /** Where one agent's session key last ran (session-executors.md §7): the newest observation, else the newest row naming an executor. A HINT — stale is harmless. */
  executorForKey(agentId: AgentId, key: SessionKey): Promise<ExecutorHint | null>
  /** Record where a session key runs, if newer than what is recorded; a report wins a tie and a stayed-home report only overwrites (§7). */
  recordExecutorObservation(o: ExecutorObservation): Promise<void>
  /** One latest representative per distinct facet value after applying every
   *  other active facet. The database reduces the full history before returning
   *  this compact index to the HTTP layer. */
  listFacets(q: SessionFacetQuery): Promise<SessionFacetIndex>
  /** Which of these channels hold a session the query admits, `viewer` included, one row per channel and platform. */
  conversationsIn(q: SessionFacetQuery, channels: readonly string[]): Promise<SessionConversationRecord[]>
  list(q: SessionQuery): Promise<SessionListRecord[]>
  /** Org-fenced point read (docs/designs/org-scoped-data-layer.md §3): a
   *  cross-org id reads as absent, exactly like a missing row. The only session
   *  read the HTTP/MCP surface may use. Visibility (`canViewSession`, the
   *  identity set, the external-access policy) stays at the route — the fence
   *  here is tenancy only (§8). */
  get(orgId: OrgId, id: SessionId): Promise<SessionMetaRecord | null>
  /** The newest top-level session any of these agents holds in one conversation namespace; a null tenantScope matches only null rows. */
  latestConversationSession(
    orgId: OrgId,
    agentId: AgentId | readonly AgentId[],
    conversation: { platform: string; tenantScope: string | null; channel: string }
  ): Promise<SessionMetaRecord | null>
  /** Tenancy-UNSCOPED read for internal trust domains — a daemon proving it owns
   *  the parent of a child session it is reporting. Never call this from the
   *  HTTP surface; lint enforces it (§6). */
  getUnscoped(id: SessionId): Promise<SessionMetaRecord | null>
  /** Distinct settled scopes referenced by external rows matching the non-page
   *  filters. Called before ORDER/LIMIT so membership filtering is pagination-safe. */
  listExternalScopes(q: SessionFilterQuery): Promise<ExternalScopeRecord[]>
  getExternalScopes(ids: string[]): Promise<ExternalScopeRecord[]>
  /** Recorded channel name for an exact scope; callers must independently authorize that scope. */
  externalScopeName(orgId: OrgId, provider: string, scopeId: string): Promise<string | null>
  getExternalAccessPolicy(orgId: OrgId, provider: string): Promise<SessionExternalAccessPolicyRecord | null>
  countExternalUnresolved(orgId: OrgId, provider: string): Promise<number>
  /** Owner-only HTTP route calls this transactional transition. Enabling places
   *  the read fence before classifying legacy candidates; unresolved history stays
   *  hidden and is adopted as `legacyUnresolved` rather than reported as a fault.
   *  Disabling never widens historical rows. */
  setExternalAccessEnabled(
    orgId: OrgId,
    provider: string,
    enabled: boolean
  ): Promise<{
    policy: SessionExternalAccessPolicyRecord
    hiddenSessions: number
    affected: SessionMetaRecord[]
  }>
  /** Visible-child lookup for the session detail page. Parent ids are opaque and
   *  deliberately not foreign-keyed, so this remains a metadata query. `viewer`
   *  applies the same session predicate as the list (absent ⇒ internal fail-open).
   *  System-tier (§3.4): `agentIds` is the caller's own org roster, so the query
   *  is already org-fenced on a stronger axis than the parent id. */
  listChildren(
    parentSessionId: SessionId,
    agentIds: AgentId[],
    viewer?: SessionFilterQuery['viewer']
  ): Promise<SessionMetaRecord[]>
  /** The agent's sessions a coordinator holds as threaded tasks, with where each was written (auto-session-mode.md §6.2). */
  taskLockedSessions(
    orgId: OrgId,
    agentId: AgentId
  ): Promise<Array<{ id: SessionId; daemonId: string | null } & SessionContentStore>>
  /** Release these sessions from their coordinator, which unlocks their visibility; how many still held one. */
  releaseTaskLocks(orgId: OrgId, agentId: AgentId, sessionIds: readonly SessionId[]): Promise<number>
  /** Store a person's rename, or clear it with null so the daemon's title shows again (session-concept.md §1.2); null when no such session. */
  setManualTitle(orgId: OrgId, id: SessionId, title: string | null): Promise<SessionMetaRecord | null>
  /** §4.3 reclassification: widening reaches a webchat coordinator's lineage or a row's own tasks, tightening every descendant (§4.5). */
  setVisibility(
    orgId: OrgId,
    sessionId: SessionId,
    visibility: SessionVisibility,
    /** Re-checked against the LOCKED row, closing the gap between the route's
     *  authorization read and this write: a concurrent ancestor cascade can
     *  re-own the session in between. Denied ⇒ `forbidden`, nothing written. */
    authorize?: (row: {
      visibility: SessionVisibility
      ownerIdentity: string | null
      externalProvider: string | null
      thread: string | null
      platform: string
      taskParentSessionId: string | null
    }) => boolean,
    /** The member list to store (§4.3), re-intersected with membership under lock beside its actor; omitted keeps the stored one. */
    requested?: { sharedWith: readonly string[]; actorUserId: string }
  ): Promise<SessionVisibilityChange>
  /** Raise the daemon-ack watermark (§5.1). Monotonic: a late ack for an older
   *  revision never lowers it, so the tighten stays `applied`. */
  recordVisibilityAck(sessionId: SessionId, visibilityRev: number): Promise<void>
  /** The §5.1 register-time gate snapshot for a daemon, keyed on the AGENTS it serves (the
   *  caller resolves that set): the current `(sessionId, visibility, visibilityRev)` set,
   *  unacked first then newest-active, and bounded. A snapshot, not a diff. */
  visibilitySnapshotForAgents(
    agentIds: readonly string[],
    limit: number,
    includeExternal?: boolean
  ): Promise<SessionVisibilityState[]>
  /** How many of those agents' sessions still owe an ack — used to report when a
   *  bounded snapshot could not carry them all (never a silent truncation). */
  countUnackedVisibilityForAgents(agentIds: readonly string[], includeExternal?: boolean): Promise<number>
  /** Every currently-PRIVATE session of those agents, ordered by id and cursored on `afterId`.
   *  Deliberately blind to `visibilityAckedRev`: that watermark is per session, not per daemon, so
   *  a previous holder's ack cannot prove this member ever received the gate. */
  privateVisibilityPage(
    agentIds: readonly string[],
    limit: number,
    includeExternal?: boolean,
    afterId?: string
  ): Promise<SessionVisibilityState[]>
  /** The sessions naming one schedule that still owe an ack, ordered by id and cursored on `afterId` (§4.6). */
  scheduleVisibilityPage(
    orgId: OrgId,
    cronId: string,
    limit: number,
    afterId?: string
  ): Promise<SessionVisibilityState[]>
  /** A session plus every descendant — the set a tightening cascade rewrote, so
   *  the detail view's cutover state covers the whole subtree, not just the root.
   *  System-tier: driven by the visibility-push orchestrator from a row it holds. */
  visibilitySubtree(sessionId: SessionId, limit: number): Promise<SessionMetaRecord[]>
  /** Resolve the agent that owns a bot's `(channel, thread)` — the most-recently-active session
   *  keyed there whose agent still has an active integration for that bot. Backstop for
   *  shared-bot thread-affinity lookup: a daemon-created session (e.g. an agent's own channel-root
   *  post, session-concept §7.2 case 2a) never goes through the relay's mention/switch REPORT leg,
   *  so no `thread-assign` seeds the affinity store — this lets `lookupThread` still find the
   *  owner. Null when none. Placement is deliberately NOT a predicate here: which daemon serves
   *  the agent is {@link PlacementResolver}'s answer, and a pool agent names no machine. */
  findThreadOwner(botId: BotId, channel: string, thread: string): Promise<{ agentId: string } | null>
}

export interface PullRequestWakeRecord {
  deliveryKey: string
  orgId: OrgId
  installationId: bigint | null
  provider?: CodeHostProvider
  bindingId?: string
  host?: string
  headSha?: string
  sourceAgentId?: string
  sourceSessionId?: string
  repoId: bigint
  repoFullName: string
  pullNumber: number
  sessionId: SessionId
}

export interface PullRequestCaptureRecord {
  sessionId: SessionId
}

/** Durable PR→session identity plus one level-triggered wake marker per PR. */
export interface SessionPullRequestFeedbackRepo {
  /** Whether this exact session already established its one forward PR binding. */
  hasSession(sessionId: SessionId): Promise<boolean>
  /** Persist the exact terminal session's capture obligation before its lifecycle snapshot is ACKed. */
  enqueueCapture(sessionId: SessionId, nextAttemptAt: Date): Promise<boolean>
  /** Cross-process lease for the due capture whose session had the most recent activity. */
  claimNextCapture(owner: string, now: Date, until: Date): Promise<PullRequestCaptureRecord | null>
  completeCapture(item: PullRequestCaptureRecord, owner: string): Promise<void>
  deferCapture(item: PullRequestCaptureRecord, owner: string, nextAttemptAt: Date): Promise<void>
  /** First session to claim a numeric repo+PR wins. */
  linkSession(input: {
    sessionId: SessionId
    agentId: AgentId
    orgId: OrgId
    repoId: bigint
    repoFullName: string
    installationId: bigint | null
    provider?: CodeHostProvider
    bindingId?: string
    host?: string
    pullNumber: number
  }): Promise<boolean>
  /** Dirty one PR wake, at most once per delivery key: a redelivered key is a no-op. */
  enqueue(
    orgId: OrgId,
    signal: Omit<PullRequestFeedbackSignal, 'installationId'> & {
      installationId?: string
      provider?: CodeHostProvider
      bindingId?: string
      host?: string
      headSha?: string
      sourceAgentId?: string
      sourceSessionId?: string
    },
    signalAt: Date,
    nextAttemptAt: Date
  ): Promise<void>
  owner(
    orgId: OrgId,
    provider: CodeHostProvider,
    bindingId: string,
    repoId: bigint,
    pullNumber: number
  ): Promise<{ agentId: AgentId; sessionId: SessionId } | null>
  /** Cross-process lease for the next due wake that already has a proven session owner. */
  claimNext(owner: string, now: Date, until: Date): Promise<PullRequestWakeRecord | null>
  /** Clear only the delivery key that was accepted; a concurrent newer wake remains dirty. */
  complete(item: PullRequestWakeRecord, owner: string): Promise<void>
  /** Move one failed wake into the future so later PRs remain eligible. */
  defer(item: PullRequestWakeRecord, owner: string, nextAttemptAt: Date): Promise<void>
  /** Drop unowned rows and delivery receipts older than the cutoff; returns the unowned rows removed. */
  deleteExpired(unmatchedBefore: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// FollowUpWatchRepo — event wake subscriptions (assistant-mode.md §5.14)
// ───────────────────────────────────────────────────────────────────────────

/** One watched object's identity, as the lane keys a pull request. */
export interface FollowUpWatchObject {
  orgId: OrgId
  provider: CodeHostProvider
  bindingId: string
  repoId: bigint
  subject: FollowUpWatchSubject
  number: number
}

/** A follow-up's watch: the object, how it was reached, and its one pending wake. */
export interface FollowUpWatchRecord extends FollowUpWatchObject {
  agentId: AgentId
  followUpId: string
  installationId: bigint | null
  host: string
  repoPath: string
  /** Grows with every move to another object; work begun on an older one must match it to change anything. */
  generation: number
  wakeSeq: number
  pendingSince: Date | null
  pendingStateSince: Date | null
  pendingLatestAt: Date | null
  pendingKinds: FollowUpEventKind[]
  dueAt: Date | null
  endedReason: 'access_lost' | null
  lastWakeAt: Date | null
  lastWakeKinds: FollowUpEventKind[]
}

/** The pending-wake fields one fold writes. */
export type FollowUpPendingWake = Pick<
  FollowUpWatchRecord,
  'pendingSince' | 'pendingStateSince' | 'pendingLatestAt' | 'pendingKinds' | 'dueAt'
>

export interface FollowUpWatchRepo {
  listForAgent(agentId: AgentId): Promise<FollowUpWatchRecord[]>
  /** Create or move one watch; a moved watch takes a new generation and drops its pending wake and ended state. */
  put(
    input: FollowUpWatchObject &
      Pick<FollowUpWatchRecord, 'agentId' | 'followUpId' | 'installationId' | 'host' | 'repoPath'>
  ): Promise<void>
  /** Delete these watches and return the ones that existed. */
  remove(agentId: AgentId, followUpIds: string[]): Promise<FollowUpWatchRecord[]>
  /** Delete this watch only while it is still the generation `row` read; false when it moved since. */
  removeIf(row: FollowUpWatchRecord): Promise<boolean>
  /** The live watches of one object, ended ones excluded. */
  forObject(object: FollowUpWatchObject): Promise<FollowUpWatchRecord[]>
  /** Whether any watch of any agent still names this object, ended ones included. */
  watched(object: FollowUpWatchObject): Promise<boolean>
  /** The repositories of this provider an organization's live watches name. */
  watchedRepos(orgId: OrgId, provider: CodeHostProvider): Promise<bigint[]>
  /** Whether this agent has a live watch on an object of this repository. */
  agentWatchesRepo(agentId: AgentId, provider: CodeHostProvider, repoId: bigint): Promise<boolean>
  /** Record one delivery on one object; false when it was already received. */
  receive(object: FollowUpWatchObject, deliveryKey: string, at: Date): Promise<boolean>
  /** Apply a fold computed from `row`, only while `row.wakeSeq` is current; false means re-read and retry. */
  fold(row: FollowUpWatchRecord, pending: FollowUpPendingWake): Promise<boolean>
  /** Cross-process lease on the next due wake or ended notice. */
  claimNext(owner: string, now: Date, until: Date): Promise<FollowUpWatchRecord | null>
  /** Clear a delivered wake unless a later event folded into it meanwhile. */
  complete(row: FollowUpWatchRecord, owner: string, at: Date): Promise<void>
  defer(row: FollowUpWatchRecord, owner: string, nextAttemptAt: Date): Promise<void>
  /** End a watch for lost access, unless it moved since `row`: its pending wake gives way to a notice due now. */
  end(row: FollowUpWatchRecord, reason: 'access_lost', at: Date): Promise<boolean>
  /** Every distinct object watched through `provider`, with the installation that reaches it, for a relay replay. */
  objects(provider: CodeHostProvider): Promise<Array<FollowUpWatchObject & { installationId: bigint | null }>>
  /** Drop delivery receipts older than the cutoff. */
  deleteExpiredReceipts(before: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// CapabilityRequestRepo — what agents asked people for (capability-requests.md §4.3)
// ───────────────────────────────────────────────────────────────────────────

/** Where an origin's wake stands for the generation it names. */
export type CapabilityWakeState = 'none' | 'pending' | 'delivered' | 'gone'

/** One conversation waiting for a request, with its own asker context and wake. */
export interface CapabilityRequestOriginRecord {
  requestId: string
  sessionId: string
  sessionKey: string
  platform: string
  placeLabel: string | null
  external: boolean
  askers: CapabilityAskers
  askedAt: Date
  wakeGeneration: number
  wakeState: CapabilityWakeState
  wakeAttempts: number
  wakeReason: string | null
  wakeSince: Date | null
  wakeDueAt: Date | null
}

export interface CapabilityRequestRecord {
  id: string
  orgId: OrgId
  agentId: AgentId
  kind: CapabilityKind
  target: string
  want: Record<string, unknown>
  summary: string
  reason: string
  generation: number
  status: CapabilityRequestStatus
  outcome: string | null
  differs: boolean
  note: string | null
  settledBy: CapabilityDecider | null
  settledAt: Date | null
  settledRevision: bigint | null
  // Daemon id → when it was seen to apply `settledRevision`.
  appliedBy: Record<string, string>
  createdAt: Date
  expiresAt: Date
  origins: CapabilityRequestOriginRecord[]
}

export type NewCapabilityOrigin = Pick<
  CapabilityRequestOriginRecord,
  'sessionId' | 'sessionKey' | 'platform' | 'placeLabel' | 'external' | 'askers'
>

/** What one settling commit writes. */
export interface CapabilitySettlement {
  status: 'completed' | 'declined' | 'expired'
  outcome: string | null
  differs: boolean
  note: string | null
  settledBy: CapabilityDecider | null
  settledRevision: bigint | null
  // The daemons that already applied `settledRevision`: the settlement follows their acknowledged upsert.
  appliedBy?: readonly string[]
  at: Date
}

export interface CapabilityRequestRepo {
  get(orgId: OrgId, id: string): Promise<CapabilityRequestRecord | null>
  /** The request by id alone, for the push worker, which knows only the id (mobile-push.md §2.1 `request`). */
  byId(id: string): Promise<CapabilityRequestRecord | null>
  /** The request on an agent, whatever its org: for the daemon's frames, which name the agent. */
  getForAgent(agentId: AgentId, id: string): Promise<CapabilityRequestRecord | null>
  list(
    orgId: OrgId,
    filter: { agentIds?: AgentId[]; status?: CapabilityRequestStatus }
  ): Promise<CapabilityRequestRecord[]>
  /** The open request for this key, if any. */
  open(agentId: AgentId, kind: CapabilityKind, target: string): Promise<CapabilityRequestRecord | null>
  /** Every open request of an agent, for re-evaluation after its spec changes. */
  openForAgent(agentId: AgentId): Promise<CapabilityRequestRecord[]>
  /** The latest request for this key declined at or after `since`. */
  declinedSince(
    agentId: AgentId,
    kind: CapabilityKind,
    target: string,
    since: Date
  ): Promise<CapabilityRequestRecord | null>
  /** How many open requests name this session as an origin. */
  openForSession(sessionId: string): Promise<number>
  /** Insert an open request with its first origin; null when another open request took the key first. */
  create(
    input: Pick<
      CapabilityRequestRecord,
      'id' | 'orgId' | 'agentId' | 'kind' | 'target' | 'want' | 'summary' | 'reason' | 'createdAt' | 'expiresAt'
    > & { origin: NewCapabilityOrigin }
  ): Promise<CapabilityRequestRecord | null>
  /** Add a conversation to an open request; false when the request is no longer open. */
  addOrigin(id: string, origin: NewCapabilityOrigin, at: Date): Promise<boolean>
  /** Drop one origin of an open request, and withdraw the request when it was the last; null when not open or not an origin. */
  withdrawOrigin(id: string, sessionId: string, at: Date): Promise<'withdrawn' | 'left' | null>
  /** Compare-and-set from open at `generation`; on success every origin's wake for that generation is pending. */
  settle(id: string, generation: number, settlement: CapabilitySettlement): Promise<boolean>
  /** Remember who a request was forwarded to in this generation: they get its `request` push (mobile-push.md §2.1). */
  recordForward(id: string, generation: number, userId: string, at: Date): Promise<void>
  /** The members a request was forwarded to in this generation, first first. */
  forwardedTo(id: string, generation: number): Promise<string[]>
  /** Declined → open with the next generation; null when it was not declined or another open request holds the key. */
  reopen(id: string, generation: number, at: Date, expiresAt: Date): Promise<CapabilityRequestRecord | null>
  /** Open requests past their expiry, oldest first. */
  expired(now: Date, limit: number): Promise<CapabilityRequestRecord[]>
  /** Lease the next due wake. */
  claimWake(
    owner: string,
    now: Date,
    until: Date
  ): Promise<{ request: CapabilityRequestRecord; origin: CapabilityRequestOriginRecord } | null>
  /** Record the outcome of one claimed wake, while it still names `generation`. */
  finishWake(
    requestId: string,
    sessionId: string,
    owner: string,
    generation: number,
    next: { state: CapabilityWakeState; reason: string | null; dueAt: Date | null; attempts: number }
  ): Promise<void>
  /** Note that `daemonId` applied the agents' configuration up to `revision` (null: everything settled by `at`); only its own wakes may then go. */
  markChangeApplied(daemonId: string, agentIds: readonly string[], revision: bigint | null, at: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// WebchatConversationRepo — browser conversation ownership metadata
// ───────────────────────────────────────────────────────────────────────────

export interface AhpSessionBindingRecord {
  reservationId: string
  orgId: string
  sessionUri: string
  operationId: string
  agentId: string
  userId: string
  conversationId: string
  sessionId: string | null
}

export interface AhpSessionWriter {
  daemonId: string
  duty?: { groupId: string; term: string }
}

export interface AhpSessionReservationInput {
  orgId: string
  agentId: string
  userId: string
  apiKeyId?: string
  conversationId?: string
  sessionUri: string
  operationId: string
  writer: AhpSessionWriter
}

export type AhpSessionWriteResult =
  { ok: true; binding: AhpSessionBindingRecord } | { ok: false; reason: 'collision' | 'unavailable' | 'conflict' }

export interface AhpSessionBindingRepo {
  // Repeating the same internal operation is idempotent; a new public create uses a new operation ID.
  reserve(input: AhpSessionReservationInput): Promise<AhpSessionWriteResult>
  finalize(input: {
    orgId: string
    agentId: string
    userId: string
    reservationId: string
    sessionId: string
    writer: AhpSessionWriter
  }): Promise<AhpSessionWriteResult>
  get(orgId: string, sessionUri: string): Promise<AhpSessionBindingRecord | null>
  forSession(orgId: string, sessionId: string): Promise<AhpSessionBindingRecord | null>
  bindExisting(input: {
    orgId: string
    agentId: string
    conversationId: string
    sessionId: string
    sessionUri: string
    operationId: string
    writer: AhpSessionWriter
  }): Promise<AhpSessionWriteResult>
  forConversation(orgId: string, agentId: string, conversationId: string): Promise<AhpSessionBindingRecord | null>
  // Register metadata for an authorized existing identity; never allocate another runtime slot.
  registerExisting(input: {
    orgId: string
    agentId: string
    userId: string
    sessionId: string
    sessionUri: string
    operationId: string
  }): Promise<AhpSessionWriteResult>
  listCandidates(input: { orgId: string; agentId: string; after?: string; limit: number }): Promise<string[]>
  // Pending creations are not discoverable; an interrupted reservation remains occupied indefinitely.
  listOwned(input: {
    orgId: string
    agentId: string
    userId: string
    after?: string
    limit: number
  }): Promise<AhpSessionBindingRecord[]>
}

export interface WebchatConversationBinding {
  conversationId: string
  orgId: OrgId
  agentId: AgentId
  userId: string
}

/** One roster row of a (possibly multi-agent) webchat conversation, in pick order. */
export interface WebchatParticipant {
  /** The session this participant currently stands on, whose recorder holds its content. */
  currentSessionId?: string | null
  agentId: AgentId
  role: 'primary' | 'member'
}

/** What a resume mint authorizes against: the owner, and the sessions the conversation currently stands on. */
export interface WebchatResumeBinding {
  primaryAgentId: AgentId
  ownerUserId: string
  // One nullable slot per participant, or the conversation pointer before the roster backfill.
  currentSessionIds: Array<SessionId | null>
  currentSessionRev?: number
  participantSessionRev?: number
  coordinatorResetBefore?: Date | null
}

/** A chat API the agent accepts calls on, as its Integrations tab lists it (shared-bot-relay.md §10.4). */
export interface AgentApiEntryRecord {
  agentId: AgentId
  protocol: AgentApiProtocol
  createdByUserId: string | null
  createdAt: Date
}

/** The chat APIs each agent accepts calls on; an absent row refuses that API. */
export interface AgentApiEntryRepo {
  listForAgent(agentId: AgentId): Promise<AgentApiEntryRecord[]>
  /** Each of the org's agents' enabled APIs in one read, for the agents list's marks. */
  protocolsByAgent(orgId: OrgId): Promise<Map<string, AgentApiProtocol[]>>
  /** Idempotent: an existing entry is returned unchanged, with `created: false`. */
  enable(
    agentId: AgentId,
    protocol: AgentApiProtocol,
    createdByUserId: string | null
  ): Promise<{ entry: AgentApiEntryRecord; created: boolean }>
  /** False when there was no such entry. */
  disable(agentId: AgentId, protocol: AgentApiProtocol): Promise<boolean>
}

export interface WebchatConversationRepo {
  /** Register a server-allocated conversation before its first relay dial.
   *  `binding.agentId` is the PRIMARY; `memberAgentIds` are the remaining
   *  roster picks in order (webchat-multi-agents.md §3.1 — the roster is fixed
   *  at creation). Conversation + participant rows commit atomically. */
  create(binding: WebchatConversationBinding, memberAgentIds?: AgentId[]): Promise<void>
  /** Create a single-agent conversation under a caller-derived id unless it exists, converging when two first turns race. */
  ensure(binding: WebchatConversationBinding, apiKeyId?: string): Promise<void>
  /** The name of the API key that opened each of these conversations through the agent chat API, org-fenced; console conversations are absent. */
  apiKeyNames(orgId: OrgId, conversationIds: readonly string[]): Promise<Map<string, string>>
  /** The live roster (primary first, removed members excluded); empty for an unknown or cross-org conversation, so callers fail closed. */
  participants(orgId: OrgId, conversationId: string): Promise<WebchatParticipant[]>
  /** Idempotently append a member (§3.1); a removed member is restored at the roster's end. Authorization belongs to the caller. */
  addParticipant(orgId: OrgId, conversationId: string, agentId: AgentId, addedByUserId: string): Promise<void>
  /** Whether the conversation ever lost a member, so a shrunk singleton roster is still reported explicitly. */
  hasRemovedParticipants(orgId: OrgId, conversationId: string): Promise<boolean>
  /** Soft-remove one member (webchat-multi-agents.md §3.1a); the primary and the last participant are refused. Authorization belongs to the caller. */
  removeParticipant(
    orgId: OrgId,
    conversationId: string,
    agentId: AgentId,
    removedByUserId: string
  ): Promise<'removed' | 'absent' | 'primary'>
  /** The owning console user of a conversation, for session-visibility ingest
   *  (§4.2). Scoped to a PARTICIPANT agent (any roster role); unknown and
   *  foreign bindings both return null (the caller fails closed). */
  findOwner(conversationId: string, agentId: AgentId): Promise<string | null>
  /* ^ System-tier (§3.4): fenced by the participant `agentId`, which session
   *   ingest has already bound to the reporting daemon's own agent. */
  /** Exact owner check for resume via the legacy per-agent mint path (the
   *  asserted agent must be the conversation's primary). Unknown and foreign
   *  bindings both return false. */
  owns(binding: WebchatConversationBinding): Promise<boolean>
  /** Owner check for the conversation-scoped mint path: returns the primary
   *  agent when (conversationId, orgId, userId) matches, else null. */
  ownedBy(conversationId: string, orgId: OrgId, userId: string): Promise<{ primaryAgentId: AgentId } | null>
  // The owner and participants' current sessions for resume authorization; null for unknown or foreign conversations.
  resumeBinding(conversationId: string, orgId: OrgId): Promise<WebchatResumeBinding | null>
  // Reset only the owner's canonical coordinator, comparing placement and both current-session revisions under locks.
  resetCoordinatorSession(
    input: WebchatConversationBinding & {
      expectedPlacement: PlacementRef
      expectedPlacementChangedAt: Date
      expectedSessionId: SessionId
      currentSessionRev: number
      participantSessionRev?: number
    }
  ): Promise<boolean>
  // A confirmed local cutover retires its coordinator even when placement later fails to commit.
  retireLocalCoordinators(
    orgId: OrgId,
    agentId: AgentId,
    daemonId: DaemonId,
    expectedPlacementChangedAt: Date
  ): Promise<void>
  /** Session-targeted continuation (webchat-cross-integration-continuation.md
   *  §6.2): find-or-create the caller's ONE conversation adopting
   *  `targetSessionId` — concurrent mints converge on the
   *  `(userId, targetSessionId)` unique row. Creation atomically installs the
   *  adopted session as `currentSessionId` and the single primary participant. */
  upsertSessionTargeted(
    binding: Omit<WebchatConversationBinding, 'conversationId'>,
    targetSessionId: string
  ): Promise<{ conversationId: string }>
  /** The conversation's continuation target (null for an ordinary conversation) and its owner; null for an unknown or foreign conversation. */
  target(conversationId: string): Promise<{ targetSessionId: string | null; ownerUserId: string } | null>
}

// ───────────────────────────────────────────────────────────────────────────
// Webchat MCP authority — durable delegation + invocation idempotency
// ───────────────────────────────────────────────────────────────────────────

export interface EstablishWebchatMcpDelegationInput {
  conversationId: string
  userId: string
  orgId: OrgId
  agentId: AgentId
  /** The placement the caller resolved its live authority against, re-checked under the agent row
   *  lock so a concurrent move cannot slip a delegation past the revocation that move performs. */
  expectedPlacement: PlacementRef
  now: Date
  expiresAt: Date
}

export interface WebchatMcpDelegationRecord {
  id: string
  conversationId: string
  generation: number
  userId: string
  orgId: string
  agentId: string
  createdAt: Date
  expiresAt: Date
  revokedAt: Date | null
  revokedReason: string | null
}

export interface RevokeWebchatMcpDelegationInput {
  delegationId: string
  conversationId: string
  generation: number
  userId: string
  orgId: OrgId
  agentId: AgentId
  revokedAt: Date
  reason: string
}

export interface ReapWebchatMcpDelegationsResult {
  deleted: number
  expired: number
}

export interface WebchatMcpDelegationRepo {
  /**
   * Serialize on the durable conversation owner. Reconnects reuse matching,
   * unexpired authority without extending it. An earlier requested expiry
   * atomically shortens the reused row without rotating its generation.
   * An already-expired row rotates its generation, as does a placement change,
   * which revokes the live row where it lands. A foreign/unknown conversation
   * binding or a moved placement returns null without mutating the current generation.
   */
  establish(input: EstablishWebchatMcpDelegationInput): Promise<WebchatMcpDelegationRecord | null>
  /** Conditional, generation-fenced revocation. An already-revoked exact match is idempotently true. */
  revoke(input: RevokeWebchatMcpDelegationInput): Promise<boolean>
  get(delegationId: string): Promise<WebchatMcpDelegationRecord | null>
  /** Return only a row whose generation still equals its durable conversation generation. */
  getCurrent(delegationId: string): Promise<WebchatMcpDelegationRecord | null>
  /**
   * Delete expired delegations only after their invocation ledger is empty.
   * `expired` counts deleted rows whose natural expiry transition had not yet
   * been observed, including rows marked expired during reconnect rotation.
   */
  reapExpired(expiredBefore: Date): Promise<ReapWebchatMcpDelegationsResult>
  /** Revoke live delegations of agents nothing serves any more; returns how many were revoked. */
  revokeUnplaced(now: Date): Promise<number>
}

export type WebchatMcpGrantStatus = 'pending' | 'active' | 'revoked' | 'expired'

export interface WebchatMcpAccessGrantRecord {
  id: string
  authorityId: string
  descriptorInstanceId: string
  grantRevision: number
  tokenHash: string
  status: WebchatMcpGrantStatus
  pendingExpiresAt: Date
  expiresAt: Date
  activatedAt: Date | null
  revokedAt: Date | null
  revokedReason: string | null
  createdAt: Date
}

export interface IssueWebchatMcpGrantInput {
  authorityId: string
  authorityGeneration: number
  conversationId: string
  descriptorInstanceId: string
  tokenHash: string
  now: Date
  pendingExpiresAt: Date
  expiresAt: Date
}

export interface AcceptWebchatMcpGrantInput {
  grantId: string
  authorityId: string
  authorityGeneration: number
  conversationId: string
  descriptorInstanceId: string
  grantRevision: number
  now: Date
}

export interface RenewWebchatMcpGrantInput extends AcceptWebchatMcpGrantInput {
  expiresAt: Date
}

export interface RevokeWebchatMcpGrantsInput {
  authorityId: string
  authorityGeneration: number
  conversationId: string
  now: Date
  reason: string
}

export interface WebchatMcpAccessGrantRepo {
  issue(input: IssueWebchatMcpGrantInput): Promise<WebchatMcpAccessGrantRecord | null>
  accept(input: AcceptWebchatMcpGrantInput): Promise<WebchatMcpAccessGrantRecord | null>
  renew(input: RenewWebchatMcpGrantInput): Promise<WebchatMcpAccessGrantRecord | null>
  revokeAuthority(input: RevokeWebchatMcpGrantsInput): Promise<boolean>
  getByTokenHash(tokenHash: string): Promise<WebchatMcpAccessGrantRecord | null>
}

export type WebchatMcpOperationStatus =
  'awaiting_confirmation' | 'executing' | 'completed' | 'failed' | 'ambiguous' | 'stale'

export interface WebchatMcpOperationRecord {
  id: string
  conversationId: string
  createdAuthorityGeneration: number
  sourceGrantId: string
  userId: string
  toolName: string
  canonicalArguments: unknown
  intentHash: string
  status: WebchatMcpOperationStatus
  executionAttemptId: string | null
  claimedAt: Date | null
  recoveryDeadline: Date | null
  boundedResponse: Uint8Array | null
  createdAt: Date
  confirmationExpiresAt: Date
  completedAt: Date | null
}

export interface CreateWebchatMcpOperationInput {
  conversationId: string
  grantId: string
  authorityGeneration: number
  userId: string
  jsonRpcRequestId: string
  requestHash: string
  toolName: string
  canonicalArguments: unknown
  intentHash: string
  confirmationExpiresAt: Date
  now: Date
}

export type CreateWebchatMcpOperationResult =
  | { kind: 'created' | 'replayed' | 'coalesced'; operation: WebchatMcpOperationRecord }
  | { kind: 'denied' }
  | { kind: 'conflict' }

export const WEBCHAT_MCP_OPERATION_MAX_PAYLOAD_BYTES = 64 * 1024
export const WEBCHAT_MCP_OPERATION_MAX_RESPONSE_BYTES = 256 * 1024

export interface CompleteWebchatMcpOperationInput {
  operationId: string
  executionAttemptId: string
  status: 'completed' | 'failed'
  boundedResponse: Uint8Array
  completedAt: Date
}

export interface ReapWebchatMcpOperationsResult {
  markedAmbiguous: number
  markedStale: number
  evictedResponses: number
}

export interface WebchatMcpOperationRepo {
  createOrReplay(input: CreateWebchatMcpOperationInput): Promise<CreateWebchatMcpOperationResult>
  get(operationId: string): Promise<WebchatMcpOperationRecord | null>
  listPending(conversationId: string, userId: string, now: Date): Promise<WebchatMcpOperationRecord[]>
  claimForApproval(input: {
    operationId: string
    conversationId: string
    userId: string
    executionAttemptId: string
    claimedAt: Date
    recoveryDeadline: Date
  }): Promise<WebchatMcpOperationRecord | null>
  complete(input: CompleteWebchatMcpOperationInput): Promise<boolean>
  markAmbiguous(operationId: string, executionAttemptId: string, completedAt: Date): Promise<boolean>
  deny(operationId: string, conversationId: string, userId: string, completedAt: Date): Promise<boolean>
  reap(now: Date): Promise<ReapWebchatMcpOperationsResult>
}

// ───────────────────────────────────────────────────────────────────────────
// SessionUsageRepo (C6) — per-session token accounting for the usage dashboard
// ───────────────────────────────────────────────────────────────────────────

/** The token/cost snapshot carried by a `usage/report` EVT (protocol `SessionUsage`).
 *  Read shape: `costAmount` is a number because the session views only display it. */
export interface SessionUsageCounts {
  /** Daemon timestamp of the cumulative snapshot; orders competing list/detail reads. */
  reportedAt?: string
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  thoughtTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  contextUsed?: number
  contextSize?: number
  costAmount?: number
  costCurrency?: string
}

/** What the store ACCEPTS: the same counts, with the cost already normalized to the
 *  exact decimal string by the ingress adapter. Nothing past an adapter writes money
 *  as a float, so the write path cannot reintroduce one. */
export type NormalizedUsageCounts = Omit<SessionUsageCounts, 'costAmount'> & { costAmount?: DecimalAmount }

/** Which authenticated ingress metered the session — stamped by the adapter that
 *  accepted the report, never self-reported by the payload. */
export type UsageSource = 'daemon' | 'gateway'

/** One usage report: the session's cumulative usage snapshot (latest-wins upsert). */
export interface SessionUsageInput {
  sessionId: string // ACP session id (agent-assigned; NOT a wire UUID)
  agentId: AgentId
  platform?: string | null
  channel?: string | null
  /** Model observed for this cumulative report's delta; null/absent ⇒ unknown. */
  model?: string | null
  source: UsageSource
  lastActivityAt: Date
  usage: NormalizedUsageCounts
}

/** Per-agent rollup over a time window (summed tokens/cost + session count). */
export interface AgentUsageAggregate {
  agentId: string
  sessions: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  costAmount: DecimalAmount
}

/** Per-model rollup over a time window. `null` is usage whose daemon did not
 *  report an effective model (legacy/runtime-owned default). */
export interface ModelUsageAggregate {
  model: string | null
  sessions: number
  totalTokens: number
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  cachedReadTokens: number
  cachedWriteTokens: number
  costAmount: DecimalAmount
}

/** One spend-over-time bucket: total cost of sessions whose last activity fell in
 *  `[start, start + one bucket)`. `start` is a UTC-aligned ISO instant.
 *  `byAgent`/`byModel` split the same total for the console's grouped/stacked
 *  chart (model key ''=unreported); only non-zero deltas get a key. */
export interface SpendBucket {
  start: string
  costAmount: DecimalAmount
  byAgent: Record<string, DecimalAmount>
  byModel: Record<string, DecimalAmount>
}

/** Per-ingress rollup over a window — the same shape as the agent rollup, keyed by
 *  which authenticated ingress metered the sessions instead of by agent. */
export interface SourceUsageAggregate extends Omit<AgentUsageAggregate, 'agentId'> {
  source: UsageSource
}

/** A half-open window, `[from, to)`, in UTC. Both ends are the CALLER's choice: the
 *  console turns its presets into one, and a billing period is another. */
export interface UsageWindow {
  from: Date
  to: Date
}

/** How wide a usage window may be. The series allocates one bucket per day (or per hour
 *  under two days), so an unbounded span is an unbounded allocation driven by a query
 *  string — year 0 to year 9999 is ~3.65M buckets. 400 days covers a calendar year with
 *  slack, which is what a billing period or a dashboard actually asks for; anything
 *  larger is a paging concern, not a single response. */
export const MAX_USAGE_WINDOW_DAYS = 400

/** Org-wide usage aggregate for a window: workspace totals + agent/model/source
 *  breakdowns.
 *  Every amount is an exact decimal string — the aggregate is what billing reads,
 *  so no step of the roll-up may go through a float.
 *  `costCurrency` is the single distinct currency across the window, or null when
 *  none/mixed (amounts are summed as-is).
 *  `series` is the spend-over-time chart data: cost bucketed by hour (a window of two
 *  days or less) or day, with empty buckets filled to 0 across the whole window. */
export interface UsageAggregate {
  /** The ORG's figures, whoever is reading. A total that omitted the rows a viewer may
   *  not read would be wrong in the direction that costs someone money, and the org's own
   *  spend is published to every member by the billing ledger anyway. */
  totals: { sessions: number; totalTokens: number; costAmount: DecimalAmount; costCurrency: string | null }
  agents: AgentUsageAggregate[]
  models: ModelUsageAggregate[]
  sources: SourceUsageAggregate[]
  /** What `totals` holds that the reader may not attribute, as one id-less rollup — so
   *  `Σ agents + unattributed = totals` and `Σ models + unattributed = totals`. Absent
   *  when the reader could attribute everything (which is every read with no `viewer`).
   *
   *  Withheld by EITHER predicate: a restricted agent, or another user's private session
   *  on an agent the reader can see. So it is unattributable usage, not hidden agents.
   *
   *  Aggregated independently, never `totals` minus the visible rows: a subtraction is a
   *  plug figure that would absorb any attribution bug and leave the caller adding up
   *  perfectly, where an independent sum makes the equality a checkable invariant. */
  unattributed?: Omit<AgentUsageAggregate, 'agentId'>
  /** Each agent's coordinator sessions (auto-session-mode.md §4.6), a part of its `agents` row the reader may attribute, so the console can show it. */
  coordinators: AgentUsageAggregate[]
  /** Viewer-scoped, splits and per-bucket total alike, so a bucket never hands over
   *  withheld spend resolved in time. It therefore does NOT sum to `totals` — see
   *  `unattributed`. This is a convenience boundary, NOT a security one: `from`/`to` are
   *  the caller's, so consecutive narrow windows reconstruct the residual timeline anyway. */
  series: { bucket: 'hour' | 'day'; points: SpendBucket[] }
}

/** One delivered session policy (org-session-policy.md); null limits are unbounded. */
export interface OrgSessionPolicyInput {
  revision: number
  monthlySessionLimit: number | null
  historyRetentionDays: number | null
  enforce: boolean
  /** Bytes the org's artifacts may hold across ready and pending revisions; absent or null is no limit (artifacts.md §10.2). */
  artifactBytesLimit?: number | null
  /** The feature names the org may use; absent or null leaves every feature available (org-session-policy.md, Features). */
  features?: readonly string[] | null
}

/** Sessions an org started this UTC month beside its policy, read in one statement at `asOf` (org-session-policy.md). */
export interface OrgSessionMonthUsage {
  used: number
  limit: number | null
  policyRevision: number | null
  /** Whether new sessions past `limit` are refused now: the policy enforces a limit and the install does not count only. */
  enforcing: boolean
  monthStart: Date
  resetsAt: Date
  asOf: Date
}

/** A session admission's outcome; `enforcing` is the org's enforcement read in the same transaction. */
export type OrgSessionAdmission =
  | { admitted: true; counted: boolean; enforcing: boolean }
  | { admitted: false; conflict: 'other_agent' }
  | { admitted: false; conflict: 'session_limit_reached'; limit: number; used: number; resetsAt: Date }

/** A maintenance purpose the caller verified against the agent's own configuration, which the admission may exempt from the count. */
export type OrgSessionMaintenance = 'memory-dream'

/** An agent's Google Meeting integration (google-meeting-service.md §10.2, §14); no row ⇒ the agent may not join. */
export interface AgentMeetingIntegrationRecord {
  agentId: string
  orgId: string
  joinMode: MeetingJoinMode
  noticeAcceptedAt: Date
  addedByUserId: string | null
  addedAt: Date
  updatedAt: Date
}

export interface AgentMeetingIntegrationRepo {
  get(agentId: string): Promise<AgentMeetingIntegrationRecord | null>
  /** Adds or updates the agent's integration and bumps its config revision; adding needs the notice confirmed, else `notice_required`. */
  put(
    orgId: string,
    agentId: string,
    input: { joinMode?: MeetingJoinMode; acceptNotice: boolean; userId: string | null; now: Date }
  ): Promise<{ record: AgentMeetingIntegrationRecord; created: boolean } | 'notice_required' | 'not_found'>
  /** Removes it and bumps the agent's config revision; false when the agent had none. */
  remove(orgId: string, agentId: string): Promise<boolean>
}

export interface OrgSessionPolicyRepo {
  /** Store the policy if its revision is above the stored one; returns the revision now held, or null when the org does not exist. */
  apply(orgId: string, policy: OrgSessionPolicyInput): Promise<number | null>
  /** This UTC month's session count by the database clock with the policy's limit; null when the org does not exist. */
  monthUsage(orgId: string): Promise<OrgSessionMonthUsage | null>
  /** Admit a session id for the agent's org, idempotently, exempting allowed maintenance under its daily cap and refusing past an enforced limit (org-session-policy.md, Admission). */
  admit(
    orgId: string,
    agentId: string,
    sessionId: string,
    maintenance?: OrgSessionMaintenance
  ): Promise<OrgSessionAdmission>
  /** Whether a session-level grant may name this session: the org does not enforce, or the agent's session is admitted or recorded. */
  sessionMayAct(orgId: string, agentId: string, sessionId: string): Promise<boolean>
  /** The stored history retention of each listed org that has a policy; an org without one is absent. */
  historyRetention(orgIds: readonly string[]): Promise<OrgHistoryRetentionRow[]>
  /** The org's artifact total in bytes; null without a policy or a limit (artifacts.md §10.2). */
  artifactBytesLimit(orgId: string): Promise<number | null>
  /** The feature names the org's policy includes; null without a policy or when it leaves features ungoverned. */
  features(orgId: string): Promise<readonly string[] | null>
}

/** One org's stored history retention and the policy revision it came with; null days is unlimited. */
export interface OrgHistoryRetentionRow {
  orgId: string
  revision: number
  historyRetentionDays: number | null
}

export interface SessionUsageRepo {
  /** Upsert a session's cumulative usage (idempotent on `(agentId, sessionId)`).
   *  A LATE report still writes its own timeline checkpoint idempotently, but never
   *  rolls the snapshot back to an older `lastActivityAt`. */
  record(input: SessionUsageInput): Promise<void>
  /** Read one session's latest cumulative usage snapshot. */
  get(agentId: AgentId, sessionId: string): Promise<SessionUsageCounts | null>
  // Aggregate persisted deltas for an org over [from, to); source scopes every grouping and the series.
  // Omit both viewer contexts only for authorized organization-wide attribution (owners or settlement workloads).
  // Viewer predicates scope attribution, not totals; withheld deltas form an independently summed unattributed rollup.
  // tzOffsetMin is UTC minus local, aligning series buckets to local day/hour; zero means UTC.
  aggregate(
    orgId: OrgId,
    window: UsageWindow,
    viewer?: ViewCtx,
    tzOffsetMin?: number,
    sessionViewer?: SessionFilterQuery['viewer'],
    source?: UsageSource
  ): Promise<UsageAggregate>
}

// ───────────────────────────────────────────────────────────────────────────
// LaunchRepo (C3) — launch fencing (§3.9)
// ───────────────────────────────────────────────────────────────────────────

export interface RecordLaunchInput {
  launchId: LaunchId
  agentId: AgentId
  daemonId: DaemonId
  runtime: string
  acpSessionId?: string
  activeCapabilities?: string[]
  mode?: LaunchMode
  epoch: bigint
  startedAt?: Date
  /** Web API launch provenance (session-visibility.md §4.4): the CP-minted
   *  correlation id the daemon echoes on the session's `event/session` frame,
   *  and the principal that requested the launch. Distinct from `launchId`,
   *  which is the agent-runtime fence. */
  correlationId?: string
  createdByUserId?: string
}

export interface LaunchRecord {
  id: LaunchId
  agentId: AgentId
  daemonId: DaemonId
  runtime: string
  mode: LaunchMode
  acpSessionId: string | null
  status: LaunchStatus
  launchEpoch: bigint
}

export interface LaunchRepo {
  record(input: RecordLaunchInput): Promise<LaunchRecord>
  /** The current (most recent running/launching) launch for an agent — the fence (§4.8). */
  currentLaunch(agentId: AgentId): Promise<LaunchId | undefined>
  /** The user a launch correlation belongs to (session-visibility.md §4.4);
   *  null when the correlation is unknown, so ingest fails closed. */
  ownerByCorrelationId(correlationId: string): Promise<string | null>
  markStopped(launchId: LaunchId, status: 'stopped' | 'crashed', at: Date): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// SecretLeaseRepo (C5) — lease metadata, NO plaintext (§3.10)
// ───────────────────────────────────────────────────────────────────────────

export interface CreateLeaseInput {
  leaseId: LeaseId
  daemonId: DaemonId
  scope: SecretsRequest['scope']
  ref: string
  ttlSec: number
  renewBeforeSec?: number
  issuedAt: Date
  expiresAt: Date
}

export interface LeaseRecord {
  id: LeaseId
  daemonId: DaemonId
  scopePlatform: Platform
  scopeWorkspaceId: string
  ref: string
  ttlSec: number
  renewBeforeSec: number
  status: LeaseStatus
  issuedAt: Date
  expiresAt: Date
}

export interface SecretLeaseRepo {
  create(input: CreateLeaseInput): Promise<LeaseRecord>
  /** Advance `expiresAt` on renew. */
  renew(leaseId: LeaseId, expiresAt: Date, at: Date): Promise<LeaseRecord>
  revoke(leaseId: LeaseId, reason: string): Promise<void>
  /** Active leases a daemon holds — `register/ok.leases[]` (§3.10). */
  activeForDaemon(daemonId: DaemonId): Promise<LeaseRecord[]>
  get(leaseId: LeaseId): Promise<LeaseRecord | null>
}

// ───────────────────────────────────────────────────────────────────────────
// CronRepo (C6/C3) — cron definitions (§3.11)
// ───────────────────────────────────────────────────────────────────────────

export interface UpsertCronInput {
  cronId: CronId
  orgId: OrgId
  /** The agent this cron drives — required at the API (§3.11); the column is
   *  nullable only for the agent-delete SetNull path. */
  agentId: AgentId
  /** Console display name — pure console metadata, never on the daemon wire. */
  name?: string
  schedule: CronUpsert['schedule']
  timezone: CronUpsert['timezone']
  targetPlatform?: Platform
  /** Optional output routing; absent ⇒ headless fire. */
  targetChannel?: string
  /** The agent integration whose connection posts the anchor (validated against
   *  the cron's agent at the API); absent ⇒ daemon falls back to the first. */
  targetIntegrationId?: IntegrationId
  trigger: CronUpsert['trigger']
  enabled?: boolean
  /** Its last run is the last one at or before this; absent ⇒ no end, on an edit too. */
  until?: Date
  /** Creator (WebUI user) — stamped on CREATE only; an edit through the same
   *  upsert never reassigns it. */
  createdByUserId?: string
  /** WebUI user performing THIS upsert → stamps the last-modified audit on both
   *  create and edit (absent under devAuth). */
  lastModifiedByUserId?: string
  /** An agent's save from a turn no one person is behind: clears the last editor and its runs read as no one until a person saves it. */
  readsAsNoPerson?: boolean
  /** Initial visibility + share set — written ONLY on create (a fresh cronId);
   *  the update branch never touches sharing (that goes through setSharing). */
  visibility?: ResourceVisibility
  sharedWith?: string[]
}

export interface CronRecord {
  id: CronId
  orgId: OrgId
  agentId: AgentId | null // null ⇒ orphaned by agent delete — inert, never pushed
  name: string | null // console display name; null for legacy/CLI rows
  schedule: string
  timezone: string
  targetPlatform: Platform
  targetChannel: string | null
  targetIntegrationId: IntegrationId | null // null ⇒ legacy / integration uninstalled (SetNull)
  trigger: string
  enabled: boolean
  /** Its last run is the last one at or before this; after it the cron stays, ended. Null ⇒ no end. */
  until: Date | null
  lastRunAt: Date | null
  /** Creator, joined for the console (audit); null for CLI/legacy rows. */
  createdBy: { userId: string; displayName: string | null; email: string } | null
  /** Raw immutable creator FK scalar, independent of joined `createdBy`. */
  createdByUserId: string | null
  visibility: ResourceVisibility
  sharedWith: string[] // complete app_user.id audience when visibility='restricted'
  createdAt: Date
  /** Last human edit (create/upsert); defaults to createdAt. */
  lastModifiedAt: Date
  /** WebUI user who last edited it; null ⇒ never edited by a human. */
  lastModifiedBy: { userId: string; displayName: string | null; email: string } | null
  /** The agent last saved it from a turn no one person is behind, so its runs read as no one, not as its creator. */
  readsAsNoPerson?: boolean
}

/** One daemon-reported fire of a schedule (console run history). */
export interface CronRunRecord {
  id: string
  cronId: CronId
  startedAt: Date
  status: 'running' | 'success' | 'failed' | 'skipped'
  durationMs: number | null
  sessionId: string | null // ACP session id (console deep-link)
  reason: string | null // short failure or skip text
}

/** A schedule's unbroken run of failures since its last success; skipped and still-open runs neither count nor break it. */
export interface CronFailureStreak {
  streak: number
  since: Date // the first failed run of the streak
  reason: string | null // the latest failure's reason
}

/** The payload of one `cron/report` EVT (fire/session progress when `status`
 *  is absent, completion when present). */
export interface CronReportInput {
  firedAt: Date
  status?: 'success' | 'failed' | 'skipped'
  durationMs?: number
  sessionId?: string
  reason?: string
}

export interface CronRepo {
  /** Create-or-edit by the CLIENT-MINTED `cronId`. Org-fenced inside the
   *  transaction (docs/designs/org-scoped-data-layer.md §3): an id that already
   *  exists in ANOTHER organization throws {@link CronMissing} rather than
   *  letting the update branch rewrite that row (and its `orgId`) — the one
   *  place in this port where a missing route check was a takeover, not a leak. */
  upsert(input: UpsertCronInput): Promise<CronRecord>
  /** Set the visibility + share set (the dedicated `/sharing` write path, kept
   *  separate from the content `upsert` which needs the full definition). Stamps
   *  the last-modified audit; `byUserId` is the editing WebUI principal.
   *  Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  setSharing(
    orgId: OrgId,
    cronId: CronId,
    sharing: { visibility: ResourceVisibility; sharedWith: string[] },
    byUserId?: string
  ): Promise<CronRecord>
  /** Org-fenced CAS delete; false means the agent binding, or the supplied definition, changed
   *  concurrently. `expectedDefinition` is for a retirement keyed on one specific schedule. */
  remove(
    orgId: OrgId,
    cronId: CronId,
    expectedAgentId: AgentId | null,
    expectedDefinition?: { schedule: string; timezone: string }
  ): Promise<boolean>
  /** Console list (org-wide, orphans included). Every supplied human principal
   *  is resource-filtered; undefined is reserved for unfiltered internal reads
   *  (authorization/policy.ts#visibilityWhere). */
  listForOrg(orgId: OrgId, viewer?: ViewCtx): Promise<CronRecord[]>
  /** Every cron definition owned by one agent (cold placement-move snapshot).
   *  System-tier (§3.4): agent-fenced, orchestration-only. */
  listForAgent(agentId: AgentId): Promise<CronRecord[]>
  /** Apply a daemon `cron/report`. The reporting daemon's authority is settled by the caller
   *  against the placement resolver (placement ∪ live duty holders), never by a join here.
   *  `lastRunAt` is latest-wins (re-asserts / out-of-order reports never
   *  regress it); the run row upserts on (cronId, firedAt) — the fire report
   *  opens it `running`, a progress report can attach its session, and the
   *  completion report closes it. Returns whether the report was accepted
   *  (false ⇒ unknown cron, dropped). */
  recordReport(cronId: CronId, report: CronReportInput): Promise<boolean>
  /** Run history for the console detail page, newest first. Run rows carry
   *  their own `orgId`, so the fence rides this query directly rather than only
   *  through the parent cron (§3.6). */
  listRuns(orgId: OrgId, cronId: CronId, limit?: number): Promise<CronRunRecord[]>
  /** The schedules of `orgId` whose latest closed run failed, keyed by cron id; `cronIds` narrows the read. */
  failureStreaks(orgId: OrgId, cronIds?: readonly CronId[]): Promise<Map<string, CronFailureStreak>>
  /** Reconcile orphaned runs: close every row still `running` whose `startedAt`
   *  is before `staleBefore` to `failed` with a marker reason (its completion
   *  report was lost — daemon offline / drained at turn end). Non-destructive: a
   *  late completion report still overwrites the outcome (the run-row upsert is
   *  last-writer-wins). Returns the number of rows reaped. Org-wide (a global
   *  maintenance sweep, not scoped to one daemon). System-tier by construction. */
  reapStaleRuns(staleBefore: Date): Promise<number>
  /** The cron set THIS daemon should run — crons of agents placed on it
   *  (`register/ok.crons[]`, same scope rule as integrations §3.11).
   *  System-tier: daemon-fenced. */
  listForDaemon(daemonId: DaemonId): Promise<CronRecord[]>
  /** The crons of these agents — the duty half of the reconcile roster, whose
   *  agents are named by the ledger, not by placement. */
  listForAgents(agentIds: readonly string[]): Promise<CronRecord[]>
  /** Org-fenced point read (§3): a cross-org id reads as absent, exactly like a
   *  missing row. Also the `cron/report` fence's read — it needs the cron's OWNING AGENT before
   *  it can ask the resolver who serves it, fenced on the frame's org like every WS read. */
  get(orgId: OrgId, cronId: CronId): Promise<CronRecord | null>
  /** Org-fenced batch read; absent ids are missing from the result. */
  getMany(orgId: OrgId, cronIds: readonly string[]): Promise<CronRecord[]>
}

// ───────────────────────────────────────────────────────────────────────────
// HookRepo — inbound-webhook triggers (webhook-triggers-and-github-events.md)
//   Definitions + run metadata only. The relay is the ingress: the CP compiles
//   HookDef rows into rc/hook-assign rules; event payloads never land here.
// ───────────────────────────────────────────────────────────────────────────

/** Every wire hook kind is a stored one; the database spells `azure-devops` as Prisma's `azure_devops` (persistence/hook-kind.ts). */
export type HookKind = WireHookKind
export type HookSessionMode = 'perDelivery' | 'perThread' | 'perSubject' | 'shared'
export type GithubCommentFamily = 'issues' | 'pull_request'
/** The stored comment-family vocabulary across code hosts; rows carry one host's subset. */
export type HookCommentFamily = GithubCommentFamily | 'merge_request'
export type HookReviewPolicy = 'off' | 'comment' | 'request_changes' | 'full'
export type HookReportingMode = 'off' | 'check' | 'status'
export type HookGateMode = 'informational' | 'required'
export type HookProjectionIntent = 'none' | 'revision_event' | 'review_action_only' | 'review_optional'
export type HookReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE'
export type HookReviewVerdict = 'pass' | 'fail' | 'neutral'

export interface UpsertHookInput {
  hookId: HookId
  /** Present on update: the owner observed by the route. Repository mutation
   *  becomes update-only and cannot recreate a hook deleted with that agent. */
  expectedAgentId?: AgentId
  orgId: OrgId
  /** The agent this hook fires — required at the API; the column stays nullable
   *  only to tolerate legacy inert rows. Agent deletes cascade hooks. */
  agentId: AgentId
  kind: HookKind
  name: string
  sessionMode: HookSessionMode
  enabled?: boolean
  /** Webhook kind: owner-authored instructions; null clears, absent preserves the stored value. */
  instructions?: string | null
  /** REQUIRED for kind=gitlab and kind=gitea: the instance `repoId` names, joining
   *  the host's axis fence inside the insert transaction. Omitting it on such a hook
   *  is refused, because a disabled hook takes no binding lease of any kind. */
  axisBaseUrl?: string
  /** Generic-endpoint routing key — minted server-side on CREATE, immutable
   *  after (the capability URL must survive edits). */
  urlToken?: string
  // ── kind=github (P2) — resolved server-side from repoFullName at create/update ──
  /** GitHub numeric repo id — the relay match key (rename-immune, decision 6). */
  repoId?: bigint
  repoFullName?: string
  /** An installation row's App installation and its account login; never with repoId. */
  installationId?: bigint
  installationAccount?: string
  /** The one subject family this row covers; absent on update leaves it as it is
   *  (immutable), and absent on a create leaves a legacy family-less row. */
  family?: string
  events?: string[]
  /** Scopes GitHub's shared issue_comment subscription to this row's family. */
  commentFamilies?: HookCommentFamily[]
  labelFilter?: string[]
  skipDrafts?: boolean
  mentionOnly?: boolean
  reviewPolicy?: HookReviewPolicy
  reportingMode?: HookReportingMode
  gateMode?: HookGateMode
  requiredAcknowledgedAt?: Date | null
  requiredAcknowledgedByUserId?: string | null
  requiredAcknowledgedConfigRevision?: bigint | null
  targetPlatform?: Platform
  /** Optional output anchoring; absent ⇒ headless fire. */
  targetChannel?: string
  targetIntegrationId?: IntegrationId
  createdByUserId?: string
  lastModifiedByUserId?: string
}

export interface HookRecord {
  id: HookId
  orgId: OrgId
  agentId: AgentId | null // null ⇒ legacy inert row — never compiled
  kind: HookKind
  name: string
  enabled: boolean
  sessionMode: HookSessionMode
  urlToken: string | null // webhook kind only; capability URL — surfaced to canEdit only
  instructions?: string | null // webhook kind only; put ahead of each fenced delivery payload
  /** Whether a signing secret exists (the secret itself NEVER rides a record). */
  hmacConfigured: boolean
  // ── kind=github (P2) ──
  repoId: bigint | null
  repoFullName: string | null
  /** An installation row watches every repository of this App installation instead of one repository. */
  installationId?: bigint | null
  installationAccount?: string | null
  /** Immutable relay session namespace. Existing rows retain their historical
   * owner/repo prefix; new rows use the numeric repository identity. */
  githubSessionKey?: string | null
  /** The one subject family this row covers; null for webhook kind and for a
   *  legacy row the family split could not place. */
  family: string | null
  events: string[]
  /** Empty = legacy repo-wide comments; non-empty scopes comments to these subjects. */
  commentFamilies: HookCommentFamily[]
  labelFilter: string[]
  /** GitHub pull-request rows: draft revisions do not fire, and leaving draft reviews the head. */
  skipDrafts: boolean
  mentionOnly: boolean
  configRevision: bigint
  dispatchRevision: bigint
  /** Review lifecycle/binding generation; never reusable across disable,
   * retarget, reassignment, or reporting-mode transitions. */
  projectionEpoch: bigint
  reviewPolicy: HookReviewPolicy
  reportingMode: HookReportingMode
  gateMode: HookGateMode
  requiredAcknowledgedAt: Date | null
  requiredAcknowledgedByUserId: string | null
  requiredAcknowledgedConfigRevision: bigint | null
  // ── output anchoring ──
  targetPlatform: Platform
  targetChannel: string | null
  targetIntegrationId: IntegrationId | null
  lastFiredAt: Date | null // advisory; bumped on rc/run-report
  /** Why the Control Plane paused this hook after its runs kept failing; set, the rule stays out of the relay pool. */
  pausedReason?: string | null
  pausedAt?: Date | null
  /** The last resume; runs started and deliveries made before it are not held against the hook. */
  resumedAt?: Date | null
  createdBy: { userId: string; displayName: string | null; email: string } | null
  createdByUserId: string | null
  createdAt: Date
  lastModifiedAt: Date
  lastModifiedBy: { userId: string; displayName: string | null; email: string } | null
}

/** The run streak that pauses a hook: `threshold` failures in a row with one reason, the first started by `startedBy`. */
export interface HookPauseStreak {
  reason: string
  threshold: number
  startedBy: Date
}

/** One delivery's run row (console run history; metadata only, never payloads). */
export interface HookRunRecord {
  id: string
  hookId: HookId
  /** Organization captured with the accepted delivery. */
  orgId: OrgId
  deliveryKey: string
  event: string | null
  agentId: AgentId | null
  configRevision: bigint | null
  dispatchRevision: bigint | null
  /** CP-owned review lifecycle/binding epoch captured with the accepted run. */
  projectionEpoch: bigint | null
  dispatchDaemonId: DaemonId | null
  reviewPolicySnapshot: HookReviewPolicy | null
  reportingModeSnapshot: HookReportingMode | null
  gateModeSnapshot: HookGateMode | null
  projectionIntent: HookProjectionIntent | null
  repoId: bigint | null
  repoFullName: string | null
  sourceInstallationId: bigint | null
  subjectKind: string | null
  pullNumber: number | null
  headSha: string | null
  baseSha: string | null
  reportSha: string | null
  isDraft: boolean | null
  baseChanged: boolean | null
  startedAt: Date
  preparingAt: Date | null
  turnStartedAt: Date | null
  /** When the Agent declared it is starting the review a mention offered; from then the Check follows this run like a generation. */
  reviewDeclaredAt: Date | null
  completedAt: Date | null
  orphanedAt: Date | null
  projectionId: string | null
  projectionGeneration: bigint | null
  reviewAttemptId: string | null
  reviewAttemptState: string | null
  reviewErrorCode: string | null
  reviewId: string | null
  reviewEvent: HookReviewEvent | null
  verdict: HookReviewVerdict | null
  reviewCommitId: string | null
  publishedCommentKind: GithubPublishedComment['kind'] | null
  publishedCommentId: string | null
  status: 'running' | 'success' | 'failed'
  durationMs: number | null
  sessionId: string | null
  reason: string | null
  /** Where the turn ran in the hook's target (#3674); null until reported. */
  anchorChannel: string | null
  anchorThread: string | null
  redeliveryAttempts: number
  redeliveryLastRequestedAt: Date | null
  redeliveryNextAttemptAt: Date | null
}

/** The relay's delivery-stage verdict (`rc/run-report`): `accepted` opens the
 *  row `running`, `failed` records a failed row outright. */
export interface HookDeliveryInput {
  deliveryKey: string
  firedAt: Date
  event?: string
  status: 'accepted' | 'failed'
  reason?: string
  /** Exact accepted dispatch snapshot. All fields are optional only for rolling
   *  compatibility; a row lacking the full tuple cannot authorize R1/R2a. */
  agentId?: AgentId
  configRevision?: bigint
  dispatchRevision?: bigint
  dispatchDaemonId?: DaemonId
  reviewPolicySnapshot?: HookReviewPolicy
  reportingModeSnapshot?: HookReportingMode
  gateModeSnapshot?: HookGateMode
  projectionIntent?: HookProjectionIntent
  repoId?: bigint
  repoFullName?: string
  sourceInstallationId?: bigint
  subjectKind?: string
  pullNumber?: number
  headSha?: string
  baseSha?: string
  reportSha?: string
  isDraft?: boolean
  baseChanged?: boolean
}

export interface HookDeliveryRecordResult {
  accepted: boolean
  /** True only when this delivery key created its HookRun. Reopened or
   * idempotently repeated deliveries must not refresh mutable source facts. */
  newlyObserved: boolean
}

export interface GithubRepoFullNameRefreshResult {
  hooks: HookRecord[]
  /** App-backed workspaces whose persisted clone URL changed. */
  agentIds: AgentId[]
}

/** The active daemon began preparing an accepted GitHub review. */
export interface HookPreparingInput {
  deliveryKey: string
  agentId: AgentId
  configRevision: bigint
  dispatchRevision: bigint
  dispatchDaemonId: DaemonId
  at: Date
}

/** The Agent declared, inside a started mention turn, that it is reviewing. */
export interface HookReviewDeclaredInput {
  deliveryKey: string
  agentId: AgentId
  configRevision: bigint
  dispatchRevision: bigint
  dispatchDaemonId: DaemonId
  at: Date
}

/** Metadata barrier emitted immediately before the accepted turn is prompted. */
export interface HookStartInput {
  deliveryKey: string
  agentId: AgentId
  sessionId?: string
  configRevision: bigint
  dispatchRevision: bigint
  dispatchDaemonId: DaemonId
  /** Present on current daemons. Required when this start must recover a
   * claimed delivery whose Relay accepted report was lost. */
  reviewPolicySnapshot?: HookReviewPolicy
  reportingModeSnapshot?: HookReportingMode
  gateModeSnapshot?: HookGateMode
  startedAt: Date
  projectionIntent?: HookProjectionIntent
  repoId?: bigint
  repoFullName?: string
  sourceInstallationId?: bigint
  subjectKind?: string
  pullNumber?: number
  headSha?: string
  baseSha?: string
  reportSha?: string
  isDraft?: boolean
  baseChanged?: boolean
}

export interface HookReviewAttemptInput {
  deliveryKey: string
  attemptId: string
  agentId: AgentId
  configRevision: bigint
  dispatchRevision: bigint
  dispatchDaemonId: DaemonId
  requestedEvent: HookReviewEvent
  requestedVerdict: HookReviewVerdict
}

export type HookReviewAttemptResult = 'reserved' | 'idempotent' | 'rejected'

export interface HookReviewResultInput {
  deliveryKey: string
  attemptId: string
  /** `released` is safe only when the daemon proved no GitHub mutation occurred;
   *  `blocked` keeps an ambiguous durable reservation pinned. */
  state: 'submitted' | 'released' | 'blocked'
  code?: string
  reviewId?: string
  event?: HookReviewEvent
  verdict?: HookReviewVerdict
  commitId?: string
}

/** The daemon's completion report (`hook/report` EVT) closing the row. */
export interface HookReportInput {
  deliveryKey: string
  event?: string
  status: 'success' | 'failed'
  durationMs?: number
  sessionId?: string
  reason?: string
  agentId?: AgentId
  configRevision?: bigint
  dispatchRevision?: bigint
  dispatchDaemonId?: DaemonId
  reviewPolicySnapshot?: HookReviewPolicy
  reportingModeSnapshot?: HookReportingMode
  gateModeSnapshot?: HookGateMode
  projectionIntent?: HookProjectionIntent
  repoId?: bigint
  repoFullName?: string
  sourceInstallationId?: bigint
  subjectKind?: string
  pullNumber?: number
  headSha?: string
  baseSha?: string
  reportSha?: string
  isDraft?: boolean
  baseChanged?: boolean
  reviewAttemptId?: string
  reviewAttemptState?: 'submitted' | 'released' | 'blocked'
  reviewErrorCode?: string
  reviewId?: string
  reviewEvent?: HookReviewEvent
  verdict?: HookReviewVerdict
  reviewCommitId?: string
  publishedComment?: GithubPublishedComment
  /** The target thread the turn ran in (#3674), read back by the webhook caller. */
  anchor?: { channel: string; thread: string }
  /** Optional reporter convergence folded into the same transaction as the
   *  terminal HookRun update; applied only through the bound generation CAS. */
  projectionDesiredState?: string
  projectionNextAttemptAt?: Date
}

export interface HookReviewProjectionRecord {
  id: string
  hookId: HookId
  orgId: OrgId
  agentId: AgentId
  /** Stable agent slug snapshotted for owner-independent Check cleanup. */
  agentName: string | null
  lastResolvedInstallationId: bigint | null
  repoId: bigint
  repoFullName: string
  /** Source PR head revision used only for live commit -> PR association. */
  headSha: string
  /** Check target revision (may be a PR test-merge SHA in later phases). */
  reportSha: string
  /** Hook review lifecycle/binding epoch; part of the durable natural key. */
  projectionEpoch: bigint
  generation: bigint
  currentHookRunId: string | null
  externalId: string
  checkRunId: string | null
  mode: HookReportingMode
  gateMode: HookGateMode
  desiredState: string
  observedState: string | null
  sealedThrough: bigint
  /** Generation for which commit -> current PR association was last read from
   * GitHub. A value different from `generation` must be re-evaluated before a
   * terminal Check mutation. */
  subjectSyncGeneration: bigint
  /** Normalized fail-closed reason for the synchronized generation. Raw
   * GitHub response text is never persisted. */
  subjectSyncErrorCode: string | null
  leaseOwner: string | null
  leaseUntil: Date | null
  nextAttemptAt: Date | null
  attempts: number
  lastErrorCode: string | null
  pendingIntent: unknown | null
  writeMarker: string | null
  writePhase: string | null
  writeStartedAt: Date | null
  tombstonedAt: Date | null
  updatedAt: Date
}

export interface HookReviewSubjectRecord {
  projectionId: string
  pullNumber: number
  headSha: string
  baseSha: string | null
  isOpen: boolean
  updatedAt: Date
}

export interface UpsertHookReviewProjectionInput {
  hookId: HookId
  orgId: OrgId
  agentId: AgentId
  /** Stable agent slug copied into the durable projection. */
  agentName: string
  repoId: bigint
  repoFullName: string
  headSha: string
  reportSha: string
  projectionEpoch: bigint
  mode: HookReportingMode
  gateMode: HookGateMode
  desiredState: string
  currentHookRunId?: string
  nextAttemptAt: Date
  pendingIntent?: unknown
}

export interface ProjectionWriteResultInput {
  projectionId: string
  generation: bigint
  leaseOwner: string
  writeMarker: string
  observedState: string
  checkRunId?: string
  lastResolvedInstallationId?: bigint
  /** A terminal association failure is intentionally projected as a
   * non-passing Check while the canonical desired intent remains unchanged. */
  settledErrorCode?: string
  /** Worker clock used to keep a changed desired state / pending intent due
   *  after reconciling the older external write. */
  recheckAt?: Date
}

export interface HookRepo {
  /** Create-or-edit. `hookId` is minted server-side on create, so the update
   *  branch is only ever reached with an id the route already resolved — but the
   *  fence is structural anyway (docs/designs/org-scoped-data-layer.md §3): an id
   *  that exists in ANOTHER organization throws {@link HookMissing} inside the
   *  same transaction rather than letting the update rewrite that row's `orgId`. */
  upsert(input: UpsertHookInput): Promise<HookRecord>
  /** Org-fenced: a cross-org id throws the same missing-row error as an absent
   *  one. `expectedAgentId` is the independent owner CAS (a rebind loser), kept. */
  remove(orgId: OrgId, hookId: HookId, expectedAgentId?: AgentId): Promise<void>
  /** Org-fenced point read (§3): a cross-org id reads as absent, exactly like a
   *  missing row. The only hook read the HTTP/MCP surface may use. */
  get(orgId: OrgId, hookId: HookId): Promise<HookRecord | null>
  /** Tenancy-UNSCOPED read for internal trust domains — the GitHub review broker
   *  and rerequest machinery resolving the hook behind a run/projection row, and
   *  WS handlers resolving the hook a reporting daemon named. Never call this
   *  from the HTTP surface; lint enforces it (§6). */
  getUnscoped(hookId: HookId): Promise<HookRecord | null>
  /** Org-fenced batch read: ids outside `orgId` are simply absent from the
   *  result, exactly like unknown ids. */
  getMany(orgId: OrgId, hookIds: HookId[]): Promise<HookRecord[]>
  /** Tenancy-UNSCOPED batch read for the GitHub machinery: the comment-authorization
   *  fences and the rerequest resolver address hooks by ids carried on durable
   *  run/projection rows, which already fix the organization. Never call this
   *  from the HTTP surface; lint enforces it (§6). */
  getManyUnscoped(hookIds: HookId[]): Promise<HookRecord[]>
  /** Every enabled hook, all orgs — the relay-register full-replay source.
   *  System-tier: the relay pool is deployment-level infrastructure. */
  listEnabled(): Promise<HookRecord[]>
  /** Pause an enabled, unpaused hook when its closed runs since the last other outcome are `streak`; the paused record, else null. */
  pauseOnFailureStreak(hookId: HookId, streak: HookPauseStreak, at: Date): Promise<HookRecord | null>
  /** Replace a paused hook's reason while it is still `from`, for a cause learned after the pause; the record, else null. */
  repausedAs(hookId: HookId, from: string, to: string): Promise<HookRecord | null>
  /** Org-fenced: clear a hook's pause (only one for `reason`, when given); the record if it was paused, else null. */
  resume(
    orgId: OrgId,
    hookId: HookId,
    at: Date,
    opts?: { userId?: string; reason?: string }
  ): Promise<HookRecord | null>
  /** Every hook paused for one of `reasons`, all orgs — the auto-resume sweep's source. */
  listPaused(reasons: readonly string[]): Promise<HookRecord[]>
  /** A hook is subordinate to one agent and is only ever listed under it (the
   *  console detail page); access is gated by the AGENT's visibility, so no
   *  viewer-filter here. Also the re-compile source on a placement change.
   *  System-tier (§3.4): agent-fenced, and HTTP callers reach it only with an
   *  agent id resolved through the org-fenced `AgentRepo.get`. */
  listForAgent(agentId: AgentId): Promise<HookRecord[]>
  /** Distinct kinds of ENABLED hooks per agent, org-wide in one query — feeds
   *  the agents-list read model (each agent's own row; no org hook list). */
  kindsByAgent(orgId: OrgId): Promise<Map<string, HookRecord['kind'][]>>
  /** All of one org's hooks of one kind (enabled or not) — the doorbell-driven
   *  github recompile source: broadcast() converges each to assign-or-remove. */
  listForOrgKind(orgId: OrgId, kind: HookKind): Promise<HookRecord[]>
  /** Compact classifier input for historical session filtering. */
  /** Empty for a wire kind no row can store. */
  listIdsForOrgKind(orgId: OrgId, kind: WireHookKind): Promise<HookId[]>
  /** Apply a relay `rc/run-report`. Upsert on (hookId, deliveryKey): a duplicate
   *  report (redelivery, reconcile re-post) lands on the existing row and never
   *  resets it. Bumps `lastFiredAt` latest-wins. Unknown hookId ⇒ false (drop). */
  recordDelivery(hookId: HookId, input: HookDeliveryInput): Promise<boolean>
  /** Detailed variant used by source-fact convergence, which must distinguish a
   * newly observed delivery from an accepted reopening of an existing run. */
  recordDeliveryResult(hookId: HookId, input: HookDeliveryInput): Promise<HookDeliveryRecordResult>
  /** Refresh mutable GitHub endpoint/display names after a newly observed,
   * accepted delivery, but only while it remains the org/repo's newest
   * observation. Returns changed hooks for relay convergence, plus every agent whose
   * spec the rename edited — App-backed workspaces and additional-repository grant
   * owners alike — for daemon config convergence. */
  refreshGithubRepoFullName(
    sourceHookId: HookId,
    repoId: bigint,
    repoFullName: string,
    observedAt: Date
  ): Promise<GithubRepoFullNameRefreshResult>
  /** System-tier: the run row behind a relay/daemon report or a durable
   *  projection, always reached from system state that already fixes the org. */
  getRun(hookId: HookId, deliveryKey: string): Promise<HookRunRecord | null>
  /** Direct lookup for projection-owned metadata such as the terminal session deep link. */
  getRunById(runId: string): Promise<HookRunRecord | null>
  /** Org-fenced: the pull-request run owning one session, for the console's PR panel. */
  latestPullRequestRunForSession(orgId: OrgId, sessionId: string): Promise<HookRunRecord | null>
  /** The run holding this hook's review verdict on one PR revision under its CURRENT repository binding and
   *  projection epoch: its latest generation, or a later conversation turn whose submitted pass/fail amended it.
   *  Null when nothing was reviewed there; a verdict sealed under an earlier binding or epoch never qualifies. */
  latestReviewVerdictRun(
    hookId: HookId,
    scope: { repoId: bigint; projectionEpoch: bigint; pullNumber: number; reportSha: string }
  ): Promise<HookRunRecord | null>
  /** Latest current revisions whose durable Check projection is absent or
   * stale. Used by the periodic R2a crash-repair loop. */
  listRunsNeedingReviewProjection(limit?: number): Promise<HookRunRecord[]>
  recordPreparing(hookId: HookId, reportingDaemonId: DaemonId, input: HookPreparingInput): Promise<boolean>
  /** Action/start authority uses the persisted accepted tuple, not current placement. */
  recordStart(hookId: HookId, reportingDaemonId: DaemonId, input: HookStartInput): Promise<boolean>
  /** Stamp a started `review_optional` run as a declared review; idempotent, refused once the run holds a review attempt. */
  recordReviewDeclared(hookId: HookId, reportingDaemonId: DaemonId, input: HookReviewDeclaredInput): Promise<boolean>
  reserveReviewAttempt(
    hookId: HookId,
    reportingDaemonId: DaemonId,
    input: HookReviewAttemptInput
  ): Promise<HookReviewAttemptResult>
  recordReviewResult(hookId: HookId, reportingDaemonId: DaemonId, input: HookReviewResultInput): Promise<boolean>
  /** Apply a daemon `hook/report` completion. Scoped: the REPORTING daemon must be the run's
   *  accepted dispatch target or serve its agent now. Last-writer-wins; a completion with
   *  no prior delivery row (rc/run-report lost) still creates one, with
   *  `startedAt` estimated as `at − durationMs`. Returns acceptance. */
  recordReport(hookId: HookId, reportingDaemonId: DaemonId, input: HookReportInput, at: Date): Promise<boolean>
  /** Run history for the console detail page, newest first. Run rows carry their
   *  own `orgId`, so the fence rides this query directly rather than only through
   *  the parent hook (§3.6). */
  listRuns(orgId: OrgId, hookId: HookId, limit?: number): Promise<HookRunRecord[]>
  /** Which of `deliveryKeys` already have a run row (any hook) — the redelivery
   *  reconciler's "did this GUID land at all" probe. */
  existingDeliveryKeys(deliveryKeys: string[]): Promise<Set<string>>
  /** Atomically reserve one GitHub redelivery when a metadata-only
   * `review_request_required` fan-out landed for only a strict subset of the
   * hooks that matched the delivery. The one-shot claim is safe because no
   * original agent turn existed and duplicate rows are idempotent. */
  claimReviewRequestRequiredFanoutRedelivery(
    deliveryKey: string,
    expectedHookIds: readonly HookId[],
    requestedAt: Date
  ): Promise<boolean>
  /** Atomically reserve the single safe durable GitHub redelivery for every
   * due delivery-stage row sharing `deliveryKey`. Returns false after the first
   * external claim or for nonretryable/effectful rows. */
  claimRetryableDeliveryRedelivery(
    deliveryKey: string,
    expectedHookIds: readonly HookId[],
    requestedAt: Date,
    backoffMs: readonly number[]
  ): Promise<boolean>
  /** Retire retry gates that exhausted their durable budget or aged beyond the
   * GitHub delivery lookup horizon, independent of whether the GUID remains in
   * the current API page. Cleared rows are terminal and cannot be reopened. */
  settleRetryableDeliveryRedeliveries(requestedAt: Date, expiredBefore: Date, maxAttempts: number): Promise<number>
  /** Durably reserve one redelivery of a GUID that landed no run; false once it already had `maxAttempts`. */
  claimMissingDeliveryRedelivery(deliveryKey: string, requestedAt: Date, maxAttempts: number): Promise<boolean>
  /** Forget no-run redelivery counts last requested before the cutoff. */
  pruneMissingDeliveryRedeliveries(requestedBefore: Date): Promise<number>
  /** Close `running` rows older than `staleBefore` to failed(orphaned) — the
   *  HookRunReaper sweep; a late completion still overwrites (see CronRepo). */
  reapStaleRuns(staleBefore: Date): Promise<number>
  /** Durable projection/outbox operations (R2a). */
  upsertReviewProjection(input: UpsertHookReviewProjectionInput): Promise<HookReviewProjectionRecord>
  bindRunProjection(hookId: HookId, deliveryKey: string, projectionId: string, generation: bigint): Promise<boolean>
  setProjectionDesired(
    projectionId: string,
    generation: bigint,
    desiredState: string,
    nextAttemptAt: Date,
    currentHookRunId?: string
  ): Promise<boolean>
  upsertReviewSubject(input: Omit<HookReviewSubjectRecord, 'updatedAt'>): Promise<void>
  /** Atomically replace the complete live set of open PR subjects (closing
   * stale rows) and mark the association result for one projection generation.
   * `subjects: null` records an incomplete pagination result without treating
   * the partial page set as authoritative. */
  synchronizeReviewSubjects(
    projectionId: string,
    generation: bigint,
    subjects: readonly Omit<HookReviewSubjectRecord, 'projectionId' | 'updatedAt' | 'isOpen'>[] | null,
    errorCode: string | null
  ): Promise<boolean>
  listReviewSubjects(projectionId: string): Promise<HookReviewSubjectRecord[]>
  getReviewProjection(projectionId: string): Promise<HookReviewProjectionRecord | null>
  findReviewProjectionByExternalId(externalId: string): Promise<HookReviewProjectionRecord | null>
  /** Reverse-map a GitHub `check_run.rerequested` action to the projection this
   *  App created. The remote id is opaque and stored as text. */
  findReviewProjectionByCheckRunId(checkRunId: string): Promise<HookReviewProjectionRecord | null>
  /** Infer the current Check Runs covered by an App-owned suite rerequest. GitHub
   * groups one App's runs by repository revision; installation identity prevents
   * an old or replacement App installation from crossing that boundary. */
  listReviewProjectionsForSuiteRerequest(
    repoId: bigint,
    headSha: string,
    installationId: bigint
  ): Promise<HookReviewProjectionRecord[]>
  /** Latest external-PR run per hook/PR, preserving shared-head ambiguity. */
  listReviewRequestRequiredRuns(repoId: bigint, headSha: string, pullNumber?: number): Promise<HookRunRecord[]>
  listReviewProjectionsForAgentRepo(agentId: AgentId, repoId: bigint): Promise<HookReviewProjectionRecord[]>
  wakeReviewProjectionsForInstallation(installationId: bigint, at: Date): Promise<number>
  wakeReviewProjectionsForOrg(orgId: OrgId, at: Date): Promise<number>
  refreshReviewProjectionTarget(
    projectionId: string,
    generation: bigint,
    repoFullName: string,
    installationId: bigint
  ): Promise<boolean>
  claimDueReviewProjections(
    leaseOwner: string,
    now: Date,
    leaseUntil: Date,
    limit?: number
  ): Promise<HookReviewProjectionRecord[]>
  beginProjectionWrite(
    projectionId: string,
    generation: bigint,
    leaseOwner: string,
    writeMarker: string,
    writePhase: string,
    startedAt: Date
  ): Promise<boolean>
  completeProjectionWrite(input: ProjectionWriteResultInput): Promise<boolean>
  /** Fold a durable pending intent after the previous external write has been
   *  reconciled and its mutex cleared. */
  advancePendingReviewProjection(
    projectionId: string,
    generation: bigint,
    fallbackNextAttemptAt: Date
  ): Promise<HookReviewProjectionRecord | null>
  retryProjectionWrite(
    projectionId: string,
    generation: bigint,
    leaseOwner: string,
    nextAttemptAt: Date,
    errorCode: string,
    keepWriteMutex?: boolean
  ): Promise<boolean>
  blockProjection(
    projectionId: string,
    generation: bigint,
    errorCode: string,
    keepWriteMutex?: boolean
  ): Promise<boolean>
  /** Release a projection that has nothing left to publish, clearing its due time so the
   *  bounded claim stops returning it. Any later work re-arms `nextAttemptAt`. */
  settleReviewProjection(projectionId: string, generation: bigint, leaseOwner: string): Promise<boolean>
  /** Permanently tombstone every durable Check owned by one agent/repository
   * grant before that grant is revoked. The reporter may subsequently use only
   * its cleanup capability; delayed HookRun repair must never revive the row. */
  tombstoneReviewProjectionsForAgentRepo(
    agentId: AgentId,
    repoId: bigint,
    at: Date,
    desiredState: string
  ): Promise<number>
  tombstoneReviewProjections(hookIds: HookId[], at: Date, desiredState: string): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// CodeHostRunProjectionRepo — the provider-neutral informational run projection
// (gitlab-com-integration.md §16). One row per (hook, project, MR IID, head
// SHA, projection epoch). It ports the GitHub Checks writer's generation,
// lease, pending-intent, write-marker, tombstone, and out-of-order rules, but
// inverts the writer: the OWNING DAEMON is the only provider writer, so
// `leaseOwner` is a daemon id and an offline one leaves the row pending.
// ───────────────────────────────────────────────────────────────────────────

export interface CodeHostRunProjectionRecord {
  id: string
  provider: string
  hookId: HookId
  orgId: OrgId
  agentId: AgentId
  agentName: string | null
  projectId: bigint
  projectPath: string
  mergeRequestIid: number
  headSha: string
  projectionEpoch: bigint
  generation: bigint
  /** (hookId, deliveryKey) is the hook-run identity, so the delivery key IS the owning run. */
  currentDeliveryKey: string | null
  currentRunAt: Date | null
  /** Hidden stable marker the daemon reconciles its note by; stable across generations. */
  externalId: string
  noteId: string | null
  desiredState: CodeHostNoteState
  observedState: CodeHostNoteState | null
  reason: string | null
  /** Terminal-authority watermark, separate from `generation`: it orders AUTHORITY, not writes. */
  sealedThrough: bigint
  queuedAt: Date | null
  startedAt: Date | null
  completedAt: Date | null
  sessionId: string | null
  credentialEpoch: bigint
  configRevision: bigint | null
  dispatchRevision: bigint | null
  dispatchDaemonId: string | null
  reviewPolicySnapshot: HookReviewPolicy | null
  reportingModeSnapshot: HookReportingMode | null
  gateModeSnapshot: HookGateMode | null
  /** The daemon that currently holds the write, not a Control-Plane worker. */
  leaseOwner: string | null
  leaseUntil: Date | null
  nextAttemptAt: Date | null
  attempts: number
  lastErrorCode: string | null
  pendingIntent: unknown | null
  writeMarker: string | null
  writePhase: string | null
  writeStartedAt: Date | null
  tombstonedAt: Date | null
  updatedAt: Date
}

export interface UpsertCodeHostRunProjectionInput {
  provider: string
  hookId: HookId
  orgId: OrgId
  agentId: AgentId
  agentName: string
  projectId: bigint
  projectPath: string
  mergeRequestIid: number
  headSha: string
  projectionEpoch: bigint
  desiredState: CodeHostNoteState
  reason?: string
  currentDeliveryKey: string
  /** Relay ingest / report time of this edge — the total order an older edge loses against. */
  currentRunAt: Date
  sessionId?: string
  credentialEpoch?: bigint
  configRevision?: bigint
  dispatchRevision?: bigint
  dispatchDaemonId?: string
  reviewPolicySnapshot?: HookReviewPolicy
  reportingModeSnapshot?: HookReportingMode
  gateModeSnapshot?: HookGateMode
  queuedAt?: Date
  startedAt?: Date
  completedAt?: Date
  nextAttemptAt: Date
}

export interface CodeHostProjectionWriteResultInput {
  projectionId: string
  generation: bigint
  leaseOwner: string
  writeMarker: string
  observedState: CodeHostNoteState
  noteId?: string
  settledErrorCode?: string
  /** Keeps a changed desired state due after the older write reconciled. */
  recheckAt?: Date
}

export interface CodeHostRunProjectionRepo {
  /** Record or advance the desired generation for one natural key. A tombstoned row is never
   *  revived, an older run never takes the row from a newer one, and an edge that lands while a
   *  provider mutation is in flight is parked as `pendingIntent` instead of moving the generation.
   *  Null ⇒ the owner is retired: creation is refused under the owner-lifecycle fence. */
  upsert(input: UpsertCodeHostRunProjectionInput): Promise<CodeHostRunProjectionRecord | null>
  /** Move the desired state within one generation. A non-terminal edge loses to `sealedThrough`; a superseded row never revives. */
  setDesired(
    projectionId: string,
    generation: bigint,
    desiredState: CodeHostNoteState,
    nextAttemptAt: Date,
    reason?: string
  ): Promise<boolean>
  /** A newer head preempts older generations on the subject (§16); with `acceptedAt`, ranked by run acceptance (`queuedAt`), own rows included. */
  supersede(
    hookId: HookId,
    projectId: bigint,
    mergeRequestIid: number,
    currentHeadSha: string,
    at: Date,
    acceptedAt?: Date
  ): Promise<number>
  /** Take the write for one generation on behalf of `leaseOwner` (a daemon id) and arm the mutex.
   *  Refused while another mutation is in flight — ownership may not move mid-write. */
  beginWrite(
    projectionId: string,
    generation: bigint,
    leaseOwner: string,
    writeMarker: string,
    writePhase: string,
    startedAt: Date,
    leaseUntil: Date
  ): Promise<boolean>
  /** Settle the daemon's reported outcome. Fenced on generation ∧ lease owner ∧ marker, so an
   *  older generation's result can never regress a newer desired state. */
  completeWrite(input: CodeHostProjectionWriteResultInput): Promise<boolean>
  /** A deterministic no-effect failure releases the mutex AND the lease; an ambiguous one keeps both
   *  (`keepWriteMutex`) so only that daemon's reconciliation, never a replay, may follow. Fenced on
   *  the echoed marker so a late duplicate of an older attempt settles nothing. */
  failWrite(
    projectionId: string,
    generation: bigint,
    leaseOwner: string,
    writeMarker: string,
    errorCode: string,
    nextAttemptAt: Date,
    keepWriteMutex?: boolean
  ): Promise<boolean>
  /** Drain a parked intent into a fresh generation once no mutation is in flight. */
  advancePending(
    projectionId: string,
    generation: bigint,
    fallbackNextAttemptAt: Date
  ): Promise<CodeHostRunProjectionRecord | null>
  get(projectionId: string): Promise<CodeHostRunProjectionRecord | null>
  /** The row for one natural key, without locking it; null when none exists. */
  getByNaturalKey(
    hookId: HookId,
    projectId: bigint,
    mergeRequestIid: number,
    headSha: string,
    projectionEpoch: bigint
  ): Promise<CodeHostRunProjectionRecord | null>
}

/** The Control-Plane-written projection's writer members (gitea-integration.md §10.4); the daemon-written GitLab note never claims. */
export interface CodeHostRunProjectionWriterRepo extends CodeHostRunProjectionRepo {
  /** Take the lease on every due row of one provider whose lease is free, expired, or already this worker's. */
  claimDue(
    provider: string,
    leaseOwner: string,
    now: Date,
    leaseUntil: Date,
    limit?: number
  ): Promise<CodeHostRunProjectionRecord[]>
  /** Release the lease for a later pass, with or without the write mutex (an ambiguous write keeps it). */
  retryWrite(
    projectionId: string,
    generation: bigint,
    leaseOwner: string,
    nextAttemptAt: Date,
    errorCode: string,
    keepWriteMutex?: boolean
  ): Promise<boolean>
  /** A definitive refusal: leave the due set until the next generation, keeping only a serialized cleanup due. */
  blockWrite(projectionId: string, generation: bigint, errorCode: string, keepWriteMutex?: boolean): Promise<boolean>
  /** Nothing left to publish: drop the row out of the due set instead of claiming it again and again. */
  settleWrite(projectionId: string, generation: bigint, leaseOwner: string): Promise<boolean>
}

/** Per-hook HMAC signing key — read ONLY here, NEVER joined into a DTO
 *  (BotSecretStore discipline). */
/**
 * The per-hook HMAC secret. Rows are keyed by `hookId` alone and carry no org of
 * their own, so this store fences through its parent (§3.6): `put` runs on the
 * create path with a server-minted id, and `get`/`delete` belong to the relay
 * hook-compile and lifecycle machinery. A route reaching a secret for an
 * existing hook must resolve that hook through the org-fenced
 * {@link HookRepo.get} first.
 */
/** Child of `HookDef`, so the parent's fence already covers tenancy
 *  (org-scoped-data-layer.md §3.6). `orgId` is here because it now selects the
 *  at-rest KEY (per-org-secret-encryption.md §4); the extra fence is a bonus. */
export interface HookSecretStore {
  put(orgId: OrgId, hookId: HookId, hmacSecret: string): Promise<void>
  get(orgId: OrgId, hookId: HookId): Promise<string | null>
  delete(orgId: OrgId, hookId: HookId): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// BotRepo (C6) — durable platform bot identities (NO tokens)
// A bot outlives the integration installing it: uninstall FREES the bot so the
// console can offer it for reuse instead of forcing a re-create.
// ───────────────────────────────────────────────────────────────────────────

/** IM inbound transport axis (mirrors the historical Prisma `SlackTransport`
 *  enum). `socket` ⇒ daemon-owned long connection; `http` ⇒ relay-pool callback
 *  ingress with a send-only daemon spec. */
export type SlackTransport = 'socket' | 'http'

export interface CreateBotInput {
  id: BotId
  orgId: OrgId
  platform: Platform // 'slack'
  name: string
  prebuilt?: boolean
  /** Slack app id (A…), parsed from the pasted xapp token. Public metadata, NOT a secret. */
  slackAppId?: string
  /** Slack workspace id (T…), from the platform app's OAuth exchange. Together with
   *  `slackAppId` it is the relay demux key for a distributed app. Public metadata. */
  teamId?: string
  /** Display-only external workspace metadata; never used for routing/admission. */
  workspaceId?: string
  workspaceName?: string
  /** Slack bot user id, from the OAuth exchange (`bot_user_id`). Public metadata. */
  botUserId?: string
  /** Discord application (client) id, decoded from the bot token. Public metadata, NOT a secret. */
  discordAppId?: string
  /** Feishu/Lark app id (`cli_…`). Public metadata used for the developer-console link. */
  feishuAppId?: string
  /** Feishu/Lark gateway region; only set for platform 'feishu'. Durable home for the
   *  region so a freed bot reinstalls against the same gateway. */
  feishuRegion?: FeishuRegion
  /** Public app identity of a platform with no legacy column; only its `projectBotIdentity` reads it. */
  externalAppId?: string
  /** Public metadata such a platform keeps in the generic bag; only its `projectBotIdentity` reads it. */
  platformConfig?: Record<string, string>
  /** Opt into shared-bot mode at create (shared-bot-relay.md §4.1). Default false. */
  shareable?: boolean
  /** Inbound transport. Default 'socket'. */
  transport?: SlackTransport
  /** Bot scopes the platform REPORTED as granted for the credential being
   *  stored (Slack: the `x-oauth-scopes` header of the install's `auth.test`).
   *  Omit when the platform did not report one — absence is "unknown", never a
   *  short grant. */
  grantedScopes?: string[]
  createdByUserId?: string
}

/** Tenant sentinel for NEW rows of tenantless platforms (D6/§11): a real value —
 *  unlike NULL — participates in the composite unique, so it is what makes
 *  `(platform, externalAppId)` enforceable. NULL stays reserved for legacy rows. */
export const TENANTLESS_SENTINEL = '-'

/**
 * The GENERIC identity columns of a `bot` row (D6/§11) — the platform-neutral
 * home for what used to live only in per-platform columns.
 *
 *  - `externalAppId` / `externalTenantId` are the composite-unique pair the D6
 *    fence enforces. A platform with no tenant axis writes
 *    {@link TENANTLESS_SENTINEL} rather than leaving the tenant NULL, because a
 *    NULL never participates in a composite unique and would silently disable
 *    the fence. NULL is reserved for LEGACY rows written before D6.
 *  - `platformConfig` is the generic bag for a platform's public row metadata
 *    (its console-link app id, its gateway region), carried so the legacy
 *    per-platform columns can eventually be dropped.
 *
 * Every value here is PUBLIC metadata — no token or secret ever belongs in it.
 */
export interface BotIdentityColumns {
  externalAppId?: string
  externalTenantId?: string
  platformConfig?: Record<string, string>
}

/**
 * How {@link BotRepo.create} learns a new row's {@link BotIdentityColumns}
 * (audit F13).
 *
 * WHY A PORT AND NOT A `switch (input.platform)`. Which columns carry a bot's
 * demux identity — and which platform has no tenant axis and so writes the
 * sentinel — is per-platform knowledge, and it sat in shared persistence as a
 * four-arm switch that a fifth platform would have had to edit
 * (integration-plugin-architecture.md §12). It is now
 * `CpPlatformProvider.projectBotIdentity`, wired in at the composition root;
 * persistence keeps the WRITE (and therefore the §11 invariant that every new
 * row gets its generic pair) and names no platform.
 *
 * Total by contract: a platform that declares nothing projects `{}`, which is
 * what a platform with no external app identity at all (Telegram — a bot token
 * and nothing else) legitimately has.
 */
export type BotIdentityProjector = (input: CreateBotInput) => BotIdentityColumns

/** What a definitive revocation records beside its time (preset-agents.md §5.3). */
export interface BotRevocationRecord {
  reason: 'app_uninstalled' | 'tokens_revoked'
  evidence: BotRevocationEvidence
  /** The platform's own code, when the reporter carried one. */
  code: string | null
}

/** One relay's probe answer that is not a revocation, fenced by the probed revision; the bot's mark aggregates every relay's latest one. */
export type BotCredentialCheck = { revision: number; observedAt: Date } & (
  { result: 'ok' } | { result: 'rejected'; code: string }
)

/** Domain view of a `bot` row + its current installs (joined). NEVER carries tokens. */
export interface BotRecord {
  id: BotId
  orgId: OrgId
  platform: Platform
  name: string
  prebuilt: boolean
  /** Slack app id (A…) — deep-links the console to the app's Slack settings page. */
  slackAppId: string | null
  /** Slack workspace id (T…); non-null only for platform-app installs, where
   *  (slackAppId, teamId) is the relay demux key. */
  teamId: string | null
  /** Display-only external workspace metadata; unlike teamId, this never changes
   *  routing or install admission. */
  workspaceId: string | null
  workspaceName: string | null
  /** Slack bot user id, persisted from the OAuth exchange; null for legacy bots. */
  botUserId: string | null
  /** Stamped when the credential was definitively revoked (`rc/bot-revoked`, `integration/revoked`); a fresh credential clears it. */
  revokedAt: Date | null
  /** How that revocation was learned; null on a live bot and on one revoked before these were recorded. */
  revokedReason: BotRevocationRecord['reason'] | null
  revokedEvidence: BotRevocationEvidence | null
  revokedCode: string | null
  /** An ambiguous probe rejected the CURRENT credential (first seen, and the platform's code): a mark only, the bot stays live. */
  credentialRejectedAt: Date | null
  credentialRejectedCode: string | null
  /** Install generation of the CURRENT credential — advanced on every (re)install.
   *  Echoed through rc/bot-assign → rc/bot-revoked so a revocation observed under
   *  an older generation cannot kill a newer one (Slack does not order lifecycle
   *  events). */
  credentialRevision: number
  /** When the current credential landed; null for bots created before the fence
   *  (their revocations skip the timestamp check and rely on the revision). */
  credentialInstalledAt: Date | null
  /** Bot scopes the platform reported as granted for the CURRENT credential
   *  (Slack: `x-oauth-scopes`, persisted at install / refresh verification).
   *  `null` means never observed — an UNKNOWN grant, not an empty one — so a
   *  capability read may treat the bot as eligible-but-unproven, never as
   *  short. Advisory metadata; never an authorization fence by itself. */
  grantedScopes: string[] | null
  /** Generic demux identity (D6): the platform's app-scoped id. Dual-written beside
   *  the legacy per-platform columns; NULL on legacy rows. */
  externalAppId: string | null
  /** Tenant half of the demux identity (Slack team id). `'-'` sentinel on new rows
   *  of tenantless platforms; NULL on legacy rows (NULLs-distinct semantics). */
  externalTenantId: string | null
  /** Display-only per-platform bag (discordAppId / feishuAppId / feishuRegion fold
   *  here when reads switch). */
  platformConfig: Record<string, unknown> | null
  /** Discord application (client) id — lets the console offer a ready-made invite URL. */
  discordAppId: string | null
  /** Feishu/Lark app id — lets the console deep-link to this app's developer settings. */
  feishuAppId: string | null
  /** Feishu/Lark gateway region for this bot; null for non-feishu bots (and feishu bots
   *  created before the column — treated as 'feishu'). Durable across uninstall. */
  feishuRegion: FeishuRegion | null
  /** Shared-bot opt-in (§4.1): true ⇒ may serve MANY agents (http transport only). */
  shareable: boolean
  /** Inbound transport: 'http' ⇒ relay callbacks; 'socket' ⇒ daemon long connection. */
  transport: SlackTransport
  /** Creator (WebUI user), joined for the console picker; null for prebuilt/CLI. */
  createdBy: { userId: string; displayName: string | null; email: string } | null
  /** Stamped when the bot's integration is removed ("last used 12d ago"). */
  lastUsedAt: Date | null
  /** Agent the bot was last freed from ("freed from support-bot"). */
  lastAgentName: string | null
  /** Every agent currently installed on the bot (empty ⇒ free). A classic bot has
   *  ≤1; a shareable bot fans out to many. */
  agentIds: AgentId[]
  /** Blocking occupancy for a CLASSIC bot: the single agent it is installed on, or
   *  null. ALWAYS null for a shareable bot — sharing lifts the 1-install cap, so a
   *  shareable bot is never "in use" in the reuse-blocking sense. */
  inUseByAgentId: AgentId | null
  createdAt: Date
}

// Serialized Google Chat claims and atomic administrator recovery.
export interface GoogleChatBindingMutations {
  runExclusive<T>(appId: string, mutation: () => Promise<T>): Promise<T>
  replace(input: {
    held: BotRecord[]
    replacement: CreateBotInput
    userId: string
    accountId: string
    agentId: AgentId
  }): Promise<{ bot: BotRecord; removed: IntegrationRecord[] }>
}

// Connect and recovery serialize per Teams tenant, across every deployment-owned bot.
export interface MsTeamsBindingMutations {
  runExclusive<T>(tenantId: string, mutation: () => Promise<T>): Promise<T>
  replace(input: {
    held: BotRecord[]
    replacement: CreateBotInput
    userId: string
    agentId: AgentId
  }): Promise<{ bot: BotRecord; removed: IntegrationRecord[] }>
}

/** A bot row's public identity as {@link BotRepo.mergeBotIdentity} reads it under the row lock. */
export interface BotIdentitySnapshot {
  platformConfig: Record<string, unknown>
  externalTenantId: string | null
}

/** What {@link BotRepo.mergeBotIdentity} writes: `platformConfig` entries merged over the bag, and a new tenant key. */
export interface BotIdentityChange {
  platformConfig?: Record<string, string>
  externalTenantId?: string
}

/** The console-editable bot columns ({@link BotRepo.update}); omitted ⇒ left alone. */
export interface BotUpdate {
  /** Shared-bot (multi-agent) opt-in; `false` is recounted under the row lock. */
  shareable?: boolean
}

export interface BotRepo {
  create(input: CreateBotInput): Promise<BotRecord>
  /** Org-fenced point read (docs/designs/org-scoped-data-layer.md §3): a
   *  cross-org id reads as absent, exactly like a missing row. The only bot read
   *  the HTTP/MCP surface may use. */
  get(orgId: OrgId, id: BotId): Promise<BotRecord | null>
  /** Tenancy-UNSCOPED read for internal trust domains — the shared-bot
   *  orchestrator converging a relay assignment, integration/placement push
   *  resolving the bot behind an integration row, WS-reported credential
   *  lifecycle. Never call this from the HTTP surface; lint enforces it (§6). */
  getUnscoped(id: BotId): Promise<BotRecord | null>
  listForOrg(orgId: OrgId): Promise<BotRecord[]>
  /** Record workspace metadata learned from OAuth/auth.test. A missing name
   *  preserves the last known label. Org-fenced: a cross-org id writes nothing
   *  (the row is filtered out of the update). */
  setWorkspaceMetadata(orgId: OrgId, id: BotId, workspaceId: string, workspaceName: string | null): Promise<void>
  /** Record the granted bot scopes an install/refresh verification OBSERVED for
   *  the bot's current credential. Callers pass only a non-empty observed set —
   *  "the platform reported nothing" keeps the last known set rather than
   *  overwriting knowledge with silence. Org-fenced: a cross-org id writes
   *  nothing. */
  setGrantedScopes(orgId: OrgId, id: BotId, scopes: readonly string[]): Promise<void>
  /** Rename a bot still named one of `from` (a provider's placeholder); a name anyone changed stays. Org-fenced; true when renamed. */
  renameFrom(orgId: OrgId, id: BotId, from: readonly string[], to: string): Promise<boolean>
  /** Slack bots missing public app/workspace/member identity metadata.
   *  System-tier: the identity reconciler's worklist is deliberately fleet-wide. */
  listSlackMissingIdentity(): Promise<BotRecord[]>
  /** Backfill only a missing id; never replace an established Slack app identity.
   *  System-tier: reconciler-only, driven off {@link BotRepo.listSlackMissingIdentity}
   *  and fenced by its own `slackAppId IS NULL` CAS predicate, so an org
   *  parameter re-derived from that worklist would be tautological (§3.4). */
  setSlackAppIdIfMissing(id: BotId, slackAppId: string): Promise<boolean>
  /** Backfill only a missing provider bot identity (a Slack member id, a Chat app's `users/…` name); never replace
   *  an established one. System-tier like {@link BotRepo.setSlackAppIdIfMissing}. */
  setBotUserIdIfMissing(id: BotId, botUserId: string): Promise<boolean>
  /** Write the `platformConfig` entries and tenant key `merge` derives from the locked row; false when it derived none. Org-fenced; a taken key throws `BotExternalIdentityTaken`. */
  mergeBotIdentity(
    orgId: OrgId,
    id: BotId,
    merge: (current: BotIdentitySnapshot) => BotIdentityChange
  ): Promise<boolean>
  /** Write one `platformConfig` entry holding a platform's own state (only string values are public metadata); null removes it. Org-fenced. */
  setPlatformConfigEntry(orgId: OrgId, id: BotId, key: string, value: Record<string, unknown> | null): Promise<void>
  /** Stamp the freed-bot display hints when its LAST integration is removed.
   *  Org-fenced: a cross-org id writes nothing. */
  markFreed(orgId: OrgId, id: BotId, at: Date, lastAgentName: string | null): Promise<void>
  /** Apply the console-editable bot columns in ONE row-locked transaction — an omitted
   *  field is left alone. Serialized on the bot row with
   *  {@link IntegrationRepo.addBotMembership}; `shareable: false` recounts the ACTIVE
   *  installs under that lock and throws `BotStillShared` when >1 remain, so a
   *  concurrent admission can never slip past the route's optimistic check.
   *  Org-fenced: the lock read is filtered, so a cross-org id throws the same
   *  missing-row error ({@link BotMissing}) as an absent one. */
  update(orgId: OrgId, id: BotId, patch: BotUpdate): Promise<void>
  // Fleet-wide HTTP worklist, including unbound installations for providers that retain ingress.
  listHttpActive(retainUnboundPlatforms?: readonly string[]): Promise<BotRecord[]>
  /**
   * Every bot of ONE platform, across all orgs — a provider's own convergence
   * worklist (§9 `backgroundLoops`; today the Linear deployment-credential
   * re-stamp of linear-integration.md §10.6).
   *
   * Deliberately unfiltered by install state, unlike {@link BotRepo.listHttpActive}:
   * a bot whose installs are all removed or revoked still holds the stale
   * credential its next `syncBot` would broadcast, so skipping it would defer the
   * drift rather than remove it. System-tier: fleet-wide by design.
   */
  listForPlatform(platform: Platform): Promise<BotRecord[]>
  /** Workspace-claim admission predicate (ingress-tenant-fence.md §5): does a
   *  DIFFERENT organization already hold a bot for this app+workspace? The
   *  question is deliberately cross-org — one app installed into one workspace
   *  by two orgs shares its inbound-verification secret AND its tenant, which
   *  the relay's delivery-time fence cannot tell apart — but the answer is a
   *  boolean, so no foreign row crosses the persistence seam. Revoked rows
   *  still claim (workspace transfer is an explicit delete-then-reinstall,
   *  never a silent capture). A DIFFERENT app in the same workspace is not a
   *  claim: distinct apps carry distinct secrets, so nothing is ambiguous. */
  workspaceClaimedElsewhere(orgId: OrgId, platform: string, appId: string, workspaceId: string): Promise<boolean>
  /** CROSS-ORG lookup by the generic demux identity (D6). Pass
   *  {@link TENANTLESS_SENTINEL} as `externalTenantId` for tenantless platforms —
   *  the same value {@link BotIdentityProjector} writes. Legacy rows (NULL
   *  identity) are unreachable here by design. */
  getByExternalIdentity(platform: string, externalAppId: string, externalTenantId: string): Promise<BotRecord | null>
  /** A fresh credential landed (re-install / rotation): advance the generation, stamp it, and clear the revocation, its evidence, the rejected mark and every relay's observation in ONE transaction — the only way to un-revoke; system-tier, reached through {@link BotCredentialWriter}. */
  bumpCredential(id: BotId, at: Date): Promise<number>
  /** Compare-and-set revocation recording how it was learned, refused (nothing written) when `revision` is no longer current or the current credential was installed at-or-after `eventAt` — each arm skipped when absent; system-tier, reached through {@link BotCredentialWriter}. */
  revokeIfCurrent(
    id: BotId,
    at: Date,
    fence: { revision?: number; eventAt?: Date },
    record: BotRevocationRecord
  ): Promise<boolean>
  /** Record `relayId`'s probe of the CURRENT credential when strictly newer than that relay's last one, then re-aggregate the mark (any relay rejected ⇒ marked, first sighting kept, newest code; none ⇒ cleared); false ⇒ a replaced credential, an unknown bot or relay, or a stale observation, nothing written. System-tier. */
  recordCredentialCheck(id: BotId, relayId: string, check: BotCredentialCheck): Promise<boolean>
  /** Callers must refuse while the bot is installed (FK Restrict backstops).
   *  Org-fenced: a cross-org id throws the same Prisma P2025 as an absent row. */
  delete(orgId: OrgId, id: BotId): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// GithubInstallationRepo — installations of the deployment GitHub App
// (github-app workspaces). Infrastructure-class in the visibility taxonomy
// (like Bot): always org-visible, never restricted. Rows are only ever MARKED
// dead (`revokedAt`) — agents keep provenance pointers, and minting resolves
// the LIVE installation by account login, so uninstall→reinstall self-heals.
// ───────────────────────────────────────────────────────────────────────────

/** As reported by GitHub (`GET /app/installations` / the setup callback verify). */
export interface GithubInstallationFacts {
  installationId: bigint
  accountLogin: string
  accountType: string // "Organization" | "User"
  repositorySelection: string // "all" | "selected"
  suspendedAt: Date | null
  /** Installation-effective GitHub permissions. Missing/unknown is represented
   *  by `{}` and must fail closed at effect authorization sites. */
  permissions: Record<string, string>
}

export interface GithubInstallationRecord extends GithubInstallationFacts {
  id: string // our row id (uuid) — what agents reference as provenance
  orgId: OrgId
  /** The agent's dedicated App this installation belongs to; absent/null ⇒ the deployment App. */
  githubAppId?: string | null
  revokedAt: Date | null
  createdAt: Date
}

export interface GithubInstallationRepo {
  /** Claim/update by GitHub installation id. The setup callback is the only
   * path allowed to create a claim; refresh paths pass the durable claim's org. */
  upsertFromGithub(
    orgId: OrgId,
    facts: GithubInstallationFacts,
    /** The dedicated App the facts were pulled with; omitted ⇒ the deployment App. A row keeps its App. */
    githubAppId?: string | null
  ): Promise<GithubInstallationRecord>
  /** Org-fenced point read (org-scoped-data-layer.md §3): a cross-org id reads
   *  as absent, exactly like a missing row. The claim row IS the tenancy record
   *  for an installation, so this is the read the HTTP surface must use. */
  get(orgId: OrgId, id: string): Promise<GithubInstallationRecord | null>
  /** Live (non-revoked) deployment-App installations claimed by the org — the picker's first level. */
  listForOrg(orgId: OrgId): Promise<GithubInstallationRecord[]>
  /** Every durable claim for an org, including revoked rows and every App. Sync refreshes
   * exactly this set, so it never assigns an unclaimed or foreign installation. */
  listClaimsForOrg(orgId: OrgId): Promise<GithubInstallationRecord[]>
  /** Mint-time resolution: the live installation covering `accountLogin` in this org
   *  under one App — the deployment App by default, or the dedicated App an agent acts as. */
  liveByOrgAndAccount(
    orgId: OrgId,
    accountLogin: string,
    githubAppId?: string | null
  ): Promise<GithubInstallationRecord | null>
  /** Doorbell lookup by GITHUB-side id (revoked rows included — the claim row is
   *  what maps the poke to an org; unknown ⇒ no org claim yet, ignore).
   *  System-tier and deliberately CROSS-ORG: resolving the owning organization
   *  is the whole point of this read, so it cannot take one. */
  getByInstallationId(installationId: bigint): Promise<GithubInstallationRecord | null>
  /** Doorbell revoke: GitHub answered 404/410 for this installation (never delete).
   *  System-tier: GitHub-driven, keyed by the same cross-org external id. */
  markRevokedByInstallationId(installationId: bigint): Promise<void>
}

/** One-shot install-state nonces (`github_install_state`): put on mint, consume-once on callback. */
export interface GithubInstallStateStore {
  put(nonce: string, orgId: OrgId, expiresAt: Date): Promise<void>
  /** True iff the nonce existed (it is deleted atomically) — false ⇒ replay/unknown. */
  consume(nonce: string): Promise<boolean>
}

/** An agent's dedicated GitHub App (github-app-git-credentials.md §Dedicated Apps).
 *  The private key is never on the record; read it via {@link GithubAppSecretStore}. */
export interface GithubAppRecord {
  id: string
  orgId: OrgId
  /** The agent working through the App; null ⇒ free for any agent of the org. */
  agentId: string | null
  appId: bigint
  slug: string
  clientId: string | null
  botUserId: bigint | null
  createdAt: Date
}

/** Why an agent's App could not change: the target is taken, or an account it works on has no installation of it. */
export type GithubAppSwitchRefusal =
  { kind: 'app_in_use' } | { kind: 'agent_changed' } | { kind: 'missing_installation'; accountLogin: string }

export interface GithubAppRepo {
  /** A new, free App of the org. */
  create(input: {
    id: string
    orgId: OrgId
    appId: bigint
    slug: string
    clientId: string | null
    botUserId: bigint | null
  }): Promise<GithubAppRecord>
  /** Org-fenced point read: a cross-org id reads as absent. */
  get(orgId: OrgId, id: string): Promise<GithubAppRecord | null>
  /** Cross-org read for the token signer and the App's setup callback, which hold only the App id. */
  getUnscoped(id: string): Promise<GithubAppRecord | null>
  /** Cross-org read by GitHub App id, for a delivery its webhook secret verified. */
  getByAppId(appId: bigint): Promise<GithubAppRecord | null>
  listForOrg(orgId: OrgId): Promise<GithubAppRecord[]>
  /** Moves the agent from `from` to `to` (null ⇒ built-in) in one transaction, repointing every installation it records to `to`'s on the same account. */
  switchAgent(input: {
    orgId: OrgId
    agentId: string
    from: string | null
    to: string | null
  }): Promise<{ ok: true } | ({ ok: false } & GithubAppSwitchRefusal)>
  /** Cascades to the App's installations; refuses (false) while an agent works through it. */
  deleteFree(orgId: OrgId, id: string): Promise<boolean>
}

/** One organization App's webhook, as the relay verifies it. */
export interface GithubAppWebhook {
  githubAppId: string
  appId: bigint
  webhookSecret: string
}

/** Sealed App private key (base64 PEM), read ONLY by the token signer, and its webhook secret, read only for the relay. */
export interface GithubAppSecretStore {
  put(orgId: OrgId, githubAppId: string, privateKeyB64: string, webhookSecret?: string): Promise<void>
  get(orgId: OrgId, githubAppId: string): Promise<string | null>
  /** Every App created with a webhook, across orgs. */
  listWebhooks(): Promise<GithubAppWebhook[]>
}

// ───────────────────────────────────────────────────────────────────────────
// CodeHostRepositoryRepo — the provider-qualified repository catalog
// (gitlab-com-integration.md §8.1). Readers-first: writers converge referenced
// repos into it while legacy github columns stay the read path; GitLab readers
// join it from day one.
// ───────────────────────────────────────────────────────────────────────────

export interface CodeHostRepositoryRecord {
  id: string
  orgId: string
  provider: string // 'github' | 'gitlab' — app-layer closed set
  externalId: bigint // numeric repo/project id — the rename-immune match key
  displayPath: string // mutable display hint, never matched on
  cloneUrl: string | null
  defaultBranch: string | null
}

/** One vouched-for user on one repository ("Trusted users"): `actorExternalId` is the authority, the login display only. */
export interface CodeHostTrustedActorRecord {
  id: string
  orgId: OrgId
  provider: CodeHostProvider
  repoExternalId: bigint
  actorExternalId: bigint
  actorLogin: string
  addedByUserId: string | null
  createdAt: Date
}

export interface CodeHostTrustedActorRepo {
  listForRepo(orgId: OrgId, provider: CodeHostProvider, repoExternalId: bigint): Promise<CodeHostTrustedActorRecord[]>
  /** The gate's read: every trusted numeric user id on one repository, as decimal strings. */
  actorIdsForRepo(orgId: OrgId, provider: CodeHostProvider, repoExternalId: bigint): Promise<Set<string>>
  /** Idempotent on the (org, provider, repo, actor) key; a re-add refreshes the display login. */
  add(input: {
    orgId: OrgId
    provider: CodeHostProvider
    repoExternalId: bigint
    actorExternalId: bigint
    actorLogin: string
    addedByUserId?: string
  }): Promise<CodeHostTrustedActorRecord>
  /** True when a row was removed. */
  remove(orgId: OrgId, id: string): Promise<boolean>
}

export interface CodeHostRepositoryRepo {
  /** Convergent catalog write: insert or refresh the mutable hints for one referenced repo. */
  upsert(input: {
    orgId: string
    provider: string
    externalId: bigint
    displayPath: string
    cloneUrl?: string
    defaultBranch?: string
  }): Promise<CodeHostRepositoryRecord>
  byExternalId(orgId: string, provider: string, externalId: bigint): Promise<CodeHostRepositoryRecord | null>
  listForOrg(orgId: string): Promise<CodeHostRepositoryRecord[]>
}

// ───────────────────────────────────────────────────────────────────────────
// GitLab.com OAuth connections (gitlab-com-integration.md §8.2, §9) — the
// administration identity. Sealed token material lives ONLY behind
// GitlabConnectionSecretStore; DTO reads never join it.
// ───────────────────────────────────────────────────────────────────────────

export type GitlabConnectionState = 'connected' | 'reauth_required' | 'disconnected'

export interface GitlabConnectionRecord {
  id: string
  orgId: string
  userId: string | null
  gitlabUserId: bigint
  gitlabUsername: string
  scopes: string[]
  accessExpiresAt: Date | null
  state: GitlabConnectionState
  tokenVersion: bigint
  lastSyncAt: Date | null
  createdAt: Date
}

/** A sealed (SecretCipher representation) access+refresh pair. */
export interface GitlabSealedTokenPair {
  accessToken: string
  refreshToken: string
}

export interface GitlabConnectionRepo {
  /** Callback upsert (§9.2), atomic with its sealed pair: a reader can never
   *  observe the new version/expiry with an old or missing pair. Reconnect
   *  advances the version, so any in-flight refresh CAS loses. */
  upsertOnCallback(input: {
    orgId: string
    userId: string
    gitlabUserId: bigint
    gitlabUsername: string
    scopes: string[]
    accessExpiresAt: Date | null
    sealedPair: GitlabSealedTokenPair
    /** The instance this pair was minted on; the write joins the §24.1 axis fence with it. */
    axisBaseUrl: string
  }): Promise<GitlabConnectionRecord>
  get(orgId: string, connectionId: string): Promise<GitlabConnectionRecord | null>
  listForOrg(orgId: string): Promise<GitlabConnectionRecord[]>
  /** Refresh single-writer (§9.3): claim a short lease iff free/expired/own. */
  claimRefreshLease(connectionId: string, owner: string, until: Date, now: Date): Promise<boolean>
  releaseRefreshLease(connectionId: string, owner: string): Promise<void>
  /** One atomic refresh commit: the tokenVersion CAS and the sealed pair land in
   *  the same transaction, or not at all. False ⇒ the caller lost (reconnect,
   *  disconnect, or another writer advanced the version) and must not retry. */
  commitRefresh(
    connectionId: string,
    expectedVersion: bigint,
    accessExpiresAt: Date | null,
    sealedPair: GitlabSealedTokenPair
  ): Promise<boolean>
  /** Version-fenced failure transition: a stale refresh outcome (older version)
   *  can never overwrite newer user intent such as a completed reconnect. */
  markReauthRequired(connectionId: string, expectedVersion: bigint): Promise<boolean>
  /** Atomic disconnect: state flip, version bump (defeats in-flight refresh CAS),
   *  and sealed-pair deletion in one transaction. The row stays as history. */
  disconnect(orgId: string, connectionId: string): Promise<boolean>
  /** Drop an already-released row (§9.4). Locks the row, re-checks the state and
   *  the assigned-binding count, and deletes — all in one transaction, because
   *  `installerConnectionId` is ON DELETE SET NULL: an unfenced delete would
   *  silently DETACH a binding a racing create had just attached. */
  remove(orgId: string, connectionId: string): Promise<GitlabConnectionRemoval>
}

/** Why a connection removal did or did not happen — the route maps it to a status. */
export type GitlabConnectionRemoval =
  | { outcome: 'removed' }
  | { outcome: 'blocked'; assignedProjects: number }
  | { outcome: 'not_disconnected' }
  | { outcome: 'missing' }

/** Sealed OAuth pair reads (per-org key scope). Writes ride the connection
 *  repo's atomic transitions; never joined by DTO queries. */
export interface GitlabConnectionSecretStore {
  get(orgId: string, connectionId: string): Promise<{ accessToken: string; refreshToken: string } | null>
}

export interface GitlabOauthStateRecord {
  nonce: string
  orgId: string
  userId: string
  browserHash: string | null
  returnPath: string
  verifier: string // sealed PKCE verifier
  expiresAt: Date
}

/** The deployment-level observed instance facts (§24.2), keyed on the normalized
 *  base URL so a re-targeted axis never inherits another instance's version. */
export interface GitlabInstanceStateRecord {
  baseUrl: string
  version: string
  enterprise: boolean
  observedAt: Date
}

export interface GitlabInstanceStateRepo {
  /** Last-observation-wins upsert: the authenticated version read at first
   *  credentialed contact, and every reconciliation refresh after it. */
  record(input: GitlabInstanceStateRecord): Promise<void>
  get(baseUrl: string): Promise<GitlabInstanceStateRecord | null>
}

export type GitlabBindingState = 'provisioning' | 'ready' | 'admin_degraded' | 'runtime_degraded' | 'cleanup_pending'

export interface GitlabProjectBindingRecord {
  id: string
  orgId: string
  projectId: bigint
  projectPath: string
  defaultBranch: string | null
  installerConnectionId: string | null
  webhookId: bigint | null
  desiredEventsHash: string | null
  credentialEpoch: bigint
  /** Set when a convergence lost a fence and wrote nothing; a sweep re-drives it. */
  convergeOwedAt: Date | null
  state: GitlabBindingState
  stateReason: string | null
  createdAt: Date
}

export interface GitlabProjectBindingRepo {
  /** §10.2 desired-state transaction: acquire the deployment-global claim, upsert
   *  the catalog row, and create the `provisioning` binding — atomically. A claim
   *  uniqueness loser throws GitlabProjectClaimConflict and mutates nothing. */
  createWithClaim(input: {
    orgId: string
    projectId: bigint
    projectPath: string
    defaultBranch?: string
    cloneUrl?: string
    installerConnectionId: string
    /** The instance these host-relative ids came from; joins the §24.1 axis fence. */
    axisBaseUrl: string
  }): Promise<GitlabProjectBindingRecord>
  get(orgId: string, bindingId: string): Promise<GitlabProjectBindingRecord | null>
  byProject(orgId: string, projectId: bigint): Promise<GitlabProjectBindingRecord | null>
  /** Case-insensitive lookup by the CURRENT namespaced path, any lifecycle state —
   *  the §6 derivation's entry point for a URL-addressed managed project. */
  byProjectPath(orgId: string, projectPath: string): Promise<GitlabProjectBindingRecord | null>
  listAll(): Promise<GitlabProjectBindingRecord[]>
  listForOrg(orgId: string): Promise<GitlabProjectBindingRecord[]>
  /** How many bindings each connection still administers, keyed by connection id
   *  (§7.1): a connection with any is not released and cannot be removed. */
  countByInstaller(orgId: string): Promise<Record<string, number>>
  /** Saga/reconciler facts (service account, webhook, path refresh, lifecycle). */
  update(
    orgId: string,
    bindingId: string,
    patch: Partial<{
      projectPath: string
      defaultBranch: string | null
      installerConnectionId: string | null
      webhookId: bigint | null
      desiredEventsHash: string | null
      convergeOwedAt: Date | null
      state: GitlabBindingState
      stateReason: string | null
    }>
  ): Promise<GitlabProjectBindingRecord | null>
  /** Record that a contended pass still owes convergence — but ONLY while the
   *  claim is still provisionable. A repair that loses to cleanup must not arm
   *  an obligation nothing can satisfy; one statement, so either order is safe. */
  markConvergeOwed(orgId: string, bindingId: string, at: Date): Promise<void>
  /** Bindings a contended convergence still owes work, oldest first (§10.2). */
  listConvergeOwed(before: Date, limit: number): Promise<GitlabProjectBindingRecord[]>
  /** Purge fence: every rotation/revocation/disconnect bumps it (§7.4/§19.4). */
  bumpCredentialEpoch(orgId: string, bindingId: string): Promise<bigint | null>
  /** §10.2 EXCLUSIVE run-owned provisioning lease, CAS-acquired before the
   *  first provider write: free, same-owner, or expired only — a live foreign
   *  lease refuses, so two runs can never both write. False also when the claim
   *  is gone, detached, or in cleanup. */
  markProviderMutationStarted(
    orgId: string,
    bindingId: string,
    projectId: bigint,
    owner: string,
    until: Date,
    now: Date
  ): Promise<boolean>
  /** Releases ONLY the owning run's lease. */
  endProviderMutation(orgId: string, bindingId: string, projectId: bigint, owner: string): Promise<void>
  /** Per-step ATOMIC renewal before every provider mutation: still attached,
   *  `active`, and owned by this run — and the lease is extended so it cannot
   *  expire while the provider request is in flight. */
  renewProviderLease(orgId: string, bindingId: string, projectId: bigint, owner: string, until: Date): Promise<boolean>
  /** Cleanup entry — mutually exclusive with a LIVE lease: false while one is
   *  held (cleanup retries later); flips the attached claim to `cleanup_pending`. */
  beginCleanup(orgId: string, bindingId: string, projectId: bigint, now: Date): Promise<boolean>
  /** Verified-complete cleanup only (§10.2/§19.4): the binding, its cascaded
   *  local rows, and the deployment-global claim are removed in ONE
   *  transaction. Anything short of verified cleanup keeps both. */
  removeWithClaim(orgId: string, bindingId: string, projectId: bigint): Promise<boolean>
}

// ───────────────────────────────────────────────────────────────────────────
// Per-agent runtime identity (§7.2, §8.2): one group service account per
// (organization, agent, top-level group), its project memberships, and the
// purpose-separated PATs it issues. Account and PAT lifecycle mutations run
// under the account's own mutation lease; membership and webhook work stays
// under the binding's provisioning lease.
// ───────────────────────────────────────────────────────────────────────────

/** §24.3: the instance withdrew the authority to create service accounts or their
 *  tokens. Its OWN state, never `admin_degraded`, because an account already
 *  provisioned keeps serving its unexpired credentials while authority is away. */
export const GITLAB_CREATION_FORBIDDEN_STATE = 'service_account_creation_forbidden'

/** Account rows reuse the binding lifecycle vocabulary and Console translations
 *  (§8.2), plus the one authority state a binding has no equivalent of (§24.3). */
export type GitlabAccountState = GitlabBindingState | typeof GITLAB_CREATION_FORBIDDEN_STATE

/** The generation fence a membership insert commits against (§7.2). */
export type GitlabAccountLifecycle = 'active' | 'retiring'

/** One recorded service-account creation attempt. `knownServiceAccountUserIds`
 *  is the root group's own service accounts at the moment the attempt opened,
 *  so an account absent from it is one this attempt created — the window a
 *  provider that reports no creation time for a service account still gives. */
export interface GitlabAccountCreateAttempt {
  id: string
  openedAt: Date
  knownServiceAccountUserIds: bigint[]
}

export interface GitlabAgentAccountRecord {
  id: string
  orgId: string
  agentId: string
  rootGroupId: bigint
  serviceAccountUserId: bigint | null
  username: string
  displayName: string | null
  avatarFingerprint: string | null
  /** The open, record-first service-account create window (§7.2), or null. */
  createAttempt: GitlabAccountCreateAttempt | null
  credentialEpoch: bigint
  administeringConnectionId: string | null
  generation: bigint
  lifecycle: GitlabAccountLifecycle
  state: GitlabAccountState
  stateReason: string | null
}

export interface GitlabAccountMembershipRecord {
  accountId: string
  accountGeneration: bigint
  bindingId: string
  accessLevel: number
}

/** One agent that binds a project, with the access level its authorization derives. */
export interface GitlabAccountConsumer {
  agentId: string
  accessLevel: number
}

/** One consumer, addressed by the project it consumes — the desired membership set convergence
 *  is judged against, across the whole organization rather than a project at a time. */
export interface GitlabProjectConsumer extends GitlabAccountConsumer {
  projectId: bigint
}

export interface GitlabAgentAccountRepo {
  /** Find-or-create the (org, agent, root) row; an existing row keeps its state. */
  ensure(input: {
    orgId: string
    agentId: string
    rootGroupId: bigint
    username: string
    administeringConnectionId: string | null
    /** The instance this root group id came from; joins the §24.1 axis fence. */
    axisBaseUrl: string
  }): Promise<GitlabAgentAccountRecord>
  get(accountId: string): Promise<GitlabAgentAccountRecord | null>
  byAgentRoot(orgId: string, agentId: string, rootGroupId: bigint): Promise<GitlabAgentAccountRecord | null>
  /** The account serving one agent on one project — the membership IS the resolution. */
  forAgentBinding(orgId: string, agentId: string, bindingId: string): Promise<GitlabAgentAccountRecord | null>
  /** Every account holding a membership on the binding (§12.1 veto set, DTO). */
  listForBinding(bindingId: string): Promise<GitlabAgentAccountRecord[]>
  listForAgent(orgId: string, agentId: string): Promise<GitlabAgentAccountRecord[]>
  /** Retirement sweep worklist (§19.4): every account whose retirement is still
   *  owed external cleanup, untouched since `before`. Keyed on the lifecycle, not
   *  on a reason — a row must not fall out of the sweep by failing differently. */
  listUnfinishedRetirements(before: Date, limit: number): Promise<GitlabAgentAccountRecord[]>
  /** Detach a membership as part of a binding's removal, recording in the SAME
   *  transaction that the removal now owes this account's retirement when the
   *  detach empties it. Durable before any provider write: a crash after the
   *  detach would otherwise lose the only link between the two. */
  detachMembershipForRemoval(accountId: string, bindingId: string): Promise<void>
  /** The retirements that removal is still owed evidence for. */
  listRetiringForBinding(bindingId: string): Promise<GitlabAgentAccountRecord[]>
  /** Every account the organization owns — the console's bot roster (§18.1). */
  listForOrg(orgId: string): Promise<GitlabAgentAccountRecord[]>
  update(
    accountId: string,
    patch: Partial<{
      serviceAccountUserId: bigint | null
      /** Cosmetic username convergence (§7.2) — the numeric user id stays the key. */
      username: string
      displayName: string | null
      avatarFingerprint: string | null
      administeringConnectionId: string | null
      state: GitlabAccountState
      stateReason: string | null
    }>
  ): Promise<GitlabAgentAccountRecord | null>
  /** §7.2 record-first create window: persisted BEFORE the provider write, so a
   *  crash between GitLab creating the account and the row committing its
   *  numeric id can still recover that account instead of refusing it. */
  openCreateAttempt(input: {
    accountId: string
    attemptId: string
    openedAt: Date
    knownServiceAccountUserIds: bigint[]
  }): Promise<GitlabAgentAccountRecord | null>
  /** §7.2: the resolved provider account becomes durable. The numeric user id,
   *  the username it actually carries, and the closed window commit in ONE
   *  write, so no exit can leave the row holding neither the id nor a window
   *  while the account exists at the provider. */
  commitServiceAccount(input: {
    accountId: string
    serviceAccountUserId: bigint
    username: string
    administeringConnectionId: string
  }): Promise<GitlabAgentAccountRecord | null>
  /** §7.2 mutation lease, CAS-acquired: free, same-owner, or expired only. */
  claimLease(accountId: string, owner: string, until: Date, now: Date): Promise<boolean>
  renewLease(accountId: string, owner: string, until: Date): Promise<boolean>
  releaseLease(accountId: string, owner: string): Promise<void>
  /** Generation-fenced membership insert: commits only while the row is `active`
   *  at exactly `generation`. False ⇒ a retirement won; the caller re-provisions. */
  attachMembership(input: {
    accountId: string
    generation: bigint
    bindingId: string
    accessLevel: number
  }): Promise<boolean>
  detachMembership(accountId: string, bindingId: string): Promise<void>
  membershipsForBinding(bindingId: string): Promise<GitlabAccountMembershipRecord[]>
  /** The account's own bound projects — agent deletion removes each membership
   *  at the provider before the account may retire (§19.4). */
  membershipsOfAccount(accountId: string): Promise<Array<{ bindingId: string; projectId: bigint }>>
  countMemberships(accountId: string): Promise<number>
  /** §7.2 retirement CAS: `active`→`retiring` in the SAME transaction that
   *  verifies the membership set is empty. False ⇒ a bind landed first. */
  beginRetirement(accountId: string): Promise<boolean>
  /** Verified-complete retirement: the row and its cascaded credentials go. */
  finishRetirement(accountId: string): Promise<void>
  /** The agents consuming a project: gitlab-workspace agents and enabled gitlab
   *  hooks, each with the access level its authorization derives (§7.2). */
  consumers(orgId: string, projectId: bigint): Promise<GitlabAccountConsumer[]>
  /** Every consumer in the organization, in two queries — the desired membership set the
   *  console's convergence signal is judged against, and the reasons it names on a row (§18.1). */
  consumersForOrg(orgId: string): Promise<GitlabProjectConsumer[]>
}

export type GitlabCredentialPurpose = 'read' | 'git_write' | 'effect'

export interface GitlabProjectCredentialRecord {
  id: string
  accountId: string
  purpose: GitlabCredentialPurpose
  externalTokenId: bigint
  scopes: string[]
  providerExpiresAt: Date
  generation: bigint
}

export interface GitlabProjectCredentialRepo {
  /** One atomic rotation commit per (account, purpose): credential metadata and
   *  generation, the SEALED value, and the account's credential-epoch purge
   *  fence land in the same transaction, or not at all (§7.4). */
  commitRotation(input: {
    accountId: string
    purpose: GitlabCredentialPurpose
    externalTokenId: bigint
    scopes: string[]
    providerExpiresAt: Date
    sealedToken: string
  }): Promise<GitlabProjectCredentialRecord>
  get(accountId: string, purpose: GitlabCredentialPurpose): Promise<GitlabProjectCredentialRecord | null>
  listForAccount(accountId: string): Promise<GitlabProjectCredentialRecord[]>
  /** Rotation worklist (§7.4): credentials whose provider expiry is before the horizon. */
  listExpiring(before: Date): Promise<Array<{ credential: GitlabProjectCredentialRecord; orgId: string }>>
  remove(accountId: string, purpose: GitlabCredentialPurpose): Promise<void>
}

/** Sealed PAT value reads (per-org key scope); writes ride the rotation commit. */
export interface GitlabProjectCredentialSecretStore {
  get(orgId: string, credentialId: string): Promise<string | null>
}

/** Sealed webhook signing key (whsec_ form); relay-only secret. */
export interface GitlabWebhookSecretStore {
  put(orgId: string, bindingId: string, signingKey: string): Promise<void>
  get(orgId: string, bindingId: string): Promise<string | null>
  delete(orgId: string, bindingId: string): Promise<void>
}

export interface GitlabOauthStateStore {
  put(input: Omit<GitlabOauthStateRecord, 'browserHash'>): Promise<void>
  /** Begin hop: stamp the browser-binding hash exactly once (null → value). */
  bindBrowser(nonce: string, browserHash: string, now: Date): Promise<GitlabOauthStateRecord | null>
  /** Callback: atomically delete and return the row — single use; null ⇒ replay/unknown/expired. */
  consume(nonce: string, now: Date): Promise<GitlabOauthStateRecord | null>
}

// ───────────────────────────────────────────────────────────────────────────
// Gitea connections and repository bindings (gitea-integration.md §4, §5): one
// organization-level bot whose token is the whole identity, and the managed
// repositories it administers. Sealed token material lives ONLY behind
// GiteaConnectionSecretStore; DTO reads never join it.
// ───────────────────────────────────────────────────────────────────────────

/** `disconnecting` keeps the row while parked bindings still owe external cleanup (§6). */
export type GiteaConnectionState = 'connected' | 'token_rejected' | 'disconnecting'

export interface GiteaConnectionRecord {
  id: string
  orgId: string
  createdByUserId: string | null
  botUserId: bigint
  botUsername: string
  botDisplayName: string | null
  credentialEpoch: bigint
  instanceVersion: string | null
  state: GiteaConnectionState
  lastVerifiedAt: Date | null
  createdAt: Date
}

/** The verified facts a connect or replacement writes beside the sealed token (§4.1). */
export interface GiteaVerifiedBot {
  botUserId: bigint
  botUsername: string
  botDisplayName: string | null
  instanceVersion: string
  verifiedAt: Date
}

export interface GiteaConnectionRepo {
  /** Connect (§4.1), atomic with its sealed token. Throws GiteaBotAlreadyBound when the bot user
   *  already serves a connection anywhere on the deployment, and GiteaConnectionExists when the
   *  organization already holds one. Joins the §3 axis fence with `axisBaseUrl`. */
  create(input: {
    orgId: string
    createdByUserId?: string
    bot: GiteaVerifiedBot
    sealedToken: string
    axisBaseUrl: string
  }): Promise<GiteaConnectionRecord>
  get(orgId: string, connectionId: string): Promise<GiteaConnectionRecord | null>
  /** The organization's one connection, whatever its state; null when it has none. */
  forOrg(orgId: string): Promise<GiteaConnectionRecord | null>
  listForOrg(orgId: string): Promise<GiteaConnectionRecord[]>
  /** Deployment-global lookup by the bot's numeric user id (§4.1 uniqueness). */
  byBotUserId(botUserId: bigint): Promise<GiteaConnectionRecord | null>
  /** Token replacement (§4.3): the sealed value swaps, the epoch advances and the state returns to
   *  `connected` in ONE transaction, so no reader opens an old token under a new epoch. */
  replaceToken(
    orgId: string,
    connectionId: string,
    bot: GiteaVerifiedBot,
    sealedToken: string,
    /** The state the connection returns to: `connected`, unless a disconnect is still walking its bindings. */
    state: Extract<GiteaConnectionState, 'connected' | 'disconnecting'>
  ): Promise<GiteaConnectionRecord | null>
  update(
    orgId: string,
    connectionId: string,
    patch: Partial<{
      state: GiteaConnectionState
      instanceVersion: string | null
      lastVerifiedAt: Date | null
    }>
  ): Promise<GiteaConnectionRecord | null>
  /** Drop the row and its sealed token; refused while any binding still references it. */
  remove(orgId: string, connectionId: string): Promise<'removed' | 'blocked' | 'missing'>
}

/** Sealed bot-token reads (per-org key scope); writes ride the connection repo's transitions. */
export interface GiteaConnectionSecretStore {
  get(orgId: string, connectionId: string): Promise<string | null>
}

export type GiteaBindingState = 'provisioning' | 'ready' | 'admin_degraded' | 'runtime_degraded' | 'cleanup_pending'

export interface GiteaRepositoryBindingRecord {
  id: string
  orgId: string
  connectionId: string
  repoId: bigint
  repoPath: string
  cloneUrl: string | null
  defaultBranch: string | null
  webhookId: bigint | null
  /** The rotation successor (§7): live beside the old webhook until a delivery verifies under its key. */
  nextWebhookId: bigint | null
  desiredEventsHash: string | null
  /** When the relay last verified a delivery for this repository (§6 step 4). */
  lastVerifiedDeliveryAt: Date | null
  convergeOwedAt: Date | null
  state: GiteaBindingState
  stateReason: string | null
  createdAt: Date
}

export interface GiteaRepositoryBindingRepo {
  /** §6 step 1: acquire the deployment-global claim, upsert the catalog row, and create the
   *  `provisioning` binding atomically; a claim loser throws GiteaRepositoryClaimConflict. */
  createWithClaim(input: {
    orgId: string
    connectionId: string
    repoId: bigint
    repoPath: string
    cloneUrl?: string
    defaultBranch?: string
    axisBaseUrl: string
  }): Promise<GiteaRepositoryBindingRecord>
  get(orgId: string, bindingId: string): Promise<GiteaRepositoryBindingRecord | null>
  byRepo(orgId: string, repoId: bigint): Promise<GiteaRepositoryBindingRecord | null>
  /** Case-insensitive lookup by the CURRENT owner/repo path, any lifecycle state. */
  byRepoPath(orgId: string, repoPath: string): Promise<GiteaRepositoryBindingRecord | null>
  listAll(): Promise<GiteaRepositoryBindingRecord[]>
  listForOrg(orgId: string): Promise<GiteaRepositoryBindingRecord[]>
  listForConnection(orgId: string, connectionId: string): Promise<GiteaRepositoryBindingRecord[]>
  update(
    orgId: string,
    bindingId: string,
    patch: Partial<{
      repoPath: string
      cloneUrl: string | null
      defaultBranch: string | null
      webhookId: bigint | null
      nextWebhookId: bigint | null
      desiredEventsHash: string | null
      lastVerifiedDeliveryAt: Date | null
      convergeOwedAt: Date | null
      state: GiteaBindingState
      stateReason: string | null
    }>
  ): Promise<GiteaRepositoryBindingRecord | null>
  /** §4.3: every binding of a connection whose token was rejected leaves the servable states. */
  degradeForConnection(orgId: string, connectionId: string, reason: string): Promise<number>
  /** Record a relay-verified delivery for the repository (§6 step 4). Deployment-global, like the
   *  claim that makes one numeric repository at most one binding; null when none is bound. */
  markDeliveryVerified(repoId: bigint, at: Date): Promise<GiteaRepositoryBindingRecord | null>
  markConvergeOwed(orgId: string, bindingId: string, at: Date): Promise<void>
  listConvergeOwed(before: Date, limit: number): Promise<GiteaRepositoryBindingRecord[]>
  /** The §10.2 exclusive run lease over the claim, exactly as the GitLab binding takes it. */
  markProviderMutationStarted(
    orgId: string,
    bindingId: string,
    repoId: bigint,
    owner: string,
    until: Date,
    now: Date
  ): Promise<boolean>
  endProviderMutation(orgId: string, bindingId: string, repoId: bigint, owner: string): Promise<void>
  renewProviderLease(orgId: string, bindingId: string, repoId: bigint, owner: string, until: Date): Promise<boolean>
  /** Cleanup entry under the claim row held exclusively: `leased` while a live lease holds it, `referenced` when
   *  `unlessReferenced` and a trigger, workspace or grant still names the repository (§6), else the attached claim
   *  AND the binding flip to `cleanup_pending` in one transaction. */
  beginCleanup(
    orgId: string,
    bindingId: string,
    repoId: bigint,
    now: Date,
    opts?: { unlessReferenced?: boolean }
  ): Promise<GiteaCleanupEntry>
  removeWithClaim(orgId: string, bindingId: string, repoId: bigint): Promise<boolean>
}

export type GiteaCleanupEntry = 'parked' | 'leased' | 'referenced'

// Azure DevOps connections, identities and bindings (azure-devops-integration.md §3-§5); the secret only behind its store.

export type AzureDevOpsCredentialSource = 'deployment' | 'own'
export type AzureDevOpsConnectionState = 'connected' | 'degraded'
/** Why a connection or binding stopped serving (§3.5, §5). */
export type AzureDevOpsDegradedReason = 'secret_rejected' | 'access_revoked' | 'repository_unavailable'

export interface AzureDevOpsConnectionRecord {
  id: string
  orgId: string
  createdByUserId: string | null
  tenantId: string
  organization: string
  organizationInstanceId: string
  identityId: string
  identityName: string | null
  credentialSource: AzureDevOpsCredentialSource
  /** The own application's client ID; null for the deployment application. */
  clientId: string | null
  credentialEpoch: bigint
  state: AzureDevOpsConnectionState
  stateReason: AzureDevOpsDegradedReason | null
  lastVerifiedAt: Date | null
  createdAt: Date
  /** A `deployment` connection's fingerprint of the deployment secret it last saw (§3.5); never the secret. */
  secretFingerprint: string | null
}

/** A connection's credential at rest: an own application's sealed secret, or the deployment secret's fingerprint only. */
export type AzureDevOpsConnectionCredential = { sealedSecret: string } | { secretFingerprint: string }

/** What verification (§3.2 step 5) read as the identity, written beside the connection. */
export interface AzureDevOpsVerifiedIdentity {
  organization: string
  organizationInstanceId: string
  identityId: string
  identityName: string | null
  verifiedAt: Date
}

export interface AzureDevOpsConnectionRepo {
  /** Create atomically with its credential; throws AzureDevOpsOrganizationTaken when another organization holds the instance. */
  create(input: {
    orgId: string
    createdByUserId?: string
    tenantId: string
    credentialSource: AzureDevOpsCredentialSource
    clientId: string | null
    identity: AzureDevOpsVerifiedIdentity
    credential: AzureDevOpsConnectionCredential
  }): Promise<AzureDevOpsConnectionRecord>
  get(orgId: string, connectionId: string): Promise<AzureDevOpsConnectionRecord | null>
  /** Deployment-global by id, for the token cache and the reconciler. */
  getUnscoped(connectionId: string): Promise<AzureDevOpsConnectionRecord | null>
  listForOrg(orgId: string): Promise<AzureDevOpsConnectionRecord[]>
  listBySource(source: AzureDevOpsCredentialSource): Promise<AzureDevOpsConnectionRecord[]>
  /** The AgentConnect organization that holds an Azure DevOps organization, if any. */
  holderOfInstance(organizationInstanceId: string): Promise<string | null>
  /** Swap the sealed secret and advance the epoch in ONE transaction; the identity must not change. */
  replaceSecret(
    orgId: string,
    connectionId: string,
    identity: AzureDevOpsVerifiedIdentity,
    sealedSecret: string
  ): Promise<AzureDevOpsConnectionRecord | null>
  /** Advance the epoch alone (a rotated deployment secret), recording the fingerprint now in force. */
  advanceEpoch(connectionId: string, secretFingerprint: string): Promise<AzureDevOpsConnectionRecord | null>
  setState(
    connectionId: string,
    state: AzureDevOpsConnectionState,
    stateReason: AzureDevOpsDegradedReason | null
  ): Promise<AzureDevOpsConnectionRecord | null>
  /** Drop the row, its secret and its unreferenced bindings; `referenced` while a workspace or grant names a binding. */
  remove(orgId: string, connectionId: string): Promise<'removed' | 'referenced' | 'missing'>
}

export interface AzureDevOpsConnectionSecretStore {
  get(orgId: string, connectionId: string): Promise<string | null>
}

export type AzureDevOpsBindingState = 'ready' | 'runtime_degraded'

export interface AzureDevOpsRepositoryBindingRecord {
  id: string
  orgId: string
  connectionId: string
  /** The surrogate numeric id (§4): the repository's externalId everywhere. */
  repoId: bigint
  repositoryId: string
  projectId: string
  repoPath: string
  cloneUrl: string
  defaultBranch: string | null
  state: AzureDevOpsBindingState
  stateReason: AzureDevOpsDegradedReason | null
  /** The service hook subscriptions' health (§11.2), apart from `state`, which leases read; null when healthy or unhooked. */
  hookReason: AzureDevOpsHookReason | null
  lastVerifiedDeliveryAt: Date | null
  createdAt: Date
}

/** Why a binding's subscriptions are not known to deliver (§11.1, §11.2). */
export type AzureDevOpsHookReason =
  'webhook_unverified' | 'triggers_not_allowed' | 'relay_url_unconfigured' | 'subscriptions_failed'

/** The repository facts a binding is created or refreshed from, as the identity read them (§5). */
export interface AzureDevOpsRepositoryFacts {
  repositoryId: string
  projectId: string
  organizationInstanceId: string
  repoPath: string
  cloneUrl: string
  defaultBranch: string | null
}

export interface AzureDevOpsRepositoryBindingRepo {
  /** The surrogate ids already allocated for these repository GUIDs; nothing is allocated. */
  identitiesOf(repositoryIds: readonly string[]): Promise<Map<string, bigint>>
  /** Identity, claim, catalog row and binding in ONE transaction (an existing binding is refreshed); another organization's claim throws. */
  bind(input: { orgId: string; connectionId: string; facts: AzureDevOpsRepositoryFacts }): Promise<{
    binding: AzureDevOpsRepositoryBindingRecord
    created: boolean
    /** An existing binding whose path or clone URL this bind changed: a rename to converge. */
    pathChanged: boolean
  }>
  get(orgId: string, bindingId: string): Promise<AzureDevOpsRepositoryBindingRecord | null>
  byRepo(orgId: string, connectionId: string, repoId: bigint): Promise<AzureDevOpsRepositoryBindingRecord | null>
  listForOrg(orgId: string): Promise<AzureDevOpsRepositoryBindingRecord[]>
  listForConnection(orgId: string, connectionId: string): Promise<AzureDevOpsRepositoryBindingRecord[]>
  /** Move a connection's bindings to `runtime_degraded`, or back to `ready`; `fromReasons` limits it, and `repository_unavailable` bindings are never touched. */
  setStateForConnection(
    connectionId: string,
    state: AzureDevOpsBindingState,
    stateReason: AzureDevOpsDegradedReason | null,
    fromReasons?: readonly AzureDevOpsDegradedReason[]
  ): Promise<number>
  setState(
    bindingId: string,
    state: AzureDevOpsBindingState,
    stateReason: AzureDevOpsDegradedReason | null
  ): Promise<AzureDevOpsRepositoryBindingRecord | null>
  /** Remove under the binding's row lock; `referenced` while a workspace or grant names it. */
  remove(orgId: string, bindingId: string): Promise<'removed' | 'referenced' | 'missing'>
  /** Every binding of the surrogate id in the organization, one per connection that binds it. */
  listForRepo(orgId: string, repoId: bigint): Promise<AzureDevOpsRepositoryBindingRecord[]>
  /** Every binding of the surrogate id on the deployment; the claim keeps them in one organization. */
  listForRepoUnscoped(repoId: bigint): Promise<AzureDevOpsRepositoryBindingRecord[]>
}

/** The binding's service hook keys (§11.2), opened; relay-only material, never logged or sent to a daemon. */
export interface AzureDevOpsHookKeys {
  current: string
  generation: bigint
  next: string | null
  previous: string | null
  previousExpiresAt: Date | null
}

/** One recorded service hook subscription (§11.2). */
export interface AzureDevOpsHookSubscriptionRecord {
  id: string
  bindingId: string
  subscriptionId: string
  kind: AzureDevOpsDeliveryKind
  status: string | null
  /** The key generation the last acknowledged create or PUT carried. */
  keyGeneration: bigint
}

/** The binding's subscriptions, keys and hook state (§11.2): the convergence, rotation and promotion read and write only these. */
export interface AzureDevOpsHookRepo {
  keys(orgId: string, bindingId: string): Promise<AzureDevOpsHookKeys | null>
  /** Seal a first current key; an existing one is kept. */
  ensureKeys(orgId: string, bindingId: string, current: string): Promise<AzureDevOpsHookKeys>
  /** Seal the next key unless a rotation is already under way. */
  beginRotation(orgId: string, bindingId: string, next: string): Promise<AzureDevOpsHookKeys>
  /** The barrier (§11.2): promote next to current only when every recorded subscription carries it; null when it did not. */
  promoteIfSwitched(orgId: string, bindingId: string, previousExpiresAt: Date): Promise<AzureDevOpsHookKeys | null>
  /** Forget a previous key whose window closed. */
  dropExpiredPrevious(orgId: string, bindingId: string, now: Date): Promise<boolean>
  deleteKeys(orgId: string, bindingId: string): Promise<void>
  subscriptions(bindingId: string): Promise<AzureDevOpsHookSubscriptionRecord[]>
  /** Recorded the moment Azure DevOps acknowledges the create. */
  recordSubscription(input: {
    bindingId: string
    subscriptionId: string
    kind: AzureDevOpsDeliveryKind
    status: string | null
    keyGeneration: bigint
  }): Promise<AzureDevOpsHookSubscriptionRecord>
  /** Recorded the moment Azure DevOps acknowledges a PUT, or a read observes a status. */
  updateSubscription(id: string, patch: { status?: string | null; keyGeneration?: bigint }): Promise<void>
  removeSubscription(id: string): Promise<void>
  setHookState(
    bindingId: string,
    patch: { hookReason?: AzureDevOpsHookReason | null; lastVerifiedDeliveryAt?: Date | null }
  ): Promise<void>
  /** Take the binding's subscription lease; false while a live peer holds it. */
  acquireLease(bindingId: string, owner: string, until: Date, now: Date): Promise<boolean>
  releaseLease(bindingId: string, owner: string): Promise<void>
  markConvergeOwed(bindingId: string, at: Date | null): Promise<void>
  /** Bindings with recorded subscriptions or an owed convergence, for the sweep. */
  listHooked(limit: number): Promise<AzureDevOpsRepositoryBindingRecord[]>
}

/** The managed webhook's sealed signing keys (§7): the current one and, mid-rotation, its successor. */
export interface GiteaWebhookSigningKeys {
  current: string
  next: string | null
}

export interface GiteaWebhookSecretStore {
  put(orgId: string, bindingId: string, keys: GiteaWebhookSigningKeys): Promise<void>
  get(orgId: string, bindingId: string): Promise<GiteaWebhookSigningKeys | null>
  delete(orgId: string, bindingId: string): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// CodeHostReviewLeaseRepo — the formal-review publication lease, its single-use
// operation ledger, and the body-free attempt outcome store
// (gitlab-com-integration.md §15.1, §15.2). Every durable transition here is a
// compare-and-swap under the subject's advisory lock; the transfer rules
// themselves are pure (`domain/code-host-review.ts`).
// ───────────────────────────────────────────────────────────────────────────

/** The provider-side subject a lease serializes: one merge request, one publisher. */
export interface CodeHostReviewSubject {
  provider: string
  projectExternalId: bigint
  mergeRequestIid: number
  serviceAccountExternalId: bigint
}

export interface CodeHostReviewLeaseRecord extends CodeHostReviewSubject {
  id: string
  orgId: string
  fence: bigint
  attemptId: string | null
  ownerDaemonId: DaemonId | null
  agentId: AgentId | null
  hookId: HookId | null
  deliveryKey: string | null
  event: string | null
  verdict: string | null
  headSha: string | null
  phase: CodeHostReviewLeasePhase
  leaseUntil: Date | null
  lockedReason: CodeHostReviewLockReason | null
  /** The owner attempt's marker key material (hex), kept for the lock exit (gitea-integration.md §10.3). */
  markerSeed: string | null
}

export interface CodeHostReviewAcquireInput {
  subject: CodeHostReviewSubject
  orgId: string
  attemptId: string
  daemonId: DaemonId
  agentId: AgentId
  hookId: HookId
  deliveryKey: string
  event: string
  verdict: string
  headSha: string
  leaseUntil: Date
  now: Date
  markerSeed?: string
}

/** `held` is ordinary contention; `locked` is the indefinite fail-closed state, with the record it retains. */
export type CodeHostReviewAcquireResult =
  | { outcome: 'acquired'; lease: CodeHostReviewLeaseRecord; condition: CodeHostReviewTransferCondition | 'fresh' }
  | { outcome: 'idempotent'; lease: CodeHostReviewLeaseRecord }
  | { outcome: 'held'; lease: CodeHostReviewLeaseRecord }
  | {
      outcome: 'locked'
      lease: CodeHostReviewLeaseRecord
      lock: CodeHostReviewLockReason | null
      retained: CodeHostReviewOperationRecord | null
    }

/** The lock's one exit: the locked owner's retained record, named by a refused daemon that found its object. */
export interface CodeHostReviewIdentifyInput {
  subject: CodeHostReviewSubject
  orgId: string
  attemptId: string
  fence: bigint
  recordId: string
  /** Already encoded as `"<kind>:<numeric id>"`; the repository refuses anything else. */
  externalRef: string
  now: Date
}

/** `retained` means the effect is recorded but another record still holds the attempt; `mismatch` changed nothing. */
export type CodeHostReviewIdentifyResult = { outcome: 'released' | 'retained' | 'not_locked' | 'mismatch' }

export interface CodeHostReviewOperationRecord {
  id: string
  leaseId: string
  orgId: string
  attemptId: string
  fence: bigint
  ordinal: number
  kind: CodeHostReviewOpKind
  method: CodeHostReviewOpMethod
  target: string
  state: CodeHostReviewOpState
  startToken: string | null
  responseStatus: number | null
  responseExternalId: string | null
  resultCode: string | null
}

export interface CodeHostReviewIssueInput {
  attemptId: string
  orgId: string
  fence: bigint
  daemonId: DaemonId
  kind: CodeHostReviewOpKind
  method: CodeHostReviewOpMethod
  target: string
  ordinal: number
  now: Date
}

export interface CodeHostReviewAdvanceInput {
  attemptId: string
  orgId: string
  fence: bigint
  daemonId: DaemonId
  recordId: string
  now: Date
}

/** Every ledger refusal is terminal for that record; none of them is a retry hint. */
export type CodeHostReviewOpFailure =
  | { failure: 'no_lease' }
  | { failure: 'not_owner' }
  | { failure: 'stale_fence' }
  | { failure: 'lease_closed' }
  | { failure: 'no_record' }
  | { failure: 'permit_conflict' }
  | { failure: 'transition'; reason: CodeHostReviewOpRefusal }

export type CodeHostReviewOpResult =
  { outcome: 'ok'; record: CodeHostReviewOperationRecord; phase: CodeHostReviewLeasePhase } | CodeHostReviewOpFailure

/** The lease is resolved by `attemptId`; every other field is re-checked against it. */
export interface CodeHostReviewOutcomeInput {
  attemptId: string
  orgId: string
  hookId: HookId
  deliveryKey: string
  provider: string
  projectExternalId: bigint
  mergeRequestIid: number
  daemonId: DaemonId
  event: string
  verdict: string
  headSha: string
  state: CodeHostReviewState
  /** Already encoded as `"<kind>:<numeric id>"`; the repository refuses anything else. */
  externalIds: string[]
  now: Date
}

export type CodeHostReviewOutcomeResult =
  | { outcome: 'recorded'; phase: CodeHostReviewLeasePhase }
  | { outcome: 'idempotent'; phase: CodeHostReviewLeasePhase }
  | { outcome: 'not_owner' }
  | { outcome: 'conflict' }

export interface CodeHostReviewLeaseRepo {
  /** CAS acquisition under the subject's advisory lock; bumps the fence on every win. */
  acquire(input: CodeHostReviewAcquireInput): Promise<CodeHostReviewAcquireResult>
  /** Owner-only extension; a stale fence or a foreign daemon renews nothing. */
  renew(input: {
    attemptId: string
    orgId: string
    fence: bigint
    daemonId: DaemonId
    leaseUntil: Date
  }): Promise<CodeHostReviewLeaseRecord | null>
  byAttempt(attemptId: string): Promise<CodeHostReviewLeaseRecord | null>
  bySubject(subject: CodeHostReviewSubject): Promise<CodeHostReviewLeaseRecord | null>
  issueOperation(input: CodeHostReviewIssueInput): Promise<CodeHostReviewOpResult>
  startOperation(input: CodeHostReviewAdvanceInput & { startToken: string }): Promise<CodeHostReviewOpResult>
  settleOperation(
    input: CodeHostReviewAdvanceInput & { outcome: CodeHostReviewOpOutcome }
  ): Promise<CodeHostReviewOpResult>
  returnOperationUnused(input: CodeHostReviewAdvanceInput): Promise<CodeHostReviewOpResult>
  /** Persist the terminal classification and release or lock the lease with it. */
  recordOutcome(input: CodeHostReviewOutcomeInput): Promise<CodeHostReviewOutcomeResult>
  /** The lock's one exit (gitea-integration.md §10.3): settle the retained record by its object and re-record the effect; any daemon of the org may bring it. */
  identifyLocked(input: CodeHostReviewIdentifyInput): Promise<CodeHostReviewIdentifyResult>
}

// ───────────────────────────────────────────────────────────────────────────
// AgentRepoAuthorizationRepo — explicit repo grants per agent
// (issue #457, agent-multi-repo-authorization.md). Anchored on the AGENT, never
// derived from hooks; `repoId` is the rename-immune match key. Subordinate to
// the agent in the visibility taxonomy (like HookDef): no visibility columns —
// access is gated by the owning agent's canView on the console surface, and the
// mint path reads it viewer-free (data-plane exemption, vis §9).
// ───────────────────────────────────────────────────────────────────────────

/** Three tiers (vs GitAccess's two): `comment` = contents:read + issues/PR:write,
 *  the hook write-back shape — see the clamp matrix in the design doc. */
export type RepoAccess = 'read' | 'comment' | 'write'
/** The wire spelling; the Prisma enum maps `on_demand` to this value. */
export type RepoMaterialization = 'always' | 'decision' | 'on-demand'

/** Why re-attestation stopped honoring a grant (agent-multi-repo-authorization.md, Re-attestation). */
export type RepoGrantStaleReason = 'access_lost' | 'identity_unlinked' | 'attester_removed' | 'repository_unreachable'

export interface AgentRepoAuthorizationRecord {
  id: string
  agentId: AgentId
  provider: CodeHostProvider // the host that numbers `repoId` — identity is (provider, repoId)
  repoId: bigint
  repoFullName: string // "owner/repo" as GitHub cases it, or a GitLab namespaced project path; refreshed on rename detection
  access: RepoAccess
  materialize: RepoMaterialization // how a session stands in the repository (multi-repository-workspaces.md decision 13)
  createdAt: Date
  createdBy: AgentCreator | null // audit: who authorized (identity-assertion subject)
  attestedByUserId: string | null // who vouched for the current tier; re-attestation re-checks this member
  stale: { since: Date; reason: RepoGrantStaleReason } | null // set while re-attestation does not honor the grant
  /** An `azure-devops` grant's connection and routing (azure-devops-integration.md §3.2, §4); absent on every other host. */
  connectionId?: string
  azureDevOps?: AzureDevOpsRepoRouting
}

/** A stale grant carries no authority: every mint, spec projection and gate reads it as absent. */
export function isHonoredRepoGrant(row: Pick<AgentRepoAuthorizationRecord, 'stale'>): boolean {
  return !row.stale
}

/** The attester and tier one re-attestation checked; its verdict applies only while both still hold. */
export interface RepoGrantAttestationSubject {
  attestedByUserId: string | null
  access: RepoAccess
}

export interface AgentRepoAuthorizationRepo {
  /** Insert a grant. Serialized with workspace-id repair and projection cleanup;
   *  App-backed workspaces reject an implicit workspace match, while manual
   *  GitHub workspaces may explicitly grant that repo and scratch workspaces
   *  may grant any covered repo. */
  create(input: {
    agentId: AgentId
    provider: CodeHostProvider
    repoId: bigint
    repoFullName: string
    access: RepoAccess
    materialize?: RepoMaterialization // absent ⇒ always
    createdByUserId?: string // also the first attester
    attestedAt?: Date // when the creator's access was checked; absent ⇒ never checked
    connectionId?: string // required for an `azure-devops` grant, whose binding it names
  }): Promise<AgentRepoAuthorizationRecord>
  get(id: string): Promise<AgentRepoAuthorizationRecord | null>
  /** The agent's grants, stale ones included — the console card AND the mint-gate read (viewer-free). */
  listForAgent(agentId: AgentId): Promise<AgentRepoAuthorizationRecord[]>
  /** Every grant in the organization over one numeric repository — who still consumes a binding (gitea-integration.md §6). */
  listForRepository(orgId: OrgId, provider: CodeHostProvider, repoId: bigint): Promise<AgentRepoAuthorizationRecord[]>
  /** Raise a grant's capability tier after the caller's GitHub access is re-checked; a tier at or above `access` is left as is. */
  updateAccess(id: string, access: RepoAccess): Promise<AgentRepoAuthorizationRecord | null>
  /** Raise a grant, or attest a stale one at its own tier: the caller becomes the attester, and `restored` says this write honored a stale grant again. */
  raiseAttested(
    id: string,
    access: RepoAccess,
    attestation: { userId: string; at: Date }
  ): Promise<{ row: AgentRepoAuthorizationRecord; restored: boolean } | null>
  /** Take the grant whose last re-attestation is oldest and before `checkedBefore`, stamping it checked at `now`. */
  claimDueForReattestation(
    provider: CodeHostProvider,
    checkedBefore: Date,
    now: Date
  ): Promise<(AgentRepoAuthorizationRecord & { orgId: OrgId }) | null>
  /** Make an org's grants suspended as `repository_unreachable` due for re-attestation at once; returns how many. */
  requeueUnreachable(provider: CodeHostProvider, orgId: OrgId): Promise<number>
  /** Record a verdict (null = held) for `subject`; true when the grant's honored state flipped and the spec was advanced. */
  recordAttestation(
    id: string,
    subject: RepoGrantAttestationSubject,
    verdict: RepoGrantStaleReason | null,
    at: Date
  ): Promise<boolean>
  /** Change how sessions stand in the repository; projected, so it advances the agent's config revision. */
  updateMaterialize(id: string, materialize: RepoMaterialization): Promise<AgentRepoAuthorizationRecord | null>
  /** Best-effort display refresh when the mint gate detects a rename (repoId match
   *  through the slow path); never fails the mint. */
  updateFullName(id: string, repoFullName: string): Promise<void>
  remove(id: string): Promise<void>
  /** Atomically tombstone every durable Check for this numeric repository and
   * remove the grant under the same projection lifecycle lock. If the numeric
   * repo is now the workspace, remove only the redundant grant: workspace
   * authority remains live, so its projections must not be tombstoned. */
  removeWithReviewProjectionCleanup(
    id: string,
    agentId: AgentId,
    provider: CodeHostProvider,
    repoId: bigint,
    at: Date,
    desiredState: string
  ): Promise<void>
}

// Installation grants (agent-multi-repo-authorization.md decision 10): every repository one claimed installation covers.

/** The two ways a grant may materialize (multi-repository-workspaces.md decision 14): never `always`. */
export type InstallationMaterialization = Exclude<RepoMaterialization, 'always'>

export interface AgentInstallationAuthorizationRecord {
  id: string
  agentId: AgentId
  provider: 'github' // GitHub-only in this version
  installationId: bigint // GitHub-side installation id; the organization's claim is re-checked on every use
  accountLogin: string // display, projected onto the spec
  access: RepoAccess
  materialize: InstallationMaterialization
  createdAt: Date
  createdBy: AgentCreator | null
}

/** Every write that changes the projection (all of them) advances the owning agent's config revision in the same transaction. */
export interface AgentInstallationAuthorizationRepo {
  create(input: {
    agentId: AgentId
    installationId: bigint
    accountLogin: string
    access: RepoAccess
    materialize?: InstallationMaterialization // absent ⇒ on-demand
    createdByUserId?: string
  }): Promise<AgentInstallationAuthorizationRecord>
  get(id: string): Promise<AgentInstallationAuthorizationRecord | null>
  /** The agent's grants, oldest first — the console list AND the mint-gate read (viewer-free). */
  listForAgent(agentId: AgentId): Promise<AgentInstallationAuthorizationRecord[]>
  /** Raise the tier and/or change materialization in one transaction (a tier at or above `access` is left as is); null when the row is gone. */
  update(
    id: string,
    patch: { access?: RepoAccess; materialize?: InstallationMaterialization }
  ): Promise<AgentInstallationAuthorizationRecord | null>
  /** Best-effort display refresh from the installation row; never fails a mint. */
  updateAccountLogin(id: string, accountLogin: string): Promise<void>
  /** False when no such row existed. */
  remove(id: string): Promise<boolean>
}

// ───────────────────────────────────────────────────────────────────────────
// BotSecretStore (C5) — the ONLY read/write path for token material.
// Every value passes through the configured SecretCipher: `none` stores
// plaintext, while an encrypting provider stores ciphertext without changing
// routes, protocol, or the daemon.
// ───────────────────────────────────────────────────────────────────────────

/** Secret material for one bot. `appToken` is Slack Socket Mode's app-level token
 *  or a Feishu/Lark App ID paired with `botToken`'s App Secret. Feishu HTTP callback
 *  credentials are optional for compatibility with existing platform rows. Every
 *  value is stored through the same cipher boundary. */
/** A conversation archive's server address and access token, sealed as one value so the token is never sent to another host. */
export interface BotArchiveCredential {
  serverUrl: string
  token: string
}

/** A WeCom self-built app's enterprise id and secret, sealed as one value with the bot it serves. */
export interface BotAppCredential {
  corpId: string
  secret: string
}

export interface BotSecretMaterial {
  botToken: string
  appToken: string | null
  signingSecret: string | null
  verificationToken?: string | null
  encryptKey?: string | null
  /** Read back by `get`; written only through {@link BotSecretStore.setArchive}, so a credential write never touches it. */
  archive?: BotArchiveCredential | null
  /** Read back by `get`; written only through {@link BotSecretStore.setApp}. */
  app?: BotAppCredential | null
}

export interface BotSecretStore {
  put(orgId: OrgId, botId: BotId, material: BotSecretMaterial): Promise<void>
  get(orgId: OrgId, botId: BotId): Promise<BotSecretMaterial | null>
  delete(orgId: OrgId, botId: BotId): Promise<void>
  /** Replace or clear the archive credential alone; false when the bot has no stored credential. Org-fenced. */
  setArchive(orgId: OrgId, botId: BotId, archive: BotArchiveCredential | null): Promise<boolean>
  /** Replace or clear the app credential alone; false when the bot has no stored credential. Org-fenced. */
  setApp(orgId: OrgId, botId: BotId, app: BotAppCredential | null): Promise<boolean>
}

/** Outcome of a fenced revocation: `applied: false` ⇒ the report was stale and
 *  NOTHING was written, so the caller must skip its external effects too. */
export interface RevokeBotResult {
  applied: boolean
  /** Installs this revocation flipped (empty when refused or already revoked) —
   *  the worklist for pulling send-only specs off member daemons. */
  integrationIds: IntegrationId[]
}

/**
 * The two credential-lifecycle transitions of a shared bot, each ATOMIC and
 * mutually serialized (preset-agents.md §5.3). Both span two tables and are
 * fenced by `bot.credentialRevision`; committing their halves separately opens
 * windows the fence cannot see (a fresh token under a stale generation; a
 * revocation flipping an install a concurrent re-install just activated). Both
 * write the `bot` row, so its row lock also orders install against revoke.
 *
 * Callers use THIS port, not `BotSecretStore.put` + `BotRepo.bumpCredential` /
 * `revokeIfCurrent` in sequence.
 */
export interface BotCredentialWriter {
  /** A fresh credential landed (platform re-install / rotation): store it and
   *  advance the generation as one step. A bot-bound Settings reinstall may
   *  also restore only memberships revoked with the credential being replaced;
   *  all three writes remain one transaction. Returns the new revision. */
  install(
    orgId: OrgId,
    botId: BotId,
    material: BotSecretMaterial,
    at: Date,
    options?: { restoreRevokedMemberships?: boolean }
  ): Promise<number>
  /** Replace the signing secret alone while the bot still carries `fence.revision` and is not revoked; null ⇒ it moved and nothing was written. */
  restampSigningSecret(
    orgId: OrgId,
    botId: BotId,
    signingSecret: string,
    at: Date,
    fence: { revision: number }
  ): Promise<number | null>
  /** Apply a definitive revocation behind its generation fence, recording how it was learned and flipping the bot and its active installs together. */
  revoke(
    botId: BotId,
    at: Date,
    fence: { revision?: number; eventAt?: Date },
    record: BotRevocationRecord
  ): Promise<RevokeBotResult>
}

// ───────────────────────────────────────────────────────────────────────────
// AgentSecretStore — the ONLY read/write path for an agent's write-only secret
// env vars (`agent_secret`, row-per-key). Same seam/discipline as BotSecretStore:
// values never ride the AgentRecord (accidental-serialization guard) and every
// value passes through the configured SecretCipher. `none` is identity storage;
// an encrypting provider supplies at-rest encryption.
// ───────────────────────────────────────────────────────────────────────────

/** A live secret's write (capability-requests.md §4.9.2): fetched at use time, never in the child's environment. */
export interface LiveSecretInput {
  value: string
  delivery: 'live'
  description?: string
}

/** One secret key's PATCH value: a string sets a spawn-time secret, a {@link LiveSecretInput} a live one, `null` deletes either. */
export type SecretPatchValue = string | LiveSecretInput | null

/** A live secret as `AgentSpec.liveSecrets` ships it. NEVER DTO the value. */
export interface LiveSecret {
  name: string
  value: string
  description?: string
}

export interface AgentSecretStore {
  /** PATCH-merge, key-by-key: a string value sets/replaces that secret, `null`
   *  deletes it, an omitted key is left untouched (the client never holds values).
   *  This is the standalone row primitive — REST create/PATCH go through
   *  {@link AgentConfigWriter} so the agent row and its secrets commit atomically. */
  merge(orgId: OrgId, agentId: AgentId, patch: Record<string, SecretPatchValue>): Promise<void>
  /** Every spawn-time secret of one agent ({} when none) — the wire-projection read
   *  (agent/upsert, register/ok roster, agent/activate). NEVER DTO this. */
  get(orgId: OrgId, agentId: AgentId): Promise<Record<string, string>>
  /** Spawn-time key names only (sorted), batched for list DTOs — never touches values. */
  keys(orgId: OrgId, agentIds: readonly AgentId[]): Promise<Map<string, string[]>>
  /** The agent's live secrets with their values, for `AgentSpec.liveSecrets` alone. NEVER DTO this. */
  live(orgId: OrgId, agentId: AgentId): Promise<LiveSecret[]>
  /** Live secrets' names and descriptions (sorted), batched for DTOs — never touches values. */
  liveInfo(
    orgId: OrgId,
    agentIds: readonly AgentId[]
  ): Promise<Map<string, { name: string; description: string | null }[]>>
}

/**
 * Transactional unit-of-work for an agent's durable configuration: the agent
 * row mutation and its secret-row mutations commit atomically, so a failure
 * between them can never leave a partially-updated definition for reconcile to
 * replicate. Values pass through the configured SecretCipher BEFORE the
 * transaction opens; the prepared stored form is plaintext under `none` and
 * ciphertext under an encrypting provider.
 */
export interface AgentConfigWriter {
  /** Create the agent row + its initial secret rows in one transaction
   *  (fenced per {@link AgentRepo.create}). */
  create(input: CreateAgentInput, secrets?: Record<string, string>, opts?: AgentCreateOpts): Promise<AgentRecord>
  /** Apply a PATCH: secret merge (see {@link AgentSecretStore.merge} semantics)
   *  + row update in one transaction (fenced per {@link AgentRepo.update},
   *  including its org fence). */
  update(
    orgId: OrgId,
    agentId: AgentId,
    patch: UpdateAgentInput,
    secrets?: Record<string, SecretPatchValue>,
    opts?: AgentUpdateOpts
  ): Promise<AgentRecord>
}

// ───────────────────────────────────────────────────────────────────────────
// ThreadAffinityStore (slack-http-mode §10) — durable per-sessionKey thread
// affinity for http-transport shared bots. Epoch-free, multi-relay (NOT the
// fencing-heavy Assignment table): (botId, sessionKey)→{agentId, daemonId}. The
// CP is the single writer; relays report via rc/thread-assign and pull on miss
// via rc/thread-lookup.
// ───────────────────────────────────────────────────────────────────────────

export interface ThreadAffinityStore {
  upsert(botId: BotId, sessionKey: string, agentId: AgentId, daemonId: DaemonId): Promise<void>
  get(botId: BotId, sessionKey: string): Promise<{ agentId: AgentId; daemonId: DaemonId } | null>
  listForBot(botId: BotId): Promise<{ sessionKey: string; agentId: AgentId; daemonId: DaemonId }[]>
  upsertParticipant(botId: BotId, sessionKey: string, agentId: AgentId, daemonId: DaemonId): Promise<void>
  participants(botId: BotId, sessionKey: string): Promise<Array<{ agentId: AgentId; daemonId: DaemonId }>>
  participantsForBot(botId: BotId): Promise<Array<{ sessionKey: string; agentId: AgentId; daemonId: DaemonId }>>
}

// ───────────────────────────────────────────────────────────────────────────
// SlackInstallStore (C5/C6) — short-lived pending rows for the config-token
// auto-install funnel (docs/designs/slack-install-smoothing.md §Tier B). Holds the
// manifest-created app's client credentials + the OAuth-obtained bot token until
// `finalize`; `clientSecret`/`botToken` are read ONLY here, NEVER in a DTO. The
// row `id` doubles as the unforgeable OAuth `state`.
// ───────────────────────────────────────────────────────────────────────────

export interface CreateSlackInstallInput {
  id: string // == OAuth state (random uuid)
  orgId: OrgId
  agentId: AgentId
  appId: string
  clientId: string
  clientSecret: string
  name?: string
  /** Which finalize path this install takes (default socket). */
  transport?: SlackTransport
  /** http: the signing secret captured from apps.manifest.create; null for socket. */
  signingSecret?: string | null
  createdByUserId?: string
}

/** Domain view of a `slack_install` row. Carries secret material — never DTO'd. */
export interface SlackInstallRecord {
  id: string
  orgId: OrgId
  agentId: AgentId
  appId: string
  clientId: string
  clientSecret: string
  botToken: string | null // xoxb-…, backfilled by the OAuth callback
  name: string | null
  transport: SlackTransport // socket|http — chooses the finalize path
  signingSecret: string | null // http: captured at app-create; used at finalize
  createdByUserId: string | null
  createdAt: Date
}

export interface SlackInstallStore {
  create(input: CreateSlackInstallInput): Promise<SlackInstallRecord>
  get(orgId: OrgId, id: string): Promise<SlackInstallRecord | null>
  /** The OAuth callback resolves a pending install by its unforgeable `state`
   *  before any org context exists — the state token is the authority there
   *  (org-scoped-data-layer.md §4). Callers take the org from the row. */
  getUnscoped(id: string): Promise<SlackInstallRecord | null>
  /** Backfill the OAuth-obtained bot token (xoxb) on the callback. False ⇒ row gone. */
  setBotToken(orgId: OrgId, id: string, botToken: string): Promise<boolean>
  delete(orgId: OrgId, id: string): Promise<void>
  /** TTL sweep: delete pending rows created before `staleBefore`; returns the count. */
  reapExpired(staleBefore: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// SlackPlatformInstallStore — pending installs of the PLATFORM-published
// (distributed) Slack app (preset-agents.md §5.3). No credentials here — those
// are deployment env config; the row only binds the OAuth `state` to tenancy.
// The `id` doubles as the unforgeable OAuth `state`; rows are TTL-reaped
// alongside slack_install.
// ───────────────────────────────────────────────────────────────────────────

export type SlackPlatformInstallStatus = 'pending' | 'completed' | 'failed'

export interface SlackPlatformInstallRecord {
  id: string // == OAuth state (random uuid)
  orgId: OrgId | null
  // Null for public installs before binding and for reauthorization that preserves existing memberships.
  agentId: AgentId | null
  /** Terminal state of the OAuth round trip — the console's completion signal. */
  status: SlackPlatformInstallStatus
  /** Short code (same note the callback's close page shows) when `failed`. */
  failureReason: string | null
  /** Required bot scopes the workspace authorization did not grant, when
   *  `failureReason` is 'missing_scopes'. Empty on every other outcome. */
  missingScopes: string[]
  /** Expected Bot fence for Settings reauthorization, or the resulting Bot once
   *  a generic install completes. */
  botId: string | null
  createdByUserId: string | null
  createdAt: Date
  settledAt: Date | null
}

export interface SlackPlatformInstallStore {
  create(input: {
    id: string
    orgId?: OrgId
    agentId?: AgentId
    /** Bind OAuth to an existing platform Bot/workspace without changing membership. */
    botId?: BotId
    createdByUserId?: string
  }): Promise<SlackPlatformInstallRecord>
  get(id: string): Promise<SlackPlatformInstallRecord | null>
  /**
   * Record the terminal outcome of the OAuth round trip. Deliberately NOT a
   * delete: the row is the signal the console polls, and a successful
   * RE-authorization creates no new integration, so "an integration appeared"
   * cannot distinguish success from a still-open tab. Only ever settles a
   * `pending` row (a double callback keeps the first outcome).
   */
  settle(
    id: string,
    outcome:
      | { status: 'completed'; botId?: string }
      // `missingScopes` accompanies the 'missing_scopes' reason so the console's
      // poll can name the permissions rather than just the failure.
      | { status: 'failed'; failureReason: string; missingScopes?: readonly string[] }
  ): Promise<void>
  delete(id: string): Promise<void>
  /** TTL sweep: delete rows created before `staleBefore` (settled or not — a
   *  settled row has already been observed, or the tab is long gone). */
  reapExpired(staleBefore: Date): Promise<number>
}

export interface SlackWorkspaceInstallRecord {
  id: string
  appId: string
  teamId: string
  teamName: string | null
  botUserId: string
  installerUserId: string
  botToken: string
  grantedScopes: string[]
  credentialRevision: number
  installedAt: Date
}

export interface SlackWorkspaceInstallStore {
  put(
    input: Omit<SlackWorkspaceInstallRecord, 'id' | 'credentialRevision' | 'installedAt'>
  ): Promise<SlackWorkspaceInstallRecord>
  get(id: string): Promise<SlackWorkspaceInstallRecord | null>
  list(): Promise<SlackWorkspaceInstallRecord[]>
  claim(input: {
    id: string
    revision: number
    orgId: OrgId
    agentId: AgentId
    userId: string
    signingSecret: string
  }): Promise<BotId | null>
  revoke(id: string, fence: { revision?: number; eventAtMs?: number }): Promise<boolean>
}

// ───────────────────────────────────────────────────────────────────────────
// FeishuAppRegistrationStore — resumable one-click app registration. Device
// cursor and provisional App Secret are encrypted behind the implementation;
// terminal settlement clears both. A short claim leases provider/finalize work
// to one CP replica at a time.
// ───────────────────────────────────────────────────────────────────────────

export type FeishuAppRegistrationStatus = 'pending' | 'authorized' | 'completed' | 'failed'

export interface FeishuAppRegistrationRecord {
  id: string
  targetKey: string | null
  orgId: OrgId
  agentId: AgentId
  requestedName: string | null
  fallbackRegion: FeishuRegion
  transport: SlackTransport
  authorizationUrl: string
  providerDomain: string
  deviceCode: string | null
  intervalMs: number
  nextPollAt: Date
  expiresAt: Date
  status: FeishuAppRegistrationStatus
  failureReason: string | null
  appId: string | null
  appSecret: string | null
  resolvedRegion: FeishuRegion | null
  botId: BotId
  integrationId: IntegrationId
  createdByUserId: string | null
  claimToken: string | null
  claimedUntil: Date | null
  createdAt: Date
  settledAt: Date | null
}

export interface CreateFeishuAppRegistrationInput {
  id: string
  targetKey: string
  orgId: OrgId
  agentId: AgentId
  requestedName?: string
  fallbackRegion: FeishuRegion
  transport: SlackTransport
  authorizationUrl: string
  providerDomain: string
  deviceCode: string
  intervalMs: number
  nextPollAt: Date
  expiresAt: Date
  botId: BotId
  integrationId: IntegrationId
  createdByUserId: string
}

/**
 * The route-facing read is org-scoped; everything below it is SYSTEM-TIER
 * (org-scoped-data-layer.md §3.4). The polling/finalization methods are fenced
 * by the claim-token lease or the target reservation — a stronger axis than an
 * org — and run in a background worker that serves no tenant, so they take the
 * at-rest key scope from the row they just claimed rather than from a caller.
 */
export interface FeishuAppRegistrationStore {
  create(input: CreateFeishuAppRegistrationInput): Promise<FeishuAppRegistrationRecord>
  get(orgId: OrgId, id: string): Promise<FeishuAppRegistrationRecord | null>
  getActiveTarget(targetKey: string): Promise<FeishuAppRegistrationRecord | null>
  /** Atomically fail an expired open row and release its target reservation. */
  expire(id: string, now: Date): Promise<void>
  /** Clear an expired target reservation before a new begin call. */
  expireTarget(targetKey: string, now: Date): Promise<void>
  /** Lease due provider/finalization work to one replica. */
  claim(id: string, claimToken: string, now: Date, claimedUntil: Date): Promise<FeishuAppRegistrationRecord | null>
  release(
    id: string,
    claimToken: string,
    update: { providerDomain?: string; intervalMs: number; nextPollAt: Date }
  ): Promise<void>
  authorize(
    id: string,
    claimToken: string,
    input: { appId: string; appSecret: string; region: FeishuRegion }
  ): Promise<FeishuAppRegistrationRecord | null>
  /** Release a finalized-credential claim for a short-lived placement retry. */
  releaseAuthorized(id: string, claimToken: string): Promise<void>
  settle(
    id: string,
    claimToken: string,
    outcome: { status: 'completed' } | { status: 'failed'; failureReason: string }
  ): Promise<void>
  /** Delete terminal/expired rows whose secret-bearing window is over. */
  reapExpired(staleBefore: Date): Promise<number>
}

// MsTeamsAgentBotRequestStore — a member's request for a further agent's own Teams bot, pending the tenant
// administrator's approval (teams-integration.md §8.6.6). The member's refresh token is sealed at rest.
export type MsTeamsAgentBotRequestStatus = 'pending' | 'needs_sign_in' | 'rejected'

export interface MsTeamsAgentBotRequestRecord {
  id: string
  orgId: OrgId
  agentId: AgentId
  tenantId: string
  createdByUserId: string
  sponsorId: string
  identity: string
  catalogAppId: string
  teamIds: string[]
  appPackage: string
  botName: string
  refreshToken: string | null
  status: MsTeamsAgentBotRequestStatus
  reason: string | null
  checks: number
  nextCheckAt: Date
  createdAt: Date
}

export type CreateMsTeamsAgentBotRequestInput = Omit<
  MsTeamsAgentBotRequestRecord,
  'status' | 'reason' | 'checks' | 'createdAt' | 'refreshToken'
> & { refreshToken: string }

export interface MsTeamsAgentBotRequestStore {
  /** Open a request, replacing the agent's earlier one for the same tenant. */
  create(input: CreateMsTeamsAgentBotRequestInput): Promise<MsTeamsAgentBotRequestRecord>
  get(orgId: OrgId, id: string): Promise<MsTeamsAgentBotRequestRecord | null>
  listForAgent(orgId: OrgId, agentId: AgentId): Promise<MsTeamsAgentBotRequestRecord[]>
  /** Pending requests whose next check is due, oldest first, of any organization. */
  due(now: Date, limit: number): Promise<{ orgId: OrgId; id: string }[]>
  /** Requests opened before `before`, of any organization, for the expiry sweep. */
  openedBefore(before: Date, limit: number): Promise<{ orgId: OrgId; id: string }[]>
  /** Take the one check of a request until `until`; false while another holds it. */
  claim(orgId: OrgId, id: string, token: string, now: Date, until: Date): Promise<boolean>
  /** Whether the request still exists with `token` as its latest claim; an expired claim nobody replaced still holds. */
  holds(orgId: OrgId, id: string, token: string): Promise<boolean>
  /** Hand a claim back with what the check learned: the next check, a rotated token, or why it stopped. */
  release(
    orgId: OrgId,
    id: string,
    token: string,
    patch: {
      nextCheckAt: Date
      refreshToken?: string | null
      status?: MsTeamsAgentBotRequestStatus
      reason?: string | null
    }
  ): Promise<void>
  /** A new sign-in's token puts a stopped request back to pending, due at once. */
  resume(orgId: OrgId, id: string, refreshToken: string, now: Date): Promise<void>
  delete(orgId: OrgId, id: string): Promise<void>
}

// EmailAddressRepo — every address an Email integration has taken (email-integration.md §3), in use or retired; rows are never deleted.
export interface EmailAddressRepo {
  /** Whether the lower-cased address was ever taken. */
  taken(address: string): Promise<boolean>
  /** Record the address as taken; false when it already was, so one caller wins a race. */
  claim(address: string): Promise<boolean>
}

// WechatPendingLoginStore — a personal-WeChat QR login (wechat-integration.md §2.2). The login handle and the
// confirmed bot token are sealed at rest; every read and write is org-fenced.
export type WechatLoginState = 'waiting' | 'scanned' | 'verify_code' | 'authorized' | 'completed' | 'failed'

export interface WechatPendingLoginRecord {
  id: string
  targetKey: string | null
  orgId: OrgId
  agentId: AgentId
  botId: BotId | null
  requestedName: string | null
  createdByUserId: string
  qrcode: string | null
  qrUrl: string | null
  pollHost: string
  status: WechatLoginState
  failureReason: string | null
  botToken: string | null
  ilinkBotId: string | null
  ilinkUserId: string | null
  baseUrl: string | null
  integrationId: IntegrationId | null
  resultBotId: BotId | null
  expiresAt: Date
  createdAt: Date
  settledAt: Date | null
}

export interface CreateWechatPendingLoginInput {
  id: string
  targetKey: string
  orgId: OrgId
  agentId: AgentId
  botId?: BotId
  requestedName?: string
  createdByUserId: string
  qrcode: string
  qrUrl: string
  pollHost: string
  expiresAt: Date
}

export interface WechatPendingLoginStore {
  create(input: CreateWechatPendingLoginInput): Promise<WechatPendingLoginRecord>
  get(orgId: OrgId, id: string): Promise<WechatPendingLoginRecord | null>
  getActiveTarget(orgId: OrgId, targetKey: string): Promise<WechatPendingLoginRecord | null>
  /** Advance an open login (a new code, a redirect host, a scan); a settled one is left alone. */
  advance(
    orgId: OrgId,
    id: string,
    patch: { status: 'waiting' | 'scanned' | 'verify_code'; qrcode?: string; qrUrl?: string; pollHost?: string }
  ): Promise<void>
  /** Keep a confirmed login's bot token until its install lands, so a failed install is retried on the next poll. */
  authorize(
    orgId: OrgId,
    id: string,
    result: { botToken: string; ilinkBotId: string; ilinkUserId: string; baseUrl: string | null }
  ): Promise<void>
  /** Take the one install of a confirmed login until `until`; false while another poll holds it. */
  claim(orgId: OrgId, id: string, token: string, now: Date, until: Date): Promise<boolean>
  /** Hand a claim back after a failed install, so the next poll retries it. */
  release(orgId: OrgId, id: string, token: string): Promise<void>
  /** End a login, releasing its target and dropping the sealed handle and token. */
  settle(
    orgId: OrgId,
    id: string,
    outcome:
      { status: 'completed'; integrationId: IntegrationId; botId: BotId } | { status: 'failed'; failureReason: string },
    at: Date
  ): Promise<void>
  /** Delete logins created before `staleBefore`. */
  reapExpired(staleBefore: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// PresetAgentStore — per-org preset provisioning state (preset-agents.md §3.2).
// Rows are WRITTEN by the org-creation seam / the one-time backfill / the
// settle-stamp anchors (persistence-internal); this port is the READ surface for
// routes (the platform Slack install's default bind target) and, later, the
// onboarding checklist.
// ───────────────────────────────────────────────────────────────────────────

// The ONLY preset: the dedicated assistant preset was cancelled — assistant/admin
// capabilities are planned to fold into the general agent's webapp sessions instead.
export type PresetAgentKind = 'general'

export interface PresetAgentRecord {
  orgId: OrgId
  preset: PresetAgentKind
  /** Null once the preset agent was deleted (SetNull), or for a `skipped` row. */
  agentId: AgentId | null
  status: 'created' | 'skipped'
  /** First placement of any kind — or an explicit opt-out — stamps this; M1
   *  auto-placement only ever considers an unplaced, UNSTAMPED preset. */
  placementSettledAt: Date | null
  createdAt: Date
}

export interface PresetAgentStore {
  get(orgId: OrgId, preset: PresetAgentKind): Promise<PresetAgentRecord | null>
}

// ───────────────────────────────────────────────────────────────────────────
// SlackUserConfigStore (C5) — one user's stored App Configuration Token, scoped
// to an org (docs/designs/slack-install-smoothing.md §Tier B). PER-USER: the app
// `apps.manifest.create` builds belongs to whoever's token created it, so each
// initiator stores their own. Carries secret material behind the same seam as
// bot_secret; the tokens are read ONLY here, never in a DTO.
// ───────────────────────────────────────────────────────────────────────────

/** The token material + its rotation clock. Written on save and on each rotate. */
export interface SlackUserConfigMaterial {
  accessToken: string // xoxe.xoxp-…
  refreshToken: string | null // xoxe-… — null ⇒ access-only (no auto-rotate; re-enter after it expires)
  accessExpiresAt: Date // when accessToken expires (drives rotation / re-entry)
}

export interface SlackUserConfigRecord extends SlackUserConfigMaterial {
  orgId: OrgId
  userId: string
  updatedAt: Date
}

export interface SlackUserConfigStore {
  get(orgId: OrgId, userId: string): Promise<SlackUserConfigRecord | null>
  /** Upsert the caller's config (save from the console, or overwrite with a rotated pair). */
  put(orgId: OrgId, userId: string, material: SlackUserConfigMaterial): Promise<void>
  delete(orgId: OrgId, userId: string): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// The two Linear provider-owned stores (docs/designs/linear-integration.md §7.2).
// `LinearTokenStore` is the durable home of one connected workspace's rotating
// OAuth grant, carrying secret material behind the same cipher seam as
// bot_secret; `LinearInstallStateStore` is the connect funnel's nonce table and
// carries none.
// ───────────────────────────────────────────────────────────────────────────

/**
 * The CONNECTION identity a `linear_token` row is keyed by (§4.4) — the pair the
 * workspace Bot's D6 columns mirror (`externalAppId` = the deployment app's
 * client id, `externalTenantId` = the Linear organization id), org-scoped.
 *
 * Deliberately NOT the Bot row id: the grant is the workspace's authorization of
 * the app, so it is written by the OAuth callback BEFORE any Bot row exists, and
 * adding or removing a member agent never touches it.
 */
export interface LinearConnectionIdentity {
  orgId: OrgId
  clientId: string
  organizationId: string
}

/** One workspace's OAuth grant. Refresh ROTATES the refresh token, so both
 *  values are rewritten together on every persist. NEVER logged, never DTO'd. */
export interface LinearTokenMaterial {
  accessToken: string // ≤24 h
  refreshToken: string | null // null ⇒ nothing to rotate with (re-connect required)
  expiresAt: Date
}

export interface LinearTokenRecord extends LinearTokenMaterial {
  orgId: OrgId
  clientId: string
  organizationId: string
  updatedAt: Date
}

/**
 * What {@link LinearTokenStore.rotate}'s compare-and-set found. `gone` and `superseded` are not
 * failures — they are the world having moved on, and each names what it moved to.
 */
export type LinearTokenRotation =
  /** The rotation landed on the row the flight read. */
  | { outcome: 'rotated' }
  /** A newer grant is in place (a reconnect, or a peer instance's rotate); the rotation was discarded. */
  | { outcome: 'superseded'; current: LinearTokenRecord }
  /** The row is gone — disconnected or swept. Nothing was written, and nothing may be. */
  | { outcome: 'gone' }

/**
 * A `linear_token` row no Bot in its OWN organization references any more (§7.1) — the sweeper's
 * unit of work. Selection is org-scoped and revocation is not, so the row carries both answers.
 */
/**
 * One sweep candidate. It carries NO global ownership answer on purpose: whether an upstream revoke
 * is safe is a question about other organizations, and any answer computed at listing time can be
 * falsified before the sweeper acts on it — by a connect that never touches this row. That question
 * has exactly one safe home, {@link LinearTokenStore.withIdentityLock}, and keeping it off this
 * type is what stops a caller from reaching for the cheap, stale version.
 */
/**
 * What a holder of the identity's advisory lock may do, for as long as it holds it
 * ({@link LinearTokenStore.withIdentityLock}). Both answers are only sound under that lock, which
 * is why they are reachable only from inside it.
 */
export interface LinearIdentitySection {
  /**
   * Delete the row ONLY while it still carries `updatedAt`, returning the material it removed (or
   * `null` when a concurrent write moved it on). The guard is belt-and-braces under the lock — a
   * re-grant cannot land while it is held — and remains the load-bearing check against anything
   * that reaches the row without taking the lock.
   *
   * Returning the removed material is what lets an upstream revoke follow safely: it revokes
   * precisely the token that was collected, never one that arrived after the snapshot.
   */
  claim(updatedAt: Date): Promise<LinearTokenMaterial | null>
  /**
   * Drop this organization's row for the identity, unconditionally. The disconnect edge's removal:
   * it has no snapshot to guard against, and needs none, because under this hold no `put` can have
   * interleaved — so the row removed is exactly the one the decision above was made about.
   *
   * That is the whole reason it belongs here rather than after the hold. Released first, a `put`
   * queued on the lock publishes a fresh grant the instant the section ends, and an unconditional
   * delete then removes THAT row — the create or reconnect tail behind it carries on believing its
   * grant is durable.
   */
  remove(): Promise<void>
  /**
   * Does ANY organization rely on this app's authorization of this workspace? The ONLY safe basis
   * for an upstream `POST /oauth/revoke`, because that call acts on the app↔workspace grant rather
   * than on one tenant's copy of it.
   *
   * True when any organization's Bot holds the D6 identity, OR any OTHER organization holds a token
   * row for it. The caller's own organization is excluded so a disconnect does not count the row it
   * is itself removing; a sweep calls {@link LinearIdentitySection.claim} first, which removes its
   * own row, so the exclusion costs it nothing.
   */
  owned(): Promise<boolean>
}

export interface LinearOrphanTokenRow {
  identity: LinearConnectionIdentity
  /** The snapshot this candidate was selected under. Hand it back to
   *  {@link LinearIdentitySection.claim}: between the sweep's read and its act, a retried connect
   *  can re-grant the same identity, and revoking THAT token would kill a live install. */
  updatedAt: Date
}

export interface LinearTokenStore {
  get(identity: LinearConnectionIdentity): Promise<LinearTokenRecord | null>
  /** Upsert the workspace's grant — the connect callback's step-1 write and the §7.4 reconnect. */
  put(identity: LinearConnectionIdentity, material: LinearTokenMaterial): Promise<void>
  /**
   * The REFRESH path's write, and the reason it is not {@link LinearTokenStore.put}: a rotation is
   * issued upstream long before it can be stored, and the world can move underneath it in between.
   *
   * So it is a compare-and-set on the row the flight actually read — an UPDATE, never an upsert,
   * matching only while the row still carries `expectedUpdatedAt`, the same CAS token
   * {@link LinearIdentitySection.claim} guards with. Two hazards die on that shape at once:
   *
   *  - a disconnect (locked revoke + remove) that completed while the refresh was in flight leaves
   *    NOTHING to update, and an UPDATE cannot create a row — so a late rotation can never
   *    resurrect a grant for a workspace that was disconnected, however long it was delayed;
   *  - a reconnect that stored a brand-new grant in the meantime moved `updatedAt`, so the older
   *    rotation matches nothing instead of overwriting the fresher pair.
   *
   * The caller learns which happened and adopts the world as it now is, rather than retrying into
   * it. Takes the same lock {@link LinearTokenStore.put} does, on the same waiter budget.
   */
  rotate(
    identity: LinearConnectionIdentity,
    expectedUpdatedAt: Date,
    material: LinearTokenMaterial
  ): Promise<LinearTokenRotation>
  delete(identity: LinearConnectionIdentity): Promise<void>
  /**
   * Rows of the deployment app older than `staleBefore` whose own organization has no Bot for the
   * identity. The grace window is the caller's — it exists so a callback between §7.1's steps 1 and
   * 2 is never swept mid-flight.
   *
   * `limit` bounds ORPHANS, not scanned rows: the live-owner exclusion is part of the selection, so
   * a deployment whose oldest stale rows are all healthy installs cannot starve the orphans behind
   * them out of every pass.
   */
  listOrphans(clientId: string, staleBefore: Date, limit: number): Promise<LinearOrphanTokenRow[]>
  /**
   * Run `act` inside ONE hold of the identity's advisory lock
   * (`persistence/linear-identity-lock.ts`), giving it the two operations that are only sound while
   * that lock is held. {@link LinearTokenStore.put} takes the same lock, and §7.1 fixes it before
   * any Bot exists, so nothing can claim this identity for the duration.
   *
   * Both operations live behind this one entry point BECAUSE the hold has to be uninterrupted. When
   * the claim sat outside the lock, a same-org retry could re-grant in the gap between it and the
   * ownership query — and since that query excludes the caller's own organization (so that {@link
   * LinearIdentitySection.owned} does not count the very row a disconnect is about to remove), the
   * sweep read "unowned" and revoked the authorization backing the brand-new grant.
   */
  withIdentityLock<T>(
    identity: LinearConnectionIdentity,
    act: (section: LinearIdentitySection) => Promise<T>
  ): Promise<T>
}

/** Terminal state of one connect round trip. The funnel row SURVIVES its callback — the tab is a
 *  throwaway, so the row is the console's only channel for "it finished, and how". */
export type LinearInstallStatus = 'pending' | 'completed' | 'failed'

/** One pending connect-a-workspace funnel row. `id` IS the one-shot OAuth state
 *  nonce; `defaultAgentId` is the member bare delegations start a session with. */
export interface LinearInstallStateRecord {
  id: string
  orgId: OrgId
  defaultAgentId: AgentId | null
  status: LinearInstallStatus
  /** The short code the callback's close page showed, so the console can report WHY it failed. */
  failureReason: string | null
  /** The connected workspace's Bot, stamped on completion for the console deep link. */
  botId: string | null
  /** A RECONNECT nonce's target (§7.4). Set ⇒ the callback refuses any workspace but this bot's;
   *  null ⇒ a first connect, which has no workspace to match against yet. */
  expectedBotId: string | null
  createdByUserId: string | null
  createdAt: Date
  /** When a callback CLAIMED this nonce — the one-shot fence itself, see
   *  {@link LinearInstallStateStore.consume}. */
  claimedAt: Date | null
  settledAt: Date | null
}

export interface LinearInstallStateStore {
  create(input: {
    id: string
    orgId: OrgId
    defaultAgentId?: AgentId
    expectedBotId?: BotId
    createdByUserId?: string
  }): Promise<LinearInstallStateRecord>
  /**
   * Redeem the one-shot state nonce: the FIRST caller gets the row, every later one gets `null`.
   * Deliberately not a read followed by a write — the nonce is one-shot, and two concurrent
   * callbacks (a double-clicked tab, a retried redirect) would both see the same live row and both
   * go on to mint a workspace. The claim is ONE statement, so the loser blocks on the row lock,
   * re-evaluates, and matches nothing.
   *
   * It CLAIMS rather than deletes, because the row is also the console's only completion signal:
   * the OAuth tab is a throwaway, so a tail refusal (§7.1's identity/workspace fences, which land
   * after the grant is already written) has no other channel back. The claimed row survives to be
   * settled, and the claim itself is what makes redemption exactly-once.
   */
  consume(id: string): Promise<LinearInstallStateRecord | null>
  /** Record the outcome on the row this callback claimed. Idempotent — a row already settled keeps
   *  its first outcome. */
  settle(
    id: string,
    outcome: { status: 'completed'; botId: string } | { status: 'failed'; failureReason: string }
  ): Promise<void>
  /** STRICTLY READ-ONLY, for the console's status poll. It must NEVER gate redemption: reading a
   *  row and then acting on it is the exact race {@link LinearInstallStateStore.consume} exists to
   *  close, and this member is named `peek` so no caller mistakes it for a claim. */
  peek(id: string): Promise<LinearInstallStateRecord | null>
  /** The shared TTL reaper's slice — an abandoned connect tab must not leave a live state nonce. */
  reapExpired(staleBefore: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// IntegrationRepo (C6) — platform integration metadata (NO tokens)
// ───────────────────────────────────────────────────────────────────────────

export type IntegrationStatus = 'active' | 'revoked'

export interface CreateIntegrationInput {
  id: IntegrationId
  orgId: OrgId
  agentId: AgentId // owner ⇒ delivery daemon (agent.daemonId)
  botId: BotId // the identity this install runs as (1 bot : ≤1 install)
  platform: Platform // 'slack'
  name: string
  feishuRegion?: FeishuRegion // feishu/lark gateway; only set for platform 'feishu'
  createdByUserId?: string
}

/** Domain view of an `integration` row. NEVER carries token material. */
export interface IntegrationRecord {
  mattermostWebsocketRepliesOnly?: boolean
  id: IntegrationId
  orgId: OrgId
  agentId: AgentId
  botId: BotId
  platform: Platform
  name: string
  status: IntegrationStatus
  /** Feishu/Lark gateway region; undefined for non-feishu integrations (and for
   *  feishu rows created before the region column — treated as 'feishu'). */
  feishuRegion?: FeishuRegion
  /** The console user who added it; absent once that user is deleted, or for a row no console user added. */
  createdByUserId?: string
  createdAt: Date
}

export interface IntegrationRepo {
  setMattermostWebsocketRepliesOnly(orgId: OrgId, id: IntegrationId, enabled: boolean): Promise<boolean>
  create(input: CreateIntegrationInput): Promise<IntegrationRecord>
  /**
   * Atomic bot-membership admission — EVERY multi-agent bot admission (the
   * platform "Add to Slack" re-install and the generic `POST /integrations`
   * reuse, preset-agents.md §5.5) funnels here: locks the bot row, re-reads
   * `shareable` + `revokedAt` and the ACTIVE membership set inside the SAME
   * transaction as the insert, and admits at most one active row per
   * (bot, agent) — `'exists'` returns the winner's row as the idempotent
   * success for a duplicate concurrent admission, `'not_shareable'` is the
   * §5.5 refusal (another agent holds a non-shared bot), `'revoked'` refuses
   * admission onto a dead credential (a revoke that won the lock flipped every
   * install; zero-active must not read as "free"). Serialized with
   * {@link BotRepo.update} and {@link BotCredentialWriter.revoke} on the
   * same bot-row lock.
   */
  addBotMembership(
    input: CreateIntegrationInput
  ): Promise<
    | { outcome: 'added' | 'exists'; integration: IntegrationRecord }
    | { outcome: 'not_shareable' }
    | { outcome: 'revoked' }
  >
  /** Org-fenced point read (docs/designs/org-scoped-data-layer.md §3): a
   *  cross-org id reads as absent, exactly like a missing row. The only
   *  integration read the HTTP/MCP surface may use — and, because
   *  {@link IntegrationChannelRepo}'s rows carry no org of their own, the read
   *  every route path to a channel row is required to pass through (§3.6). */
  get(orgId: OrgId, id: IntegrationId): Promise<IntegrationRecord | null>
  /** Tenancy-UNSCOPED read for internal trust domains — a daemon reporting the
   *  external origin of a session it already proved it owns. Never call this
   *  from the HTTP surface; lint enforces it (§6). */
  getUnscoped(id: IntegrationId): Promise<IntegrationRecord | null>
  /** Every integration in the org. When a human principal is supplied,
   *  integrations whose parent agent is restricted away from them are filtered
   *  out; undefined alone keeps internal reads unfiltered. */
  listForOrg(orgId: OrgId, viewer?: ViewCtx): Promise<IntegrationRecord[]>
  /** Every active integration owned by one agent (cold placement-move snapshot).
   *  System-tier (§3.4): agent-fenced, and its only callers are orchestration
   *  (placement move, spec push) and the dedicated-bot icon converger. */
  listForAgent(agentId: AgentId): Promise<IntegrationRecord[]>
  /**
   * Active integrations whose owning agent is placed on `daemonId` — the
   * per-daemon `register/ok.integrations[]` set. FILTERED to this daemon (never
   * org-wide) since the delivered spec carries plaintext tokens.
   */
  activeForDaemon(daemonId: DaemonId): Promise<IntegrationRecord[]>
  /** Active integrations of these agents — the duty half of the reconcile roster,
   *  whose agents are named by the ledger, not by placement. Token-bearing once
   *  projected, so callers pass only the agents that daemon is entitled to. */
  activeForAgents(agentIds: readonly string[]): Promise<IntegrationRecord[]>
  /**
   * The agents present in a channel (agent-collaboration directory, §channel).
   * Joins the channel's active integrations to their agents, ACROSS all daemons
   * (the CP is the only authority for the full roster). Metadata only. Deduped
   * by agent (an agent could reach a channel via more than one integration).
   */
  agentsInChannel(orgId: OrgId, platform: Platform, channelId: string): Promise<ChannelAgentRecord[]>
  /**
   * The bot-AGNOSTIC collaboration placement snapshot for one org (agent-collaboration
   * §2.3/§6.2): every `(platform, channelId)` an active integration reaches, mapped to
   * its agents' placement plus inbound and outbound collaboration policies.
   * Unlike {@link IntegrationRepo.agentsInChannel} this carries the DEFINITE
   * `daemonId`/`integrationId` the relay routes on. Metadata only — no tokens.
   */
  channelPlacements(orgId: OrgId): Promise<ChannelPlacementRecord[]>
  /** Every ACTIVE integration installed on `botId` (all agents sharing a shared
   *  bot). The shared-bot route compiler's member set. Ordered by createdAt (the
   *  earliest is the group's default agent). System-tier: bot-fenced, and a bot
   *  belongs to exactly one org — HTTP callers reach it only with a bot id that
   *  came through the org-fenced {@link BotRepo.get}. */
  listForBot(botId: BotId): Promise<IntegrationRecord[]>
  /** Flip every ACTIVE integration of `botId` to `revoked` (workspace uninstall /
   *  token revocation), recording the credential generation that owned it.
   *  Returns the affected integration ids. System-tier: relay-reported lifecycle,
   *  fenced by the credential generation. */
  markRevokedForBot(botId: BotId, credentialRevision: number): Promise<IntegrationId[]>
  /** Restore memberships revoked with exactly `credentialRevision`. Historical
   *  revoked rows and deliberately deleted/free memberships stay untouched.
   *  System-tier like {@link IntegrationRepo.markRevokedForBot}. */
  restoreRevokedForBot(botId: BotId, credentialRevision: number): Promise<number>
  /** Rename the bot's integrations still named `from` (a provider's placeholder); a name anyone changed stays. Org-fenced; returns the rows renamed. */
  renameForBot(orgId: OrgId, botId: BotId, from: string, to: string): Promise<number>
  /** Org-fenced: a cross-org id throws the same Prisma P2025 as an absent row. */
  delete(orgId: OrgId, id: IntegrationId): Promise<void>
}

/** One agent visible in a channel — the collaboration directory entry (metadata only). */
export interface ChannelAgentRecord {
  agentId: AgentId
  name: string
  displayName: string | null
  description: string | null
  status: 'active' | 'inactive' | 'paused'
  /** Call authorization — lets the directory lookup filter out peers the requester
   *  is not allowed to call (§2.5/§6.1), so non-callable peers aren't even discovered. */
  callPolicy: AgentCallPolicy
  allowedCallerAgentIds: string[]
  /** Caller-side discovery/call authorization. */
  outboundPolicy: AgentCallPolicy
  allowedTargetAgentIds: string[]
}

/** One agent's DEFINITE placement in a channel — the bot-agnostic collaboration
 *  routing/authorization record (agent-collaboration §2.3/§6.2). */
export interface ChannelPlacementRecord {
  platform: Platform
  channelId: string
  agentId: AgentId
  /** `Agent.daemonId` verbatim — a MACHINE placement, null for a `set` (pool) one, which names
   *  a member set instead. Not the routing answer: `buildCollabSnapshot` takes that from the
   *  resolved directory, because only the duty ledger knows which member holds a pool agent. */
  daemonId: string | null
  integrationId: IntegrationId
  /** Public platform app identity used to recognize messages from another
   *  AgentConnect-managed bot. Currently populated for Slack (`A…`). */
  botAppId?: string
  /** Public member id this agent's bot posts as (Slack `U…`). Together with the
   *  complete channel placement set and `name`, this lets the snapshot builder derive
   *  an exact conversation-scoped `@mention` (send-message-routing-rework.md §8.5). */
  botUserId?: string
  /** Public bot handle without leading `@` (e.g. `acbot` on Mattermost). */
  botUsername?: string
  callPolicy: AgentCallPolicy
  allowedCallerAgentIds: string[]
  outboundPolicy: AgentCallPolicy
  allowedTargetAgentIds: string[]
  /** Directory name (slug) + optional human display name — carried into the collab
   *  snapshot so any daemon can label this agent by name in a visible agent-call post. */
  name: string
  displayName?: string
}

// ───────────────────────────────────────────────────────────────────────────
// IntegrationChannelRepo (C6) — daemon-reported conversation membership + the
// per-conversation trigger choice ('off' / '@-mention' / 'any message'). Names
// and ids are control metadata, never message content.
// ───────────────────────────────────────────────────────────────────────────

export type ChannelTrigger = 'off' | 'mention' | 'any' | 'decision'

/** A trigger a row can be seeded or defaulted to; By decision is only ever chosen, with its binding. */
export type SeedTrigger = Exclude<ChannelTrigger, 'decision'>

/** What an agent's new rooms and group DMs start at: Auto (where the daemon reads it), Mention on Per thread, or Off. DMs are not affected. */
export type NewConversationMode = 'auto' | 'mention' | 'off'

/** A trigger write: By decision carries its binding, so a decision trigger without one is unrepresentable. */
export type ChannelActivation =
  | { trigger: SeedTrigger }
  | {
      trigger: 'decision'
      decisionBinding: import('@agentconnect.md/protocol').ChannelDecisionBinding
      decisionNeedsReview: boolean
    }

/** Which session an activation in a conversation joins (channel-session-mode.md §5, auto-session-mode.md §3.1). */
export type ChannelSessionMode = import('@agentconnect.md/protocol').ChannelSessionMode

/** Member channel vs direct conversation (resource-visibility.md §14.3). `mpim` is a
 *  Slack group DM: observed like an `im`, mention-gated like a channel. */
export type ConversationKind = 'channel' | 'im' | 'mpim'

/** A conversation the bot was never invited to and that is never enumerated — a DM or a
 *  Slack group DM. Observation creates a visible row for each bot membership. */
export function isDirectConversationKind(kind: ConversationKind | undefined): boolean {
  return kind === 'im' || kind === 'mpim'
}

/** One conversation the integration's bot participates in, as reported by the daemon. */
/** How many seen bot senders one conversation keeps. */
export const BOT_SENDERS_PER_CHANNEL = 50

/** A bot seen posting in a conversation: its platform id with the name and avatar last reported. */
export interface ChannelBotSenderRecord {
  id: string
  name: string | null
  avatarUrl: string | null
}

export interface IntegrationChannelRecord {
  integrationId: IntegrationId
  channelId: string
  name: string | null
  /** Enclosing space (Discord guild) — `spaceId` is the identity (two guilds may
   *  share a name), `space` the display label. Null on single-container platforms,
   *  on DM rows, and until the daemon has resolved them. */
  spaceId: string | null
  space: string | null
  /** The conversation's own display glyph and tint, where the platform gives it one — a
   *  Linear team's icon (a provider icon name or an emoji) and hex color. Null elsewhere. */
  icon: string | null
  color: string | null
  /** The conversation's short platform handle and the page it opens there — a Linear team's
   *  key and team URL. Display metadata, never a coordinate; null elsewhere. */
  key: string | null
  url: string | null
  isPrivate: boolean
  isCodeSession?: boolean
  kind: ConversationKind
  /** Repeated across shared-bot sibling rows; per-integration for non-shared bots. */
  trigger: ChannelTrigger
  /** Which session a message here joins. Replicated across sibling rows like `trigger`. */
  sessionMode: ChannelSessionMode
  /** Bot sender ids whose posts activate no agent here. Replicated across sibling rows like `trigger`. */
  blockedBotSenders: string[]
  /** The By decision consumer (a gate or the bot's router); non-null exactly when `trigger` is 'decision' (null if unparseable). */
  decisionBinding: import('@agentconnect.md/protocol').ChannelDecisionBinding | null
  /** A Decision edit invalidated this gate; replicated across sibling rows like `trigger`. */
  decisionNeedsReview: boolean
  /** The bound gate Decision's executable definition, joined on read; null without a gate. */
  decisionDefinition: import('@agentconnect.md/protocol').DecisionBundleDefinition | null
  decisionDefinitions?: import('@agentconnect.md/protocol').DecisionBundleDefinition[]
  /** The bot's router joined on read (botShared = http + shareable); null when the bot has none. Optional for older fixtures. */
  decisionRouting?: ChannelDecisionRoutingRef | null
  /** The 1:1 DM counterpart's platform member id (§14.8); null on rooms and on rows
   *  discovered before the reporter carried it. */
  dmUserId: string | null
  /** True once a HUMAN chose this trigger — the one thing that tells an operator's Off
   *  apart from a default nobody has decided yet (§14.8). */
  triggerChosen: boolean
  /** Per-conversation owner for a shared bot (§10.1); null on sibling non-owner rows. */
  agentId: AgentId | null
  /** Why the platform detected this place as external (assistant-mode.md §5.3); null is internal. Optional for older fixtures. */
  externalReason?: PlaceExternalReason | null
}

/** Daemon-reported conversation (no trigger — that is operator-owned CP state). */
export interface ReportedChannel {
  id: string
  name?: string
  /** Enclosing Discord guild — id (the identity) and display name. Absent on other
   *  platforms and until resolved. */
  spaceId?: string
  space?: string
  /** The conversation's own display glyph and tint (a Linear team). Tri-state: ABSENT is
   *  "unknown" and leaves a stored glyph standing, `null` is an authoritative "it has none"
   *  and clears it. Only a reporter that enumerates the platform's own state may send `null`. */
  icon?: string | null
  color?: string | null
  /** The conversation's handle and the page it opens on the platform (a Linear team), on the
   *  same tri-state as the glyph: absent is "unknown", `null` an enumerating "it has none". */
  key?: string | null
  url?: string | null
  isPrivate?: boolean
  isCodeSession?: boolean
  /** Absent = 'channel' (wire compatibility). */
  kind?: ConversationKind
  /** The 1:1 DM counterpart's platform member id — reported for `kind:'im'` only. */
  dmUserId?: string
  /** Detected external: absent leaves the stored value, null is an enumerating "not external". */
  externalReason?: PlaceExternalReason | null
}

/**
 * Conversation rows carry NO `orgId` of their own: every method here is
 * addressed by the owning `integrationId` (or `botId`), and fences through that
 * parent (docs/designs/org-scoped-data-layer.md §3.6). The structural
 * requirement this places on callers: an integration id that came from the HTTP
 * surface must have been resolved through the org-fenced
 * {@link IntegrationRepo.get} — the tenant-isolation contract suite asserts a
 * foreign integration's conversations stay unreachable that way. Everything
 * else here is the daemon/relay report path and the shared-bot route compiler,
 * both internal trust domains (§4).
 */
export interface IntegrationChannelRepo {
  /** Converge to a channel report: known rows keep their trigger, new ones take `defaultTrigger` or the open default (§14.9); an authoritative snapshot drops absent channel rows, `removed` deletes outright, `migrated` re-keys a conversation. */
  replaceSnapshot(
    integrationId: IntegrationId,
    channels: ReportedChannel[],
    opts?: {
      defaultTrigger?: SeedTrigger
      /** Per-conversation seed overriding `defaultTrigger` on a NEW row (§14.8: a gated
       *  agent's DM with a member of its own audience). Existing rows are unaffected. */
      defaultTriggerByChannel?: ReadonlyMap<string, SeedTrigger>
      authoritative?: boolean
      removed?: string[]
      /** Conversations whose platform id changed: `from`'s settings move onto `to` unless an editor already chose `to`'s, then `from` is deleted. */
      migrated?: readonly { from: string; to: string }[]
      /** The kinds a NEW row starts on Auto in (auto-session-mode.md §3.2); absent ⇒ every new row is Per thread. `sessionModeChanged` says a mode the daemon's spec lacks was written. */
      autoKinds?: readonly ConversationKind[]
      /** The agent's default for a NEW room or group DM; `off` seeds Off where no other seed applies. */
      newConversationMode?: NewConversationMode | null
    }
  ): Promise<{
    externalChanged: boolean
    migrated?: boolean
    sessionModeChanged?: boolean
    /** A NEW row was seeded Off by the agent's `off` mode, which the daemon mutes only once its spec lists it. */
    offSeeded?: boolean
  }>
  /** Forget one conversation row. Console-driven cleanup for a conversation the bot
   *  is no longer in on a platform that cannot say so itself; returns whether a row
   *  was actually removed. Metadata only — sessions and transcripts are untouched. */
  deleteChannel(integrationId: IntegrationId, channelId: string): Promise<boolean>
  listForIntegration(integrationId: IntegrationId): Promise<IntegrationChannelRecord[]>
  /** Incremental conversation upsert (§14.3): a new row takes `defaultTrigger` or the open default (§14.9), a known one keeps its trigger. */
  upsertConversation(
    integrationId: IntegrationId,
    conversation: ReportedChannel,
    opts?: {
      defaultTrigger?: SeedTrigger
      autoKinds?: readonly ConversationKind[]
      newConversationMode?: NewConversationMode | null
    }
  ): Promise<IntegrationChannelRecord>
  /** Conversations across EVERY integration of a shared bot — the route compiler's
   *  ownership source. */
  listForBot(botId: BotId): Promise<IntegrationChannelRecord[]>
  /** Trigger + Decision binding in one UPDATE (null if no row); `chosen` marks a human pick (§14.8), omitted leaves it. */
  setTrigger(
    integrationId: IntegrationId,
    channelId: string,
    activation: ChannelActivation,
    opts?: { chosen?: boolean }
  ): Promise<IntegrationChannelRecord | null>
  /** Open a conversation still at its Off default (resource-visibility.md §14.10); a trigger a person chose is left alone. True when the row exists and is not Off afterwards. */
  openDefaulted(integrationId: IntegrationId, channelId: string, trigger: 'mention' | 'any'): Promise<boolean>
  /** Per-conversation session mode; returns null when the row doesn't exist. No `chosen`
   *  twin: the stored default is unambiguous, so nothing has to tell it from a decision. */
  setSessionMode(
    integrationId: IntegrationId,
    channelId: string,
    sessionMode: ChannelSessionMode
  ): Promise<IntegrationChannelRecord | null>
  /** Remember a bot that posted in one of `botId`'s conversations, refreshing its name and avatar; the newest {@link BOT_SENDERS_PER_CHANNEL} are kept. */
  recordBotSender(botId: BotId, channelId: string, sender: ChannelBotSenderRecord): Promise<void>
  /** The bots seen posting in the conversation, newest first. */
  listBotSenders(botId: BotId, channelId: string): Promise<ChannelBotSenderRecord[]>
  /** Replace the conversation's blocked bot senders; returns null when the row doesn't exist. */
  setBlockedBotSenders(
    integrationId: IntegrationId,
    channelId: string,
    senders: string[]
  ): Promise<IntegrationChannelRecord | null>
  /** Set or clear this integration row's owner marker. The orchestrator keeps
   *  exactly one row marked per shared conversation. Returns null when missing. */
  setAgent(
    integrationId: IntegrationId,
    channelId: string,
    agentId: AgentId | null
  ): Promise<IntegrationChannelRecord | null>
  /** Set the conversation's owning agent, CREATING the row if absent. A shared bot's
   *  ingest is on the relay, so the daemon never reports its conversations — the config
   *  modal must be able to name a conversation the CP has never seen. `defaultTrigger`
   *  seeds a CREATED row only ('off' for a gated owner, §14); an existing row
   *  keeps its trigger. `kind` preserves observed DM/group-DM rows on backfill. */
  upsertAgent(
    integrationId: IntegrationId,
    channelId: string,
    agentId: AgentId,
    opts?: { defaultTrigger?: SeedTrigger; kind?: ConversationKind }
  ): Promise<IntegrationChannelRecord>
  /**
   * The org's conversation-name directory for the given coordinates — the read a
   * surface makes when it holds a platform conversation id and wants the human name
   * for it. Org-fenced through the owning integration (§3.6), so a foreign org's
   * conversation is simply absent. Unnamed rows are omitted rather than returned null:
   * the caller wants a name or nothing.
   */
  namesForOrg(orgId: OrgId, conversations: readonly ConversationCoordinate[]): Promise<IntegrationChannelNameRecord[]>
  /** Every org conversation row gated by one of these Decisions (all of the org's when omitted). */
  listDecisionUsages(orgId: OrgId, decisionIds?: readonly string[]): Promise<DecisionChannelUsage[]>
}

/** The router state a conversation row reads through its bot. */
export interface ChannelDecisionRoutingRef {
  decisionId: string
  enabled: boolean
  needsReview: boolean
  botShared: boolean
}

/** One conversation row whose By decision gate references a Decision. */
export interface DecisionChannelUsage {
  decisionId: string
  rootDecisionId: string
  integrationId: IntegrationId
  agentId: AgentId
  botId: BotId
  channelId: string
  channelName: string | null
  rules: import('@agentconnect.md/protocol').DecisionUsageRules | null
}

/** One conversation addressed the way a session key addresses it, not by integration. */
export interface ConversationCoordinate {
  platform: string
  channelId: string
}

/** A named conversation from the org's directory, keyed by its platform coordinates. */
export interface IntegrationChannelNameRecord extends ConversationCoordinate {
  name: string
}

// ───────────────────────────────────────────────────────────────────────────
// RuntimeProfileRepo (C4) — observed runtime capabilities (§3.4)
// ───────────────────────────────────────────────────────────────────────────

export interface RuntimeProfileRecord {
  id: string
  daemonId: DaemonId
  runtime: string
  aliasOf?: string | null
  version: string
  models: string[]
  contextWindow: number | null
  acpSupport: AcpSupport
  acpProtocolVersion: number | null
  toolCalling: boolean
  /** MCP transports advertised at ACP initialize; null ⇒ not probed / older daemon (assume stdio-only). */
  mcpCapabilities: { http: boolean; sse: boolean } | null
  /** Discovered model × config capability matrix (runtime-model-catalog.md §5);
   *  null ⇒ the daemon reported no catalog for this runtime. */
  modelCatalog: RuntimeModelCatalog | null
  /** Provenance of `models[]`: 'cached' = hydrated last-good (capability gates
   *  treat it as permissive), 'probed' = confirmed live; null ⇒ older daemon
   *  (probed semantics). */
  modelsSource: 'cached' | 'probed' | null
  /** The daemon's last probe was rejected with the ACP auth-required error
   *  (-32000): installed but needing a login on the daemon host. */
  authRequired: boolean
  unavailableReason?: 'image-binary-missing' | 'host-binary-missing' | null
  /** One entry per strategy the daemon offers (session-executors.md §5); null ⇒ an older daemon. */
  strategies?: RuntimeStrategyEntries | null
  hostVersion?: string | null
  hostAvailable?: boolean | null
  credentialsConfigured?: boolean | null
  /** When the daemon last reported this profile. */
  observedAt: Date
}

export interface RuntimeProfileRepo {
  /** Upsert on `(daemonId, runtime)` from `facts/runtime-profile`. */
  record(daemonId: DaemonId, f: FactsRuntimeProfile, at: Date): Promise<RuntimeProfileRecord>
  /**
   * Reconcile the daemon's stored runtimes to exactly `runtimes[]` (from
   * `facts/daemon-runtimes`): upsert every entry, delete the rest — so runtimes
   * uninstalled from the machine stop being offered by the console. When `seq`
   * is given, the replace is fenced by the daemon's stored snapshot ordinal (a
   * CAS inside the same transaction): a stale snapshot writes nothing. Returns
   * whether the snapshot was applied (false ⇒ dropped as stale).
   */
  replaceAll(daemonId: DaemonId, runtimes: FactsRuntimeProfile[], at: Date, seq?: number): Promise<boolean>
  forDaemon(daemonId: DaemonId): Promise<RuntimeProfileRecord[]>
  /** Batch variant for the fleet read model (`GET /daemons`) — avoids an N+1 per daemon. */
  forDaemons(daemonIds: DaemonId[]): Promise<RuntimeProfileRecord[]>
}

// ───────────────────────────────────────────────────────────────────────────
// AuditRepo (C6/C7) — append-only events feed (§3.12)
// ───────────────────────────────────────────────────────────────────────────

export interface AuditInput {
  kind: AuditKind
  orgId?: OrgId
  daemonId?: DaemonId
  agentId?: AgentId
  sessionId?: SessionId
  actorUserId?: string
  frameType?: string
  frameCorr?: string
  message?: string
  details?: Record<string, unknown>
}

export interface AuditRecord {
  id: bigint
  kind: AuditKind
  daemonId: DaemonId | null
  agentId: AgentId | null
  message: string | null
  details: unknown
  createdAt: Date
}

export interface AuditRepo {
  append(input: AuditInput): Promise<AuditRecord>
  recent(limit: number): Promise<AuditRecord[]>
}

// ───────────────────────────────────────────────────────────────────────────
// UserRepo (C2) — WebUI identity, JIT-provisioned from a verified OIDC `sub`
// ───────────────────────────────────────────────────────────────────────────

/** Domain suffix for the placeholder email synthesized when a token carried no
 *  `email` claim. Read paths treat such addresses as "no email" (never displayed). */
export const SYNTHETIC_EMAIL_SUFFIX = '@oidc.local'

/** True for a synthesized placeholder email (no real `email` claim was present). */
export function isSyntheticEmail(email: string | null | undefined): boolean {
  return !!email && email.endsWith(SYNTHETIC_EMAIL_SUFFIX)
}

/** What the human-auth plane needs to resolve a verified token to a local user. */
export interface ProvisionOidcUserInput {
  /** The verified OIDC `sub` claim — the stable external identity key. */
  oidcSubject: string
  /**
   * The user's email. Absent ⇒ a synthetic placeholder is stored, upgraded to
   * the real email once a verified one is known.
   */
  email?: string
  /**
   * True only when `email` came from a VERIFIED source (a signed token claim —
   * see `http/plugins/auth.ts`). Only a verified email may claim invited member
   * rows, upgrade a synthetic placeholder, or be stored as the user's address;
   * an unverified one could squat someone else's identity and inherit their
   * invited memberships.
   */
  emailVerified?: boolean
  /** The SSO connector this sign-in went through, from the signed token; a row an organization's directory manages is claimed through that organization's own connection only. */
  ssoConnectorId?: string | null
  /** Display name from the token (`name` claim), stored on first sight. */
  displayName?: string
  /** Avatar URL from the `picture` claim. Display-only (no verification gate);
   *  stored on first sight and refreshed on later sign-ins when it changes. */
  picture?: string
}

/** A membership's role — mirrors the Prisma `OrgRole` enum (§3.2). */
export type OrgMemberRole = 'owner' | 'collaborator' | 'viewer'

/** One workspace member for the console Settings page: the `membership` row
 *  joined with its `app_user`. Never exposes `oidcSubject`. */
export interface OrgMemberRecord {
  userId: string
  /** The user's real email; null when only a synthetic placeholder is stored. */
  email: string | null
  displayName: string | null
  /** Avatar URL from the OIDC `picture` claim; null until they've signed in with one. */
  picture: string | null
  /** Set when this member selected an uploaded profile photo. */
  profilePictureUpdatedAt: Date | null
  role: OrgMemberRole
  /** When this user joined THIS org (`membership.createdAt`). */
  joinedAt: Date
}

/** One of the caller's own memberships, as account deletion sees it. */
export interface AccountMembershipRecord {
  orgId: string
  slug: string
  name: string | null
  role: OrgMemberRole
  /** No other active owner remains, so leaving would orphan the org. */
  soleOwner: boolean
}

/** A member as the organization's directory knows it: by the directory's own id, never by address. */
export interface DirectoryMemberRecord {
  userId: string
  externalId: string
  email: string | null
  displayName: string | null
  role: OrgMemberRole
  /** Who suspended the membership, or null while it is active. */
  suspendedBy: 'manual' | 'directory' | null
}

export interface DirectoryProvisionInput {
  /** The directory's immutable id for the member: the key every later command uses. */
  externalId: string
  /** Evidence for the first binding and for display; never the key. */
  email: string
  displayName?: string
  role: OrgMemberRole
}

/**
 * `changed` and `unchanged` both mean the member is as asked, so a retry or a replay reads as success.
 * `held`: an owner suspended the member, and the directory does not lift that.
 * `conflict`: the address already belongs to a member the directory does not manage, or to something that is not a person.
 */
export type DirectoryMemberCommandResult =
  { outcome: 'changed' | 'unchanged' | 'held'; member: DirectoryMemberRecord } | { outcome: 'conflict' | 'not_found' }

/** The membership changes an organization's directory makes, each attributed to its connection (resource-visibility.md §8.8). */
export interface DirectoryMemberRepo {
  provision(orgId: string, connectionId: string, input: DirectoryProvisionInput): Promise<DirectoryMemberCommandResult>
  setSuspended(
    orgId: string,
    connectionId: string,
    externalId: string,
    suspended: boolean
  ): Promise<DirectoryMemberCommandResult>
  setRole(
    orgId: string,
    connectionId: string,
    externalId: string,
    role: OrgMemberRole
  ): Promise<DirectoryMemberCommandResult>
}

/** A service account is never an owner (daemon-api-key-auth.md §6). */
export type ServiceAccountRole = Exclude<OrgMemberRole, 'owner'>

/** Domain of every service account's fixed address. */
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = 'sa.agentconnect.md'

export interface ServiceAccountRecord {
  userId: string
  /** Chosen at creation and fixed, since it is part of the address. */
  name: string
  email: string
  displayName: string
  role: ServiceAccountRole
  createdAt: Date
}

// Reusable typed judgments; consumers own their bindings.
export interface DecisionRepo {
  listForAgent(
    orgId: OrgId,
    decisionIds: readonly string[],
    input: Omit<import('@agentconnect.md/protocol').DecisionListRequest, 'requesterAgentId'>
  ): Promise<import('@agentconnect.md/protocol').DecisionToolDefinition[]>
  getForAgent(orgId: OrgId, id: string): Promise<import('@agentconnect.md/protocol').DecisionToolDefinition | null>
  list(orgId: OrgId, viewer: ViewCtx): Promise<import('@agentconnect.md/protocol').DecisionDefinition[]>
  get(orgId: OrgId, id: string): Promise<import('@agentconnect.md/protocol').DecisionDefinition | null>
  create(
    orgId: OrgId,
    draft: import('@agentconnect.md/protocol').DecisionDraft,
    actor: ViewCtx
  ): Promise<import('@agentconnect.md/protocol').DecisionDefinition>
  update(
    orgId: OrgId,
    id: string,
    draft: import('@agentconnect.md/protocol').DecisionDraftInput,
    actor: ViewCtx
  ): Promise<{
    decision: import('@agentconnect.md/protocol').DecisionDefinition
    /** Every agent whose chat API gate uses this Decision; each is bumped in the same tx, its spec carrying the Decision. */
    consumerAgentIds: AgentId[]
    /** Every integration with a gate on this Decision; incompatible gates are marked Needs review in the same tx. */
    consumerIntegrationIds: IntegrationId[]
    /** Every bot whose router uses this Decision; incompatible routers are marked Needs review in the same tx. */
    consumerBotIds: BotId[]
    /** Every code-host routing on this Decision; incompatible ones are marked Needs review and their hosts bumped in the same tx. */
    consumerCodeHostRoutings: CodeHostRoutingScope[]
  } | null>
  /** Throws {@link DecisionInUse} while a conversation still references it. */
  delete(orgId: OrgId, id: string, actor: ViewCtx): Promise<void>
}

/** A shared bot's stored router (decisions.md §6.2); `definition` is the joined executable Decision. */
export interface BotDecisionRoutingRecord {
  botId: BotId
  orgId: OrgId
  config: import('@agentconnect.md/protocol').SharedBotDecisionRouting
  needsReview: boolean
  updatedAt: Date
  definition: import('@agentconnect.md/protocol').DecisionBundleDefinition | null
  definitions?: import('@agentconnect.md/protocol').DecisionBundleDefinition[]
}

/** One scope removal: the replacement trigger, and optionally the install whose agent becomes the owner. */
export interface BotDecisionRoutingRemoval {
  channelId: string
  activation: { trigger: SeedTrigger }
  ownerIntegrationId?: IntegrationId
}

/** One router referencing a Decision, with the agents its bot connects (for permission-filtered usages). */
export interface BotDecisionRoutingUsage {
  decisionId: string
  rootDecisionId: string
  botId: BotId
  botName: string
  agentIds: AgentId[]
  rules: import('@agentconnect.md/protocol').DecisionUsageRules | null
}

export interface BotDecisionRoutingRepo {
  get(orgId: OrgId, botId: BotId): Promise<BotDecisionRoutingRecord | null>
  /** Orchestration read: the bot id arrived from a route or compile that already resolved its org. */
  getUnscoped(botId: BotId): Promise<BotDecisionRoutingRecord | null>
  /** Save the complete router and every scope change in one transaction; throws RoutingScopeChanged / RoutingChannelInvalid. */
  save(
    orgId: OrgId,
    botId: BotId,
    input: {
      config: import('@agentconnect.md/protocol').SharedBotDecisionRouting
      channelIds: readonly string[]
      removals: readonly BotDecisionRoutingRemoval[]
    },
    actor: ViewCtx
  ): Promise<BotDecisionRoutingRecord>
  listUsages(orgId: OrgId, decisionIds?: readonly string[]): Promise<BotDecisionRoutingUsage[]>
}

/** One code-host routing scope (code-host-decisions.md §3.1). */
export interface CodeHostRoutingScope {
  orgId: OrgId
  provider: import('@agentconnect.md/protocol').CodeHostRoutingProvider
  repoId: bigint
  family: import('@agentconnect.md/protocol').CodeHostRoutingFamily
}

/** A stored code-host routing; `config` is null when the stored rules no longer parse (the scope then holds). */
export interface CodeHostDecisionRoutingRecord extends CodeHostRoutingScope {
  id: string
  repoFullName: string
  enabled: boolean
  decisionId: string
  config: import('@agentconnect.md/protocol').SharedBotDecisionRouting | null
  needsReview: boolean
  evaluationAgentId: AgentId | null
  definition: import('@agentconnect.md/protocol').DecisionBundleDefinition | null
  definitions?: import('@agentconnect.md/protocol').DecisionBundleDefinition[]
  updatedAt: Date
}

/** One code-host routing referencing a Decision, with its members and targets (for permission-filtered usages). */
export interface CodeHostDecisionRoutingUsage {
  decisionId: string
  rootDecisionId: string
  routingId: string
  provider: import('@agentconnect.md/protocol').CodeHostRoutingProvider
  repoId: bigint
  repoFullName: string
  family: import('@agentconnect.md/protocol').CodeHostRoutingFamily
  agentIds: AgentId[]
  rules: import('@agentconnect.md/protocol').DecisionUsageRules | null
}

export interface CodeHostDecisionRoutingRepo {
  get(scope: CodeHostRoutingScope): Promise<CodeHostDecisionRoutingRecord | null>
  /** Upsert the scope's config and clear Needs review; the host's revision is bumped in the same tx. */
  save(
    scope: CodeHostRoutingScope & { repoFullName: string },
    config: import('@agentconnect.md/protocol').SharedBotDecisionRouting,
    actorUserId: string | null
  ): Promise<CodeHostDecisionRoutingRecord>
  /** Delete the scope's routing, bumping its host; returns the removed row. */
  delete(scope: CodeHostRoutingScope): Promise<CodeHostDecisionRoutingRecord | null>
  /** Routings an agent hosts, for AgentSpec.hookRoutings. */
  listForHost(agentId: AgentId): Promise<CodeHostDecisionRoutingRecord[]>
  /** Move the host when it is still `expected`; bumps both agents' revisions in the same tx. */
  setEvaluationAgent(id: string, expected: AgentId | null, next: AgentId | null): Promise<boolean>
  /** Bump the host after a membership change no hook write recorded (members removed with their agent). */
  touchHost(id: string): Promise<void>
  /** Routed scopes with an enabled member hook whose agent is placed on this daemon. */
  listScopesForDaemon(daemonId: DaemonId): Promise<CodeHostRoutingScope[]>
  listUsages(orgId: OrgId, decisionIds?: readonly string[]): Promise<CodeHostDecisionRoutingUsage[]>
}

export type VisibilityResourceKind =
  'agent' | 'daemon' | 'cron' | 'mcpProvider' | 'skillSource' | 'decision' | 'computer'

/**
 * What removing one member would do, read before the fact (resource-visibility.md
 * §8.2). The console shows it in the leave/remove confirmation so repairing a
 * Selected audience that would otherwise become empty is predictable.
 */
export interface MemberRemovalPreview {
  /** The member added to any Selected audience that would otherwise become
   *  empty; null when removal would be refused (the final organization owner). */
  replacement: OrgMemberRecord | null
  /** Per-kind counts of restricted resources that explicitly select the
   *  departing member; kinds with no matches are omitted. */
  resources: Array<{
    kind: VisibilityResourceKind
    selected: number
    /** The subset whose audience has no other current member and therefore gets
     *  `replacement` added during removal. */
    reassigned: number
  }>
  /** The chat access the given {@link MemberChatRelease} still closes: bound bots that exist, and DM conversations still open. */
  chat: { bots: number; directMessages: number }
}

/** One integration's conversation row. */
export interface IntegrationChannelKey {
  integrationId: IntegrationId
  channelId: string
}

/** Chat access that exists only because one person was a member (resource-visibility.md §8.3); planned before removal, applied inside it. */
export interface MemberChatRelease {
  /** Bots their provider says exist for this member alone (`boundMemberUserId`), deleted with every install. */
  botIds: BotId[]
  /** 1:1 DM rows of a restricted agent whose counterpart is this member's linked chat identity; a shared bot lists every sibling row. */
  directMessages: IntegrationChannelKey[]
}

export const NO_MEMBER_CHAT_RELEASE: MemberChatRelease = { botIds: [], directMessages: [] }

/** What a removal committed, for the caller's post-commit notifications. */
export interface MemberRemovalResult {
  /** Agents whose derived Computer lists lost the member's Computers. */
  computerAgents: 'all' | string[]
  /** Installs deleted with the member's bound bots. */
  removedIntegrationIds: IntegrationId[]
  /** DM rows that were still open and are now Off. */
  closedDirectMessages: IntegrationChannelKey[]
}

/** The caller's own profile (the console `/me` surface). */
export interface UserProfileRecord {
  userId: string
  /** The user's real email; null when only a synthetic placeholder is stored.
   *  Deliberately NOT updatable — the OIDC provider owns it (plus the
   *  invite-claim logic in `provisionOidcUser`). */
  email: string | null
  displayName: string | null
  /** Avatar URL from the OIDC `picture` claim; it remains the fallback when the
   *  user removes their uploaded profile photo. */
  picture: string | null
  /** Set when this user selected an uploaded profile photo. */
  profilePictureUpdatedAt: Date | null
}

/** One org from the caller's perspective (the console org picker / Settings). */
export interface OrgRecord {
  id: string
  /** Optional display name; null falls back to `slug` in the console. */
  name: string | null
  slug: string
  /** Console avatar descriptor (protocol AgentIcon); null ⇒ generated default. */
  icon: AgentIcon | null
  /** Default applied to both directional policies of newly created agents. */
  defaultAgentVisibility: AgentCallPolicy
  /** Seeds the auto-upgrade switch of daemons created in this org from now on. */
  defaultDaemonAutoUpgrade: boolean
  /** Mobile push notifications leave the conversation title out (mobile-push.md §5.3). */
  pushHideTitles: boolean
  /** Console onboarding wizard done (finish OR skip) — owners of a false org get the wizard. */
  onboardingCompleted: boolean
  /** Getting-started tutorial position: checklist steps passed (completed or skipped). */
  gettingStartedStep: number
  /** The asking user's role in it. */
  role: OrgMemberRole
  memberCount: number
  /** Daemons that ever connected (provisioned-only rows excluded) — the console's onboarding signal. */
  daemonCount: number
  createdAt: Date
  /** Last update — the icon endpoint's `?v=` cache-buster for an uploaded org icon. */
  updatedAt: Date
}

/** One org's footprint, for the per-org gauges (observability/org-metrics.ts). */
export interface OrgTelemetryRow {
  /** What every count is labelled with — an id, so no rename can retire a series. */
  orgId: string
  /** The org's handle. Reported ONLY on the `info` series, never as a label on a count: it is
   *  mutable, and labelling a count with it would retire that count on rename. The org's optional
   *  display name is deliberately NOT read — free-form text does not belong in a metrics backend. */
  slug: string
  /** Daemons registered to the org, any status. An install-wide pool member belongs to NO org
   *  (`daemon.orgId IS NULL`) and is counted for none of them — a pool-backed org reads zero here
   *  however much of the pool it occupies, which `duty_group` is the ledger for. */
  daemons: number
  /** Agents defined in the org, any status — including inactive and unplaced ones. A brand-new org
   *  reads 1, not 0: `provisionPresetAgents` gives every org the `agentconnect` preset at creation
   *  unless the install sets `PRESET_AGENTS_ENABLED=false`. */
  agents: number
  /** Sessions the org has ever started. `session_meta` has no retention sweep, so this is a
   *  lifetime total that only grows; the windows below are what carry a trend. */
  sessionsTotal: number
  /** Sessions STARTED in the last 30 days / 24 hours — a rate, not an occupancy: a long-running
   *  session is counted once, in the window it began. */
  sessions30d: number
  sessions24h: number
}

export interface OrgDeleteResult {
  status: 'deleted' | 'review_cleanup_pending' | 'daemons_present'
  /** Hook rules made inert by the same transaction; callers remove them from
   * the relay pool after commit. */
  removedHookIds: string[]
}

/** What the identity provider's linked sign-in methods say about an account's addresses. */
export interface EmailEvidence {
  /** Addresses reported by a method that verifies them: a social method other than Microsoft, or the deployment's connector when it takes only verified ones. */
  verified: readonly string[]
  /** Addresses a linked Microsoft identity reports, which its tenant sets. */
  tenant: readonly string[]
  /** The address each SSO connector's identity on the account asserts. */
  asserted: readonly { connectorId: string; email: string }[]
}

export interface UserRepo {
  /**
   * Just-in-time provision (or fetch) the local user behind a verified OIDC `sub`.
   * First sight of a subject = signup: the user row is created (or an invited,
   * email-only row is claimed by setting its `oidcSubject`). NO organization is
   * created here — org membership is only ever explicit (accepting an invite, or
   * creating one from org onboarding), so a fresh account legitimately belongs to
   * none. Later calls are a cheap idempotent fetch (plus the synthetic-email
   * upgrade). Authorization remains per-request (`resolveOrgContext`); the last
   * console choice is only a preference on the user's membership.
   */
  provisionOidcUser(input: ProvisionOidcUserInput): Promise<{ userId: string }>

  /**
   * Does this user row still exist? The human-auth plane asks per authenticated
   * request, because an admin can delete an account out from under a live browser
   * session (and under the auth plane's `sub → userId` memo). False ⇒ the caller's
   * identity is gone: the session is rejected so the client signs out, rather than
   * silently re-provisioning a new account behind the old session.
   */
  exists(userId: string): Promise<boolean>

  /**
   * Record that `oidcSubject`'s local account was found deleted at `cutoffAt`, so
   * the decision outlives this process (a restart would forget an in-memory one, and
   * a restart is exactly when a live pre-deletion session would slip through and
   * re-provision). `expiresAt` keeps it expiry-limited — a boundary, not a ban.
   * Idempotent: a later cutoff wins; an earlier one never moves the boundary back.
   * Also prunes expired rows.
   */
  recordDeletedIdentity(oidcSubject: string, cutoffAt: Date, expiresAt: Date): Promise<void>

  /**
   * The recorded cutoff for `oidcSubject`, or null when there is none or it has
   * expired at `now`. Read once per subject per process (first sight), never on the
   * hot path.
   */
  deletedIdentityCutoff(oidcSubject: string, now: Date): Promise<Date | null>

  /** The org's members (oldest first) for the console Settings page. */
  listMembers(orgId: string): Promise<OrgMemberRecord[]>
  /** The active member of the organization who signs in as this subject, or null. */
  memberByOidcSubject(orgId: string, oidcSubject: string): Promise<OrgMemberRecord | null>
  /** The active human member whose own address this is for this organization (`recordEmailEvidence`), the first `verifiedEmailHolders` names, or null when none is; verified for another organization never matches. */
  memberByVerifiedEmail(orgId: string, email: string): Promise<OrgMemberRecord | null>
  /** Every active human member whose own address this is for this organization, most recently active first (latest session read, then newest account); empty when nobody holds it. */
  verifiedEmailHolders(orgId: string, email: string): Promise<OrgMemberRecord[]>
  /** The user's active human membership of the organization, or null for anyone else. */
  activeMember(orgId: string, userId: string): Promise<OrgMemberRecord | null>

  /**
   * Change one member's role under the organization owner-transition lock.
   * Rechecks that the actor is still an owner and refuses to demote the final
   * owner before committing.
   */
  setMemberRole(orgId: string, userId: string, role: OrgMemberRole, actingUserId: string): Promise<OrgMemberRecord>

  /**
   * Add a member directly by email (no email is sent). An existing user gains a
   * membership immediately; an unknown email creates an invited user row (no
   * `oidcSubject`) that its owner claims on first SSO sign-in. Throws Prisma
   * P2002 (→ 409) when the user is already a member.
   */
  addMemberByEmail(orgId: string, email: string, role: OrgMemberRole, actingUserId?: string): Promise<OrgMemberRecord>

  /** Leave, or remove another member as an owner: prune Selected audiences (repairing any that would empty), revoke their Computers, apply `chat`, pass artifacts owned by `user:<id>` or `linkedIdentities` to organization owners, then delete the membership; refuses the final owner. */
  removeMember(
    orgId: string,
    userId: string,
    actingUserId: string,
    chat?: MemberChatRelease,
    linkedIdentities?: readonly string[]
  ): Promise<MemberRemovalResult>

  /** Every org the user belongs to, suspended memberships included; `soleOwner` marks one leaving would orphan. */
  listAccountMemberships(userId: string): Promise<AccountMembershipRecord[]>

  /** Delete the account row and record its sign-in cutoff in one transaction; the caller has already left every org. */
  deleteAccount(userId: string, cutoffAt: Date, expiresAt: Date): Promise<void>

  /** Unlocked dry-run of `removeMember` for the confirmation dialog — advisory display only, never an authorization input. */
  previewMemberRemoval(
    orgId: string,
    userId: string,
    actingUserId: string,
    chat?: MemberChatRelease
  ): Promise<MemberRemovalPreview>

  /** Attach a known user to an org. */
  addMember(orgId: string, userId: string, role: OrgMemberRole): Promise<void>

  /** The org's service accounts, oldest first (daemon-api-key-auth.md §6). */
  listServiceAccounts(orgId: string): Promise<ServiceAccountRecord[]>

  /** One of the org's service accounts; null for any other user id. */
  getServiceAccount(orgId: string, userId: string): Promise<ServiceAccountRecord | null>

  /** Create a service account and its one membership; its address is `<name>-<6 random>@sa.agentconnect.md`. */
  createServiceAccount(orgId: string, input: { name: string; role: ServiceAccountRole }): Promise<ServiceAccountRecord>

  /** Edit a service account's display name or role; throws `OrgMembershipMissing` for any other user id. */
  updateServiceAccount(
    orgId: string,
    userId: string,
    patch: { displayName?: string; role?: ServiceAccountRole }
  ): Promise<ServiceAccountRecord>

  /** Remove a service account with the acting owner as repair member, then delete its user row, in one transaction. */
  deleteServiceAccount(orgId: string, userId: string, actingUserId: string): Promise<void>

  /** Whether `userId` names a service account; false for an unknown id. */
  isServiceAccount(userId: string): Promise<boolean>

  /** The caller's own profile (`GET /me`); null when the row is gone. */
  getProfile(userId: string): Promise<UserProfileRecord | null>
  /** The stored address when a sign-in method verified it as the account's own; null otherwise (security notices go only there). */
  verifiedEmail(userId: string): Promise<string | null>
  /** Count one new-device email against the member's rolling window; false once `cap` went out within `windowMs` (§4.5). */
  reserveDeviceNotice(userId: string, now: Date, cap: number, windowMs: number): Promise<boolean>

  /** Self-service display-name edit (`PATCH /me`). Email remains immutable here;
   * profile-photo bytes have their own validated upload route. Throws P2025 (→ 404)
   * when the row is gone. */
  updateProfile(userId: string, patch: { displayName: string }): Promise<UserProfileRecord>

  /** Mark an uploaded profile photo as active. The object-store write happens at
   * the HTTP edge before this durable pointer is changed. */
  setProfilePicture(userId: string, updatedAt: Date): Promise<UserProfileRecord>
  /** Remove the custom-photo marker so the OIDC picture becomes visible again. */
  clearProfilePicture(userId: string): Promise<UserProfileRecord>

  /**
   * The user's OIDC `sub` — the ONLY place it leaves persistence, feeding the
   * github user-authz identity assertion (Logto Mgmt lookup). Null for rows
   * without one (invited-not-yet-signed-in, seeded dev users) — callers treat
   * that as "no identity", never as a pass.
   */
  getOidcSubject(userId: string): Promise<string | null>
  /** The provider user id of the user's linked Google identity, which a Chat `users/{id}` names (google-chat-integration.md §10.6). */
  getGoogleAccountId(userId: string): Promise<string | null>
  /** Record what the identity provider reported (null clears); the id moves off any other row that held it. */
  setGoogleAccountId(userId: string, googleAccountId: string | null): Promise<void>
  /** Record what the linked sign-in methods say about the stored address; evidence that is gone is dropped. */
  recordEmailEvidence(userId: string, evidence: EmailEvidence, at: Date): Promise<void>
}

export interface OrgRepo {
  /** Every org the user belongs to, with their role — most recently selected
   * first, then insertion order for memberships without a selection. */
  listForUser(userId: string): Promise<OrgRecord[]>
  /** Remember this member's active organization. Throws P2025 when the
   * membership no longer exists. */
  selectForUser(orgId: string, userId: string, selectedAt: Date): Promise<void>
  /** Create an org with `ownerUserId` as its first owner (one transaction). */
  create(input: {
    name: string | null
    slug: string
    ownerUserId: string
    /** Optional deployment quota; checked atomically against orgs created by this user. */
    maxOrgsPerUser?: number
  }): Promise<OrgRecord>
  /** Update org settings. Throws P2025 when absent, P2002 on a slug collision. */
  update(
    orgId: string,
    patch: {
      name?: string | null
      slug?: string
      icon?: AgentIcon | null
      defaultAgentVisibility?: AgentCallPolicy
      defaultDaemonAutoUpgrade?: boolean
      pushHideTitles?: boolean
      onboardingCompleted?: boolean
      gettingStartedStep?: number
    }
  ): Promise<{ id: string; name: string | null; slug: string }>
  /** Set the org's console icon descriptor (the upload/delete path). Bumps `updatedAt`
   *  so the icon endpoint's `?v=` cache-buster changes. Throws P2025 when absent. */
  setIcon(orgId: string, icon: AgentIcon | null): Promise<{ id: string; updatedAt: Date }>
  /** The org's icon descriptor + last-update time, by id — the public icon endpoint's
   *  read (no membership needed). Null when the org is absent. */
  iconById(orgId: string): Promise<{ icon: AgentIcon | null; updatedAt: Date } | null>
  /** The user's role in the org; null when not a member. */
  roleOf(orgId: string, userId: string): Promise<OrgMemberRole | null>

  /** Default directional policy for newly created agents; null when the org is absent. */
  defaultAgentVisibility(orgId: string): Promise<AgentCallPolicy | null>

  /** The org's slug (its URL segment in the console), or null when the org is absent.
   *  Used to build org-scoped session deep links (`<webAppUrl>/<slug>/sessions/<id>`). */
  slugById(orgId: string): Promise<string | null>

  /** The org's display name, its slug when it has none; null when the org is absent. */
  displayNameById(orgId: string): Promise<string | null>

  /** Up to `limit` organization ids, oldest first. */
  listIds(limit: number): Promise<string[]>

  /** Per-org daemon/agent/session counts, for the org gauges (observability/org-metrics.ts).
   *  EVERY org is returned, including one holding nothing: a series that vanishes on the way to
   *  zero is invisible on a dashboard, so the zeros have to be stated. `now` fixes the window
   *  boundaries at the caller's clock rather than the database's. */
  orgTelemetry(now: Date): Promise<OrgTelemetryRow[]>

  /**
   * Hard-delete an org. Cascades memberships, agents, crons, integrations,
   * bots and api-keys via the schema's referential actions; the Daemon FK is
   * RESTRICT on purpose (physical machines) — callers refuse deletion while
   * the org still has daemons. Throws P2025 when absent.
   */
  delete(orgId: string): Promise<OrgDeleteResult>
}

// ───────────────────────────────────────────────────────────────────────────
// OrgInviteLinkRepo — one fixed collaborator invite per org
// ───────────────────────────────────────────────────────────────────────────

export interface OrgInviteLinkRecord {
  id: string
  orgId: string
  tokenHash: string
  displayTail: string
  expiresAt: Date
  revokedAt: Date | null
  createdByUserId: string | null
  createdAt: Date
}

export interface OrgInviteAcceptOrg {
  id: string
  slug: string
  name: string | null
}

export type OrgInviteAcceptResult =
  { status: 'accepted' | 'already_member'; org: OrgInviteAcceptOrg } | { status: 'unavailable' }

// ───────────────────────────────────────────────────────────────────────────
// WaitlistRepo — closed-beta admission
//   The CP-side surface only: read a user's admission state, let a signed-in user
//   add THEMSELVES (pending), and redeem an admin-minted join link (the ONLY writer
//   of the redemption columns + User.activatedAt). Approval / minting / admin auth
//   live in the external admin app and are NOT represented here.
// ───────────────────────────────────────────────────────────────────────────

export type WaitlistEntryStatus = 'pending' | 'approved' | 'rejected'

/** Everything `/me/access` needs, read from trusted persistence by userId (§5/§8):
 *  never from a client-supplied header. `email` is null for a synthetic placeholder
 *  address (never a real verified email — treated as "no email"), in which case
 *  `entryStatus` is not looked up (stays null). */
export interface WaitlistAccessState {
  /** User.activatedAt != null — a formal user. */
  activated: boolean
  /** How many orgs the user is a member of (>0 ⇒ an invited member passes the gate). */
  orgCount: number
  /** The user's real verified email, or null when only a synthetic placeholder exists. */
  email: string | null
  /** The user's waitlist entry status keyed by `email`; null when no entry (or no email). */
  entryStatus: WaitlistEntryStatus | null
}

export type WaitlistRedeemResult =
  | { status: 'activated' } // the user is now formal (idempotent on repeat)
  | { status: 'invalid' } // unknown / not-approved / revoked / expired token, or redeemed by another
  | { status: 'email_mismatch'; expectedEmail: string } // link was minted for a different email

export interface WaitlistRepo {
  /** Read the caller's admission state by their (trusted) user id. */
  accessState(userId: string): Promise<WaitlistAccessState>
  /**
   * Idempotently add the caller's OWN verified email as a `pending` entry. A
   * pre-existing entry is left UNCHANGED (a `rejected` one stays rejected — §11 —
   * and an approved/pending one is not disturbed); returns the resulting status.
   * `note` is the applicant's self-submitted intake (opaque JSON string, written
   * only on the CREATE path) — context for the admin app, never the email source.
   * `name` is the intake display name, mirrored into the `name` column on CREATE.
   */
  addSelf(email: string, note?: string, name?: string): Promise<WaitlistEntryStatus>
  /**
   * Redeem an admin-minted join link for a signed-in user (single transaction,
   * row-level `FOR UPDATE`, waitlist-and-login.md §6). On success sets
   * `User.activatedAt` and stamps `redeemed*` (including
   * `redeemedEmail`). Conditional email binding: a BOUND entry (email set) must match
   * `verifiedEmail` (already normalized) or the redeem fails `email_mismatch`; a
   * BEARER entry (email null) skips the match and any verified identity may redeem it
   * once — except an ALREADY-ACTIVATED account, which is admitted WITHOUT consuming
   * the link (nothing to grant, so the one-time invite stays available).
   * Idempotent: a repeat by the SAME user returns `activated`.
   */
  redeem(tokenHash: string, userId: string, verifiedEmail: string, now: Date): Promise<WaitlistRedeemResult>
}

// ───────────────────────────────────────────────────────────────────────────
// MCP provider registry (docs/designs/centralized-tool-management.md §5-§7)
//   McpProvider = the org-level definition of an upstream MCP server. The CP
//   proxies it through a relay: agents get a proxy URL + grant key, never the
//   upstream url/credential. Three ports mirror the Bot/Integration precedent:
//   - McpProviderRepo       — metadata (NEVER selects secret material)
//   - McpProviderSecretStore — upstream auth headers (store-only, like BotSecretStore)
//   - McpGrantRepo          — bearer grant keys (store returns plaintext; persisted
//                             values pass through SecretCipher)
// ───────────────────────────────────────────────────────────────────────────

/** v1 accepts `http` only (`sse` rejected at the API edge; `stdio` never applies). */
export type McpTransport = 'http' | 'sse'

/** How the provider row was created: an operator-entered upstream (`custom`) or a
 *  connection provisioned through the open-connector integration (`open_connector`).
 *  Display + create-flow discriminator only — the relay/daemon wire is identical. */
export type McpProviderKind = 'custom' | 'open_connector'

/** How the relay authenticates to the upstream. `headers` = the operator's own credential,
 *  stored verbatim in {@link McpProviderSecretStore}. `oauth2` = the CP holds an OAuth grant
 *  and projects its CURRENT access token as the injected header, so the binding's credential
 *  changes on every refresh while the agent's proxy url and grant key never do. */
export type McpProviderAuthMode = 'headers' | 'oauth2'

/** Domain view of an `mcp_provider` row. A Shareable (visibility + complete
 *  Selected audience), so the same OSS authorization policy as agents applies.
 *  `url` is the non-secret upstream endpoint (may appear in DTOs); the upstream auth
 *  headers live in McpProviderSecretStore, the grant keys in McpGrantRepo — NEITHER
 *  ever rides this record. */
export interface McpProviderRecord extends Shareable {
  id: string // uuid — rides the wire as rc/mcp-assign.providerId
  orgId: OrgId
  name: string // reference key (unique per org); the agent enable-list keys on it
  kind: McpProviderKind
  auth: McpProviderAuthMode
  transport: McpTransport
  url: string
  /** MCP Apps (docs/designs/webchat-mcp-apps.md §4): the owning daemon hosts this provider itself
   *  rather than handing it to the runtime, so it can advertise the UI extension, read the
   *  server's `ui://` templates and render them in webchat. */
  ui: boolean
  createdByUserId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface CreateMcpProviderInput {
  orgId: OrgId
  name: string
  url: string
  kind?: McpProviderKind // default 'custom'
  auth?: McpProviderAuthMode // default 'headers'
  transport?: McpTransport // default 'http'
  ui?: boolean // default false — runtime-attached, which is what every provider was before the flag
  visibility?: ResourceVisibility // default 'org'
  sharedWith?: string[] // complete app_user.id audience when visibility='restricted'
  createdByUserId?: string
}

export interface UpdateMcpProviderInput {
  name?: string
  url?: string
  transport?: McpTransport
  /** Flipping this re-homes the provider: hosted by the daemon instead of attached to the runtime,
   *  which also renames its tools. The definition is re-pushed so every owning daemon converges. */
  ui?: boolean
}

export interface McpProviderRepo {
  create(input: CreateMcpProviderInput): Promise<McpProviderRecord>
  /** Org-fenced point read (docs/designs/org-scoped-data-layer.md §3): a
   *  cross-org id reads as absent, exactly like a missing row. This port has no
   *  `getUnscoped` — the daemon and relay reach providers through
   *  {@link McpProviderRepo.listForOrg} and {@link McpProviderRepo.listAll}, so no
   *  internal trust domain needs an id-addressed escape hatch. */
  get(orgId: OrgId, id: string): Promise<McpProviderRecord | null>
  /** The org's providers, filtered to what a supplied human principal may see
   *  (org-visible OR owned-by-them OR shared-with-them). Undefined is reserved
   *  for unfiltered internal reads. */
  listForOrg(orgId: OrgId, viewer?: ViewCtx): Promise<McpProviderRecord[]>
  /** Set visibility + share set (console access only; never crosses the wire).
   *  Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  setSharing(
    orgId: OrgId,
    id: string,
    sharing: { visibility: ResourceVisibility; sharedWith: string[] },
    byUserId?: string
  ): Promise<McpProviderRecord>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  update(orgId: OrgId, id: string, patch: UpdateMcpProviderInput): Promise<McpProviderRecord>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  delete(orgId: OrgId, id: string): Promise<void>
  /** EVERY provider across all orgs — the pool-wide set replayed to a relay that just
   *  (re)registered (its in-memory binding table starts empty; bindings are pool-wide,
   *  like bots/hooks). System-tier: deployment-level infrastructure by design. */
  listAll(): Promise<McpProviderRecord[]>
}

/** One `{name, value}` upstream auth header (same shape as the wire NameValueList). */
export interface McpHeader {
  name: string
  value: string
}

/** The ONLY read/write path for `mcp_provider_secret` (upstream auth headers).
 *  Store-only: NEVER in a DTO, NEVER pushed to a daemon (relay-only, via rc/mcp-assign).
 *  Same seam/discipline as {@link BotSecretStore}.
 *
 *  Rows are keyed by `providerId` alone and carry no org, so this store fences
 *  through its parent (org-scoped-data-layer.md §3.6): a route reaching a
 *  secret must have resolved its provider through the org-fenced
 *  {@link McpProviderRepo.get} (or just created it) first. */
/** Child of `McpProvider` — see {@link HookSecretStore} for why `orgId` is here. */
export interface McpProviderSecretStore {
  put(orgId: OrgId, providerId: string, headers: McpHeader[]): Promise<void>
  get(orgId: OrgId, providerId: string): Promise<McpHeader[] | null>
  delete(orgId: OrgId, providerId: string): Promise<void>
}

/** Domain view of an `mcp_grant` row. `key` is the PLAINTEXT bearer grant key —
 *  handed to daemons in the proxy def header, hashed (sha256) before it reaches a
 *  relay. Store-only secret: NEVER in a DTO, NEVER logged. */
export interface McpGrantRecord {
  id: string
  mcpProviderId: string
  key: string
  status: 'active' | 'revoked'
  /** Null for the organization-shared grant; the restricted agent's id otherwise (mcp-tool-permissions.md §5.1). */
  agentId?: string | null
  /** An agent grant's custody, fixed at mint (§5.6); null for the shared grant. */
  custody?: McpGrantCustody | null
  createdAt: Date
}

/** Who may hold an agent grant's key: only the daemon (approvals possible), or the runtime too (§5.6). */
export type McpGrantCustody = 'daemon' | 'runtime'

/** An active agent grant: its slot is `(provider, agentId, custody)`. */
export type McpAgentGrantRecord = McpGrantRecord & { agentId: string; custody: McpGrantCustody }

/** Grants hang off one provider and carry no org of their own — they fence
 *  through {@link McpProviderRepo} exactly like {@link McpProviderSecretStore}
 *  (org-scoped-data-layer.md §3.6). */
export interface McpGrantRepo {
  /** Mint a fresh active organization-shared grant; the caller revokes the prior one. Returns the plaintext. */
  mintFor(orgId: OrgId, providerId: string): Promise<McpGrantRecord>
  /** The provider's active organization-shared grants, oldest first; agent grants are never listed. Carries plaintext. */
  activeForProvider(orgId: OrgId, providerId: string): Promise<McpGrantRecord[]>
  /** Mint a fresh active grant for one restricted `(agent, provider)` pair. Returns the plaintext. */
  mintForAgent(
    orgId: OrgId,
    providerId: string,
    agentId: string,
    custody: McpGrantCustody
  ): Promise<McpAgentGrantRecord>
  /** One agent's active grants for a provider, oldest first, every custody. Carries plaintext. */
  activeForAgent(orgId: OrgId, providerId: string, agentId: string): Promise<McpAgentGrantRecord[]>
  /** Every active agent grant of a provider, oldest first. Carries plaintext. */
  activeRestricted(orgId: OrgId, providerId: string): Promise<McpAgentGrantRecord[]>
  /** Every active grant of one agent across providers, for unassigning their hashes before a cascade. */
  activeOfAgent(orgId: OrgId, agentId: string): Promise<McpAgentGrantRecord[]>
  /** Mark a grant revoked (idempotent). No value is opened, so no scope needed. */
  revoke(grantId: string): Promise<void>
}

/** A decision for one tool (mcp-tool-permissions.md §3.2). */
export type McpToolDecision = 'allow' | 'approval' | 'ask' | 'block'

/** The console's tool groups (§3.1). */
export type McpToolGroup = 'readOnly' | 'write' | 'other'

/** One agent's per-tool policy for one provider (§3.3, §5.1); no row means Full access. */
export interface AgentMcpToolPolicyRecord {
  agentId: string
  mcpProviderId: string
  /** The provider's name, which the agent enable-list and the daemon definitions key on. */
  providerName: string
  groups: Record<McpToolGroup, McpToolDecision>
  overrides: Record<string, McpToolDecision>
  allowTools: string[]
  approvalTools: string[]
  askTools: string[]
  catalogFetchedAt: Date | null
  updatedByUserId: string | null
  updatedAt: Date
}

export interface SaveAgentMcpToolPolicyInput {
  agentId: string
  mcpProviderId: string
  groups: Record<McpToolGroup, McpToolDecision>
  overrides: Record<string, McpToolDecision>
  allowTools: string[]
  approvalTools: string[]
  askTools: string[]
  catalogFetchedAt: Date | null
  updatedByUserId: string | null
}

/** Policies fence through the agent's organization; creating or deleting one bumps the agent's configRevision, since it changes the spec an older daemon receives. */
export interface AgentMcpToolPolicyRepo {
  get(orgId: OrgId, agentId: string, providerId: string): Promise<AgentMcpToolPolicyRecord | null>
  listForAgent(orgId: OrgId, agentId: string): Promise<AgentMcpToolPolicyRecord[]>
  listForProvider(orgId: OrgId, providerId: string): Promise<AgentMcpToolPolicyRecord[]>
  listForOrg(orgId: OrgId): Promise<AgentMcpToolPolicyRecord[]>
  /** Insert or replace; `created` is true for the pair's first policy. */
  save(
    orgId: OrgId,
    input: SaveAgentMcpToolPolicyInput
  ): Promise<{ policy: AgentMcpToolPolicyRecord; created: boolean }>
  /** Remove the pair's policy; false when there was none. */
  delete(orgId: OrgId, agentId: string, providerId: string): Promise<boolean>
}

/** One provider's catalog snapshot (§4). `tools` is metadata, never content; `fetchedAt` is null until a fetch succeeds. */
export interface McpToolCatalogRecord {
  mcpProviderId: string
  tools: McpCatalogTool[]
  fetchedAt: Date | null
  failure: string | null
  /** The `serverInfo.icons` source last stored in the icon store, and when (§4.1). */
  iconSrc?: string | null
  iconUpdatedAt?: Date | null
}

/** Catalog snapshots fence through their provider's organization. */
export interface McpToolCatalogRepo {
  get(orgId: OrgId, providerId: string): Promise<McpToolCatalogRecord | null>
  put(
    orgId: OrgId,
    providerId: string,
    snapshot: Omit<McpToolCatalogRecord, 'mcpProviderId' | 'iconSrc' | 'iconUpdatedAt'>
  ): Promise<void>
  /** Record the server icon now in the icon store, or null once it is removed. */
  setIcon(orgId: OrgId, providerId: string, icon: { src: string; updatedAt: Date } | null): Promise<void>
  /** Record a failed fetch, keeping any previous tools and `fetchedAt`. */
  recordFailure(orgId: OrgId, providerId: string, failure: string): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// MCP provider OAuth (docs/designs/mcp-provider-oauth.md)
//   The CP's OAuth grant for one `auth: 'oauth2'` provider. Three ports, the same
//   split as GitlabConnection — and for the same reason: the sealed material must
//   be unreachable from any read that can reach a DTO.
//   - McpProviderOauthRepo        — non-secret discovery/client state + the lease,
//                                   version CAS, and every transaction that writes
//                                   a sealed pair atomically with its version
//   - McpProviderOauthSecretStore — read-only view of the sealed material
//   - McpProviderOauthStateStore  — one-shot start → begin → callback rows
// ───────────────────────────────────────────────────────────────────────────

/** `pending` — never authorized, or disconnected. `connected` — a usable grant.
 *  `reauth_required` — the grant is dead upstream; only a fresh authorization repairs it. */
export type McpProviderOauthStatus = 'pending' | 'connected' | 'reauth_required'

/** Where the client_id came from — what the console explains when authorization fails. */
export type McpOauthClientSource = 'preregistered' | 'metadata_document' | 'dynamic'

/** How the client secret reaches the token endpoint: the HTTP Basic default, or in the form
 *  body for a server that advertises only `client_secret_post`. */
export type McpOauthClientSecretAuth = 'basic' | 'post'

/** Domain view of an `mcp_provider_oauth` row. Carries NO secret: the client secret and
 *  the token pair live in {@link McpProviderOauthSecretStore}. */
export interface McpProviderOauthRecord {
  mcpProviderId: string
  /** The RFC 8707 audience exactly as the resource published it — never re-canonicalized. */
  resource: string
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string | null
  scopes: string[]
  clientId: string
  clientSource: McpOauthClientSource
  /** RFC 9207: when true, an authorization response that omits `iss` must be rejected. */
  issParameterSupported: boolean
  clientSecretAuth: McpOauthClientSecretAuth
  /** The authorization request carries `prompt=consent` (OIDC Core §11, for an `offline_access` the server did not advertise). */
  promptConsent: boolean
  status: McpProviderOauthStatus
  connectedByUserId: string | null
  accessExpiresAt: Date | null
  tokenVersion: bigint
  createdAt: Date
  updatedAt: Date
}

/** A sealed (SecretCipher representation) access+refresh pair. Both are required: a grant
 *  with no refresh token dies at first expiry with nothing able to repair it, so the
 *  callback refuses one rather than binding a provider that will fail silently in an hour. */
export interface McpSealedTokenPair {
  accessToken: string
  refreshToken: string
}

/** What the start hop records before redirecting: discovery results plus the client identity
 *  it resolved (and that client's sealed secret, when the authorization server issued one). */
export interface PrepareMcpProviderOauthInput {
  resource: string
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  scopes: string[]
  clientId: string
  clientSource: McpOauthClientSource
  issParameterSupported: boolean
  clientSecretAuth: McpOauthClientSecretAuth
  promptConsent: boolean
  sealedClientSecret?: string
}

/** Child of `McpProvider`: rows are keyed by provider id and carry no org, so this port
 *  fences through its parent (org-scoped-data-layer.md §3.6) exactly like
 *  {@link McpProviderSecretStore}. */
export interface McpProviderOauthRepo {
  /** Start-hop upsert, atomic with the sealed client secret. Resets the row to `pending` and
   *  advances `tokenVersion`, so a refresh already in flight loses its CAS rather than
   *  committing a pair against a client identity that has just been replaced. */
  prepare(orgId: OrgId, providerId: string, input: PrepareMcpProviderOauthInput): Promise<McpProviderOauthRecord>
  get(orgId: OrgId, providerId: string): Promise<McpProviderOauthRecord | null>
  /** Callback commit: `connected`, the expiry, and the sealed pair land in ONE transaction
   *  with a version bump — a reader can never observe the new status with an old pair. */
  /** Callback commit, FENCED on the generation the funnel started at. False ⇒ a disconnect or
   *  a newer authorization landed while the token exchange was in flight, and this result must
   *  not resurrect the grant they retired. */
  connect(
    orgId: OrgId,
    providerId: string,
    input: {
      expectedVersion: bigint
      accessExpiresAt: Date | null
      connectedByUserId: string | null
      sealedPair: McpSealedTokenPair
    }
  ): Promise<boolean>
  /** Elect the one durable refresher. A refresh token is a cross-restart resource, so the
   *  in-process single-flight is not enough on its own — see the token service. */
  claimRefreshLease(providerId: string, owner: string, until: Date, now: Date): Promise<boolean>
  releaseRefreshLease(providerId: string, owner: string): Promise<void>
  /** One atomic refresh commit: the version CAS and the sealed pair together, or neither.
   *  False ⇒ this flight lost (a reconnect, a disconnect, or a peer refreshed first) and
   *  MUST NOT retry — the refresh token it holds has already been spent. */
  commitRefresh(
    providerId: string,
    expectedVersion: bigint,
    accessExpiresAt: Date | null,
    sealedPair: McpSealedTokenPair
  ): Promise<boolean>
  /** Version-fenced failure transition, so a stale outcome cannot overwrite newer intent
   *  such as a completed reconnect. */
  markReauthRequired(providerId: string, expectedVersion: bigint): Promise<boolean>
  /** Atomic disconnect: back to `pending`, version bumped (defeating an in-flight CAS), and
   *  the sealed material deleted. The row stays so the console can still explain the state. */
  disconnect(orgId: OrgId, providerId: string): Promise<boolean>
  /** The refresher's sweep: `connected` rows whose access token expires at or before `horizon`.
   *  That is a CANDIDATE window, not the renewal decision — whether a row is actually due
   *  depends on its own lifetime, so `accessExpiresAt` and `updatedAt` come back with it and
   *  the caller applies the one margin predicate the resolve path uses. Carries the provider's
   *  org and name because the re-push must join that provider's serialization chain, which is
   *  keyed by (orgId, name). System-tier, like `listAll`. */
  dueForRefresh(horizon: Date, limit: number): Promise<McpOauthRefreshCandidate[]>
}

/** One row the sweep may renew, with everything the margin predicate and the re-push need. */
export interface McpOauthRefreshCandidate {
  orgId: OrgId
  mcpProviderId: string
  providerName: string
  accessExpiresAt: Date | null
  /** When the current pair was committed — the start of the lifetime the margin halves. */
  updatedAt: Date
}

/** The ONLY read path for `mcp_provider_oauth_secret`. Store-only: NEVER in a DTO, NEVER
 *  logged, NEVER pushed to a daemon. Writes go through {@link McpProviderOauthRepo}, which
 *  owns the transactions that keep a pair atomic with the version it was committed at. */
export interface McpProviderOauthSecretStore {
  get(
    orgId: OrgId,
    providerId: string
  ): Promise<{ clientSecret: string | null; accessToken: string | null; refreshToken: string | null } | null>
}

/** One-shot authorization state. Structurally {@link GitlabOauthStateRecord} plus the
 *  provider it belongs to and the issuer recorded for the RFC 9207 `iss` comparison. */
export interface McpProviderOauthStateRecord {
  nonce: string
  mcpProviderId: string
  orgId: string
  userId: string
  browserHash: string | null
  returnPath: string
  verifier: string // sealed PKCE verifier
  expectedIssuer: string
  /** The grant generation this funnel started at; the callback commit is fenced on it. */
  expectedVersion: bigint
  expiresAt: Date
}

export interface McpProviderOauthStateStore {
  put(row: Omit<McpProviderOauthStateRecord, 'browserHash'>): Promise<void>
  /** Stamp the browser binding EXACTLY once. Null ⇒ unknown, expired, or already begun —
   *  one uniform failure, so a replayed begin link cannot be told from a forged one. */
  bindBrowser(nonce: string, browserHash: string, now: Date): Promise<McpProviderOauthStateRecord | null>
  /** Consume exactly once. Null ⇒ unknown, expired, or already consumed. */
  consume(nonce: string, now: Date): Promise<McpProviderOauthStateRecord | null>
  /** Bound how long a sealed verifier for an abandoned funnel lingers. */
  reapExpired(now: Date): Promise<number>
}

// ───────────────────────────────────────────────────────────────────────────
// Shared skills registry (docs/designs/shared-skills.md)
//   SkillSource = the org-level record of a bounded public GitHub source. The CP
//   stores ONLY source metadata and the numeric repository binding; content is
//   acquired and installed daemon-side. One port (no secret store / no grant).
//   Shareable, so the same visibility policy as agents/MCP.
// ───────────────────────────────────────────────────────────────────────────

/** Who vouches for a skill source: the provider-qualified numeric id of its CodeHostRepository (source-cache.md §11). */
export interface SkillSourceCredentialRef {
  provider: 'github' | 'gitlab'
  repoId: bigint
}

/** Domain view of a `skill_source` row. Shareable (visibility + complete
 *  Selected audience). Nothing here is secret. */
export interface SkillSourceRecord extends Shareable {
  id: string
  orgId: OrgId
  name: string // reference key (unique per org); the agent enable-list keys on it
  source: string // bounded GitHub acquisition input; never handed remotely to the CLI
  githubRepoId: bigint | null // nullable only for rolling migration; unbound rows do not project
  ref: string | null
  subDir: string | null
  skills: string[] // empty ⇒ install every skill; else only these
  private: boolean // credential is GitHub ⇒ daemons acquire through the org GitHub App
  credential: SkillSourceCredentialRef | null // null ⇒ anonymous
  createdByUserId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface CreateSkillSourceInput {
  orgId: OrgId
  name: string
  source: string
  githubRepoId?: bigint | null
  ref?: string | null
  subDir?: string | null
  skills?: string[]
  credential?: SkillSourceCredentialRef | null // default anonymous
  visibility?: ResourceVisibility // default 'org'
  sharedWith?: string[]
  createdByUserId?: string
}

export interface UpdateSkillSourceInput {
  name?: string
  source?: string
  githubRepoId?: bigint | null
  ref?: string | null
  subDir?: string | null
  skills?: string[]
  credential?: SkillSourceCredentialRef | null
}

export interface SkillSourceRepo {
  /** Register a source under the name-capture guard. The (orgId, name) advisory
   *  scope, the agent-reference scan, and the insert share one transaction;
   *  null ⇒ an agent still enables skills under this name (caller answers 409). */
  create(input: CreateSkillSourceInput): Promise<SkillSourceRecord | null>
  /** Org-fenced point read (docs/designs/org-scoped-data-layer.md §3): a
   *  cross-org id reads as absent, exactly like a missing row. This port has no
   *  `getUnscoped` — internal readers resolve a source by its org-unique NAME
   *  through {@link SkillSourceRepo.getByName}, which is already org-carrying. */
  get(orgId: OrgId, id: string): Promise<SkillSourceRecord | null>
  /** The org's sources, filtered by the OSS resource-visibility policy for a
   *  supplied human principal; undefined is reserved for internal reads. */
  listForOrg(orgId: OrgId, viewer?: ViewCtx): Promise<SkillSourceRecord[]>
  /** Look up a source by its org-unique name (used to resolve an agent's enable-list). */
  getByName(orgId: OrgId, name: string): Promise<SkillSourceRecord | null>
  /** Holds the (orgId, name) advisory scope for the write: agent enable-list
   *  writes authorize visibility under the same scope, so a flip cannot land
   *  between their check and their commit. Org-fenced: a cross-org id throws
   *  the same P2025 as a missing row, before that scope is taken. */
  setSharing(
    orgId: OrgId,
    id: string,
    sharing: { visibility: ResourceVisibility; sharedWith: string[] },
    byUserId?: string
  ): Promise<SkillSourceRecord>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  update(orgId: OrgId, id: string, patch: UpdateSkillSourceInput): Promise<SkillSourceRecord>
  /** Delete under the referenced-guard, in one transaction with the reference
   *  scan ('referenced' ⇒ caller answers 409; missing row ⇒ 'deleted').
   *  Org-fenced: a cross-org id is 'deleted' — the same answer as an unknown id,
   *  and (unlike 'referenced') one that discloses nothing about the foreign row. */
  delete(orgId: OrgId, id: string): Promise<'deleted' | 'referenced'>
}

/** One enabled skill Source's latest install failure for an agent (source-cache.md §11). */
export interface AgentSkillSourceStatusRecord {
  sourceName: string
  code: SkillSourceFailureCode
  reportedAt: Date
}

/** Daemon-reported skill Source failures, keyed by agent and Source name; callers fence the agent's org. */
export interface AgentSkillSourceStatusRepo {
  /** Make `failed` the agent's whole status: a Source not named installed, so its row goes. */
  replace(
    agentId: AgentId,
    failed: Array<{ sourceName: string; code: SkillSourceFailureCode }>,
    reportedAt: Date
  ): Promise<void>
  list(agentId: AgentId): Promise<AgentSkillSourceStatusRecord[]>
}

// ───────────────────────────────────────────────────────────────────────────
// Organization Knowledge + immutable managed Agent Skills revisions
// (docs/designs/organization-knowledge.md)
// ───────────────────────────────────────────────────────────────────────────

/** `promotion` is a topic page revision the witness rule wrote (organization-handbook.md §7). */
export type OrganizationArtifactSource = 'manual' | 'dream' | 'agent' | 'migration' | 'promotion'
/** `topic` is a Handbook topic page (organization-handbook.md §7). */
export type OrganizationKnowledgeKind = 'entry' | 'organization' | 'channels' | 'people' | 'topic'
export type OrganizationRecordKind = 'organization' | 'channels' | 'people'
/** Who stood behind a revision (organization-handbook.md §7.1); `unknown` where no suggestion matches or the sources disagree. */
export type OrganizationKnowledgePublication = 'manual' | 'reviewed' | 'automatic' | 'unknown'
export type OrganizationKnowledgeVisibility = 'all' | 'selected'
export type OrganizationKnowledgeWriterKind = 'research' | 'getting-to-know' | 'conversation' | 'person'
/** The agent an organization read is served for, and whether its conversation holds outsiders (§15.3). */
export interface KnowledgeReader {
  agentId: string
  withOutsiders?: boolean
  /** The entries the agent narrowed itself to (§17); absent ⇒ every entry it may read. */
  entryIds?: readonly string[]
}
export interface KnowledgeVisibilityInput {
  visibility: OrganizationKnowledgeVisibility
  readers: string[]
}
export type OrganizationSuggestionKind = 'knowledge' | 'skill'
export type OrganizationSuggestionOperation = 'create' | 'update'
export type OrganizationSuggestionState = 'pending' | 'accepted' | 'rejected'
/** A Dream's candidate, or one an agent wrote in a turn, whose session stands in `dreamId` (organization-knowledge.md §16.1). */
export type OrganizationSuggestionSource = 'dream' | 'agent'

export interface OrganizationKnowledgeRecord {
  id: string
  orgId: OrgId
  title: string
  currentRevision: number
  archivedAt: Date | null
  archivedByUserId: string | null
  createdAt: Date
  updatedAt: Date
  kind: OrganizationKnowledgeKind
  visibility: OrganizationKnowledgeVisibility
  readers: string[]
  readersFollowAssistantMode: boolean
  /** A topic page's name and the line the topic map shows; null on every other kind. */
  slug: string | null
  description: string | null
  content: string
  summary: string | null
  tags: string[]
  digest: string
  source: OrganizationArtifactSource
  publication: OrganizationKnowledgePublication
  sourceAgentId: string | null
  sourceDreamId: string | null
  sourceCandidateId: string | null
  sourceSessionIds: string[]
  createdByUserId: string | null
  reviewedByUserId: string | null
  writerKind: OrganizationKnowledgeWriterKind | null
  revisionCreatedAt: Date
  /** The current revision was published without review (organization-knowledge.md §16.3); set by the reads that show it. */
  autoPublished?: boolean
}

export interface OrganizationKnowledgeRevisionRecord {
  knowledgeId: string
  revision: number
  content: string
  summary: string | null
  tags: string[]
  digest: string
  source: OrganizationArtifactSource
  publication: OrganizationKnowledgePublication
  sourceAgentId: string | null
  sourceDreamId: string | null
  sourceCandidateId: string | null
  sourceSessionIds: string[]
  createdByUserId: string | null
  reviewedByUserId: string | null
  writerKind: OrganizationKnowledgeWriterKind | null
  createdAt: Date
  /** Published without review (organization-knowledge.md §16.3). */
  autoPublished?: boolean
}

export interface ManagedSkillRecord {
  id: string
  orgId: OrgId
  name: string
  description: string
  currentRevision: number
  archivedAt: Date | null
  archivedByUserId: string | null
  createdAt: Date
  updatedAt: Date
  digest: string
  compressedBytes: number
  expandedBytes: number
  fileCount: number
  manifest: Record<string, unknown>
}

export interface ManagedSkillRevisionRecord {
  managedSkillId: string
  revision: number
  archive: Uint8Array
  digest: string
  compressedBytes: number
  expandedBytes: number
  fileCount: number
  manifest: Record<string, unknown>
  source: OrganizationArtifactSource
  sourceAgentId: string | null
  sourceDreamId: string | null
  sourceCandidateId: string | null
  sourceSessionIds: string[]
  createdByUserId: string | null
  reviewedByUserId: string | null
  createdAt: Date
}

export interface OrganizationSuggestionRecord {
  id: string
  orgId: OrgId
  sourceAgentId: string
  sourceDaemonId: string | null
  dreamId: string
  candidateId: string
  source: OrganizationSuggestionSource
  /** Marked at first insert for publication without review; an owner's own acceptance clears it (§16.3). */
  autoPublish: boolean
  kind: OrganizationSuggestionKind
  operation: OrganizationSuggestionOperation
  targetArtifactId: string | null
  targetRevision: number | null
  title: string
  summary: string | null
  tags: string[]
  digest: string
  contentBytes: number
  sessionIds: string[]
  state: OrganizationSuggestionState
  reviewedByUserId: string | null
  reviewedAt: Date | null
  reviewReason: string | null
  acceptedArtifactId: string | null
  acceptedArtifactRevision: number | null
  createdAt: Date
  updatedAt: Date
}

export interface OrganizationArtifactProvenance {
  source: OrganizationArtifactSource
  sourceAgentId?: string
  sourceDreamId?: string
  sourceCandidateId?: string
  sourceSessionIds?: string[]
  createdByUserId?: string
  reviewedByUserId?: string
}

/** Who writes a record entry: an assistant-mode agent with its writer kind, or a console user. */
export type OrganizationRecordProvenance =
  | { source: 'agent'; sourceAgentId: string; writerKind: OrganizationKnowledgeWriterKind }
  | { source: 'manual'; createdByUserId?: string }

export interface OrganizationRecordWriteInput {
  baseRevision: number
  content: string
  provenance: OrganizationRecordProvenance
  optOut: { mark: string[]; lift: string[] }
  now: Date
}

export type OrganizationRecordWriteResult =
  | { outcome: 'written'; entry: OrganizationKnowledgeRecord; optOut: string[] }
  | { outcome: 'conflict'; entry: OrganizationKnowledgeRecord; optOut: string[] }
  | { outcome: 'missing' }

export interface OrganizationRecordStatus {
  /** The agent that claimed research, else the last one that wrote a research revision. */
  researchAgentId: string | null
  researchedAt: Date | null
  runningSince: Date | null
  entries: OrganizationKnowledgeRecord[]
}

/** The organization record's three entries, read and written by kind (assistant-mode.md §5.16). */
export interface OrganizationRecordRepo {
  /** `create` makes the record when the organization has none yet, for an agent's first read. */
  read(
    orgId: OrgId,
    kind: OrganizationRecordKind,
    create?: { sourceAgentId: string }
  ): Promise<{ entry: OrganizationKnowledgeRecord; optOut: string[] } | null>
  write(
    orgId: OrgId,
    kind: OrganizationRecordKind,
    input: OrganizationRecordWriteInput
  ): Promise<OrganizationRecordWriteResult>
  status(orgId: OrgId): Promise<OrganizationRecordStatus>
  optOut(orgId: OrgId): Promise<string[]>
}

/** A fact's state (organization-handbook.md §7). */
export type HandbookFactStatus = 'active' | 'disputed' | 'stale' | 'retired'

/** One topic page as the map and the console list it. */
export interface HandbookTopicRow {
  id: string
  slug: string
  title: string
  description: string | null
  visibility: OrganizationKnowledgeVisibility
  readers: string[]
  currentRevision: number
  /** When the current revision was written. */
  changedAt: Date
  /** Facts in the current revision that are neither retired nor stale. */
  factCount: number
  disputedCount: number
  staleCount: number
  /** Every agent's reads since the window's first day. */
  orgReads: number
  /** The named reader's reads in that window; 0 when none is named. */
  readerReads: number
  /** Since when an owner keeps the topic above the map's cut-off; null when it is not pinned. */
  pinnedAt: Date | null
  archivedAt: Date | null
  /** The current revision's size. */
  bytes: number
  /** Observations waiting to join the page that have not expired, whatever holds them. */
  waiting: number
  /** Disputed lines of the current revision that a person protects, so no evidence retires them. */
  disputedProtected: number
  /** Waiting observations that say what a fact a person retired said, with no live fact saying it. */
  waitingOnRetired: number
}

/** The evidence one automatic change rested on, by class. */
export interface HandbookEvidenceCounts {
  stated: number
  witness: number
  privateShare: number
}

/** What a write of a topic page adds to its entries under Recent changes. */
export interface HandbookChangeContext {
  evidence?: HandbookEvidenceCounts
  /** The change this write reverses. */
  undoes?: string
}

/** A core entry or topic page with what decides who reads it. */
export interface HandbookPageRow {
  id: string
  kind: OrganizationKnowledgeKind
  title: string
  slug: string | null
  visibility: OrganizationKnowledgeVisibility
  readers: string[]
}

/** One fact of a page's current revision; `line` is where it first stands in it. */
export interface HandbookFactRecord {
  id: string
  pageId: string
  subject: string
  text: string
  source: string
  /** `YYYY-MM-DD`, as on the line. */
  date: string
  status: HandbookFactStatus
  takesEvidence: boolean
  protectedBy: string | null
  firstSeenAt: Date
  lastConfirmedAt: Date | null
  line: number
}

/** A fact a search found, with the page revision it was found in and what decided, in that same read, who reads the page. */
export interface HandbookFactHit extends HandbookFactRecord {
  revision: number
  page: HandbookPageRow
}

export interface HandbookTopicInput {
  slug: string
  title: string
  description?: string | null
  content: string
  visibility?: KnowledgeVisibilityInput
  /** Checked when the topic exists; a mismatch writes nothing. */
  expectedRevision?: number
  /** Who stands behind the revision; unsaid, `manual` for a person's write and `unknown` for any other. */
  publication?: OrganizationKnowledgePublication
  change?: HandbookChangeContext
}

/** A fact that left its page, as the console lists it to be restored. */
export interface HandbookRetiredFact {
  id: string
  subject: string
  text: string
  source: string
  date: string
  retiredAt: Date | null
  /** `user:<id>`, `evidence`, or null when the index does not know. */
  retiredBy: string | null
}

/** The Handbook's read side (organization-handbook.md §5, §7): topic pages, the fact index and reads by day. */
export interface HandbookRepo {
  /** Store a topic page's next revision, or its first, and index its facts in the same transaction; null on a stale `expectedRevision`. */
  putTopicPage(
    orgId: OrgId,
    input: HandbookTopicInput,
    provenance: OrganizationArtifactProvenance,
    now?: Date
  ): Promise<OrganizationKnowledgeRecord | null>
  /** The organization's topic pages, or the one named, archived ones only when asked for; `since` is the first day reads count from, `now` the instant a waiting observation must outlast. */
  listTopics(
    orgId: OrgId,
    input: { since: Date; agentId?: string; now?: Date; pageId?: string; includeArchived?: boolean }
  ): Promise<HandbookTopicRow[]>
  /** The core entries and topic pages that are not archived. */
  listPages(orgId: OrgId): Promise<HandbookPageRow[]>
  /** Org-fenced: one topic page, by id or by name, with the text of the revision its row names; an archived one only when asked for. */
  getTopic(
    orgId: OrgId,
    ref: { id: string } | { slug: string },
    options?: { includeArchived?: boolean }
  ): Promise<OrganizationKnowledgeRecord | null>
  /** Org-fenced: the facts that left a topic page and were not brought back, most recently retired first. */
  retiredFacts(orgId: OrgId, pageId: string): Promise<HandbookRetiredFact[]>
  /** Org-fenced: the facts of one revision of a page, in line order: the current one without its retired facts, or a named one with every fact that stands in it, as each is now. */
  listFacts(orgId: OrgId, pageId: string, revision?: number): Promise<HandbookFactRecord[]>
  /** Facts of the given pages' current revisions whose text holds any of the `ILIKE` patterns, newest first; each row's revision and page come from the one statement that found it. */
  searchFacts(
    orgId: OrgId,
    input: { pageIds: readonly string[]; patterns: readonly string[]; limit: number }
  ): Promise<HandbookFactHit[]>
  /** Org-fenced: the text of the named revisions, by `handbookRevisionKey`. */
  revisionContents(orgId: OrgId, refs: readonly { pageId: string; revision: number }[]): Promise<Map<string, string>>
  /** Count one read of a page by an agent on `day`; both must belong to the organization. */
  recordRead(orgId: OrgId, pageId: string, agentId: string, day: Date): Promise<void>
  /** Derive a page's locations again from its revisions, or every page's of the organization; no fact changes its id. */
  rebuild(orgId: OrgId, pageId?: string, now?: Date): Promise<{ pages: number; facts: number; locations: number }>
  /** Index one batch, in id order after `after`, of the pages whose current revision has no location, which a replica that predates the index leaves behind. */
  indexStalePages(input?: {
    since?: Date
    after?: string
    limit?: number
    now?: Date
  }): Promise<{ pages: number; last: string | null }>
}

export type HandbookChangeKind =
  | 'topic_created'
  | 'topic_edited'
  | 'topic_archived'
  | 'topic_unarchived'
  | 'fact_added'
  | 'fact_changed'
  | 'fact_disputed'
  | 'fact_retired'
  | 'fact_restored'

/** One entry of Recent changes (organization-handbook.md §9.1): what happened to which line of which topic, and whose act it was. */
export interface HandbookChangeRecord {
  id: string
  /** Its place in the feed; a later change has a greater one. */
  seq: bigint
  at: Date
  kind: HandbookChangeKind
  page: {
    id: string
    slug: string
    title: string
    archivedAt: Date | null
    visibility: OrganizationKnowledgeVisibility
    readers: string[]
  }
  /** The line as the change left it, with the fact's status now; null for a change to the page alone. */
  fact: { id: string | null; text: string; source: string; date: string; status: HandbookFactStatus | null } | null
  /** The page revision the change wrote; null for an archive. */
  revision: number | null
  publication: OrganizationKnowledgePublication
  /** The person whose act it was; null for an automatic change. */
  actorUserId: string | null
  /** The agent whose submission applied an automatic change. */
  agentId: string | null
  evidence: HandbookEvidenceCounts
  undoes: string | null
  undoneAt: Date | null
  undoneByUserId: string | null
  /** An automatic change whose line is still as the change left it, on a topic that is not archived. */
  undoable: boolean
}

/** Who reads topic pages in the console: an owner every page, anyone else a page open to every agent or narrowed to an agent they can see. */
export type HandbookViewer = { all: true } | { all: false; agentIds: readonly string[] }

export type HandbookActRefusal = 'not_found' | 'archived' | 'stale' | 'too_large' | 'conflict' | 'pins_full'
export type HandbookActResult<T = { pageId: string }> =
  ({ ok: true } & T) | { ok: false; refusal: HandbookActRefusal; message: string }

/** A person's acts on the Handbook from the console (organization-handbook.md §6.5, §7, §9): each takes the topic's lock, reads the page under it, and is listed under Recent changes. */
export interface HandbookActsRepo {
  /** Write a person's text as the page's next revision: lines left alone keep their facts, changed ones become the person's. */
  editTopic(
    orgId: OrgId,
    pageId: string,
    input: { expectedRevision: number; title?: string; description?: string | null; content: string },
    userId: string,
    now: Date
  ): Promise<HandbookActResult>
  /** Archive a topic page or bring it back; nothing is promoted onto an archived page. */
  setArchived(orgId: OrgId, pageId: string, archived: boolean, userId: string, now: Date): Promise<HandbookActResult>
  /** Keep a topic above the map's cut-off, or stop; refused when the pins would not fit the map together. */
  setPinned(orgId: OrgId, pageId: string, pinned: boolean, userId: string, now: Date): Promise<HandbookActResult>
  /** Take one fact's line off its page as the person's act, so automation does not add it back. */
  retireFact(orgId: OrgId, factId: string, userId: string, now: Date): Promise<HandbookActResult>
  /** Bring a retired fact's line back under its section, active and protected as the person's. */
  restoreFact(orgId: OrgId, factId: string, userId: string, now: Date): Promise<HandbookActResult>
  /** Reverse one automatic change that is still in place: the line it added goes, the one it retired returns, the dispute it marked is cleared. */
  undoChange(orgId: OrgId, changeId: string, userId: string, now: Date): Promise<HandbookActResult>
  /** Recent changes on the pages the viewer reads, newest first, from before `before`. */
  listChanges(
    orgId: OrgId,
    input: { viewer: HandbookViewer; before?: bigint; limit: number; pageId?: string; id?: string }
  ): Promise<HandbookChangeRecord[]>
}

/** The organization's Handbook learning switch (organization-handbook.md §6.4). */
export interface HandbookLearning {
  enabled: boolean
  changedAt: Date | null
  changedByUserId: string | null
}

export type HandbookObservationStatus = 'pending' | 'effective' | 'expired' | 'refuted'
export type HandbookObservationOrigin = 'dream' | 'stated' | 'private-share' | 'lead' | 'import'
export type HandbookEvidenceClass = 'stated' | 'witness' | 'private-share' | 'imported'

/** One piece of evidence the Control Plane already checked against its own session row. */
export interface HandbookCountedEvidence {
  class: 'stated' | 'witness' | 'private-share'
  sessionId: string
  messageRef: string
  conversation: string
}

/** A sentence for the pool, as a turn or a Dream gave it. */
export interface HandbookNewObservation {
  text: string
  topic: string
  topicDescription?: string
  source: string
  /** `YYYY-MM-DD`. */
  date: string
  origin: HandbookObservationOrigin
  /** The fact it would correct. */
  replaces?: string
}

/** One item of a `handbook/observe`, with only the evidence that counts. */
export interface HandbookSubmission {
  agentId: string
  /** The submitting agent as a reader of topic pages. */
  reader: { agentId: string; entryIds?: readonly string[] }
  now: Date
  target:
    | ({ kind: 'new' } & HandbookNewObservation)
    | { kind: 'observation'; id: string }
    | { kind: 'fact'; id: string }
    | { kind: 'contradict'; factId: string; correction?: { text: string; source: string; date: string } }
  evidence: readonly HandbookCountedEvidence[]
}

export type HandbookSubmitReason =
  | 'learning_off'
  | 'bad_shape'
  | 'topic_description_required'
  | 'topic_not_readable'
  | 'not_found'
  | 'core_entry'
  | 'gone'
  | 'pool_full'
  | 'no_witness'
  | 'needs_evidence'
  | 'daily_limit'
  | 'needs_person'
  | 'topic_full'

/** What became of one item: a fact now, waiting in the pool, evidence taken on a fact, or nothing. */
export interface HandbookSubmitResult {
  outcome: 'effective' | 'pending' | 'recorded' | 'refused'
  reason?: HandbookSubmitReason
  observationId?: string
  factId?: string
  /** The fact a confirm or contradict named, as the item left it. */
  target?: { factId: string; status: HandbookFactStatus }
  /** Pieces of evidence the item added to the count. */
  counted: number
}

/** One pending observation as the pool serves it. */
export interface HandbookPoolEntry {
  id: string
  sourceAgentId: string
  text: string
  topic: string
  topicDescription: string | null
  source: string
  date: string
  origin: HandbookObservationOrigin
  replaces: string | null
  /** Witnesses behind it: a person's message in a members-only public channel, cited or stated on. */
  witnesses: number
  createdAt: Date
  expiresAt: Date
  /** Its topic's page as the same statement read it, with what decides who reads it; null when the topic is new. */
  page: { id: string; visibility: OrganizationKnowledgeVisibility; readers: string[] } | null
}

/** One of an agent's own observations as the outcome feed lists it; `position` is its place in the feed. */
export interface HandbookOutcomeRow {
  observationId: string
  factId: string | null
  topic: string
  status: HandbookObservationStatus
  factStatus: HandbookFactStatus | null
  position: { tx: bigint; id: string }
}

/** The session columns the counting reads (organization-handbook.md §6.4). */
export interface HandbookSessionFacts {
  id: string
  agentId: string
  orgId: string
  platform: string | null
  tenantScope: string | null
  channel: string | null
  thread: string | null
  hookKind: string | null
  triggeredBy: string | null
  visibility: string
  externalProvider: string | null
}

/** The Handbook's write side (organization-handbook.md §6.3–§6.5, §7, §8): the learning switch, the pool, evidence, promotion and outcomes. */
export interface HandbookPoolRepo {
  learning(orgId: OrgId): Promise<HandbookLearning | null>
  /** Turn the switch; null when the organization is gone. */
  setLearning(orgId: OrgId, enabled: boolean, userId: string | null, now: Date): Promise<HandbookLearning | null>
  /** Org-fenced: the session rows of the given ids, for the checks evidence passes. */
  sessions(orgId: OrgId, ids: readonly string[]): Promise<HandbookSessionFacts[]>
  /** Apply one item in one transaction: store its evidence once per target and message, apply the rule, and write the page revision, fact index and evidence links when it is met. */
  submit(orgId: OrgId, submission: HandbookSubmission): Promise<HandbookSubmitResult>
  /** Pending observations, not expired, that are the agent's own or have a witness, oldest first, none on an archived topic; the topic's reader rule is the caller's. */
  pending(
    orgId: OrgId,
    input: { agentId: string; topics?: readonly string[]; patterns?: readonly string[]; limit: number; now: Date }
  ): Promise<HandbookPoolEntry[]>
  /** An agent's own observations changed after `after`, oldest change first; only changes no open transaction can still precede are listed. */
  outcomes(
    orgId: OrgId,
    input: { agentId: string; after?: { tx: bigint; id: string }; limit: number }
  ): Promise<HandbookOutcomeRow[]>
  /** Delete the sentence and evidence of pending observations past their expiry, keeping each row as `expired`; returns how many. */
  expireDue(now: Date, limit?: number): Promise<number>
  /** Apply the rule again to pending observations whose evidence may meet it, least recently considered first, where learning is on. */
  reconsiderDue(now: Date, limit?: number): Promise<{ considered: number; promoted: number }>
}

export type AcceptOrganizationSuggestionResult =
  | { outcome: 'accepted'; suggestion: OrganizationSuggestionRecord }
  | { outcome: 'not_pending'; suggestion: OrganizationSuggestionRecord }
  | { outcome: 'metadata_changed'; suggestion: OrganizationSuggestionRecord }
  | { outcome: 'stale_target'; suggestion: OrganizationSuggestionRecord }
  | { outcome: 'target_missing'; suggestion: OrganizationSuggestionRecord }
  | { outcome: 'name_conflict'; suggestion: OrganizationSuggestionRecord }

/** Acceptance without a reviewer (organization-knowledge.md §16.3): every outcome but `accepted` leaves the row pending, and an owner's outcome clears its mark. */
export type AutoPublishSuggestionResult =
  | Exclude<AcceptOrganizationSuggestionResult, { outcome: 'name_conflict' }>
  /** Unmarked, or its agent's switch is off now. */
  | { outcome: 'switch_off'; suggestion: OrganizationSuggestionRecord }
  /** The agent's automatic acceptances in the last 24 hours reached the limit. */
  | { outcome: 'daily_limit'; suggestion: OrganizationSuggestionRecord }
  /** An update whose target is not this agent's automatically published entry, visible to it. */
  | { outcome: 'not_automatic_target'; suggestion: OrganizationSuggestionRecord }

/**
 * Knowledge entries, managed skills and dream suggestions are all org-owned rows
 * addressed by id, so every point read and mutation here is org-fenced
 * (docs/designs/org-scoped-data-layer.md §3). Their REVISION tables carry no
 * `orgId` of their own and fence through the parent (§3.6) — each revision read
 * sits behind the fenced `getKnowledge` / `getManagedSkill` that admitted it.
 * Nothing in this port needs a `getUnscoped`: the daemon-facing reads
 * (`managed-skill/read`, knowledge search) resolve the org from the requesting
 * agent, which the WS handler has already proved is placed on the connection.
 */
export interface OrganizationKnowledgeRepo {
  /** `reader` narrows to the entries that agent reads (§15.1). */
  listKnowledge(
    orgId: OrgId,
    includeArchived?: boolean,
    reader?: KnowledgeReader
  ): Promise<OrganizationKnowledgeRecord[]>
  getKnowledge(orgId: OrgId, id: string): Promise<OrganizationKnowledgeRecord | null>
  /** Fences through {@link OrganizationKnowledgeRepo.getKnowledge} (§3.6). */
  listKnowledgeRevisions(id: string): Promise<OrganizationKnowledgeRevisionRecord[]>
  searchKnowledge(
    orgId: OrgId,
    input: { query: string; tags?: string[]; limit: number; reader?: KnowledgeReader }
  ): Promise<OrganizationKnowledgeRecord[]>
  createKnowledge(
    orgId: OrgId,
    input: { title: string; content: string; summary?: string; tags?: string[]; visibility?: KnowledgeVisibilityInput },
    provenance: OrganizationArtifactProvenance
  ): Promise<OrganizationKnowledgeRecord>
  /** Org-fenced: a cross-org id misses the revision CAS exactly like a stale
   *  `expectedRevision` (null), so it discloses nothing the CAS did not already. */
  updateKnowledge(
    orgId: OrgId,
    id: string,
    expectedRevision: number,
    input: { title: string; content: string; summary?: string; tags?: string[] },
    provenance: OrganizationArtifactProvenance
  ): Promise<OrganizationKnowledgeRecord | null>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  setKnowledgeArchived(
    orgId: OrgId,
    id: string,
    archived: boolean,
    byUserId?: string
  ): Promise<OrganizationKnowledgeRecord>
  /** Org-fenced; a hand edit, so People's readers stop following assistant mode. Null when absent. */
  setKnowledgeVisibility(
    orgId: OrgId,
    id: string,
    input: KnowledgeVisibilityInput
  ): Promise<OrganizationKnowledgeRecord | null>
  /** The given ids that name an entry of this organization, archived ones included (§17). */
  existingKnowledgeIds(orgId: OrgId, ids: readonly string[]): Promise<string[]>

  listManagedSkills(orgId: OrgId, includeArchived?: boolean): Promise<ManagedSkillRecord[]>
  /** Org-fenced: a cross-org id reads as absent. Every caller previously
   *  post-filtered on `row.orgId !== …`; the fence replaces that check. */
  getManagedSkill(orgId: OrgId, id: string): Promise<ManagedSkillRecord | null>
  /** Fences through {@link OrganizationKnowledgeRepo.getManagedSkill} (§3.6). */
  getManagedSkillRevision(id: string, revision: number): Promise<ManagedSkillRevisionRecord | null>
  /** Fences through {@link OrganizationKnowledgeRepo.getManagedSkill} (§3.6). */
  listManagedSkillRevisions(id: string): Promise<ManagedSkillRevisionRecord[]>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  setManagedSkillArchived(orgId: OrgId, id: string, archived: boolean, byUserId?: string): Promise<ManagedSkillRecord>

  syncSuggestions(
    orgId: OrgId,
    sourceDaemonId: string,
    suggestions: (OrganizationSuggestionInfo & {
      sourceAgentId: string
      dreamId: string
      source?: OrganizationSuggestionSource
    })[]
  ): Promise<OrganizationSuggestionRecord[]>
  listSuggestions(
    orgId: OrgId,
    filters?: { kind?: OrganizationSuggestionKind; state?: OrganizationSuggestionState; query?: string }
  ): Promise<OrganizationSuggestionRecord[]>
  /** Org-fenced: a cross-org id reads as absent. */
  getSuggestion(orgId: OrgId, id: string): Promise<OrganizationSuggestionRecord | null>
  /** Org-fenced: a cross-org id throws the same missing-row error as an
   *  unknown one, and the pending-state CAS is unchanged. */
  rejectSuggestion(
    orgId: OrgId,
    id: string,
    reviewedByUserId: string | undefined,
    reason?: string
  ): Promise<OrganizationSuggestionRecord>
  /** Org-fenced on the row-locked read that opens the transaction, before the
   *  snapshot-token comparison — so a cross-org id can never answer "stale
   *  snapshot" and confirm the foreign suggestion exists. */
  acceptKnowledgeSuggestion(
    orgId: OrgId,
    id: string,
    body: { title: string; content: string; summary: string | null; tags: string[] },
    expectedSnapshotToken: string,
    reviewedByUserId?: string
  ): Promise<AcceptOrganizationSuggestionResult>
  /** §16.3's acceptance of a marked knowledge suggestion with no reviewer, in the same transaction plus the switch, the daily limit and the update target rules. */
  publishKnowledgeSuggestion(
    orgId: OrgId,
    id: string,
    body: { title: string; content: string; summary: string | null; tags: string[] },
    expectedSnapshotToken: string,
    limit: { now: Date; since: Date; max: number }
  ): Promise<AutoPublishSuggestionResult>
  /** How many of an agent's suggestions were published without review since `since`. */
  countAutoPublished(orgId: OrgId, sourceAgentId: string, since: Date): Promise<number>
  /** Take a pending row out of the automatic path for good: from now on it waits for an owner (§16.3). */
  holdForOwner(orgId: OrgId, id: string): Promise<void>
  /** Org-fenced like {@link OrganizationKnowledgeRepo.acceptKnowledgeSuggestion}. */
  acceptSkillSuggestion(
    orgId: OrgId,
    id: string,
    body: {
      archive: Uint8Array
      /** Digest advertised by the daemon for the staged candidate tree. */
      candidateDigest: string
      /** Digest of the canonical `.skill` ZIP persisted centrally. */
      digest: string
      compressedBytes: number
      expandedBytes: number
      fileCount: number
      manifest: Record<string, unknown>
      /** Manifest metadata read from the exact staged tree. Both fields fence a
       * concurrent suggestion-inventory refresh before executable content lands. */
      name: string
      description: string
    },
    expectedSnapshotToken: string,
    reviewedByUserId?: string
  ): Promise<AcceptOrganizationSuggestionResult>
}

// ── The managed memory home in the Control Plane (memory-evolution.md §3.2.1) ──

/** One slice of a memory file, in bytes: the whole row's `size`/`mtime` and `slice = content[offset, offset+limit)`. */
export interface AgentMemoryFileSlice {
  size: number
  mtime: Date
  slice: Uint8Array
}

/** A listed row — never its content, so a directory listing costs no bytes. */
export interface AgentMemoryFileEntry {
  path: string
  size: number
  mtime: Date
  staged: boolean
}

export type AgentMemoryAppendOutcome =
  { ok: true; size: number } | { ok: false; reason: 'missing' | 'exists' | 'too-large' }

export type AgentMemoryCommitOutcome =
  { ok: true; size: number; mtime: Date } | { ok: false; reason: 'temp-missing' | 'target-is-directory' | 'conflict' }

/** `moved` / `absent` answer the port's boolean; `occupied` is a target that already has rows, which disk refuses too. */
export type AgentMemoryRenameOutcome = 'moved' | 'absent' | 'occupied'

// The `agent_memory_file` table: one row per file, directories implicit, paths the resolved `root/rel` strings (`''` = tree root).
// Every method is ONE transaction serialized per agent — the conditional-write primitive unified-memory-interface.md §5 reuses.
export interface AgentMemoryFileRepo {
  read(agentId: AgentId, path: string, offset: number, limit: number): Promise<AgentMemoryFileSlice | null>
  /** Concatenate `chunk` into the row at `path`, creating it as a staged row when `create` is set. */
  append(
    agentId: AgentId,
    orgId: OrgId,
    path: string,
    chunk: Uint8Array,
    create: boolean,
    now: Date
  ): Promise<AgentMemoryAppendOutcome>
  /** Publish `temp` as `path` under the `ifMatchMtime` precondition; the temp row is gone either way. */
  commit(
    agentId: AgentId,
    path: string,
    temp: string,
    ifMatchMtime: string | undefined,
    now: Date,
    ifAbsent?: boolean
  ): Promise<AgentMemoryCommitOutcome>
  stat(agentId: AgentId, path: string): Promise<'file' | 'dir' | 'missing'>
  /** Every row at or beneath `path` (`''` ⇒ the whole tree), for the listing to fold into entries. */
  listUnder(agentId: AgentId, path: string): Promise<AgentMemoryFileEntry[]>
  /** Whether nothing is left at or beneath `path`; removes nothing. */
  rmdir(agentId: AgentId, path: string): Promise<boolean>
  /** Remove the row at `path` and every row beneath it; absence is fine. */
  rm(agentId: AgentId, path: string): Promise<void>
  /** Remove every row beneath `path` but the one at `keep`; whether any was removed. */
  rmExcept(agentId: AgentId, path: string, keep: string): Promise<boolean>
  /** A file row is renamed; a directory prefix is rewritten on every row beneath it. */
  rename(agentId: AgentId, from: string, to: string): Promise<AgentMemoryRenameOutcome>
  utimes(agentId: AgentId, path: string, mtime: Date): Promise<void>
  /** Delete up to `limit` staged rows older than `before` — what an abandoned append sequence left. */
  sweepStaged(before: Date, limit: number): Promise<number>
  /** Every row of the agent — the forced return to a daemon home; the store service refuses `rm` of the root on purpose. */
  deleteTree(agentId: AgentId): Promise<void>
}

// The `agent_memory_store_operation` table: a `memory/store` write keyed by its operation id, applied at most once.
export interface AgentMemoryStoreOperationRepo {
  /** Answer a recorded operation from its stored reply; otherwise run it and record the reply in the same transaction. */
  once<T>(
    agentId: AgentId,
    orgId: OrgId,
    operationId: string,
    requestHash: string,
    now: Date,
    run: (files: AgentMemoryFileRepo) => Promise<T>
  ): Promise<{ reply: T } | { reusedFor: 'another-request' }>
  /** Delete up to `limit` operation records older than `before`; a re-send never outlives them. */
  sweep(before: Date, limit: number): Promise<number>
}

/** One change-log record as stored: the wire event plus the store `root` it belongs to. */
export interface AgentMemoryHistoryInput {
  id: string
  path: string
  event: 'add' | 'update' | 'delete'
  before?: string
  after: string
  at: Date
  source: 'tool' | 'console' | 'distill' | 'dream'
  truncated?: boolean
  /** The record's encoded size — the unit `MAX_HISTORY_FILE_BYTES` counts. */
  bytes: number
}

export interface AgentMemoryHistoryRetention {
  maxVersionsPerFile: number
  maxBytesPerRoot: number
}

/** One stored change-log record, as the console's `memory/history` page carries it. */
export type AgentMemoryHistoryRecord = AgentMemoryHistoryInput

/** One newest-first page of a file's change log; `nextCursor` is the id of the next not-yet-returned record. */
export interface AgentMemoryHistoryPage {
  records: AgentMemoryHistoryRecord[]
  nextCursor?: string
}

/** The `agent_memory_history` table: insert a batch, then retain by deleting — newest N per file, then a byte cap per store. */
export interface AgentMemoryHistoryRepo {
  append(
    agentId: AgentId,
    orgId: OrgId,
    root: string,
    records: AgentMemoryHistoryInput[],
    retention: AgentMemoryHistoryRetention
  ): Promise<void>
  /** Page one file's records newest first; `cursor` names the record the page starts at, and an evicted one is an empty page. */
  page(
    agentId: AgentId,
    root: string,
    path: string,
    cursor: string | undefined,
    limit: number
  ): Promise<AgentMemoryHistoryPage>
  /** Every record of the agent — the forced return to a daemon home. */
  deleteTree(agentId: AgentId): Promise<void>
  /** Every record of one store, as when a place layer is cleared. */
  deleteRoot(agentId: AgentId, root: string): Promise<void>
}

// ── External-memory plugin control plane (memory-evolution M-5A) ──

export type MemoryPluginTransport = 'streamable-http' | 'stdio'
export type ExternalMemoryConnectionStatus = 'probing' | 'ready' | 'degraded' | 'invalid'

export interface MemoryPluginSecretHeader {
  name: string
  header: string
  required: boolean
}

export interface MemoryPluginInstallationRecord {
  id: string
  orgId: OrgId
  pluginId: string
  transport: MemoryPluginTransport
  endpoint: string | null
  commandRef: string | null
  pinnedProfileMajor: 1
  expectedManifestDigest: string | null
  secretHeaders: MemoryPluginSecretHeader[]
  createdByUserId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface MemoryPluginInstallationRepo {
  create(input: {
    orgId: OrgId
    pluginId: string
    transport: MemoryPluginTransport
    endpoint?: string
    commandRef?: string
    pinnedProfileMajor: 1
    expectedManifestDigest?: string
    secretHeaders: MemoryPluginSecretHeader[]
    createdByUserId?: string
  }): Promise<MemoryPluginInstallationRecord>
  get(id: string): Promise<MemoryPluginInstallationRecord | null>
  listForOrg(orgId: OrgId): Promise<MemoryPluginInstallationRecord[]>
  delete(id: string): Promise<void>
}

export interface ExternalMemoryConnectionRecord {
  id: string
  orgId: OrgId
  installationId: string
  config: Record<string, unknown>
  status: ExternalMemoryConnectionStatus
  revision: number
  probedRevision: number | null
  pluginVersion: string | null
  profile: string | null
  manifestDigest: string | null
  capabilities: Record<string, unknown> | null
  configSchema: Record<string, unknown> | null
  declaredEgressHosts: string[]
  reasonCode: string | null
  createdByUserId: string | null
  createdAt: Date
  updatedAt: Date
}

export interface ExternalMemoryConnectionRepo {
  create(input: {
    id?: string
    orgId: OrgId
    installationId: string
    config: Record<string, unknown>
    createdByUserId?: string
  }): Promise<ExternalMemoryConnectionRecord>
  /** Org-fenced point read (org-scoped-data-layer.md §3): a cross-org id reads
   *  as absent, exactly like a missing row. No `getUnscoped` — the daemon and
   *  relay reach connections through `listForOrg` / `listAll`, never by id. */
  get(orgId: OrgId, id: string): Promise<ExternalMemoryConnectionRecord | null>
  listForOrg(orgId: OrgId): Promise<ExternalMemoryConnectionRecord[]>
  /** System-tier: the pool-wide set replayed to a relay that just (re)registered. */
  listAll(): Promise<ExternalMemoryConnectionRecord[]>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  update(orgId: OrgId, id: string, patch: { config?: Record<string, unknown> }): Promise<ExternalMemoryConnectionRecord>
  /** Org-fenced: a cross-org id throws the same P2025 as a missing row. */
  delete(orgId: OrgId, id: string): Promise<void>
  /** Revision-fenced probe fact update; stale daemon facts are ignored.
   *  System-tier: daemon-reported, fenced by the revision CAS. */
  updateProbeFact(
    id: string,
    revision: number,
    fact: {
      status: ExternalMemoryConnectionStatus
      pluginVersion?: string
      profile?: string
      manifestDigest?: string
      capabilities?: Record<string, unknown>
      configSchema?: Record<string, unknown>
      declaredEgressHosts?: string[]
      reasonCode?: string
    }
  ): Promise<boolean>
}

/** Secret values keyed by manifest logical field name. Values never enter DTOs.
 *  Rows are keyed by `connectionId` alone and carry no org, so this store fences
 *  through its parent (org-scoped-data-layer.md §3.6) — a route reaching a
 *  connection's secrets must resolve it through the org-fenced
 *  {@link ExternalMemoryConnectionRepo.get} first. */
/** Child of `ExternalMemoryConnection` — see {@link HookSecretStore} for why
 *  `orgId` is here. `keys` touches no value but keeps the fence for symmetry. */
export interface ExternalMemoryConnectionSecretStore {
  put(orgId: OrgId, connectionId: string, values: Record<string, string>): Promise<void>
  get(orgId: OrgId, connectionId: string): Promise<Record<string, string> | null>
  keys(orgId: OrgId, connectionId: string): Promise<string[]>
  delete(orgId: OrgId, connectionId: string): Promise<void>
}

export interface ExternalMemoryGrantRecord {
  id: string
  connectionId: string
  key: string
  status: 'active' | 'revoked'
  createdAt: Date
}

/** Grants hang off one connection and fence through it, exactly like
 *  {@link ExternalMemoryConnectionSecretStore} (§3.6). */
export interface ExternalMemoryGrantRepo {
  mintFor(orgId: OrgId, connectionId: string): Promise<ExternalMemoryGrantRecord>
  activeForConnection(orgId: OrgId, connectionId: string): Promise<ExternalMemoryGrantRecord[]>
  /** No value is opened, so no scope needed. */
  revoke(grantId: string): Promise<void>
}

/**
 * Transactional unit-of-work for external-memory definition/grant mutations.
 *
 * Each method runs its check-then-write pair in ONE transaction that
 * try-acquires the advisory mutation scope(s) of the resources it touches
 * (persistence/memory-connection-lock.ts) — the cross-instance replacement for
 * the process-local ExclusiveMutationGate. `busy` means another mutation holds
 * a scope; callers answer 409 and let the operator retry (fail-fast, never
 * queued). Agent writes that bind/unbind a connection take the same scopes
 * inside their own transactions (see {@link AgentRepo}), which closes the
 * check-then-delete race around the FK-less JSON agent binding.
 *
 * Secret and grant-key values pass through the configured SecretCipher BEFORE
 * a transaction opens (an encrypting provider may make network calls; a
 * transaction must never wait on one). Daemon/relay pushes stay OUTSIDE,
 * post-commit — best-effort, with reconnect snapshots as the convergence
 * backstop (docs/designs/agent-memory.md).
 */
export interface MemoryConnectionWriter {
  /** Installation existence check + connection row + sealed secret row
   *  (+ minted grant when `mintGrant`) in one transaction under the
   *  installation's scope, so it cannot interleave with the installation
   *  DELETE's reference scan. The minted grant key rides back exactly once. */
  createConnection(
    input: {
      id: string
      orgId: OrgId
      installationId: string
      config: Record<string, unknown>
      createdByUserId?: string
    },
    secrets: Record<string, string>,
    mintGrant: boolean
  ): Promise<
    | { outcome: 'created'; connection: ExternalMemoryConnectionRecord; grantKey?: string }
    | { outcome: 'installation_missing' }
    | { outcome: 'busy' }
  >
  /** Full secret replacement (when supplied) + config/revision update in one
   *  transaction under the connection's scope — a failure can no longer leave
   *  new secrets beside an old definition, so there is no compensation pair.
   *  `secrets` is the snapshot read INSIDE that transaction: the projection
   *  payload for exactly the committed revision. Pushing anything read outside
   *  the transaction can pair an older credential with a newer revision, which
   *  the relay's revision gate then pins until reconnect. */
  updateConnection(
    id: string,
    orgId: OrgId,
    patch: { config?: Record<string, unknown>; secrets?: Record<string, string> }
  ): Promise<
    | { outcome: 'updated'; connection: ExternalMemoryConnectionRecord; secrets: Record<string, string> }
    | { outcome: 'not_found' }
    | { outcome: 'busy' }
  >
  /** The rotation's durable first half: revision bump + fresh-grant mint (or
   *  newest reuse after a failed earlier rotation) under the connection's
   *  scope. The active-grant set is re-read in the transaction and compared
   *  against the caller-observed snapshot — concurrent grant churn resolves to
   *  `busy`. `secrets` is the in-transaction snapshot for the overlap push.
   *  The overlap push itself stays at the route; retirement goes through
   *  {@link finalizeGrantRotation}. */
  prepareGrantRotation(
    id: string,
    orgId: OrgId
  ): Promise<
    | {
        outcome: 'prepared'
        connection: ExternalMemoryConnectionRecord
        fresh: ExternalMemoryGrantRecord
        retiring: ExternalMemoryGrantRecord[]
        secrets: Record<string, string>
      }
    | { outcome: 'not_found' }
    | { outcome: 'busy' }
  >
  /** The rotation's durable second half, after the overlap push fully acked:
   *  revoke the retiring grants AND bump the revision in one transaction under
   *  the connection's scope. The relay honors a whole-list assign only at a
   *  strictly newer revision (and a per-hash unassign only at the exact current
   *  one), so retirement must own a revision greater than every assignment that
   *  could still carry the retired hash — the caller republishes the
   *  post-retirement allowlist under the returned connection's revision, and a
   *  delayed pre-retirement assign can no longer reintroduce the revoked grant. */
  finalizeGrantRotation(
    id: string,
    orgId: OrgId,
    retiringGrantIds: readonly string[]
  ): Promise<
    | { outcome: 'retired'; connection: ExternalMemoryConnectionRecord; secrets: Record<string, string> }
    | { outcome: 'not_found' }
    | { outcome: 'busy' }
  >
  /** Agent-binding scan + row drop (secret/grant rows cascade) in one
   *  transaction under the connection's scope, so a concurrent agent bind
   *  either commits first (⇒ 'bound') or re-verifies after and is refused.
   *  `tombstoneRevision` (current revision + 1, read under the scope) is what
   *  the caller must publish as the relay tombstone — a pre-transaction
   *  revision can be outrun by a completed rotation, and the relay ignores a
   *  tombstone at or below the revision it already holds. */
  deleteConnection(
    id: string,
    orgId: OrgId
  ): Promise<
    | { outcome: 'deleted'; tombstoneRevision: number }
    | { outcome: 'bound' }
    | { outcome: 'not_found' }
    | { outcome: 'busy' }
  >
  /** Connection-reference scan + row drop under the installation's scope (the
   *  FK is Restrict, so this converts a constraint failure into a clean 409). */
  deleteInstallation(id: string, orgId: OrgId): Promise<'deleted' | 'referenced' | 'not_found' | 'busy'>
}

// ───────────────────────────────────────────────────────────────────────────
// Organization environment registry (organization-secrets-and-variables.md).
// An organization-owned variable or secret defined once and assigned to all or
// selected agents. The Control Plane resolves assigned entries together with each
// agent's local entries before building `AgentSpec.env` / `AgentSpec.secrets`, so
// nothing new appears on the wire and no registry exists on the daemon.
// ───────────────────────────────────────────────────────────────────────────

/** Human metadata for one entry: may carry `variableValue`, NEVER a secret value. */
export interface OrganizationEnvironmentEntryRecord {
  id: string
  orgId: OrgId
  key: string
  kind: OrganizationEnvironmentKind
  /** Non-null only for `kind: 'variable'`. */
  variableValue: string | null
  /** For a secret: whether its value row exists. Derived WITHOUT reading it. */
  secretConfigured: boolean
  audience: OrganizationEnvironmentAudience
  /** Editor-conflict fence; PATCH sends it back as `expectedVersion`. */
  version: number
  /** Every explicit binding. Routes filter this to agents the caller can view. */
  agentIds: string[]
  createdByUserId: string | null
  lastModifiedByUserId: string | null
  createdAt: Date
  updatedAt: Date
}

/**
 * The authorization seam every binding-creating write passes through, evaluated
 * INSIDE the writer's transaction (design §3.4/§4).
 *
 * `all` is an automatic-enrollment policy, never an authorization bypass: the
 * writer asks this for the agent ids the ACTOR may edit and binds exactly those.
 * Restricted agents the actor cannot see are neither enumerated nor changed.
 * `viewer: undefined` is reserved for internal callers and means unfiltered.
 */
export interface OrganizationEnvironmentActor {
  actorUserId?: string
  viewer?: ViewCtx
}

/** Why an organization-environment write was refused without any value leaking. */
export type OrganizationEnvironmentWriteFailure =
  /** `expectedVersion` did not match — a competing editor already changed it. */
  | { outcome: 'version_conflict' }
  /** The entry (or the org-scoped view of it) does not exist. */
  | { outcome: 'not_found' }
  /** An agent target is invisible, non-editable, foreign, or absent. Deliberately
   *  indistinguishable from `not_found` at the API edge. */
  | { outcome: 'agent_not_found' }
  /** Would place an organization variable over an agent secret (§3.2). The keys
   *  are safe to name: they are names, not values. */
  | { outcome: 'cross_kind_conflict'; keys: string[] }
  /** Would give an agent an organization entry named like one of its live secrets (capability-requests.md §4.9.2). */
  | { outcome: 'live_secret_conflict'; keys: string[] }
  /** An affected agent's resolved AgentSpec would exceed the wire admission budget. */
  | { outcome: 'too_large'; agentIds: string[] }
  /** The key already exists in this organization's single keyspace. */
  | { outcome: 'duplicate_key' }
  /** The endpoint is only valid while the entry has `selected` audience. */
  | { outcome: 'not_selected' }

export type OrganizationEnvironmentWriteResult =
  | {
      outcome: 'ok'
      entry: OrganizationEnvironmentEntryRecord
      /** Agents whose resolved configuration changed — the fan-out set (§7). */
      affectedAgentIds: string[]
    }
  | OrganizationEnvironmentWriteFailure

export interface CreateOrganizationEnvironmentEntryInput {
  key: string
  kind: OrganizationEnvironmentKind
  /** A variable's plain value; ignored for a secret. */
  variableValue?: string
  /** An ALREADY-SEALED secret value (sealing happens before the transaction). */
  sealedSecret?: string
  audience: OrganizationEnvironmentAudience
  /** Initial explicit selection; `selected` audience only. */
  agentIds?: readonly string[]
  /** Agents to SKIP from `all` enrollment — placed on a daemon that cannot yet
   *  apply organization entries safely (§10 step 3). Computed at the HTTP edge
   *  from the live daemon registry; ignored for `selected` audience. A skipped
   *  agent enrolls on a later authorized configuration write. */
  excludeAgentIds?: readonly string[]
}

export interface UpdateOrganizationEnvironmentEntryInput {
  /** Replacement plain value for a variable. Omitted ⇒ unchanged. */
  variableValue?: string
  /** Replacement ALREADY-SEALED secret value. Omitted ⇒ unchanged. */
  sealedSecret?: string
  /** Retarget. Omitted ⇒ unchanged. */
  audience?: OrganizationEnvironmentAudience
  /** Agents to SKIP when a retarget to `all` enrolls new bindings — same
   *  daemon-compatibility skip as on create. Never removes an existing binding. */
  excludeAgentIds?: readonly string[]
}

/**
 * Metadata + binding CRUD. Every writer takes the design §5 fence — the parent
 * `Org` row `FOR UPDATE`, then the affected `Agent` rows in stable id order —
 * re-reads local names and assigned metadata under those locks, validates the
 * complete resolved spec, and increments each affected agent's `configRevision`
 * in the SAME transaction. Concurrent entry, binding, and agent-local writes
 * therefore serialize before final validation instead of each validating against
 * an obsolete partial state.
 */
export interface OrganizationEnvironmentRepo {
  /** Metadata for the Settings registry. Never joins the secret table. */
  list(orgId: OrgId): Promise<OrganizationEnvironmentEntryRecord[]>
  get(orgId: OrgId, entryId: string): Promise<OrganizationEnvironmentEntryRecord | null>
  create(
    orgId: OrgId,
    input: CreateOrganizationEnvironmentEntryInput,
    actor: OrganizationEnvironmentActor
  ): Promise<OrganizationEnvironmentWriteResult>
  /** Replace a value and/or retarget the audience under `expectedVersion`. */
  update(
    orgId: OrgId,
    entryId: string,
    expectedVersion: number,
    input: UpdateOrganizationEnvironmentEntryInput,
    actor: OrganizationEnvironmentActor
  ): Promise<OrganizationEnvironmentWriteResult>
  /** Exercise the authority each binding already delegated and remove the entry
   *  globally. Returns the agents that were receiving it so the caller can
   *  fan out; it does not disclose them to any human response. */
  delete(
    orgId: OrgId,
    entryId: string
  ): Promise<{ outcome: 'ok'; affectedAgentIds: string[] } | { outcome: 'not_found' }>
  /** Idempotent per-agent binding add/remove. `selected` audience only; both
   *  require a `resource.edit` decision for the target. */
  bind(
    orgId: OrgId,
    entryId: string,
    agentId: AgentId,
    actor: OrganizationEnvironmentActor
  ): Promise<OrganizationEnvironmentWriteResult>
  unbind(
    orgId: OrgId,
    entryId: string,
    agentId: AgentId,
    actor: OrganizationEnvironmentActor
  ): Promise<OrganizationEnvironmentWriteResult>
}

/**
 * The ONLY value-reading seam for organization secrets — the exact discipline
 * {@link AgentSecretStore} uses. It receives the same mandatory SecretCipher, so
 * at-rest encryption stays a wiring change, and metadata/DTO queries never join
 * the value table.
 */
export interface OrganizationEnvironmentSecretStore {
  /** Seal one value for a create/replacement, under the owning org's key. Runs
   *  OUTSIDE any transaction — a real cipher may make network calls and a
   *  transaction must never wait on one. */
  seal(orgId: OrgId, value: string): Promise<string>
  /** Decrypted values for the given entry ids, keyed by entry id. Missing rows
   *  are simply absent; the resolver turns that into a tombstone (§9). */
  values(orgId: OrgId, entryIds: readonly string[]): Promise<Map<string, string>>
}

/**
 * Resolves the organization contribution to one agent's (or a batch of agents')
 * effective environment. Injected into `AgentSpecAssembler`, which stays the
 * single producer of CP→daemon specs. The batch form exists so list-agent
 * endpoints do not become one query per agent.
 */
export interface OrganizationEnvironmentResolver {
  forAgent(orgId: OrgId, agentId: AgentId): Promise<OrganizationEnvironmentValues>
  forAgents(orgId: OrgId, agentIds: readonly AgentId[]): Promise<Map<string, OrganizationEnvironmentValues>>
  /**
   * Metadata-only projection for human DTOs: assigned variable values and secret
   * KEY NAMES, with no secret decryption at all.
   */
  metadataForAgents(orgId: OrgId, agentIds: readonly AgentId[]): Promise<Map<string, AssignedOrganizationMetadata>>
}

/** What an agent DTO may show about the entries assigned to that agent. */
export interface AssignedOrganizationMetadata {
  variables: Array<{ key: string; value: string }>
  secretKeys: string[]
}

export interface OrgInviteLinkRepo {
  /** The org's single link slot, including expired/revoked state. */
  getForOrg(orgId: string): Promise<OrgInviteLinkRecord | null>
  /** Create when empty, or replace an expired/revoked slot. Active ⇒ null. */
  createReplacingInactive(
    input: {
      orgId: string
      tokenHash: string
      displayTail: string
      expiresAt: Date
      createdByUserId: string
    },
    now: Date
  ): Promise<OrgInviteLinkRecord | null>
  /** Idempotently revoke + audit in one transaction. False means the id is not in that org. */
  revoke(orgId: string, inviteLinkId: string, at: Date, actorUserId: string): Promise<boolean>
  /** Validate + grant collaborator + persist redemption and its audit atomically. */
  accept(tokenHash: string, userId: string, now: Date): Promise<OrgInviteAcceptResult>
}

// ───────────────────────────────────────────────────────────────────────────
// OrgDomainRepo — domains an organization claims for SSO (organization-sso.md §3)
// ───────────────────────────────────────────────────────────────────────────

export interface OrgDomainRecord {
  id: string
  orgId: string
  domain: string
  challenge: string
  challengeExpiresAt: Date
  verifiedAt: Date | null
  lastCheckedAt: Date | null
  lastCheckOk: boolean | null
  createdAt: Date
}

/** How new members reach an organization: by invitation only, or also by an address on its verified domains (organization-sso.md §4.3). */
export type OrgMemberSource = 'invite' | 'domain'

/** A pending claim past its expiry reads as absent everywhere; only the sweeper sees it, to delete it. */
export interface OrgDomainRepo {
  /** Verified domains and live pending claims, oldest first. */
  listForOrg(orgId: string, now: Date): Promise<OrgDomainRecord[]>
  get(orgId: string, id: string, now: Date): Promise<OrgDomainRecord | null>
  /** Start a claim, or return the live row for the same domain. `taken`: another organization holds it. `limit`: the organization is at `maxPerOrg`. */
  claim(
    input: { orgId: string; domain: string; challenge: string; challengeExpiresAt: Date; maxPerOrg: number },
    now: Date,
    actorUserId: string
  ): Promise<{ record: OrgDomainRecord; created: boolean } | 'taken' | 'limit'>
  /** Verify + drop every other organization's pending claim + audit, atomically. Null: not this organization's live row. */
  markVerified(orgId: string, id: string, at: Date, actorUserId: string): Promise<OrgDomainRecord | 'taken' | null>
  /** Record a DNS check; `ok: null` keeps the last definite result (the lookup itself failed). */
  recordCheck(id: string, at: Date, ok: boolean | null): Promise<void>
  /** Delete + audit. False means the id is not in that organization. Releasing the last verified domain returns the member source to `invite`. */
  release(orgId: string, id: string, actorUserId: string): Promise<boolean>
  memberSource(orgId: string): Promise<OrgMemberSource>
  /** Set + audit; a null actor is the deployment withdrawing a feature. `no_domain`: `domain` needs a verified domain. */
  setMemberSource(
    orgId: string,
    source: OrgMemberSource,
    actorUserId: string | null
  ): Promise<OrgMemberSource | 'no_domain'>
  /** System tier: the organization that verified this domain and takes its addresses as members, or null. */
  findJoinableOrg(domain: string): Promise<string | null>
  /** System tier: organizations with an active connection or joining by domain, the ones a plan withdrawal still has to reach. */
  listOrgsUsingSso(): Promise<string[]>
  /** System tier: verified rows whose last check is older than `before`, least recently checked first. */
  listDueForRecheck(before: Date, limit: number): Promise<OrgDomainRecord[]>
  /** System tier: drop pending claims past their expiry. */
  deleteExpiredPending(now: Date): Promise<number>
  /** System tier: a row by id whatever its organization, for a deployment administrator's release. */
  getAny(id: string): Promise<OrgDomainRecord | null>
}

export type OrgSsoProtocol = 'oidc' | 'saml'

export interface OrgSsoConnectionRecord {
  id: string
  orgId: string
  logtoConnectorId: string
  protocol: OrgSsoProtocol
  testNonceHash: string | null
  testExpiresAt: Date | null
  testedAt: Date | null
  activatedAt: Date | null
  /** Set while an active connection is enforced per session (§4.5); deactivating clears it. */
  enforcedAt: Date | null
  configChangedAt: Date
  createdAt: Date
}

/** One connection per organization (organization-sso.md §3). Every state change is audited with its actor. */
export interface OrgSsoConnectionRepo {
  getForOrg(orgId: string): Promise<OrgSsoConnectionRecord | null>
  /** Create the row or record a configuration change; the test result no longer stands, enforcing stops, and an open test window ends at `at`. */
  save(
    input: { orgId: string; logtoConnectorId: string; protocol: OrgSsoProtocol },
    at: Date,
    actorUserId: string
  ): Promise<OrgSsoConnectionRecord>
  /** Open a test window; null when the organization has no connection. */
  startTest(orgId: string, nonceHash: string, expiresAt: Date): Promise<OrgSsoConnectionRecord | null>
  /** The connection whose live test window carries this nonce. */
  findLiveTest(nonceHash: string, now: Date): Promise<OrgSsoConnectionRecord | null>
  /** Mark tested and end the window at `at`; null when the window ended or the configuration changed meanwhile. */
  completeTest(id: string, nonceHash: string, at: Date, actorUserId: string): Promise<OrgSsoConnectionRecord | null>
  /** System tier: connections whose test window has ended, by time or by a change, and is not yet closed. */
  listEndedTests(now: Date): Promise<OrgSsoConnectionRecord[]>
  /** System tier: close an ended window, once what it bound has been unbound. */
  closeTest(id: string, now: Date): Promise<void>
  /** Null when the organization has no connection. */
  activate(orgId: string, at: Date, actorUserId: string): Promise<OrgSsoConnectionRecord | null>
  /** Enforce an active connection per session; null when the organization has no active connection. */
  enforce(orgId: string, at: Date, actorUserId: string): Promise<OrgSsoConnectionRecord | null>
  /** Null when the organization has no connection. */
  stopEnforcing(orgId: string, actorUserId: string): Promise<OrgSsoConnectionRecord | null>
  /** Also ends an open test window and the enforcement; a null actor is the deployment withdrawing the feature; null when there is no connection. */
  deactivate(orgId: string, at: Date, actorUserId: string | null): Promise<OrgSsoConnectionRecord | null>
  /** Delete + audit; null when the organization has no connection. */
  remove(orgId: string, actorUserId: string): Promise<OrgSsoConnectionRecord | null>
  /** System tier: the connections that own these identity-service connectors. */
  findByConnectorIds(connectorIds: readonly string[]): Promise<OrgSsoConnectionRecord[]>
  /** System tier: every verified domain of an active connection, with the connector it signs in through. */
  listActiveDomains(): Promise<{ domain: string; orgId: string; connectorId: string; enforced: boolean }[]>
  /** Grant the membership an address on the organization's domain earns, once; `recorded` means an earlier join stands, whatever became of the membership. */
  joinOnce(orgId: string, userId: string, domain: string, at: Date): Promise<'joined' | 'already_member' | 'recorded'>
  /** System tier: whether a sign-in subject already has a local user. */
  subjectIsProvisioned(oidcSubject: string): Promise<boolean>
  /** System tier: record a sign-in the organization's connection was refused for. */
  recordRefusal(orgId: string, details: { connectionId: string; subject: string; removed: boolean }): Promise<void>
}

// ───────────────────────────────────────────────────────────────────────────
// MemberSetRepo — the sets a duty may be claimed within (daemon-groups.md §2)
// ───────────────────────────────────────────────────────────────────────────

/** Where a session's rows were written: its content set, and the store id its recorder reported. */
export interface SessionContentStore {
  contentSetId: string | null
  contentStoreId: string | null
}

/** A member set. `orgId` null means CROSS-ORG (the install-wide pool), never "unassigned". */
export interface MemberSetRecord {
  id: string
  orgId: string | null
  name: string
  /** The group's consent to spread its agents' sessions across members (session-executors.md §10). */
  spreadSessions: boolean
}

export interface MemberSetRepo {
  /** The install-wide pool: the one org-less row. Null only before the migration that mints it. */
  crossOrgSetId(): Promise<string | null>
  get(setId: string): Promise<MemberSetRecord | null>
  /** Which set this daemon is a member of — the claim scope of its connection (§3). */
  setIdOf(daemonId: DaemonId): Promise<string | null>
  /** That set whole — what `auth/ok` announces, so the daemon is told a name and not just an id. */
  setOf(daemonId: DaemonId): Promise<MemberSetRecord | null>
  /** The set's members, sorted. The read path for "who could serve a `set`-placed agent". */
  memberIdsOf(setId: string): Promise<string[]>
  /** The members of a session's content set that hold the store it was written to, sorted: every
   *  member of the org-less install-wide pool, and in an org set only those reporting the session's
   *  `contentStoreId` — its machines may keep private stores, which none of them can read for
   *  another (domain/session-content.ts). `[]` for a session with no content set. */
  sharedStoreMemberIdsOf(session: SessionContentStore): Promise<string[]>
  /** Each member's reported shared store id, null for a member on a private store; [] for a set with no members. */
  memberContentStoresOf(setId: string): Promise<Array<string | null>>
  /** Record a membership under the set's tenancy invariant; throws MemberSetTenancyMismatch.
   *  The automatic path (a pool Pod on auth) — no operator precondition. */
  enroll(setId: string, daemonId: DaemonId): Promise<void>
  /** The operator path: the same row, written under the per-daemon fence so two enrolments into
   *  different sets cannot both report success (§3). Agents pinned to the machine are untouched —
   *  it stays their only eligible holder. Throws `DaemonAlreadyInSet`. */
  enrollOperator(setId: string, daemonId: DaemonId): Promise<void>
  /** One org's sets, by name. The org-less pool is never among them — it belongs to no org. */
  listForOrg(orgId: string): Promise<MemberSetRecord[]>
  /** Agents placed on each of these sets, in one query — the list read must not be N+1. Sets with
   *  no agents are absent from the map, not zero-valued. */
  agentCountsOf(setIds: readonly string[]): Promise<Map<string, number>>
  /** Create an org's set. The org-less pool is minted by migration and never through this. */
  createForOrg(orgId: string, name: string): Promise<MemberSetRecord>
  /** Rename one of an org's sets. Null ⇒ no such set in that org. */
  renameForOrg(orgId: string, setId: string, name: string): Promise<MemberSetRecord | null>
  /** Turn one of an org's sets' session spreading on or off. Null ⇒ no such set in that org. */
  setSpreadSessionsForOrg(orgId: string, setId: string, enabled: boolean): Promise<MemberSetRecord | null>
  /** Drop one of an org's sets. Refused while anything still points at it: throws
   *  `MemberSetInUse` when it has members or `set`-placed agents. False ⇒ no such set. */
  deleteForOrg(orgId: string, setId: string): Promise<boolean>
  /** Drop a membership row, refusing (`DaemonHoldsDuty`) while the daemon holds a live lease at
   *  `now` — §3's stop-and-confirm, taken with the delete under the per-daemon fence so the
   *  ledger cannot grant it one in between. */
  withdraw(daemonId: DaemonId, now: Date): Promise<void>
}

// DutyGroupRepo (k8s daemons) — the CP-hosted duty ledger

/** One entry of a member's heartbeat duty digest: the group, at the term it believes it holds. */
export interface DutyDigestEntry {
  groupId: string
  term: bigint
}

/** A ledger row plus its derived membership projection. */
export interface DutyGroupRecord {
  groupId: string
  orgId: OrgId
  holder: DaemonId | null
  /** Monotonic per group; bumped on EVERY grant — the fencing token duty-scoped actions carry. */
  term: bigint
  /** Renewal horizon; past (or null with a holder never granted) ⇒ vacant and grantable. */
  expiresAt: Date | null
  members: DutyMemberKey[]
}

/** One freshly granted group as returned by a claim. */
export interface DutyGrantRecord {
  groupId: string
  orgId: OrgId
  term: bigint
  members: DutyMemberKey[]
}

export interface AgentHomeClaim {
  granted: boolean
  /** Absent only when the claim was refused before any group was read or minted — an ineligible
   *  claimant, which has no group to name and must not learn of one. */
  groupId?: string
  term?: bigint
  /** The LIVE holder — the caller when granted, the incumbent for a `not_holder` answer otherwise,
   *  and null when the group has none. Never a lapsed lease's leftover `holder`: the re-route it
   *  would send acknowledged ingress to is a member that has stopped serving, so a drop. */
  holder: DaemonId | null
}

/** Pure plan callback run inside the reconcile transaction's org snapshot (orchestrator/dutyGroup.ts). */
export type DutyReconcilePlanner = (existing: DutyGroupRecord[]) => DutyReconcilePlan

/** One agent a member was passed over for, and the platform ids it does not advertise. */
export interface CapabilityBlockedVacancy {
  groupId: string
  agentId: AgentId
  /** The platforms this member is missing for that agent — never the full requirement. */
  missingPlatforms: string[]
}

/** One member set's capacity and unmet demand, as {@link DutyGroupRepo.poolTelemetry} reads it. */
export interface PoolTelemetryRow {
  setId: string
  setName: string
  /** The org-less set — the install-wide pool. */
  installWide: boolean
  /** Members seen within the lease horizon. */
  liveMembers: number
  /** Of those, the ones running UNBOUNDED (`maxAgents <= 0`, the daemon's sentinel for no ceiling).
   *  Non-zero means this set has no finite budget, so capacity and headroom are not defined for it. */
  unboundedMembers: number
  /** Σ `maxAgents` over the BOUNDED members — the duty budget the pool can currently spend.
   *  Meaningless while {@link PoolTelemetryRow.unboundedMembers} is non-zero. */
  capacityAgents: number
  /** Distinct agents covered by unexpired leases those members hold — the budget spent. */
  dutyAgents: number
  /** Vacant groups this set is eligible to claim and CAN deliver — unmet demand. */
  vacantGroups: number
  /** Vacant, eligible, but over the wire's member cap: never claimable at any pool size (D16). */
  oversizedVacantGroups: number
  /** Vacant and eligible, but no LIVE member of the set advertises every platform the group's
   *  integrations need — the mid-rollout gap. Split out of
   *  {@link PoolTelemetryRow.vacantGroups} for the same reason oversized groups are: scaling the
   *  pool cannot clear it, so it must not pin the capacity alarm. Rolling the image forward can. */
  capabilityBlockedVacantGroups: number
  /** Age of the oldest {@link PoolTelemetryRow.vacantGroups} entry. Sustained ⇒ nothing could take it. */
  oldestVacancySec: number
}

export interface DutyGroupRepo {
  /** Recompute input + console/introspection read. */
  listForOrg(orgId: OrgId): Promise<DutyGroupRecord[]>
  /** Everything one member currently holds (heartbeat digest reconciliation). */
  listHeldBy(holder: DaemonId): Promise<DutyGroupRecord[]>
  /** Point reads for digest classification: which of these ids still exist. */
  getByIds(groupIds: string[]): Promise<DutyGroupRecord[]>
  /** Snapshot → `planner` → apply, in ONE transaction under a per-org advisory
   *  scope, so concurrent recomputes serialize CP-instance-wide. Composition
   *  changes on held groups re-grant the same holder at a bumped term; the
   *  returned plan carries the supersessions the caller must deliver. */
  applyReconcile(
    orgId: OrgId,
    planner: DutyReconcilePlanner,
    opts: { now: Date; leaseMs: number }
  ): Promise<DutyReconcilePlan>
  /** "Grant me up to `max` vacant groups": first valid claim wins (SKIP LOCKED),
   *  each grant bumps the term. Capacity gating is the caller's.
   *  `maxMembers` excludes undeliverable (oversized) groups at the claim
   *  boundary, so they never churn or starve the vacancies behind them.
   *  Eligibility is read from the HOLDER's own set membership (domain/placement.ts), never
   *  asserted by the caller: a group is claimable only when the claimant may hold EVERY agent in
   *  it, which is what keeps a pool member off the agents a local daemon is already serving.
   *  `excludeGroupIds` carries the caller's refusal backoff. */
  claimVacant(
    holder: DaemonId,
    max: number,
    now: Date,
    leaseMs: number,
    opts?: { maxMembers?: number; excludeGroupIds?: readonly string[] }
  ): Promise<DutyGrantRecord[]>
  /** Why a claim came up short of its budget: vacancies this member is placement-eligible for and
   *  could deliver, but whose integrations name a platform its advertised `capabilities.platforms`
   *  is missing. Read-only diagnostics for the claim path's log line — the SAME capability
   *  predicate {@link DutyGroupRepo.claimVacant} gates on, so it can only ever report groups that
   *  claim actually refused. Bounded by `limit`. */
  capabilityBlockedVacancies(
    holder: DaemonId,
    now: Date,
    opts?: { maxMembers?: number; excludeGroupIds?: readonly string[]; limit?: number }
  ): Promise<CapabilityBlockedVacancy[]>
  /** The group-computation inputs for one org: every agent as a node, plus
   *  active integrations on daemon-held (socket, unrevoked) bots as edges. */
  computeInputs(orgId: OrgId): Promise<{ edges: DutyEdge[]; agents: AgentSeed[] }>
  /** Keyset rotation over orgs that can need a recompute — any org owning an
   *  agent or an existing duty group. */
  listDutyOrgs(afterOrgId: string | null, limit: number): Promise<string[]>
  /** Per-set capacity and unmet demand, for the pool gauges (observability/pool-metrics.ts).
   *  Read-only and derived entirely from the ledger, so it states what the claim paths would
   *  decide rather than a second opinion about it: `liveMs` is the same liveness horizon
   *  {@link DutyGroupRepo.newerGenerationLive} uses, `maxMembers` the same deliverability cap
   *  {@link DutyGroupRepo.claimVacant} gates on. */
  poolTelemetry(now: Date, liveMs: number, maxMembers: number): Promise<PoolTelemetryRow[]>
  /** The placement fence, re-derived from the eligibility predicate: vacate every held group its
   *  holder may no longer hold — an agent moved off a set onto a machine, or off one machine
   *  onto another. Same rule as {@link DutyGroupRepo.claimVacant}, read from the holder's side, so
   *  a lease can never outlive the placement that justified it. Returns the vacated groupIds. */
  vacateIneligible(orgId: OrgId): Promise<string[]>
  /** Batched renewal — one write per heartbeat covering every held group.
   *  Term-preserving; a reassigned group simply stops matching. Returns the
   *  renewed groupIds for digest comparison. */
  renewHeld(holder: DaemonId, now: Date, leaseMs: number): Promise<string[]>
  /** Explicit vacate (drain): holder-conditional, immediate, term kept. */
  release(holder: DaemonId, groupIds: string[]): Promise<void>
  /** First-trigger claim for a botless agent: creates the singleton home if none
   *  exists ("claiming creates the lease"), grants if vacant, otherwise names
   *  the incumbent. Idempotent for the current holder (no term churn). Gated by
   *  the SAME eligibility predicate as {@link DutyGroupRepo.claimVacant}, read
   *  inside the transaction — the rendezvous is a claim path too, and a member
   *  must not reach through it for an agent it may not hold. */
  claimAgentHome(orgId: OrgId, agentId: AgentId, holder: DaemonId, now: Date, leaseMs: number): Promise<AgentHomeClaim>
  /** Does `holder` currently hold an unexpired lease on a group covering this
   *  agent? The authorization for `duty/fetch`: a member may pull exactly the
   *  agent definitions it has won, and nothing else. */
  holdsAgent(holder: DaemonId, agentId: AgentId, now: Date): Promise<boolean>
  /** The rollout barrier (k8s-daemon-pool.md §12): is there a LIVE member of the claimant's set — one
   *  seen within `liveMs` — whose generation is different and NEWER than the claimant's? Generations
   *  are ordered by the earliest live member's `generationSince`. A claimant with a null generation,
   *  or in no set, is never held back; that is what keeps local daemons and older pods unaffected. */
  newerGenerationLive(holder: DaemonId, now: Date, liveMs: number): Promise<boolean>
  /** Record the holds this member reports in its heartbeat digest, returning the ones that became
   *  confirmed on THIS beat. A grant is applied daemon-side only after its install succeeds
   *  (#972), so the digest IS the proof that the member is serving — the same signal the
   *  self-fence and CP renewal already ride, not a new one.
   *
   *  Scoped to the exact grant: an entry only confirms while its `term` still matches the row's,
   *  so a beat that crossed a re-grant confirms nothing. */
  confirmHeld(holder: DaemonId, reported: readonly DutyDigestEntry[]): Promise<string[]>
  /** {@link DutyGroupRepo.holdersOf} restricted to CONFIRMED holds — who INGRESS may be addressed
   *  at. A holder that is still installing is a live lease and not yet a route. */
  confirmedHoldersOf(agentId: AgentId, now: Date): Promise<DaemonId[]>
  /** {@link DutyGroupRepo.confirmedHoldersOf} for a page of agents in one read; an agent nobody holds is absent. */
  confirmedHoldersOfMany(agentIds: readonly AgentId[], now: Date): Promise<Map<AgentId, DaemonId[]>>
  /** Every member currently holding an unexpired lease on a group covering this
   *  agent — the delivery half of {@link DutyGroupRepo.holdsAgent}, so a live
   *  update reaches whoever serves the agent rather than only where it is placed
   *  (orchestrator/agentDelivery.ts). Deliberately membership-only: the agent row
   *  may already be gone (a delete replicates AFTER the cascade). */
  holdersOf(agentId: AgentId, now: Date): Promise<DaemonId[]>
  /** Every agent covered by the unexpired leases `holder` holds — the duty half
   *  of the `register/ok` reconcile roster, which is `pinned-to-me ∪ held-by-me`. */
  heldAgentIds(holder: DaemonId, now: Date): Promise<AgentId[]>
}

// Atomic publication of a prepared topic/index batch in the existing CP memory home.
export interface AgentMemoryTransactionRepo {
  apply(agentId: AgentId, orgId: OrgId, request: MemoryTransactionReq, now: Date): Promise<MemoryTransactionResult>
}

// Organization-wide default keys; only internal credential delivery may read the secret value.
export interface ProviderKeyMetadata {
  provider: ProviderKeyProvider
  endpoint: string | null
  headerNames: string[]
  updatedAt: Date
}

export interface ProviderCredentials {
  apiKey: string
  endpoint: string | null
  headers: Record<string, string>
}

export interface ProviderKeyStore {
  list(orgId: OrgId): Promise<ProviderKeyMetadata[]>
  put(orgId: OrgId, provider: ProviderKeyProvider, input: SetProviderKeyInput): Promise<ProviderKeyMetadata | null>
  get(orgId: OrgId, provider: ProviderKeyProvider): Promise<ProviderCredentials | null>
  delete(orgId: OrgId, provider: ProviderKeyProvider): Promise<void>
}

// Console file-transfer upload tickets (source-cache-file-transfer.md §3): shared so any CP replica can sign.
export interface UploadTicket {
  daemonId: string
  objectKey: string
  size: number
  /** A begun upload's poll scope: the agent and path it was opened for. */
  agentId?: string
  path?: string
}

/** What a poller reads: the ticket and, once the daemon settled it, the outcome. */
export interface UploadTicketState extends UploadTicket {
  outcome?: TransferUploadOutcome
}

export interface UploadTicketRepo {
  /** Record a ticket that expires `ttlMs` after database time, sweeping expired tickets first. */
  open(id: string, ticket: UploadTicket, ttlMs: number): Promise<void>
  /** The unexpired, unsettled ticket `id` if it was issued to `daemonId`. */
  find(id: string, daemonId: string): Promise<Omit<UploadTicket, 'daemonId'> | undefined>
  /** The unexpired, unsettled ticket already uploading `objectKey` on `daemonId`, so a retry joins it. */
  pending(objectKey: string, daemonId: string): Promise<string | undefined>
  /** Record the outcome once and keep the row `retainMs` for pollers; false ⇒ unknown, expired or already settled. */
  settle(id: string, daemonId: string, outcome: TransferUploadOutcome, retainMs: number): Promise<boolean>
  /** The unexpired ticket `id`, settled or not. */
  get(id: string): Promise<UploadTicketState | undefined>
  close(id: string): Promise<void>
}
