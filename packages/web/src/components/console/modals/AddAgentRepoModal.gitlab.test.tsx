// @vitest-environment happy-dom
/**
 * Authorizing an additional repository is a choice of code host first
 * (gitlab-com-integration.md §18.1). The GitLab arm offers the connection's
 * Maintainer-or-Owner projects merged with the ones already added, sets up a
 * project that is not added yet before the selection lands, and submits the
 * numeric project id — never the namespaced path, which is not a match key.
 * Projects the agent already holds are named as taken rather than offered again.
 */
import { act } from 'react'
import type { DecisionProviderOption } from '@agentconnect.md/protocol/decision-api'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentInstallationAuthDto, AgentRepoAuthDto } from '@/lib/api'
import type { Agent } from '@/lib/data'

const mocks = vi.hoisted(() => ({
  fetchGitlabProjects: vi.fn(),
  fetchGitlabConnections: vi.fn(),
  searchGitlabProjects: vi.fn(),
  createGitlabProject: vi.fn(),
  createAgentRepo: vi.fn(),
  searchGitlabGroups: vi.fn(),
  createAgentInstallation: vi.fn()
}))

const decisionProviders = vi.hoisted(() => ({ rows: [] as DecisionProviderOption[] }))
const READY_PROVIDER: DecisionProviderOption = {
  id: 'typesafe',
  daemonId: 'daemon-1',
  memberSetId: null,
  name: 'TypeSafe',
  kind: 'typesafe',
  source: 'byok',
  readiness: { status: 'ready' },
  models: [{ id: 'jev-latest', label: 'Jev latest', questionTypes: ['choice'] }]
}

vi.mock('@/lib/decisions/provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/decisions/provider')>()),
  useDecisionProviders: () => ({ providers: decisionProviders.rows, daemonId: null, error: null })
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ orgPath: (path: string) => `/acme${path}` }) }))
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  fetchGithubInstallations: vi.fn(async () => ({ enabled: false, installations: [] })),
  fetchGithubInstallUrl: vi.fn(async () => null),
  fetchGithubRepoRoster: vi.fn(async () => ({ repos: [], privateReposHidden: false, failed: false })),
  fetchGitlabProjects: mocks.fetchGitlabProjects,
  fetchGitlabConnections: mocks.fetchGitlabConnections,
  searchGitlabProjects: mocks.searchGitlabProjects,
  createGitlabProject: mocks.createGitlabProject,
  createAgentRepo: mocks.createAgentRepo,
  searchGitlabGroups: mocks.searchGitlabGroups,
  createAgentInstallation: mocks.createAgentInstallation
}))

const AddAgentRepoModal = (await import('./AddAgentRepoModal')).default

const binding = (over: Record<string, unknown>) => ({
  id: `binding-${over.projectId}`,
  projectPath: 'example-group/example-project',
  defaultBranch: 'main',
  state: 'ready',
  stateReason: null,
  accounts: [],
  webhookState: 'installed',
  credentialEpoch: '1',
  createdAt: '2026-08-01T00:00:00.000Z',
  ...over
})

const CONNECTION = {
  id: 'conn-1',
  gitlabUserId: '4711',
  gitlabUsername: 'example-maintainer',
  state: 'connected' as const,
  scopes: ['api'],
  connectedBy: 'user-1',
  accessExpiresAt: null,
  assignedProjects: 0,
  createdAt: '2026-08-01T00:00:00.000Z'
}

const grant = (over: Partial<AgentRepoAuthDto>): AgentRepoAuthDto => ({
  id: 'ra-1',
  provider: 'gitlab',
  repoId: '4455667',
  repoFullName: 'example-group/example-project',
  access: 'read',
  createdBy: null,
  createdAt: '2026-08-01T00:00:00.000Z',
  ...over
})

let root: Root | undefined
let host: HTMLDivElement | undefined
const created: AgentRepoAuthDto[] = []

type GroupOptions = Pick<
  Parameters<typeof AddAgentRepoModal>[0],
  'installationGrants' | 'canAuthorizeInstallation' | 'onInstallationCreated' | 'repositorySelector'
>

async function render(options: { agent?: Agent; authorized?: AgentRepoAuthDto[]; groups?: GroupOptions } = {}) {
  const agent =
    options.agent ??
    ({ id: 'agent-a', name: 'build-agent', canEdit: true, workspace: { mode: 'scratch' } } as unknown as Agent)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(
      <AddAgentRepoModal
        agent={agent}
        workspaceRepo={null}
        authorized={options.authorized ?? []}
        {...options.groups}
        onClose={() => undefined}
        onCreated={(row) => created.push(row)}
      />
    )
  })
}

const buttonsNamed = (text: string) =>
  Array.from(document.querySelectorAll('button')).filter((button) => button.textContent?.includes(text))

/** Candidates are searched on GitLab behind a debounce; let it elapse for real. */
async function settleSearch() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
  })
}

/** One connected account with nothing else to offer, unless a test says otherwise. */
function connected(projects: unknown[] = []) {
  mocks.fetchGitlabConnections.mockResolvedValue({ enabled: true, connections: [CONNECTION] })
  mocks.searchGitlabProjects.mockResolvedValue({ projects, nextPage: null })
}

afterEach(async () => {
  if (root) await act(async () => root?.unmount())
  host?.remove()
  root = undefined
  host = undefined
  created.length = 0
  mocks.fetchGitlabProjects.mockReset()
  mocks.fetchGitlabConnections.mockReset()
  mocks.searchGitlabProjects.mockReset()
  mocks.createGitlabProject.mockReset()
  mocks.createAgentRepo.mockReset()
  mocks.searchGitlabGroups.mockReset()
  mocks.createAgentInstallation.mockReset()
  decisionProviders.rows = []
  window.__AC_ENV = {}
})

describe('AddAgentRepoModal, GitLab projects', () => {
  it('offers GitLab beside GitHub and asks nothing until it is picked', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([])
    connected()
    await render()

    expect(document.body.textContent).toContain('GitHub')
    expect(document.body.textContent).toContain('GitLab')
    expect(mocks.fetchGitlabProjects).not.toHaveBeenCalled()

    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    expect(mocks.fetchGitlabProjects).toHaveBeenCalled()
  })

  it('names the project in GitLab’s vocabulary, not the repository one', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([binding({ projectId: '4455667' })])
    connected()
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()

    expect(document.body.textContent).toContain('GitLab project')
    expect(document.body.textContent).toContain('Push, open merge requests & run pipelines')
    expect(document.body.textContent).not.toContain('run GitHub Actions')
  })

  it('authorizes the picked project by its numeric id', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([binding({ projectId: '4455667' })])
    connected()
    mocks.createAgentRepo.mockResolvedValue(grant({}))
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLDivElement>('.inp')?.click())
    const option = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('example-group/example-project')
    )
    await act(async () => option?.click())
    await act(async () => buttonsNamed('Add')[0]?.click())

    expect(mocks.createAgentRepo).toHaveBeenCalledWith('agent-a', {
      provider: 'gitlab',
      projectId: '4455667',
      access: 'read',
      materialize: 'always'
    })
    expect(created).toHaveLength(1)
  })

  it('authorizes the project on demand when that checkout is chosen', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([binding({ projectId: '4455667' })])
    connected()
    mocks.createAgentRepo.mockResolvedValue(grant({ materialize: 'on-demand' }))
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLDivElement>('.inp')?.click())
    const option = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('example-group/example-project')
    )
    await act(async () => option?.click())
    await act(async () => buttonsNamed('On demand')[0]?.click())
    await act(async () => buttonsNamed('Add')[0]?.click())

    expect(mocks.createAgentRepo).toHaveBeenCalledWith('agent-a', {
      provider: 'gitlab',
      projectId: '4455667',
      access: 'read',
      materialize: 'on-demand'
    })
  })

  it('sets a project up before the selection lands, then authorizes it', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([])
    connected([
      { projectId: '4455668', path: 'example-group/example-second', defaultBranch: 'main', lastActivityAt: null }
    ])
    mocks.createGitlabProject.mockResolvedValue(
      binding({ projectId: '4455668', projectPath: 'example-group/example-second' })
    )
    mocks.createAgentRepo.mockResolvedValue(grant({ repoId: '4455668' }))
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLDivElement>('.inp')?.click())
    expect(document.body.textContent).toContain('sets up on pick')

    const option = Array.from(document.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('example-group/example-second')
    )
    await act(async () => option?.click())
    expect(mocks.createGitlabProject).toHaveBeenCalledWith({ connectionId: 'conn-1', projectId: '4455668' })

    await act(async () => buttonsNamed('Add')[0]?.click())
    expect(mocks.createAgentRepo).toHaveBeenCalledWith('agent-a', {
      provider: 'gitlab',
      projectId: '4455668',
      access: 'read',
      materialize: 'always'
    })
  })

  it('says a project is taken by the workspace or an existing grant instead of offering it', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([
      binding({ projectId: '4455667', projectPath: 'example-group/example-project' }),
      binding({ projectId: '4455668', projectPath: 'example-group/example-second' })
    ])
    connected()
    await render({
      agent: {
        id: 'agent-a',
        name: 'build-agent',
        canEdit: true,
        workspace: { mode: 'git', provider: 'gitlab', repoId: '4455667', gitRepo: 'https://gitlab.com/acme/analytics' }
      } as unknown as Agent,
      authorized: [grant({ repoId: '4455668', repoFullName: 'example-group/example-second' })]
    })
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLDivElement>('.inp')?.click())

    expect(document.body.textContent).toContain('is the agent’s workspace project')
    expect(document.body.textContent).toContain('is already authorized for this agent')
    // Neither is selectable, so Add stays inert.
    expect(mocks.createAgentRepo).not.toHaveBeenCalled()
  })

  it('states the absence when the deployment configures no GitLab application', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([])
    mocks.fetchGitlabConnections.mockResolvedValue({ enabled: false, connections: [] })
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()

    expect(document.body.textContent).toContain(
      "GitLab isn't enabled on this deployment. No GitLab application is configured."
    )
    expect(mocks.searchGitlabProjects).not.toHaveBeenCalled()
  })
})

describe('AddAgentRepoModal, a GitLab search in flight', () => {
  async function typeSearch(value: string) {
    const search = document.querySelector<HTMLInputElement>('input.fsearch')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, value)
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  it('keeps the search editable when a query typed before the first answer matches nothing', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([])
    connected()
    mocks.searchGitlabProjects.mockReturnValueOnce(new Promise(() => undefined))
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLButtonElement>('button.inp')?.click())
    await typeSearch('zzz')
    await settleSearch()

    expect(document.querySelector('.fnohit')?.textContent).toContain('No projects match')
    expect(document.querySelector('input.fsearch')).not.toBeNull()
  })

  it('says it is loading, not that nothing matches, until GitLab answers', async () => {
    mocks.fetchGitlabProjects.mockResolvedValue([])
    connected()
    let answer: (page: unknown) => void = () => undefined
    mocks.searchGitlabProjects.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    await render()
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLButtonElement>('button.inp')?.click())
    expect(document.querySelector('.fnohit')?.textContent).toBe('Loading projects…')

    await act(async () => answer({ projects: [{ projectId: '7', path: 'example-group/api' }], nextPage: null }))
    expect(document.querySelector('.fnohit')).toBeNull()

    mocks.searchGitlabProjects.mockResolvedValue({ projects: [], nextPage: null })
    await typeSearch('zzz')
    expect(document.querySelector('.fnohit')?.textContent).toBe('Loading projects…')
    await settleSearch()
    expect(document.querySelector('.fnohit')?.textContent).toContain('No projects match')
  })
})

describe('AddAgentRepoModal, GitLab groups', () => {
  const HELD = {
    id: 'grant-1',
    provider: 'gitlab',
    installationId: 900,
    accountLogin: 'example-group',
    access: 'read',
    materialize: 'on-demand',
    createdBy: null,
    createdAt: '2026-08-01T00:00:00.000Z'
  } as const satisfies AgentInstallationAuthDto
  const group = (id: string) => document.querySelector<HTMLButtonElement>(`[data-gitlab-group="${id}"]`)

  async function openGroups(groups: GroupOptions, agent?: Agent) {
    mocks.fetchGitlabProjects.mockResolvedValue([])
    connected()
    mocks.searchGitlabGroups.mockResolvedValue({
      groups: [
        { groupId: '900', path: 'example-group' },
        { groupId: '901', path: 'example-group/platform' }
      ],
      nextPage: null
    })
    await render({ groups, ...(agent ? { agent } : {}) })
    await act(async () => buttonsNamed('GitLab')[0]?.click())
    await settleSearch()
    await act(async () => document.querySelector<HTMLButtonElement>('button.inp')?.click())
  }

  it('grants a whole group on demand, offering none the agent already holds', async () => {
    const onInstallationCreated = vi.fn()
    const granted = { ...HELD, id: 'grant-2', installationId: 901, accountLogin: 'example-group/platform' }
    mocks.createAgentInstallation.mockResolvedValue(granted)
    await openGroups({ installationGrants: [HELD], canAuthorizeInstallation: true, onInstallationCreated })

    expect(group('900')).toBeNull()
    expect(group('901')?.textContent).toContain('All of example-group/platform')
    await act(async () => group('901')?.click())
    expect(document.body.textContent).toContain('run pipelines in every project')
    const checkout = document.querySelector('[role="radiogroup"][aria-label="Checkout"]')
    expect(Array.from(checkout?.querySelectorAll('button') ?? []).map((b) => b.textContent)).toEqual(['On demand'])
    await act(async () => buttonsNamed('Add').at(-1)?.click())

    expect(mocks.createAgentInstallation).toHaveBeenCalledWith('agent-a', {
      provider: 'gitlab',
      connectionId: 'conn-1',
      groupId: '901',
      access: 'read',
      materialize: 'on-demand'
    })
    expect(onInstallationCreated).toHaveBeenCalledWith(granted)
    expect(mocks.createAgentRepo).not.toHaveBeenCalled()
  })

  it('grants a group by decision once a provider is ready and a selector is set', async () => {
    window.__AC_ENV = { FEATURE_FLAGS: 'repository-decision' }
    decisionProviders.rows = [READY_PROVIDER]
    mocks.createAgentInstallation.mockResolvedValue({ ...HELD, materialize: 'decision' })
    await openGroups(
      {
        canAuthorizeInstallation: true,
        onInstallationCreated: vi.fn(),
        repositorySelector: { providerId: 'typesafe', model: 'jev-latest' }
      },
      {
        id: 'agent-a',
        name: 'build-agent',
        canEdit: true,
        workspace: { mode: 'scratch' },
        placementKind: 'daemon',
        daemon: 'daemon-1'
      } as unknown as Agent
    )
    await act(async () => group('900')?.click())
    const checkout = document.querySelector('[role="radiogroup"][aria-label="Checkout"]')
    expect(Array.from(checkout?.querySelectorAll('button') ?? []).map((b) => b.textContent)).toEqual([
      'By decision',
      'On demand'
    ])
    await act(async () => buttonsNamed('By decision')[0]?.click())
    await act(async () => buttonsNamed('Add').at(-1)?.click())
    expect(mocks.createAgentInstallation).toHaveBeenCalledWith('agent-a', {
      provider: 'gitlab',
      connectionId: 'conn-1',
      groupId: '900',
      access: 'read',
      materialize: 'decision'
    })
  })

  it('shows groups to an editor who is not an owner, unpickable', async () => {
    await openGroups({ canAuthorizeInstallation: false, onInstallationCreated: vi.fn() })
    expect(group('901')?.title).toBe('Only organization owners can authorize or revoke a group')
    await act(async () => group('901')?.click())
    expect(document.body.textContent).not.toContain('run pipelines in every project')
  })
})
