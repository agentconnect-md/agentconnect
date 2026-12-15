import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { copyFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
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
  type GitLogEntry,
  type GitPullSummary,
  type GitRunner
} from '../src/workspace/git-runner.js'
import {
  KeyedSerializer,
  platformReflinkerFor,
  reflinkObjectStore,
  reflinkTrackedFiles,
  sessionCloneSourceIn,
  SessionDeriveUnavailable,
  type Reflinker,
  type ReflinkerFor,
  type SessionCloneSource
} from '../src/workspace/session-derive.js'
import { WorkspaceManager, type PrepareSessionWorkspaceRequest } from '../src/workspace/workspace-manager.js'
import { wireTestPlane } from './workspace-plane-support.js'

// Real git against real repositories (git-workspace-model.md §11 "Deriving the clone locally"): the claims are about the disk — that a derived clone is what a clone from the remote would be, that nothing the primary checkout holds locally shows in it, that a host where it does not apply clones as before, and that a derivation which fails fails the session.

const workspaces = new WorkspaceManager()

const SHIM = join(mkdtempSync(join(tmpdir(), 'ac-session-derive-shim-')), 'git-credential-helper.sh')
initGitInjection({
  targetFor: () => daemonGitCredentialTarget({ shimPath: SHIM, runDir: join(SHIM, '..') }),
  preWarm: async () => {},
  capabilityFor: (agentId) => `cap-${agentId}`
})

const PRIMARY_URL = 'https://github.com/acme/primary-service.git'
const roots: string[] = []
/** Every daemon-run Git invocation, with the directory it ran in. */
const gitRuns: { args: string[]; cwd: string | undefined }[] = []
const remotes = new Map<string, string>()

afterAll(() => rmSync(join(SHIM, '..'), { recursive: true, force: true }))
afterEach(() => {
  gitRuns.length = 0
  workspaces.setPlaneResolver(undefined)
  workspaces.setSessionDerive(undefined)
  remotes.clear()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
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

function git(cwd: string, args: string[]): string {
  const quiesced = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args]
  return execFileSync('git', quiesced, {
    cwd,
    env: fixtureEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function commit(seed: string, file: string, content: string, message = `change ${file}`): string {
  mkdirSync(dirname(join(seed, file)), { recursive: true })
  writeFileSync(join(seed, file), content)
  git(seed, ['add', '-A'])
  git(seed, ['commit', '-q', '-m', message])
  return git(seed, ['rev-parse', 'HEAD'])
}

/** A bare repository with a few files, a lightweight and an annotated tag, served over `file://` so `--filter` is honoured. */
function bareRepo(): { bare: string; seed: string; url: string } {
  const root = tempRoot('ac-session-derive-remote-')
  const bare = join(root, 'origin.git')
  const seed = join(root, 'seed')
  git(root, ['init', '-q', '--bare', '--initial-branch=main', bare])
  git(bare, ['config', 'receive.autogc', 'false'])
  git(bare, ['config', 'uploadpack.allowFilter', 'true'])
  mkdirSync(seed)
  git(seed, ['init', '-q', '--initial-branch=main', '.'])
  commit(seed, 'README.md', 'seed\n', 'initial')
  commit(seed, 'src/app.ts', 'export const app = 1\n')
  writeFileSync(join(seed, 'run.sh'), '#!/bin/sh\necho run\n')
  chmodSync(join(seed, 'run.sh'), 0o755)
  symlinkSync('README.md', join(seed, 'README.link'))
  git(seed, ['add', '-A'])
  git(seed, ['commit', '-q', '-m', 'script and link'])
  git(seed, ['tag', 'v1'])
  git(seed, ['tag', '-a', 'v2', '-m', 'annotated'])
  git(seed, ['remote', 'add', 'origin', bare])
  git(seed, ['push', '-q', 'origin', 'main', '--tags'])
  return { bare, seed, url: `file://${bare}` }
}

function push(seed: string): string {
  git(seed, ['push', '-q', 'origin', 'main', '--tags'])
  return git(seed, ['rev-parse', 'HEAD'])
}

function agentFixture(): Agent {
  const home = tempRoot('ac-session-derive-agent-')
  return {
    id: 'bot-derive',
    dir: home,
    name: 'bot-derive',
    status: 'active',
    runtime: 'claude',
    workspace: {
      mode: 'git-repo',
      isolation: 'session',
      path: join(home, 'workspace'),
      gitRepo: PRIMARY_URL,
      gitBranch: 'main',
      additionalRepos: [],
      additionalInstallations: [],
      pullOnNewSession: false,
      skills: []
    },
    integrations: [],
    output: { mode: 'medium' },
    permissions: { policy: 'ask', autoApprove: [] },
    crons: []
  } as unknown as Agent
}

function substitute(value: string): string {
  return remotes.get(value.replace(/\.git$/i, '')) ?? value
}

/** Real git through the workspace runner seam, with exactly one substitution: the authorized URL becomes its `file://` bare, and `file:` joins the protocol allowlist. */
class SeamRunner implements GitRunner {
  constructor(
    readonly cwd: string | undefined,
    private readonly abort: AbortSignal | undefined,
    private readonly env: Record<string, string> = {}
  ) {}

  withEnv(env: Record<string, string>): GitRunner {
    return new SeamRunner(this.cwd, this.abort, env)
  }

  private delegate(): GitRunner {
    const env: Record<string, string> = { ...this.env, GIT_ALLOW_PROTOCOL: 'file:https:ssh' }
    for (let index = 0; index < Number(env.GIT_CONFIG_COUNT ?? 0); index += 1) {
      if (/^remote\..*\.url$/i.test(env[`GIT_CONFIG_KEY_${index}`] ?? '')) {
        env[`GIT_CONFIG_VALUE_${index}`] = substitute(env[`GIT_CONFIG_VALUE_${index}`] ?? '')
      }
    }
    const make = (value: Record<string, string>) => gitFor(this.cwd, this.abort, value)
    return new LocalGitRunner(gitFor(this.cwd, this.abort), this.cwd, make).withEnv(env)
  }

  raw(args: string[]): Promise<string> {
    gitRuns.push({ args, cwd: this.cwd })
    return this.delegate().raw(args)
  }

  async clone(repo: string, target: string, options?: string[]): Promise<GitCloneOutput | undefined> {
    gitRuns.push({ args: ['clone', repo, target, ...(options ?? [])], cwd: this.cwd })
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
    gitRuns.push({ args, cwd: this.cwd })
    return this.delegate().readBounded(args, maxBytes)
  }
}

/** Fail the daemon-run Git invocations `refuse` returns an error for; every other one runs. */
function interceptGit(refuse: (args: string[], cwd: string | undefined) => Error | undefined): void {
  const wrap = (inner: GitRunner, cwd: string | undefined): GitRunner => ({
    withEnv: (env) => wrap(inner.withEnv(env), cwd),
    raw: (args) => {
      const refused = refuse(args, cwd)
      return refused ? Promise.reject(refused) : inner.raw(args)
    },
    clone: (repo, target, options) => inner.clone(repo, target, options),
    pull: (remote, branch, options) => inner.pull(remote, branch, options),
    status: () => inner.status(),
    log: (options) => inner.log(options),
    readBounded: (args, maxBytes) => inner.readBounded(args, maxBytes)
  })
  wireTestPlane(workspaces, { gitRunnerFor: (_agentId, cwd, abort) => wrap(new SeamRunner(cwd, abort), cwd) })
}

/** Shares nothing, but copies exactly the files a reflink would — what the derivation does is the same on every filesystem. */
const copying: Reflinker = {
  async files(sourceDir, targetDir, names) {
    for (const name of names) await copyFile(join(sourceDir, name), join(targetDir, name), constants.COPYFILE_EXCL)
  }
}
const copyingFor: ReflinkerFor = async () => copying

/** An agent whose remote is served and whose primary checkout exists, with derivation on. */
async function derivingAgent(reflinkerFor: ReflinkerFor = copyingFor) {
  const agent = agentFixture()
  wireTestPlane(workspaces, { gitRunnerFor: (_agentId, cwd, abort) => new SeamRunner(cwd, abort) })
  const remote = bareRepo()
  remotes.set(workspaces.primaryRoot(agent).cloneUrl.replace(/\.git$/i, ''), remote.url)
  await workspaces.prefetchWorkspace(agent)
  workspaces.setSessionDerive(reflinkerFor)
  gitRuns.length = 0
  return { agent, remote, checkout: agent.workspace.path, sessions: join(workspaces.agentRootFor(agent), 'sessions') }
}

const session = (key: string): PrepareSessionWorkspaceRequest => ({
  sessionKey: `slack:C1:${key}`,
  isolation: 'session',
  initiatedBy: 'Ada Lovelace',
  confined: true
})

const sourceOf = (cwd: string): SessionCloneSource =>
  JSON.parse(readFileSync(sessionCloneSourceIn(cwd), 'utf8')) as SessionCloneSource

const cloned = () => gitRuns.filter((run) => run.args[0] === 'clone')

/** Refs by name, the session's own generated branch left out. */
function refsOf(cwd: string): string[] {
  return git(cwd, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)'])
    .split('\n')
    .filter((line) => !line.startsWith('refs/heads/a10t/'))
}

/** Repository config with the one value the fixtures substitute made comparable. */
function configOf(cwd: string): string[] {
  return git(cwd, ['config', '--local', '--list'])
    .split('\n')
    .map((line) => (line.startsWith('remote.origin.url=') ? 'remote.origin.url=<origin>' : line))
    .sort()
}

/** What a derivation left beside the session leaves: nothing, once a preparation settles. */
const leftoversIn = (sessions: string) => readdirSync(sessions).filter((name) => name.startsWith('.derive-'))

describe('a confined session clone derived from the primary checkout (git-workspace-model §11)', () => {
  beforeEach(() => workspaces.setSessionDerive(undefined))

  it('stands at the remote tip as of creation, clean, without cloning, and moves only the tracking ref of the primary checkout', async () => {
    const { agent, remote, checkout, sessions } = await derivingAgent()
    const before = { head: git(checkout, ['rev-parse', 'HEAD']), tags: git(checkout, ['tag', '--list']) }
    // The remote moves after the primary was cloned: the session starts from the remote, not from the checkout.
    commit(remote.seed, 'src/later.ts', 'export const later = 2\n')
    git(remote.seed, ['tag', 'v3'])
    const tip = push(remote.seed)

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))

    expect(cloned()).toEqual([])
    expect(sourceOf(cwd)).toEqual({ version: 1, source: 'derived' })
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(tip)
    expect(git(cwd, ['symbolic-ref', '--short', 'HEAD'])).toMatch(/^a10t\/ada-lovelace\//)
    expect(git(cwd, ['status', '--porcelain'])).toBe('')
    expect(readFileSync(join(cwd, 'src', 'later.ts'), 'utf8')).toBe('export const later = 2\n')
    expect(statSync(join(cwd, 'run.sh')).mode & 0o111).not.toBe(0)
    expect(git(cwd, ['tag', '--list'])).toBe('v1\nv2\nv3')
    expect(existsSync(join(cwd, '.git', 'objects', 'info', 'alternates'))).toBe(false)
    // The primary is fetched, never pulled: its tracking ref follows the remote, its HEAD, tags and files stay.
    expect(git(checkout, ['rev-parse', 'refs/remotes/origin/main'])).toBe(tip)
    expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(before.head)
    expect(git(checkout, ['tag', '--list'])).toBe(before.tags)
    expect(git(checkout, ['status', '--porcelain'])).toBe('')
    expect(leftoversIn(sessions)).toEqual([])
  })

  it('is the repository a clone from the remote is: the same config, refs, index and files', async () => {
    const { agent, remote } = await derivingAgent()
    const derived = await workspaces.prepareSessionWorkspace(agent, session('1'))
    workspaces.setSessionDerive(undefined)
    const fresh = await workspaces.prepareSessionWorkspace(agent, session('2'))

    expect(cloned()).toHaveLength(1)
    expect(existsSync(sessionCloneSourceIn(fresh))).toBe(false)
    expect(configOf(derived)).toEqual(configOf(fresh))
    expect(refsOf(derived)).toEqual(refsOf(fresh))
    expect(git(derived, ['ls-files', '--stage'])).toBe(git(fresh, ['ls-files', '--stage']))
    expect(readdirSync(derived).sort()).toEqual(readdirSync(fresh).sort())
    expect(git(derived, ['rev-parse', 'HEAD'])).toBe(git(remote.seed, ['rev-parse', 'HEAD']))
    expect(git(derived, ['stash', 'list'])).toBe('')
    // A partial clone of its origin, as the remote clone is, whose later fetch and lazy blob read still work.
    expect(git(derived, ['config', '--get', 'remote.origin.partialclonefilter'])).toBe('blob:none')
    git(derived, ['remote', 'set-url', 'origin', remote.url])
    commit(remote.seed, 'src/more.ts', 'export const more = 3\n')
    const next = push(remote.seed)
    git(derived, ['fetch', '-q', 'origin'])
    expect(git(derived, ['rev-parse', 'origin/main'])).toBe(next)
    execFileSync('git', ['cat-file', '-p', `${next}:src/more.ts`], {
      cwd: derived,
      env: { ...fixtureEnv(), GIT_NO_LAZY_FETCH: '0' }
    })
  })

  it('shows nothing the primary checkout holds locally: no branch, tag, stash, hook, config, edit or untracked file', async () => {
    const { agent, remote, checkout } = await derivingAgent()
    const tip = git(remote.seed, ['rev-parse', 'HEAD'])
    // Everything a console user can leave in the checkout, some of it packed by a gc beside the remote's history.
    const unpushed = commit(checkout, 'secret.txt', 'unpushed\n', 'never pushed')
    git(checkout, ['branch', 'local-only'])
    git(checkout, ['tag', 'local-tag'])
    writeFileSync(join(checkout, 'README.md'), 'stashed edit\n')
    git(checkout, ['stash', '-q'])
    const stashed = git(checkout, ['rev-parse', 'refs/stash'])
    git(checkout, ['gc', '-q'])
    writeFileSync(join(checkout, 'staged.txt'), 'staged only\n')
    git(checkout, ['add', 'staged.txt'])
    writeFileSync(join(checkout, 'src', 'app.ts'), 'export const app = "dirty"\n')
    writeFileSync(join(checkout, 'untracked.txt'), 'untracked\n')
    writeFileSync(join(checkout, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\ntouch hook-ran\n')
    chmodSync(join(checkout, '.git', 'hooks', 'post-checkout'), 0o755)
    git(checkout, ['config', 'user.name', 'Console User'])
    const primaryStatus = git(checkout, ['status', '--porcelain'])

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))

    expect(sourceOf(cwd).source).toBe('derived')
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(tip)
    expect(git(cwd, ['status', '--porcelain'])).toBe('')
    expect(readFileSync(join(cwd, 'src', 'app.ts'), 'utf8')).toBe('export const app = 1\n')
    expect(readFileSync(join(cwd, 'README.md'), 'utf8')).toBe('seed\n')
    for (const absent of ['secret.txt', 'staged.txt', 'untracked.txt', 'hook-ran', '.git/hooks/post-checkout']) {
      expect(existsSync(join(cwd, absent))).toBe(false)
    }
    // Every ref is the remote's or the session's own, so no log, branch or stash listing reaches the checkout's work.
    const refs = git(cwd, ['for-each-ref', '--format=%(refname)']).split('\n')
    // `origin/HEAD` is left out: whether a single-branch clone records it depends on the Git version.
    expect(refs.filter((ref) => ref !== 'refs/remotes/origin/HEAD').sort()).toEqual(
      [
        `refs/heads/${git(cwd, ['symbolic-ref', '--short', 'HEAD'])}`,
        'refs/heads/main',
        'refs/remotes/origin/main',
        'refs/tags/v1',
        'refs/tags/v2'
      ].sort()
    )
    expect(git(cwd, ['rev-list', '--all', '--reflog'])).not.toContain(unpushed)
    expect(git(cwd, ['stash', 'list'])).toBe('')
    expect(existsSync(join(cwd, '.git', 'logs', 'refs', 'stash'))).toBe(false)
    expect(git(cwd, ['config', '--local', '--list'])).not.toContain('Console User')
    // And the checkout keeps all of it.
    expect(git(checkout, ['rev-parse', 'HEAD'])).toBe(unpushed)
    expect(git(checkout, ['rev-parse', 'refs/stash'])).toBe(stashed)
    expect(git(checkout, ['status', '--porcelain'])).toBe(primaryStatus)
  })

  it('starts at the remote even when the checkout moved its own tracking ref onto a local commit', async () => {
    const { agent, remote, checkout } = await derivingAgent()
    const forged = commit(checkout, 'forged.txt', 'only in the checkout\n')
    git(checkout, ['update-ref', 'refs/remotes/origin/main', forged])

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))

    expect(sourceOf(cwd).source).toBe('derived')
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(git(remote.seed, ['rev-parse', 'HEAD']))
    expect(git(cwd, ['rev-list', '--all', '--reflog'])).not.toContain(forged)
    expect(existsSync(join(cwd, 'forged.txt'))).toBe(false)
  })

  it('keeps what a session commits out of the primary checkout and every other session', async () => {
    const { agent, checkout } = await derivingAgent()
    const first = await workspaces.prepareSessionWorkspace(agent, session('1'))
    const made = commit(first, 'session.txt', 'a session wrote this\n')
    writeFileSync(join(first, 'README.md'), 'rewritten in a session\n')

    const second = await workspaces.prepareSessionWorkspace(agent, session('2'))

    expect(sourceOf(second).source).toBe('derived')
    for (const elsewhere of [checkout, second]) expect(() => git(elsewhere, ['cat-file', '-e', made])).toThrow()
    expect(existsSync(join(second, 'session.txt'))).toBe(false)
    expect(readFileSync(join(second, 'README.md'), 'utf8')).toBe('seed\n')
    expect(readFileSync(join(checkout, 'README.md'), 'utf8')).toBe('seed\n')
    expect(git(second, ['branch', '--list', git(first, ['symbolic-ref', '--short', 'HEAD'])])).toBe('')
  })

  it('derives sessions prepared side by side, each on its own branch at the tip', async () => {
    const { agent, remote } = await derivingAgent()
    const tip = git(remote.seed, ['rev-parse', 'HEAD'])
    // One preparation first: it converges the fixture checkout's substituted origin, a config write the rest would race on.
    await workspaces.prepareSessionWorkspace(agent, session('0'))

    const prepared = await Promise.all(
      ['1', '2', '3'].map((key) => workspaces.prepareSessionWorkspace(agent, session(key)))
    )

    expect(cloned()).toEqual([])
    expect(new Set(prepared).size).toBe(3)
    for (const cwd of prepared) {
      expect(sourceOf(cwd).source).toBe('derived')
      expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(tip)
      expect(git(cwd, ['status', '--porcelain'])).toBe('')
    }
  })

  it('drops a tag the remote deleted and follows a history the remote rewrote', async () => {
    const { agent, remote } = await derivingAgent()
    await workspaces.prepareSessionWorkspace(agent, session('1'))
    git(remote.seed, ['push', '-q', 'origin', ':refs/tags/v1'])
    git(remote.seed, ['reset', '-q', '--hard', 'HEAD~1'])
    const rewritten = commit(remote.seed, 'src/rewritten.ts', 'export const rewritten = true\n')
    git(remote.seed, ['push', '-q', '--force', 'origin', 'main'])

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('2'))

    expect(sourceOf(cwd).source).toBe('derived')
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(rewritten)
    expect(git(cwd, ['tag', '--list'])).toBe('')
    expect(git(cwd, ['status', '--porcelain'])).toBe('')
    expect(existsSync(join(cwd, 'run.sh'))).toBe(false)
  })
})

describe('where derivation does not apply, the session is cloned from the remote', () => {
  const expectRemoteClone = (cwd: string, remote: { seed: string }, sessions: string) => {
    expect(cloned()).toHaveLength(1)
    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(git(remote.seed, ['rev-parse', 'HEAD']))
    expect(git(cwd, ['status', '--porcelain'])).toBe('')
    expect(leftoversIn(sessions)).toEqual([])
  }

  it('on a filesystem that cannot share extents, which the daemon asks once and not per session', async () => {
    let asked = 0
    const { agent, remote, sessions } = await derivingAgent(async () => {
      asked += 1
      throw new SessionDeriveUnavailable('reflink-unsupported', 'reflink unavailable: ext2/3/4 cannot share extents')
    })

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))
    expectRemoteClone(cwd, remote, sessions)
    expect(sourceOf(cwd)).toEqual({ version: 1, source: 'remote', fallback: 'reflink-unsupported' })
    expect(gitRuns.some((run) => run.args[0] === 'fetch')).toBe(false)

    await workspaces.prepareSessionWorkspace(agent, session('2'))
    expect(asked).toBe(1)
  })

  it('asks once where the disk can share, too', async () => {
    let asked = 0
    const { agent } = await derivingAgent(async () => {
      asked += 1
      return copying
    })

    await workspaces.prepareSessionWorkspace(agent, session('1'))
    await workspaces.prepareSessionWorkspace(agent, session('2'))

    expect(asked).toBe(1)
    expect(cloned()).toEqual([])
  })

  it('from a primary checkout that borrows its objects', async () => {
    const { agent, remote, checkout, sessions } = await derivingAgent()
    writeFileSync(join(checkout, '.git', 'objects', 'info', 'alternates'), `${join(remote.bare, 'objects')}\n`)

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))

    expectRemoteClone(cwd, remote, sessions)
    expect(sourceOf(cwd)).toEqual({ version: 1, source: 'remote', fallback: 'primary-unsuitable' })
  })

  it('never for a session requested without a boundary, which keeps its worktree', async () => {
    const { agent, sessions } = await derivingAgent()

    const cwd = await workspaces.prepareSessionWorkspace(agent, { ...session('1'), confined: false })

    expect(statSync(join(cwd, '.git')).isFile()).toBe(true)
    expect(existsSync(sessions)).toBe(false)
  })
})

describe('a derivation that started and failed fails the session, with nothing left behind', () => {
  const expectNothingLeft = (agent: Agent, sessions: string) => {
    expect(cloned()).toEqual([])
    expect(leftoversIn(sessions)).toEqual([])
    expect(existsSync(workspaces.sessionDir(agent, session('1').sessionKey))).toBe(false)
  }

  it('when the disk fills half-way through the objects, naming the error', async () => {
    const { agent, sessions } = await derivingAgent(async () => ({
      async files(sourceDir, targetDir, names) {
        await copying.files(sourceDir, targetDir, names.slice(0, 1))
        throw Object.assign(new Error('no space left on device, copyfile'), { code: 'ENOSPC' })
      }
    }))

    await expect(workspaces.prepareSessionWorkspace(agent, session('1'))).rejects.toThrow(/ENOSPC/)

    expectNothingLeft(agent, sessions)
  })

  it('when the probe itself hits an error that is not an answer, which is asked again next time', async () => {
    let asked = 0
    const { agent, sessions } = await derivingAgent(async () => {
      asked += 1
      if (asked === 1) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return copying
    })

    await expect(workspaces.prepareSessionWorkspace(agent, session('1'))).rejects.toThrow(/no space left/)
    expectNothingLeft(agent, sessions)

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))
    expect(sourceOf(cwd).source).toBe('derived')
    expect(asked).toBe(2)
  })

  it('when the remote cannot be fetched into the primary checkout', async () => {
    const { agent, checkout, sessions } = await derivingAgent()
    interceptGit((args, cwd) =>
      args[0] === 'fetch' && cwd === checkout ? new Error('fatal: unable to access the remote') : undefined
    )

    await expect(workspaces.prepareSessionWorkspace(agent, session('1'))).rejects.toThrow(/unable to access the remote/)

    expectNothingLeft(agent, sessions)
  })

  it('when the copy does not hold the branch, as after something repacked the checkout under it', async () => {
    const { agent, sessions } = await derivingAgent(async () => ({
      // Every object file but the packs: the copy succeeds and the history is not in it.
      files: (sourceDir, targetDir, names) =>
        copying.files(
          sourceDir,
          targetDir,
          names.filter((name) => !name.startsWith('pack-'))
        )
    }))
    git(agent.workspace.path, ['gc', '-q'])

    await expect(workspaces.prepareSessionWorkspace(agent, session('1'))).rejects.toThrow(
      /do not hold its remote branch/
    )

    expectNothingLeft(agent, sessions)
  })

  it('when the derived clone will not check out', async () => {
    const { agent, sessions } = await derivingAgent()
    interceptGit((args, cwd) =>
      args[0] === 'reset' && cwd?.includes('.clone-') ? new Error('fatal: unable to read tree') : undefined
    )

    await expect(workspaces.prepareSessionWorkspace(agent, session('1'))).rejects.toThrow(/unable to read tree/)

    expectNothingLeft(agent, sessions)
  })
})

describe('the copy a derivation makes', () => {
  it('takes loose objects and packs only — no cruft pack, no reachability index, no stray file', async () => {
    const root = tempRoot('ac-session-derive-objects-')
    const source = join(root, 'source.git')
    const target = join(root, 'target', '.git')
    const loose = 'a'.repeat(38)
    for (const [dir, names] of [
      ['objects/ab', [loose, 'tmp_obj_1234']],
      [
        'objects/pack',
        [
          'pack-1111.pack',
          'pack-1111.idx',
          'pack-1111.rev',
          'pack-1111.promisor',
          'pack-2222.pack',
          'pack-2222.idx',
          'pack-2222.mtimes',
          'pack-1111.bitmap',
          'multi-pack-index',
          'tmp_pack_5678'
        ]
      ],
      ['objects/info', ['alternates', 'commit-graph', 'packs']]
    ] as const) {
      mkdirSync(join(source, dir), { recursive: true })
      for (const name of names) writeFileSync(join(source, dir, name), name)
    }
    mkdirSync(join(source, 'objects', 'incoming-1234'))
    mkdirSync(join(target, 'objects'), { recursive: true })

    expect(await reflinkObjectStore(source, target, copying)).toBe(5)

    expect(readdirSync(join(target, 'objects')).sort()).toEqual(['ab', 'pack'])
    expect(readdirSync(join(target, 'objects', 'ab'))).toEqual([loose])
    expect(readdirSync(join(target, 'objects', 'pack')).sort()).toEqual([
      'pack-1111.idx',
      'pack-1111.pack',
      'pack-1111.promisor',
      'pack-1111.rev'
    ])
  })

  it('takes a tracked path only where the source holds a regular file there', async () => {
    const root = tempRoot('ac-session-derive-files-')
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(join(source, 'src', 'deep'), { recursive: true })
    mkdirSync(join(source, 'module'))
    mkdirSync(target)
    writeFileSync(join(source, 'a.txt'), 'a')
    writeFileSync(join(source, 'untracked.txt'), 'u')
    writeFileSync(join(source, 'src', 'deep', 'b.txt'), 'b')
    symlinkSync('a.txt', join(source, 'link'))

    const copied = await reflinkTrackedFiles(
      source,
      target,
      ['a.txt', 'src/deep/b.txt', 'link', 'module', 'gone/c.txt'],
      copying
    )

    expect(copied).toBe(2)
    expect(readdirSync(target).sort()).toEqual(['a.txt', 'src'])
    expect(readFileSync(join(target, 'src', 'deep', 'b.txt'), 'utf8')).toBe('b')
  })

  it('runs one operation per key at a time, in order, past a failure', async () => {
    const serializer = new KeyedSerializer()
    const order: string[] = []
    const step =
      (name: string, fail = false) =>
      async () => {
        order.push(`${name}:start`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push(`${name}:end`)
        if (fail) throw new Error(name)
      }

    const settled = await Promise.allSettled([
      serializer.run('k', step('one', true)),
      serializer.run('k', step('two')),
      serializer.run('other', step('three'))
    ])

    expect(settled.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled'])
    expect(order.filter((entry) => !entry.startsWith('three'))).toEqual([
      'one:start',
      'one:end',
      'two:start',
      'two:end'
    ])
    expect(order.indexOf('three:start')).toBeLessThan(order.indexOf('one:end'))
  })
})

describe('the platform reflink', () => {
  it('derives a session with shared extents where this filesystem has them, and refuses cleanly where it has none', async () => {
    const probe = tempRoot('ac-session-derive-probe-')
    const gitDir = join(probe, 'source.git')
    const target = join(probe, 'target')
    mkdirSync(gitDir)
    mkdirSync(target)
    writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    const supported = await platformReflinkerFor(gitDir, target).then(
      () => true,
      (err: unknown) => {
        expect(err).toBeInstanceOf(SessionDeriveUnavailable)
        expect((err as SessionDeriveUnavailable).reason).toBe('reflink-unsupported')
        return false
      }
    )
    expect(readdirSync(target)).toEqual([])
    // A macOS temp directory is on APFS, which shares extents; a refusal there is a broken probe, not a filesystem.
    if (process.platform === 'darwin') expect(supported).toBe(true)
    const { agent, remote } = await derivingAgent(platformReflinkerFor)

    const cwd = await workspaces.prepareSessionWorkspace(agent, session('1'))

    expect(git(cwd, ['rev-parse', 'HEAD'])).toBe(git(remote.seed, ['rev-parse', 'HEAD']))
    expect(git(cwd, ['status', '--porcelain'])).toBe('')
    expect(sourceOf(cwd)).toEqual(
      supported ? { version: 1, source: 'derived' } : { version: 1, source: 'remote', fallback: 'reflink-unsupported' }
    )
  })
})
