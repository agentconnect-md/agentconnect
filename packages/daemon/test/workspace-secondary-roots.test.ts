import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { Agent } from '../src/agents/agent-schema.js'
import {
  daemonGitCredentialTarget,
  gitFor,
  initGitInjection,
  workspaceGitLocalEnv
} from '../src/workspace/git-injection.js'
import {
  LocalGitRunner,
  type GitCloneOutput,
  type GitRunner,
  type GitLogEntry,
  type GitPullSummary
} from '../src/workspace/git-runner.js'
import { WorkspaceManager, parseSymrefDefaultBranch } from '../src/workspace/workspace-manager.js'
import { repoCheckReason } from '../src/cp/workspace-repo-check.js'
import { buildWorkspaceRootsAppend } from '../src/session/turn/standing-context.js'
import { wireTestPlane } from './workspace-plane-support.js'

// Real git against real repositories, no simple-git mock: what this file claims is that the remote's
// OWN default branch decides a secondary root's checkout, that an existing one is converged rather
// than re-cloned, and that a failure degrades to "this root is unavailable" — all of which a mocked
// runner could only restate as the argv this code already builds.

const workspaces = new WorkspaceManager()

// The credential pointers a github-app root's clone carries. Nothing executes the helper here: the
// fixture remotes are local paths, so git never asks for a credential.
const SHIM = join(mkdtempSync(join(tmpdir(), 'ac-secondary-shim-')), 'git-credential-helper.sh')
/** Every credential pre-warm in order: `<reason> <provider>:<id> <path>` for a named repository, `<reason> workspace` otherwise. */
const preWarms: string[] = []
/** Refuse a repo-less pre-warm the way the CP does for a scratch agent, which has no workspace credential to mint. */
let refuseWorkspacePreWarm = false
initGitInjection({
  targetFor: () => daemonGitCredentialTarget({ shimPath: SHIM, runDir: join(SHIM, '..') }),
  preWarm: async (_agentId, reason, repository) => {
    const target = repository ? `${repository.provider}:${repository.repoId} ${repository.repoFullName}` : 'workspace'
    preWarms.push(`${reason} ${target}`)
    if (repository === undefined && refuseWorkspacePreWarm) throw new Error('agent has no default github repository')
  },
  capabilityFor: (agentId) => `cap-${agentId}`
})

const roots: string[] = []
/** Authorized clone URL (minus any `.git`) → the local bare repository standing in for it. */
const remotes = new Map<string, string>()

afterAll(() => {
  rmSync(join(SHIM, '..'), { recursive: true, force: true })
  rmSync(templateRoot, { recursive: true, force: true })
})

afterEach(() => {
  workspaces.setPlaneResolver(undefined)
  remotes.clear()
  preWarms.length = 0
  refuseWorkspacePreWarm = false
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

/** Setup-only env: the daemon's own local policy widened to `file:`, plus a fixture identity. */
function fixtureEnv(): Record<string, string> {
  return {
    ...workspaceGitLocalEnv(),
    GIT_ALLOW_PROTOCOL: 'file:https:ssh',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
  }
}

// Quiesces this process's own git; the bare's repack is disarmed in its config, not here.
function git(cwd: string, args: string[]): string {
  const quiesced = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args]
  return execFileSync('git', quiesced, { cwd, env: fixtureEnv(), encoding: 'utf8' })
}

/** Built once per shape and copied per caller; outside `roots`, which `afterEach` empties. */
const templates = new Map<string, string>()
const templateRoot = mkdtempSync(join(tmpdir(), 'ac-secondary-templates-'))

/** Six git subprocesses. Worth paying once per shape rather than once per caller. */
function buildTemplate(key: string, branch: string, gitmodules?: string): string {
  const root = mkdtempSync(join(templateRoot, 'shape-'))
  const bare = join(root, 'origin.git')
  const seed = join(root, 'seed')
  git(root, ['init', '-q', '--bare', `--initial-branch=${branch}`, bare])
  // In the bare's own config, because `-c` cannot reach it: git strips GIT_CONFIG_PARAMETERS when
  // it connects to a local repository, so the `receive-pack` the push below spawns never sees it.
  // That repack detaches and outlives the push, and a template is read ~78 times while it runs —
  // `cpSync` walked an `objects/` being rewritten under it and failed with ENOENT.
  git(bare, ['config', 'receive.autogc', 'false'])
  mkdirSync(seed, { recursive: true })
  git(seed, ['init', '-q', `--initial-branch=${branch}`, '.'])
  writeFileSync(join(seed, 'README.md'), `${key}\n`)
  if (gitmodules !== undefined) writeFileSync(join(seed, '.gitmodules'), gitmodules)
  git(seed, ['add', '-A'])
  git(seed, ['commit', '-q', '-m', 'initial'])
  git(seed, ['remote', 'add', 'origin', bare])
  git(seed, ['push', '-q', 'origin', branch])
  return bare
}

/** A bare repository whose HEAD names `branch`, holding one commit and an optional `.gitmodules`. */
// A copy of the template for its shape: this file asks for ~78, at six git subprocesses each.
// Still a repository of the caller's own — several tests push to the one they are handed.
// `name` reaches only the temp-dir prefix now; nothing reads what it used to write.
function bareRepo(name: string, branch: string, gitmodules?: string): string {
  const key = `${branch}\u0000${gitmodules ?? ''}`
  let template = templates.get(key)
  if (template === undefined) {
    template = buildTemplate(key, branch, gitmodules)
    templates.set(key, template)
  }
  const bare = join(tempRoot(`ac-secondary-${name}-`), 'origin.git')
  cpSync(template, bare, { recursive: true })
  return bare
}

/** A `.gitmodules` naming one github.com submodule. */
function gitmodulesFor(repoFullName: string): string {
  return `[submodule "${repoFullName}"]\n\tpath = vendor/${repoFullName.split('/')[1]}\n\turl = https://github.com/${repoFullName}.git\n`
}

/** One authorized row as the CP replicates it; `provider` absent means github, `materialize` absent means always. */
type AdditionalRepoRow = {
  repoFullName: string
  repoId: string
  provider?: string
  materialize?: 'always' | 'decision' | 'on-demand'
}

/** Where a worktree-tier or shared session clones what it was not handed (decision 20). */
function clonesOf(agent: Agent, sessionKey: string): string {
  return join(workspaces.agentRootFor(agent), 'clones', workspaces.sessionWorktreeId(sessionKey))
}

function agentFixture(
  additionalRepos: AdditionalRepoRow[],
  overrides: {
    mode?: 'git-repo' | 'from-scratch'
    agentDir?: string
    pullOnNewSession?: boolean
    /** The deployment's own GitLab instance (§24.4); absent means gitlab.com. */
    gitlabHost?: string
    /** Installation grants (agent-multi-repo-authorization.md decision 10). */
    additionalInstallations?: Array<{
      provider?: string
      accountLogin: string
      access?: 'read' | 'comment' | 'write'
      materialize?: 'decision' | 'on-demand'
    }>
  } = {}
): Agent {
  const home = tempRoot('ac-secondary-agent-')
  return {
    id: 'bot-multi',
    dir: home,
    name: 'bot-multi',
    status: 'active',
    runtime: 'claude',
    ...(overrides.gitlabHost !== undefined ? { gitlabHost: overrides.gitlabHost } : {}),
    workspace: {
      mode: overrides.mode ?? 'git-repo',
      isolation: 'shared',
      path: join(home, 'workspace'),
      gitRepo: 'https://github.com/acme/primary-service.git',
      gitBranch: 'main',
      gitCredential: 'github-app',
      ...(overrides.agentDir !== undefined ? { agentDir: overrides.agentDir } : {}),
      additionalRepos,
      ...(overrides.additionalInstallations !== undefined
        ? {
            additionalInstallations: overrides.additionalInstallations.map((grant) => ({
              provider: 'github',
              access: 'read',
              materialize: 'on-demand',
              ...grant
            }))
          }
        : {}),
      pullOnNewSession: overrides.pullOnNewSession ?? true,
      skills: []
    },
    integrations: [],
    output: { mode: 'medium' },
    permissions: { policy: 'ask', autoApprove: [] },
    crons: []
  } as unknown as Agent
}

/** Point one root's authorized clone URL at a local bare repository. */
function serve(cloneUrl: string, bare: string): void {
  remotes.set(cloneUrl.replace(/\.git$/i, ''), bare)
}

function substitute(value: string): string {
  return remotes.get(value.replace(/\.git$/i, '')) ?? value
}

/**
 * Real git through the workspace runner seam, with exactly one substitution: a fixture repository's
 * authorized GitHub URL becomes its local bare path, and `file:` joins the protocol allowlist. The
 * daemon's origin policy accepts no local path, so a test cannot otherwise reach a remote at all;
 * every other argument — refspecs, flags, hardening pairs, credential pointers — is what the
 * workspace manager built.
 */
class SeamRunner implements GitRunner {
  constructor(
    private readonly cwd: string | undefined,
    private readonly abort: AbortSignal | undefined,
    private readonly env: Record<string, string> = {}
  ) {}

  withEnv(env: Record<string, string>): GitRunner {
    return new SeamRunner(this.cwd, this.abort, env)
  }

  private delegate(): GitRunner {
    const env: Record<string, string> = { ...this.env, GIT_ALLOW_PROTOCOL: 'file:https:ssh' }
    for (let index = 0; index < Number(env.GIT_CONFIG_COUNT ?? 0); index += 1) {
      // Only a remote's URL: rewriting every matching value would flip the `url.*.insteadOf` guard
      // around and rewrite the substituted path back again.
      if (/^remote\..*\.url$/i.test(env[`GIT_CONFIG_KEY_${index}`] ?? '')) {
        env[`GIT_CONFIG_VALUE_${index}`] = substitute(env[`GIT_CONFIG_VALUE_${index}`] ?? '')
      }
    }
    const make = (value: Record<string, string>) => gitFor(this.cwd, this.abort, value)
    return new LocalGitRunner(gitFor(this.cwd, this.abort), this.cwd, make).withEnv(env)
  }

  raw(args: string[]): Promise<string> {
    // Only the one subcommand that takes a URL as argv. Substituting every argument would also
    // rewrite what `remote set-url` records, hiding whether convergence repointed the checkout.
    return this.delegate().raw(args[0] === 'ls-remote' ? args.map(substitute) : args)
  }

  async clone(repo: string, target: string, options?: string[]): Promise<GitCloneOutput | undefined> {
    return await this.delegate().clone(substitute(repo), target, options)
  }

  pull(remote: string, branch: string, options?: string[]): Promise<GitPullSummary> {
    return this.delegate().pull(remote, branch, options)
  }

  status() {
    return this.delegate().status()
  }

  log(options: { maxCount: number }): Promise<GitLogEntry[]> {
    return this.delegate().log(options)
  }

  readBounded(args: string[], maxBytes: number) {
    return this.delegate().readBounded(args, maxBytes)
  }
}

function useSeamRunner(): void {
  wireTestPlane(workspaces, { gitRunnerFor: (_agentId, cwd, abort) => new SeamRunner(cwd, abort) })
}

/** The agent's roots, each served by a bare repository whose HEAD names the given branch. */
function serveAll(agent: Agent, branches: Record<string, string>, gitmodules: Record<string, string> = {}): void {
  useSeamRunner()
  if (agent.workspace.mode === 'git-repo') {
    serve(workspaces.primaryRoot(agent).cloneUrl, bareRepo('primary', 'main', gitmodules['primary']))
  }
  for (const root of workspaces.secondaryRoots(agent)) {
    const branch = branches[root.repoFullName]
    if (branch === undefined) continue
    serve(root.cloneUrl, bareRepo(root.repoFullName.replaceAll('/', '-'), branch, gitmodules[root.repoFullName]))
  }
}

/** Repoint every fixture checkout at the authorized URL its real clone would have recorded. */
function restoreAuthorizedOrigins(agent: Agent): void {
  if (agent.workspace.mode === 'git-repo') {
    git(agent.workspace.path, ['remote', 'set-url', 'origin', workspaces.primaryRoot(agent).cloneUrl])
  }
  for (const root of workspaces.secondaryRoots(agent)) {
    if (existsSync(join(root.path, '.git'))) git(root.path, ['remote', 'set-url', 'origin', root.cloneUrl])
  }
}

/** The attestation at one subtree, named as it sits under `repos/` (`owner/repo`, or `_gitlab/<id>`). */
function materialization(agent: Agent, subtreeName: string): unknown {
  const [owner, repo] = subtreeName.split('/')
  return JSON.parse(
    readFileSync(join(workspaces.agentRootFor(agent), 'repos', owner!, repo!, '.materialization.json'), 'utf8')
  )
}

describe('readRemoteHead', () => {
  it('reads an empty repository as readable, and throws for one that is not there', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    useSeamRunner()
    const empty = join(tempRoot('ac-secondary-empty-'), 'origin.git')
    git(tmpdir(), ['init', '-q', '--bare', empty])
    const primary = workspaces.primaryRoot(agent)
    const infra = workspaces.consoleRootNamed(agent, 'acme/infra')!
    serve(primary.cloneUrl, empty)
    serve(infra.cloneUrl, join(empty, 'missing.git'))

    expect(await workspaces.readRemoteHead(agent.id, primary)).toBe('')
    const failure = await workspaces.readRemoteHead(agent.id, infra).catch((err: unknown) => err)
    expect(repoCheckReason(failure)).toBe('not-found')
    expect(preWarms).toEqual(['clone workspace', 'clone github:42 acme/infra'])
  })
})

describe('secondaryRoots (layout)', () => {
  it('lays each authorized repository out beside the primary, sorted by name', () => {
    const agent = agentFixture([
      { repoFullName: 'example-co/shared-library', repoId: '815' },
      { repoFullName: 'acme/infra', repoId: '42' }
    ])
    const home = workspaces.agentRootFor(agent)

    expect(
      workspaces.secondaryRoots(agent).map((root) => ({
        repoFullName: root.repoFullName,
        repoId: root.repoId,
        path: root.path,
        worktreesPath: root.worktreesPath,
        cloneUrl: root.cloneUrl,
        githubApp: root.githubApp
      }))
    ).toEqual([
      {
        repoFullName: 'acme/infra',
        repoId: '42',
        path: join(home, 'repos', 'acme', 'infra', 'checkout'),
        worktreesPath: join(home, 'repos', 'acme', 'infra', 'worktrees'),
        cloneUrl: 'https://github.com/acme/infra',
        githubApp: true
      },
      {
        repoFullName: 'example-co/shared-library',
        repoId: '815',
        path: join(home, 'repos', 'example-co', 'shared-library', 'checkout'),
        worktreesPath: join(home, 'repos', 'example-co', 'shared-library', 'worktrees'),
        cloneUrl: 'https://github.com/example-co/shared-library',
        githubApp: true
      }
    ])
  })

  it('refuses a row that is not two plain path segments', () => {
    const agent = agentFixture([
      { repoFullName: '../../etc', repoId: '1' },
      { repoFullName: 'acme/../infra', repoId: '2' },
      { repoFullName: 'acme', repoId: '3' },
      { repoFullName: 'acme/infra/extra', repoId: '4' },
      { repoFullName: '', repoId: '5' },
      { repoFullName: 'acme/infra', repoId: '6' }
    ])

    expect(workspaces.secondaryRoots(agent).map((root) => root.repoFullName)).toEqual(['acme/infra'])
  })

  it('lays a GitLab project out by numeric id under `_gitlab`, cloned from the spec’s own instance', () => {
    const project = { repoFullName: 'example-group/sub/example-project', repoId: '4455667', provider: 'gitlab' }
    // A GitHub repository numbered the same: the hosts number theirs independently, so both are roots.
    const agent = agentFixture([project, { repoFullName: 'acme/infra', repoId: '4455667' }])
    const home = workspaces.agentRootFor(agent)

    expect(
      workspaces.secondaryRoots(agent).map((root) => ({
        repoFullName: root.repoFullName,
        provider: root.provider,
        subtreeName: root.subtreeName,
        path: root.path,
        worktreesPath: root.worktreesPath,
        cloneUrl: root.cloneUrl,
        managedHost: root.managed?.host.baseUrl
      }))
    ).toEqual([
      {
        repoFullName: 'acme/infra',
        provider: 'github',
        subtreeName: 'acme/infra',
        path: join(home, 'repos', 'acme', 'infra', 'checkout'),
        worktreesPath: join(home, 'repos', 'acme', 'infra', 'worktrees'),
        cloneUrl: 'https://github.com/acme/infra',
        managedHost: 'https://github.com'
      },
      {
        repoFullName: 'example-group/sub/example-project',
        provider: 'gitlab',
        subtreeName: '_gitlab/4455667',
        path: join(home, 'repos', '_gitlab', '4455667', 'checkout'),
        worktreesPath: join(home, 'repos', '_gitlab', '4455667', 'worktrees'),
        // GitLab's `.git` rule, and the subgroup path kept whole — neither is github canonicalization.
        cloneUrl: 'https://gitlab.com/example-group/sub/example-project.git',
        managedHost: 'https://gitlab.com'
      }
    ])

    // A self-managed instance (§24.4), path prefix and all: the address AND the credential pin follow it.
    const hosted = agentFixture([project], { gitlabHost: 'https://gitlab.example.test:8443/gitlab/' })
    expect(workspaces.secondaryRoots(hosted)[0]).toMatchObject({
      cloneUrl: 'https://gitlab.example.test:8443/gitlab/example-group/sub/example-project.git',
      githubApp: true,
      managed: {
        host: { provider: 'gitlab', baseUrl: 'https://gitlab.example.test:8443/gitlab' },
        gitlabHost: 'https://gitlab.example.test:8443/gitlab/',
        gitlabRepoBearing: true
      }
    })
  })

  it('refuses a console selector that names a repository on both hosts, whatever its case', async () => {
    // The selector carries no provider, and the browser already matched it case-insensitively, so
    // exact casing proves nothing: a name both hosts hold is refused rather than routed to either.
    const agent = agentFixture([
      { repoFullName: 'acme/shared', repoId: '1' },
      { repoFullName: 'Acme/shared', repoId: '2', provider: 'gitlab' },
      { repoFullName: 'acme/infra', repoId: '3' },
      { repoFullName: 'acme/infra', repoId: '4', provider: 'gitlab' }
    ])

    expect(await workspaces.consoleSecondaryRoot(agent, 'acme/shared')).toBeUndefined()
    expect(await workspaces.consoleSecondaryRoot(agent, 'Acme/shared')).toBeUndefined()
    expect(await workspaces.consoleSecondaryRoot(agent, 'acme/infra')).toBeUndefined()
    // Case-insensitive as before when only one host holds the name.
    expect(
      await workspaces.consoleSecondaryRoot(agentFixture([{ repoFullName: 'acme/infra', repoId: '3' }]), 'ACME/INFRA')
    ).toMatchObject({ repoId: '3' })
  })

  it('refuses a GitLab row that cannot place a subtree, and a GitHub row squatting the `_gitlab` owner', () => {
    const agent = agentFixture([
      { repoFullName: 'group/project', repoId: '0', provider: 'gitlab' },
      { repoFullName: 'group/project', repoId: '../1', provider: 'gitlab' },
      { repoFullName: 'project', repoId: '2', provider: 'gitlab' },
      { repoFullName: 'group/../project', repoId: '3', provider: 'gitlab' },
      { repoFullName: '_gitlab/4', repoId: '4' },
      { repoFullName: 'group/project', repoId: '5', provider: 'gitlab' }
    ])

    expect(workspaces.secondaryRoots(agent).map((root) => root.subtreeName)).toEqual(['_gitlab/5'])
  })
})

describe('secondary root materialization', () => {
  it('clones each root at the remote HEAD it actually reports and records that branch', async () => {
    const agent = agentFixture([
      { repoFullName: 'example-co/shared-library', repoId: '815' },
      { repoFullName: 'acme/infra', repoId: '42' }
    ])
    // Neither remote is on `main`: the branch has to come from `ls-remote --symref`, not a default.
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'release/v2' })

    const cwd = await workspaces.prepareWorkspace(agent)

    const home = workspaces.agentRootFor(agent)
    expect(existsSync(join(home, 'repos', 'acme', 'infra', 'checkout', '.git'))).toBe(true)
    expect(materialization(agent, 'acme/infra')).toEqual({
      provider: 'github',
      repoId: '42',
      repoFullName: 'acme/infra',
      branch: 'trunk'
    })
    expect(materialization(agent, 'example-co/shared-library')).toEqual({
      provider: 'github',
      repoId: '815',
      repoFullName: 'example-co/shared-library',
      branch: 'release/v2'
    })
    expect((await workspaces.readySecondaryRoots(agent)).map((root) => [root.repoFullName, root.branch])).toEqual([
      ['acme/infra', 'trunk'],
      ['example-co/shared-library', 'release/v2']
    ])
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([
      realpathSync(join(home, 'repos', 'acme', 'infra', 'checkout')),
      realpathSync(join(home, 'repos', 'example-co', 'shared-library', 'checkout'))
    ])
  })

  it('materializes a GitLab project under `_gitlab/<id>` and hands it out under its own path', async () => {
    const project = { repoFullName: 'example-group/sub/example-project', repoId: '4455667', provider: 'gitlab' }
    const agent = agentFixture([project])
    serveAll(agent, { 'example-group/sub/example-project': 'develop' })

    const cwd = await workspaces.prepareWorkspace(agent)

    const checkout = join(workspaces.agentRootFor(agent), 'repos', '_gitlab', '4455667', 'checkout')
    expect(existsSync(join(checkout, '.git'))).toBe(true)
    expect(git(checkout, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('develop')
    expect(materialization(agent, '_gitlab/4455667')).toEqual({
      provider: 'gitlab',
      repoId: '4455667',
      repoFullName: 'example-group/sub/example-project',
      branch: 'develop'
    })
    // Agent-run git in this checkout presents its placeholder on the GitLab instance, never on github.com.
    const pinned = git(checkout, ['config', '--get-all', 'credential.https://gitlab.com.helper'])
    expect(pinned).toContain('AC_CODEHOST_CREDENTIAL')
    expect(pinned).not.toContain(SHIM)
    expect(git(checkout, ['config', '--get', 'credential.https://gitlab.com.useHttpPath']).trim()).toBe('true')
    expect(() => git(checkout, ['config', '--get-all', 'credential.https://github.com.helper'])).toThrow()
    // The session gets the directory, and its standing context names it by the project's own path.
    const ready = await workspaces.readySecondaryRoots(agent)
    expect(ready.map((root) => [root.repoFullName, root.branch])).toEqual([
      ['example-group/sub/example-project', 'develop']
    ])
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([realpathSync(checkout)])
    expect(buildWorkspaceRootsAppend(ready)).toContain(
      `- ${realpathSync(checkout)} — example-group/sub/example-project (develop)`
    )
  })

  it('converges and pulls an existing checkout instead of cloning it again', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    const checkout = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout')
    writeFileSync(join(checkout, 'local-note.txt'), 'kept across sessions\n')
    // A historical origin the convergence has to repoint at the authorized URL.
    git(checkout, ['remote', 'set-url', 'origin', 'https://github.com/acme/infra-old.git'])

    await workspaces.prepareWorkspace(agent)

    expect(existsSync(join(checkout, 'local-note.txt'))).toBe(true)
    expect(git(checkout, ['remote', 'get-url', 'origin']).trim()).toBe('https://github.com/acme/infra')
    expect((await workspaces.readySecondaryRoots(agent)).map((root) => root.repoFullName)).toEqual(['acme/infra'])
  })

  it('publishes the clone only after its attestation, so a checkout is never left unattributable', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })

    await workspaces.prepareWorkspace(agent)

    // Every state a crash can leave: no checkout, or a checkout WITH its record. The record is
    // written before the staged clone is moved into place, so the pair cannot land the other way.
    const subtree = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra')
    expect(existsSync(join(subtree, '.materialization.json'))).toBe(true)
    expect(readdirSync(subtree).filter((entry) => entry.startsWith('checkout.clone-'))).toEqual([])
  })

  it('withholds an unattributable checkout rather than re-attesting it from its origin', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    const subtree = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra')
    // An origin still names the SLUG, which is exactly what a reused name keeps — so a checkout
    // with no record stays withheld even though its origin matches the row.
    rmSync(join(subtree, '.materialization.json'))

    await workspaces.prepareWorkspace(agent)

    expect(await workspaces.readySecondaryRoots(agent)).toEqual([])
    expect(existsSync(join(subtree, '.materialization.json'))).toBe(false)
    expect(existsSync(join(subtree, 'checkout', '.git'))).toBe(true)
  })

  it('leaves a half-staged clone from an interrupted attempt alone', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const subtree = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra')
    mkdirSync(join(subtree, 'checkout.clone-8a1f9c02-0000-4000-8000-000000000000'), { recursive: true })
    writeFileSync(join(subtree, 'checkout.clone-8a1f9c02-0000-4000-8000-000000000000', 'partial.txt'), 'half\n')

    await workspaces.prepareWorkspace(agent)

    expect((await workspaces.readySecondaryRoots(agent)).map((root) => root.repoFullName)).toEqual(['acme/infra'])
    expect(existsSync(join(subtree, 'checkout.clone-8a1f9c02-0000-4000-8000-000000000000', 'partial.txt'))).toBe(true)
  })

  it('skips a checkout that does not attest the row repository id, and removes nothing', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    const subtree = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra')
    const recorded = materialization(agent, 'acme/infra') as object
    writeFileSync(join(subtree, '.materialization.json'), JSON.stringify({ ...recorded, repoId: '999' }))

    const cwd = await workspaces.prepareWorkspace(agent)

    expect(await workspaces.readySecondaryRoots(agent)).toEqual([])
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([])
    // Retirement, never deletion (decision 12): the checkout is left exactly where it was.
    expect(existsSync(join(subtree, 'checkout', '.git'))).toBe(true)
    expect(readdirSync(subtree).sort()).toEqual(['.materialization.json', 'checkout'])
  })

  it('omits a root whose clone fails and still prepares the session', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    // Only one remote is reachable; the other's clone URL resolves to nothing.
    serveAll(agent, { 'acme/infra': 'trunk' })

    const cwd = await workspaces.prepareWorkspace(agent)

    expect(cwd).toBe(realpathSync(agent.workspace.path))
    expect((await workspaces.readySecondaryRoots(agent)).map((root) => root.repoFullName)).toEqual(['acme/infra'])
    expect(
      existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'shared-library', 'checkout', '.git'))
    ).toBe(false)
  })

  it('coalesces two sessions racing into the same root', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })

    const [first, second] = await Promise.all([workspaces.prepareWorkspace(agent), workspaces.prepareWorkspace(agent)])

    expect(second).toBe(first)
    expect((await workspaces.readySecondaryRoots(agent)).map((root) => root.repoFullName)).toEqual(['acme/infra'])
  })

  it('warms each root’s own credential, so a scratch agent with none of its own still materializes them', async () => {
    const agent = agentFixture(
      [
        { repoFullName: 'acme/infra', repoId: '42' },
        { repoFullName: 'example-group/sub/example-project', repoId: '4455667', provider: 'gitlab' }
      ],
      { mode: 'from-scratch' }
    )
    serveAll(agent, { 'acme/infra': 'trunk', 'example-group/sub/example-project': 'develop' })
    refuseWorkspacePreWarm = true

    await workspaces.prepareWorkspace(agent)

    // The remote HEAD lookup and the clone each warm the repository they reach, never the workspace.
    expect(preWarms).toEqual([
      'clone github:42 acme/infra',
      'clone github:42 acme/infra',
      'clone gitlab:4455667 example-group/sub/example-project',
      'clone gitlab:4455667 example-group/sub/example-project'
    ])
    expect((await workspaces.readySecondaryRoots(agent)).map((root) => [root.repoFullName, root.branch])).toEqual([
      ['acme/infra', 'trunk'],
      ['example-group/sub/example-project', 'develop']
    ])
  })
})

describe('submodule roots (decision 11)', () => {
  it('withholds a root the primary already carries as a submodule', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' }, { primary: gitmodulesFor('acme/infra') })

    const cwd = await workspaces.prepareWorkspace(agent)

    expect(await workspaces.readySecondaryRoots(agent)).toEqual([])
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([])
    // Not handed out AND not cloned: the parent's own submodule path is where it is reachable.
    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout'))).toBe(false)
  })

  it('withholds a root an earlier secondary carries as a submodule', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    // `acme/infra` sorts first, so its `.gitmodules` is read before the root it names is considered.
    serveAll(
      agent,
      { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' },
      { 'acme/infra': gitmodulesFor('example-co/shared-library') }
    )

    await workspaces.prepareWorkspace(agent)

    expect((await workspaces.readySecondaryRoots(agent)).map((root) => root.repoFullName)).toEqual(['acme/infra'])
    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'shared-library', 'checkout'))).toBe(
      false
    )
  })
})

describe('additionalWorkspaceDirectories with secondary roots', () => {
  it('widens an agentDir cwd and appends the roots for a shared-isolation session', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { agentDir: 'services/api' })
    useSeamRunner()
    const primary = bareRepo('primary-with-subdir', 'main')
    const seed = join(tempRoot('ac-secondary-seed-'), 'seed')
    git(join(seed, '..'), ['clone', '-q', primary, seed])
    mkdirSync(join(seed, 'services', 'api'), { recursive: true })
    writeFileSync(join(seed, 'services', 'api', 'index.ts'), 'export {}\n')
    git(seed, ['add', '-A'])
    git(seed, ['commit', '-q', '-m', 'subdir'])
    git(seed, ['push', '-q', 'origin', 'main'])
    serve(workspaces.primaryRoot(agent).cloneUrl, primary)
    serve(workspaces.secondaryRoots(agent)[0]!.cloneUrl, bareRepo('acme-infra', 'trunk'))

    const cwd = await workspaces.prepareWorkspace(agent)

    expect(cwd).toBe(realpathSync(join(agent.workspace.path, 'services', 'api')))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([
      realpathSync(agent.workspace.path),
      realpathSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout'))
    ])
  })

  it('hands a session-isolated session each root at its own per-session worktree', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'release/v2' })
    const request = { sessionKey: 'session-a', isolation: 'session' as const }

    const cwd = await workspaces.prepareSessionWorkspace(agent, request)

    // The SAME id across every root of one session, which is what makes the set removable as one.
    const id = workspaces.sessionWorktreeId('session-a')
    const subtree = (repoFullName: string) => join(workspaces.agentRootFor(agent), 'repos', ...repoFullName.split('/'))
    const worktree = (repoFullName: string) => join(subtree(repoFullName), 'worktrees', id)
    expect(cwd).toBe(realpathSync(workspaces.sessionWorktreePath(agent, 'session-a')))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
      realpathSync(worktree('acme/infra')),
      realpathSync(worktree('example-co/shared-library'))
    ])
    // Each at its own default branch, and never the shared checkout a session-isolated agent asked
    // not to be given.
    expect(git(worktree('acme/infra'), ['rev-parse', 'HEAD']).trim()).toBe(
      git(join(subtree('acme/infra'), 'checkout'), ['rev-parse', 'refs/remotes/origin/trunk']).trim()
    )
    expect((await workspaces.readySecondaryRoots(agent, request)).map((root) => [root.path, root.branch])).toEqual([
      [realpathSync(worktree('acme/infra')), 'trunk'],
      [realpathSync(worktree('example-co/shared-library')), 'release/v2']
    ])
    // The shared view of the same prepared set still names the checkouts.
    expect((await workspaces.readySecondaryRoots(agent, { isolation: 'shared' })).map((root) => root.path)).toEqual([
      realpathSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout')),
      realpathSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'shared-library', 'checkout'))
    ])
  })

  it('gives a from-scratch agent secondary worktrees while its scratch directory stays the cwd', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { mode: 'from-scratch' })
    serveAll(agent, { 'acme/infra': 'trunk' })
    const request = { sessionKey: 'session-a', isolation: 'session' as const }

    const cwd = await workspaces.prepareSessionWorkspace(agent, request)

    expect(cwd).toBe(agent.workspace.path)
    const worktree = join(
      workspaces.agentRootFor(agent),
      'repos',
      'acme',
      'infra',
      'worktrees',
      workspaces.sessionWorktreeId('session-a')
    )
    expect(existsSync(join(worktree, '.git'))).toBe(true)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([realpathSync(worktree)])
  })

  it('omits a root whose session worktree cannot be created and still prepares the session', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    // A symlinked worktrees parent is refused for a secondary exactly as it is for the primary.
    const subtree = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra')
    symlinkSync(tempRoot('ac-secondary-elsewhere-'), join(subtree, 'worktrees'), 'dir')
    const request = { sessionKey: 'session-a', isolation: 'session' as const }

    const cwd = await workspaces.prepareSessionWorkspace(agent, request)

    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
      realpathSync(
        join(
          workspaces.agentRootFor(agent),
          'repos',
          'example-co',
          'shared-library',
          'worktrees',
          workspaces.sessionWorktreeId('session-a')
        )
      )
    ])
  })

  it('hands the roots to a from-scratch agent, which has no checkout of its own', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { mode: 'from-scratch' })
    serveAll(agent, { 'acme/infra': 'trunk' })

    const cwd = await workspaces.prepareWorkspace(agent)

    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([
      realpathSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout'))
    ])
  })
})

describe('sandbox write roots', () => {
  it('grants the secondary and on-demand clone parents to every sandboxed agent, scratch workspaces included', () => {
    const repo = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    const scratch = agentFixture([], { mode: 'from-scratch' })

    // A row added or made on-demand under a long-lived host must already be inside the boundary, so the PARENTS are granted.
    expect(workspaces.trustedWorkspaceWriteRoots(repo)).toEqual([
      join(workspaces.agentRootFor(repo), 'worktrees'),
      join(workspaces.agentRootFor(repo), 'repos'),
      join(workspaces.agentRootFor(repo), 'clones'),
      join(workspaces.agentRootFor(repo), 'files')
    ])
    expect(workspaces.trustedWorkspaceWriteRoots(scratch)).toEqual([
      join(workspaces.agentRootFor(scratch), 'repos'),
      join(workspaces.agentRootFor(scratch), 'clones'),
      join(workspaces.agentRootFor(scratch), 'files')
    ])
  })
})

describe('materialization modes (decisions 13 and 20)', () => {
  const ROWS: AdditionalRepoRow[] = [
    { repoFullName: 'acme/infra', repoId: '42' },
    { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }
  ]

  it('checks out only the `always` rows and hands each session an empty directory to clone the rest into', async () => {
    const agent = agentFixture(ROWS)
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const home = workspaces.agentRootFor(agent)
    const shared = { sessionKey: 'session-shared', isolation: 'shared' as const }
    const isolated = { sessionKey: 'session-own', isolation: 'session' as const }

    const sharedCwd = await workspaces.prepareSessionWorkspace(agent, shared)
    restoreAuthorizedOrigins(agent)
    const isolatedCwd = await workspaces.prepareSessionWorkspace(agent, isolated)

    // Nothing of the on-demand row was cloned on either tier, nor its credential warmed.
    expect(existsSync(join(home, 'repos', 'example-co'))).toBe(false)
    expect(preWarms.filter((line) => line.includes('shared-library'))).toEqual([])
    expect(readdirSync(clonesOf(agent, 'session-shared'))).toEqual([])
    expect(readdirSync(clonesOf(agent, 'session-own'))).toEqual([])
    expect(await workspaces.additionalWorkspaceDirectories(agent, sharedCwd, shared)).toEqual([
      realpathSync(join(home, 'repos', 'acme', 'infra', 'checkout')),
      realpathSync(clonesOf(agent, 'session-shared'))
    ])
    expect(await workspaces.additionalWorkspaceDirectories(agent, isolatedCwd, isolated)).toEqual([
      realpathSync(join(home, 'repos', 'acme', 'infra', 'worktrees', workspaces.sessionWorktreeId('session-own'))),
      realpathSync(clonesOf(agent, 'session-own'))
    ])
    // The standing context reads the same answer, with the host's own clone URL.
    expect(await workspaces.sessionOnDemandClones(agent, isolated)).toEqual({
      path: realpathSync(clonesOf(agent, 'session-own')),
      repositories: [
        { repoFullName: 'example-co/shared-library', cloneUrl: 'https://github.com/example-co/shared-library' }
      ]
    })
  })

  it('finds the finished clones of authorized repositories a session made on demand, and nothing else there', async () => {
    const agent = agentFixture(ROWS, {
      additionalInstallations: [{ accountLogin: 'example-org' }, { accountLogin: 'acme' }]
    })
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const isolated = { sessionKey: 'session-own', isolation: 'session' as const }
    await workspaces.prepareSessionWorkspace(agent, isolated)
    const clones = clonesOf(agent, 'session-own')
    expect(await workspaces.sessionOnDemandCheckouts(agent, isolated)).toEqual([])
    const cloneInto = (owner: string, repo: string): string => {
      const path = join(clones, owner, repo)
      git(clones, ['clone', '-q', bareRepo(repo, 'main'), path])
      return path
    }
    // A row on demand, matched whatever case the agent cloned it under, and a repository of a granted account.
    const library = cloneInto('Example-Co', 'Shared-Library')
    const granted = cloneInto('example-org', 'tools')
    // An `always` row is already a root of the session, even in a granted account, and an unauthorized repository is not task work.
    cloneInto('acme', 'infra')
    cloneInto('elsewhere', 'public')
    mkdirSync(join(clones, 'example-org', 'notes'))
    writeFileSync(join(clones, 'example-org', 'README'), 'not a clone\n')
    symlinkSync(granted, join(clones, 'example-org', 'linked'))
    // A clone still checking out has no index yet, so every tracked file would read as deleted.
    rmSync(join(cloneInto('example-org', 'partial'), '.git', 'index'))

    expect(await workspaces.sessionOnDemandCheckouts(agent, isolated)).toEqual([
      { path: realpathSync(library), repoFullName: 'example-co/shared-library' },
      { path: realpathSync(granted), repoFullName: 'example-org/tools' }
    ])
  })

  it('leaves an agent whose rows are all `always` as it was: no clone directory, the same hand-out', async () => {
    const legacy = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    const explicit = {
      ...legacy,
      workspace: {
        ...legacy.workspace,
        additionalRepos: [{ repoFullName: 'acme/infra', repoId: '42', materialize: 'always' }]
      }
    } as Agent
    serveAll(legacy, { 'acme/infra': 'trunk' })
    const request = { sessionKey: 'session-a', isolation: 'session' as const }

    const cwd = await workspaces.prepareSessionWorkspace(explicit, request)

    expect(existsSync(join(workspaces.agentRootFor(legacy), 'clones'))).toBe(false)
    expect(await workspaces.sessionOnDemandClones(explicit, request)).toBeUndefined()
    const handed = [
      realpathSync(
        join(
          workspaces.agentRootFor(legacy),
          'repos',
          'acme',
          'infra',
          'worktrees',
          workspaces.sessionWorktreeId('session-a')
        )
      )
    ]
    expect(await workspaces.additionalWorkspaceDirectories(explicit, cwd, request)).toEqual(handed)
    expect(await workspaces.additionalWorkspaceDirectories(legacy, cwd, request)).toEqual(handed)
  })

  it('treats a `decision` row as on demand for a session that selected nothing', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42', materialize: 'decision' }], {
      mode: 'from-scratch'
    })
    serveAll(agent, { 'acme/infra': 'trunk' })
    const request = { sessionKey: 'session-a', isolation: 'shared' as const }

    const cwd = await workspaces.prepareSessionWorkspace(agent, request)

    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos'))).toBe(false)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
      realpathSync(clonesOf(agent, 'session-a'))
    ])
  })
})

describe('the repository selector’s roots (decisions 15, 17 and 19)', () => {
  const ROWS: AdditionalRepoRow[] = [
    { repoFullName: 'acme/infra', repoId: '42', materialize: 'decision' },
    { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'decision' }
  ]
  const INFRA = { provider: 'github' as const, repoFullName: 'acme/infra', repoId: '42' }
  const onDemandNames = async (agent: Agent, scope: { sessionKey: string; isolation: 'shared' | 'session' }) =>
    (await workspaces.sessionOnDemandClones(agent, scope))?.repositories.map((repo) => repo.repoFullName)

  it('checks a selected row out for the session that selected it alone, on the shared and worktree tiers, and lists the rest on demand', async () => {
    const agent = agentFixture(ROWS)
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const home = workspaces.agentRootFor(agent)
    const shared = { sessionKey: 'session-selected-shared', isolation: 'shared' as const }
    const plain = { sessionKey: 'session-selected-plain', isolation: 'shared' as const }
    const isolated = { sessionKey: 'session-selected-own', isolation: 'session' as const }
    workspaces.setSessionSelection(shared.sessionKey, [INFRA])
    workspaces.setSessionSelection(isolated.sessionKey, [INFRA])

    const sharedCwd = await workspaces.prepareSessionWorkspace(agent, shared)
    const handedShared = [
      realpathSync(join(home, 'repos', 'acme', 'infra', 'checkout')),
      realpathSync(clonesOf(agent, shared.sessionKey))
    ]
    expect(await workspaces.additionalWorkspaceDirectories(agent, sharedCwd, shared)).toEqual(handedShared)
    expect(await onDemandNames(agent, shared)).toEqual(['example-co/shared-library'])
    // The prompt names the selected root as a root and the other row by name, on demand.
    const block = buildWorkspaceRootsAppend(
      await workspaces.sessionAdditionalRoots(agent, shared),
      await workspaces.sessionOnDemandClones(agent, shared)
    )
    expect(block).toContain(`${handedShared[0]} — acme/infra (trunk)`)
    expect(block).toContain('Authorized but not checked out: example-co/shared-library.')

    // A session that selected nothing shares the agent, not the root: both rows stay on demand for it.
    restoreAuthorizedOrigins(agent)
    const plainCwd = await workspaces.prepareSessionWorkspace(agent, plain)
    expect(await workspaces.additionalWorkspaceDirectories(agent, plainCwd, plain)).toEqual([
      realpathSync(clonesOf(agent, plain.sessionKey))
    ])
    expect(await onDemandNames(agent, plain)).toEqual(['acme/infra', 'example-co/shared-library'])
    // ...and its preparation did not take the first session's root away from it.
    expect(await workspaces.additionalWorkspaceDirectories(agent, sharedCwd, shared)).toEqual(handedShared)

    restoreAuthorizedOrigins(agent)
    const isolatedCwd = await workspaces.prepareSessionWorkspace(agent, isolated)
    expect(await workspaces.additionalWorkspaceDirectories(agent, isolatedCwd, isolated)).toEqual([
      realpathSync(
        join(home, 'repos', 'acme', 'infra', 'worktrees', workspaces.sessionWorktreeId(isolated.sessionKey))
      ),
      realpathSync(clonesOf(agent, isolated.sessionKey))
    ])
    expect(await onDemandNames(agent, isolated)).toEqual(['example-co/shared-library'])
    expect(existsSync(join(home, 'repos', 'example-co'))).toBe(false)
  })

  it('builds a selected roster repository’s root without a row, through the host’s own placement', async () => {
    const agent = agentFixture(ROWS)
    serveAll(agent, { 'acme/infra': 'trunk' })
    serve('https://github.com/example-co/tools', bareRepo('example-co-tools', 'main'))
    const scope = { sessionKey: 'session-selected-roster', isolation: 'shared' as const }
    workspaces.setSessionSelection(scope.sessionKey, [
      { provider: 'github', repoFullName: 'example-co/tools', repoId: '900' }
    ])

    const cwd = await workspaces.prepareSessionWorkspace(agent, scope)

    const home = workspaces.agentRootFor(agent)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, scope)).toEqual([
      realpathSync(join(home, 'repos', 'example-co', 'tools', 'checkout')),
      realpathSync(clonesOf(agent, scope.sessionKey))
    ])
    expect(materialization(agent, 'example-co/tools')).toEqual({
      provider: 'github',
      repoId: '900',
      repoFullName: 'example-co/tools',
      branch: 'main'
    })
    expect(preWarms).toContain('clone github:900 example-co/tools')
    // The rows it did not select stay on demand by name; a roster repository has no row to list.
    expect(await onDemandNames(agent, scope)).toEqual(['acme/infra', 'example-co/shared-library'])
  })

  it('builds a selected GitLab group project’s root by its id, asking for its credential by the same id', async () => {
    const agent = agentFixture([], {
      additionalInstallations: [{ provider: 'gitlab', accountLogin: 'example-group', materialize: 'decision' }]
    })
    serveAll(agent, {})
    serve('https://gitlab.com/example-group/platform/cli', bareRepo('example-group-cli', 'main'))
    const scope = { sessionKey: 'session-selected-group', isolation: 'shared' as const }
    workspaces.setSessionSelection(scope.sessionKey, [
      { provider: 'gitlab', repoFullName: 'example-group/platform/cli', repoId: '7002' }
    ])

    const cwd = await workspaces.prepareSessionWorkspace(agent, scope)

    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, scope)).toContain(
      realpathSync(join(workspaces.agentRootFor(agent), 'repos', '_gitlab', '7002', 'checkout'))
    )
    expect(materialization(agent, '_gitlab/7002')).toMatchObject({
      provider: 'gitlab',
      repoId: '7002',
      repoFullName: 'example-group/platform/cli'
    })
    expect(preWarms).toContain('clone gitlab:7002 example-group/platform/cli')
  })
})

describe('installation grants are on demand (agent-multi-repo-authorization.md decision 10)', () => {
  const GRANTS = [
    { accountLogin: 'example-co', materialize: 'decision' as const },
    { accountLogin: 'acme' },
    { provider: 'gitlab', accountLogin: 'example-group' }
  ]
  const EXPECTED = [
    {
      hostName: 'GitHub',
      accountLogin: 'acme',
      repoFullName: 'acme/<repo>',
      cloneUrl: 'https://github.com/acme/<repo>'
    },
    {
      hostName: 'GitHub',
      accountLogin: 'example-co',
      repoFullName: 'example-co/<repo>',
      cloneUrl: 'https://github.com/example-co/<repo>'
    },
    {
      hostName: 'GitLab',
      accountLogin: 'example-group',
      group: true,
      repoFullName: 'example-group/<repo>',
      cloneUrl: 'https://git.example.test/example-group/<repo>.git'
    }
  ]

  it('hands a grant-only agent’s sessions a clone directory on the shared and worktree tiers, `decision` included, with each host’s own URL', async () => {
    const agent = agentFixture([], {
      mode: 'from-scratch',
      gitlabHost: 'https://git.example.test',
      additionalInstallations: GRANTS
    })
    serveAll(agent, {})
    const shared = { sessionKey: 'session-shared', isolation: 'shared' as const }
    const isolated = { sessionKey: 'session-own', isolation: 'session' as const }

    const sharedCwd = await workspaces.prepareSessionWorkspace(agent, shared)
    const isolatedCwd = await workspaces.prepareSessionWorkspace(agent, isolated)

    // A grant is never expanded into roots: nothing was cloned.
    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos'))).toBe(false)
    expect(await workspaces.additionalWorkspaceDirectories(agent, sharedCwd, shared)).toEqual([
      realpathSync(clonesOf(agent, 'session-shared'))
    ])
    expect(await workspaces.additionalWorkspaceDirectories(agent, isolatedCwd, isolated)).toEqual([
      realpathSync(clonesOf(agent, 'session-own'))
    ])
    expect(await workspaces.sessionOnDemandClones(agent, isolated)).toEqual({
      path: realpathSync(clonesOf(agent, 'session-own')),
      repositories: [],
      installations: EXPECTED
    })
    // What the retention prefilter asks before it binds anything.
    expect(workspaces.mayOwnOnDemandClones(agent, 'session-never-opened')).toBe(true)
  })

  it('places a GitLab subgroup’s clones under its top group, and keeps a nested path to hosts with groups', async () => {
    const agent = agentFixture([], {
      mode: 'from-scratch',
      gitlabHost: 'https://git.example.test',
      additionalInstallations: [
        { provider: 'gitlab', accountLogin: 'example-group/platform' },
        { provider: 'github', accountLogin: 'acme/nested' }
      ]
    })
    serveAll(agent, {})
    const request = { sessionKey: 'session-nested', isolation: 'session' as const }
    await workspaces.prepareSessionWorkspace(agent, request)

    expect((await workspaces.sessionOnDemandClones(agent, request))?.installations).toEqual([
      {
        hostName: 'GitLab',
        accountLogin: 'example-group/platform',
        group: true,
        repoFullName: 'example-group/platform/<repo>',
        cloneUrl: 'https://git.example.test/example-group/platform/<repo>.git'
      }
    ])
    const clone = join(clonesOf(agent, 'session-nested'), 'example-group', 'cli')
    mkdirSync(join(clone, '.git'), { recursive: true })
    writeFileSync(join(clone, '.git', 'index'), '')
    expect(await workspaces.sessionOnDemandCheckouts(agent, request)).toEqual([
      { path: realpathSync(clone), repoFullName: 'example-group/cli' }
    ])
  })

  it('lists rows and grants together, and skips a grant its host cannot address', async () => {
    const agent = agentFixture(
      [{ repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }],
      {
        additionalInstallations: [{ accountLogin: 'acme' }, { provider: 'example-host', accountLogin: 'acme' }]
      }
    )
    serveAll(agent, {})
    const request = { sessionKey: 'session-a', isolation: 'session' as const }

    await workspaces.prepareSessionWorkspace(agent, request)

    expect(await workspaces.sessionOnDemandClones(agent, request)).toEqual({
      path: realpathSync(clonesOf(agent, 'session-a')),
      repositories: [
        { repoFullName: 'example-co/shared-library', cloneUrl: 'https://github.com/example-co/shared-library' }
      ],
      installations: [EXPECTED[0]]
    })
  })

  it('keeps an agent with only `always` rows and no grant as it was', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { additionalInstallations: [] })
    serveAll(agent, { 'acme/infra': 'trunk' })
    const request = { sessionKey: 'session-a', isolation: 'shared' as const }

    const cwd = await workspaces.prepareSessionWorkspace(agent, request)

    expect(existsSync(join(workspaces.agentRootFor(agent), 'clones'))).toBe(false)
    expect(await workspaces.sessionOnDemandClones(agent, request)).toBeUndefined()
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
      realpathSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout'))
    ])
    expect(workspaces.mayOwnOnDemandClones(agent, 'session-never-opened')).toBe(false)
  })
})

describe('an on-demand clone directory is retired with its session (decision 20)', () => {
  const agentOnDemand = () =>
    agentFixture([{ repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }])

  /** What the agent does with the directory it was handed: a clone of its own, at `<owner>/<repo>`. */
  async function cloneInto(agent: Agent, sessionKey: string, isolation: 'shared' | 'session'): Promise<string> {
    await workspaces.prepareSessionWorkspace(agent, { sessionKey, isolation })
    restoreAuthorizedOrigins(agent)
    git(clonesOf(agent, sessionKey), [
      'clone',
      '-q',
      remotes.get('https://github.com/example-co/shared-library')!,
      join('example-co', 'shared-library')
    ])
    return join(clonesOf(agent, sessionKey), 'example-co', 'shared-library')
  }

  it('removes clean, pushed clones with the session and keeps uncommitted work, local commits and stray files', async () => {
    const agent = agentOnDemand()
    serveAll(agent, { 'example-co/shared-library': 'main' })

    await cloneInto(agent, 'session-clean', 'session')
    expect(await workspaces.removeSessionWorktree(agent, 'session-clean')).toEqual({ outcome: 'removed' })
    expect(existsSync(clonesOf(agent, 'session-clean'))).toBe(false)

    const dirty = await cloneInto(agent, 'session-dirty', 'session')
    writeFileSync(join(dirty, 'notes.txt'), 'unsaved\n')
    // The primary's worktree went, which is what `partial` tells the caller.
    expect(await workspaces.removeSessionWorktree(agent, 'session-dirty')).toEqual({
      outcome: 'retained',
      reason: 'dirty',
      partial: true
    })
    expect(existsSync(join(dirty, 'notes.txt'))).toBe(true)

    const committed = await cloneInto(agent, 'session-committed', 'session')
    writeFileSync(join(committed, 'feature.txt'), 'work\n')
    git(committed, ['add', '-A'])
    git(committed, ['commit', '-q', '-m', 'local only'])
    expect(await workspaces.removeOnDemandClones(agent, 'session-committed')).toEqual({
      outcome: 'retained',
      reason: 'unique-commits'
    })

    await cloneInto(agent, 'session-stray', 'session')
    writeFileSync(join(clonesOf(agent, 'session-stray'), 'scratch.md'), 'kept\n')
    expect(await workspaces.removeOnDemandClones(agent, 'session-stray')).toEqual({
      outcome: 'retained',
      reason: 'dirty'
    })
    expect(existsSync(join(clonesOf(agent, 'session-stray'), 'scratch.md'))).toBe(true)
  })

  it('judges a shared session’s directory too, and keeps it in scope once the rows stop naming one', async () => {
    const agent = agentOnDemand()
    serveAll(agent, { 'example-co/shared-library': 'main' })
    await cloneInto(agent, 'session-shared', 'shared')
    const none = { ...agent, workspace: { ...agent.workspace, additionalRepos: [] } } as Agent

    // What the retention prefilter asks before it binds anything: the rows, else this disk.
    expect(workspaces.mayOwnOnDemandClones(agent, 'session-never-opened')).toBe(true)
    expect(workspaces.mayOwnOnDemandClones(none, 'session-shared')).toBe(true)
    expect(workspaces.mayOwnOnDemandClones(none, 'session-never-opened')).toBe(false)
    expect(await workspaces.removeOnDemandClones(none, 'session-shared')).toEqual({ outcome: 'removed' })
    expect(existsSync(clonesOf(agent, 'session-shared'))).toBe(false)
    expect(await workspaces.removeOnDemandClones(none, 'session-shared')).toEqual({ outcome: 'absent' })
  })
})

describe('review of a secondary root (decisions 5, 6 and 11)', () => {
  /** The local bare repository standing in for one root's authorized clone URL. */
  function remoteOf(repoFullName: string): string {
    return remotes.get(`https://github.com/${repoFullName}`)!
  }

  /** The refs GitHub publishes for one pull request, seeded into a fixture remote. */
  function seedPullRequest(
    bare: string,
    branch: string,
    pullNumber: number,
    options: { merge?: boolean } = {}
  ): { base: string; head: string; merge?: string } {
    const home = tempRoot('ac-secondary-pull-')
    const seed = join(home, 'seed')
    git(home, ['clone', '-q', bare, 'seed'])
    const base = git(seed, ['rev-parse', 'HEAD']).trim()
    git(seed, ['checkout', '-q', '-b', `pull-${pullNumber}`])
    writeFileSync(join(seed, `feature-${pullNumber}.txt`), 'proposed change\n')
    git(seed, ['add', '-A'])
    git(seed, ['commit', '-q', '-m', `feature ${pullNumber}`])
    const head = git(seed, ['rev-parse', 'HEAD']).trim()
    const refs = [`${head}:refs/pull/${pullNumber}/head`]
    let merge: string | undefined
    if (options.merge !== false) {
      git(seed, ['checkout', '-q', branch])
      git(seed, ['merge', '-q', '--no-ff', '-m', `merge ${pullNumber}`, head])
      merge = git(seed, ['rev-parse', 'HEAD']).trim()
      refs.push(`${merge}:refs/pull/${pullNumber}/merge`)
    }
    // The branch itself stays where it was: a pull request is its refs, not a pushed base.
    git(seed, ['push', '-q', 'origin', ...refs])
    // The daemon fetches the base BY SHA, which a fixture remote has to allow the way GitHub does.
    git(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true'])
    return { base, head, ...(merge !== undefined ? { merge } : {}) }
  }

  function reviewRequest(
    sessionKey: string,
    repoFullName: string,
    pullNumber: number,
    pull: { base: string; head: string; merge?: string }
  ) {
    return {
      sessionKey,
      isolation: 'session' as const,
      reviewRepoFullName: repoFullName,
      review: {
        pullNumber,
        baseSha: pull.base,
        headSha: pull.head,
        ...(pull.merge !== undefined ? { mergeCommitSha: pull.merge } : {})
      }
    }
  }

  const worktreeOf = (agent: Agent, repoFullName: string, sessionKey: string) =>
    join(
      workspaces.agentRootFor(agent),
      'repos',
      ...repoFullName.split('/'),
      'worktrees',
      workspaces.sessionWorktreeId(sessionKey)
    )

  it('makes the reviewed root the cwd at the exact merge, with every other root a default-branch reference', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 7)
    const request = reviewRequest('session-review', 'acme/infra', 7, pull)

    const cwd = await workspaces.prepareSessionWorkspace(agent, request)

    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', 'session-review')))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    // The primary and the other secondary ride along, each at its own default branch.
    const primaryWorktree = realpathSync(workspaces.sessionWorktreePath(agent, 'session-review'))
    const shared = realpathSync(worktreeOf(agent, 'example-co/shared-library', 'session-review'))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([primaryWorktree, shared])
    // And the same answer without the request naming the review, which is how a session's later
    // hand-outs ask: on the worktree tier the reviewed root's own subtree attests that it took the cwd.
    const subtree = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra')
    expect(existsSync(join(subtree, `.session-cwd-${workspaces.sessionWorktreeId('session-review')}.json`))).toBe(true)
    expect(existsSync(join(workspaces.agentRootFor(agent), 'sessions'))).toBe(false)
    expect(
      await workspaces.additionalWorkspaceDirectories(agent, cwd, {
        sessionKey: 'session-review',
        isolation: 'session'
      })
    ).toEqual([primaryWorktree, shared])
    expect(
      (await workspaces.sessionAdditionalRoots(agent, { sessionKey: 'session-review', isolation: 'session' })).map(
        (root) => [root.repoFullName, root.branch]
      )
    ).toEqual([
      ['acme/primary-service', 'main'],
      ['example-co/shared-library', 'main']
    ])
    // The reviewed root is the working directory, so it is nobody's additional directory.
    expect((await workspaces.readySecondaryRoots(agent, request)).map((root) => root.repoFullName)).toEqual([
      'example-co/shared-library'
    ])
    expect(git(primaryWorktree, ['rev-parse', 'HEAD']).trim()).toBe(
      git(agent.workspace.path, ['rev-parse', 'refs/remotes/origin/main']).trim()
    )
  })

  it('keeps a resumed session in the reviewed root, in a process that never prepared it', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 17)
    const cwd = await workspaces.prepareSessionWorkspace(agent, reviewRequest('session-resume', 'acme/infra', 17, pull))
    restoreAuthorizedOrigins(agent)

    // A daemon restart or a host eviction re-prepares the SAME session from a request carrying no
    // review at all, in a manager that remembers nothing.
    const restarted = new WorkspaceManager()
    wireTestPlane(restarted, { gitRunnerFor: (_agentId, dir, abort) => new SeamRunner(dir, abort) })
    const resumed = { sessionKey: 'session-resume', isolation: 'session' as const }

    const resumedCwd = await restarted.prepareSessionWorkspace(agent, resumed)

    expect(resumedCwd).toBe(cwd)
    expect(git(resumedCwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    expect(await restarted.additionalWorkspaceDirectories(agent, resumedCwd, resumed)).toEqual([
      realpathSync(restarted.sessionWorktreePath(agent, 'session-resume')),
      realpathSync(worktreeOf(agent, 'example-co/shared-library', 'session-resume'))
    ])
  })

  it('keeps a resumed scratch-workspace session in the reviewed root, whose isolation reads shared', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { mode: 'from-scratch' })
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 19)
    const cwd = await workspaces.prepareSessionWorkspace(
      agent,
      reviewRequest('session-scratch-resume', 'acme/infra', 19, pull)
    )
    restoreAuthorizedOrigins(agent)

    // A scratch workspace has no clone to branch, so its sessions report `shared` isolation — which
    // must not send this one back to the scratch directory it never worked in.
    const restarted = new WorkspaceManager()
    wireTestPlane(restarted, { gitRunnerFor: (_agentId, dir, abort) => new SeamRunner(dir, abort) })

    const resumedCwd = await restarted.prepareSessionWorkspace(agent, {
      sessionKey: 'session-scratch-resume',
      isolation: 'shared'
    })

    expect(resumedCwd).toBe(cwd)
    expect(git(resumedCwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
  })

  it('fetches a scratch agent’s review with the reviewed repository’s own credential', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { mode: 'from-scratch' })
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 23)
    refuseWorkspacePreWarm = true

    const cwd = await workspaces.prepareSessionWorkspace(
      agent,
      reviewRequest('session-scratch-review', 'acme/infra', 23, pull)
    )

    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', 'session-scratch-review')))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    expect(preWarms).toEqual(['clone github:42 acme/infra', 'clone github:42 acme/infra', 'pull github:42 acme/infra'])
  })

  it('drops the attestation when the session degrades to a revision-only workspace', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 20)
    await workspaces.prepareSessionWorkspace(agent, reviewRequest('session-degraded', 'acme/infra', 20, pull))

    // A later delivery whose exact checkout is unavailable takes the empty daemon-owned cwd instead.
    const revisionOnly = {
      sessionKey: 'session-degraded',
      isolation: 'session' as const,
      githubReviewRevisionOnly: true as const
    }
    const cwd = await workspaces.prepareSessionWorkspace(agent, revisionOnly)

    expect(cwd).toBe(realpathSync(workspaces.sessionWorktreePath(agent, 'session-degraded')))
    // No root still claims the working directory, so the fallback cwd is accepted rather than
    // measured against a checkout the session no longer stands in.
    await expect(
      workspaces.additionalWorkspaceDirectories(agent, cwd, {
        sessionKey: 'session-degraded',
        isolation: 'session'
      })
    ).resolves.toBeDefined()
  })

  it('lets a swept session fall back to the primary, so a stale attestation captures nothing', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 18)
    await workspaces.prepareSessionWorkspace(agent, reviewRequest('session-swept', 'acme/infra', 18, pull))
    expect(await workspaces.removeSessionWorktree(agent, 'session-swept')).toEqual({ outcome: 'removed' })
    restoreAuthorizedOrigins(agent)

    const cwd = await workspaces.prepareSessionWorkspace(agent, {
      sessionKey: 'session-swept',
      isolation: 'session'
    })

    expect(cwd).toBe(realpathSync(workspaces.sessionWorktreePath(agent, 'session-swept')))
  })

  it('checks the reviewed root out at the exact head when the pull request has no merge ref', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 11, { merge: false })

    const cwd = await workspaces.prepareSessionWorkspace(agent, reviewRequest('session-head', 'acme/infra', 11, pull))

    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', 'session-head')))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.head)
  })

  it('materializes a submodule root for its own review, which ordinary sessions still never see', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' }, { primary: gitmodulesFor('acme/infra') })
    const ordinary = { sessionKey: 'session-plain', isolation: 'session' as const }
    const ordinaryCwd = await workspaces.prepareSessionWorkspace(agent, ordinary)
    expect(await workspaces.additionalWorkspaceDirectories(agent, ordinaryCwd, ordinary)).toEqual([])
    restoreAuthorizedOrigins(agent)
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 4)

    const cwd = await workspaces.prepareSessionWorkspace(agent, reviewRequest('session-sub', 'acme/infra', 4, pull))

    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', 'session-sub')))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    // Its own review gets the exact checkout; an ordinary session still reaches it only through the
    // parent's submodule path, so it is handed to nobody as an additional directory.
    expect(await workspaces.readySecondaryRoots(agent)).toEqual([])
    expect(await workspaces.additionalWorkspaceDirectories(agent, ordinaryCwd, ordinary)).toEqual([])
  })

  it('checks an on-demand repository out for its own review alone, making no other on-demand row a reference', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42', materialize: 'on-demand' },
      { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 41)
    const scope = { sessionKey: 'session-on-demand', isolation: 'session' as const }

    const cwd = await workspaces.prepareSessionWorkspace(
      agent,
      reviewRequest('session-on-demand', 'acme/infra', 41, pull)
    )

    // Decision 17: the reviewed repository is the exact cwd whatever its row says.
    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', 'session-on-demand')))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    // The primary rides along; the other on-demand row is the session's to clone, never a reference.
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, scope)).toEqual([
      realpathSync(workspaces.sessionWorktreePath(agent, 'session-on-demand')),
      realpathSync(clonesOf(agent, 'session-on-demand'))
    ])
    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co'))).toBe(false)
    expect(
      (await workspaces.sessionOnDemandClones(agent, scope))?.repositories.map((repo) => repo.repoFullName)
    ).toEqual(['example-co/shared-library'])

    // An ordinary session is handed neither: the reviewed checkout is that review's alone.
    restoreAuthorizedOrigins(agent)
    const ordinary = { sessionKey: 'session-plain', isolation: 'session' as const }
    const plainCwd = await workspaces.prepareSessionWorkspace(agent, ordinary)
    expect(await workspaces.additionalWorkspaceDirectories(agent, plainCwd, ordinary)).toEqual([
      realpathSync(clonesOf(agent, 'session-plain'))
    ])
    expect(
      (await workspaces.sessionOnDemandClones(agent, ordinary))?.repositories.map((repo) => repo.repoFullName)
    ).toEqual(['acme/infra', 'example-co/shared-library'])
  })

  it('refuses a review of a repository this agent has no root for, leaving nothing behind', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = { base: 'a'.repeat(40), head: 'b'.repeat(40) }

    await expect(
      workspaces.prepareSessionWorkspace(agent, reviewRequest('session-unknown', 'example-co/elsewhere', 9, pull))
    ).rejects.toThrow('is not a workspace root')

    // Nothing was materialized for it, and no worktree was left for the caller's fallback to remove.
    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co'))).toBe(false)
    expect(existsSync(workspaces.sessionWorktreePath(agent, 'session-unknown'))).toBe(false)
  })

  it('keeps the primary the working directory when the review names it', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/primary-service'), 'main', 12)

    const cwd = await workspaces.prepareSessionWorkspace(
      agent,
      reviewRequest('session-primary', 'acme/primary-service.git', 12, pull)
    )

    expect(cwd).toBe(realpathSync(workspaces.sessionWorktreePath(agent, 'session-primary')))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    expect(
      await workspaces.additionalWorkspaceDirectories(agent, cwd, {
        sessionKey: 'session-primary',
        isolation: 'session'
      })
    ).toEqual([realpathSync(worktreeOf(agent, 'acme/infra', 'session-primary'))])
  })

  it('hands a reviewed session the directories it was prepared with, whatever isolation a later read names', async () => {
    const agent = agentFixture(
      [
        { repoFullName: 'acme/infra', repoId: '42' },
        { repoFullName: 'example-co/shared-library', repoId: '815' }
      ],
      { mode: 'from-scratch' }
    )
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 31)

    const cwd = await workspaces.prepareSessionWorkspace(
      agent,
      reviewRequest('session-scratch', 'acme/infra', 31, pull)
    )

    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', 'session-scratch')))
    // A scratch workspace reports `shared` isolation of its own, having no clone to branch: a
    // session standing in a reviewed root is per-session whatever that report says.
    expect(
      await workspaces.additionalWorkspaceDirectories(agent, cwd, {
        sessionKey: 'session-scratch',
        isolation: 'shared'
      })
    ).toEqual([realpathSync(worktreeOf(agent, 'example-co/shared-library', 'session-scratch'))])
  })

  it('sweeps the reviewed root’s worktree and its review refs with the rest of the session', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 21)
    const cwd = await workspaces.prepareSessionWorkspace(agent, reviewRequest('session-gc', 'acme/infra', 21, pull))
    const checkout = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout')
    const id = workspaces.sessionWorktreeId('session-gc')
    expect(git(checkout, ['for-each-ref', '--format=%(refname)', `refs/agentconnect/reviews/${id}`]).trim()).not.toBe(
      ''
    )

    expect(await workspaces.removeSessionWorktree(agent, 'session-gc')).toEqual({ outcome: 'removed' })

    expect(existsSync(cwd)).toBe(false)
    expect(existsSync(workspaces.sessionWorktreePath(agent, 'session-gc'))).toBe(false)
    // The daemon-owned review refs are per root, and they go with that root's worktree.
    expect(git(checkout, ['for-each-ref', '--format=%(refname)', `refs/agentconnect/reviews/${id}`]).trim()).toBe('')
  })

  it('keeps the reviewed root the cwd whatever the selection says, with the selected root a reference beside the primary', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42', materialize: 'decision' },
      { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'decision' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    const pull = seedPullRequest(remoteOf('acme/infra'), 'trunk', 41)
    const scope = { sessionKey: 'session-selected-review', isolation: 'session' as const }
    // The selector picked the other row, not the reviewed repository (decision 17).
    workspaces.setSessionSelection(scope.sessionKey, [
      { provider: 'github', repoFullName: 'example-co/shared-library', repoId: '815' }
    ])

    const cwd = await workspaces.prepareSessionWorkspace(agent, reviewRequest(scope.sessionKey, 'acme/infra', 41, pull))

    expect(cwd).toBe(realpathSync(worktreeOf(agent, 'acme/infra', scope.sessionKey)))
    expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, scope)).toEqual([
      realpathSync(workspaces.sessionWorktreePath(agent, scope.sessionKey)),
      realpathSync(worktreeOf(agent, 'example-co/shared-library', scope.sessionKey))
    ])
    // Every row is either the cwd or selected, so there is nothing on demand and no clone directory.
    expect(await workspaces.sessionOnDemandClones(agent, scope)).toBeUndefined()
    expect(existsSync(clonesOf(agent, scope.sessionKey))).toBe(false)
  })

  describe('of a repository only an installation grant covers (agent-multi-repo-authorization.md decision 10)', () => {
    const TOOLS = 'example-co/tools'
    const TOOLS_URL = 'https://github.com/example-co/tools'

    /** An agent with one `always` row and a grant over the account the reviewed repository belongs to. */
    function grantAgent(rows: AdditionalRepoRow[] = [{ repoFullName: 'acme/infra', repoId: '42' }]): Agent {
      return agentFixture(rows, { additionalInstallations: [{ accountLogin: 'example-co' }] })
    }

    /** Serve the rows, plus the grant-covered repository no row names. */
    function serveGrant(agent: Agent, branches: Record<string, string> = { 'acme/infra': 'trunk' }): void {
      serveAll(agent, branches)
      if (!remotes.has(TOOLS_URL)) serve(TOOLS_URL, bareRepo('example-co-tools', 'main'))
    }

    /** The review the orchestrator asks for: the hook's repository, named by the hook's id since no row names it. */
    function grantReview(sessionKey: string, pullNumber: number, pull: { base: string; head: string; merge?: string }) {
      return { ...reviewRequest(sessionKey, TOOLS, pullNumber, pull), reviewRepoId: '901' }
    }

    it('checks the repository out for its own review alone, at the exact merge, handing it to no session', async () => {
      const agent = grantAgent()
      serveGrant(agent)
      const pull = seedPullRequest(remoteOf(TOOLS), 'main', 51)
      const scope = { sessionKey: 'session-grant', isolation: 'session' as const }

      const cwd = await workspaces.prepareSessionWorkspace(agent, grantReview(scope.sessionKey, 51, pull))

      expect(cwd).toBe(realpathSync(worktreeOf(agent, TOOLS, scope.sessionKey)))
      expect(git(cwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
      // Placed and attested exactly as a row's root, under the hook's own repository id.
      expect(materialization(agent, TOOLS)).toEqual({
        provider: 'github',
        repoId: '901',
        repoFullName: TOOLS,
        branch: 'main'
      })
      expect(preWarms).toContain('clone github:901 example-co/tools')
      // The primary and the row ride along; the reviewed root is the cwd, and the grant still lists by account.
      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, scope)).toEqual([
        realpathSync(workspaces.sessionWorktreePath(agent, scope.sessionKey)),
        realpathSync(worktreeOf(agent, 'acme/infra', scope.sessionKey)),
        realpathSync(clonesOf(agent, scope.sessionKey))
      ])
      expect((await workspaces.sessionAdditionalRoots(agent, scope)).map((root) => root.repoFullName)).toEqual([
        'acme/primary-service',
        'acme/infra'
      ])
      const onDemand = await workspaces.sessionOnDemandClones(agent, scope)
      expect(onDemand?.repositories).toEqual([])
      expect(onDemand?.installations?.map((grant) => grant.accountLogin)).toEqual(['example-co'])
      // Never one of the agent's roots: an ordinary session is handed the row and its clone directory alone.
      expect(workspaces.secondaryRoots(agent).map((root) => root.repoFullName)).toEqual(['acme/infra'])
      restoreAuthorizedOrigins(agent)
      const ordinary = { sessionKey: 'session-plain', isolation: 'session' as const }
      const plainCwd = await workspaces.prepareSessionWorkspace(agent, ordinary)
      expect(await workspaces.additionalWorkspaceDirectories(agent, plainCwd, ordinary)).toEqual([
        realpathSync(worktreeOf(agent, 'acme/infra', ordinary.sessionKey)),
        realpathSync(clonesOf(agent, ordinary.sessionKey))
      ])
    })

    it('keeps a resumed session in that root, in a process that never prepared it', async () => {
      const agent = grantAgent()
      serveGrant(agent)
      const pull = seedPullRequest(remoteOf(TOOLS), 'main', 53)
      const cwd = await workspaces.prepareSessionWorkspace(agent, grantReview('session-grant-resume', 53, pull))
      restoreAuthorizedOrigins(agent)
      git(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'tools', 'checkout'), [
        'remote',
        'set-url',
        'origin',
        TOOLS_URL
      ])

      // A restart re-prepares the session from a request naming no review, with only the record and attestation to go on.
      const restarted = new WorkspaceManager()
      wireTestPlane(restarted, { gitRunnerFor: (_agentId, dir, abort) => new SeamRunner(dir, abort) })
      const resumed = { sessionKey: 'session-grant-resume', isolation: 'session' as const }

      const resumedCwd = await restarted.prepareSessionWorkspace(agent, resumed)

      expect(resumedCwd).toBe(cwd)
      expect(git(resumedCwd, ['rev-parse', 'HEAD']).trim()).toBe(pull.merge)
      expect(await restarted.additionalWorkspaceDirectories(agent, resumedCwd, resumed)).toEqual([
        realpathSync(restarted.sessionWorktreePath(agent, resumed.sessionKey)),
        realpathSync(worktreeOf(agent, 'acme/infra', resumed.sessionKey)),
        realpathSync(clonesOf(agent, resumed.sessionKey))
      ])
    })

    it('keeps a row’s own root ahead of the grant covering its account', async () => {
      const agent = grantAgent([{ repoFullName: TOOLS, repoId: '77', materialize: 'on-demand' }])
      serveGrant(agent, { [TOOLS]: 'main' })
      const pull = seedPullRequest(remoteOf(TOOLS), 'main', 55)

      const cwd = await workspaces.prepareSessionWorkspace(agent, grantReview('session-row-wins', 55, pull))

      expect(cwd).toBe(realpathSync(worktreeOf(agent, TOOLS, 'session-row-wins')))
      // The row's id attests the checkout, not the hook's.
      expect(materialization(agent, TOOLS)).toMatchObject({ repoId: '77' })
    })

    it('refuses another account’s repository, a grant that is gone, and a name with no id, leaving nothing behind', async () => {
      const agent = grantAgent()
      serveGrant(agent)
      const pull = { base: 'a'.repeat(40), head: 'b'.repeat(40) }
      const revoked = { ...agent, workspace: { ...agent.workspace, additionalInstallations: [] } } as Agent

      await expect(
        workspaces.prepareSessionWorkspace(agent, {
          ...reviewRequest('session-elsewhere', 'example-org/tools', 57, pull),
          reviewRepoId: '903'
        })
      ).rejects.toThrow('is not a workspace root')
      await expect(
        workspaces.prepareSessionWorkspace(revoked, grantReview('session-revoked', 57, pull))
      ).rejects.toThrow('is not a workspace root')
      await expect(
        workspaces.prepareSessionWorkspace(agent, reviewRequest('session-unnamed', TOOLS, 57, pull))
      ).rejects.toThrow('is not a workspace root')

      expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-org'))).toBe(false)
      expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co'))).toBe(false)
    })

    it('retires the checkout as an on-demand row’s: kept while its session’s worktree lives, removed once that goes', async () => {
      const agent = grantAgent()
      serveGrant(agent)
      const pull = seedPullRequest(remoteOf(TOOLS), 'main', 59)
      await workspaces.prepareSessionWorkspace(agent, grantReview('session-grant-gc', 59, pull))

      // No `always` row names it, so it is retired from the start, like an on-demand row's review checkout.
      const retired = (await workspaces.retiredSecondaryRoots(agent)).find((root) => root.subtreeName === TOOLS)
      expect(retired).toMatchObject({ repoId: '901' })
      expect(await workspaces.removeRetiredSecondaryRoot(agent, retired!)).toEqual({
        outcome: 'retained',
        reason: 'worktrees'
      })

      expect(await workspaces.removeSessionWorktree(agent, 'session-grant-gc')).toEqual({ outcome: 'removed' })
      expect(await workspaces.removeRetiredSecondaryRoot(agent, retired!)).toEqual({ outcome: 'removed' })
      expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'tools'))).toBe(false)
    })
  })
})

describe('removeSessionWorktree across every root (decision 4)', () => {
  it('removes the primary and every secondary worktree of one session', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-a', isolation: 'session' })
    const id = workspaces.sessionWorktreeId('session-a')
    const secondary = (repoFullName: string) =>
      join(workspaces.agentRootFor(agent), 'repos', ...repoFullName.split('/'), 'worktrees', id)

    expect(await workspaces.removeSessionWorktree(agent, 'session-a')).toEqual({ outcome: 'removed' })

    expect(existsSync(workspaces.sessionWorktreePath(agent, 'session-a'))).toBe(false)
    expect(existsSync(secondary('acme/infra'))).toBe(false)
    expect(existsSync(secondary('example-co/shared-library'))).toBe(false)
  })

  it('keeps the session when one secondary worktree is dirty, and reports that another root went', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-a', isolation: 'session' })
    const secondary = join(
      workspaces.agentRootFor(agent),
      'repos',
      'acme',
      'infra',
      'worktrees',
      workspaces.sessionWorktreeId('session-a')
    )
    writeFileSync(join(secondary, 'scratch.txt'), 'unsaved\n')

    // `partial` is what the caller needs: the clean primary is already gone, so a warm attachment
    // pointed at it is stale even though the retained secondary keeps the session.
    expect(await workspaces.removeSessionWorktree(agent, 'session-a')).toEqual({
      outcome: 'retained',
      reason: 'dirty',
      partial: true
    })
    expect(existsSync(join(secondary, 'scratch.txt'))).toBe(true)
    expect(existsSync(workspaces.sessionWorktreePath(agent, 'session-a'))).toBe(false)
  })

  it('ignores a subtree a failed clone left behind instead of failing the whole cleanup', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-a', isolation: 'session' })
    // Exactly what a failed secondary preparation leaves: the subtree exists with no checkout and
    // no worktrees, so there is no repository for Git to run in.
    mkdirSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'shared-library'), { recursive: true })

    expect(await workspaces.removeSessionWorktree(agent, 'session-a')).toEqual({ outcome: 'removed' })
  })

  it('ignores a primary checkout this volume never received instead of failing the whole cleanup', async () => {
    // A pool agent pod whose sessions all ran in pods of their own never clones the primary.
    const agent = agentFixture([])

    expect(await workspaces.hasSessionWorktreeRoots(agent)).toBe(false)
    expect(await workspaces.removeSessionWorktree(agent, 'session-a', 'worktrees')).toEqual({ outcome: 'absent' })
  })

  it('removes a scratch agent’s secondary worktrees, which have no primary beside them', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { mode: 'from-scratch' })
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-a', isolation: 'session' })

    expect(await workspaces.removeSessionWorktree(agent, 'session-a')).toEqual({ outcome: 'removed' })
    expect(await workspaces.hasSessionWorktreeRoots(agent)).toBe(true)
  })

  it('keeps a scratch agent in scope once its last row is gone, because the root only retired', () => {
    // The prefilter the retention GC applies before it binds anything. A retired root keeps its
    // worktrees (decision 12), so the rows alone would let this session's worktree be purged
    // without the dirty/unique-commit rules ever running against it.
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }], { mode: 'from-scratch' })
    serveAll(agent, { 'acme/infra': 'trunk' })
    mkdirSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout'), { recursive: true })
    const retired = { ...agent, workspace: { ...agent.workspace, additionalRepos: [] } } as Agent

    expect(workspaces.mayOwnSessionWorktrees(retired)).toBe(true)
    // A scratch agent that never had one is out of scope, and takes no admission fence for nothing.
    expect(workspaces.mayOwnSessionWorktrees(agentFixture([], { mode: 'from-scratch' }))).toBe(false)
  })

  it('reports absent when no root has a worktree for the session', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)

    expect(await workspaces.removeSessionWorktree(agent, 'session-never-opened')).toEqual({ outcome: 'absent' })
  })
})

describe('retire → sweep → remove (decision 12)', () => {
  /** The agent again, with a different set of authorized rows over the SAME agent directory. */
  function reauthorized(agent: Agent, rows: AdditionalRepoRow[]): Agent {
    return { ...agent, workspace: { ...agent.workspace, additionalRepos: rows } } as Agent
  }

  it('leaves a subtree a session’s snapshot still selects, and retires it once no session holds it (decision 19)', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42', materialize: 'decision' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    const selected = [{ provider: 'github' as const, repoFullName: 'acme/infra', repoId: '42' }]
    workspaces.setSessionSelection('session-selected-held', selected)
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-selected-held', isolation: 'shared' })

    // Not an `always` row, so the rows alone would retire it; a session's snapshot holds it.
    expect((await workspaces.retiredSecondaryRoots(agent)).map((root) => root.subtreeName)).toEqual(['acme/infra'])
    expect(await workspaces.retiredSecondaryRoots(agent, selected)).toEqual([])
    // Once nothing holds it, the ordinary rules apply: clean and pushed, it goes.
    const [retired] = await workspaces.retiredSecondaryRoots(agent)
    expect(await workspaces.removeRetiredSecondaryRoot(agent, retired!)).toEqual({ outcome: 'removed' })
    expect(existsSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra'))).toBe(false)
  })

  it('retires a subtree whose repository id is no longer authorized', async () => {
    const agent = agentFixture([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    serveAll(agent, { 'acme/infra': 'trunk', 'example-co/shared-library': 'main' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)

    const after = reauthorized(agent, [{ repoFullName: 'acme/infra', repoId: '42' }])
    expect((await workspaces.retiredSecondaryRoots(after)).map((root) => root.subtreeName)).toEqual([
      'example-co/shared-library'
    ])
    // Retirement alone removes nothing, and it drops out of the hand-out at once.
    await workspaces.prepareWorkspace(after)
    expect((await workspaces.readySecondaryRoots(after)).map((root) => root.repoFullName)).toEqual(['acme/infra'])
    expect(
      existsSync(join(workspaces.agentRootFor(agent), 'repos', 'example-co', 'shared-library', 'checkout', '.git'))
    ).toBe(true)
  })

  it('retires the directory a rename moved the repository out of, and re-authorizing un-retires in place', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)

    // Same repository id, new slug: the old directory is retired while the new one materializes.
    const renamed = reauthorized(agent, [{ repoFullName: 'acme/infrastructure', repoId: '42' }])
    expect((await workspaces.retiredSecondaryRoots(renamed)).map((root) => root.subtreeName)).toEqual(['acme/infra'])
    // Re-authorizing the original slug un-retires it with nothing on disk having changed.
    expect(await workspaces.retiredSecondaryRoots(agent)).toEqual([])
  })

  it('keeps a GitLab root in place across a rename, and retires it only once its own id leaves the set', async () => {
    const agent = agentFixture([
      { repoFullName: 'example-group/example-project', repoId: '4455667', provider: 'gitlab' }
    ])
    serveAll(agent, { 'example-group/example-project': 'main' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    const checkout = join(workspaces.agentRootFor(agent), 'repos', '_gitlab', '4455667', 'checkout')

    // The subtree is keyed by id, so a new path is the same directory — with a new origin to converge onto.
    const renamed = reauthorized(agent, [
      { repoFullName: 'example-group/renamed-project', repoId: '4455667', provider: 'gitlab' }
    ])
    expect(await workspaces.retiredSecondaryRoots(renamed)).toEqual([])
    serve(
      workspaces.secondaryRoots(renamed)[0]!.cloneUrl,
      remotes.get('https://gitlab.com/example-group/example-project')!
    )
    await workspaces.prepareWorkspace(renamed)
    expect((await workspaces.readySecondaryRoots(renamed)).map((root) => root.repoFullName)).toEqual([
      'example-group/renamed-project'
    ])
    expect(git(checkout, ['remote', 'get-url', 'origin']).trim()).toBe(
      'https://gitlab.com/example-group/renamed-project.git'
    )

    // A GitHub repository numbered the same is not this root, so the row's departure still retires it.
    const swapped = reauthorized(agent, [{ repoFullName: 'acme/infra', repoId: '4455667' }])
    expect((await workspaces.retiredSecondaryRoots(swapped)).map((root) => root.subtreeName)).toEqual([
      '_gitlab/4455667'
    ])
  })

  it('retires a root whose row leaves `always` in place, keeps it while held, and un-retires it on return', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-a', isolation: 'session' })
    restoreAuthorizedOrigins(agent)
    const checkout = join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', 'checkout')
    const onDemand = reauthorized(agent, [{ repoFullName: 'acme/infra', repoId: '42', materialize: 'on-demand' }])

    expect((await workspaces.retiredSecondaryRoots(onDemand)).map((root) => root.subtreeName)).toEqual(['acme/infra'])
    // Out of the next session at once, which gets the directory to clone it into instead...
    const next = { sessionKey: 'session-b', isolation: 'session' as const }
    const nextCwd = await workspaces.prepareSessionWorkspace(onDemand, next)
    expect(await workspaces.additionalWorkspaceDirectories(onDemand, nextCwd, next)).toEqual([
      realpathSync(clonesOf(onDemand, 'session-b'))
    ])
    // ...and never removed while an earlier session's worktree still reads its clone.
    const [retired] = await workspaces.retiredSecondaryRoots(onDemand)
    expect(await workspaces.removeRetiredSecondaryRoot(onDemand, retired!)).toEqual({
      outcome: 'retained',
      reason: 'worktrees'
    })
    expect(existsSync(join(checkout, '.git'))).toBe(true)

    // Back to `always`: the same checkout serves the next session, and nothing is cloned again.
    restoreAuthorizedOrigins(agent)
    expect(await workspaces.retiredSecondaryRoots(agent)).toEqual([])
    const again = { sessionKey: 'session-c', isolation: 'session' as const }
    const againCwd = await workspaces.prepareSessionWorkspace(agent, again)
    expect(await workspaces.additionalWorkspaceDirectories(agent, againCwd, again)).toEqual([
      realpathSync(
        join(
          workspaces.agentRootFor(agent),
          'repos',
          'acme',
          'infra',
          'worktrees',
          workspaces.sessionWorktreeId('session-c')
        )
      )
    ])
    expect(preWarms.filter((line) => line === 'clone github:42 acme/infra')).toHaveLength(2)
  })

  it('leaves a subtree with no attestation alone rather than retiring it', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    rmSync(join(workspaces.agentRootFor(agent), 'repos', 'acme', 'infra', '.materialization.json'))

    expect(await workspaces.retiredSecondaryRoots(reauthorized(agent, []))).toEqual([])
  })

  it('refuses a retired root while any worktree of it survives, and removes it once none does', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareSessionWorkspace(agent, { sessionKey: 'session-a', isolation: 'session' })
    const after = reauthorized(agent, [])
    const [retired] = await workspaces.retiredSecondaryRoots(after)

    expect(await workspaces.removeRetiredSecondaryRoot(after, retired!)).toEqual({
      outcome: 'retained',
      reason: 'worktrees'
    })
    expect(existsSync(retired!.subtree)).toBe(true)

    await workspaces.removeSessionWorktree(after, 'session-a')
    expect(await workspaces.removeRetiredSecondaryRoot(after, retired!)).toEqual({ outcome: 'removed' })
    expect(existsSync(retired!.subtree)).toBe(false)
  })

  it('refuses a retired root whose checkout is dirty or holds commits no remote has', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    const after = reauthorized(agent, [])
    const [retired] = await workspaces.retiredSecondaryRoots(after)
    writeFileSync(join(retired!.path, 'unsaved.txt'), 'work\n')

    expect(await workspaces.removeRetiredSecondaryRoot(after, retired!)).toEqual({
      outcome: 'retained',
      reason: 'dirty'
    })

    git(retired!.path, ['add', '-A'])
    git(retired!.path, ['commit', '-q', '-m', 'local only'])
    expect(await workspaces.removeRetiredSecondaryRoot(after, retired!)).toEqual({
      outcome: 'retained',
      reason: 'unique-commits'
    })
    expect(existsSync(retired!.subtree)).toBe(true)
  })

  it('refuses a retired root whose unique work is on another local ref, not the checked-out one', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    restoreAuthorizedOrigins(agent)
    const after = reauthorized(agent, [])
    const [retired] = await workspaces.retiredSecondaryRoots(after)
    // Removing the clone destroys its whole object store, so what the CHECKED-OUT branch can reach
    // does not speak for the work: a side branch and a stash are both invisible from `trunk`.
    git(retired!.path, ['checkout', '-q', '-b', 'side'])
    writeFileSync(join(retired!.path, 'sidework.txt'), 'work\n')
    git(retired!.path, ['add', '-A'])
    git(retired!.path, ['commit', '-q', '-m', 'side only'])
    git(retired!.path, ['checkout', '-q', 'trunk'])
    expect(git(retired!.path, ['status', '--porcelain']).trim()).toBe('')

    expect(await workspaces.removeRetiredSecondaryRoot(after, retired!)).toEqual({
      outcome: 'retained',
      reason: 'unique-commits'
    })

    git(retired!.path, ['branch', '-q', '-D', 'side'])
    writeFileSync(join(retired!.path, 'stashed.txt'), 'work\n')
    git(retired!.path, ['add', '-A'])
    git(retired!.path, ['stash', '-q'])
    expect(git(retired!.path, ['status', '--porcelain']).trim()).toBe('')

    expect(await workspaces.removeRetiredSecondaryRoot(after, retired!)).toEqual({
      outcome: 'retained',
      reason: 'unique-commits'
    })
    expect(existsSync(retired!.subtree)).toBe(true)
  })

  it('never follows a symlinked subtree', async () => {
    const agent = agentFixture([{ repoFullName: 'acme/infra', repoId: '42' }])
    serveAll(agent, { 'acme/infra': 'trunk' })
    await workspaces.prepareWorkspace(agent)
    const after = reauthorized(agent, [])
    const [retired] = await workspaces.retiredSecondaryRoots(after)
    // A subtree that is itself a symlink is refused, so removal can never reach what it points at.
    const elsewhere = tempRoot('ac-secondary-outside-')
    writeFileSync(join(elsewhere, 'precious.txt'), 'not ours\n')
    rmSync(retired!.subtree, { recursive: true, force: true })
    symlinkSync(elsewhere, retired!.subtree, 'dir')

    const result = await workspaces.removeRetiredSecondaryRoot(after, retired!)

    expect(result.outcome).toBe('failed')
    expect(existsSync(join(elsewhere, 'precious.txt'))).toBe(true)
    // And a symlinked subtree is not even listed as a candidate on the next pass.
    expect(await workspaces.retiredSecondaryRoots(after)).toEqual([])
  })
})

describe('parseSymrefDefaultBranch', () => {
  it('reads the branch out of a real `ls-remote --symref` reply', () => {
    const out = `ref: refs/heads/release/v2\tHEAD\n${'a'.repeat(40)}\tHEAD\n`
    expect(parseSymrefDefaultBranch(out)).toBe('release/v2')
  })

  it('returns undefined for a detached or option-shaped HEAD', () => {
    expect(parseSymrefDefaultBranch(`${'a'.repeat(40)}\tHEAD\n`)).toBeUndefined()
    expect(parseSymrefDefaultBranch('ref: refs/heads/-oops\tHEAD\n')).toBeUndefined()
    expect(parseSymrefDefaultBranch('')).toBeUndefined()
  })
})
