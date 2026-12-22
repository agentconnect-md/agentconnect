/**
 * `AgentSpecAssembler` — the one place specs are assembled: `assemble` fetches
 * secrets from the store seam, `project` trusts the caller's snapshot (the
 * agent-move fingerprint path), and the instance-owned icon bases reach the spec.
 */
import { describe, it, expect } from 'vitest'
import { AgentSpec, GITLAB_DEFAULT_BASE_URL, type AgentAdditionalRepo } from '@agentconnect.md/protocol'
import { AgentSpecAssembler, giteaHost, gitlabHost } from './agentSpecAssembler.js'
import type {
  AgentInstallationAuthorizationRepo,
  AgentRepoAuthorizationRepo,
  AgentRecord,
  AgentSecretStore,
  GitAgentWorkspace,
  GithubAppRecord,
  HookRepo
} from '../persistence/ports.js'
import { AgentId, OrgId } from '../domain/ids.js'

const SELF_MANAGED = 'https://gitlab.example.test'

/** The two credentialed halves of the one `git` arm (git-workspace-model.md §2). */
const GITHUB_WORKSPACE = {
  mode: 'git',
  gitRepo: 'https://github.com/acme/primary-service',
  credential: { provider: 'github', installationId: 'installation-id', access: 'write' }
} satisfies GitAgentWorkspace
const GITLAB_WORKSPACE = {
  mode: 'git',
  gitRepo: 'https://gitlab.example.test/example-group/example-project',
  credential: { provider: 'gitlab', access: 'write' }
} satisfies GitAgentWorkspace

const AGENT: AgentRecord = {
  id: AgentId('77777777-7777-4777-8777-777777777777'),
  orgId: OrgId('org'),
  name: 'deploy-bot',
  displayName: 'Deploy Bot',
  builtin: false,
  icon: null,
  description: null,
  runtime: 'claude-acp',
  model: null,
  reasoningEffort: null,
  outputMode: null,
  showFooter: true,
  showStatusBar: false,
  fastMode: null,
  permissionMode: null,
  chatActions: 'talk',
  pause: null,
  env: {},
  mcpServers: [],
  skills: [],
  managedSkills: [],
  memory: null,
  status: 'active',
  placementKind: 'daemon',
  placementChangedAt: new Date(0),
  daemonId: null,
  setId: null,
  workspace: { mode: 'scratch' },
  capabilities: [],
  createdAt: new Date('2026-01-01T00:00:00Z'),
  createdBy: null,
  createdByUserId: null,
  visibility: 'org',
  sharedWith: [],
  chatAccess: 'conversation',
  chatOnly: [],
  orgAccess: 'edit',
  callPolicy: 'all',
  allowedCallerAgentIds: [],
  outboundPolicy: 'all',
  allowedTargetAgentIds: [],
  introduceOnJoin: false,
  autoPublishKnowledge: false,
  knowledgeScope: 'all',
  knowledgeEntryIds: [],
  newConversationMode: null,
  execution: 'host',
  lastModifiedAt: new Date('2026-01-01T00:00:00Z'),
  lastModifiedBy: null,
  configRevision: 0n
}

function storeWith(values: Record<string, Record<string, string>>): AgentSecretStore {
  return {
    get: async (_orgId, agentId) => values[agentId] ?? {},
    merge: async () => {},
    keys: async () => new Map(),
    live: async () => [],
    liveInfo: async () => new Map()
  }
}

const unused = () => Promise.reject(new Error('not used by this test'))

/** Only `listForAgent` participates in the projection; the writers stay inert. */
function repoAuthWith(
  rows: Array<[fullName: string, repoId: bigint, materialize?: 'always' | 'on-demand', stale?: boolean]>
): AgentRepoAuthorizationRepo {
  return {
    listForAgent: async (agentId) =>
      rows.map(([repoFullName, repoId, materialize, stale], index) => ({
        id: `auth-${index}`,
        agentId,
        provider: 'github' as const,
        repoId,
        repoFullName,
        access: 'read' as const,
        materialize: materialize ?? ('always' as const),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        createdBy: null,
        attestedByUserId: null,
        stale: stale ? { since: new Date('2026-02-01T00:00:00Z'), reason: 'access_lost' as const } : null
      })),
    create: unused,
    listForRepository: unused,
    get: unused,
    updateAccess: unused,
    raiseAttested: unused,
    updateMaterialize: unused,
    updateFullName: unused,
    remove: unused,
    removeWithReviewProjectionCleanup: unused,
    claimDueForReattestation: unused,
    recordAttestation: unused,
    requeueUnreachable: unused
  }
}

/** The assembler's optional dependencies are positional; only the allowlist matters here. */
function assemblerWith(agentRepoAuth: AgentRepoAuthorizationRepo): AgentSpecAssembler {
  return new AgentSpecAssembler(storeWith({}), {}, undefined, undefined, undefined, undefined, undefined, agentRepoAuth)
}

describe('AgentSpecAssembler', () => {
  it('assemble fetches the agent secrets from the store seam onto the spec', async () => {
    const specs = new AgentSpecAssembler(storeWith({ [AGENT.id]: { API_KEY: 'sk-1' } }))
    const spec = await specs.assemble(AGENT)
    expect(spec).toMatchObject({ agentId: AGENT.id, secrets: { API_KEY: 'sk-1' } })
  })

  it('ships meetings only with the switch on, the setting on and a location, else null (meeting-notetaker.md §8.1)', async () => {
    const meetings = { enabled: true, location: { kind: 'daemon' as const }, notes: true }
    const withMeetings = { ...AGENT, meetings }
    const off = new AgentSpecAssembler(storeWith({}))
    expect((await off.assemble(AGENT)).meetings).toBeNull()
    expect((await off.assemble(withMeetings)).meetings).toBeNull()
    const on = (agent: AgentRecord) =>
      new AgentSpecAssembler(
        storeWith({}),
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true
      ).assemble(agent)
    expect((await on(AGENT)).meetings).toBeNull()
    expect((await on({ ...withMeetings, meetings: { ...meetings, location: null } })).meetings).toBeNull()
    const spec = await on(withMeetings)
    expect(spec.meetings).toEqual({ location: { kind: 'daemon' }, displayName: 'Deploy Bot', notes: true })
    expect(AgentSpec.parse(spec).meetings).toEqual(spec.meetings)
  })

  it('ships live secrets beside the environment, and an empty list so a removal replicates', async () => {
    const store = storeWith({ [AGENT.id]: { API_KEY: 'sk-1' } })
    expect((await new AgentSpecAssembler(store).assemble(AGENT)).liveSecrets).toEqual([])
    const live = { name: 'GRAFANA_TOKEN', value: 'gt-1', description: 'Grafana' }
    const spec = await new AgentSpecAssembler({ ...store, live: async () => [live] }).assemble(AGENT)
    expect(spec.liveSecrets).toEqual([live])
    // Never in the child's environment.
    expect(spec.secrets).toEqual({ API_KEY: 'sk-1' })
    expect(spec.env ?? {}).not.toHaveProperty('GRAFANA_TOKEN')
  })

  it('assembleAll assembles one spec per agent (each with ITS OWN secrets)', async () => {
    const other = { ...AGENT, id: AgentId('88888888-8888-4888-8888-888888888888'), name: 'other' }
    const specs = new AgentSpecAssembler(storeWith({ [AGENT.id]: { A: '1' }, [other.id]: { B: '2' } }))
    const [a, b] = await specs.assembleAll([AGENT, other])
    expect(a!.secrets).toEqual({ A: '1' })
    expect(b!.secrets).toEqual({ B: '2' })
  })

  it('assembleAll quarantines only unsafe historical clone targets', async () => {
    const unsafe = {
      ...AGENT,
      id: AgentId('88888888-8888-4888-8888-888888888888'),
      name: 'unsafe',
      workspace: { mode: 'git' as const, gitRepo: 'file:///var/lib/agentconnect/other-workspace' }
    }
    const quarantined: string[] = []
    const specs = new AgentSpecAssembler(storeWith({}))

    const assembled = await specs.assembleAll([AGENT, unsafe], (agent) => quarantined.push(agent.id))

    expect(assembled.map((spec) => spec.agentId)).toEqual([AGENT.id])
    expect(quarantined).toEqual([unsafe.id])
  })

  it('project trusts the caller-snapshotted secrets (never re-fetches)', async () => {
    let reads = 0
    const store = storeWith({ [AGENT.id]: { LIVE: 'now' } })
    const counting: AgentSecretStore = {
      ...store,
      get: async (_orgId, id) => {
        reads += 1
        return store.get(_orgId, id)
      }
    }
    const specs = new AgentSpecAssembler(counting)
    const pinned = await specs.secretsOf(AGENT) // the move snapshot's one read
    expect(reads).toBe(1)
    expect(specs.project(AGENT, pinned, []).secrets).toEqual({ LIVE: 'now' })
    expect(reads).toBe(1) // project() added none
  })

  it('always ships the execution strategy, and never the retired runInSandbox boolean (#2463)', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    const vm = specs.project({ ...AGENT, execution: 'microsandbox' }, {}, [])
    expect(vm.execution).toBe('microsandbox')
    expect(specs.project(AGENT, {}, []).execution).toBe('host')
    expect('runInSandbox' in vm).toBe(false)
  })

  it('always ships who the agent answers in chat, so a return to conversation replicates (§14.11)', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    expect(AgentSpec.parse(specs.project(AGENT, {}, [])).chatAccess).toBe('conversation')
    expect(AgentSpec.parse(specs.project({ ...AGENT, chatAccess: 'restricted' }, {}, [])).chatAccess).toBe('restricted')
  })

  it('ships the onboarding record only once one is written (assistant-mode.md §5.15)', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    const assistantOnboarding = {
      enabledByUserId: 'usr_1',
      enabledAt: '2026-10-17T09:30:00.000Z',
      hints: { organization: 'Example Org' }
    }
    const recorded = specs.project({ ...AGENT, assistantOnboarding }, {}, [])
    expect(AgentSpec.parse(recorded).assistantOnboarding).toEqual(assistantOnboarding)
    expect('assistantOnboarding' in specs.project(AGENT, {}, [])).toBe(false)
  })

  it('ships the repository selector’s evaluator, or null so a cleared one replicates', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    const repositorySelector = { providerId: 'typesafe', model: 'jev-latest' }
    expect(specs.project({ ...AGENT, repositorySelector }, {}, []).repositorySelector).toEqual(repositorySelector)
    const none = specs.project(AGENT, {}, [])
    expect(none).toHaveProperty('repositorySelector', null)
    expect(AgentSpec.parse(none).repositorySelector).toBeNull()
  })

  it('redacts legacy URL secrets before projecting an anonymous workspace onto the daemon wire', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    const spec = specs.project(
      {
        ...AGENT,
        workspace: {
          mode: 'git',
          gitRepo: 'https://legacy-user:legacy-password@github.com/acme/legacy.git?token=query-secret#fragment'
        }
      },
      {},
      []
    )

    // No credential ⇒ nobody vouches, and the wire arm says so by omitting the key.
    expect(spec.workspace).toMatchObject({
      mode: 'git',
      gitRepo: 'https://github.com/acme/legacy.git'
    })
    expect(spec.workspace).not.toHaveProperty('credential')
    expect(JSON.stringify(spec.workspace)).not.toContain('legacy-password')
    expect(JSON.stringify(spec.workspace)).not.toContain('query-secret')
  })

  it('binds an App-vouched workspace to its canonical GitHub repository, credentials off the wire', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    const spec = specs.project(
      {
        ...AGENT,
        workspace: {
          mode: 'git',
          gitRepo: 'https://legacy-user:legacy-password@other-host.example/acme/legacy.git?token=query-secret',
          credential: { provider: 'github', installationId: 'installation-id', access: 'write' }
        }
      },
      {},
      []
    )

    expect(spec.workspace).toMatchObject({
      mode: 'git',
      gitRepo: 'https://github.com/acme/legacy.git',
      credential: { provider: 'github' }
    })
    // Minting re-resolves the installation by owner and the CP clamps the tier, so
    // neither the provenance hint nor the access ceiling may ride the frame.
    expect(JSON.stringify(spec.workspace)).not.toContain('installation-id')
    expect(JSON.stringify(spec.workspace)).not.toContain('write')
    expect(JSON.stringify(spec.workspace)).not.toContain('legacy-password')
    expect(JSON.stringify(spec.workspace)).not.toContain('query-secret')
    expect(JSON.stringify(spec.workspace)).not.toContain('other-host.example')
  })

  it('projects a gitlab-vouched workspace with the rename-stable project id', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    const spec = specs.project(
      {
        ...AGENT,
        workspace: {
          mode: 'git',
          gitRepo: 'https://gitlab.example.test/example-group/example-project.git',
          credential: { provider: 'gitlab', access: 'write' }
        },
        workspaceRepoId: 4455667n
      },
      {},
      []
    )

    expect(spec.workspace).toMatchObject({
      mode: 'git',
      gitRepo: 'https://gitlab.example.test/example-group/example-project.git',
      credential: { provider: 'gitlab', projectId: '4455667' }
    })
  })

  it('refuses to project an unsafe historical clone transport', () => {
    const specs = new AgentSpecAssembler(storeWith({}))
    expect(() =>
      specs.project(
        { ...AGENT, workspace: { mode: 'git', gitRepo: 'file:///var/lib/agentconnect/other-workspace' } },
        {},
        []
      )
    ).toThrow('git clone url must use https or ssh')
  })

  it('projects the agent’s authorized repositories onto a scratch workspace, sorted by full name', async () => {
    const specs = assemblerWith(
      repoAuthWith([
        ['example-co/shared-library', 815n, 'on-demand'],
        ['acme/infra', 4711n]
      ])
    )

    const spec = await specs.assemble(AGENT)

    // Each entry carries its own `materialize` (decision 13), the wire spelling untouched.
    expect(spec.workspace).toMatchObject({
      mode: 'scratch',
      additionalRepos: [
        { repoFullName: 'acme/infra', repoId: '4711', provider: 'github', materialize: 'always' },
        { repoFullName: 'example-co/shared-library', repoId: '815', provider: 'github', materialize: 'on-demand' }
      ]
    })
  })

  it('projects the same list onto a git workspace', async () => {
    const specs = assemblerWith(repoAuthWith([['example-co/shared-library', 815n]]))

    const spec = await specs.assemble({
      ...AGENT,
      workspace: { mode: 'git', gitRepo: 'https://github.com/acme/primary-service' }
    })

    expect(spec.workspace).toMatchObject({
      mode: 'git',
      additionalRepos: [{ repoFullName: 'example-co/shared-library', repoId: '815' }]
    })
  })

  it('leaves a stale grant out of the projection so it is neither cloned nor offered to the selector', async () => {
    const specs = assemblerWith(
      repoAuthWith([
        ['example-co/shared-library', 815n],
        ['example-co/lost-access', 816n, 'always', true]
      ])
    )

    const spec = await specs.assemble(AGENT)

    expect(spec.workspace?.additionalRepos).toEqual([
      { repoFullName: 'example-co/shared-library', repoId: '815', provider: 'github', materialize: 'always' }
    ])
  })

  it('projects an empty list for an agent with no grants, and with no allowlist dependency at all', async () => {
    expect((await assemblerWith(repoAuthWith([])).assemble(AGENT)).workspace).toMatchObject({ additionalRepos: [] })
    expect((await new AgentSpecAssembler(storeWith({})).assemble(AGENT)).workspace).toMatchObject({
      additionalRepos: []
    })
  })

  it('project trusts the caller-snapshotted allowlist (the move bundle pins it)', () => {
    const specs = assemblerWith(repoAuthWith([['acme/infra', 4711n]]))
    const pinned = [
      { repoFullName: 'example-co/shared-library', repoId: '815', provider: 'github', materialize: 'always' as const }
    ]

    const spec = specs.project(AGENT, {}, [], [], undefined, pinned)

    expect(spec.workspace).toMatchObject({ additionalRepos: pinned })
  })

  it('projects installation grants beside the allowlist on both modes, sorted, never expanded into it', async () => {
    const installations: Pick<AgentInstallationAuthorizationRepo, 'listForAgent'> = {
      listForAgent: async (agentId) =>
        (
          [
            ['example-org', 'write', 'decision'],
            ['acme', 'read', 'on-demand']
          ] as const
        ).map(([accountLogin, access, materialize], index) => ({
          id: `grant-${index}`,
          agentId,
          provider: 'github' as const,
          installationId: BigInt(12345 + index),
          accountLogin,
          access,
          materialize,
          createdAt: new Date(0),
          createdBy: null
        }))
    }
    const specs = new AgentSpecAssembler(
      storeWith({}),
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      repoAuthWith([['acme/infra', 4711n]]),
      undefined,
      undefined,
      undefined,
      undefined,
      installations
    )

    for (const workspace of [AGENT.workspace, GITHUB_WORKSPACE]) {
      const spec = await specs.assemble({ ...AGENT, workspace })
      expect(spec.workspace?.additionalRepos).toEqual([
        { repoFullName: 'acme/infra', repoId: '4711', provider: 'github', materialize: 'always' }
      ])
      expect(spec.workspace?.additionalInstallations).toEqual([
        { provider: 'github', accountLogin: 'acme', access: 'read', materialize: 'on-demand' },
        { provider: 'github', accountLogin: 'example-org', access: 'write', materialize: 'decision' }
      ])
    }
    expect(await specs.workspaceGrantsOf(AGENT)).toMatchObject({
      additionalRepos: [{ repoFullName: 'acme/infra' }],
      additionalInstallations: [{ accountLogin: 'acme' }, { accountLogin: 'example-org' }]
    })
    // No grant dependency at all still ships the empty list, as `additionalRepos` does.
    expect((await assemblerWith(repoAuthWith([])).assemble(AGENT)).workspace).toMatchObject({
      additionalInstallations: []
    })
  })

  it('project trusts caller-snapshotted installation grants (the move bundle pins them)', () => {
    const pinned = [
      { provider: 'github', accountLogin: 'example-org', access: 'comment', materialize: 'on-demand' } as const
    ]

    const spec = new AgentSpecAssembler(storeWith({})).project(
      AGENT,
      {},
      [],
      [],
      undefined,
      [],
      false,
      false,
      undefined,
      [...pinned]
    )

    expect(spec.workspace).toMatchObject({ additionalRepos: [], additionalInstallations: pinned })
  })

  it('derives the §24.4 host from each consumer in turn, and from none', () => {
    const gitlabRepo: AgentAdditionalRepo[] = [
      { repoFullName: 'example-group/example-project', repoId: '4455667', provider: 'gitlab', materialize: 'always' }
    ]
    const githubRepo: AgentAdditionalRepo[] = [
      { repoFullName: 'example-co/shared-library', repoId: '815', provider: 'github', materialize: 'always' }
    ]

    // The workspace consumer is the credential OR an anonymous checkout on the
    // managed host itself — the daemon widens its clone-origin allowlist from
    // this field, and a public project on the deployment's own instance needs that.
    expect(gitlabHost(SELF_MANAGED, GITLAB_WORKSPACE, [], false)).toBe(SELF_MANAGED)
    expect(gitlabHost(SELF_MANAGED, { mode: 'scratch' }, gitlabRepo, false)).toBe(SELF_MANAGED)
    expect(gitlabHost(SELF_MANAGED, GITHUB_WORKSPACE, [], true)).toBe(SELF_MANAGED)
    expect(gitlabHost(SELF_MANAGED, GITHUB_WORKSPACE, githubRepo, false)).toBeUndefined()
    // A group grant is a consumer as a repository row is.
    expect(gitlabHost(SELF_MANAGED, { mode: 'scratch' }, [{ provider: 'gitlab' }], false)).toBe(SELF_MANAGED)
    expect(gitlabHost(SELF_MANAGED, { ...GITLAB_WORKSPACE, credential: undefined }, [], false)).toBe(SELF_MANAGED)
    // The axis has one value whether or not it is the default; only an UNCONFIGURED
    // deployment carries nothing, because then no consumer can exist.
    expect(gitlabHost(GITLAB_DEFAULT_BASE_URL, GITLAB_WORKSPACE, [], false)).toBe(GITLAB_DEFAULT_BASE_URL)
    expect(gitlabHost(undefined, GITLAB_WORKSPACE, gitlabRepo, true)).toBeUndefined()
    // A credentialed GitLab skill Source is a consumer too, so a prefixed instance reaches a skills-only agent.
    const gitlabSkill = [{ credential: { provider: 'gitlab' as const, projectId: '4455667' } }]
    expect(gitlabHost(SELF_MANAGED, { mode: 'scratch' }, [], false, gitlabSkill)).toBe(SELF_MANAGED)
    expect(gitlabHost(SELF_MANAGED, { mode: 'scratch' }, [], false, [{}])).toBeUndefined()
    // Each host axis answers only its own provider's credentialed Sources.
    const giteaSkill = [{ credential: { provider: 'gitea' as const, repoId: '556677' } }]
    expect(giteaHost(SELF_MANAGED, { mode: 'scratch' }, [], false, giteaSkill)).toBe(SELF_MANAGED)
    expect(giteaHost(SELF_MANAGED, { mode: 'scratch' }, [], false, gitlabSkill)).toBeUndefined()
    expect(gitlabHost(SELF_MANAGED, { mode: 'scratch' }, [], false, giteaSkill)).toBeUndefined()
  })

  it('projects the host only for a spec with a GitLab consumer', async () => {
    const hooks = { listForAgent: async () => [] } as unknown as HookRepo
    const configured = (host?: string) =>
      new AgentSpecAssembler(
        storeWith({}),
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        repoAuthWith([]),
        host,
        hooks
      )
    const gitlabAgent = { ...AGENT, workspace: GITLAB_WORKSPACE, workspaceRepoId: 4455667n }
    expect((await configured(SELF_MANAGED).assemble(gitlabAgent)).gitlabHost).toBe(SELF_MANAGED)
    expect((await configured(SELF_MANAGED).assemble(AGENT)).gitlabHost).toBeUndefined()
    expect((await configured().assemble(gitlabAgent)).gitlabHost).toBeUndefined()
  })

  it('applies the instance-owned icon bases to the spec iconUrl', async () => {
    const withIcon = { ...AGENT, icon: { kind: 'glyph', glyph: 'rocket', color: 'blue' } as AgentRecord['icon'] }
    const specs = new AgentSpecAssembler(storeWith({}), { cp: 'https://cp.example.com' })
    const spec = await specs.assemble(withIcon)
    expect(spec.iconUrl).toContain('https://cp.example.com')
  })

  it('projects the routings the agent hosts, and omits the field without a routing source', async () => {
    const decisionId = '44444444-4444-4444-8444-444444444444'
    const definition = {
      id: decisionId,
      orgId: AGENT.orgId,
      name: 'Kind',
      providerId: 'typesafe',
      model: 'jev-1.13.0',
      question: { type: 'boolean' as const, instructions: 'Is this a bug?', criteria: { true: 'Yes', false: 'No' } }
    }
    const config = {
      enabled: true,
      decisionId,
      rules: [],
      otherwise: { type: 'default_agent' as const }
    }
    const routing = {
      id: '55555555-5555-4555-8555-555555555555',
      orgId: AGENT.orgId,
      provider: 'github' as const,
      repoId: 42n,
      repoFullName: 'example-org/example-repo',
      family: 'issues' as const,
      enabled: true,
      decisionId,
      config,
      needsReview: false,
      evaluationAgentId: AGENT.id,
      definition,
      updatedAt: new Date(0)
    }
    const member = { id: 'hook-1', agentId: AGENT.id, kind: 'github', enabled: true, repoId: 42n, family: 'issues' }
    const hosting = (hosted: (typeof routing)[]) =>
      new AgentSpecAssembler(
        storeWith({}),
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        repoAuthWith([]),
        undefined,
        undefined,
        undefined,
        {
          routings: { listForHost: async () => hosted },
          hooks: { listForOrgKind: async () => [member] } as unknown as HookRepo
        }
      )
    expect((await hosting([routing]).assemble(AGENT)).hookRoutings).toEqual([
      {
        routingId: routing.id,
        provider: 'github',
        repoId: '42',
        repoFullName: 'example-org/example-repo',
        family: 'issues',
        config,
        definition,
        members: [{ agentId: AGENT.id, hookId: 'hook-1' }]
      }
    ])
    // Nothing hosted still ships [], so losing the last routing replicates; the daemon digests it as absent.
    expect((await hosting([]).assemble(AGENT)).hookRoutings).toEqual([])
    expect(await new AgentSpecAssembler(storeWith({})).assemble(AGENT)).not.toHaveProperty('hookRoutings')
  })

  describe('gitCommitIdentity', () => {
    const APP: GithubAppRecord = {
      id: 'app-row-1',
      orgId: AGENT.orgId,
      agentId: AGENT.id,
      appId: 9001n,
      slug: 'ops-agent-example',
      clientId: null,
      botUserId: 4242n,
      createdAt: new Date(0)
    }
    /** The assembler's optional dependencies are positional; only the App repo matters here. */
    const withApps = (rows: Record<string, GithubAppRecord>) =>
      new AgentSpecAssembler(
        storeWith({}),
        {},
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { get: async (orgId, id) => (rows[id]?.orgId === orgId ? rows[id]! : null) }
      )

    it("ships the agent's own App bot identity when it works through an organization App", async () => {
      const spec = await withApps({ [APP.id]: APP }).assemble({ ...AGENT, githubAppId: APP.id })
      expect(spec.gitCommitIdentity).toEqual({
        name: 'ops-agent-example[bot]',
        email: '4242+ops-agent-example[bot]@users.noreply.github.com'
      })
      expect(AgentSpec.parse(spec).gitCommitIdentity).toEqual(spec.gitCommitIdentity)
    })

    it('omits it on the built-in App, so the daemon falls back to its registered identity', async () => {
      expect(await withApps({ [APP.id]: APP }).assemble(AGENT)).not.toHaveProperty('gitCommitIdentity')
      expect(await withApps({ [APP.id]: APP }).assemble({ ...AGENT, githubAppId: null })).not.toHaveProperty(
        'gitCommitIdentity'
      )
    })

    it("omits it when the App's bot user id is unknown, rather than guess an address", async () => {
      const unknown = { ...APP, botUserId: null }
      expect(await withApps({ [APP.id]: unknown }).assemble({ ...AGENT, githubAppId: APP.id })).not.toHaveProperty(
        'gitCommitIdentity'
      )
    })
  })
})
