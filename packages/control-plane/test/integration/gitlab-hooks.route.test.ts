/**
 * gitlab-kind hooks (gitlab-com-integration.md M3 CP half): the create/update/
 * delete routes fenced on a managed binding (§8.3), rule compile + the §17.3
 * feature-gated broadcast (§11.3), the managed-webhook converge kick and its
 * inverse (§11.1), and rc/codehost-membership-authz resolution (§12.2).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prisma } from '../setup.db.js'
import { DEFAULT_ORG_ID, DEFAULT_OWNER_ID } from '../../prisma/seed.js'
import { seedDaemon, seedAgent, defaultAgentName } from '../fixtures/seed.js'
import { buildHttpApp, type HttpApp } from '../fakes/build-http.js'
import { FakeGitlab, type FakeGitlabOptions } from '../fakes/gitlab-api.js'
import { GitlabOauthService } from '../../src/gitlab/oauth.service.js'
import { GitlabProvisioner } from '../../src/gitlab/provisioner.js'
import { GitlabAccountService } from '../../src/gitlab/account.service.js'
import { GitlabGitcredService } from '../../src/gitlab/gitcred.service.js'
import { GitCredDeniedError } from '../../src/github/service.js'
import { CodeHostNoteProjectionService } from '../../src/codehost/note-projection.service.js'
import { gitlabAgentAccountUsername } from '../../src/gitlab/api.js'
import { GitlabMembershipAuthzService } from '../../src/gitlab/membership-authz.service.js'
import { unionGitlabWebhookEvents } from '../../src/gitlab/webhook-events.js'
import {
  PgAgentInstallationAuthorizationRepo,
  PgAgentRepo,
  PgAgentRepoAuthorizationRepo,
  PgCodeHostRepositoryRepo,
  PgCodeHostRunProjectionRepo,
  PgGitlabAgentAccountRepo,
  PgGitlabConnectionRepo,
  PgGitlabConnectionSecretStore,
  PgGitlabInstanceStateStore,
  PgGitlabOauthStateStore,
  PgGitlabProjectBindingRepo,
  PgGitlabProjectCredentialRepo,
  PgGitlabProjectCredentialSecretStore,
  PgGitlabWebhookSecretStore,
  PgHookRepo,
  PgCodeHostTrustedActorRepo
} from '../../src/persistence/index.js'
import { makeSecretCipher } from '../../src/secrets/cipher.js'
import { trackedTestClock } from '../fakes/tracked-clock.js'
import { AgentId, HookId, OrgId } from '../../src/domain/ids.js'
import {
  CODEHOST_NOTE_PROJECTION_V1_FEATURE,
  GITLAB_COM_V1_FEATURE,
  GITLAB_DEFAULT_BASE_URL,
  GITLAB_INSTANCE_V1_FEATURE,
  type CodeHostNoteDesired,
  type CodeHostNoteState,
  type RcHookAssign
} from '@agentconnect.md/protocol'
import type { AgentDelivery } from '../../src/orchestrator/agentDelivery.js'
import type { RelayChannel } from '../../src/ws/relay-registry.js'

const ORG = `/api/v1/orgs/${DEFAULT_ORG_ID}`
const PROJECT = 4455667n
const RELAY_URL = 'https://relay.example.test'
// Real-time clock whose pending timers die with the test — see fakes/tracked-clock.ts.
const clock = trackedTestClock()
const cipher = makeSecretCipher({ SECRET_CIPHER: 'none' } as never)

let running: HttpApp | undefined
let settleConvergence: (() => Promise<void>) | undefined
afterEach(async () => {
  // Own the routes' fire-and-forget convergence: a run outliving its test writes into the next one's swept database.
  await settleConvergence?.()
  settleConvergence = undefined
  await running?.close()
  running = undefined
})

async function harness(options: FakeGitlabOptions = {}, agentDelivery?: AgentDelivery) {
  const fake = new FakeGitlab(options)
  const hookRepo = new PgHookRepo(prisma)
  const bindings = new PgGitlabProjectBindingRepo(prisma)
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
  const accountService = new GitlabAccountService({
    oauth,
    accounts,
    credentials: new PgGitlabProjectCredentialRepo(prisma),
    credentialSecrets: new PgGitlabProjectCredentialSecretStore(prisma, cipher),
    agents: new PgAgentRepo(prisma),
    instanceState: new PgGitlabInstanceStateStore(prisma),
    cipher,
    clock,
    api: fake.api
  })
  const provisioner = new GitlabProvisioner({
    oauth,
    bindings,
    accounts: accountService,
    webhookSecrets: new PgGitlabWebhookSecretStore(prisma, cipher),
    catalog: new PgCodeHostRepositoryRepo(prisma),
    instanceState: new PgGitlabInstanceStateStore(prisma),
    clock,
    publicRelayUrl: RELAY_URL,
    // The production union + rebroadcast (container wiring): the enabled
    // gitlab hook set, recompiled through the app's HookService after runs.
    desiredWebhookEvents: async (orgId, projectId) =>
      unionGitlabWebhookEvents(await hookRepo.listForOrgKind(OrgId(orgId), 'gitlab'), projectId),
    onConverged: (orgId, projectId) => {
      const app = running
      if (!app) return
      // Tracked like convergeProject below: this rebroadcast queries and sends AFTER the
      // converge resolves, so leaving it untracked lets `settled()` return while it runs
      // and afterEach closes the pool under it.
      const run = hookRepo.listForOrgKind(OrgId(orgId), 'gitlab').then(async (rows) => {
        for (const row of rows) if (row.repoId === projectId) await app.deps.hooks.broadcast(row)
      })
      inFlightConvergence.add(run)
      void run.finally(() => inFlightConvergence.delete(run))
    },
    api: fake.api
  })
  // Hook writes kick §11.1 convergence fire-and-forget, and that run provisions accounts and re-writes project
  // facts — so a test asserting on either has to outwait the run instead of racing it.
  const inFlightConvergence = new Set<Promise<void>>()
  const convergeProject = provisioner.convergeProject.bind(provisioner)
  provisioner.convergeProject = (orgId: string, projectId: bigint): Promise<void> => {
    const run = convergeProject(orgId, projectId)
    inFlightConvergence.add(run)
    return run.finally(() => inFlightConvergence.delete(run))
  }
  const settled = async (): Promise<void> => {
    while (inFlightConvergence.size > 0) {
      await Promise.allSettled([...inFlightConvergence])
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
  }
  settleConvergence = settled
  const gitcred = new GitlabGitcredService({
    bindings,
    accounts,
    credentials: new PgGitlabProjectCredentialRepo(prisma),
    credentialSecrets: new PgGitlabProjectCredentialSecretStore(prisma, cipher),
    repoAuths: new PgAgentRepoAuthorizationRepo(prisma),
    installationAuths: new PgAgentInstallationAuthorizationRepo(prisma),
    clock,
    api: fake.api
  })
  running = buildHttpApp(
    prisma,
    { PUBLIC_CP_URL: 'https://api.example.test', PUBLIC_RELAY_URL: RELAY_URL },
    undefined,
    undefined,
    {
      gitlab: { oauth, provisioner, accounts: accountService, api: fake.api, groupGrants: gitcred },
      ...(agentDelivery ? { agentDelivery } : {})
    }
  )
  // A live relay row so the ingress gate passes.
  await prisma.relay.create({
    data: {
      id: randomUUID(),
      name: `relay-${randomUUID().slice(0, 8)}`,
      daemonUrl: 'wss://relay-0',
      lastSeenAt: new Date()
    }
  })
  // A ready managed binding for the fake's default project.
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
  const binding = await bindings.createWithClaim({
    orgId: DEFAULT_ORG_ID,
    projectId: PROJECT,
    projectPath: 'example-group/example-project',
    installerConnectionId: connection.id,
    axisBaseUrl: fake.opts.baseUrl
  })
  expect(await provisioner.provision(DEFAULT_ORG_ID, binding.id)).toEqual({ state: 'ready' })
  const daemonId = randomUUID()
  await seedDaemon(prisma, daemonId)
  const agentId = randomUUID()
  await seedAgent(prisma, agentId, { daemonId })
  // A second agent, so a test needing two hooks on one project clears the per-agent fence.
  const secondAgentId = randomUUID()
  await seedAgent(prisma, secondAgentId, { daemonId })
  // §8.3: a trigger never creates a grant, so the agent must already hold the
  // project. Written straight to the row, not through the authorize route, so the
  // account these tests watch the hook write provision is still absent. Only the
  // first agent holds one by default — a grant is an authorization, so granting an
  // agent no test needs would make it a consumer convergence has to serve.
  const authorize = (id: string, projectId = PROJECT, path = 'example-group/example-project') =>
    prisma.agentRepoAuthorization.create({
      data: { agentId: id, provider: 'gitlab', repoId: projectId, repoFullName: path, access: 'write' }
    })
  await authorize(agentId)
  return {
    fake,
    a: running,
    hookRepo,
    bindings,
    accounts,
    provisioner,
    gitcred,
    connection,
    binding,
    agentId,
    secondAgentId,
    daemonId,
    authorize,
    settled
  }
}

/** A stand-in relay socket recording every frame the Control Plane sent it. */
function channel(features?: string[]) {
  const sent: Array<{ type: string; payload: unknown }> = []
  const ch = {
    relayId: `r-${randomUUID().slice(0, 8)}`,
    ...(features ? { features } : {}),
    send: (type: string, payload: unknown) => {
      sent.push({ type, payload })
    },
    close() {}
  } as unknown as RelayChannel
  return { ch, sent }
}

// One row per (agent, project, family): the default body is the MERGE_REQUEST
// family, the only one that may carry the review and reporting axes.
const glBody = (agentId: string, over: Record<string, unknown> = {}) => ({
  agentId,
  kind: 'gitlab',
  name: 'gl-hook',
  projectId: PROJECT.toString(),
  family: 'merge_request',
  events: ['merge_request:*'],
  commentFamilies: ['merge_request'],
  ...over
})

/** The issues family on the same project — a sibling row, not an edit. */
const glIssuesBody = (agentId: string, over: Record<string, unknown> = {}) =>
  glBody(agentId, { name: 'gl-issues', family: 'issues', events: ['issues:*'], commentFamilies: ['issues'], ...over })

describe('gitlab hooks — routes, compile, webhook converge (§8.3/§11.1/§11.3)', () => {
  it('create compiles a rule for feature-advertising relays only, and installs the managed webhook', async () => {
    const h = await harness()
    const glab = channel([GITLAB_COM_V1_FEATURE])
    const legacy = channel()
    h.a.relayReg.add(glab.ch)
    h.a.relayReg.add(legacy.ch)

    const res = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.agentId, { labelFilter: ['bug'] })
    })
    expect(res.statusCode).toBe(200)
    const dto = res.json() as { id: string; kind: string; url: string | null }
    expect(dto.kind).toBe('gitlab')
    // A sibling family row on the same project: the webhook union spans both.
    expect(
      (await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glIssuesBody(h.agentId) })).statusCode
    ).toBe(200)

    // The converge kick installs the webhook (§11.1) with the hooks' union…
    await vi.waitFor(() => expect(h.fake.webhooks.size).toBe(1), { timeout: 20_000 })
    const webhook = [...h.fake.webhooks.values()][0]!
    expect(webhook.url).toBe(`${RELAY_URL}/webhooks/gitlab`)
    await vi.waitFor(
      () => {
        const current = [...h.fake.webhooks.values()][0]!
        expect(current.events['issues_events']).toBe(true)
        expect(current.events['merge_requests_events']).toBe(true)
        expect(current.events['note_events']).toBe(true)
        expect(current.events['push_events']).toBeFalsy()
      },
      { timeout: 20_000 }
    )

    // …then re-broadcasts the now-complete rule, only to relays advertising the feature (§17.3).
    await vi.waitFor(
      () => {
        const assigns = glab.sent.filter(
          (frame) => frame.type === 'rc/hook-assign' && (frame.payload as RcHookAssign).hookId === dto.id
        )
        expect(assigns.length).toBeGreaterThan(0)
        const rule = assigns.at(-1)!.payload as RcHookAssign
        expect(rule.kind).toBe('gitlab')
        expect(rule.gitlab?.projectId).toBe(PROJECT.toString())
        expect(rule.gitlab?.sessionKeyPrefix).toBe(`gitlab:${PROJECT}`)
        expect(rule.gitlab?.serviceAccountUsername).toBe(
          gitlabAgentAccountUsername(h.agentId, defaultAgentName(h.agentId), 900n)
        )
        // §12.1 veto set: every account bound to the project (§7.2).
        expect(rule.gitlab?.boundServiceAccountUserIds).toEqual([rule.gitlab!.serviceAccountUserId])
        expect(rule.gitlab?.signingToken).toBe(webhook.token)
        expect(rule.gitlab?.events).toEqual(['merge_request:*'])
        expect(rule.gitlab?.commentFamilies).toEqual(['merge_request'])
        expect(rule.gitlab?.labelFilter).toEqual(['bug'])
      },
      { timeout: 20_000 }
    )
    expect(legacy.sent.filter((frame) => frame.type === 'rc/hook-assign')).toHaveLength(0)
  })

  it('provisions the hook agent’s account inline, before the write (§7.2)', async () => {
    const h = await harness()
    // The binding converged with no consumers, so it has no accounts at all.
    expect(await h.accounts.listForBinding(h.binding.id)).toHaveLength(0)

    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)

    // Asserted with NO polling: the rule this write compiles names the agent's
    // own account, so the account has to exist by the time the write happens.
    const account = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, h.agentId, 900n))!
    expect(account.state).toBe('ready')
    expect(account.username).toBe(gitlabAgentAccountUsername(h.agentId, defaultAgentName(h.agentId), 900n))
    expect((await h.accounts.membershipsForBinding(h.binding.id)).map((m) => m.accountId)).toEqual([account.id])
    expect(h.fake.members.get(Number(account.serviceAccountUserId))).toBe(30)
  })

  // The account a refused hook write speculatively created is NOT rolled back here:
  // §8.3 makes the hook agent an authorized consumer before the write, so the
  // membership survives it either way. The full undo is reachable where the write
  // really is what makes the agent a consumer — see the authorize route's own suite.

  it('recompiles the project rules when an authorization adds or drops a bot (§12.1)', async () => {
    // The veto set is baked into the compiled rule, and push events are
    // relay-trusted once past it. A rule left compiled from the pre-grant account
    // set would let the newly authorized bot's own pushes trigger sibling hooks.
    const h = await harness()
    const glab = channel([GITLAB_COM_V1_FEATURE])
    h.a.relayReg.add(glab.ch)
    expect((await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })).statusCode).toBe(
      200
    )
    const first = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, h.agentId, 900n))!
    const boundIds = () => {
      const assigns = glab.sent.filter((frame) => frame.type === 'rc/hook-assign')
      return [
        ...((assigns.at(-1)?.payload as RcHookAssign | undefined)?.gitlab?.boundServiceAccountUserIds ?? [])
      ].sort()
    }
    await vi.waitFor(() => expect(boundIds()).toEqual([first.serviceAccountUserId!.toString()]), { timeout: 20_000 })

    // A SECOND agent is authorized on the same project — a new bot joins it.
    const authorized = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/agents/${h.secondAgentId}/repos`,
      payload: { provider: 'gitlab', projectId: PROJECT.toString(), access: 'write' }
    })
    expect(authorized.statusCode).toBe(200)
    const second = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, h.secondAgentId, 900n))!
    const both = [first.serviceAccountUserId!.toString(), second.serviceAccountUserId!.toString()].sort()
    await vi.waitFor(() => expect(boundIds()).toEqual(both), { timeout: 20_000 })

    // …and drops back out of the veto set when the authorization is revoked.
    expect(
      (
        await h.a.app.inject({
          method: 'DELETE',
          url: `${ORG}/agents/${h.secondAgentId}/repos/${(authorized.json() as { id: string }).id}`
        })
      ).statusCode
    ).toBe(204)
    await vi.waitFor(() => expect(boundIds()).toEqual([first.serviceAccountUserId!.toString()]), { timeout: 20_000 })
  })

  it('keeps a membership another authorization still earns when a hook write is refused', async () => {
    const h = await harness()
    // The agent already consumes the project through its workspace, so the
    // account and membership are not this write's to undo.
    await prisma.agent.update({
      where: { id: h.agentId },
      data: {
        workspaceMode: 'git',
        gitCredentialProvider: 'gitlab',
        workspaceRepoId: PROJECT,
        gitRepo: 'https://gitlab.com/example-group/example-project'
      }
    })
    await h.provisioner.convergeProject(DEFAULT_ORG_ID, PROJECT)
    const account = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, h.agentId, 900n))!

    // Force a re-mint that the provider then answers out of policy, so the
    // hook's own ensure fails with the account already in place.
    await prisma.gitlabProjectCredential.updateMany({
      where: { accountId: account.id },
      data: { providerExpiresAt: new Date(Date.now() - 1_000) }
    })
    h.fake.opts.patExpiryOverride = null
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(409)
    // The workspace's own authorization survives the refused hook write.
    expect(await h.accounts.get(account.id)).not.toBeNull()
    expect((await h.accounts.membershipsForBinding(h.binding.id)).map((m) => m.accountId)).toEqual([account.id])
    expect(h.fake.deletedServiceAccounts).toEqual([])
  })

  it('a hook that will not be enabled needs no account, even out of quota', async () => {
    const h = await harness({ refuseServiceAccountQuota: true })
    // A disabled hook can never fire, so provisioning an identity for it would
    // churn an account the next convergence retires — and would make disabling
    // impossible while the group is out of slots.
    const created = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.agentId, { enabled: false })
    })
    // The 200 is the claim: a write that tried to provision would have hit the refused quota and 409'd, exactly as
    // the enabled-hook case below does. Convergence separately serves the agent's pre-existing authorization, so
    // read the SETTLED state rather than racing that run — the group still holds no bot for this agent.
    expect(created.statusCode).toBe(200)
    await h.settled()
    expect(h.fake.serviceAccounts).toHaveLength(0)
    expect((await h.accounts.listForAgent(DEFAULT_ORG_ID, h.agentId)).filter((a) => a.state === 'ready')).toEqual([])

    // Disabling an enabled hook is likewise not blocked by the outage.
    await h.authorize(h.secondAgentId)
    h.fake.opts.refuseServiceAccountQuota = false
    const enabled = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.secondAgentId)
    })
    expect(enabled.statusCode).toBe(200)
    await h.settled()
    h.fake.opts.refuseServiceAccountQuota = true
    const disabled = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${(enabled.json() as { id: string }).id}`,
      payload: { ...glBody(h.secondAgentId), enabled: false }
    })
    expect(disabled.statusCode).toBe(200)
    expect((disabled.json() as { enabled: boolean }).enabled).toBe(false)
  })

  it('refuses the hook with the account’s own repair reason, writing no hook', async () => {
    const h = await harness({ refuseServiceAccountQuota: true })
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(409)
    expect((created.json() as { message: string }).message).toContain('no service-account slots left')
    expect(await h.hookRepo.listForAgent(AgentId(h.agentId))).toHaveLength(0)
    // The group refused the slot, so no bot exists there to carry the membership.
    expect(h.fake.serviceAccounts).toHaveLength(0)
  })

  it('refuses a project the agent does not hold, and accepts it once authorized (§8.3)', async () => {
    // Creating a hook never creates a grant. Without one the trigger would fire
    // into a review whose exact checkout can get no credential, so the route
    // refuses rather than leaving the agent to post a "could not review" note.
    const h = await harness()
    const unauthorized = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.secondAgentId)
    })
    expect(unauthorized.statusCode).toBe(409)
    const message = (unauthorized.json() as { message: string }).message
    expect(message).toContain('example-group/example-project is not authorized for this agent')
    // Actionable, and in GitLab's own nouns.
    expect(message).toContain('authorize the project')
    expect(message).toContain('workspace project')
    expect(await h.hookRepo.listForAgent(AgentId(h.secondAgentId))).toHaveLength(0)

    await h.authorize(h.secondAgentId)
    const authorized = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.secondAgentId)
    })
    expect(authorized.statusCode).toBe(200)
  })

  it('accepts a project only a group grant covers, reviews and run note included (§8.3)', async () => {
    const h = await harness({
      groups: [
        { id: 900, parent_id: null, full_path: 'example-group' },
        { id: 901, parent_id: 900, full_path: 'example-group/platform' }
      ]
    })
    const agentId = h.secondAgentId
    const create = () =>
      h.a.app.inject({
        method: 'POST',
        url: `${ORG}/hooks`,
        payload: glBody(agentId, { reviewPolicy: 'full', reportingMode: 'check' })
      })
    const grant = (groupId: string) =>
      h.a.app.inject({
        method: 'POST',
        url: `${ORG}/agents/${agentId}/installations`,
        payload: { provider: 'gitlab', connectionId: h.connection.id, groupId, access: 'read' }
      })
    // A grant on a subgroup beside the project does not cover it.
    expect((await grant('901')).statusCode).toBe(200)
    expect((await create()).statusCode).toBe(409)
    const granted = await grant('900')
    expect(granted.statusCode).toBe(200)

    const created = await create()
    expect(created.statusCode).toBe(200)
    expect(created.json()).toMatchObject({ reviewPolicy: 'full', reportingMode: 'check' })
    await h.settled()
    expect(h.fake.webhooks.size).toBe(1)
    expect(await prisma.agentRepoAuthorization.count({ where: { agentId } })).toBe(0)
    // The trigger holds the project at Developer itself, so the review outranks the group's read tier.
    expect([...h.fake.members.values()]).toContain(30)
    expect(await h.gitcred.grantForHookReply(DEFAULT_ORG_ID, agentId, PROJECT)).toMatchObject({
      externalRepoId: PROJECT.toString()
    })

    // Revoking the group leaves the trigger working, as revoking a single project does.
    const { id } = granted.json() as { id: string }
    expect(
      (await h.a.app.inject({ method: 'DELETE', url: `${ORG}/agents/${agentId}/installations/${id}` })).statusCode
    ).toBe(204)
    await expect.poll(() => [...(h.fake.groupMembers.get(900)?.values() ?? [])]).toEqual([])
    expect([...h.fake.members.values()]).toContain(30)
    expect(await h.gitcred.grantForHookReply(DEFAULT_ORG_ID, agentId, PROJECT)).toMatchObject({
      externalRepoId: PROJECT.toString()
    })
  })

  it('answers 502, not a denial, when GitLab cannot confirm the group grant', async () => {
    const h = await harness()
    h.a.deps.gitlab!.groupGrants = {
      groupCovers: async () => {
        throw new GitCredDeniedError('gitlab could not confirm the group grant', 'LEASE_DENIED', true)
      }
    }
    const res = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.secondAgentId) })
    expect(res.statusCode).toBe(502)
    expect((res.json() as { message: string }).message).toContain('could not confirm the group grant')
  })

  it('accepts the agent’s own workspace project with no separate grant (§8.3)', async () => {
    const h = await harness()
    await prisma.agent.update({
      where: { id: h.secondAgentId },
      data: {
        workspaceMode: 'git',
        gitCredentialProvider: 'gitlab',
        workspaceRepoId: PROJECT,
        gitRepo: 'https://gitlab.com/example-group/example-project'
      }
    })
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.secondAgentId) })
    expect(created.statusCode).toBe(200)
  })

  it('grandfathers an existing hook through edits that do not change its binding (§8.3)', async () => {
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    const hookId = (created.json() as { id: string }).id
    // The grant goes away underneath it; the definition itself may still be edited.
    await prisma.agentRepoAuthorization.deleteMany({ where: { agentId: h.agentId } })

    const edited = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: { ...glBody(h.agentId), name: 'renamed' }
    })
    expect(edited.statusCode).toBe(200)
    expect((edited.json() as { name: string }).name).toBe('renamed')

    // Moving it onto another agent IS a binding change, and that is refused.
    const moved = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.secondAgentId)
    })
    expect(moved.statusCode).toBe(409)
  })

  it('create is fenced on a managed binding; a second hook on the same project+agent+family is a 409', async () => {
    const h = await harness()
    const unbound = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.agentId, { projectId: '999' })
    })
    expect(unbound.statusCode).toBe(409)

    expect((await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })).statusCode).toBe(
      200
    )
    const dup = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(dup.statusCode).toBe(409)
    expect((dup.json() as { message: string }).message).toMatch(/already watches .* \(merge_request\)/)
    // Another FAMILY on the same project is exactly what the split allows.
    expect(
      (await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glIssuesBody(h.agentId) })).statusCode
    ).toBe(200)
  })

  it('delete drops the rule and uninstalls the webhook once no hook wants events (§11.1 inverse)', async () => {
    const h = await harness()
    const glab = channel([GITLAB_COM_V1_FEATURE])
    h.a.relayReg.add(glab.ch)
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    const hookId = (created.json() as { id: string }).id
    await vi.waitFor(() => expect(h.fake.webhooks.size).toBe(1), { timeout: 20_000 })

    const res = await h.a.app.inject({ method: 'DELETE', url: `${ORG}/hooks/${hookId}` })
    expect(res.statusCode).toBe(204)
    await vi.waitFor(
      async () => {
        expect(glab.sent.some((frame) => frame.type === 'rc/hook-remove')).toBe(true)
        expect(h.fake.webhooks.size).toBe(0)
        // The binding record trails the provider delete inside the same kick.
        expect((await h.bindings.get(DEFAULT_ORG_ID, h.binding.id))?.webhookId).toBeNull()
      },
      { timeout: 20_000 }
    )
  })

  it('round-trips the review and reporting axes, defaulting both off', async () => {
    const h = await harness()
    // Default: a body that names neither axis stores the off pair, exactly like github's.
    const plain = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(plain.statusCode).toBe(200)
    const plainRow = (await h.hookRepo.get(OrgId(DEFAULT_ORG_ID), HookId((plain.json() as { id: string }).id)))!
    expect(plainRow.reviewPolicy).toBe('off')
    expect(plainRow.reportingMode).toBe('off')
    expect(plainRow.gateMode).toBe('informational')
    expect((plain.json() as { reviewPolicy: string }).reviewPolicy).toBe('off')

    // A second agent so the one-hook-per-(agent, project) fence does not fire.
    await h.authorize(h.secondAgentId)
    const second = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.secondAgentId, { reviewPolicy: 'full', reportingMode: 'check' })
    })
    expect(second.statusCode).toBe(200)
    const hookId = (second.json() as { id: string }).id
    const row = (await h.hookRepo.get(OrgId(DEFAULT_ORG_ID), HookId(hookId)))!
    expect(row.reviewPolicy).toBe('full')
    expect(row.reportingMode).toBe('check')
    expect(second.json()).toMatchObject({ reviewPolicy: 'full', reportingMode: 'check' })

    // PUT moves one axis and preserves the other; omitting both keeps the stored pair.
    const lowered = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.secondAgentId, { reviewPolicy: 'comment', reportingMode: 'check' })
    })
    expect(lowered.statusCode).toBe(200)
    expect((await h.hookRepo.get(OrgId(DEFAULT_ORG_ID), HookId(hookId)))!.reviewPolicy).toBe('comment')

    const echoed = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.secondAgentId)
    })
    expect(echoed.statusCode).toBe(200)
    const preserved = (await h.hookRepo.get(OrgId(DEFAULT_ORG_ID), HookId(hookId)))!
    expect(preserved.reviewPolicy).toBe('comment')
    expect(preserved.reportingMode).toBe('check')
  })

  it('refuses commit status reporting, which GitLab does not serve (§16.2)', async () => {
    const h = await harness()
    const res = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.agentId, { reportingMode: 'status' })
    })
    expect(res.statusCode).toBe(409)
    expect((res.json() as { message: string }).message).toContain('commit status')
  })

  it('carries the effect axes into the compiled rule fence', async () => {
    const h = await harness()
    const glab = channel([GITLAB_COM_V1_FEATURE])
    h.a.relayReg.add(glab.ch)
    const res = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: glBody(h.agentId, { reviewPolicy: 'request_changes', reportingMode: 'check' })
    })
    expect(res.statusCode).toBe(200)
    await vi.waitFor(
      () => {
        const assigns = glab.sent.filter((frame) => frame.type === 'rc/hook-assign')
        expect(assigns.length).toBeGreaterThan(0)
        const rule = assigns.at(-1)!.payload as RcHookAssign
        expect(rule.reviewPolicy).toBe('request_changes')
        expect(rule.reportingMode).toBe('check')
      },
      { timeout: 20_000 }
    )
  })

  it('update re-fences the project against the org bindings', async () => {
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    const hookId = (created.json() as { id: string }).id

    const retarget = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.agentId, { projectId: '999' })
    })
    expect(retarget.statusCode).toBe(409)

    // An in-family cadence edit lands (the family itself is immutable).
    const ok = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.agentId, { events: ['merge_request:opened'] })
    })
    expect(ok.statusCode).toBe(200)
    const row = (await h.hookRepo.get(OrgId(DEFAULT_ORG_ID), HookId(hookId)))!
    expect(row.events).toEqual(['merge_request:opened'])

    // A sibling push row widens the desired union; disabling it shrinks it back
    // — the saga converges the managed webhook either way.
    const pushRow = glBody(h.agentId, { name: 'gl-push', family: 'push', events: ['push:*'], commentFamilies: [] })
    const pushes = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: pushRow })
    expect(pushes.statusCode).toBe(200)
    await vi.waitFor(() => expect([...h.fake.webhooks.values()][0]!.events['push_events']).toBe(true), {
      timeout: 20_000
    })
    const disabled = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${(pushes.json() as { id: string }).id}`,
      payload: { ...pushRow, enabled: false }
    })
    expect(disabled.statusCode).toBe(200)
    await vi.waitFor(
      () => {
        const webhook = [...h.fake.webhooks.values()][0]!
        expect(webhook.events['merge_requests_events']).toBe(true)
        expect(webhook.events['push_events']).toBeFalsy()
        expect(webhook.events['issues_events']).toBeFalsy()
      },
      { timeout: 20_000 }
    )

    // A release row subscribes the Release Hook on the same managed webhook, and takes no note family.
    const releaseRow = glBody(h.agentId, {
      name: 'gl-release',
      family: 'release',
      events: ['release:published'],
      commentFamilies: []
    })
    const releases = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: releaseRow })
    expect(releases.statusCode).toBe(200)
    await vi.waitFor(() => expect([...h.fake.webhooks.values()][0]!.events['releases_events']).toBe(true), {
      timeout: 20_000
    })
    const stray = await h.a.app.inject({
      method: 'POST',
      url: `${ORG}/hooks`,
      payload: { ...releaseRow, name: 'gl-stray', events: ['release:*', 'push:*'] }
    })
    expect(stray.statusCode).toBe(400)
  })
})

describe('gitlab hooks — binding lifecycle rebroadcast (§11.1/§11.3 round 2)', () => {
  it("retargeting the last hook A→B uninstalls A's webhook and installs B's", async () => {
    const h = await harness()
    // A second managed binding (the fake serves any project id it is asked for).
    const OTHER = 999n
    const connection = await prisma.gitlabConnection.findFirstOrThrow({ where: { orgId: DEFAULT_ORG_ID } })
    const other = await h.bindings.createWithClaim({
      orgId: DEFAULT_ORG_ID,
      projectId: OTHER,
      projectPath: 'example-group/other-project',
      installerConnectionId: connection.id,
      axisBaseUrl: 'https://gitlab.com'
    })
    expect(await h.provisioner.provision(DEFAULT_ORG_ID, other.id)).toEqual({ state: 'ready' })
    // Retargeting is a binding change, so the destination needs its own grant (§8.3).
    await h.authorize(h.agentId, OTHER, 'example-group/other-project')

    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    const hookId = (created.json() as { id: string }).id
    await vi.waitFor(() => expect(h.fake.webhooks.size).toBe(1), { timeout: 20_000 })

    const moved = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.agentId, { projectId: OTHER.toString() })
    })
    expect(moved.statusCode).toBe(200)
    // BOTH bindings converge: A's webhook and key retire, B's install.
    await vi.waitFor(
      async () => {
        expect((await h.bindings.get(DEFAULT_ORG_ID, h.binding.id))?.webhookId).toBeNull()
        expect((await h.bindings.get(DEFAULT_ORG_ID, other.id))?.webhookId).not.toBeNull()
        expect(h.fake.webhooks.size).toBe(1)
      },
      { timeout: 20_000 }
    )
  })

  it('a provider-side webhook loss is healed on the next converge — local columns are not proof', async () => {
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    await vi.waitFor(() => expect(h.fake.webhooks.size).toBe(1), { timeout: 20_000 })
    const staleId = (await h.bindings.get(DEFAULT_ORG_ID, h.binding.id))!.webhookId!
    // Provider-side deletion (or a crash between the delete and the local
    // clear): the recorded id and desiredEventsHash both survive locally.
    h.fake.webhooks.clear()
    // The create kick's saga may still hold the run lease — retry through it.
    await vi.waitFor(
      async () => expect(await h.provisioner.provision(DEFAULT_ORG_ID, h.binding.id)).toEqual({ state: 'ready' }),
      { timeout: 20_000 }
    )
    expect(h.fake.webhooks.size).toBe(1)
    const healed = (await h.bindings.get(DEFAULT_ORG_ID, h.binding.id))!.webhookId!
    expect(healed).not.toBe(staleId)
    expect([...h.fake.webhooks.keys()][0]).toBe(Number(healed))
  })

  it('repair rebroadcasts the project rules with the STABLE signing key', async () => {
    const h = await harness()
    const glab = channel([GITLAB_COM_V1_FEATURE])
    h.a.relayReg.add(glab.ch)
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    let firstToken = ''
    await vi.waitFor(
      () => {
        const assigns = glab.sent.filter((frame) => frame.type === 'rc/hook-assign')
        expect(assigns.length).toBeGreaterThan(0)
        firstToken = (assigns.at(-1)!.payload as RcHookAssign).gitlab!.signingToken
      },
      { timeout: 20_000 }
    )

    glab.sent.length = 0
    const repair = await h.a.app.inject({ method: 'POST', url: `${ORG}/gitlab/projects/${h.binding.id}/repair` })
    expect(repair.statusCode).toBe(200)
    // The saga's onConverged re-pushes the compiled rule; the key is reused,
    // never rotated, so live rules stay verifiable across repairs.
    await vi.waitFor(
      () => {
        const assigns = glab.sent.filter((frame) => frame.type === 'rc/hook-assign')
        expect(assigns.length).toBeGreaterThan(0)
        expect((assigns.at(-1)!.payload as RcHookAssign).gitlab!.signingToken).toBe(firstToken)
      },
      { timeout: 20_000 }
    )
    expect([...h.fake.webhooks.values()][0]!.token).toBe(firstToken)
  })
})

describe('rc/codehost-membership-authz (§12.2)', () => {
  async function authzHarness() {
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    const hookRow = (await h.hookRepo.get(OrgId(DEFAULT_ORG_ID), HookId((created.json() as { id: string }).id)))!
    // The hook made its agent a consumer: wait for the converge kick to give it
    // its own account, since the live authorization resolves through that account.
    await vi.waitFor(async () => expect(await h.accounts.listForBinding(h.binding.id)).toHaveLength(1), {
      timeout: 20_000
    })
    const service = new GitlabMembershipAuthzService({
      hooks: h.hookRepo,
      bindings: h.bindings,
      accounts: h.accounts,
      credentials: new PgGitlabProjectCredentialRepo(prisma),
      credentialSecrets: new PgGitlabProjectCredentialSecretStore(prisma, cipher),
      trustedActors: new PgCodeHostTrustedActorRepo(prisma),
      clock,
      api: h.fake.api
    })
    const base = {
      hookId: hookRow.id,
      provider: 'gitlab',
      repoExternalId: PROJECT.toString(),
      actorExternalId: '7001',
      configRevision: hookRow.configRevision.toString(),
      dispatchRevision: hookRow.dispatchRevision.toString()
    }
    return { h, hookRow, service, base }
  }

  it('allows a live Developer, denies below-bar, unknown, and expired-fence actors', async () => {
    const { h, service, base } = await authzHarness()
    h.fake.members.set(7001, 30)
    h.fake.members.set(7002, 20)
    expect(await service.allowed(base)).toBe(true)
    expect(await service.allowed({ ...base, actorExternalId: '7002' })).toBe(false)
    expect(await service.allowed({ ...base, actorExternalId: '7999' })).toBe(false)
    // Unmentioned thread continuation: the subject author must ALSO hold the bar.
    expect(await service.allowed({ ...base, subjectAuthorExternalId: '7002' })).toBe(false)
    expect(await service.allowed({ ...base, subjectAuthorExternalId: '7001' })).toBe(true)
  })

  it('never authorizes the managed service account, a stale fence, a foreign provider, or a disabled hook', async () => {
    const { h, hookRow, service, base } = await authzHarness()
    h.fake.members.set(7001, 30)
    // The agent's own account holds a project role by §7.2, but its identity must not summon (§12.1 belt).
    const saId = (await h.accounts.listForBinding(h.binding.id))[0]!.serviceAccountUserId!.toString()
    expect(await service.allowed({ ...base, actorExternalId: saId })).toBe(false)
    expect(await service.allowed({ ...base, configRevision: (hookRow.configRevision + 1n).toString() })).toBe(false)
    expect(await service.allowed({ ...base, provider: 'github' })).toBe(false)
    await prisma.hookDef.update({ where: { id: hookRow.id }, data: { enabled: false } })
    expect(await service.allowed(base)).toBe(false)
  })
})

/**
 * §16 run-projection credential fence, against real rows: the daemon mints its
 * effect lease from the ACTING AGENT's account (§7.2) and refuses the write when
 * the frame's epoch disagrees, so the projection must carry that account's
 * counter — not the binding's, which advances independently.
 */
describe('gitlab run projection — the fence follows the agent account (§7.2/§16)', () => {
  const PROJECTION_HEAD = 'a'.repeat(40)

  /** `runs` defaults to one accepted run; a test that ranks heads by acceptance passes the real ledger. */
  function projectionService(sent: CodeHostNoteDesired[], runs?: PgHookRepo) {
    return new CodeHostNoteProjectionService({
      projections: new PgCodeHostRunProjectionRepo(prisma),
      runs: runs ?? ({ getRun: async () => ({ projectionEpoch: 1n, startedAt: new Date() }) } as never),
      agents: new PgAgentRepo(prisma),
      bindings: new PgGitlabProjectBindingRepo(prisma),
      accounts: new PgGitlabAgentAccountRepo(prisma),
      clock,
      sender: {
        daemonFeatures: () => [CODEHOST_NOTE_PROJECTION_V1_FEATURE],
        send: (_daemonId: string, desired: CodeHostNoteDesired) => sent.push(desired)
      }
    })
  }

  function edge(
    agentId: string,
    hookId: string,
    daemonId: string,
    headSha = PROJECTION_HEAD,
    over: { deliveryKey?: string; state?: CodeHostNoteState } = {}
  ) {
    return {
      hookId,
      agentId,
      deliveryKey: over.deliveryKey ?? `delivery-${randomUUID().slice(0, 8)}`,
      orgId: OrgId(DEFAULT_ORG_ID),
      state: over.state ?? ('queued' as const),
      gitlab: {
        projectId: PROJECT.toString(),
        projectPath: 'example-group/example-project',
        target: { kind: 'merge_request' as const, iid: 42, headSha }
      },
      snapshot: {
        configRevision: '1',
        dispatchRevision: '1',
        dispatchDaemonId: daemonId,
        reviewPolicy: 'off' as const,
        reportingMode: 'check' as const,
        gateMode: 'informational' as const
      },
      at: new Date()
    }
  }

  it('carries the agent account’s epoch, and follows it across a rotation', async () => {
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    const hookId = (created.json() as { id: string }).id
    const account = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, h.agentId, 900n))!
    const binding = (await h.bindings.get(DEFAULT_ORG_ID, h.binding.id))!
    // The two counters really do differ, which is what made the mismatch bite.
    expect(account.credentialEpoch).not.toBe(binding.credentialEpoch)

    const sent: CodeHostNoteDesired[] = []
    await projectionService(sent).afterAccepted(edge(h.agentId, hookId, h.daemonId) as never)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.credentialEpoch).toBe(account.credentialEpoch.toString())
    const row = await prisma.codeHostRunProjection.findFirstOrThrow({ where: { hookId } })
    expect(row.credentialEpoch).toBe(account.credentialEpoch)

    // A PAT rotation bumps the account's epoch; the next generation follows it.
    await new PgGitlabProjectCredentialRepo(prisma).commitRotation({
      accountId: account.id,
      purpose: 'effect',
      externalTokenId: 4242n,
      scopes: ['api'],
      providerExpiresAt: new Date(Date.now() + 86_400_000),
      sealedToken: 'glpat-rotated'
    })
    const rotated = (await h.accounts.get(account.id))!
    expect(rotated.credentialEpoch).toBe(account.credentialEpoch + 1n)

    const after: CodeHostNoteDesired[] = []
    await projectionService(after).afterAccepted(edge(h.agentId, hookId, h.daemonId, 'b'.repeat(40)) as never)
    expect(after[0]!.credentialEpoch).toBe(rotated.credentialEpoch.toString())
  })

  it('opens no projection while the agent has no ready account on the project', async () => {
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    const hookId = (created.json() as { id: string }).id
    // Outwait the write's kick: a run landing later would converge the account back to ready over the drift below.
    await h.settled()
    const account = (await h.accounts.byAgentRoot(DEFAULT_ORG_ID, h.agentId, 900n))!
    // Runtime drift: the account is being repaired, so its lease would be refused.
    await h.accounts.update(account.id, { state: 'runtime_degraded', stateReason: 'drift' })

    const sent: CodeHostNoteDesired[] = []
    await projectionService(sent).afterAccepted(edge(h.agentId, hookId, h.daemonId) as never)
    // Fail closed, like every other missing-authority early return.
    expect(sent).toHaveLength(0)
    expect(await prisma.codeHostRunProjection.count({ where: { hookId } })).toBe(0)
  })

  it('keeps the newest head current when an older head reports late', async () => {
    const NEXT_HEAD = 'b'.repeat(40)
    const h = await harness()
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    const hookId = (created.json() as { id: string }).id
    await h.settled()
    // Two accepted runs on the same merge request, the second one newer: their acceptance is the heads' rank.
    const accepted = { old: new Date(Date.now() - 60_000), next: new Date(Date.now() - 30_000) }
    const accept = (deliveryKey: string, startedAt: Date) =>
      prisma.hookRun.create({
        data: {
          hookId,
          orgId: DEFAULT_ORG_ID,
          deliveryKey,
          event: 'merge_request:update',
          startedAt,
          agentId: h.agentId,
          dispatchDaemonId: h.daemonId,
          projectionEpoch: 1n,
          repoId: PROJECT,
          subjectKind: 'merge_request'
        }
      })
    await accept('delivery-old', accepted.old)
    await accept('delivery-next', accepted.next)

    const sent: CodeHostNoteDesired[] = []
    const service = projectionService(sent, h.hookRepo)
    // The daemon owns the note, so every dispatched generation is settled as written before the next edge.
    const settle = async (desired: CodeHostNoteDesired, noteId: string) =>
      service.recordResult(
        {
          projectionId: desired.projectionId,
          hookId,
          generation: desired.generation,
          writeMarker: desired.writeMarker,
          outcome: 'written',
          noteId,
          observedState: desired.state,
          observedAt: new Date().toISOString()
        },
        h.daemonId,
        OrgId(DEFAULT_ORG_ID)
      )
    const older = (state?: CodeHostNoteState) =>
      edge(h.agentId, hookId, h.daemonId, PROJECTION_HEAD, { deliveryKey: 'delivery-old', ...(state ? { state } : {}) })
    const newer = () => edge(h.agentId, hookId, h.daemonId, NEXT_HEAD, { deliveryKey: 'delivery-next' })
    const row = (headSha: string) => prisma.codeHostRunProjection.findFirstOrThrow({ where: { hookId, headSha } })

    await service.afterAccepted(older() as never)
    expect(await settle(sent[0]!, '9001')).toBe('settled')
    await service.afterStart(older('running') as never)
    expect(await settle(sent[1]!, '9001')).toBe('settled')
    // The newer head arrives while the older run is still running: it preempts the older head.
    await service.afterAccepted(newer() as never)
    expect(await settle(sent[2]!, '9002')).toBe('settled')
    expect(await row(PROJECTION_HEAD)).toMatchObject({ desiredState: 'superseded' })
    expect(await row(NEXT_HEAD)).toMatchObject({ desiredState: 'queued', queuedAt: accepted.next })
    const written = sent.length

    // The older head's run finishes after that: it supersedes nothing, revives nothing, and asks for no write.
    await service.afterReport(older('completed') as never)
    expect(sent).toHaveLength(written)
    expect(await row(PROJECTION_HEAD)).toMatchObject({ desiredState: 'superseded' })
    expect(await row(NEXT_HEAD)).toMatchObject({ desiredState: 'queued' })
  })
})

/**
 * §24.4: on a self-managed axis a gitlab hook needs `gitlab-instance-v1` from BOTH
 * peers on its path — the relay it is assigned to and the daemon it dispatches at.
 * The hook here fires at a NON-GitLab-workspace agent, the case the placement gate
 * never sees. On the GitLab.com axis nothing is gated and the rule is today's rule.
 */
describe('§24.4 the gitlab hook on a self-managed instance', () => {
  const SELF_MANAGED = 'https://gitlab.example.test/gitlab'
  const BOTH = [GITLAB_COM_V1_FEATURE, GITLAB_INSTANCE_V1_FEATURE]

  /** The latest rule a relay was assigned, or undefined if it was assigned none. */
  const assigned = (frames: Array<{ type: string; payload: unknown }>): RcHookAssign | undefined =>
    frames.filter((frame) => frame.type === 'rc/hook-assign').at(-1)?.payload as RcHookAssign | undefined

  it('assigns the host-carrying rule only to a relay that can forward the fence', async () => {
    const h = await harness({ baseUrl: SELF_MANAGED })
    const modern = channel(BOTH)
    const legacy = channel([GITLAB_COM_V1_FEATURE])
    h.a.relayReg.add(modern.ch)
    h.a.relayReg.add(legacy.ch)

    const res = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(res.statusCode).toBe(200)
    await vi.waitFor(() => expect(assigned(modern.sent)?.gitlab?.signingToken).toBeDefined(), { timeout: 20_000 })

    expect(assigned(modern.sent)?.gitlab?.host).toBe(SELF_MANAGED)
    // A relay that would drop the host forwards a delivery the daemon cannot fence.
    expect(assigned(legacy.sent)).toBeUndefined()
  })

  it('gates nothing on the GitLab.com axis, whatever the relay advertises', async () => {
    const h = await harness()
    const legacy = channel([GITLAB_COM_V1_FEATURE])
    h.a.relayReg.add(legacy.ch)

    const res = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(res.statusCode).toBe(200)
    await vi.waitFor(() => expect(assigned(legacy.sent)?.gitlab?.signingToken).toBeDefined(), { timeout: 20_000 })

    // The default value of the axis requires nothing new — today's fleet.
    expect(assigned(legacy.sent)?.gitlab?.host).toBe(GITLAB_DEFAULT_BASE_URL)
  })
})

/**
 * §24.4: an enabled gitlab hook is a GitLab consumer, so it puts `gitlabHost` on its agent's
 * spec even when the workspace is scratch or github. That makes a hook write a SPEC edit, and
 * the spec is what the daemon fences a delivery against — so the two writes are ordered: the
 * agent GAINING the consumer is re-projected before the rule is exposed, the one LOSING it
 * after the rule is gone. What the re-projected spec then CARRIES is covered by the roster
 * projection tests; this asserts that the route re-projects at all, and in which order.
 */
describe('§24.4 a hook write converges the agent spec it changes', () => {
  /** One timeline of both writes, so the ORDER between them is observable. */
  function timeline() {
    const events: string[] = []
    const agentDelivery = {
      upsert: async (agent: { id: string }): Promise<void> => {
        events.push(`spec:${agent.id}`)
      }
    } as unknown as AgentDelivery
    const relay = channel([GITLAB_COM_V1_FEATURE])
    const origSend = relay.ch.send.bind(relay.ch)
    relay.ch.send = ((type: string, payload: unknown) => {
      if (type === 'rc/hook-assign') events.push('assign')
      if (type === 'rc/hook-remove') events.push('remove')
      ;(origSend as (t: string, p: unknown) => void)(type, payload)
    }) as typeof relay.ch.send
    return { events, agentDelivery, relay }
  }

  it('re-projects on create before the rule, and on delete after it', async () => {
    const t = timeline()
    const h = await harness({}, t.agentDelivery)
    h.a.relayReg.add(t.relay.ch)

    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    expect(created.statusCode).toBe(200)
    const hookId = (created.json() as { id: string }).id

    // Gaining: the spec push is awaited inside the handler, so it lands before the rule is
    // ever ASSIGNED. (Earlier `remove` frames are the pre-webhook null compile — a removal
    // carries no delivery, so it needs no host on the spec.)
    await vi.waitFor(() => expect(t.events).toContain('assign'), { timeout: 20_000 })
    expect(t.events.indexOf(`spec:${h.agentId}`)).toBeGreaterThanOrEqual(0)
    expect(t.events.indexOf(`spec:${h.agentId}`)).toBeLessThan(t.events.indexOf('assign'))

    await h.settled()
    t.events.length = 0
    expect((await h.a.app.inject({ method: 'DELETE', url: `${ORG}/hooks/${hookId}` })).statusCode).toBe(204)
    // Losing: the rule is gone first, so dropping the host cannot orphan a live delivery.
    expect(t.events).toEqual(['remove', `spec:${h.agentId}`])
  })

  it('re-projects on a disable and on the re-enable that follows', async () => {
    const t = timeline()
    const h = await harness({}, t.agentDelivery)
    h.a.relayReg.add(t.relay.ch)
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    const hookId = (created.json() as { id: string }).id
    await h.settled()

    const put = (enabled: boolean) =>
      h.a.app.inject({ method: 'PUT', url: `${ORG}/hooks/${hookId}`, payload: glBody(h.agentId, { enabled }) })

    for (const enabled of [false, true]) {
      t.events.length = 0
      expect((await put(enabled)).statusCode).toBe(200)
      await h.settled()
      // A disabled hook is not a consumer, so either direction is a spec change.
      expect(t.events).toContain(`spec:${h.agentId}`)
    }
  })

  it('retarget re-projects the gaining agent before the rule and the losing one after', async () => {
    const t = timeline()
    const h = await harness({}, t.agentDelivery)
    h.a.relayReg.add(t.relay.ch)
    // §8.3: the incoming agent must already hold the project.
    await h.authorize(h.secondAgentId)
    const created = await h.a.app.inject({ method: 'POST', url: `${ORG}/hooks`, payload: glBody(h.agentId) })
    const hookId = (created.json() as { id: string }).id
    await h.settled()

    t.events.length = 0
    const moved = await h.a.app.inject({
      method: 'PUT',
      url: `${ORG}/hooks/${hookId}`,
      payload: glBody(h.secondAgentId)
    })
    expect(moved.statusCode).toBe(200)
    await vi.waitFor(() => expect(t.events).toContain(`spec:${h.agentId}`), { timeout: 20_000 })

    // Joining, then the rule moving, then leaving. The old agent's host may only drop once
    // the rule has actually moved off it — until `hookAssign` runs the pool still holds the
    // old rule targeting it, so an earlier drop would have a delivery refused. Asserted as an
    // order rather than an exact list: the webhook converge legitimately rebroadcasts, and a
    // later assign of the MOVED rule no longer names the agent that left.
    expect(t.events[0]).toBe(`spec:${h.secondAgentId}`)
    expect(t.events.indexOf('assign')).toBe(1)
    expect(t.events.indexOf(`spec:${h.agentId}`)).toBeGreaterThan(t.events.indexOf('assign'))
  })
})
