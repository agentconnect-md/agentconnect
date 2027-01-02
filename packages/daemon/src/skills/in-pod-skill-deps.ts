// What a runtime pod needs from this daemon to install Git skills itself (source-cache.md §8).
import { gitRepoLabel, type AgentSkillEntry } from '@agentconnect.md/protocol'
import type { Agent } from '../agents/agent-schema.js'
import type { CredentialProxy } from '../credential-proxy/proxy.js'
import type { K8sRuntimePlane } from '../k8s/runtime-plane.js'
import type { SandboxSubject } from '../k8s/sandbox-identity.js'
import type { createSkillCachePlanner } from '../source-cache/skill-write-back.js'
import type { WorkspaceManager } from '../workspace/workspace-manager.js'
import type { InPodSkillDeps } from './sandbox-skill-reconcile.js'
import { specHostsOf } from '../codehost/credentials.js'
import { IMPLICIT_CREDENTIAL_PROVIDER } from '../gitcred/managed-hosts.js'
import { codehostProxyUrl } from '../remote/codehost-spawn.js'
import { resolveSkillRefInPod } from './pod-skill-ref.js'
import { gitSkillRepositoryPath } from './skill-git-source.js'
import { isCredentialedSkillSource, type SkillRefPlan } from './skill-ref-resolution.js'

// One pod-local skill ref listing, the same bound the daemon's own ref naming has.
const POD_SKILL_REF_TIMEOUT_MS = 10_000

/** What the in-pod path asks of the pool's plane. */
export type PodSkillPlane = Pick<K8sRuntimePlane, 'podGitRunner' | 'codehostRouting'>

/** The daemon state the in-pod path reads, each absent until that part of the daemon has started. */
export interface InPodSkillHost {
  workspaces(): Pick<WorkspaceManager, 'managedCredentialProvider'>
  k8sPlane(): PodSkillPlane | undefined
  credentialProxy(): Pick<CredentialProxy, 'skillPlaceholderFor' | 'skillTunnelRoutes'> | undefined
  gitSkillRefPlans(): ((entry: AgentSkillEntry, agentId: string) => Promise<SkillRefPlan>) | undefined
  skillCachePlan(): ReturnType<typeof createSkillCachePlanner> | undefined
}

/** The daemon's half of an in-pod install: trusted resolution, the pod's route to the credential proxy, and its cache URLs. */
export function inPodSkillDeps(host: InPodSkillHost, agent: Agent, pod: SandboxSubject): InPodSkillDeps {
  const granted = grantedRepositories(host, agent)
  return {
    hosts: specHostsOf(agent),
    resolve: (entry) => host.gitSkillRefPlans()?.(entry, agent.id) ?? Promise.resolve({ ok: false }),
    skillProxy: () => skillProxyRoute(host, agent.id, pod),
    // A public entry naming a repository the agent capability grants keeps that grant on the daemon path.
    daemonOnly: (entry) => {
      if (isCredentialedSkillSource(entry)) return false
      const repository = gitSkillRepositoryPath(entry)?.toLowerCase()
      return repository !== undefined && granted.has(repository)
    },
    ...(host.skillCachePlan()
      ? {
          cachePlan: (entry, resolution, options) =>
            host.skillCachePlan()!({ agentId: agent.id, entry, resolution }, options)
        }
      : {}),
    // A pod resolves an anonymous Source off GitHub itself, so the daemon never contacts that host (source-cache.md §5).
    ...(host.k8sPlane()?.podGitRunner
      ? {
          resolveInPod: async (entry: AgentSkillEntry): Promise<SkillRefPlan> => {
            const runner = host.k8sPlane()?.podGitRunner?.(pod, AbortSignal.timeout(POD_SKILL_REF_TIMEOUT_MS))
            return runner ? await resolveSkillRefInPod(entry, runner) : { ok: false }
          }
        }
      : {})
  }
}

/** The repositories the agent's own credential reaches: its workspace's and its additional ones, in lower case. */
function grantedRepositories(host: InPodSkillHost, agent: Agent): Set<string> {
  const { workspace } = agent
  const granted = new Set(
    (workspace.additionalRepos ?? [])
      .filter((repo) => repo.provider === IMPLICIT_CREDENTIAL_PROVIDER)
      .map((repo) => repo.repoFullName.toLowerCase())
  )
  if (
    workspace.mode === 'git-repo' &&
    workspace.gitRepo &&
    host.workspaces().managedCredentialProvider(agent) === IMPLICIT_CREDENTIAL_PROVIDER
  ) {
    const primary = gitRepoLabel(workspace.gitRepo)?.toLowerCase()
    if (primary !== undefined) granted.add(primary)
  }
  return granted
}

/** The pod's route to the credential proxy, or undefined where the agent has no skill credential or the pod no listener. */
async function skillProxyRoute(host: InPodSkillHost, agentId: string, pod: SandboxSubject) {
  const proxy = host.credentialProxy()
  const placeholder = proxy?.skillPlaceholderFor(agentId)
  if (!proxy || !placeholder) return undefined
  const listener = await host.k8sPlane()?.codehostRouting?.(pod, proxy.skillTunnelRoutes(agentId))
  if (!listener) return undefined
  return { url: codehostProxyUrl(listener), trustBundle: listener.trustBundle, placeholder }
}
