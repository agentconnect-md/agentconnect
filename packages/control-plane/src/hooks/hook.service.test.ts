/**
 * `HookService.compile` — HookDef → relay rule, and the null cases that pull a
 * hook OUT of the pool (webhook-triggers-and-github-events.md decision 4). Pure
 * logic over faked repos: no DB, no I/O.
 */
import { describe, it, expect, vi } from 'vitest'
import { HookService, type GiteaHookCompileSources, type HookAgentReads } from './hook.service.js'
import type {
  AgentRecord,
  CodeHostDecisionRoutingRecord,
  GiteaConnectionRecord,
  GiteaRepositoryBindingRecord,
  GithubInstallationRecord,
  GitlabAgentAccountRecord,
  GitlabProjectBindingRecord,
  GitlabWebhookSecretStore,
  HookRecord,
  HookRepo,
  HookSecretStore
} from '../persistence/ports.js'
import type { RelayControlSender } from '../orchestrator/relayControl.js'
import { AgentId, HookId, IntegrationId, OrgId } from '../domain/ids.js'

const INTEGRATION = IntegrationId('33333333-3333-4333-8333-333333333333')

const HOOK = HookId('11111111-1111-4111-8111-111111111111')
const AGENT = AgentId('22222222-2222-4222-8222-222222222222')
const DAEMON = 'd1d1d1d1-dddd-4ddd-8ddd-dddddddddddd'

// A legacy row: `compile` branches explicitly on the revision columns being absent.
function hook(over: Partial<HookRecord> = {}): HookRecord {
  return {
    id: HOOK,
    orgId: 'org' as HookRecord['orgId'],
    agentId: AGENT,
    kind: 'webhook',
    name: 'ci',
    enabled: true,
    sessionMode: 'perDelivery',
    urlToken: 'whk_tok1',
    hmacConfigured: false,
    repoId: null,
    repoFullName: null,
    events: [],
    commentFamilies: [],
    labelFilter: [],
    skipDrafts: false,
    mentionOnly: false,
    targetPlatform: 'slack',
    targetChannel: null,
    targetIntegrationId: null,
    lastFiredAt: null,
    createdBy: null,
    createdByUserId: null,
    createdAt: new Date(),
    lastModifiedAt: new Date(),
    lastModifiedBy: null,
    ...over
  } as HookRecord
}

/** Minimal installation rows for the github-compile fakes. */
function installation(id: bigint, over: Partial<GithubInstallationRecord> = {}): GithubInstallationRecord {
  return {
    id: `row-${id}`,
    orgId: OrgId('org'),
    installationId: id,
    accountLogin: 'acme',
    accountType: 'Organization',
    repositorySelection: 'all',
    permissions: {},
    suspendedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    ...over
  }
}

/** One agent's ready service account on the binding (§7.2). */
function account(agentId: string, userId: bigint): GitlabAgentAccountRecord {
  return {
    id: `account-${userId}`,
    orgId: 'org',
    agentId,
    rootGroupId: 77n,
    serviceAccountUserId: userId,
    username: `review-agent-${agentId.replace(/-/g, '').slice(0, 12)}-25`,
    displayName: 'review-agent',
    avatarFingerprint: null,
    createAttempt: null,
    credentialEpoch: 1n,
    administeringConnectionId: null,
    generation: 1n,
    lifecycle: 'active',
    state: 'ready',
    stateReason: null
  }
}

/** A ready gitlab binding — the gitlab-compile source (§11.3). */
function binding(over: Partial<GitlabProjectBindingRecord> = {}): GitlabProjectBindingRecord {
  return {
    id: 'binding-1',
    orgId: 'org',
    projectId: 4455667n,
    projectPath: 'example-group/example-project',
    defaultBranch: 'main',
    installerConnectionId: null,
    webhookId: 12n,
    desiredEventsHash: null,
    credentialEpoch: 1n,
    convergeOwedAt: null,
    state: 'ready',
    stateReason: null,
    createdAt: new Date(),
    ...over
  }
}

/** A HookService with faked deps + a spy RelayControlSender capturing pushes. */
function make(
  opts: {
    daemonId?: string | null
    secret?: string | null
    installations?: GithubInstallationRecord[]
    appSlug?: string
    hooks?: Partial<HookRepo>
    pause?: boolean | null
    gitlabBinding?: Partial<GitlabProjectBindingRecord> | null
    gitlabAccounts?: GitlabAgentAccountRecord[]
    /** The gitea compile sources (gitea-integration.md §7); null ⇒ the binding read answers nothing. */
    gitea?: {
      binding?: Partial<GiteaRepositoryBindingRecord> | null
      connection?: Partial<GiteaConnectionRecord> | null
      keys?: { current: string; next: string | null } | null
    }
    /** The scope's Decision routing read (code-host-decisions.md §3.2). */
    routing?: CodeHostDecisionRoutingRecord | null
    /** The organization GitHub App the agent works through, and the org's Apps. */
    githubAppId?: string
    githubApps?: Array<{ id: string; slug: string }>
  } = {}
) {
  const agents: HookAgentReads = {
    getUnscoped: vi.fn(async () =>
      opts.daemonId === null
        ? null
        : ({
            id: AGENT,
            name: 'review-agent',
            daemonId: opts.daemonId ?? DAEMON,
            ...(opts.pause !== undefined ? { pause: opts.pause } : {}),
            ...(opts.githubAppId ? { githubAppId: opts.githubAppId } : {})
          } as AgentRecord)
    )
  }
  const secrets = { get: vi.fn(async () => opts.secret ?? null) } as unknown as HookSecretStore
  const hooks = (opts.hooks ?? {}) as HookRepo
  const assigns: unknown[] = []
  const removes: string[] = []
  const relayControl = {
    hookAssign: (rule: unknown) => assigns.push(rule),
    hookRemove: (id: string) => removes.push(id)
  } as unknown as RelayControlSender
  const installations = opts.installations ? { listClaimsForOrg: vi.fn(async () => opts.installations!) } : undefined
  const gitlabBindings =
    opts.gitlabBinding === undefined
      ? undefined
      : { byProject: vi.fn(async () => (opts.gitlabBinding ? binding(opts.gitlabBinding) : null)) }
  const gitlabWebhookSecrets = { get: vi.fn(async () => 'whsec_example') } as unknown as GitlabWebhookSecretStore
  const gitlabAccounts =
    opts.gitlabBinding === undefined
      ? undefined
      : {
          listForBinding: vi.fn(async () => opts.gitlabAccounts ?? [account(AGENT, 9042n)]),
          vetoUserIdsForBinding: vi.fn(async () =>
            (opts.gitlabAccounts ?? [account(AGENT, 9042n)]).flatMap((row) => row.serviceAccountUserId ?? [])
          )
        }
  return {
    svc: new HookService(
      hooks,
      secrets,
      agents,
      relayControl,
      undefined,
      installations,
      opts.appSlug,
      undefined,
      gitlabBindings,
      gitlabWebhookSecrets,
      gitlabAccounts,
      undefined,
      undefined,
      opts.gitea ? giteaSources(opts.gitea) : undefined,
      opts.routing !== undefined ? { get: vi.fn(async () => opts.routing ?? null) } : undefined,
      opts.githubApps ? { listForOrg: vi.fn(async () => opts.githubApps as never) } : undefined
    ),
    assigns,
    removes
  }
}

/** A ready gitea binding, its connected bot, and the sealed keys — the gitea-compile sources (§7). */
function giteaSources(opts: NonNullable<NonNullable<Parameters<typeof make>[0]>['gitea']>): GiteaHookCompileSources {
  const binding: GiteaRepositoryBindingRecord = {
    id: 'gitea-binding-1',
    orgId: 'org',
    connectionId: 'gitea-connection-1',
    repoId: 556677n,
    repoPath: 'example-org/example-repo',
    cloneUrl: 'https://gitea.com/example-org/example-repo.git',
    defaultBranch: 'main',
    webhookId: 21n,
    nextWebhookId: null,
    desiredEventsHash: null,
    lastVerifiedDeliveryAt: null,
    convergeOwedAt: null,
    state: 'ready',
    stateReason: null,
    createdAt: new Date(),
    ...opts.binding
  }
  const connection: GiteaConnectionRecord = {
    id: 'gitea-connection-1',
    orgId: 'org',
    createdByUserId: null,
    botUserId: 9042n,
    botUsername: 'example-bot',
    botDisplayName: 'Example Bot',
    credentialEpoch: 1n,
    instanceVersion: '1.27.3',
    state: 'connected',
    lastVerifiedAt: null,
    createdAt: new Date(),
    ...opts.connection
  }
  return {
    bindings: { byRepo: vi.fn(async () => (opts.binding === null ? null : binding)) },
    connections: { get: vi.fn(async () => (opts.connection === null ? null : connection)) },
    webhookSecrets: {
      get: vi.fn(async () => (opts.keys === null ? null : (opts.keys ?? { current: 'a'.repeat(64), next: null })))
    },
    host: 'https://gitea.example.test'
  }
}

describe('HookService.compile', () => {
  it('compiles an enabled, placed webhook hook into a rule (with hmacSecret when set)', async () => {
    const { svc } = make({ secret: 'whsec_x' })
    const rule = await svc.compile(hook())
    expect(rule).toEqual({
      hookId: HOOK,
      kind: 'webhook',
      agentId: AGENT,
      daemonId: DAEMON,
      sessionMode: 'perDelivery',
      reviewPolicy: 'off',
      reportingMode: 'off',
      gateMode: 'informational',
      webhook: { urlToken: 'whk_tok1', hmacSecret: 'whsec_x' }
    })
  })

  it('omits hmacSecret when the hook has no signing secret', async () => {
    const { svc } = make({ secret: null })
    const rule = await svc.compile(hook())
    expect(rule?.webhook).toEqual({ urlToken: 'whk_tok1' })
  })

  it('carries the hook instructions on the webhook member only when set', async () => {
    const { svc } = make({ secret: null })
    expect((await svc.compile(hook({ instructions: 'Triage this alert.' })))?.webhook).toEqual({
      urlToken: 'whk_tok1',
      instructions: 'Triage this alert.'
    })
    expect((await svc.compile(hook({ instructions: null })))?.webhook).toEqual({ urlToken: 'whk_tok1' })
  })

  it('asks for the reply in the anchor only for a hook that has a target', async () => {
    const { svc } = make({ secret: null })
    const targeted = hook({ replyInAnchor: true, targetChannel: 'C123', targetPlatform: 'slack' })
    const headless = hook({ replyInAnchor: true })

    const compiledTargeted = await svc.compile(targeted)
    const compiledHeadless = await svc.compile(headless)

    expect(compiledTargeted?.webhook).toEqual({ urlToken: 'whk_tok1', replyInAnchor: true })
    expect(compiledHeadless?.webhook).toEqual({ urlToken: 'whk_tok1' })
  })

  it('carries an anchoring target only when a channel is set', async () => {
    const { svc } = make()
    const withTarget = await svc.compile(
      hook({ targetChannel: 'C123', targetPlatform: 'slack', targetIntegrationId: INTEGRATION })
    )
    expect(withTarget?.target).toEqual({ platform: 'slack', channel: 'C123', integrationId: INTEGRATION })
    const headless = await svc.compile(hook({ targetChannel: null }))
    expect(headless?.target).toBeUndefined()
  })

  it('returns null for disabled / orphaned / unplaced hooks', async () => {
    expect(await make().svc.compile(hook({ enabled: false }))).toBeNull()
    expect(await make().svc.compile(hook({ agentId: null }))).toBeNull()
    expect(await make({ daemonId: null }).svc.compile(hook())).toBeNull() // agent not placed
  })

  it('returns null for a tokenless webhook hook', async () => {
    expect(await make().svc.compile(hook({ urlToken: null }))).toBeNull()
  })

  it('keeps a paused agent out of the pool, and converges the rule to a removal', async () => {
    const { svc, assigns, removes } = make({ pause: true })

    expect(await svc.compile(hook())).toBeNull()
    await svc.broadcast(hook())
    expect(assigns).toEqual([])
    expect(removes).toEqual([HOOK])
  })

  it('keeps a hook paused after its runs kept failing out of the pool until it is resumed', async () => {
    const { svc, assigns, removes } = make()
    const paused = hook({ pausedReason: 'session_start_failed', pausedAt: new Date('2026-07-03T09:00:00Z') })

    expect(await svc.compile(paused)).toBeNull()
    await svc.broadcast(paused)
    expect(removes).toEqual([HOOK])
    await svc.broadcast(hook({ pausedReason: null, pausedAt: null }))
    expect(assigns).toHaveLength(1)
  })

  it('compiles again once the agent resumes', async () => {
    const { svc, assigns, removes } = make({ pause: false })

    await svc.broadcast(hook())
    expect(removes).toEqual([])
    expect(assigns).toHaveLength(1)
  })

  const ghHook = (over: Partial<HookRecord> = {}) =>
    hook({
      kind: 'github',
      sessionMode: 'perThread',
      urlToken: null,
      repoId: 987654321n,
      repoFullName: 'acme/infra',
      githubSessionKey: 'github:987654321',
      events: ['issues:opened', 'issue_comment:created'],
      labelFilter: ['bug'],
      ...over
    })

  it('compiles a github hook: BigInt ids stringified, valid installation set attached', async () => {
    const { svc } = make({ installations: [installation(1234567n), installation(2345678n)] })
    const rule = await svc.compile(ghHook())
    expect(rule).toEqual({
      hookId: HOOK,
      kind: 'github',
      agentId: AGENT,
      daemonId: DAEMON,
      sessionMode: 'perThread',
      reviewPolicy: 'off',
      reportingMode: 'off',
      gateMode: 'informational',
      github: {
        repoId: '987654321',
        repoFullName: 'acme/infra',
        sessionKeyPrefix: 'github:987654321',
        events: ['issues:opened', 'issue_comment:created'],
        labelFilter: ['bug'],
        mentionOnly: false,
        agentName: 'review-agent',
        installationIds: ['1234567', '2345678']
      }
    })
  })

  it('stamps the App broadcast handle and agent target handle into every github rule', async () => {
    const { svc } = make({ installations: [installation(1234567n)], appSlug: 'example-review-app' })
    const rule = await svc.compile(ghHook())
    expect(rule?.github?.appSlug).toBe('example-review-app')
    expect(rule?.github?.agentName).toBe('review-agent')
    expect(rule?.github?.mentionOnly).toBe(false)
  })

  it('carries draft skipping only when the row sets it', async () => {
    const { svc } = make({ installations: [installation(1234567n)] })
    expect((await svc.compile(ghHook({ skipDrafts: true })))?.github?.skipDrafts).toBe(true)
    expect((await svc.compile(ghHook()))?.github).not.toHaveProperty('skipDrafts')
  })

  it('carries a non-empty comment family scope and omits the legacy empty scope', async () => {
    const { svc } = make({ installations: [installation(1234567n)] })
    const scoped = await svc.compile(ghHook({ commentFamilies: ['issues'] }))
    expect(scoped?.github?.commentFamilies).toEqual(['issues'])

    const legacy = await svc.compile(ghHook({ commentFamilies: [] }))
    expect(legacy?.github).not.toHaveProperty('commentFamilies')
  })

  it('carries only the installations and handle of the App the agent works through', async () => {
    const githubApps = [
      { id: 'app-1', slug: 'example-review' },
      { id: 'app-2', slug: 'example-coder' }
    ]
    const installations = [
      installation(1n),
      installation(2n, { githubAppId: 'app-1' }),
      installation(4n, { githubAppId: 'app-1', revokedAt: new Date() }),
      installation(3n, { githubAppId: 'app-2' })
    ]
    const builtIn = await make({ installations, appSlug: 'example-app', githubApps }).svc.compile(ghHook())
    expect(builtIn?.github).toMatchObject({
      installationIds: ['1'],
      appSlug: 'example-app',
      internalAppSlugs: ['example-review', 'example-coder']
    })
    const onApp = await make({ installations, appSlug: 'example-app', githubApps, githubAppId: 'app-1' }).svc.compile(
      ghHook()
    )
    expect(onApp?.github).toMatchObject({
      installationIds: ['2'],
      appSlug: 'example-review',
      internalAppSlugs: ['example-app', 'example-coder']
    })
  })

  it('excludes suspended installations from the attribution set', async () => {
    const { svc } = make({
      installations: [installation(1n, { suspendedAt: new Date() }), installation(2n)]
    })
    const rule = await svc.compile(ghHook())
    expect(rule?.github?.installationIds).toEqual(['2'])
  })

  it('returns null when no valid installation remains (rule must leave the pool)', async () => {
    const all = make({ installations: [installation(1n, { suspendedAt: new Date() })] })
    expect(await all.svc.compile(ghHook())).toBeNull()
    const none = make({ installations: [] })
    expect(await none.svc.compile(ghHook())).toBeNull()
  })

  it('returns null for a github hook without repo columns or without the installations dep', async () => {
    const { svc } = make({ installations: [installation(1n)] })
    expect(await svc.compile(ghHook({ repoId: null }))).toBeNull()
    expect(await svc.compile(ghHook({ repoFullName: null }))).toBeNull()
    // Deployment without the GitHub App: HookService built without the repo.
    expect(await make().svc.compile(ghHook())).toBeNull()
  })

  const installationRow = (over: Partial<HookRecord> = {}) =>
    ghHook({
      repoId: null,
      repoFullName: null,
      githubSessionKey: null,
      installationId: 2345678n,
      installationAccount: 'acme',
      ...over
    })

  it('compiles an installation row to its one live installation, with no repository of its own', async () => {
    const { svc } = make({
      installations: [installation(1234567n), installation(2345678n)],
      appSlug: 'example-review-app'
    })
    const rule = await svc.compile(installationRow())
    expect(rule).toEqual({
      hookId: HOOK,
      kind: 'github',
      agentId: AGENT,
      daemonId: DAEMON,
      sessionMode: 'perThread',
      reviewPolicy: 'off',
      reportingMode: 'off',
      gateMode: 'informational',
      githubInstallation: {
        installationId: '2345678',
        accountLogin: 'acme',
        events: ['issues:opened', 'issue_comment:created'],
        labelFilter: ['bug'],
        mentionOnly: false,
        appSlug: 'example-review-app',
        agentName: 'review-agent',
        installationIds: ['2345678']
      }
    })
  })

  it('leaves the pool while an installation row’s installation is suspended or gone', async () => {
    const suspended = make({ installations: [installation(2345678n, { suspendedAt: new Date() }), installation(1n)] })
    expect(await suspended.svc.compile(installationRow())).toBeNull()
    const gone = make({ installations: [installation(1n)] })
    expect(await gone.svc.compile(installationRow())).toBeNull()
  })
})

describe('HookService.replayTo', () => {
  it('one hook whose compile throws must not starve the rest of the replay', async () => {
    // The github branch awaits installations.listClaimsForOrg — the first compile
    // dependency that can realistically reject (DB blip). The per-hook
    // try/catch is what keeps a (re)registering relay from losing ALL rules.
    const webhook = hook()
    const github = hook({
      id: HookId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
      kind: 'github',
      sessionMode: 'perThread',
      urlToken: null,
      repoId: 1n,
      repoFullName: 'acme/infra',
      events: ['issues:*']
    })
    const agents: HookAgentReads = { getUnscoped: vi.fn(async () => ({ id: AGENT, daemonId: DAEMON }) as AgentRecord) }
    const secrets = { get: vi.fn(async () => null) } as unknown as HookSecretStore
    const hooks = { listEnabled: vi.fn(async () => [github, webhook]) } as unknown as HookRepo
    const installations = {
      listClaimsForOrg: vi.fn(async () => {
        throw new Error('db blip')
      })
    }
    const svc = new HookService(hooks, secrets, agents, {} as RelayControlSender, undefined, installations, undefined, {
      warn: vi.fn()
    })
    const sent: string[] = []
    await svc.replayTo({ send: (_type: string, rule: { hookId: string }) => sent.push(rule.hookId) } as never)
    expect(sent).toEqual([HOOK]) // the webhook rule still reached the relay
  })
})

describe('HookService.rebroadcastGithubForOrg', () => {
  it('re-converges each of the org github hooks to assign-or-remove', async () => {
    const rows = [ghFixture(HookId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')), ghFixture(HOOK, { enabled: false })]
    const { svc, assigns, removes } = make({
      installations: [installation(7n)],
      hooks: { listForOrgKind: vi.fn(async () => rows) }
    })
    await svc.rebroadcastGithubForOrg(OrgId('org'))
    expect(assigns).toHaveLength(1)
    expect(removes).toEqual([HOOK]) // the disabled one converges to remove
  })

  function ghFixture(id: ReturnType<typeof HookId>, over: Partial<HookRecord> = {}): HookRecord {
    return hook({
      id,
      kind: 'github',
      sessionMode: 'perThread',
      urlToken: null,
      repoId: 1n,
      repoFullName: 'acme/infra',
      events: ['issues:*'],
      ...over
    })
  }
})

describe('HookService.broadcast', () => {
  it('assigns a compilable hook and removes an uncompilable one', async () => {
    const on = make()
    await on.svc.broadcast(hook())
    expect(on.assigns).toHaveLength(1)
    expect(on.removes).toHaveLength(0)

    const off = make()
    await off.svc.broadcast(hook({ enabled: false }))
    expect(off.assigns).toHaveLength(0)
    expect(off.removes).toEqual([HOOK])
  })
})

const GITLAB_HOOK: Partial<HookRecord> = {
  kind: 'gitlab',
  sessionMode: 'perThread',
  urlToken: null,
  repoId: 4455667n,
  events: ['issues:*']
}

describe('HookService.compile — gitlab', () => {
  it('names the HOOK AGENT’s own account and vetoes every account bound to the project', async () => {
    const sibling = account('11111111-2222-3333-4444-555555555555', 9043n)
    const { svc } = make({ gitlabBinding: {}, gitlabAccounts: [account(AGENT, 9042n), sibling] })
    const rule = await svc.compile(hook({ ...GITLAB_HOOK }))
    expect(rule?.gitlab?.serviceAccountUserId).toBe('9042')
    expect(rule?.gitlab?.serviceAccountUsername).toBe(account(AGENT, 9042n).username)
    expect(rule?.gitlab?.boundServiceAccountUserIds).toEqual(['9042', '9043'])
  })

  it('leaves the pool while the hook agent has no ready account of its own', async () => {
    const unready = { ...account(AGENT, 9042n), state: 'provisioning' as const }
    const { svc } = make({ gitlabBinding: {}, gitlabAccounts: [unready] })
    expect(await svc.compile(hook({ ...GITLAB_HOOK }))).toBeNull()
    // A sibling agent's ready account is not this hook's identity either.
    const foreign = make({
      gitlabBinding: {},
      gitlabAccounts: [account('11111111-2222-3333-4444-555555555555', 9043n)]
    })
    expect(await foreign.svc.compile(hook({ ...GITLAB_HOOK }))).toBeNull()
  })
})

const GITEA_HOOK: Partial<HookRecord> = {
  kind: 'gitea',
  repoId: 556677n,
  repoFullName: 'example-org/example-repo',
  events: ['merge_request:*'],
  commentFamilies: ['merge_request']
}

describe('HookService.compile — gitea (gitea-integration.md §7)', () => {
  it('carries the repository, the bot as the veto set, the signing keys and the host inline', async () => {
    const { svc } = make({ gitea: { keys: { current: 'a'.repeat(64), next: 'b'.repeat(64) } } })
    const rule = await svc.compile(hook(GITEA_HOOK))
    expect(rule?.kind).toBe('gitea')
    expect(rule?.gitea).toEqual({
      repoId: '556677',
      repoPath: 'example-org/example-repo',
      sessionKeyPrefix: 'gitea:556677',
      events: ['merge_request:*'],
      // The stored merge_request scope is the pull_request SUBJECT on the wire.
      commentFamilies: ['pull_request'],
      labelFilter: [],
      mentionOnly: false,
      agentName: 'review-agent',
      botUserId: '9042',
      botUsername: 'example-bot',
      signingKey: 'a'.repeat(64),
      nextSigningKey: 'b'.repeat(64),
      host: 'https://gitea.example.test'
    })
  })

  it('leaves the pool without a binding, a webhook, a key, or a live connection, and never falls through to github', async () => {
    expect(await make({ gitea: { binding: null } }).svc.compile(hook(GITEA_HOOK))).toBeNull()
    expect(await make({ gitea: { binding: { webhookId: null } } }).svc.compile(hook(GITEA_HOOK))).toBeNull()
    expect(await make({ gitea: { binding: { state: 'cleanup_pending' } } }).svc.compile(hook(GITEA_HOOK))).toBeNull()
    expect(await make({ gitea: { keys: null } }).svc.compile(hook(GITEA_HOOK))).toBeNull()
    expect(await make({ gitea: { connection: { state: 'disconnecting' } } }).svc.compile(hook(GITEA_HOOK))).toBeNull()
    // No gitea sources wired at all: the row compiles to nothing rather than to a GitHub rule.
    expect(await make({ installations: [installation(1n)] }).svc.compile(hook(GITEA_HOOK))).toBeNull()
  })
})

describe('HookService — Decision routing (code-host-decisions.md §3.2-§3.3)', () => {
  const ROUTING = '55555555-5555-4555-8555-555555555555'
  const DECISION = '44444444-4444-4444-8444-444444444444'
  const HOST = AgentId('66666666-6666-4666-8666-666666666666')
  const HOST_DAEMON = 'd2d2d2d2-dddd-4ddd-8ddd-dddddddddddd'
  const github = hook({
    kind: 'github',
    sessionMode: 'perThread',
    urlToken: null,
    repoId: 42n,
    repoFullName: 'example-org/example-repo',
    family: 'issues',
    events: ['issues:opened']
  })
  const record = (over: Partial<CodeHostDecisionRoutingRecord> = {}): CodeHostDecisionRoutingRecord => ({
    id: ROUTING,
    orgId: OrgId('org'),
    provider: 'github',
    repoId: 42n,
    repoFullName: 'example-org/example-repo',
    family: 'issues',
    enabled: true,
    decisionId: DECISION,
    config: null,
    needsReview: false,
    evaluationAgentId: HOST,
    definition: null,
    updatedAt: new Date(),
    ...over
  })
  const build = (routing: CodeHostDecisionRoutingRecord | null, hostPlaced = true) => {
    const agents: HookAgentReads = {
      getUnscoped: vi.fn(async (id: string) =>
        id === HOST
          ? ({ id: HOST, name: 'host-agent', daemonId: hostPlaced ? HOST_DAEMON : null } as AgentRecord)
          : ({ id: AGENT, name: 'review-agent', daemonId: DAEMON } as AgentRecord)
      )
    }
    const placement = { routableDaemon: vi.fn(async (a: { daemonId?: string | null }) => a.daemonId ?? null) }
    const hooks = { listEnabled: vi.fn(async () => [github]) } as unknown as HookRepo
    return new HookService(
      hooks,
      { get: vi.fn(async () => null) } as unknown as HookSecretStore,
      agents,
      {} as RelayControlSender,
      placement as never,
      { listClaimsForOrg: vi.fn(async () => [installation(1n)]) },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { get: vi.fn(async () => routing) }
    )
  }

  it('names the scope routing and its host on every rule of the scope', async () => {
    expect((await build(record()).compile(github))?.routing).toEqual({
      routingId: ROUTING,
      decisionId: DECISION,
      evaluationAgentId: HOST,
      evaluationDaemonId: HOST_DAEMON
    })
  })

  it('compiles a routed rule on every update, setting aside its own cadence and mention-only mode', async () => {
    const mentionOnly = hook({ ...github, events: ['issues:opened', 'issue_comment:created'], mentionOnly: true })
    const routed = await build(record()).compile(mentionOnly)
    expect(routed?.github).toMatchObject({
      events: ['issues:*', 'issue_comment:created'],
      commentFamilies: ['issues'],
      mentionOnly: false
    })
    const paused = await build(record({ enabled: false })).compile(mentionOnly)
    expect(paused?.github).toMatchObject({ events: ['issues:opened', 'issue_comment:created'], mentionOnly: true })
  })

  it('keeps routing on a scope needing review, so the host holds it', async () => {
    expect((await build(record({ needsReview: true })).compile(github))?.routing?.routingId).toBe(ROUTING)
  })

  it('compiles unrouted without a routing, while paused, and outside a routed family', async () => {
    expect(await build(null).compile(github)).not.toHaveProperty('routing')
    expect(await build(record({ enabled: false })).compile(github)).not.toHaveProperty('routing')
    expect(await build(record()).compile(hook({ ...github, family: 'push' }))).not.toHaveProperty('routing')
  })

  it('leaves the pool while the routed scope has no placed host', async () => {
    expect(await build(record(), false).compile(github)).toBeNull()
    expect(await build(record({ evaluationAgentId: null })).compile(github)).toBeNull()
  })

  it('replays a routed rule only to a relay advertising hook-decision-routing-v1', async () => {
    const svc = build(record())
    const replay = async (features: string[]) => {
      const sent: string[] = []
      await svc.replayTo({ features, send: (type: string) => sent.push(type) } as never)
      return sent
    }
    expect(await replay([])).toEqual([])
    expect(await replay(['hook-decision-routing-v1'])).toEqual(['rc/hook-assign'])
  })
})

describe('HookService — GitLab and Gitea Decision routing (code-host-decisions.md §3.3, §4)', () => {
  const ROUTING = '55555555-5555-4555-8555-555555555555'
  const DECISION = '44444444-4444-4444-8444-444444444444'
  const record = (over: Partial<CodeHostDecisionRoutingRecord>): CodeHostDecisionRoutingRecord => ({
    id: ROUTING,
    orgId: OrgId('org'),
    provider: 'gitlab',
    repoId: 4455667n,
    repoFullName: 'example-group/example-project',
    family: 'merge_request',
    enabled: true,
    decisionId: DECISION,
    config: null,
    needsReview: false,
    evaluationAgentId: AGENT,
    definition: null,
    updatedAt: new Date(),
    ...over
  })
  // The host is the hook agent itself, on DAEMON.
  const routed = (routing: CodeHostDecisionRoutingRecord | null, opts: Parameters<typeof make>[0]) =>
    make({ ...opts, routing }).svc
  const mentionOnlyMr: Partial<HookRecord> = {
    ...GITLAB_HOOK,
    family: 'merge_request',
    events: ['merge_request:opened'],
    commentFamilies: [],
    mentionOnly: true
  }

  it('compiles a routed GitLab rule on every update in its own vocabulary, naming the host', async () => {
    const rule = await routed(record({}), { gitlabBinding: {} }).compile(hook(mentionOnlyMr))
    expect(rule?.routing).toEqual({
      routingId: ROUTING,
      decisionId: DECISION,
      evaluationAgentId: AGENT,
      evaluationDaemonId: DAEMON
    })
    expect(rule?.gitlab).toMatchObject({
      events: ['merge_request:*'],
      commentFamilies: ['merge_request'],
      mentionOnly: false
    })
    // Paused: the stored mode applies again.
    const paused = await routed(record({ enabled: false }), { gitlabBinding: {} }).compile(hook(mentionOnlyMr))
    expect(paused).not.toHaveProperty('routing')
    expect(paused?.gitlab).toMatchObject({ events: ['merge_request:opened'], mentionOnly: true })
    expect(paused?.gitlab).not.toHaveProperty('commentFamilies')
  })

  it('compiles a routed Gitea rule with the merge_request comment family mapped to the wire pull_request', async () => {
    const giteaRouting = record({ provider: 'gitea', repoId: 556677n, repoFullName: 'example-org/example-repo' })
    const rule = await routed(giteaRouting, { gitea: {} }).compile(
      hook({ ...GITEA_HOOK, family: 'merge_request', events: ['merge_request:opened'], commentFamilies: [] })
    )
    expect(rule?.routing?.routingId).toBe(ROUTING)
    expect(rule?.gitea).toMatchObject({
      events: ['merge_request:*'],
      commentFamilies: ['pull_request'],
      mentionOnly: false
    })
  })

  it('leaves the pool while a routed GitLab scope has no host', async () => {
    expect(
      await routed(record({ evaluationAgentId: null }), { gitlabBinding: {} }).compile(hook(mentionOnlyMr))
    ).toBeNull()
  })

  it('replays a routed Gitea rule only to a relay advertising hook-decision-routing-v2', async () => {
    const giteaRouting = record({ provider: 'gitea', repoId: 556677n })
    const giteaHook = hook({ ...GITEA_HOOK, family: 'merge_request' })
    const svc = routed(giteaRouting, { gitea: {}, hooks: { listEnabled: vi.fn(async () => [giteaHook]) } })
    const replay = async (features: string[]) => {
      const sent: string[] = []
      await svc.replayTo({ features, send: (type: string) => sent.push(type) } as never)
      return sent
    }
    expect(await replay(['gitea-v1', 'hook-decision-routing-v1'])).toEqual([])
    expect(await replay(['gitea-v1', 'hook-decision-routing-v1', 'hook-decision-routing-v2'])).toEqual([
      'rc/hook-assign'
    ])
  })
})
