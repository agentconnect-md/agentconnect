// Skills for an agent that runs in a sandbox: a pod of the pool, a session placed on an executor, or a local VM.
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { gitRepoLabel, type AgentSkillEntry as AgentSkillEntrySchema } from '@agentconnect.md/protocol'
import type { Clock } from '@agentconnect.md/connection'
import type { Agent } from '../agents/agent-schema.js'
import type { LoadedAgent } from '../agents/load-agents.js'
import type { Config } from '../config/config-schema.js'
import type { Logger } from '../log.js'
import type { CpClient } from '../cp/client.js'
import type { DutyCoordinator } from '../cp/duty-coordinator.js'
import type { DutyRegistry } from '../cp/duty-registry.js'
import type { CredentialProxy } from '../credential-proxy/proxy.js'
import type { LocalExecutor } from '../execution/local-executor.js'
import type { SandboxSubject } from '../k8s/sandbox-identity.js'
import type { K8sRuntimePlane } from '../k8s/runtime-plane.js'
import type { MicrosandboxEnvironment } from '../microsandbox/driver.js'
import type { ResolvedRuntimeCatalog } from '../runtimes/registry.js'
import type { ClusterSkillClient } from '../shim/skill-client.js'
import type { createSkillCachePlanner } from '../source-cache/skill-write-back.js'
import type { ClusterSkillLedger } from '../store/cluster-skill-ledger.js'
import type { LocalStore } from '../store/local-store.js'
import type { WorkspaceManager } from '../workspace/workspace-manager.js'
import type { GitSkillSourceCache } from './git-skill-source-cache.js'
import type { LocalSkillSource } from './install-skills.js'
import type { ManagedSkillCache } from './managed-skill-cache.js'
import type { SkillSourceFailureEntry } from './skill-source-failure.js'
import { specHostsOf } from '../codehost/credentials.js'
import { formatErr } from '../daemon/text.js'
import { IMPLICIT_CREDENTIAL_PROVIDER } from '../gitcred/managed-hosts.js'
import { microsandboxSkillTarget } from '../microsandbox/shim.js'
import { codehostProxyUrl } from '../remote/codehost-spawn.js'
import {
  BUILTIN_SKILL_KEY_PREFIX,
  isBuiltinMcpSkillName,
  isMigratedBuiltinGitSkillSource,
  reserveBuiltinSkills
} from './builtin-skills.js'
import { ClusterSkillCoordinator, clusterSkillSupportRequired } from './cluster-skill-coordinator.js'
import { acceptedDreamSkillSources } from './dream-skills.js'
import { resolveSkillRefInPod } from './pod-skill-ref.js'
import { legacySandboxSkillLedger } from './sandbox-skill-ledger.js'
import { reconcileSandboxSkillSources, type InPodSkillDeps } from './sandbox-skill-reconcile.js'
import { acquireGitSkillSource, gitSkillRepositoryPath } from './skill-git-source.js'
import { isCredentialedSkillSource, type SkillRefPlan } from './skill-ref-resolution.js'
import { cwdWorkspaceIncarnation } from './workspace-incarnation.js'

// One pod-local skill ref listing, the same bound the daemon's own ref naming has.
const POD_SKILL_REF_TIMEOUT_MS = 10_000

/** Everything the reconciler reads on the `Daemon`, read when it is used: most of it is installed after construction. */
export interface SandboxSkillHost {
  cfg(): Config
  log(): Logger
  clock(): Clock
  root(): string
  store(): LocalStore
  agents(): ReadonlyMap<string, LoadedAgent>
  runtimeCatalog(): ResolvedRuntimeCatalog
  workspaces(): Pick<WorkspaceManager, 'managedCredentialProvider' | 'skillGitCredentialEnabled'>
  cpClient(): Pick<CpClient, 'emitAgentSkillStatus'> | undefined
  duties(): Pick<DutyRegistry, 'dutyForAgent'>
  dutyCoordinator(): Pick<DutyCoordinator, 'dutyEnforced'>
  k8sPlane(): K8sRuntimePlane | undefined
  localExecutor(): Pick<LocalExecutor, 'sessionFor'> | undefined
  /** The running local VMs, or a throw where this daemon runs none. */
  localVms(): Pick<LocalExecutor, 'withEnvironment'>
  microsandboxContext(agent: LoadedAgent, cwd: string): { environment: MicrosandboxEnvironment }
  credentialProxy(): { proxy: CredentialProxy } | undefined
  managedSkillCache(): Pick<ManagedSkillCache, 'resolve'> | undefined
  gitSkillSources(): Pick<GitSkillSourceCache, 'resolve'> | undefined
  gitSkillRefs(): ((entry: AgentSkillEntrySchema, agentId: string) => Promise<string | null>) | undefined
  gitSkillRefPlans(): ((entry: AgentSkillEntrySchema, agentId: string) => Promise<SkillRefPlan>) | undefined
  skillCachePlan(): ReturnType<typeof createSkillCachePlanner> | undefined
}

/** A root an older daemon installed for a skill readSkill now serves: a `builtin:` source, or a Git source's leaf of a built-in name. */
function isLegacyBuiltinRoot(root: { path: string; sourceId: string; sourceKind: string }): boolean {
  if (root.sourceId.startsWith(BUILTIN_SKILL_KEY_PREFIX)) return true
  return root.sourceKind === 'agent' && isBuiltinMcpSkillName(root.path.slice(root.path.lastIndexOf('/') + 1))
}

/** Installs and retires the skills of agents that run in a sandbox, each through that sandbox's shim. */
export class SandboxSkillReconciler {
  private readonly localSkillAuthorities = new Map<
    string,
    Promise<{ groupId: string; term: string; daemonId: string }>
  >()

  constructor(private readonly host: SandboxSkillHost) {}

  private get cfg() {
    return this.host.cfg()
  }

  private get log() {
    return this.host.log()
  }

  private get clock() {
    return this.host.clock()
  }

  private get root() {
    return this.host.root()
  }

  private get store() {
    return this.host.store()
  }

  private get agents() {
    return this.host.agents()
  }

  private get runtimeCatalog() {
    return this.host.runtimeCatalog()
  }

  private get workspaces() {
    return this.host.workspaces()
  }

  private get cpClient() {
    return this.host.cpClient()
  }

  private get duties() {
    return this.host.duties()
  }

  private get dutyCoordinator() {
    return this.host.dutyCoordinator()
  }

  private get k8sPlane() {
    return this.host.k8sPlane()
  }

  private get localExecutor() {
    return this.host.localExecutor()
  }

  private get credentialProxy() {
    return this.host.credentialProxy()
  }

  private get managedSkillCache() {
    return this.host.managedSkillCache()
  }

  private get gitSkillSources() {
    return this.host.gitSkillSources()
  }

  private get gitSkillRefs() {
    return this.host.gitSkillRefs()
  }

  private get gitSkillRefPlans() {
    return this.host.gitSkillRefPlans()
  }

  private get skillCachePlan() {
    return this.host.skillCachePlan()
  }

  private localVms() {
    return this.host.localVms()
  }

  private microsandboxContext(agent: LoadedAgent, cwd: string) {
    return this.host.microsandboxContext(agent, cwd)
  }

  /** D→C `agent/skill-status` after a completed skill reconcile: names and codes only, best-effort (source-cache.md §11). */
  reportSkillSourceFailures(agentId: string, failed: SkillSourceFailureEntry[]): void {
    try {
      this.cpClient?.emitAgentSkillStatus?.({ agentId, failed, ts: new Date(this.clock.now()).toISOString() })
    } catch (err) {
      this.log.warn(`skills: source status for "${agentId}" not reported: ${formatErr(err)}`)
    }
  }

  /** The commit a tracking Git skill ref points at now, or null when unknown (the installed commit then stands). */
  trackedGitSkillCommit(entry: AgentSkillEntrySchema, agent: Agent): Promise<string | null> {
    return this.gitSkillRefs?.(entry, agent.id) ?? Promise.resolve(null)
  }

  /** Skills through a shim, whichever plane holds the environment: a pod of the pool, or a session's on an executor. */
  async reconcileClusterSkills(
    agent: Agent,
    pod: SandboxSubject,
    plane:
      | (Pick<K8sRuntimePlane, 'skillClientFor' | 'workspaceIncarnationFor' | 'shimGenerationFor'> &
          Partial<Pick<K8sRuntimePlane, 'servesTunnel' | 'deviceWorkspaceIncarnationFor'>>)
      | undefined = this.k8sPlane,
    cwd?: string
  ): Promise<ClusterSkillLedger | undefined> {
    const reported = plane?.workspaceIncarnationFor?.(pod)
    const shimGeneration = plane?.shimGenerationFor?.(pod)
    const isLaunchCurrent = () =>
      plane?.workspaceIncarnationFor?.(pod) === reported && plane?.shimGenerationFor?.(pod) === shimGeneration
    // Receipts are relative to the directory installed into, so installs into a cwd keep a ledger of their own.
    const keyFor = (incarnation: string | undefined) =>
      incarnation && cwd ? cwdWorkspaceIncarnation(incarnation, cwd) : incarnation
    const workspaceIncarnation = keyFor(reported)
    const deviceIncarnation = keyFor(plane?.deviceWorkspaceIncarnationFor?.(pod))
    const initialLedger =
      workspaceIncarnation &&
      deviceIncarnation &&
      !(await this.store.clusterSkillLedger(agent.id, workspaceIncarnation))
        ? (await this.store.clusterSkillLedger(agent.id, deviceIncarnation))?.ledger
        : undefined
    const ledger = await this.reconcileSandboxSkills(agent, {
      client: plane?.skillClientFor?.(pod, cwd),
      workspaceIncarnation,
      ...(initialLedger ? { initialLedger } : {}),
      shimGeneration,
      isLaunchCurrent,
      // Only the pool's plane serves tunnels per pod; an executor's client is never granted `skills-git`.
      ...(plane?.servesTunnel ? { pod: { subject: pod } } : {})
    })
    if (cwd !== undefined && reported && shimGeneration !== undefined) {
      await this.retireShimRootSkills(agent, plane?.skillClientFor?.(pod), reported, shimGeneration, isLaunchCurrent)
    }
    return ledger
  }

  /** Remove the bundles an older daemon installed at a placed session's directory, above its checkout: no runtime scans there, and no other ledger owns them. */
  private async retireShimRootSkills(
    agent: Agent,
    client: ClusterSkillClient | undefined,
    workspaceIncarnation: string,
    shimGeneration: number,
    isLaunchCurrent: () => boolean
  ): Promise<void> {
    const prior = await this.store.clusterSkillLedger(agent.id, workspaceIncarnation)
    if (!prior?.ledger.roots.length) return
    const duty = this.duties.dutyForAgent(agent.id)
    const skillsAgentId = this.runtimeCatalog.entries[agent.runtime]?.skillsAgentId
    if (!client || !duty || !skillsAgentId || !this.cfg.daemonId) return
    try {
      await new ClusterSkillCoordinator(this.store).reconcile({
        authority: {
          groupId: duty.groupId,
          term: duty.term,
          daemonId: this.cfg.daemonId,
          agentId: agent.id,
          workspaceIncarnation
        },
        skillsAgentId,
        shimGeneration,
        sources: [],
        client,
        isLaunchCurrent
      })
    } catch (error) {
      // Retried at the next preparation: the ledger still holds them.
      this.log.warn(
        `skills: could not remove ${agent.id}'s bundles at its session directory (${(error as Error).message})`
      )
    }
  }

  async reconcileMicrosandboxSkills(agent: Agent, cwd: string): Promise<string[]> {
    const loaded = this.agents.get(agent.id)
    if (!loaded) throw new Error('skill preparation agent is unavailable')
    const { environment } = this.microsandboxContext(loaded, cwd)
    return this.localVms().withEnvironment(environment, async (session) => {
      const authority = this.duties.dutyForAgent(agent.id)
      let localAuthority: { groupId: string; term: string; daemonId: string } | undefined
      if (!authority && !this.dutyCoordinator.dutyEnforced()) {
        let pending = this.localSkillAuthorities.get(agent.id)
        if (!pending) {
          pending = (async () => {
            const groupId = `local:${createHash('sha256').update(agent.id).digest('hex')}`
            const localFence = {
              groupId,
              term: String(await this.store.nextSandboxGeneration(groupId)),
              daemonId: randomUUID()
            }
            if (!(await this.store.projectDutyWriteFence(localFence)))
              throw new Error('local skill publication authority was lost')
            return localFence
          })()
          this.localSkillAuthorities.set(agent.id, pending)
          void pending.catch(() => {
            if (this.localSkillAuthorities.get(agent.id) === pending) this.localSkillAuthorities.delete(agent.id)
          })
        }
        localAuthority = await pending
      }
      const { client, workspaceIncarnation, deviceIncarnation } = await microsandboxSkillTarget(session, cwd)
      const initialLedger = (await this.store.clusterSkillLedger(agent.id, workspaceIncarnation))
        ? undefined
        : ((await this.store.clusterSkillLedger(agent.id, deviceIncarnation))?.ledger ??
          (await legacySandboxSkillLedger(agent.id, cwd, join(this.root, 'skill-installs'))))
      const ledger = await this.reconcileSandboxSkills(agent, {
        client,
        workspaceIncarnation,
        initialLedger,
        shimGeneration: session.generation,
        // One bound session is one launch of the VM: a restarted one binds another.
        isLaunchCurrent: () => this.localExecutor?.sessionFor(environment.id) === session,
        localAuthority
      })
      return [...(ledger?.roots.map((root) => root.path) ?? []), '.agentconnect/cluster-skill-state']
    })
  }

  private async reconcileSandboxSkills(
    agent: Agent,
    peer: {
      client?: ClusterSkillClient
      workspaceIncarnation?: string
      shimGeneration?: number
      isLaunchCurrent: () => boolean
      localAuthority?: { groupId: string; term: string; daemonId: string }
      initialLedger?: ClusterSkillLedger
      /** A Kubernetes runtime pod: a client granted `skills-git` there installs Git skills in the pod. */
      pod?: { subject: string }
    }
  ): Promise<ClusterSkillLedger | undefined> {
    const { client, workspaceIncarnation, shimGeneration } = peer
    const agentDir = (agent as { dir?: string }).dir
    const dreamed = agentDir
      ? await acceptedDreamSkillSources({ dir: agentDir }).catch((error: unknown) => {
          this.log.warn(`skills: accepted Dream sources unavailable for ${agent.id} (${(error as Error).message})`)
          return []
        })
      : []
    const duty = this.duties.dutyForAgent(agent.id) ?? peer.localAuthority
    const daemonId = peer.localAuthority?.daemonId ?? this.cfg.daemonId
    const skillsAgentId = this.runtimeCatalog.entries[agent.runtime]?.skillsAgentId
    // The preset Git source's skills are served by readSkill (skill-over-mcp.md §6.2), so it is never installed.
    const effectiveGitSkills = agent.skills.filter((entry) => !isMigratedBuiltinGitSkillSource(entry))
    const desiredSources = effectiveGitSkills.length + agent.managedSkills.length + dreamed.length
    if (!workspaceIncarnation) {
      if (!client && desiredSources === 0) return
      throw new Error('cluster skill preparation authority is unavailable')
    }
    const prior = await this.store.clusterSkillLedger(agent.id, workspaceIncarnation)
    const priorLedger = prior?.ledger ?? peer.initialLedger
    // Nothing to install and nothing to retire: no shim round trip (skill-over-mcp.md §6.4.2).
    if (desiredSources === 0 && (priorLedger?.roots.length ?? 0) === 0) return priorLedger
    const supportRequired = clusterSkillSupportRequired({
      configuredSources: effectiveGitSkills.length,
      managedBindings: agent.managedSkills.length,
      acceptedDreamSources: dreamed.length,
      // A legacy builtin root alone never makes skill support mandatory.
      priorRoots: priorLedger?.roots.filter((root) => !isLegacyBuiltinRoot(root)).length ?? 0
    })
    if (!client) {
      if (supportRequired) throw new Error('cluster runtime lacks skill installation support')
      return
    }
    if (!skillsAgentId) {
      if (supportRequired) throw new Error('cluster runtime lacks skill installation support')
      return
    }
    if (shimGeneration === undefined || !duty || !daemonId) {
      throw new Error('cluster skill preparation authority is unavailable')
    }
    const managed = this.managedSkillCache
      ? await this.managedSkillCache.resolve(agent).catch((error: unknown) => {
          this.log.warn(`skills: managed sources unavailable for ${agent.id} (${(error as Error).message})`)
          return []
        })
      : []
    const acquireOptions = { agentId: agent.id, useGitCredential: this.workspaces.skillGitCredentialEnabled(agent) }
    const sources = reserveBuiltinSkills([...managed, ...dreamed], (msg) => this.log.warn(msg))
    return await this.reconcileSandboxSkillSet(agent, peer, client, {
      managed: sources.filter((source) => source.kind === 'managed'),
      dreamed: sources.filter((source) => source.kind === 'dream'),
      acquireOptions,
      priorLedger,
      duty,
      daemonId,
      workspaceIncarnation,
      skillsAgentId,
      shimGeneration
    })
  }

  /** One sandbox skill reconcile over a fixed source set. */
  private async reconcileSandboxSkillSet(
    agent: Agent,
    peer: Parameters<SandboxSkillReconciler['reconcileSandboxSkills']>[1],
    client: ClusterSkillClient,
    set: {
      managed: LocalSkillSource[]
      dreamed: LocalSkillSource[]
      acquireOptions: { agentId: string; useGitCredential: boolean }
      priorLedger: ClusterSkillLedger | undefined
      duty: { groupId: string; term: string }
      daemonId: string
      workspaceIncarnation: string
      skillsAgentId: string
      shimGeneration: number
    }
  ): Promise<ClusterSkillLedger | undefined> {
    const {
      managed,
      dreamed,
      acquireOptions,
      priorLedger,
      duty,
      daemonId,
      workspaceIncarnation,
      skillsAgentId,
      shimGeneration
    } = set
    return await reconcileSandboxSkillSources(
      {
        store: this.store,
        log: this.log,
        trackedCommit: (entry) => this.trackedGitSkillCommit(entry, agent),
        acquire: (entry, plannedCommit, destination) =>
          this.gitSkillSources
            ? this.gitSkillSources.resolve(entry, plannedCommit, acquireOptions)
            : acquireGitSkillSource(plannedCommit ? { ...entry, ref: plannedCommit } : entry, {
                ...acquireOptions,
                destination
              }),
        ...(client.gitInPod && peer.pod ? { inPod: this.inPodSkillDeps(agent, peer.pod) } : {}),
        reportSourceFailures: (failures) => this.reportSkillSourceFailures(agent.id, failures)
      },
      {
        agentId: agent.id,
        skills: agent.skills,
        managed,
        dreamed,
        ...(priorLedger ? { priorLedger } : {}),
        target: {
          authority: { groupId: duty.groupId, term: duty.term, daemonId, agentId: agent.id, workspaceIncarnation },
          skillsAgentId,
          shimGeneration,
          client,
          ...(peer.initialLedger ? { initialLedger: peer.initialLedger } : {}),
          isLaunchCurrent: peer.isLaunchCurrent
        }
      }
    )
  }

  /** The in-pod Git skill path's daemon half (source-cache.md §8): trusted resolution, the pod's proxy route, its GET URLs. */
  private inPodSkillDeps(agent: Agent, pod: { subject: string }): InPodSkillDeps {
    const workspaceRepo =
      agent.workspace.mode === 'git-repo' &&
      agent.workspace.gitRepo &&
      this.workspaces.managedCredentialProvider(agent) === IMPLICIT_CREDENTIAL_PROVIDER
        ? gitRepoLabel(agent.workspace.gitRepo)?.toLowerCase()
        : undefined
    const additional = new Set(
      (agent.workspace.additionalRepos ?? [])
        .filter((row) => row.provider === IMPLICIT_CREDENTIAL_PROVIDER)
        .map((row) => row.repoFullName.toLowerCase())
    )
    return {
      resolve: (entry) => this.gitSkillRefPlans?.(entry, agent.id) ?? Promise.resolve({ ok: false }),
      skillProxy: async () => {
        const proxy = this.credentialProxy?.proxy
        const placeholder = proxy?.skillPlaceholderFor(agent.id)
        if (!proxy || !placeholder) return undefined
        const listener = await this.k8sPlane?.codehostRouting?.(pod.subject, proxy.skillTunnelRoutes(agent.id))
        return listener
          ? { url: codehostProxyUrl(listener), trustBundle: listener.trustBundle, placeholder }
          : undefined
      },
      ...(this.skillCachePlan
        ? {
            cachePlan: (entry, resolution, options) =>
              this.skillCachePlan!({ agentId: agent.id, entry, resolution }, options)
          }
        : {}),
      // A pod resolves an anonymous Source off GitHub itself, so the daemon never contacts that host (source-cache.md §5).
      ...(this.k8sPlane?.podGitRunner
        ? {
            resolveInPod: async (entry: AgentSkillEntrySchema) => {
              const runner = this.k8sPlane?.podGitRunner?.(pod.subject, AbortSignal.timeout(POD_SKILL_REF_TIMEOUT_MS))
              return runner ? await resolveSkillRefInPod(entry, runner) : { ok: false as const }
            }
          }
        : {}),
      hosts: specHostsOf(agent),
      // A public entry naming a repository the agent capability grants keeps that grant on the daemon path.
      daemonOnly: (entry) => {
        if (isCredentialedSkillSource(entry)) return false
        const repo = gitSkillRepositoryPath(entry)?.toLowerCase()
        return repo !== undefined && (repo === workspaceRepo || additional.has(repo))
      }
    }
  }
}
