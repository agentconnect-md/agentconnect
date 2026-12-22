/** A grant on a whole GitLab group (gitlab-com-integration.md §8.3): the account's group membership, the grant routes and the credentials minted under it. */
import { DECISION_PROVIDER_PROFILES, REPO_SELECTOR_V1_FEATURE } from '@agentconnect.md/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeGitlab, type FakeGitlabOptions } from '../fakes/gitlab-api.js'
import { trackedTestClock } from '../fakes/tracked-clock.js'
import { seedAgent, seedDaemon } from '../fixtures/seed.js'
import { GitlabOauthService } from '../../src/gitlab/oauth.service.js'
import { GitlabProvisioner } from '../../src/gitlab/provisioner.js'
import { GitlabAccountService } from '../../src/gitlab/account.service.js'
import { GROUP_ROSTER_MAX_PAGES, GitlabGitcredService } from '../../src/gitlab/gitcred.service.js'
import { AgentId, OrgId } from '../../src/domain/ids.js'
import {
  PgAgentRepo,
  PgAgentRepoAuthorizationRepo,
  PgCodeHostRepositoryRepo,
  PgGitlabAgentAccountRepo,
  PgGitlabConnectionRepo,
  PgGitlabConnectionSecretStore,
  PgGitlabInstanceStateStore,
  PgGitlabOauthStateStore,
  PgGitlabProjectBindingRepo,
  PgGitlabProjectCredentialRepo,
  PgGitlabProjectCredentialSecretStore,
  PgGitlabWebhookSecretStore
} from '../../src/persistence/index.js'
import { PgAgentInstallationAuthorizationRepo } from '../../src/persistence/repositories/agent-installation-auth.repo.js'
import { makeSecretCipher } from '../../src/secrets/cipher.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const AGENT = '22222222-2222-4222-8222-222222222222'
const DAEMON = '33333333-3333-4333-8333-333333333333'
const GRANTS = `${ORG}/agents/${AGENT}/installations`
const ROOT = 900
const SUBGROUP = 901
const APP = 7001n
const NESTED = 7002n
const OUTSIDE = 7003n
const REPORTER = 20
const DEVELOPER = 30
const clock = trackedTestClock()
const cipher = makeSecretCipher({ SECRET_CIPHER: 'none' } as never)

let running: HttpApp | undefined
afterEach(async () => {
  await running?.close()
  running = undefined
})

async function harness(options: FakeGitlabOptions = {}) {
  const fake = new FakeGitlab({
    groups: [
      { id: ROOT, parent_id: null, full_path: 'example-group' },
      { id: SUBGROUP, parent_id: ROOT, full_path: 'example-group/platform' }
    ],
    pathById: {
      [String(APP)]: 'example-group/app',
      [String(NESTED)]: 'example-group/platform/tools/cli',
      // A sibling whose name only starts like the group's.
      [String(OUTSIDE)]: 'example-group-two/app'
    },
    ...options
  })
  const connections = new PgGitlabConnectionRepo(prisma)
  const oauth = new GitlabOauthService({
    cfg: { clientId: 'client-1', clientSecret: 'secret-1', baseUrl: fake.opts.baseUrl },
    connections,
    secrets: new PgGitlabConnectionSecretStore(prisma, cipher),
    states: new PgGitlabOauthStateStore(prisma),
    instanceState: new PgGitlabInstanceStateStore(prisma),
    cipher,
    clock,
    publicCpUrl: 'https://api.example.test',
    api: fake.api
  })
  const accounts = new PgGitlabAgentAccountRepo(prisma)
  const vetoRefreshes: string[] = []
  const accountService = new GitlabAccountService({
    oauth,
    accounts,
    credentials: new PgGitlabProjectCredentialRepo(prisma),
    credentialSecrets: new PgGitlabProjectCredentialSecretStore(prisma, cipher),
    agents: new PgAgentRepo(prisma),
    instanceState: new PgGitlabInstanceStateStore(prisma),
    cipher,
    clock,
    api: fake.api,
    onGroupJoined: async (orgId) => void vetoRefreshes.push(orgId)
  })
  const bindings = new PgGitlabProjectBindingRepo(prisma)
  const provisioner = new GitlabProvisioner({
    oauth,
    bindings,
    accounts: accountService,
    webhookSecrets: new PgGitlabWebhookSecretStore(prisma, cipher),
    catalog: new PgCodeHostRepositoryRepo(prisma),
    instanceState: new PgGitlabInstanceStateStore(prisma),
    clock,
    publicRelayUrl: 'https://relay.example.test',
    desiredWebhookEvents: async () => null,
    syncWorkspacePaths: async () => {},
    api: fake.api
  })
  const a = buildHttpApp(prisma, { PUBLIC_CP_URL: 'https://api.example.test' }, undefined, undefined, {
    gitlab: { oauth, provisioner, accounts: accountService, api: fake.api }
  })
  running = a
  const connection = await connections.upsertOnCallback({
    orgId: DEFAULT_ORG_ID,
    userId: DEFAULT_OWNER_ID,
    gitlabUserId: 4242n,
    gitlabUsername: 'example-admin',
    scopes: ['api'],
    accessExpiresAt: new Date(Date.now() + 3600_000),
    sealedPair: { accessToken: 'at-1', refreshToken: 'rt-1' },
    axisBaseUrl: fake.opts.baseUrl
  })
  await seedAgent(prisma, AGENT, { name: 'group-agent' })
  const installationAuths = new PgAgentInstallationAuthorizationRepo(prisma)
  const gitcred = new GitlabGitcredService({
    bindings,
    accounts,
    credentials: new PgGitlabProjectCredentialRepo(prisma),
    credentialSecrets: new PgGitlabProjectCredentialSecretStore(prisma, cipher),
    repoAuths: new PgAgentRepoAuthorizationRepo(prisma),
    installationAuths,
    clock,
    api: fake.api
  })
  const grant = (groupId = ROOT, access: 'read' | 'write' = 'read') =>
    a.app.inject({
      method: 'POST',
      url: GRANTS,
      payload: { provider: 'gitlab', connectionId: connection.id, groupId: String(groupId), access }
    })
  const agent = async () => (await new PgAgentRepo(prisma).get(OrgId(DEFAULT_ORG_ID), AgentId(AGENT)))!
  const members = (groupId = ROOT) => [...(fake.groupMembers.get(groupId)?.values() ?? [])]
  return {
    fake,
    a,
    accounts,
    accountService,
    bindings,
    connection,
    provisioner,
    gitcred,
    installationAuths,
    vetoRefreshes,
    grant,
    agent,
    members
  }
}

describe('granting a GitLab group to an agent (§8.3)', () => {
  it('joins the agent’s own account to the group and records the grant', async () => {
    const h = await harness()
    const created = await h.grant()
    expect(created.statusCode).toBe(200)
    expect(created.json()).toMatchObject({
      provider: 'gitlab',
      installationId: ROOT,
      accountLogin: 'example-group',
      access: 'read',
      materialize: 'on-demand'
    })
    expect(h.members()).toEqual([REPORTER])
    expect(h.vetoRefreshes).toEqual([DEFAULT_ORG_ID])
    expect((await h.grant()).statusCode).toBe(409)
  })

  it('grants a subgroup through the account of its top-level group', async () => {
    const h = await harness()
    expect((await h.grant(SUBGROUP, 'write')).json()).toMatchObject({ accountLogin: 'example-group/platform' })
    expect(h.members(SUBGROUP)).toEqual([DEVELOPER])
    expect(await h.accounts.byAgentRoot(DEFAULT_ORG_ID, AGENT, BigInt(ROOT))).not.toBeNull()
  })

  it('leaves nothing behind when GitLab refuses the membership', async () => {
    const h = await harness({ refuseGroupMembers: true })
    const refused = await h.grant()
    expect(refused.statusCode).toBe(409)
    expect(refused.json().message).toMatch(/Owner of the group/)
    expect(await h.installationAuths.listForAgent(AgentId(AGENT))).toEqual([])
  })

  it('refuses a group the connection cannot see, a comment tier and a materialization of always', async () => {
    const h = await harness()
    expect((await h.grant(999)).statusCode).toBe(409)
    for (const extra of [{ access: 'comment' }, { materialize: 'always' }]) {
      const res = await h.a.app.inject({
        method: 'POST',
        url: GRANTS,
        payload: { provider: 'gitlab', connectionId: h.connection.id, groupId: String(ROOT), access: 'read', ...extra }
      })
      expect(res.statusCode).toBe(400)
    }
  })

  it('raises the role with the tier, and leaves the group when the grant is revoked', async () => {
    const h = await harness()
    const { id } = (await h.grant()).json()
    const raised = await h.a.app.inject({ method: 'PATCH', url: `${GRANTS}/${id}`, payload: { access: 'write' } })
    expect(raised.json()).toMatchObject({ access: 'write' })
    expect(h.members()).toEqual([DEVELOPER])
    const comment = { method: 'PATCH' as const, url: `${GRANTS}/${id}`, payload: { access: 'comment' } }
    expect((await h.a.app.inject(comment)).statusCode).toBe(400)

    expect((await h.a.app.inject({ method: 'DELETE', url: `${GRANTS}/${id}` })).statusCode).toBe(204)
    await expect.poll(() => h.members()).toEqual([])
    // Nothing else holds the account, so it retires with its last membership.
    await expect.poll(() => h.fake.deletedServiceAccounts.length).toBe(1)
  })

  it('checks a group out by decision once the agent has a selector and a daemon that runs it', async () => {
    const h = await harness()
    const { id } = (await h.grant()).json()
    const move = (materialize: string) =>
      h.a.app.inject({ method: 'PATCH', url: `${GRANTS}/${id}`, payload: { materialize } })
    const create = () =>
      h.a.app.inject({
        method: 'POST',
        url: GRANTS,
        payload: {
          provider: 'gitlab',
          connectionId: h.connection.id,
          groupId: String(SUBGROUP),
          materialize: 'decision'
        }
      })
    for (const refused of [await move('decision'), await create()]) {
      expect(refused.statusCode).toBe(409)
      expect(refused.json()).toMatchObject({ code: 'REPOSITORY_SELECTOR_MISSING' })
    }

    const provider = DECISION_PROVIDER_PROFILES.find((candidate) =>
      candidate.models.some((model) => model.questionTypes.includes('choice'))
    )!
    await seedDaemon(prisma, DAEMON, {
      capabilities: { platforms: [], runtimes: ['claude'], acp: true, features: [REPO_SELECTOR_V1_FEATURE] }
    })
    await prisma.agent.update({
      where: { id: AGENT },
      data: {
        daemonId: DAEMON,
        repositorySelectorProviderId: provider.id,
        repositorySelectorModel: provider.models.find((model) => model.questionTypes.includes('choice'))!.id
      }
    })
    const requests = h.fake.requests.length
    expect((await move('decision')).json()).toMatchObject({ materialize: 'decision', access: 'read' })
    // The checkout choice is this side's alone: GitLab is told nothing.
    expect(h.fake.requests.length).toBe(requests)
    expect((await create()).json()).toMatchObject({
      accountLogin: 'example-group/platform',
      materialize: 'decision'
    })
    expect((await move('on-demand')).json()).toMatchObject({ materialize: 'on-demand' })
  })

  it('sweeps a membership GitLab could not be told to drop', async () => {
    const h = await harness({ failGroupMemberRemoval: true })
    const { id } = (await h.grant()).json()
    await h.a.app.inject({ method: 'DELETE', url: `${GRANTS}/${id}` })
    await h.accountService.sweepGroupMemberships(0)
    expect(h.members()).toEqual([REPORTER])
    h.fake.opts.failGroupMemberRemoval = false
    await h.accountService.sweepGroupMemberships(-60_000)
    expect(h.members()).toEqual([])
  })

  it('gives a narrower grant inside a revoked group its own membership back, retrying until it lands', async () => {
    const h = await harness()
    const { id } = (await h.grant(ROOT, 'write')).json()
    expect((await h.grant(SUBGROUP, 'read')).statusCode).toBe(200)
    const added = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/gitlab/projects`,
      payload: { connectionId: h.connection.id, projectId: String(APP) }
    })
    expect(added.statusCode).toBeLessThan(300)
    const authorized = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/agents/${AGENT}/repos`,
      payload: { provider: 'gitlab', projectId: String(APP), access: 'read' }
    })
    expect(authorized.statusCode).toBeLessThan(300)
    // GitLab refuses a Reporter row beneath the inherited Developer role, so neither grant has one yet.
    expect(h.members(SUBGROUP)).toEqual([])
    expect([...h.fake.members.values()]).toEqual([])

    h.fake.opts.failProjectMemberCreate = true
    expect((await h.a.app.inject({ method: 'DELETE', url: `${GRANTS}/${id}` })).statusCode).toBe(204)
    await expect.poll(() => h.members(SUBGROUP)).toEqual([REPORTER])
    expect(h.members()).toEqual([])
    expect([...h.fake.members.values()]).toEqual([])

    h.fake.opts.failProjectMemberCreate = false
    await expect
      .poll(async () => {
        await h.accountService.sweepGroupMemberships(-60_000)
        return [...h.fake.members.values()]
      })
      .toEqual([REPORTER])
    // The local row goes last, after everything is restored.
    const account = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, AGENT, BigInt(ROOT)))!
    await expect
      .poll(() => h.accounts.groupMembershipsOfAccount(account.id))
      .toMatchObject([{ groupId: BigInt(SUBGROUP) }])
  })

  it('keeps a connection an agent’s group membership depends on', async () => {
    const h = await harness()
    await h.grant()
    const removal = { method: 'DELETE' as const, url: `${ORG}/gitlab/connections/${h.connection.id}` }
    await h.a.app.inject(removal)
    const refused = await h.a.app.inject(removal)
    expect(refused.statusCode).toBe(409)
    expect(refused.json().message).toContain('1 agent group grant')
  })

  it('lists the groups a connection owns', async () => {
    const h = await harness()
    const res = await h.a.app.inject({ method: 'GET', url: `${ORG}/gitlab/connections/${h.connection.id}/groups` })
    expect(res.json()).toEqual({
      groups: [
        { groupId: String(ROOT), path: 'example-group' },
        { groupId: String(SUBGROUP), path: 'example-group/platform' }
      ],
      nextPage: null
    })
    expect(h.fake.requests.at(-1)?.url).toContain('min_access_level=50')
    expect(h.fake.requests.at(-1)?.url).toContain('active=true')
  })
})

describe('credentials under a group grant (§13.1)', () => {
  it('serves any project at or below the group, by path or by id, with no binding', async () => {
    const h = await harness()
    await h.grant(ROOT, 'write')
    const agent = await h.agent()
    const byPath = await h.gitcred.grantForAgent(agent, undefined, undefined, 'example-group/platform/tools/cli')
    expect(byPath).toMatchObject({
      access: 'write',
      externalRepoId: String(NESTED),
      repoFullName: 'example-group/platform/tools/cli'
    })
    expect(await h.gitcred.grantForAgent(agent, APP, 'read')).toMatchObject({ access: 'read' })
    expect(await h.gitcred.grantForBrokerEffect(agent, APP, false)).toMatchObject({ access: 'write' })
    expect(await h.bindings.byProject(DEFAULT_ORG_ID, APP)).toBeNull()
  })

  it('denies a project outside the group, and everything once the grant is gone', async () => {
    const h = await harness()
    const { id } = (await h.grant()).json()
    const agent = await h.agent()
    const denied = { code: 'SCOPE_DENIED' }
    await expect(h.gitcred.grantForAgent(agent, OUTSIDE)).rejects.toMatchObject(denied)
    await expect(h.gitcred.grantForAgent(agent, undefined, undefined, 'example-group-two/app')).rejects.toMatchObject(
      denied
    )
    await expect(h.gitcred.grantForBrokerEffect(agent, OUTSIDE, false)).rejects.toMatchObject(denied)
    await h.installationAuths.remove(id)
    await expect(h.gitcred.grantForAgent(agent, APP)).rejects.toMatchObject(denied)
  })

  it('holds a subgroup grant to that subgroup', async () => {
    const h = await harness()
    await h.grant(SUBGROUP)
    const agent = await h.agent()
    expect(await h.gitcred.grantForAgent(agent, NESTED)).toMatchObject({ access: 'read' })
    await expect(h.gitcred.grantForAgent(agent, APP)).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
  })

  it('keeps an explicit project authorization’s own tier over the group’s', async () => {
    const h = await harness()
    await h.grant(ROOT, 'write')
    const binding = await h.bindings.createWithClaim({
      orgId: DEFAULT_ORG_ID,
      projectId: APP,
      projectPath: 'example-group/app',
      cloneUrl: 'https://gitlab.com/example-group/app.git',
      installerConnectionId: h.connection.id,
      axisBaseUrl: h.fake.opts.baseUrl
    })
    await new PgAgentRepoAuthorizationRepo(prisma).create({
      agentId: AgentId(AGENT),
      provider: 'gitlab',
      repoId: APP,
      repoFullName: 'example-group/app',
      access: 'read'
    })
    await h.provisioner.provision(DEFAULT_ORG_ID, binding.id)
    const agent = await h.agent()
    // The account reaches the project through the group too, so its notes never wake a hook there.
    const account = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, AGENT, BigInt(ROOT)))!
    expect(await h.accounts.vetoUserIdsForBinding(binding.id)).toEqual([account.serviceAccountUserId])
    for (const ask of [[APP], [undefined, undefined, 'example-group/app']] as const) {
      expect(await h.gitcred.grantForAgent(agent, ...(ask as [bigint]))).toMatchObject({ access: 'read' })
    }
    expect(await h.gitcred.grantForAgent(agent, NESTED)).toMatchObject({ access: 'write' })
  })

  it('lists the projects at or below the group for the repository selector', async () => {
    const h = await harness()
    await h.grant()
    const agent = await h.agent()
    const [grant] = await h.installationAuths.listForAgent(AgentId(AGENT))
    const roster = await h.gitcred.groupRoster(agent, grant!)
    expect(roster.complete).toBe(true)
    expect(roster.projects.map((project) => project.path_with_namespace)).toEqual([
      'example-group/app',
      'example-group/platform/tools/cli'
    ])
    const listed = new URL(h.fake.requests.at(-1)!.url)
    expect(Object.fromEntries(listed.searchParams)).toMatchObject({ include_subgroups: 'true', with_shared: 'false' })

    // More projects than the walk reads: the most recently active come back, marked as cut.
    h.fake.opts.pathById = Object.fromEntries(
      Array.from({ length: GROUP_ROSTER_MAX_PAGES * 100 + 1 }, (_, i) => [String(10_000 + i), `example-group/p${i}`])
    )
    const cut = await h.gitcred.groupRoster(agent, grant!)
    expect(cut).toMatchObject({ complete: false })
    expect(cut.projects).toHaveLength(GROUP_ROSTER_MAX_PAGES * 100)

    h.fake.opts.groups = []
    expect(await h.gitcred.groupRoster(agent, grant!)).toEqual({ projects: [], complete: true })
  })

  it('follows a renamed group and refreshes the stored path', async () => {
    const h = await harness()
    await h.grant()
    h.fake.opts.groups = [{ id: ROOT, parent_id: null, full_path: 'renamed-group' }]
    h.fake.opts.pathById = { [String(APP)]: 'renamed-group/app' }
    expect(await h.gitcred.grantForAgent(await h.agent(), APP)).toMatchObject({ repoFullName: 'renamed-group/app' })
    expect(await h.installationAuths.listForAgent(AgentId(AGENT))).toMatchObject([{ accountLogin: 'renamed-group' }])
  })
})
