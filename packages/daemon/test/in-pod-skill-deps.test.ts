import { describe, expect, it } from 'vitest'
import type { AgentSkillEntry } from '@agentconnect.md/protocol'
import type { Agent } from '../src/agents/agent-schema.js'
import type { GitRunner } from '../src/workspace/git-runner.js'
import { inPodSkillDeps, type InPodSkillHost } from '../src/skills/in-pod-skill-deps.js'

const COMMIT = 'a'.repeat(40)
const POD = 'agent-a/pod'

/** A daemon with none of the optional parts started, except what a test names. */
function host(parts: Partial<InPodSkillHost> = {}): InPodSkillHost {
  return {
    workspaces: () => ({ managedCredentialProvider: () => 'github' }),
    k8sPlane: () => undefined,
    credentialProxy: () => undefined,
    gitSkillRefPlans: () => undefined,
    skillCachePlan: () => undefined,
    ...parts
  }
}

const agent = (workspace: Record<string, unknown> = {}) =>
  ({ id: 'agent-a', workspace: { mode: 'from-scratch', path: '/agent', ...workspace } }) as unknown as Agent

const skill = (source: string, rest: Partial<AgentSkillEntry> = {}): AgentSkillEntry => ({
  name: 'example',
  source,
  skills: [],
  ...rest
})

describe('naming the commit of a Git Source', () => {
  it("uses the daemon's own resolution, for this agent", async () => {
    const plan = { ok: true as const, commit: COMMIT, pinned: false, credentialed: true }
    const resolve = async (_entry: AgentSkillEntry, agentId: string) =>
      agentId === 'agent-a' ? plan : { ok: false as const }
    const deps = inPodSkillDeps(host({ gitSkillRefPlans: () => resolve }), agent(), POD)

    const resolved = await deps.resolve(skill('acme/skills'))

    expect(resolved).toEqual(plan)
  })

  it('names none before the daemon can resolve refs', async () => {
    const deps = inPodSkillDeps(host(), agent(), POD)

    const resolved = await deps.resolve(skill('acme/skills'))

    expect(resolved).toEqual({ ok: false })
  })

  it('lets a pod with a Git runner resolve a Source itself', async () => {
    // A pinned commit is taken as given, so the runner is never used.
    const runner = {} as GitRunner
    const plane = { podGitRunner: (subject: string) => (subject === POD ? runner : undefined) }
    const deps = inPodSkillDeps(host({ k8sPlane: () => plane }), agent(), POD)

    const resolved = await deps.resolveInPod?.(skill('https://git.example.test/acme/skills.git', { ref: COMMIT }))

    expect(resolved).toMatchObject({ ok: true, commit: COMMIT })
  })

  it('names none when the pod is no longer bound', async () => {
    const plane = { podGitRunner: () => undefined }
    const deps = inPodSkillDeps(host({ k8sPlane: () => plane }), agent(), POD)

    const resolved = await deps.resolveInPod?.(skill('https://git.example.test/acme/skills.git', { ref: COMMIT }))

    expect(resolved).toEqual({ ok: false })
  })

  it('leaves the Source to the daemon when no pod can run Git', () => {
    const deps = inPodSkillDeps(host({ k8sPlane: () => ({}) }), agent(), POD)

    expect(deps.resolveInPod).toBeUndefined()
  })
})

describe("a pod's route to the credential proxy", () => {
  const proxy = { skillPlaceholderFor: () => 'placeholder-a', skillTunnelRoutes: () => ['git.example.test:443'] }
  const listener = { port: 8443, token: 'token-a', trustBundle: '/etc/bundle.pem' }

  it("goes through the pod's own listener, with the agent's placeholder", async () => {
    const asked: unknown[] = []
    const codehostRouting = async (...args: unknown[]) => {
      asked.push(args)
      return listener
    }
    const deps = inPodSkillDeps(
      host({ credentialProxy: () => proxy, k8sPlane: () => ({ codehostRouting }) }),
      agent(),
      POD
    )

    const route = await deps.skillProxy?.()

    expect(route).toEqual({
      url: 'http://codehost:token-a@127.0.0.1:8443',
      trustBundle: '/etc/bundle.pem',
      placeholder: 'placeholder-a'
    })
    expect(asked).toEqual([[POD, ['git.example.test:443']]])
  })

  it.each([
    ['the daemon runs no credential proxy', { credentialProxy: () => undefined }],
    [
      'the agent has no skill credential',
      { credentialProxy: () => ({ ...proxy, skillPlaceholderFor: () => undefined }) }
    ],
    ['the pod has no listener', { k8sPlane: () => ({ codehostRouting: async () => undefined }) }]
  ])('is absent when %s', async (_reason, missing) => {
    const working = { credentialProxy: () => proxy, k8sPlane: () => ({ codehostRouting: async () => listener }) }
    const deps = inPodSkillDeps(host({ ...working, ...missing }), agent(), POD)

    const route = await deps.skillProxy?.()

    expect(route).toBeUndefined()
  })
})

describe('cache plans', () => {
  it('are asked for in the name of the agent', async () => {
    const planner = async (request: { agentId: string }, options: { writeBack: boolean }) => ({
      getUrl: `https://cache.example.test/${request.agentId}?writeBack=${options.writeBack}`
    })
    const deps = inPodSkillDeps(host({ skillCachePlan: () => planner }), agent(), POD)

    const plan = await deps.cachePlan?.(skill('acme/skills'), { ok: false }, { writeBack: true })

    expect(plan).toEqual({ getUrl: 'https://cache.example.test/agent-a?writeBack=true' })
  })

  it('are absent without a source cache', () => {
    const deps = inPodSkillDeps(host(), agent(), POD)

    expect(deps.cachePlan).toBeUndefined()
  })
})

describe('a public Source stays on the daemon', () => {
  const gitWorkspace = { mode: 'git-repo', gitRepo: 'https://github.com/Acme/Workspace.git' }
  const additional = (provider: string) => ({ additionalRepos: [{ provider, repoFullName: 'Acme/Extra' }] })
  const otherProvider = { workspaces: () => ({ managedCredentialProvider: () => 'gitlab' as const }) }

  it.each([
    ["it is the agent's workspace repository", gitWorkspace, 'acme/workspace'],
    ["it is one of the agent's additional repositories", additional('github'), 'acme/extra']
  ])('when %s', (_reason, workspace, source) => {
    const deps = inPodSkillDeps(host(), agent(workspace), POD)

    const daemonOnly = deps.daemonOnly?.(skill(source))

    expect(daemonOnly).toBe(true)
  })

  it.each([
    ['the agent was not granted its repository', host(), gitWorkspace, skill('acme/other')],
    ['it names no GitHub repository', host(), gitWorkspace, skill('https://git.example.test/acme/workspace.git')],
    ['it carries a credential of its own', host(), gitWorkspace, skill('acme/workspace', { private: true })],
    ['the workspace is read with another credential', host(otherProvider), gitWorkspace, skill('acme/workspace')],
    ['the additional repository is on another host', host(), additional('gitlab'), skill('acme/extra')]
  ])('but not when %s', (_reason, daemon, workspace, entry) => {
    const deps = inPodSkillDeps(daemon, agent(workspace), POD)

    const daemonOnly = deps.daemonOnly?.(entry)

    expect(daemonOnly).toBe(false)
  })
})
