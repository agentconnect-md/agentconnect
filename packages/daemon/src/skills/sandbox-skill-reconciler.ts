// Skills for an agent that runs in a sandbox: a pod of the pool, a session placed on an executor, or a local VM.
import { createHash, randomUUID } from 'node:crypto'
import type { AgentSkillEntry } from '@agentconnect.md/protocol'
import type { Clock } from '@agentconnect.md/connection'
import type { Agent } from '../agents/agent-schema.js'
import type { CpClient } from '../cp/client.js'
import type { LocalExecutor } from '../execution/local-executor.js'
import type { SandboxSubject } from '../k8s/sandbox-identity.js'
import type { K8sRuntimePlane } from '../k8s/runtime-plane.js'
import type { Logger } from '../log.js'
import type { MicrosandboxEnvironment } from '../microsandbox/driver.js'
import type { ClusterSkillClient } from '../shim/skill-client.js'
import type { ClusterSkillLedger } from '../store/cluster-skill-ledger.js'
import type { LocalStore } from '../store/local-store.js'
import type { WorkspaceManager } from '../workspace/workspace-manager.js'
import type { GitSkillSourceCache } from './git-skill-source-cache.js'
import type { LocalSkillSource } from './install-skills.js'
import type { SkillSourceFailureEntry } from './skill-source-failure.js'
import { formatErr } from '../daemon/text.js'
import { microsandboxSkillTarget } from '../microsandbox/shim.js'
import {
  BUILTIN_SKILL_KEY_PREFIX,
  isBuiltinMcpSkillName,
  isMigratedBuiltinGitSkillSource,
  reserveBuiltinSkills
} from './builtin-skills.js'
import { ClusterSkillCoordinator, clusterSkillSupportRequired } from './cluster-skill-coordinator.js'
import { acceptedDreamSkillSources } from './dream-skills.js'
import { inPodSkillDeps, type InPodSkillHost } from './in-pod-skill-deps.js'
import { legacySandboxSkillLedger } from './sandbox-skill-ledger.js'
import { reconcileSandboxSkillSources, type SandboxSkillReconcileDeps } from './sandbox-skill-reconcile.js'
import { acquireGitSkillSource } from './skill-git-source.js'
import { cwdWorkspaceIncarnation } from './workspace-incarnation.js'

/** The daemon state the reconciler reads, always at the time of use: most of it is set after construction. */
export interface SandboxSkillHost extends InPodSkillHost {
  log(): Logger
  clock(): Clock
  store(): LocalStore
  daemonId(): string | undefined
  /** Where a daemon that installed skills from the host kept its install ledgers. */
  skillInstallsDir(): string
  workspaces(): Pick<WorkspaceManager, 'managedCredentialProvider' | 'skillGitCredentialEnabled'>
  /** The skills CLI's name for a runtime, or a nullish value when that runtime takes no skills. */
  skillsAgentIdFor(runtime: string): string | null | undefined
  dutyForAgent(agentId: string): DutyTerm | undefined
  /** Whether only a duty holder may write, so this daemon never grants itself authority. */
  dutyEnforced(): boolean
  /** The local VM a workspace belongs to; throws when this daemon cannot run it. */
  vmEnvironmentFor(agentId: string, cwd: string): MicrosandboxEnvironment
  /** The running local VMs; throws where this daemon runs none. */
  localVms(): Pick<LocalExecutor, 'withEnvironment'>
  /** The session bound to a VM now, if any. */
  vmSessionFor(environmentId: string): ReturnType<LocalExecutor['sessionFor']>
  managedSkills(agent: Agent): Promise<LocalSkillSource[]>
  gitSkillSources(): Pick<GitSkillSourceCache, 'resolve'> | undefined
  /** The commit a tracking Git skill ref points at now, or null when unknown. */
  trackedGitSkillCommit(entry: AgentSkillEntry, agentId: string): Promise<string | null>
  reportSkillStatus(status: Parameters<CpClient['emitAgentSkillStatus']>[0]): void
}

/** The term under which a duty holder writes a group's ledgers. */
interface DutyTerm {
  groupId: string
  term: string
}

/** Authority a daemon grants itself where no duty exists. */
interface LocalAuthority extends DutyTerm {
  daemonId: string
}

/** The plane that holds a sandbox: the pool's, or an executor's for a placed session. */
type SkillPlane = Pick<K8sRuntimePlane, 'skillClientFor' | 'workspaceIncarnationFor' | 'shimGenerationFor'> &
  Partial<Pick<K8sRuntimePlane, 'servesTunnel' | 'deviceWorkspaceIncarnationFor'>>

/** One launch of a sandbox, as its shim reports it. */
interface SandboxPeer {
  client?: ClusterSkillClient
  workspaceIncarnation?: string
  shimGeneration?: number
  isLaunchCurrent: () => boolean
  localAuthority?: LocalAuthority
  /** What an earlier key of the same workspace had installed. */
  initialLedger?: ClusterSkillLedger
  /** Set for a pod of the pool, where a client granted `skills-git` installs Git skills itself. */
  pod?: SandboxSubject
}

/** Installs and retires the skills of agents that run in a sandbox, each through that sandbox's shim. */
export class SandboxSkillReconciler {
  private readonly localAuthorities = new Map<string, Promise<LocalAuthority>>()

  constructor(private readonly host: SandboxSkillHost) {}

  /** Skills in a pod of the pool or, with a `cwd`, in a placed session's checkout on its executor. */
  async reconcileClusterSkills(
    agent: Agent,
    subject: SandboxSubject,
    plane: SkillPlane | undefined = this.host.k8sPlane(),
    cwd?: string
  ): Promise<ClusterSkillLedger | undefined> {
    const incarnation = plane?.workspaceIncarnationFor?.(subject)
    const shimGeneration = plane?.shimGenerationFor?.(subject)
    const isLaunchCurrent = () =>
      plane?.workspaceIncarnationFor?.(subject) === incarnation &&
      plane?.shimGenerationFor?.(subject) === shimGeneration
    // Receipts are relative to the directory installed into, so installs into a cwd keep a ledger of their own.
    const ledgerKey = (key: string | undefined) => (key && cwd ? cwdWorkspaceIncarnation(key, cwd) : key)
    const workspaceIncarnation = ledgerKey(incarnation)
    const deviceIncarnation = ledgerKey(plane?.deviceWorkspaceIncarnationFor?.(subject))
    const initialLedger = await this.deviceLedger(agent.id, workspaceIncarnation, deviceIncarnation)

    const ledger = await this.reconcileSandboxSkills(agent, {
      client: plane?.skillClientFor?.(subject, cwd),
      workspaceIncarnation,
      initialLedger,
      shimGeneration,
      isLaunchCurrent,
      // Only the pool's plane serves tunnels per pod; an executor's client is never granted `skills-git`.
      ...(plane?.servesTunnel ? { pod: subject } : {})
    })
    if (cwd !== undefined && incarnation && shimGeneration !== undefined) {
      const client = plane?.skillClientFor?.(subject)
      await this.retireShimRootSkills(agent, client, incarnation, shimGeneration, isLaunchCurrent)
    }
    return ledger
  }

  /** Skills in a local VM's workspace; returns the paths written there, for the workspace to exclude from Git. */
  async reconcileMicrosandboxSkills(agent: Agent, cwd: string): Promise<string[]> {
    const environment = this.host.vmEnvironmentFor(agent.id, cwd)
    return this.host.localVms().withEnvironment(environment, async (session) => {
      const localAuthority = await this.localAuthorityFor(agent.id)
      const { client, workspaceIncarnation, deviceIncarnation } = await microsandboxSkillTarget(session, cwd)
      const store = this.host.store()
      const initialLedger = (await store.clusterSkillLedger(agent.id, workspaceIncarnation))
        ? undefined
        : ((await store.clusterSkillLedger(agent.id, deviceIncarnation))?.ledger ??
          (await legacySandboxSkillLedger(agent.id, cwd, this.host.skillInstallsDir())))

      const ledger = await this.reconcileSandboxSkills(agent, {
        client,
        workspaceIncarnation,
        initialLedger,
        shimGeneration: session.generation,
        // One bound session is one launch of the VM: a restarted one binds another.
        isLaunchCurrent: () => this.host.vmSessionFor(environment.id) === session,
        localAuthority
      })
      return [...(ledger?.roots.map((root) => root.path) ?? []), '.agentconnect/cluster-skill-state']
    })
  }

  /** The commit a tracking Git skill ref points at now, or null when unknown (the installed commit then stands). */
  trackedGitSkillCommit(entry: AgentSkillEntry, agent: Agent): Promise<string | null> {
    return this.host.trackedGitSkillCommit(entry, agent.id)
  }

  /** D→C `agent/skill-status` after a completed skill reconcile: names and codes only, best-effort (source-cache.md §11). */
  reportSkillSourceFailures(agentId: string, failed: SkillSourceFailureEntry[]): void {
    try {
      this.host.reportSkillStatus({ agentId, failed, ts: new Date(this.host.clock().now()).toISOString() })
    } catch (err) {
      this.host.log().warn(`skills: source status for "${agentId}" not reported: ${formatErr(err)}`)
    }
  }

  /** Bring one launch's skills in line with the agent's; throws rather than start an agent without a skill it configures. */
  private async reconcileSandboxSkills(agent: Agent, peer: SandboxPeer): Promise<ClusterSkillLedger | undefined> {
    const { client, workspaceIncarnation, shimGeneration } = peer
    const dreamed = await this.acceptedDreamSkills(agent)
    const duty = this.host.dutyForAgent(agent.id) ?? peer.localAuthority
    const daemonId = peer.localAuthority?.daemonId ?? this.host.daemonId()
    const skillsAgentId = this.host.skillsAgentIdFor(agent.runtime)
    // The preset Git source's skills are served by readSkill (skill-over-mcp.md §6.2), so it is never installed.
    const gitSkills = agent.skills.filter((entry) => !isMigratedBuiltinGitSkillSource(entry))
    const desiredSources = gitSkills.length + agent.managedSkills.length + dreamed.length

    if (!workspaceIncarnation) {
      if (!client && desiredSources === 0) return undefined
      throw new Error('cluster skill preparation authority is unavailable')
    }
    const prior = await this.host.store().clusterSkillLedger(agent.id, workspaceIncarnation)
    const priorLedger = prior?.ledger ?? peer.initialLedger
    const priorRoots = priorLedger?.roots ?? []
    // Nothing to install and nothing to retire: no shim round trip (skill-over-mcp.md §6.4.2).
    if (desiredSources === 0 && priorRoots.length === 0) return priorLedger
    if (!client || !skillsAgentId) {
      const supportRequired = clusterSkillSupportRequired({
        configuredSources: gitSkills.length,
        managedBindings: agent.managedSkills.length,
        acceptedDreamSources: dreamed.length,
        // A legacy builtin root alone never makes skill support mandatory.
        priorRoots: priorRoots.filter((root) => !isLegacyBuiltinRoot(root)).length
      })
      if (supportRequired) throw new Error('cluster runtime lacks skill installation support')
      return undefined
    }
    if (shimGeneration === undefined || !duty || !daemonId) {
      throw new Error('cluster skill preparation authority is unavailable')
    }

    const managed = await this.readableManagedSkills(agent)
    const sources = reserveBuiltinSkills([...managed, ...dreamed], (msg) => this.host.log().warn(msg))
    return await reconcileSandboxSkillSources(this.reconcileDeps(agent, client, peer.pod), {
      agentId: agent.id,
      skills: agent.skills,
      managed: sources.filter((source) => source.kind === 'managed'),
      dreamed: sources.filter((source) => source.kind === 'dream'),
      ...(priorLedger ? { priorLedger } : {}),
      target: {
        authority: { groupId: duty.groupId, term: duty.term, daemonId, agentId: agent.id, workspaceIncarnation },
        skillsAgentId,
        shimGeneration,
        client,
        ...(peer.initialLedger ? { initialLedger: peer.initialLedger } : {}),
        isLaunchCurrent: peer.isLaunchCurrent
      }
    })
  }

  /** How one reconcile gets its Git Sources: through this daemon, or in the pod where its client can. */
  private reconcileDeps(
    agent: Agent,
    client: ClusterSkillClient,
    pod: SandboxSubject | undefined
  ): SandboxSkillReconcileDeps {
    const credential = {
      agentId: agent.id,
      useGitCredential: this.host.workspaces().skillGitCredentialEnabled(agent)
    }
    return {
      store: this.host.store(),
      log: this.host.log(),
      trackedCommit: (entry) => this.trackedGitSkillCommit(entry, agent),
      acquire: (entry, plannedCommit, destination) => {
        const cache = this.host.gitSkillSources()
        if (cache) return cache.resolve(entry, plannedCommit, credential)
        const pinned = plannedCommit ? { ...entry, ref: plannedCommit } : entry
        return acquireGitSkillSource(pinned, { ...credential, destination })
      },
      ...(client.gitInPod && pod ? { inPod: inPodSkillDeps(this.host, agent, pod) } : {}),
      reportSourceFailures: (failures) => this.reportSkillSourceFailures(agent.id, failures)
    }
  }

  /** The agent's accepted Dream skills, or none when their bytes no longer match what was accepted. */
  private async acceptedDreamSkills(agent: Agent): Promise<LocalSkillSource[]> {
    const { dir } = agent as { dir?: string }
    if (!dir) return []
    try {
      return await acceptedDreamSkillSources({ dir })
    } catch (error) {
      const reason = (error as Error).message
      this.host.log().warn(`skills: accepted Dream sources unavailable for ${agent.id} (${reason})`)
      return []
    }
  }

  private async readableManagedSkills(agent: Agent): Promise<LocalSkillSource[]> {
    try {
      return await this.host.managedSkills(agent)
    } catch (error) {
      const reason = (error as Error).message
      this.host.log().warn(`skills: managed sources unavailable for ${agent.id} (${reason})`)
      return []
    }
  }

  /** The ledger an older daemon kept under a device-bearing key, until one exists under the stable key. */
  private async deviceLedger(
    agentId: string,
    workspaceIncarnation: string | undefined,
    deviceIncarnation: string | undefined
  ): Promise<ClusterSkillLedger | undefined> {
    if (!workspaceIncarnation || !deviceIncarnation) return undefined
    const store = this.host.store()
    if (await store.clusterSkillLedger(agentId, workspaceIncarnation)) return undefined
    return (await store.clusterSkillLedger(agentId, deviceIncarnation))?.ledger
  }

  /** Remove the bundles an older daemon installed at a placed session's directory, above its checkout: no runtime scans there, and no other ledger owns them. */
  private async retireShimRootSkills(
    agent: Agent,
    client: ClusterSkillClient | undefined,
    workspaceIncarnation: string,
    shimGeneration: number,
    isLaunchCurrent: () => boolean
  ): Promise<void> {
    const store = this.host.store()
    const prior = await store.clusterSkillLedger(agent.id, workspaceIncarnation)
    if (!prior?.ledger.roots.length) return
    const duty = this.host.dutyForAgent(agent.id)
    const daemonId = this.host.daemonId()
    const skillsAgentId = this.host.skillsAgentIdFor(agent.runtime)
    if (!client || !duty || !skillsAgentId || !daemonId) return
    try {
      await new ClusterSkillCoordinator(store).reconcile({
        authority: { groupId: duty.groupId, term: duty.term, daemonId, agentId: agent.id, workspaceIncarnation },
        skillsAgentId,
        shimGeneration,
        sources: [],
        client,
        isLaunchCurrent
      })
    } catch (error) {
      // Retried at the next preparation: the ledger still holds them.
      const reason = (error as Error).message
      this.host.log().warn(`skills: could not remove ${agent.id}'s bundles at its session directory (${reason})`)
    }
  }

  /** This daemon's own write authority for an agent, taken once and kept; undefined where a duty decides instead. */
  private async localAuthorityFor(agentId: string): Promise<LocalAuthority | undefined> {
    if (this.host.dutyForAgent(agentId) || this.host.dutyEnforced()) return undefined
    const taken = this.localAuthorities.get(agentId)
    if (taken) return await taken
    const taking = this.takeLocalAuthority(agentId)
    this.localAuthorities.set(agentId, taking)
    // A failed attempt is forgotten, so the next preparation tries again.
    void taking.catch(() => {
      if (this.localAuthorities.get(agentId) === taking) this.localAuthorities.delete(agentId)
    })
    return await taking
  }

  private async takeLocalAuthority(agentId: string): Promise<LocalAuthority> {
    const store = this.host.store()
    const groupId = `local:${createHash('sha256').update(agentId).digest('hex')}`
    const term = String(await store.nextSandboxGeneration(groupId))
    const authority = { groupId, term, daemonId: randomUUID() }
    if (!(await store.projectDutyWriteFence(authority))) {
      throw new Error('local skill publication authority was lost')
    }
    return authority
  }
}

/** A root an older daemon installed for a skill readSkill now serves: a `builtin:` source, or a Git source's leaf of a built-in name. */
function isLegacyBuiltinRoot(root: { path: string; sourceId: string; sourceKind: string }): boolean {
  if (root.sourceId.startsWith(BUILTIN_SKILL_KEY_PREFIX)) return true
  return root.sourceKind === 'agent' && isBuiltinMcpSkillName(root.path.slice(root.path.lastIndexOf('/') + 1))
}
