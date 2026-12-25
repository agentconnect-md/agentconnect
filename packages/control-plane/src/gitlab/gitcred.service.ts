import type { GitCredGrant } from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'
import { GitCredDeniedError, requestCapabilityPointer } from '../github/service.js'
import {
  GitlabApiError,
  gitlabGroup,
  gitlabListGroupProjects,
  gitlabProject,
  type GitlabApiClient,
  type GitlabGroupSummary,
  type GitlabProjectSummary
} from './api.js'
import { GITLAB_CREATION_FORBIDDEN_STATE } from '../persistence/ports.js'
import type {
  AgentInstallationAuthorizationRecord,
  AgentInstallationAuthorizationRepo,
  AgentRecord,
  AgentRepoAuthorizationRepo,
  GitlabAgentAccountRecord,
  GitlabAgentAccountRepo,
  GitlabProjectBindingRecord,
  GitlabProjectBindingRepo,
  GitlabProjectCredentialRepo,
  GitlabProjectCredentialSecretStore
} from '../persistence/ports.js'

/** Local lease ceiling — the daemon refreshes hourly even though the PAT lives ~90 days. */
const LEASE_MAX_SEC = 3600
/** Effect leases are action-time (§14.1): enough for one post + one auth retry. */
const EFFECT_LEASE_MAX_SEC = 900
/** Clock-skew shave, mirroring the GitHub grant discipline. */
const SKEW_SEC = 60
/** One group's roster walk: past the selector's own bound of 512 candidates, since the most active projects come first. */
export const GROUP_ROSTER_MAX_PAGES = 6

export interface GitlabGitcredDeps {
  bindings: Pick<GitlabProjectBindingRepo, 'byProject'>
  accounts: Pick<GitlabAgentAccountRepo, 'forAgentBinding' | 'forAgentGroup'>
  credentials: Pick<GitlabProjectCredentialRepo, 'get'>
  credentialSecrets: Pick<GitlabProjectCredentialSecretStore, 'get'>
  /** The §8.3 additional-project allowlist — the second authority beside the workspace. */
  repoAuths: Pick<AgentRepoAuthorizationRepo, 'listForAgent'>
  /** The group grants (§8.3): every project at or below a group, resolved at GitLab when asked for. */
  installationAuths: Pick<AgentInstallationAuthorizationRepo, 'listForAgent' | 'updateAccountLogin'>
  /** The third, read-only authority: projects of the credentialed GitLab skill sources the agent enables (shared-skills.md §3). */
  skillSourceProjects?: (agent: AgentRecord) => Promise<bigint[]>
  clock: Clock
  /** Its normalized base URL (§24.1) is echoed on every grant, so the consumer verifies the host as it verifies provider and project id (§24.4). */
  api: GitlabApiClient
}

/** The project one credential is for and the agent's own account that reaches it. */
interface GrantTarget {
  projectId: bigint
  projectPath: string
  account: GitlabAgentAccountRecord
}

/**
 * gitcred v2 GitLab grants (gitlab-com-integration.md §13.1/§17.1): serve the
 * authorized binding's purpose-separated PAT under the agent's access clamp —
 * the workspace project, a project the agent holds an explicit additional
 * authorization on, or one inside a group it was granted (§8.3).
 * The grant carries TOKEN MATERIAL — never log it. Every request re-resolves
 * the live binding, the AGENT's own account in that project's root (§7.2), and
 * the credential epoch; the token is the agent account's, never a human's.
 */
export class GitlabGitcredService {
  constructor(private readonly deps: GitlabGitcredDeps) {}

  /** §14.1 effect lease: the HOOK AGENT's own effect PAT for the note poster, authorized by the enabled hook, not the workspace gitAccess. */
  async grantForHookReply(orgId: string, agentId: string, projectId: bigint): Promise<GitCredGrant> {
    // The wire access field describes CONTENTS capability here — 'read' is the conservative label, as for the GitHub hook-reply grant.
    return this.effectGrant(orgId, agentId, projectId, 'read')
  }

  /** §14.2 broker effect lease: the same never-agent-visible effect PAT, authorized by the agent's GitLab workspace, an explicit additional grant, a group grant, or an enabled gitlab hook (§13.1). */
  async grantForBrokerEffect(
    agent: AgentRecord,
    projectId: bigint,
    hookAuthorized: boolean,
    // A live follow-up watch on the project lets that follow-up's checks read it (assistant-mode.md §5.14).
    watchAuthorized = false
  ): Promise<GitCredGrant> {
    const credential =
      agent.workspace.mode === 'git' &&
      agent.workspace.credential?.provider === 'gitlab' &&
      agent.workspaceRepoId === projectId
        ? agent.workspace.credential
        : undefined
    const grant =
      credential === undefined
        ? (await this.deps.repoAuths.listForAgent(agent.id)).find(
            (row) => row.provider === 'gitlab' && row.repoId === projectId
          )
        : undefined
    const grouped = credential === undefined && grant === undefined ? await this.groupTarget(agent, projectId) : null
    if (credential === undefined && grant === undefined && !grouped && !hookAuthorized && !watchAuthorized) {
      throw new GitCredDeniedError('the agent is not authorized for that gitlab project', 'SCOPE_DENIED', false)
    }
    // The broker's per-operation clamp (§13.1): a workspace earns write or comment; a grant keeps its tier, a hook lifts to comment, a watch reads.
    const access =
      credential !== undefined
        ? credential.access !== 'read'
          ? 'write'
          : 'comment'
        : (grant?.access ?? grouped?.access) === 'write'
          ? 'write'
          : hookAuthorized || grant?.access === 'comment'
            ? 'comment'
            : 'read'
    return this.effectGrant(agent.orgId, agent.id, projectId, access, grouped?.target)
  }

  /** The purpose=effect PAT on an action-time lease; every request re-resolves the binding, the agent's account, and the epoch. */
  private async effectGrant(
    orgId: string,
    agentId: string,
    projectId: bigint,
    access: 'read' | 'comment' | 'write',
    grouped?: GrantTarget
  ): Promise<GitCredGrant> {
    const { account, projectPath } = grouped ?? (await this.boundTarget(orgId, agentId, projectId))
    const credential = await this.deps.credentials.get(account.id, 'effect')
    if (!credential) {
      throw new GitCredDeniedError('the agent account has no effect credential — repair it', 'LEASE_DENIED', true)
    }
    const token = await this.deps.credentialSecrets.get(orgId, credential.id)
    if (!token) {
      throw new GitCredDeniedError('the project credential is sealed away — repair the binding', 'LEASE_DENIED', true)
    }
    const nowMs = this.deps.clock.now()
    const providerRemainingSec = Math.floor((credential.providerExpiresAt.getTime() - nowMs) / 1000) - SKEW_SEC
    const ttlSec = Math.min(EFFECT_LEASE_MAX_SEC, providerRemainingSec)
    if (ttlSec <= 0) {
      throw new GitCredDeniedError(
        'the project credential has expired — rotation or repair must run',
        'LEASE_DENIED',
        true
      )
    }
    return {
      username: account.username,
      token,
      ttlSec,
      expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
      repoFullName: projectPath,
      access,
      provider: 'gitlab',
      externalRepoId: projectId.toString(),
      credentialEpoch: account.credentialEpoch.toString(),
      providerExpiresAt: credential.providerExpiresAt.toISOString(),
      host: this.deps.api.baseUrl
    }
  }

  private async boundTarget(orgId: string, agentId: string, projectId: bigint): Promise<GrantTarget> {
    const binding = await this.servableBinding(orgId, projectId)
    return {
      projectId,
      projectPath: binding.projectPath,
      account: await this.agentAccount(orgId, agentId, binding.id)
    }
  }

  /**
   * The project one of the agent's group grants covers, asked for by id or by path; null when none does.
   * GitLab answers with the agent's own read PAT, and the project must sit at or below the group's LIVE path:
   * one merely shared with the group, or moved out of it, is not covered. No binding is needed.
   */
  private async groupTarget(
    agent: AgentRecord,
    project: bigint | string
  ): Promise<{ target: GrantTarget; access: 'read' | 'write' } | null> {
    const grants = (await this.deps.installationAuths.listForAgent(agent.id)).filter((row) => row.provider === 'gitlab')
    // Nested groups may both cover the project, so the widest tier is tried first.
    const ordered = [...grants].sort((a, b) => Number(b.access === 'write') - Number(a.access === 'write'))
    let unavailable: GitCredDeniedError | null = null
    for (const grant of ordered) {
      try {
        const target = await this.coveredProject(agent, grant, project)
        if (target) return { target, access: grant.access === 'write' ? 'write' : 'read' }
      } catch (e) {
        if (e instanceof GitCredDeniedError) unavailable = e
        else if (e instanceof GitlabApiError) {
          unavailable = new GitCredDeniedError('gitlab could not confirm the group grant', 'LEASE_DENIED', true)
        } else throw e
      }
    }
    // One grant that could not be checked makes "not covered" unknown, so the denial stays retryable.
    if (unavailable) throw unavailable
    return null
  }

  /** Whether one of the agent's group grants covers a project, asked of GitLab; throws the retryable denial when that cannot be told. */
  async groupCovers(agent: AgentRecord, projectId: bigint): Promise<boolean> {
    return (await this.groupTarget(agent, projectId)) !== null
  }

  /** The projects one group grant covers, most recently active first; `complete` is false when the page bound cut the list. */
  async groupRoster(
    agent: Pick<AgentRecord, 'id' | 'orgId'>,
    grant: AgentInstallationAuthorizationRecord
  ): Promise<{ projects: GitlabProjectSummary[]; complete: boolean }> {
    const granted = await this.grantedGroup(agent, grant)
    if (!granted) return { projects: [], complete: true }
    const projects: GitlabProjectSummary[] = []
    let next: number | null = 1
    for (let read = 0; next !== null && read < GROUP_ROSTER_MAX_PAGES; read++) {
      const page = await gitlabListGroupProjects(granted.token, grant.installationId, next, this.deps.api)
      projects.push(...page.projects)
      next = page.nextPage
    }
    return { projects, complete: next === null }
  }

  /** A granted group as GitLab names it now, with the agent's own account and read PAT there; null when the group is gone. */
  private async grantedGroup(
    agent: Pick<AgentRecord, 'id' | 'orgId'>,
    grant: AgentInstallationAuthorizationRecord
  ): Promise<{ account: GitlabAgentAccountRecord; token: string; group: GitlabGroupSummary } | null> {
    const account = this.servableAccount(
      await this.deps.accounts.forAgentGroup(agent.orgId, agent.id, grant.installationId),
      'group'
    )
    const { token } = await this.purposeToken(agent.orgId, account, 'read')
    const group = await gitlabGroup(token, grant.installationId, this.deps.api)
    if (!group) return null
    if (group.full_path !== grant.accountLogin) {
      await this.deps.installationAuths.updateAccountLogin(grant.id, group.full_path).catch(() => {})
    }
    return { account, token, group }
  }

  private async coveredProject(
    agent: AgentRecord,
    grant: AgentInstallationAuthorizationRecord,
    wanted: bigint | string
  ): Promise<GrantTarget | null> {
    const granted = await this.grantedGroup(agent, grant)
    if (!granted) return null
    const { account, token, group } = granted
    const project = await gitlabProject(token, wanted, this.deps.api)
    if (!project?.path_with_namespace.startsWith(`${group.full_path}/`)) return null
    return { projectId: BigInt(project.id), projectPath: project.path_with_namespace, account }
  }

  /** The live binding, or the denial its lifecycle state earns (§19.2/§19.3). */
  private async servableBinding(orgId: string, projectId: bigint): Promise<GitlabProjectBindingRecord> {
    const binding = await this.deps.bindings.byProject(orgId, projectId)
    if (!binding || binding.state === 'cleanup_pending') {
      throw new GitCredDeniedError(
        'the project is not a managed GitLab binding in this organization',
        'SCOPE_DENIED',
        false
      )
    }
    // §19.3: runtime drift stops NEW authority — no fresh local lease until a
    // repair reconverges. admin_degraded (§19.2) keeps serving existing runtime
    // credentials; only the admin plane is broken there.
    if (binding.state === 'runtime_degraded') {
      throw new GitCredDeniedError('the project binding is runtime-degraded — repair it', 'LEASE_DENIED', true)
    }
    return binding
  }

  /** §7.2: the agent's own account on this project. Its membership IS its
   *  authorization, so an unbound or unprovisioned agent gets nothing. */
  private async agentAccount(orgId: string, agentId: string, bindingId: string): Promise<GitlabAgentAccountRecord> {
    return this.servableAccount(await this.deps.accounts.forAgentBinding(orgId, agentId, bindingId), 'project')
  }

  private servableAccount(
    account: GitlabAgentAccountRecord | null,
    scope: 'project' | 'group'
  ): GitlabAgentAccountRecord {
    // §24.3: withdrawn creation authority is the one non-ready state that still
    // serves. It cannot mint or rotate, so the credential's own expiry — checked
    // by every caller below — is the bound, exactly the §19.1 degradation.
    const servable = account?.state === 'ready' || account?.state === GITLAB_CREATION_FORBIDDEN_STATE
    if (!account || account.serviceAccountUserId === null || !servable) {
      throw new GitCredDeniedError(
        `the agent has no ready GitLab account on that ${scope} — repair it`,
        'LEASE_DENIED',
        true
      )
    }
    return account
  }

  /** One purpose's live PAT for an account, with how long it may still be leased. */
  private async purposeToken(
    orgId: string,
    account: GitlabAgentAccountRecord,
    purpose: 'read' | 'git_write'
  ): Promise<{ token: string; remainingSec: number; providerExpiresAt: Date }> {
    const credential = await this.deps.credentials.get(account.id, purpose)
    if (!credential) {
      throw new GitCredDeniedError('the agent account has no usable credential — repair it', 'LEASE_DENIED', true)
    }
    const token = await this.deps.credentialSecrets.get(orgId, credential.id)
    if (!token) {
      throw new GitCredDeniedError('the project credential is sealed away — repair the binding', 'LEASE_DENIED', true)
    }
    const remainingSec = Math.floor((credential.providerExpiresAt.getTime() - this.deps.clock.now()) / 1000) - SKEW_SEC
    if (remainingSec <= 0) {
      throw new GitCredDeniedError(
        'the project credential has expired — rotation or repair must run',
        'LEASE_DENIED',
        true
      )
    }
    return { token, remainingSec, providerExpiresAt: credential.providerExpiresAt }
  }

  /** The project served and its ceiling (§13.1 step 3, §8.3): workspace, explicit grant, group grant, or enabled private skill source (read); else denied, never the workspace. */
  private async authority(
    agent: AgentRecord,
    requestedExternalRepoId?: bigint
  ): Promise<{ projectId: bigint; clamp: 'read' | 'write'; grouped?: GrantTarget }> {
    const workspaceCredential =
      agent.workspace.mode === 'git' && agent.workspace.credential?.provider === 'gitlab'
        ? agent.workspace.credential
        : undefined
    const workspaceProject = workspaceCredential !== undefined ? agent.workspaceRepoId : undefined
    if (requestedExternalRepoId === undefined || requestedExternalRepoId === workspaceProject) {
      if (workspaceCredential === undefined || workspaceProject === undefined) {
        throw new GitCredDeniedError('agent workspace is not a managed GitLab project', 'SCOPE_DENIED', false)
      }
      return { projectId: workspaceProject, clamp: workspaceCredential.access === 'read' ? 'read' : 'write' }
    }
    const grants = await this.deps.repoAuths.listForAgent(agent.id)
    const grant = grants.find((row) => row.provider === 'gitlab' && row.repoId === requestedExternalRepoId)
    if (!grant) {
      const covered = await this.groupTarget(agent, requestedExternalRepoId)
      if (covered) return { projectId: requestedExternalRepoId, clamp: covered.access, grouped: covered.target }
    }
    // Enabling a private skill source IS a read grant on its project; a repository or group grant's tier wins over it.
    if (!grant && (await this.deps.skillSourceProjects?.(agent))?.includes(requestedExternalRepoId)) {
      return { projectId: requestedExternalRepoId, clamp: 'read' }
    }
    if (!grant) {
      throw new GitCredDeniedError(
        `requested project is neither this agent’s workspace nor an authorized additional project${requestCapabilityPointer('gitlab')}`,
        'SCOPE_DENIED',
        false
      )
    }
    // `comment` earns no push: on Git it is contents-read, the same as `read` (§13.1).
    return { projectId: requestedExternalRepoId, clamp: grant.access === 'write' ? 'write' : 'read' }
  }

  /** A project asked for by path alone: how a session names a repository only a group grant covers. An explicit row on it keeps its own tier. */
  private async authorityByPath(agent: AgentRecord, path: string): ReturnType<GitlabGitcredService['authority']> {
    const workspaceProject =
      agent.workspace.mode === 'git' && agent.workspace.credential?.provider === 'gitlab'
        ? agent.workspaceRepoId
        : undefined
    if (workspaceProject !== undefined) {
      const binding = await this.deps.bindings.byProject(agent.orgId, workspaceProject)
      if (binding?.projectPath.toLowerCase() === path.toLowerCase()) return this.authority(agent, workspaceProject)
    }
    const covered = await this.groupTarget(agent, path)
    if (!covered) {
      throw new GitCredDeniedError(
        `no group this agent is authorized for contains that project${requestCapabilityPointer('gitlab')}`,
        'SCOPE_DENIED',
        false
      )
    }
    const { projectId } = covered.target
    const rows = await this.deps.repoAuths.listForAgent(agent.id)
    const explicit = rows.some((row) => row.provider === 'gitlab' && row.repoId === projectId)
    if (explicit || projectId === workspaceProject) return this.authority(agent, projectId)
    return { projectId, clamp: covered.access, grouped: covered.target }
  }

  async grantForAgent(
    agent: AgentRecord,
    requestedExternalRepoId?: bigint,
    requestedAccess?: 'read' | 'write',
    requestedPath?: string
  ): Promise<GitCredGrant> {
    const byPath = requestedExternalRepoId === undefined ? requestedPath : undefined
    const { projectId, clamp, grouped } =
      byPath !== undefined
        ? await this.authorityByPath(agent, byPath)
        : await this.authority(agent, requestedExternalRepoId)
    const { account, projectPath } = grouped ?? (await this.boundTarget(agent.orgId, agent.id, projectId))
    // Access clamp (§13.1): the authority's ceiling picks the purpose — read → the
    // read PAT, write → the git_write PAT. The effect PAT is never served through
    // this path (it backs daemon-owned effects, M5). A v2 `requestedAccess` may only
    // NARROW the clamp (§17.1): the read-only CLI wrapper asks for read even on a
    // write workspace.
    const access: 'read' | 'write' = requestedAccess === 'read' ? 'read' : clamp
    const { token, remainingSec, providerExpiresAt } = await this.purposeToken(
      agent.orgId,
      account,
      access === 'read' ? 'read' : 'git_write'
    )
    const ttlSec = Math.min(LEASE_MAX_SEC, remainingSec)
    return {
      username: account.username,
      token,
      ttlSec,
      expiresAt: new Date(this.deps.clock.now() + ttlSec * 1000).toISOString(),
      // The asked path is echoed: after a rename GitLab still answers the old one, and the asker matches on what it sent.
      repoFullName: byPath ?? projectPath,
      access,
      provider: 'gitlab',
      externalRepoId: projectId.toString(),
      credentialEpoch: account.credentialEpoch.toString(),
      providerExpiresAt: providerExpiresAt.toISOString(),
      host: this.deps.api.baseUrl
    }
  }
}
