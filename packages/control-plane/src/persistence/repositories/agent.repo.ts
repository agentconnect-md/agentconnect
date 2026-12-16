/**
 * PgAgentRepo — agent definition & placement (design §3.6, §3.14).
 */
import { applyAssistantModeSwitch, pruneKnowledgeReaders } from './organization-record.repo.js'
import { Prisma } from '../../generated/prisma/client.js'
import type { Agent, PrismaClient, User } from '../../generated/prisma/client.js'
import {
  AgentComputerSetting,
  type AgentMeetingsSetting,
  AgentMemoryBinding,
  AssistantOnboarding,
  type AssistantModePolicy,
  apiGateDecisionIds,
  autoOrFullAccessPermissionMode,
  modelSelectionDecisionIds,
  type AgentApiGates,
  type AgentModelSelection,
  type CoordinatorModel,
  type AgentModelProvider,
  type AgentRepositorySelector,
  type AgentCoordinatorFilter,
  type ChatActions,
  isCodeHostProvider,
  redactGitUrlSecrets,
  type CodeHostProvider
} from '@agentconnect.md/protocol'
import type { PrismaLike } from '../prisma.js'
import type {
  AgentCallPolicy,
  AgentCreateOpts,
  AgentRepo,
  AgentRecord,
  AgentSkillSourceFence,
  AgentMoveOpts,
  AgentUpdateOpts,
  AgentWorkspace,
  AgentWorkspaceCredential,
  CreateAgentInput,
  HookRecord,
  OrgAgentRecord,
  UpdateAgentInput,
  ViewCtx
} from '../ports.js'
import { visibilityWhere } from '../../authorization/policy.js'
import { AgentId, DaemonId, OrgId } from '../../domain/ids.js'
import {
  placementColumns,
  placementTargetOf,
  samePlacement,
  type PlacementKind,
  type PlacementTarget
} from '../../domain/placement.js'
import { parseAgentIcon, randomGlyphIcon } from '../../agents/agent-icon.js'
import { isCanonicalGithubAddress } from '../../domain/git-host.js'
import {
  lockHookReviewAgentLifecycleScope,
  lockHookReviewAgentRepoScope,
  lockHookReviewOrgProducerScope
} from '../review-projection-lock.js'
import { lockResourceWriteMemberships } from '../resource-membership-lock.js'
import { AutoPublishKnowledgeOwnerOnly } from '../../organization-knowledge/auto-publish-switch.js'
import { enterDecisionBindingFence, validateModelSelection } from '../decision-binding-fence.js'
import { lockSkillSourceNameScopes } from '../skill-source-lock.js'
import { tryLockMemoryConnectionScopes } from '../memory-connection-lock.js'
import {
  MemoryHomeRefusedError,
  managedBindingHomedInControlPlane,
  managedMemoryHomeOf,
  resolveMemoryBindingOnUpdate
} from '../../agent-memory/home.js'
import { PgAgentMemoryFileRepo, PgAgentMemoryHistoryRepo } from './agent-memory.repo.js'
import {
  assertAssistantModeDefinition,
  assistantModeEditNeedsAdmission,
  assistantModePermissionModeForEdit,
  assistantOnboardingForEdit,
  StoredAssistantModePolicyRow
} from '../../agents/assistant-mode.js'
import { MeetingsNoticeRequired, meetingsSettingOf, resolveMeetingsSetting } from '../../agents/meetings.js'
import { PgHookRepo } from './hook.repo.js'
import { joinGiteaBindingFence } from './gitea-binding-fence.js'
import { joinAzureDevOpsBindingFence } from './azure-devops-binding-fence.js'
import { lockAgentPlacement, settlePlacementChange } from './agent-placement.js'
import { assertAgentMayUseSet, assertDaemonNotInSet } from './member-set.repo.js'

/** An agent may be created already placed. A `set` placement names a set rather than a machine, so
 *  the create input carries a kind and the columns follow from it rather than from a daemon id. */
function placementCreateColumns(input: { placementKind?: PlacementKind; daemonId?: string; setId?: string }): {
  placementKind?: PlacementKind
  daemonId?: string
  setId?: string
  status?: 'active'
} {
  if (input.placementKind === 'set' && input.setId)
    return { placementKind: 'set', setId: input.setId, status: 'active' }
  return input.daemonId ? { daemonId: input.daemonId, status: 'active' } : {}
}
import {
  bumpAgentConfigRevisions,
  fenceAgentLocalConfigWrite,
  lockOrgForConfigWrite,
  orgIdOfAgent
} from './organization-environment-fence.js'
import {
  AgentMissing,
  AgentWorkspaceIntegrationConflict,
  MemoryConnectionBusy,
  MemoryConnectionMissing
} from '../errors.js'

/**
 * Enter an agent write's skill-source fence: take the (orgId, name) advisory
 * scope of every submitted ref's source (sorted), then read the source names
 * the fence's viewer can see — the set `fence.authorize` later decides against.
 * Both happen inside the write's transaction, so a source delete, same-name
 * recreate, or sharing flip serializes with the enable-list write it would
 * otherwise race (they hold the same scopes).
 */
async function enterSkillSourceFence(
  tx: Prisma.TransactionClient,
  fence: AgentSkillSourceFence
): Promise<ReadonlySet<string>> {
  await lockSkillSourceNameScopes(tx, fence.orgId, fence.names)
  const rows = await tx.skillSource.findMany({
    where: { orgId: fence.orgId, ...visibilityWhere(fence.viewer) },
    select: { name: true }
  })
  return new Set(rows.map((row) => row.name))
}

/**
 * Fence an agent write against external-memory mutations: try-lock the
 * advisory mutation scope of every touched connection (the committed binding
 * plus the one being bound), and re-verify a newly bound connection still
 * exists in this org — inside the same transaction as the agent-row write, so
 * a connection DELETE's "no agent bound" scan can never interleave with a bind
 * committing under it. Try-locks never wait, so this cannot deadlock with the
 * row locks the caller already holds.
 */
async function fenceMemoryConnections(
  tx: Prisma.TransactionClient,
  orgId: string,
  touchedConnectionIds: readonly string[],
  bindConnectionId?: string
): Promise<void> {
  const ids = [...new Set(touchedConnectionIds)]
  if (ids.length === 0) return
  if (!(await tryLockMemoryConnectionScopes(tx, ids))) throw new MemoryConnectionBusy()
  if (!bindConnectionId) return
  const connection = await tx.externalMemoryConnection.findUnique({
    where: { id: bindConnectionId },
    select: { orgId: true }
  })
  if (!connection || connection.orgId !== orgId) throw new MemoryConnectionMissing()
}

/** The external connection id a memory binding references, if any. */
function externalConnectionIdOf(memory: { provider?: string; connectionId?: string } | null | undefined): string[] {
  return memory?.provider === 'external' && memory.connectionId ? [memory.connectionId] : []
}

// The agent row plus its joined creator + last-modifier users, and the preset
// rows referencing it (⇒ `builtin`). Reads pull all three so `toRecord` can
// surface the users' display name/email and derive the built-in flag.
type AgentWithUsers = Agent & {
  createdBy: User | null
  lastModifiedBy: User | null
  presetRecords: { preset: string }[]
  azureDevOpsWorkspace: AzureDevOpsWorkspaceJoin | null
}
// An Azure DevOps workspace's routing (azure-devops-integration.md §4) is read through its binding, never stored twice.
const azureDevOpsWorkspaceJoin = {
  select: {
    connection: { select: { organization: true } },
    identity: { select: { projectId: true, repositoryId: true } }
  }
} as const
type AzureDevOpsWorkspaceJoin = {
  connection: { organization: string }
  identity: { projectId: string; repositoryId: string }
}
const withUsers = {
  createdBy: true,
  lastModifiedBy: true,
  presetRecords: { select: { preset: true } },
  azureDevOpsWorkspace: azureDevOpsWorkspaceJoin
} as const

/** The binding fence a workspace write joins: a managed workspace commits only while its binding is live. */
async function joinWorkspaceBindingFence(
  tx: Prisma.TransactionClient,
  orgId: string,
  workspace: AgentWorkspace,
  workspaceRepoId: bigint | undefined
): Promise<void> {
  if (workspace.mode !== 'git' || workspaceRepoId === undefined) return
  const credential = workspace.credential
  if (credential?.provider === 'gitea') await joinGiteaBindingFence(tx, orgId, workspaceRepoId)
  if (credential?.provider === 'azure-devops') {
    await joinAzureDevOpsBindingFence(tx, orgId, credential.connectionId, workspaceRepoId)
  }
}

async function assertWorkspaceIntegrationCompatible(
  tx: Prisma.TransactionClient,
  agentId: AgentId,
  affectedRepoIds: bigint[],
  workspace: AgentWorkspace,
  workspaceRepoId?: bigint
): Promise<void> {
  const writableRepoId =
    workspace.mode === 'git' && workspace.credential?.provider === 'github' && workspace.credential.access === 'write'
      ? workspaceRepoId
      : undefined
  const incompatibleRepoIds = [...new Set(affectedRepoIds)].filter((repoId) => repoId !== writableRepoId)
  if (incompatibleRepoIds.length === 0) return
  const blocking = await tx.hookDef.findFirst({
    where: {
      agentId,
      kind: 'github',
      enabled: true,
      repoId: { in: incompatibleRepoIds },
      OR: [{ reviewPolicy: { not: 'off' } }, { reportingMode: { not: 'off' } }]
    },
    select: { repoId: true }
  })
  if (blocking?.repoId !== null && blocking?.repoId !== undefined) {
    throw new AgentWorkspaceIntegrationConflict(blocking.repoId)
  }
}

// The runtimeOverrides JSON bag: per-agent runtime tuning the daemon applies at
// spawn (flattened into the wire AgentSpec by agentRecordToSpec).
type RuntimeOverrides = {
  model?: string
  modelProvider?: AgentModelProvider
  reasoningEffort?: string
  outputMode?: string
  showFooter?: boolean
  showStatusBar?: boolean
  fastMode?: boolean
  permissionMode?: string
  chatActions?: ChatActions
  // Operational message-processing toggle (#288). Stored in the overrides bag for
  // consistency with the sibling boolean toggles; the daemon skips all turn dispatch
  // for a paused agent. Absent ⇒ not paused.
  pause?: boolean
  env?: Record<string, string>
  // NOTE: write-only secret env vars deliberately do NOT live in this bag — they
  // are rows in `agent_secret` behind the AgentSecretStore seam.
  mcpServers?: string[]
  // Enabled shared-skills, "<sourceName>/<skillName>" or "<sourceName>/*". Stored in
  // the overrides bag like mcpServers; the CP resolves these into self-contained
  // AgentSpec.skills entries (agentSpecAssembler) when it builds the spec.
  skills?: string[]
  decisionIds?: string[]
  modelSelection?: AgentModelSelection
  // The model an `auto` coordinator runs on (auto-session-mode.md §5.4); absent means Default.
  coordinatorModel?: CoordinatorModel
  // The coordinator is off (auto-session-mode.md §3.6); absent means on.
  coordinatorDisabled?: true
  // The evaluator that screens messages before the coordinator (auto-session-mode.md §4.7).
  coordinatorFilter?: AgentCoordinatorFilter
  // The Decision gate on each chat API the agent added (shared-bot-relay.md §10.4).
  apiGates?: AgentApiGates
  // Which memory backend the agent uses (managed | native | external). Stored in
  // the overrides bag like the sibling knobs; the daemon builds the provider from it.
  memory?: AgentMemoryBinding
  // The managed computer mode (computer-use.md §4.1); which Computers it may use lives on each Computer.
  computerUse?: AgentComputerSetting
  // The Meetings setting (meeting-notetaker.md §8), its write-once acknowledgement included.
  meetings?: AgentMeetingsSetting
}

function overridesOf(a: Agent): RuntimeOverrides {
  return (a.runtimeOverrides as RuntimeOverrides | null) ?? {}
}

// A stored binding predates the fields the schema now defaults (`home`): fill on read what the input path fills on write.
function storedMemoryBinding(memory: AgentMemoryBinding | undefined): AgentMemoryBinding | null {
  if (!memory) return null
  const parsed = AgentMemoryBinding.safeParse(memory)
  return parsed.success ? parsed.data : memory
}

// Only the managed mode is the agent's; a pre-migration row switched off kept nothing on, and an unreadable one reads as none.
function computerUseOf(value: unknown): AgentComputerSetting | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const { managed, enabled } = value as { managed?: unknown; enabled?: unknown }
  if (enabled === false) return undefined
  const parsed = AgentComputerSetting.safeParse(managed === undefined ? {} : { managed })
  return parsed.success && parsed.data.managed ? parsed.data : undefined
}

// A stored policy that no longer parses reads as never configured, so a read never fails on it.
function assistantModeOf(value: unknown): AssistantModePolicy | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = StoredAssistantModePolicyRow.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

// A record that no longer parses reads as none, which takes no onboarding; the column itself is never rewritten.
function assistantOnboardingOf(value: unknown): AssistantOnboarding | undefined {
  if (value === null || value === undefined) return undefined
  const parsed = AssistantOnboarding.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

// The selector's evaluator columns are one pair: both set, or both null to clear.
function repositorySelectorColumns(selector: AgentRepositorySelector | null) {
  return {
    repositorySelectorProviderId: selector?.providerId ?? null,
    repositorySelectorModel: selector?.model ?? null
  }
}

function repositorySelectorOf(a: Agent): { repositorySelector?: AgentRepositorySelector } {
  return a.repositorySelectorProviderId !== null && a.repositorySelectorModel !== null
    ? { repositorySelector: { providerId: a.repositorySelectorProviderId, model: a.repositorySelectorModel } }
    : {}
}

// Preset one-shot settle (preset-agents.md §3.2): the FIRST placement of any
// kind — and an explicit delete — permanently stamps `placementSettledAt`, so
// M1 auto-placement never fights a user who placed, moved, or removed the
// preset. No-op for ordinary agents (no preset_agent row references them).
async function settlePresetPlacement(tx: Prisma.TransactionClient, agentId: string): Promise<void> {
  await tx.presetAgent.updateMany({
    where: { agentId, placementSettledAt: null },
    data: { placementSettledAt: new Date() }
  })
}

// Each host's persisted credential needs the column holding the identity that makes it mintable; without it the row reads as anonymous.
const CREDENTIAL_OF: Record<CodeHostProvider, (a: AgentWithUsers) => AgentWorkspaceCredential | undefined> = {
  github: (a) =>
    a.installationId !== null
      ? { provider: 'github', installationId: a.installationId, access: a.gitAccess }
      : undefined,
  gitlab: (a) => (a.workspaceRepoId !== null ? { provider: 'gitlab', access: a.gitAccess } : undefined),
  // The same shape as GitLab's: the numeric repository id is what the bot token is served for (gitea-integration.md §5).
  gitea: (a) => (a.workspaceRepoId !== null ? { provider: 'gitea', access: a.gitAccess } : undefined),
  // The connection and the binding it names; the routing is the binding's (azure-devops-integration.md §4).
  'azure-devops': (a) =>
    a.workspaceRepoId !== null && a.workspaceConnectionId !== null && a.azureDevOpsWorkspace
      ? {
          provider: 'azure-devops',
          access: a.gitAccess,
          connectionId: a.workspaceConnectionId,
          attestedByUserId: a.workspaceAttestedByUserId,
          azureDevOps: {
            organization: a.azureDevOpsWorkspace.connection.organization,
            projectId: a.azureDevOpsWorkspace.identity.projectId,
            repositoryId: a.azureDevOpsWorkspace.identity.repositoryId
          }
        }
      : undefined
}

function credentialOf(a: AgentWithUsers): AgentWorkspaceCredential | undefined {
  // Provider is the explicit column (git-workspace-model.md §4); a value no host
  // claims reads as anonymous, never as another host's credential.
  const provider = a.gitCredentialProvider
  return provider !== null && isCodeHostProvider(provider) ? CREDENTIAL_OF[provider](a) : undefined
}

function workspaceOf(a: AgentWithUsers): AgentWorkspace {
  if (a.workspaceMode === 'git') {
    const credential = credentialOf(a)
    return {
      mode: 'git',
      isolation: a.workspaceIsolation,
      // Legacy rows may predate the credential-free clone URL invariant. Keep
      // reads total, but never let URL userinfo/query secrets enter DTOs or wire
      // projections through the domain record.
      gitRepo: redactGitUrlSecrets(a.gitRepo ?? ''),
      ...(a.gitBranch !== null ? { gitBranch: a.gitBranch } : {}),
      ...(a.agentDir !== null ? { agentDir: a.agentDir } : {}),
      ...(credential !== undefined ? { credential } : {})
    }
  }
  return { mode: 'scratch', isolation: a.workspaceIsolation }
}

/** The workspace columns every workspace write sets — one derivation, three writers. */
function workspaceColumns(workspace: AgentWorkspace) {
  const credential = workspace.mode === 'git' ? workspace.credential : undefined
  return {
    workspaceMode: workspace.mode,
    workspaceIsolation: workspace.mode !== 'scratch' ? (workspace.isolation ?? 'session') : 'shared',
    gitRepo: workspace.mode !== 'scratch' ? workspace.gitRepo : null,
    gitBranch: workspace.mode !== 'scratch' ? (workspace.gitBranch ?? 'main') : null,
    agentDir: workspace.mode !== 'scratch' ? (workspace.agentDir ?? null) : null,
    gitCredentialProvider: credential?.provider ?? null,
    installationId: credential?.provider === 'github' ? credential.installationId : null,
    workspaceConnectionId: credential?.provider === 'azure-devops' ? credential.connectionId : null,
    workspaceAttestedByUserId: credential?.provider === 'azure-devops' ? credential.attestedByUserId : null,
    // An anonymous checkout provably cannot push, so its row says `read`;
    // scratch keeps the column's legacy `write` default (nothing reads it there).
    gitAccess: credential?.access ?? (workspace.mode === 'git' ? 'read' : 'write')
  }
}

function toRecord(a: AgentWithUsers): AgentRecord {
  const ov = overridesOf(a)
  const assistantMode = assistantModeOf(a.assistantMode)
  const assistantOnboarding = assistantOnboardingOf(a.assistantOnboarding)
  const computerUse = computerUseOf(ov.computerUse)
  const meetings = meetingsSettingOf(ov.meetings)
  return {
    id: AgentId(a.id),
    orgId: OrgId(a.orgId),
    name: a.name,
    displayName: a.displayName,
    builtin: a.presetRecords.length > 0,
    icon: parseAgentIcon(a.icon),
    description: a.description,
    runtime: a.runtime,
    model: ov.model ?? null,
    modelProvider: ov.modelProvider ?? null,
    reasoningEffort: ov.reasoningEffort ?? null,
    outputMode: ov.outputMode ?? null,
    showFooter: ov.showFooter ?? true,
    showStatusBar: ov.showStatusBar ?? false,
    fastMode: ov.fastMode ?? null,
    permissionMode: ov.permissionMode ?? null,
    chatActions: ov.chatActions ?? 'talk',
    pause: ov.pause ?? null,
    env: ov.env ?? {},
    mcpServers: ov.mcpServers ?? [],
    skills: ov.skills ?? [],
    decisionIds: ov.decisionIds ?? [],
    ...(ov.modelSelection ? { modelSelection: ov.modelSelection } : {}),
    ...(ov.coordinatorModel ? { coordinatorModel: ov.coordinatorModel } : {}),
    ...(ov.coordinatorDisabled ? { coordinatorDisabled: true as const } : {}),
    ...(ov.coordinatorFilter ? { coordinatorFilter: ov.coordinatorFilter } : {}),
    apiGates: ov.apiGates ?? {},
    ...repositorySelectorOf(a),
    managedSkills: a.managedSkills,
    memory: storedMemoryBinding(ov.memory),
    ...(assistantMode ? { assistantMode } : {}),
    ...(assistantOnboarding ? { assistantOnboarding } : {}),
    ...(computerUse ? { computerUse } : {}),
    ...(meetings ? { meetings } : {}),
    status: a.status as AgentRecord['status'],
    placementKind: a.placementKind,
    daemonId: a.daemonId ? DaemonId(a.daemonId) : null,
    setId: a.setId,
    placementChangedAt: a.placementChangedAt,
    workspace: workspaceOf(a),
    ...(a.workspaceRepoId !== null ? { workspaceRepoId: a.workspaceRepoId } : {}),
    githubAppId: a.githubAppId,
    capabilities: a.capabilities,
    createdAt: a.createdAt,
    createdBy: a.createdBy
      ? { userId: a.createdBy.id, displayName: a.createdBy.displayName, email: a.createdBy.email }
      : null,
    createdByUserId: a.createdByUserId,
    visibility: a.visibility,
    sharedWith: a.sharedWith,
    chatAccess: a.chatAccess,
    chatOnly: a.chatOnly,
    orgAccess: a.orgAccess,
    callPolicy: a.callPolicy as AgentCallPolicy,
    allowedCallerAgentIds: a.allowedCallerAgentIds,
    outboundPolicy: a.outboundPolicy as AgentCallPolicy,
    allowedTargetAgentIds: a.allowedTargetAgentIds,
    introduceOnJoin: a.introduceOnJoin,
    autoPublishKnowledge: a.autoPublishKnowledge,
    knowledgeScope: a.knowledgeScope,
    knowledgeEntryIds: a.knowledgeEntryIds,
    newConversationMode: a.newConversationMode ?? null,
    execution: a.execution,
    lastModifiedAt: a.lastModifiedAt,
    lastModifiedBy: a.lastModifiedBy
      ? { userId: a.lastModifiedBy.id, displayName: a.lastModifiedBy.displayName, email: a.lastModifiedBy.email }
      : null,
    configRevision: a.configRevision
  }
}

export class PgAgentRepo implements AgentRepo {
  constructor(private readonly db: PrismaLike) {}

  private transaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if ('$transaction' in this.db) return (this.db as PrismaClient).$transaction(fn)
    return fn(this.db as Prisma.TransactionClient)
  }

  async create(input: CreateAgentInput, opts?: AgentCreateOpts): Promise<AgentRecord> {
    const ws = input.workspace ?? { mode: 'scratch' }
    // No mode given ⇒ the runtime's auto mode, else its full-access one, else its own default.
    const permissionMode = input.permissionMode || autoOrFullAccessPermissionMode(input.runtime)
    return this.transaction(async (tx) => {
      // Close organization deletion's no-agent-row enumeration window without
      // taking a parent-row lock in the reverse order of Hook CRUD.
      await lockHookReviewOrgProducerScope(tx, input.orgId)
      if (opts?.skillSources) {
        const visible = await enterSkillSourceFence(tx, opts.skillSources)
        // A not-yet-created agent holds nothing, and the fence scopes keep the
        // named sources' lifecycle still until this transaction commits.
        opts.skillSources.authorize([], visible)
      }
      // Organization-environment fence (organization-secrets-and-variables.md §5).
      // CREATE is the one agent-config path that must lock the ORG row rather than
      // the agent row: the row does not exist yet, so a concurrent `all`-audience
      // write's enrollment scan cannot see it. The org row makes the enrollment set
      // this agent joins below stable across that race.
      //
      // Taken AFTER the skill-source name scopes, never before. A skill-source
      // sharing write holds those scopes and then takes `FOR KEY SHARE` on this same
      // org row (`lockResourceWriteMemberships`); the reverse order here would put
      // the two writers in a cycle. Full order for every agent-config writer:
      // skill-source name scopes → org row (create only) → agent rows.
      await lockOrgForConfigWrite(tx, input.orgId)
      // A managed workspace references a binding: it commits only while that binding is live.
      await joinWorkspaceBindingFence(tx, input.orgId, ws, input.workspaceRepoId)
      const bindId = externalConnectionIdOf(input.memory)[0]
      await fenceMemoryConnections(tx, input.orgId, externalConnectionIdOf(input.memory), bindId)
      const orgDefault =
        input.callPolicy === undefined || input.outboundPolicy === undefined
          ? await tx.org.findUnique({
              where: { id: input.orgId },
              select: { defaultAgentVisibility: true }
            })
          : null
      const defaultAgentVisibility = (orgDefault?.defaultAgentVisibility as AgentCallPolicy | undefined) ?? 'all'
      const callPolicy = input.callPolicy ?? defaultAgentVisibility
      const outboundPolicy = input.outboundPolicy ?? defaultAgentVisibility
      const memberships = await lockResourceWriteMemberships(tx, {
        orgId: input.orgId,
        visibility: input.visibility ?? 'org',
        actorUserId: input.createdByUserId,
        sharedWith: input.sharedWith
      })
      // Third write-time invariant (daemon-groups.md §2): a create places too, so it takes it.
      if (input.placementKind === 'set' && input.setId)
        await assertAgentMayUseSet(tx, { id: input.id, orgId: input.orgId }, input.setId)
      if (input.placementKind !== 'set' && input.daemonId) await assertDaemonNotInSet(tx, input.id, input.daemonId)
      const authorizeDecisions = await enterDecisionBindingFence(
        tx,
        input.orgId,
        [...(input.decisionIds ?? []), ...modelSelectionDecisionIds(input.modelSelection)],
        input.createdByUserId
      )
      authorizeDecisions([])
      await validateModelSelection(tx, input.orgId, input.modelSelection, input.model)
      const a = await tx.agent.create({
        data: {
          id: input.id,
          orgId: input.orgId,
          name: input.name,
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
          // New agents always get a persisted icon: the caller's pick, else a random
          // glyph+color combo (product default — new agents are not runtime-branded).
          icon: (input.icon ?? randomGlyphIcon()) as Prisma.InputJsonValue,
          description: input.description ?? null,
          runtime: input.runtime,
          ...placementCreateColumns(input),
          ...(input.managedSkills ? { managedSkills: input.managedSkills } : {}),
          ...(input.repositorySelector ? repositorySelectorColumns(input.repositorySelector) : {}),
          // A new agent's default chat level is 'approve', so every created row carries the bag.
          runtimeOverrides: {
            ...(input.model ? { model: input.model } : {}),
            ...(input.modelProvider ? { modelProvider: input.modelProvider } : {}),
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
            ...(input.outputMode ? { outputMode: input.outputMode } : {}),
            ...(input.showFooter !== undefined ? { showFooter: input.showFooter } : {}),
            ...(input.showStatusBar !== undefined ? { showStatusBar: input.showStatusBar } : {}),
            ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
            ...(permissionMode ? { permissionMode } : {}),
            chatActions: input.chatActions ?? 'approve',
            ...(input.pause !== undefined ? { pause: input.pause } : {}),
            ...(input.env ? { env: input.env } : {}),
            ...(input.mcpServers ? { mcpServers: input.mcpServers } : {}),
            ...(input.skills ? { skills: input.skills } : {}),
            ...(input.decisionIds ? { decisionIds: input.decisionIds } : {}),
            ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
            ...(input.coordinatorModel ? { coordinatorModel: input.coordinatorModel } : {}),
            ...(input.coordinatorDisabled ? { coordinatorDisabled: true } : {}),
            ...(input.coordinatorFilter ? { coordinatorFilter: input.coordinatorFilter } : {}),
            ...(input.memory ? { memory: input.memory } : {}),
            ...(input.computerUse ? { computerUse: input.computerUse } : {})
          },
          // A user-created agent's first "last modification" is its creation, by the
          // same principal — stamp both so the audit pair is coherent from row one.
          ...(input.createdByUserId
            ? { createdByUserId: input.createdByUserId, lastModifiedByUserId: input.createdByUserId }
            : {}),
          ...workspaceColumns(ws),
          workspaceRepoId: ws.mode !== 'scratch' ? (input.workspaceRepoId ?? null) : null,
          capabilities: input.capabilities ?? [],
          // #536 self-introduce-on-join (dedicated column; absent ⇒ DB default false).
          ...(input.introduceOnJoin !== undefined ? { introduceOnJoin: input.introduceOnJoin } : {}),
          ...(input.autoPublishKnowledge !== undefined ? { autoPublishKnowledge: input.autoPublishKnowledge } : {}),
          ...(input.newConversationMode !== undefined ? { newConversationMode: input.newConversationMode } : {}),
          // The strategy sessions run in (session-executors.md §5); absent ⇒ DB default `host`.
          ...(input.execution !== undefined ? { execution: input.execution } : {}),
          // Initial visibility (absent ⇒ DB default 'org'). sharedWith only bites
          // when restricted; a stray set under 'org' is inert (the predicate ignores it).
          ...(input.visibility ? { visibility: input.visibility } : {}),
          ...(memberships.sharedWith ? { sharedWith: memberships.sharedWith } : {}),
          ...(input.chatAccess !== undefined ? { chatAccess: input.chatAccess } : {}),
          // Roles stay within the audience (§14.12).
          ...(input.chatOnly?.length
            ? { chatOnly: input.chatOnly.filter((id) => (memberships.sharedWith ?? []).includes(id)) }
            : {}),
          ...(input.orgAccess !== undefined ? { orgAccess: input.orgAccess } : {}),
          // Both directions inherit the organization's creation default unless
          // explicitly chosen. The database default matches the open product default
          // for writes outside this repository seam.
          callPolicy,
          allowedCallerAgentIds: callPolicy === 'selected' ? (input.allowedCallerAgentIds ?? []) : [],
          outboundPolicy,
          allowedTargetAgentIds: outboundPolicy === 'selected' ? (input.allowedTargetAgentIds ?? []) : []
        },
        include: withUsers
      })
      // A brand-new agent joins every current `all`-audience entry: the actor is
      // already authorized to edit this target, and the Console showed which
      // organization entries would apply. The secret rows land just after this (in
      // PgAgentConfigWriter's transaction), which re-runs the fence with the
      // complete definition.
      await fenceAgentLocalConfigWrite(tx, input.orgId, a.id, input.createdByUserId)
      return toRecord(a)
    })
  }

  async get(orgId: OrgId, agentId: AgentId): Promise<AgentRecord | null> {
    // The org filter rides the unique lookup (extended where): a cross-org id
    // is indistinguishable from a missing row (org-scoped-data-layer.md §3).
    const a = await this.db.agent.findUnique({ where: { id: agentId, orgId }, include: withUsers })
    return a ? toRecord(a) : null
  }

  async getUnscoped(agentId: AgentId): Promise<AgentRecord | null> {
    const a = await this.db.agent.findUnique({ where: { id: agentId }, include: withUsers })
    return a ? toRecord(a) : null
  }

  async update(orgId: OrgId, agentId: AgentId, patch: UpdateAgentInput, opts?: AgentUpdateOpts): Promise<AgentRecord> {
    return this.transaction(async (tx) => this.updateInTx(tx, orgId, agentId, patch, opts))
  }

  settleMemoryHomeMigration(orgId: OrgId, agentId: AgentId): Promise<'cleared' | 'conflict' | 'missing'> {
    return this.transaction(async (tx) => {
      // The row lock makes the read and the clear one step, so a concurrent edit cannot slip between them.
      const rows = await tx.$queryRaw<Array<{ runtimeOverrides: unknown; orgId: string }>>(
        Prisma.sql`SELECT "runtimeOverrides", "orgId" FROM "agent" WHERE "id" = ${agentId} FOR UPDATE`
      )
      if (!rows[0] || rows[0].orgId !== orgId) return 'missing'
      const memory = (rows[0].runtimeOverrides as RuntimeOverrides | null)?.memory
      if (memory?.provider !== 'managed' || memory.home !== 'control-plane') return 'conflict'
      if (memory.homeMigration === undefined) return 'cleared'
      const { homeMigration: _done, ...settled } = memory
      await this.updateInTx(tx, orgId, agentId, { memory: settled })
      return 'cleared'
    })
  }

  private async updateInTx(
    tx: Prisma.TransactionClient,
    orgId: OrgId,
    agentId: AgentId,
    patch: UpdateAgentInput,
    opts?: AgentUpdateOpts
  ): Promise<AgentRecord> {
    // Organization-environment fence (organization-secrets-and-variables.md §5).
    // A PATCH affects exactly ONE agent, and the admission budget is per-agent, so
    // the AGENT ROW — not the Org row — is the serialization point this path needs:
    //
    //  - two PATCHes to the same agent serialize on it (the row lock below);
    //  - a PATCH racing an organization-environment write serializes on it too,
    //    because every organization-environment writer locks the agent rows it
    //    affects. Whichever commits second re-reads the other's committed state and
    //    is refused, which is what makes the cross-kind rule enforceable from both
    //    write directions; and
    //  - two PATCHes to DIFFERENT agents are genuinely independent.
    //
    // Deliberately NOT the Org row here: taking it would serialize every agent edit
    // in the organization behind one another for no admission benefit, and would
    // invert lock order against the skill-source name scopes taken just below
    // (a create holding the org row while waiting on a name scope, against a PATCH
    // holding that name scope while waiting on the org row). `create` DOES take it,
    // because a not-yet-inserted row is invisible to a concurrent `all` enrollment
    // scan — see the comment there.
    // Tenancy fence (org-scoped-data-layer.md §3): the caller's org must own
    // the row. An agent's orgId is immutable, so this unlocked read cannot be
    // invalidated by a concurrent write — a row deleted after it just reaches
    // the update below and keeps its missing-row error semantics.
    const rowOrgId = await orgIdOfAgent(tx, agentId)
    if (rowOrgId !== orgId) throw new AgentMissing(agentId)
    // The skill-source fence opens BEFORE the agent row lock (its blocking
    // name scopes wrap the rest of this transaction, mirroring how the old
    // per-name chains wrapped the whole write); the visibility set it returns
    // feeds the authorize call below, after the committed bag read.
    const visibleSourceNames = opts?.skillSources ? await enterSkillSourceFence(tx, opts.skillSources) : undefined
    const authorizeDecisions = await enterDecisionBindingFence(
      tx,
      orgId,
      [
        ...(patch.decisionIds ?? []),
        ...modelSelectionDecisionIds(patch.modelSelection),
        ...apiGateDecisionIds(patch.apiGates)
      ],
      patch.lastModifiedByUserId
    )
    // model/reasoningEffort/env live in the runtimeOverrides JSON — merge key by
    // key so patching one never clobbers the others (null deletes its key).
    let overrides: RuntimeOverrides | typeof undefined
    if (
      patch.model !== undefined ||
      patch.modelProvider !== undefined ||
      patch.reasoningEffort !== undefined ||
      patch.outputMode !== undefined ||
      patch.showFooter !== undefined ||
      patch.showStatusBar !== undefined ||
      patch.fastMode !== undefined ||
      patch.permissionMode !== undefined ||
      patch.chatActions !== undefined ||
      patch.pause !== undefined ||
      patch.env !== undefined ||
      patch.mcpServers !== undefined ||
      patch.skills !== undefined ||
      patch.decisionIds !== undefined ||
      patch.modelSelection !== undefined ||
      patch.coordinatorModel !== undefined ||
      patch.coordinatorDisabled !== undefined ||
      patch.coordinatorFilter !== undefined ||
      patch.apiGates !== undefined ||
      patch.memory !== undefined ||
      patch.computerUse !== undefined ||
      patch.meetings !== undefined ||
      opts?.memoryHome !== undefined
    ) {
      // Row-lock the read: overrides are ONE JsonB bag, so the read-merge-write
      // below replaces keys this patch OMITS with whatever it read. Unlocked,
      // two overlapping edits lose each other's keys — and an omitted
      // mcpServers/skills key could "restore" entries a concurrent edit removed,
      // resurrecting a reference the provider-delete guard already checked
      // (routes/mcp-providers.ts). FOR UPDATE holds the row until this
      // transaction commits, so concurrent bag writers fully serialize.
      const rows = await tx.$queryRaw<Array<{ runtimeOverrides: unknown; orgId: string; assistantMode: unknown }>>(
        Prisma.sql`SELECT "runtimeOverrides", "orgId", "assistantMode" FROM "agent" WHERE "id" = ${agentId} FOR UPDATE`
      )
      const cur = (rows[0]?.runtimeOverrides ?? null) as RuntimeOverrides | null
      // External-memory fence: the committed binding plus the one this patch
      // binds share their connections' advisory mutation scopes with the
      // connection/grant mutations (and their delete's no-agent-bound scan).
      // Taken AFTER the row lock — try-locks never wait, so no deadlock.
      if (rows[0]) {
        await fenceMemoryConnections(
          tx,
          rows[0].orgId,
          [
            ...externalConnectionIdOf(cur?.memory),
            ...(patch.memory !== undefined ? externalConnectionIdOf(patch.memory) : [])
          ],
          patch.memory !== undefined ? externalConnectionIdOf(patch.memory)[0] : undefined
        )
      }
      // The enable-list authorization decisions happen HERE, against the row-locked
      // committed lists — a removal-only write (which joins no registry-name chain)
      // can no longer land between the hold check and the write it authorized. A
      // throw aborts the transaction before any merge is computed.
      opts?.authorizeMcpServers?.(cur?.mcpServers ?? [])
      opts?.skillSources?.authorize(cur?.skills ?? [], visibleSourceNames!)
      authorizeDecisions(cur?.decisionIds ?? [], patch.decisionIds ?? [])
      authorizeDecisions(
        modelSelectionDecisionIds(cur?.modelSelection),
        modelSelectionDecisionIds(patch.modelSelection)
      )
      if (patch.apiGates !== undefined)
        authorizeDecisions(apiGateDecisionIds(cur?.apiGates), apiGateDecisionIds(patch.apiGates))
      if (patch.modelSelection !== undefined || patch.model !== undefined) {
        await validateModelSelection(
          tx,
          orgId,
          patch.modelSelection === undefined ? cur?.modelSelection : patch.modelSelection,
          patch.model === undefined ? cur?.model : patch.model
        )
      }
      const next: RuntimeOverrides = { ...(cur ?? {}) }
      if (patch.model !== undefined) {
        if (patch.model === null) delete next.model
        else next.model = patch.model
      }
      if (patch.modelProvider !== undefined) {
        if (patch.modelProvider === null) delete next.modelProvider
        else next.modelProvider = patch.modelProvider
      }
      if (patch.reasoningEffort !== undefined) {
        if (patch.reasoningEffort === null) delete next.reasoningEffort
        else next.reasoningEffort = patch.reasoningEffort
      }
      if (patch.outputMode !== undefined) {
        if (patch.outputMode === null) delete next.outputMode
        else next.outputMode = patch.outputMode
      }
      if (patch.showFooter !== undefined) next.showFooter = patch.showFooter
      if (patch.showStatusBar !== undefined) next.showStatusBar = patch.showStatusBar
      if (patch.fastMode !== undefined) {
        if (patch.fastMode === null) delete next.fastMode
        else next.fastMode = patch.fastMode
      }
      if (patch.permissionMode !== undefined) {
        if (patch.permissionMode === null) delete next.permissionMode
        else next.permissionMode = patch.permissionMode
      }
      if (patch.chatActions !== undefined) next.chatActions = patch.chatActions
      if (patch.pause !== undefined) {
        if (patch.pause === null) delete next.pause
        else next.pause = patch.pause
      }
      if (patch.env !== undefined) {
        if (patch.env === null) delete next.env
        else next.env = patch.env
      }
      if (patch.mcpServers !== undefined) {
        if (patch.mcpServers === null) delete next.mcpServers
        else next.mcpServers = patch.mcpServers
      }
      if (patch.decisionIds !== undefined) {
        if (patch.decisionIds === null) delete next.decisionIds
        else next.decisionIds = patch.decisionIds
      }
      if (patch.modelSelection !== undefined) {
        if (patch.modelSelection === null) delete next.modelSelection
        else next.modelSelection = patch.modelSelection
      }
      if (patch.coordinatorModel !== undefined) {
        if (patch.coordinatorModel === null) delete next.coordinatorModel
        else next.coordinatorModel = patch.coordinatorModel
      }
      if (patch.coordinatorDisabled !== undefined) {
        if (patch.coordinatorDisabled) next.coordinatorDisabled = true
        else delete next.coordinatorDisabled
      }
      if (patch.coordinatorFilter !== undefined) {
        if (patch.coordinatorFilter === null) delete next.coordinatorFilter
        else next.coordinatorFilter = patch.coordinatorFilter
      }
      if (patch.apiGates !== undefined) {
        if (patch.apiGates === null || Object.keys(patch.apiGates).length === 0) delete next.apiGates
        else next.apiGates = patch.apiGates
      }
      if (patch.skills !== undefined) {
        if (patch.skills === null) delete next.skills
        else next.skills = patch.skills
      }
      if (patch.memory !== undefined) {
        if (patch.memory === null) delete next.memory
        else next.memory = patch.memory
      }
      if (patch.computerUse !== undefined) {
        if (patch.computerUse === null) delete next.computerUse
        else next.computerUse = patch.computerUse
      }
      // Judged against the locked row, so two first switch-ons cannot both record an acknowledgement.
      if (patch.meetings !== undefined) {
        const change = resolveMeetingsSetting(
          meetingsSettingOf(cur?.meetings),
          patch.meetings,
          patch.meetingsAcknowledgement
        )
        if (change.kind === 'refused') throw new MeetingsNoticeRequired()
        if (change.kind === 'clear') delete next.meetings
        else next.meetings = change.setting
      }
      // The managed home is decided here, against the locked binding (memory-evolution.md §3.2.1): a completion
      // `memory/home/migrated` recorded since the caller read the agent is what this write sees, not the caller's copy.
      if (opts?.memoryHome) {
        const { input, onSet, force } = opts.memoryHome
        const locked = cur?.memory ?? null
        // Assistant mode on after this edit is the second reason the CP home is mandatory (assistant-mode.md §4.1).
        const assistantMode =
          (patch.assistantMode !== undefined ? patch.assistantMode : assistantModeOf(rows[0]?.assistantMode))
            ?.enabled === true
        const change = resolveMemoryBindingOnUpdate(
          locked,
          typeof input === 'function' ? input(locked, assistantMode) : input,
          onSet,
          force,
          assistantMode
        )
        if (change.kind === 'refused') throw new MemoryHomeRefusedError(change.refused, change.message)
        // The locked resolution is the stored binding: with nothing to write, the caller's copy is not restored.
        const stored = change.kind === 'write' ? change.memory : locked
        if (stored === null) delete next.memory
        else next.memory = stored
        // The forced return keeps nothing: the CP tree and its change log go with the binding, or neither does.
        if (change.kind === 'write' && change.dropHome) {
          await new PgAgentMemoryFileRepo(tx).deleteTree(agentId)
          await new PgAgentMemoryHistoryRepo(tx).deleteTree(agentId)
        }
      }
      overrides = next
    }
    // Assistant mode admission (assistant-mode.md §4.1), permission default (§1.8) and onboarding record (§5.15), against the locked row so no concurrent edit slips past.
    let onboarding: AssistantOnboarding | undefined
    if (patch.assistantMode !== undefined || patch.runtime !== undefined || overrides !== undefined) {
      const rows = await tx.$queryRaw<
        Array<{
          runtime: string | null
          runtimeOverrides: unknown
          assistantMode: unknown
          assistantOnboarding: unknown
        }>
      >(
        Prisma.sql`SELECT "runtime", "runtimeOverrides", "assistantMode", "assistantOnboarding" FROM "agent" WHERE "id" = ${agentId} FOR UPDATE`
      )
      const row = rows[0]
      if (row) {
        const before = assistantModeOf(row.assistantMode)
        const after = patch.assistantMode !== undefined ? patch.assistantMode : before
        // Any stored value counts as recorded, even one that no longer parses: the record is written once.
        const recorded = row.assistantOnboarding !== null && row.assistantOnboarding !== undefined
        onboarding = assistantOnboardingForEdit(before, after, recorded, {
          userId: patch.lastModifiedByUserId,
          hints: opts?.assistantOnboardingHints,
          now: new Date()
        })
        // People's readers follow the switch, and the organization's first switch-on claims research (§5.16).
        if ((before?.enabled === true) !== (after?.enabled === true)) {
          const switched = await applyAssistantModeSwitch(tx, orgId, agentId, {
            on: after?.enabled === true,
            claimResearch: onboarding !== undefined,
            now: new Date()
          })
          if (onboarding && switched.research !== undefined)
            onboarding = {
              ...onboarding,
              research: switched.research,
              ...(switched.researchedBy ? { researchedBy: switched.researchedBy } : {})
            }
        }
        const lockedMemory = (row.runtimeOverrides as RuntimeOverrides | null)?.memory
        const memory = overrides !== undefined ? overrides.memory : lockedMemory
        const runtime = patch.runtime ?? row.runtime
        const changesDefinition =
          runtime !== row.runtime || (memory?.provider ?? 'managed') !== (lockedMemory?.provider ?? 'managed')
        if (assistantModeEditNeedsAdmission(before, after, changesDefinition)) {
          assertAssistantModeDefinition({ runtime, memory }, before?.enabled === true)
        }
        let base = overrides ?? (row.runtimeOverrides as RuntimeOverrides | null) ?? {}
        // A runtime switch without a mode takes the new runtime's auto mode, else its full-access one, else its own default.
        if (runtime !== row.runtime && patch.permissionMode === undefined) {
          base = { ...base }
          delete base.permissionMode
          const switched = autoOrFullAccessPermissionMode(runtime)
          if (switched) base.permissionMode = switched
          overrides = base
        }
        const permissionMode = assistantModePermissionModeForEdit(
          before,
          after,
          { runtime, permissionMode: base.permissionMode },
          patch.permissionMode !== undefined
        )
        if (permissionMode) overrides = { ...base, permissionMode }
      }
    }
    // Off→on is an owner's, judged against the row this write replaces so a stale save cannot restore it (§16.2).
    if (patch.autoPublishKnowledge === true && opts?.mayTurnOnAutoPublishKnowledge !== true) {
      const [locked] = await tx.$queryRaw<Array<{ autoPublishKnowledge: boolean }>>(
        Prisma.sql`SELECT "autoPublishKnowledge" FROM "agent" WHERE "id" = ${agentId} FOR UPDATE`
      )
      if (locked && !locked.autoPublishKnowledge) throw new AutoPublishKnowledgeOwnerOnly()
    }
    const a = await tx.agent.update({
      where: { id: agentId },
      data: {
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
        // Absent ⇒ leave unchanged; explicit null ⇒ clear back to the runtime-mark default.
        ...(patch.icon !== undefined
          ? { icon: patch.icon === null ? Prisma.JsonNull : (patch.icon as Prisma.InputJsonValue) }
          : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.runtime !== undefined ? { runtime: patch.runtime } : {}),
        ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities } : {}),
        ...(patch.introduceOnJoin !== undefined ? { introduceOnJoin: patch.introduceOnJoin } : {}),
        ...(patch.autoPublishKnowledge !== undefined ? { autoPublishKnowledge: patch.autoPublishKnowledge } : {}),
        ...(patch.knowledgeScope !== undefined ? { knowledgeScope: patch.knowledgeScope } : {}),
        ...(patch.knowledgeEntryIds !== undefined ? { knowledgeEntryIds: patch.knowledgeEntryIds } : {}),
        ...(patch.newConversationMode !== undefined ? { newConversationMode: patch.newConversationMode } : {}),
        ...(patch.execution !== undefined ? { execution: patch.execution } : {}),
        ...(patch.gitAccess !== undefined ? { gitAccess: patch.gitAccess } : {}),
        ...(patch.agentDir !== undefined ? { agentDir: patch.agentDir } : {}),
        ...(patch.managedSkills !== undefined ? { managedSkills: patch.managedSkills ?? [] } : {}),
        ...(patch.repositorySelector !== undefined ? repositorySelectorColumns(patch.repositorySelector) : {}),
        ...(overrides !== undefined ? { runtimeOverrides: overrides } : {}),
        ...(patch.assistantMode !== undefined
          ? {
              assistantMode:
                patch.assistantMode === null ? Prisma.DbNull : (patch.assistantMode as Prisma.InputJsonValue)
            }
          : {}),
        ...(onboarding ? { assistantOnboarding: onboarding as Prisma.InputJsonValue } : {}),
        // A PATCH is a human edit — advance the last-modified audit. The editor is
        // stamped when known (absent under devAuth ⇒ leave the prior editor as-is).
        lastModifiedAt: new Date(),
        ...(patch.lastModifiedByUserId ? { lastModifiedByUserId: patch.lastModifiedByUserId } : {}),
        // One ordering domain per agent: a PATCH may change env, secrets (through
        // the config writer's transaction), workspace, or any other CP-owned spec
        // field, so it always advances the revision the daemon fences on.
        configRevision: { increment: 1 }
      },
      include: withUsers
    })
    // Turning the switch off gives every suggestion still waiting to be published to an owner, for good (§16.3).
    if (patch.autoPublishKnowledge === false) {
      await tx.organizationSuggestion.updateMany({
        where: { orgId, sourceAgentId: agentId, state: 'pending', autoPublish: true },
        data: { autoPublish: false }
      })
    }
    // Enroll into any `all`-audience entry added since this agent last changed,
    // then validate the COMPLETE resolved configuration under the locks held
    // above. This is also where an agent-local secret that would sit beneath an
    // assigned organization variable is refused — the write direction the design
    // rejects from both sides (§3.2).
    await fenceAgentLocalConfigWrite(tx, orgId, agentId, patch.lastModifiedByUserId)
    return toRecord(a)
  }

  async setWorkspace(
    orgId: OrgId,
    agentId: AgentId,
    expectedLastModifiedAt: Date,
    expectedMode: AgentWorkspace['mode'],
    workspace: AgentWorkspace,
    workspaceRepoId?: bigint,
    byUserId?: string
  ): Promise<AgentRecord | null> {
    try {
      return await this.transaction(async (tx) => {
        // No explicit grant is required — the route authorizes the caller against
        // the covering installation. The lifecycle + repository locks serialize
        // this edit with HookDef configuration and projection/grant writes, so a
        // concurrent write-requiring integration cannot race a read downgrade.
        await lockHookReviewAgentLifecycleScope(tx, agentId)
        // Org fence rides the CAS read + write: a cross-org id misses exactly
        // like a stale expectation (org-scoped-data-layer.md §3).
        const current = await tx.agent.findUnique({
          where: { id: agentId, orgId },
          select: { workspaceMode: true, workspaceRepoId: true, lastModifiedAt: true }
        })
        if (
          !current ||
          current.workspaceMode !== expectedMode ||
          current.lastModifiedAt.getTime() !== expectedLastModifiedAt.getTime()
        ) {
          return null
        }
        const affectedRepoIds = [current.workspaceRepoId, workspaceRepoId]
          .filter((repoId): repoId is bigint => repoId !== null && repoId !== undefined)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        for (const repoId of new Set(affectedRepoIds)) {
          await lockHookReviewAgentRepoScope(tx, agentId, repoId)
        }
        await assertWorkspaceIntegrationCompatible(tx, agentId, affectedRepoIds, workspace, workspaceRepoId)
        // A managed workspace references a binding: it commits only while that binding is live.
        await joinWorkspaceBindingFence(tx, orgId, workspace, workspaceRepoId)
        const a = await tx.agent.update({
          where: { id: agentId, orgId, workspaceMode: expectedMode, lastModifiedAt: expectedLastModifiedAt },
          data: {
            ...workspaceColumns(workspace),
            workspaceRepoId: workspaceRepoId ?? null,
            lastModifiedAt: new Date(Math.max(Date.now(), expectedLastModifiedAt.getTime() + 1)),
            ...(byUserId ? { lastModifiedByUserId: byUserId } : {}),
            // `workspace` rides the AgentSpec, so this edit joins the same
            // ordering domain the daemon's revision fence compares.
            configRevision: { increment: 1 }
          },
          include: withUsers
        })
        return toRecord(a)
      })
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2025') return null
      throw err
    }
  }

  async restoreWorkspace(
    orgId: OrgId,
    agentId: AgentId,
    expectedLastModifiedAt: Date,
    expectedWorkspace: AgentWorkspace,
    expectedWorkspaceRepoId: bigint | undefined,
    workspace: AgentWorkspace,
    workspaceRepoId?: bigint,
    byUserId?: string
  ): Promise<AgentRecord | null> {
    try {
      return await this.transaction(async (tx) => {
        await lockHookReviewAgentLifecycleScope(tx, agentId)
        const affectedRepoIds = [expectedWorkspaceRepoId, workspaceRepoId]
          .filter((repoId): repoId is bigint => repoId !== undefined)
          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        for (const repoId of new Set(affectedRepoIds)) {
          await lockHookReviewAgentRepoScope(tx, agentId, repoId)
        }
        await assertWorkspaceIntegrationCompatible(tx, agentId, affectedRepoIds, workspace, workspaceRepoId)
        // A rollback onto a managed workspace is a reference too: it fails closed if the binding went meanwhile.
        await joinWorkspaceBindingFence(tx, orgId, workspace, workspaceRepoId)
        const a = await tx.agent.update({
          where: {
            id: agentId,
            orgId,
            workspaceMode: expectedWorkspace.mode,
            workspaceRepoId: expectedWorkspaceRepoId ?? null,
            lastModifiedAt: expectedLastModifiedAt
          },
          data: {
            ...workspaceColumns(workspace),
            workspaceRepoId: workspaceRepoId ?? null,
            lastModifiedAt: new Date(Math.max(Date.now(), expectedLastModifiedAt.getTime() + 1)),
            ...(byUserId ? { lastModifiedByUserId: byUserId } : {}),
            // `workspace` rides the AgentSpec, so this edit joins the same
            // ordering domain the daemon's revision fence compares.
            configRevision: { increment: 1 }
          },
          include: withUsers
        })
        return toRecord(a)
      })
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2025') return null
      throw err
    }
  }

  refreshGitlabProjectPath(
    orgId: OrgId,
    projectId: bigint,
    projectPath: string,
    cloneUrl?: string
  ): Promise<AgentId[]> {
    return this.refreshCodeHostRepositoryPath(orgId, 'gitlab', projectId, projectPath, cloneUrl)
  }

  async refreshCodeHostRepositoryPath(
    orgId: OrgId,
    provider: CodeHostProvider,
    projectId: bigint,
    projectPath: string,
    cloneUrl?: string
  ): Promise<AgentId[]> {
    // The path is a mutable display/transport hint keyed by the immutable project
    // id (§8.1). Both places that replicate it drift on a rename: a managed
    // workspace's clone URL, and every explicit authorization's display path,
    // which is what the daemon maps a NAMED project back to its numeric id with
    // (§13.1). Leaving a grant stale orphans the new path and makes an ask under
    // the old one fail the daemon's echo check against the binding's new path.
    // Both writes join the configRevision ordering domain the daemon fences on,
    // in one transaction, so a spec never carries one half of the rename.
    // The clone URL is the provider's own answer, never composed (§24.1); a
    // provider answer without one leaves the existing URL alone.
    return this.transaction(async (tx) => {
      const workspaces = cloneUrl
        ? await tx.agent.findMany({
            where: {
              orgId,
              gitCredentialProvider: provider,
              workspaceRepoId: projectId,
              NOT: { gitRepo: cloneUrl }
            },
            select: { id: true }
          })
        : []
      const workspaceIds = workspaces.map((row: { id: string }) => row.id)
      if (cloneUrl && workspaceIds.length > 0) {
        await tx.agent.updateMany({
          where: { id: { in: workspaceIds }, orgId, gitCredentialProvider: provider, workspaceRepoId: projectId },
          data: { gitRepo: cloneUrl }
        })
      }
      const staleGrants = {
        provider,
        repoId: projectId,
        agent: { orgId },
        repoFullName: { not: projectPath }
      }
      const grantAgentIds = (
        await tx.agentRepoAuthorization.findMany({ where: staleGrants, select: { agentId: true } })
      ).map((row: { agentId: string }) => row.agentId)
      if (grantAgentIds.length > 0) {
        await tx.agentRepoAuthorization.updateMany({ where: staleGrants, data: { repoFullName: projectPath } })
      }
      // A routing's recorded path rides its host's AgentSpec.hookRoutings, so the host converges with the rename.
      const staleRoutings = { orgId, provider, repoId: projectId, repoFullName: { not: projectPath } }
      const routingHostIds = (
        await tx.codeHostDecisionRouting.findMany({ where: staleRoutings, select: { evaluationAgentId: true } })
      ).flatMap((row: { evaluationAgentId: string | null }) => (row.evaluationAgentId ? [row.evaluationAgentId] : []))
      await tx.codeHostDecisionRouting.updateMany({ where: staleRoutings, data: { repoFullName: projectPath } })
      const ids = [...new Set([...workspaceIds, ...grantAgentIds, ...routingHostIds])].sort()
      // One bump per agent, after both writes: an agent holding the workspace AND
      // a grant on the same project must not advance two revisions for one rename.
      await bumpAgentConfigRevisions(tx, ids)
      return ids.map((id: string) => AgentId(id))
    })
  }

  async setWorkspaceRepoId(agentId: AgentId, repoId: bigint): Promise<boolean> {
    return this.transaction(async (tx) => {
      // Serialize with additional-grant create/revoke and projection creation.
      // A pre-R2a rename could leave the workspace repo represented by both the
      // implicit workspace and an explicit grant; repair owns deleting that
      // redundant row, but must not schedule repo-revocation cleanup because
      // the workspace authority remains valid.
      await lockHookReviewAgentRepoScope(tx, agentId, repoId)
      const agent = await tx.agent.findUnique({
        where: { id: agentId },
        select: { workspaceMode: true, gitCredentialProvider: true, workspaceRepoId: true, gitRepo: true }
      })
      // A git workspace whose id GitHub numbered: anonymous included, since an
      // anonymous github.com checkout is exactly the row this repair exists for (a
      // credentialed one is given its id at write time). The ADDRESS must select
      // github.com — the hosts number their repositories independently (§8.1), so
      // stamping a GitHub id onto any other host's row would silently retarget it.
      if (
        !agent ||
        agent.workspaceMode !== 'git' ||
        (agent.gitCredentialProvider !== null && agent.gitCredentialProvider !== 'github') ||
        !isCanonicalGithubAddress(agent.gitRepo ?? '') ||
        (agent.workspaceRepoId !== null && agent.workspaceRepoId !== repoId)
      ) {
        return false
      }
      // The repo identity feeds workspace credential resolution, so keep it in the
      // same ordering domain the daemon's revision fence compares.
      await tx.agent.update({
        where: { id: agentId },
        data: { workspaceRepoId: repoId, configRevision: { increment: 1 } }
      })
      // Only the github grant is redundant with a github workspace: a gitlab project
      // that happens to carry the same number is a different repository (§8.1).
      await tx.agentRepoAuthorization.deleteMany({ where: { agentId, provider: 'github', repoId } })
      return true
    })
  }

  async setSharing(
    orgId: OrgId,
    agentId: AgentId,
    sharing: {
      visibility: AgentRecord['visibility']
      sharedWith: string[]
      chatAccess?: AgentRecord['chatAccess']
      chatOnly?: string[]
      orgAccess?: AgentRecord['orgAccess']
    },
    byUserId?: string
  ): Promise<{
    agent: AgentRecord
    chatAccessChanged: boolean
    visibilityChanged: boolean
    previousSharedWith: string[]
  }> {
    return this.transaction(async (tx) => {
      // Org fence: a cross-org id throws the same P2025 as a missing row.
      const fenced = await tx.agent.findUniqueOrThrow({ where: { id: agentId, orgId }, select: { orgId: true } })
      const memberships = await lockResourceWriteMemberships(tx, {
        orgId: fenced.orgId,
        visibility: sharing.visibility,
        actorUserId: byUserId,
        sharedWith: sharing.sharedWith
      })
      // After the membership locks, as the update below always was: overlapping saves decide against the row they serialize on.
      const [existing] = await tx.$queryRaw<
        Array<{
          visibility: AgentRecord['visibility']
          chatAccess: AgentRecord['chatAccess']
          sharedWith: string[]
          chatOnly: string[] | null
        }>
      >(
        Prisma.sql`SELECT "visibility", "chatAccess", "sharedWith", "chatOnly" FROM "agent" WHERE "id" = ${agentId} FOR UPDATE`
      )
      if (!existing) throw new Error(`agent ${agentId} disappeared during a sharing write`)
      const chatAccessChanged = sharing.chatAccess !== undefined && sharing.chatAccess !== existing.chatAccess
      // Everyone DMs may be On. Crossing into Restricted is a trust-boundary
      // change, so close every known direct row in the SAME transaction as the
      // visibility write. A persistence failure rolls the whole transition back;
      // route/spec convergence can never compile a restricted agent from
      // still-enabled rows. Do not repeat this for restricted share-set edits — an
      // editor may have deliberately re-enabled a DM after the initial transition.
      if (existing.visibility !== 'restricted' && sharing.visibility === 'restricted') {
        await tx.integrationChannel.updateMany({
          where: {
            integration: { agentId },
            kind: { in: ['im', 'mpim'] },
            trigger: { not: 'off' }
          },
          data: { trigger: 'off', decisionBinding: Prisma.DbNull, decisionId: null, decisionNeedsReview: false }
        })
      }
      // A sharing change is a human edit: advance the last-modified audit, stamping the editor when known.
      const nextSharedWith = memberships.sharedWith ?? []
      const a = await tx.agent.update({
        where: { id: agentId },
        data: {
          visibility: sharing.visibility,
          sharedWith: nextSharedWith,
          // Roles stay within the audience; omitted, members who stay keep theirs and new ones can edit (§14.12).
          chatOnly: (sharing.chatOnly ?? existing.chatOnly ?? []).filter((id) => nextSharedWith.includes(id)),
          ...(sharing.orgAccess !== undefined ? { orgAccess: sharing.orgAccess } : {}),
          // chatAccess rides the spec, so a change joins the configRevision domain the daemon fences on.
          ...(chatAccessChanged ? { chatAccess: sharing.chatAccess, configRevision: { increment: 1 } } : {}),
          lastModifiedAt: new Date(),
          ...(byUserId ? { lastModifiedByUserId: byUserId } : {})
        },
        include: withUsers
      })
      return {
        agent: toRecord(a),
        chatAccessChanged,
        visibilityChanged: a.visibility !== existing.visibility,
        previousSharedWith: existing.sharedWith
      }
    })
  }

  async setCallPolicy(
    orgId: OrgId,
    agentId: AgentId,
    policy: {
      callPolicy: AgentCallPolicy
      allowedCallerAgentIds: string[]
      outboundPolicy?: AgentCallPolicy
      allowedTargetAgentIds?: string[]
    },
    byUserId?: string
  ): Promise<AgentRecord> {
    // Org fence: a cross-org id throws the same P2025 as a missing row.
    const a = await this.db.agent.update({
      where: { id: agentId, orgId },
      data: {
        callPolicy: policy.callPolicy,
        allowedCallerAgentIds: policy.allowedCallerAgentIds,
        ...(policy.outboundPolicy !== undefined ? { outboundPolicy: policy.outboundPolicy } : {}),
        ...(policy.allowedTargetAgentIds !== undefined ? { allowedTargetAgentIds: policy.allowedTargetAgentIds } : {}),
        lastModifiedAt: new Date(),
        ...(byUserId ? { lastModifiedByUserId: byUserId } : {}),
        // Both call policies ride the AgentSpec (the daemon enforces them locally),
        // so this edit joins the agent's single ordering domain.
        configRevision: { increment: 1 }
      },
      include: withUsers
    })
    return toRecord(a)
  }

  async setPlacement(agentId: AgentId, target: PlacementTarget): Promise<void> {
    await this.transaction(async (tx) => {
      const current = await lockAgentPlacement(tx, agentId)
      if (!current) return
      // Third write-time invariant (daemon-groups.md §2), inside the transaction that writes it.
      if (target.kind === 'set') await assertAgentMayUseSet(tx, { id: agentId, orgId: current.orgId }, target.setId)
      if (target.kind === 'daemon') await assertDaemonNotInSet(tx, agentId, target.daemonId)
      const columns = placementColumns(target)
      await tx.agent.update({
        where: { id: agentId },
        // A placement change makes a different daemon the spec's recipient. Bumping
        // here means the new owner's first snapshot is never mistaken for an older
        // revision it already applied during a previous residency.
        data: {
          ...columns,
          status: target.kind === 'unplaced' ? 'inactive' : 'active',
          configRevision: { increment: 1 }
        }
      })
      if (target.kind !== 'unplaced') await settlePresetPlacement(tx, agentId)
      if (!samePlacement(placementTargetOf(current), target)) await settlePlacementChange(tx, agentId)
    })
  }

  async movePlacement(
    agentId: AgentId,
    expected: PlacementTarget,
    target: PlacementTarget,
    byUserId?: string,
    opts?: AgentMoveOpts
  ): Promise<AgentRecord | null> {
    // The explicit Agent lock serializes the compare-and-set read with all
    // placement writers. Keep the expected columns on the update as a defensive guard; a
    // missing/deleted row still resolves to null rather than overwriting state.
    const expectedColumns = placementColumns(expected)
    const columns = placementColumns(target)
    try {
      return await this.transaction(async (tx) => {
        const current = await lockAgentPlacement(tx, agentId)
        if (!current || !samePlacement(placementTargetOf(current), expected)) return null
        if (target.kind === 'set') await assertAgentMayUseSet(tx, { id: agentId, orgId: current.orgId }, target.setId)
        if (target.kind === 'daemon') await assertDaemonNotInSet(tx, agentId, target.daemonId)
        // The home is resolved from the bag under the lock the read above took, never from the caller's snapshot.
        const overrides = opts?.memoryHome ? await this.cpHomedOverrides(tx, agentId) : undefined
        const a = await tx.agent.update({
          where: {
            id: agentId,
            daemonId: expectedColumns.daemonId,
            setId: expectedColumns.setId,
            placementKind: expectedColumns.placementKind
          },
          data: {
            ...columns,
            ...(overrides !== undefined ? { runtimeOverrides: overrides } : {}),
            status: target.kind === 'unplaced' ? 'inactive' : 'active',
            lastModifiedAt: new Date(),
            ...(byUserId ? { lastModifiedByUserId: byUserId } : {}),
            // See setPlacement: a move re-targets who receives the spec, so the
            // revision must advance past anything the previous owner applied.
            configRevision: { increment: 1 }
          },
          include: withUsers
        })
        if (target.kind !== 'unplaced') await settlePresetPlacement(tx, agentId)
        if (!samePlacement(expected, target)) await settlePlacementChange(tx, agentId)
        return toRecord(a)
      })
    } catch (err) {
      // Avoid importing a second Prisma runtime just for the P2025 class guard:
      // generated known-request errors expose their stable code structurally.
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2025') return null
      throw err
    }
  }

  /** The locked row's overrides with a daemon memory home switched to the Control Plane, unflagged (an unplaced agent has no tree); undefined ⇒ no write. */
  private async cpHomedOverrides(tx: Prisma.TransactionClient, agentId: string): Promise<RuntimeOverrides | undefined> {
    const row = await tx.agent.findUniqueOrThrow({ where: { id: agentId }, select: { runtimeOverrides: true } })
    const current = (row.runtimeOverrides as RuntimeOverrides | null) ?? {}
    if (managedMemoryHomeOf(current.memory) !== 'daemon') return undefined
    return { ...current, memory: managedBindingHomedInControlPlane(current.memory ?? null) }
  }

  async delete(orgId: OrgId, agentId: AgentId): Promise<HookRecord[]> {
    return this.transaction(async (tx) => {
      // Keep the agent-owned hook set stable from enumeration through cleanup
      // and the cascading delete. Hook create/rebind/remove takes this same lock
      // before its per-hook lifecycle lock.
      await lockHookReviewAgentLifecycleScope(tx, agentId)
      // Before the Agent row, since agent access writes lock Computer then Agent: drop it from every Selected list.
      await tx.$executeRaw`
        UPDATE "computer" SET
          "accessAgentIds" = array_remove("accessAgentIds", ${agentId}::text),
          "agentAccess" = CASE WHEN cardinality(array_remove("accessAgentIds", ${agentId}::text)) = 0
            AND "agentAccess" = 'selected'::"ComputerAgentAccess" THEN 'none'::"ComputerAgentAccess" ELSE "agentAccess" END
        WHERE "orgId" = ${orgId} AND "accessAgentIds" @> ARRAY[${agentId}::text]`
      // The lifecycle advisory is the documented outer scope. Take the Agent
      // row immediately after it so every relational lock below follows
      // Agent → hook/preset → cascade. A missing row still reaches the Prisma
      // delete below and preserves its existing not-found error semantics.
      await lockAgentPlacement(tx, agentId)
      // A delete removes the agent's external-memory binding, so it shares the
      // connection's advisory mutation scope with connection/grant mutations —
      // an in-flight one fail-fasts this delete to 409 rather than tearing down
      // an agent whose connection state is mid-change.
      // Org fence on the read AND the delete below: a cross-org id skips the
      // side-effects here and reaches the fenced Prisma delete, preserving the
      // missing-row error semantics the comment above documents.
      const row = await tx.agent.findUnique({
        where: { id: agentId, orgId },
        select: { orgId: true, runtimeOverrides: true }
      })
      if (row) {
        const memory = (row.runtimeOverrides as RuntimeOverrides | null)?.memory
        await fenceMemoryConnections(tx, row.orgId, externalConnectionIdOf(memory))
      }
      const hooks = new PgHookRepo(tx)
      const removedHooks = await hooks.listForAgent(agentId)
      await hooks.tombstoneReviewProjections(
        removedHooks.map((hook) => hook.id),
        new Date(),
        'failure'
      )
      // Deleting a preset is the explicit opt-out — settle BEFORE the delete
      // (the FK SetNull would orphan the row from this agentId lookup).
      await settlePresetPlacement(tx, agentId)
      if (row) await pruneKnowledgeReaders(tx, row.orgId, agentId)
      await tx.agent.delete({ where: { id: agentId, orgId } })
      return removedHooks
    })
  }

  async list(orgId: OrgId, viewer?: ViewCtx): Promise<AgentRecord[]> {
    const rows = await this.db.agent.findMany({
      where: { orgId, ...visibilityWhere(viewer) },
      orderBy: { createdAt: 'asc' },
      include: withUsers
    })
    return rows.map(toRecord)
  }

  async listByIds(agentIds: readonly AgentId[]): Promise<AgentRecord[]> {
    if (agentIds.length === 0) return []
    const rows = await this.db.agent.findMany({
      where: { id: { in: [...agentIds] } },
      orderBy: { createdAt: 'asc' },
      include: withUsers
    })
    return rows.map(toRecord)
  }

  async grantStamps(
    agentIds: readonly AgentId[]
  ): Promise<Map<string, { configRevision: bigint; placementKind: 'daemon' | 'set' }>> {
    if (agentIds.length === 0) return new Map()
    const rows = await this.db.agent.findMany({
      where: { id: { in: [...agentIds] } },
      select: { id: true, configRevision: true, placementKind: true }
    })
    return new Map(rows.map((r) => [r.id, { configRevision: r.configRevision, placementKind: r.placementKind }]))
  }

  // The placement relation read from the MEMBER's side, and deliberately the row-wise mirror of
  // `domain/placement.ts#placementTargets` read from the agent's side: `placementKind: 'daemon'`
  // is what makes "this daemon is the placement" mean the same thing in both directions. Without
  // it the two agree only by accident — because a `set` placement happens to store a null daemon
  // ref — and a later kind that stores one would be placed here and unplaced there.
  async listForDaemon(daemonId: DaemonId): Promise<AgentRecord[]> {
    const rows = await this.db.agent.findMany({
      where: { daemonId, placementKind: 'daemon' },
      orderBy: { createdAt: 'asc' },
      include: withUsers
    })
    return rows.map(toRecord)
  }

  async listSetPlaced(): Promise<AgentRecord[]> {
    const rows = await this.db.agent.findMany({
      where: { setId: { not: null }, placementKind: 'set' },
      orderBy: { createdAt: 'asc' },
      include: withUsers
    })
    return rows.map(toRecord)
  }

  async listAssistantModeOn(): Promise<AgentRecord[]> {
    const rows = await this.db.agent.findMany({
      where: { assistantMode: { path: ['enabled'], equals: true } },
      orderBy: { createdAt: 'asc' },
      include: withUsers
    })
    return rows.map(toRecord)
  }

  // The org PEER directory (agent-collaboration §2.5/§6.1). A narrow `select` on the
  // agent table alone — no `withUsers` join (audit identities are console-only) and
  // deliberately NO `visibilityWhere`: ResourceVisibility gates human console access,
  // while peer discovery is gated ONLY by the directional call policy the caller
  // applies over these rows. Unlike `IntegrationRepo.agentsInChannel` there is no
  // integration join, so an agent with no IM integration is included — that is the
  // whole point of the flat directory.
  //
  // Excluding the UNPLACED is not an optimization: this one query feeds BOTH the
  // `channel/agents` roster a model discovers peers from AND the flat
  // `CollabRoutesSnapshot.agents[]` wakes are authorized against, and
  // `buildCollabSnapshot` drops daemonId-less rows there (no owning daemon ⇒ nothing to
  // route a wake to). Listing an unplaced agent would therefore advertise a peer that is
  // discoverable but not callable — the model gets a bare 'not_allowed' and retries — so
  // the exclusion belongs in the shared read, where the two surfaces cannot disagree.
  //
  // A `set` agent IS placed and carries no daemonId, so the filter is on the placement, not on
  // one column: each consumer fills the serving daemon in through the resolver, which is the only
  // thing that knows which member holds it right now.
  async orgDirectory(orgId: OrgId): Promise<OrgAgentRecord[]> {
    const rows = await this.db.agent.findMany({
      where: { orgId, OR: [{ daemonId: { not: null } }, { setId: { not: null } }] },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        name: true,
        displayName: true,
        description: true,
        status: true,
        placementKind: true,
        daemonId: true,
        setId: true,
        callPolicy: true,
        allowedCallerAgentIds: true,
        outboundPolicy: true,
        allowedTargetAgentIds: true,
        runtimeOverrides: true
      }
    })
    return rows.map((row) => ({
      agentId: AgentId(row.id),
      name: row.name,
      displayName: row.displayName,
      description: row.description,
      status: row.status as OrgAgentRecord['status'],
      ...((row.runtimeOverrides as RuntimeOverrides | null)?.pause === true ? { paused: true } : {}),
      placementKind: row.placementKind,
      daemonId: row.daemonId,
      setId: row.setId,
      callPolicy: row.callPolicy as AgentCallPolicy,
      allowedCallerAgentIds: row.allowedCallerAgentIds,
      outboundPolicy: row.outboundPolicy as AgentCallPolicy,
      allowedTargetAgentIds: row.allowedTargetAgentIds
    }))
  }
}
