import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createWorkspaceScope } from '../src/cp/workspace-scope.js'
import { WorkspaceManager, type AgentVolumeReach } from '../src/workspace/workspace-manager.js'

// One plane per test file — the isolation Vitest's per-file module registry used to give.
const workspaces = new WorkspaceManager()
import {
  daemonGitCredentialTarget,
  initGitInjection,
  sandboxGitCredentialTarget
} from '../src/workspace/git-injection.js'
import { SANDBOX_CHECKOUT_DIR } from '../src/shim/sandbox-paths.js'
import { hostKeyDirName, sessionHostKey } from '../src/acp/host-key.js'
import { PodWorkspaceFs } from './fixtures/pod-workspace-fs.js'
import { wireTestPlane } from './workspace-plane-support.js'
import type { ExecutionPlane } from '../src/execution/plane.js'
import { observeStartup, type StartupPhase } from '../src/session/startup-progress.js'
import { bundleRefsOf } from '../src/workspace/bundled-clone.js'
import { GitTransportError, type GitRunner } from '../src/workspace/git-runner.js'
import { WorkspaceViolationError } from '../src/workspace/workspace-files.js'
import type { Agent } from '../src/agents/agent-schema.js'
import type {
  SourceCacheReadOutcome,
  SourceCacheWorkspaceReader,
  SourceCacheWriter,
  SourceCacheWriteRequest,
  SourceCacheWriteTarget,
  WorkspaceBundleRequest
} from '../src/source-cache/index.js'

/**
 * Preparing a git-repo workspace for a CLUSTER agent, which `--k8s` refused outright until now.
 *
 * Every assertion here is about coordinates. The checkout lives on the pod's volume, so the
 * questions the local path answers with `existsSync` and `mkdirSync` have to be asked of the POD
 * instead — and the failure mode when they are not is silent: the daemon inspects its own empty
 * directory, concludes there is no checkout, and clones on every session while the runtime sees a
 * workspace nobody prepared.
 *
 * The runner is a recording stand-in for the shim's exec channel, because what is under test is
 * WHICH git the daemon asks for and where, not git itself.
 */

const POD_ROOT = '/agent'
const CHECKOUT = `${POD_ROOT}/${SANDBOX_CHECKOUT_DIR}`
const WORKTREES = `${POD_ROOT}/worktrees`
/** Where an isolated session's own clones live on ITS pod (git-workspace-model §11), by the leaf its host key names. */
const SESSIONS = `${POD_ROOT}/sessions`
const sessionDirOf = (key: string, agentId = 'agent-cluster'): string =>
  `${SESSIONS}/${hostKeyDirName(sessionHostKey(agentId, key))}`
const sessionCloneOf = (key: string, repo?: string, agentId = 'agent-cluster'): string =>
  repo === undefined ? `${sessionDirOf(key, agentId)}/workspace` : `${sessionDirOf(key, agentId)}/repos/${repo}`
/** Where a confined session records which root's clone is its cwd: its own directory, on its own pod. */
const cwdRecordOf = (key: string): string => `${sessionDirOf(key)}/.session-cwd.json`

interface Invocation {
  cwd: string | undefined
  args: string[]
  env: Record<string, string>
}

let calls: Invocation[] = []
let cleared: string[] = []
/** Answers the `rev-parse --git-dir` probe; false ⇒ the pod holds no usable checkout. */
let checkoutExists = false
/** A one-shot failure of that probe which never reached git; the channel is back for whatever runs next. */
let probeFailure: Error | undefined
let cloneFails = false
/** A bundled clone failing in-band while the same clone without the bundle succeeds. */
let bundledCloneFails = false
/** The refs a clone left, as `show-ref` prints them; undefined keeps the fake's refusal. */
let showRefOut: string | undefined
/** What the pod's checkout reports as its origin — a resumed volume carries the previous launch's. */
let originUrl = 'https://github.com/acme/private.git'
/** The branch the pod's checkout is ON. `pull` does not switch branches, so this can differ from
 *  the configured one — which is exactly the case a marker must not paper over. */
let headBranch = 'main'
let pullFails = false
/** The pod refusing to empty a path — a conversion that proceeded anyway would serve the old tree. */
let clearFails = false
/** The repo-local helper pin failing AFTER a successful clone — it runs outside the clone's own
 *  cleanup, so the checkout survives while nothing has proved it. */
let helperWriteFails = false
/** The pod's volume as this daemon can see it: only through the workspace-fs seam. */
let pod = new PodWorkspaceFs(POD_ROOT)
/** What `rev-parse --verify <ref>^{commit}` answers, so a review can be verified without a real git. */
let revs: Record<string, string> = {}
/** `rev-list --count` — anything but '0' is work the worktree GC must refuse to discard. */
let uniqueCommits = '0'
/** `status --porcelain` in a worktree; non-empty is a dirty tree. */
let worktreeStatus = ''
/** GitHub's merge ref is optional, and a conflicted PR simply has none. */
let mergeRefAvailable = false
/** What HEAD resolves to in whichever worktree is being asked; `worktree add` and `reset` move it. */
let headRev: string | undefined
/** What each secondary remote's `ls-remote --symref` reports as its default branch. */
let remoteDefaultBranch: Record<string, string> = {}
/** Clone URLs the remote refuses, so one root can fail while the others materialize. */
let cloneRefusals = new Set<string>()
/** The pool's session-pod retirements, as `(agentId, exceptLeaf)` — a claim deletion is observable here without a cluster. */
let discarded: Array<{ agentId: string; exceptLeaf: string | undefined }> = []
/** The retirement failing on the cluster side, which must leave the conversion unproven rather than proceed. */
let discardFails = false
/** The agent pod unbound: every file, Git and emptying call on a path outside the session directories fails as the plane's does, and is recorded. */
let agentPodDown = false
let agentPodReached: string[] = []
const onAgentPod = (path: string | undefined): boolean => path === undefined || !path.startsWith(`${SESSIONS}/`)
/** Whether a call on `path` finds the agent pod down, recording it under `kind` when it does. */
function refusedByAgentPod(kind: string, path: string | undefined): boolean {
  if (!agentPodDown || !onAgentPod(path)) return false
  agentPodReached.push(`${kind} ${path ?? '(no cwd)'}`)
  return true
}

/** A ref name as a commit id, the way `worktree add`/`reset` move HEAD onto their start point. */
function resolve(ref: string): string {
  return revs[ref] ?? ref
}

/** The GitLab projects the fake instance serves, by numeric id — what a `_gitlab/<id>` subtree's origin names. */
const GITLAB_PROJECTS: Record<string, string> = { '4455667': 'example-group/sub/example-project' }

/** The repository path of a github.com or gitlab.com clone URL, which is how the fake remotes are keyed. */
function repoOfUrl(url: string): string {
  return url.replace(/^https:\/\/(?:github|gitlab)\.com\//, '').replace(/\.git$/, '')
}

/** The origin a secondary root's own checkout (or worktree) reports, from its pod path. */
function secondaryOriginOf(cwd: string | undefined): string | undefined {
  const match = cwd?.match(/^\/agent\/repos\/([^/]+)\/([^/]+)\//)
  if (!match) return undefined
  if (match[1] === '_gitlab') return `https://gitlab.com/${GITLAB_PROJECTS[match[2]!]}.git`
  return `https://github.com/${match[1]}/${match[2]}`
}

function recordingRunner(cwd: string | undefined, env: Record<string, string> = {}): GitRunner {
  const run = async (args: string[]): Promise<string> => {
    calls.push({ cwd, args, env })
    if (args[0] === 'rev-parse' && args[1] === '--git-dir') {
      const failure = probeFailure
      probeFailure = undefined
      if (failure) throw failure
      if (!checkoutExists) throw new Error('cwd does not resolve: no checkout in the pod')
      return '.git'
    }
    if (args[0] === 'config' && args.includes('--add') && helperWriteFails) throw new Error('helper pin refused')
    // A secondary root's checkout carries its OWN origin; only the primary answers the volume's.
    if (args[0] === 'remote' && args[1] === 'get-url') return secondaryOriginOf(cwd) ?? originUrl
    if (args[0] === 'ls-remote') {
      const url = args.at(-2)!
      const branch = remoteDefaultBranch[repoOfUrl(url)]
      if (branch === undefined) throw new Error(`no remote at ${url}`)
      return `ref: refs/heads/${branch}\tHEAD\n${'a'.repeat(40)}\tHEAD\n`
    }
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return headBranch
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      const ref = args[2]!.replace(/\^\{commit\}$/, '')
      const sha = ref === 'HEAD' ? headRev : revs[ref]
      if (sha === undefined) throw new Error(`unknown revision ${ref}`)
      return sha
    }
    // The bundle-ref listing: the glob names what `showRefOut` holds, then `show-ref --` reads those names.
    if (args[0] === 'rev-parse' && args[1] === '--symbolic-full-name' && showRefOut !== undefined) {
      return bundleRefsOf(showRefOut)
        .map((ref) => `${ref}\n`)
        .join('')
    }
    if (args[0] === 'show-ref' && args[1] === '--' && showRefOut !== undefined) {
      const named = new Set(args.slice(2))
      return showRefOut
        .split('\n')
        .filter((line) => named.has(line.split(' ')[1] ?? ''))
        .map((line) => `${line}\n`)
        .join('')
    }
    // No branch of that name yet, so the first drawn one is the one `worktree add` gets.
    if (args[0] === 'show-ref') throw new Error('no such ref')
    // `worktree add` is what CREATES the directory on the volume, so the fake pod learns about it here.
    if (args[0] === 'worktree' && args[1] === 'add') {
      const target = args.at(-2)!
      void pod.mkdir(target)
      void pod.writeFile(`${target}/.git`, 'gitdir: ...')
      headRev = resolve(args.at(-1)!)
      return ''
    }
    if (args[0] === 'worktree' && args[1] === 'remove') {
      void pod.rmTree(args[2]!)
      return ''
    }
    if (args[0] === 'reset' && args[1] === '--hard') {
      // Bare `reset --hard` materializes the tree at the HEAD `symbolic-ref` has already moved.
      if (args[2] !== undefined) headRev = resolve(args[2])
      return ''
    }
    // A session clone's branch is drawn at its start point and HEAD is pointed at it, moving HEAD as `worktree add` does.
    if (args[0] === 'branch' && args[1] === '--no-track') {
      headRev = resolve(args.at(-1)!)
      return ''
    }
    if (args[0] === 'fetch' && args.some((arg) => arg.includes('/merge:')) && !mergeRefAvailable) {
      throw new Error('no merge ref for a conflicted pull request')
    }
    if (args[0] === 'status') return worktreeStatus
    if (args[0] === 'rev-list' && args.includes('--count')) return uniqueCommits
    if (args[0] === 'symbolic-ref') return 'dev/alice/quiet-harbor'
    // What git does when an uncommitted edit touches a file the sync would rewrite: refuses, leaving the checkout as it was.
    if (args[0] === 'checkout' && args.includes('-B') && pullFails) {
      throw new Error('Your local changes to the following files would be overwritten by checkout')
    }
    return ''
  }
  const runner: GitRunner = {
    withEnv: (next) => recordingRunner(cwd, next),
    raw: run,
    clone: async (repo, target, options = []) => {
      calls.push({ cwd, args: ['clone', repo, target, ...options], env })
      if (cloneFails || cloneRefusals.has(repo)) throw new Error('remote hung up')
      if (bundledCloneFails && options.some((option) => option.startsWith('--bundle-uri='))) {
        throw new Error('unable to parse commit')
      }
      // What git does to a clone into the checkout that is already there.
      if (target === SANDBOX_CHECKOUT_DIR && checkoutExists) throw new Error('destination path already exists')
      // A secondary root stages into an absolute path on the volume, and the seam has to SEE the
      // checkout appear there; the primary's target is relative and is probed through git instead.
      if (target.startsWith('/')) {
        void pod.mkdir(target)
        // A session's blobless clone owns a `.git` DIRECTORY; a root checkout is faked as a link file.
        if (options.includes('--filter=blob:none')) void pod.mkdir(`${target}/.git`)
        else void pod.writeFile(`${target}/.git`, 'gitdir: ...')
      }
      return { stderr: '' }
    },
    pull: async (remote, branch, options = []) => {
      calls.push({ cwd, args: ['pull', remote, branch, ...options], env })
      // What git does on divergent history with --ff-only: refuses, leaving the branch as it was.
      if (pullFails) throw new Error('Not possible to fast-forward, aborting.')
      return { files: [], insertions: 0, deletions: 0 }
    },
    status: async () => ({ current: 'main', tracking: null, ahead: 0, behind: 0, files: [], clean: true }),
    log: async () => [],
    readBounded: async () => ({ out: Buffer.alloc(0), overflow: false })
  }
  return runner
}

function clusterAgent(overrides: Partial<Agent['workspace']> = {}, id = 'agent-cluster'): Agent {
  return {
    id,
    name: id,
    runtime: 'claude-acp',
    dir: `/daemon/agents/${id}`,
    mcpServers: [],
    managedSkills: [],
    workspace: {
      mode: 'git-repo',
      // The DAEMON's bookkeeping path, which must never be used as a pod coordinate.
      path: `/daemon/agents/${id}/workspace`,
      gitRepo: 'https://github.com/acme/private.git',
      gitBranch: 'main',
      gitCredential: 'github-app',
      pullOnNewSession: true,
      skills: [],
      ...overrides
    },
    integrations: [],
    output: { mode: 'medium' },
    permissions: { policy: 'ask', autoApprove: [] },
    crons: []
  } as unknown as Agent
}

beforeEach(() => {
  calls = []
  cleared = []
  checkoutExists = false
  probeFailure = undefined
  cloneFails = false
  bundledCloneFails = false
  showRefOut = undefined
  originUrl = 'https://github.com/acme/private.git'
  headBranch = 'main'
  pullFails = false
  clearFails = false
  helperWriteFails = false
  pod = new PodWorkspaceFs(POD_ROOT)
  revs = {}
  uniqueCommits = '0'
  worktreeStatus = ''
  mergeRefAvailable = false
  headRev = undefined
  remoteDefaultBranch = {}
  cloneRefusals = new Set()
  discarded = []
  discardFails = false
  agentPodDown = false
  agentPodReached = []
  pod.ownerAsleep = (path) => refusedByAgentPod('fs', path)
  // Every agent here runs in a pod, so every question of the plane resolves to the sandbox.
  wireTestPlane(workspaces, {
    workspacesOffDisk: true,
    // No runner for an unbound pod, which the manager refuses as `sandbox-unavailable`.
    gitRunnerFor: (_agentId, cwd) => (refusedByAgentPod('git', cwd) ? undefined : recordingRunner(cwd)),
    workspaceFsFor: () => ({ fs: pod, mount: POD_ROOT }),
    clearPath: async (_agentId, root) => {
      if (refusedByAgentPod('clear', root)) return 'no bound channel'
      cleared.push(root)
      // Emptying the checkout is precisely what makes the pod's probe stop finding one.
      if (root === CHECKOUT) checkoutExists = false
      if (clearFails) return 'permission denied'
      return undefined
    },
    // The pool's `clearSessionWorktrees`: the daemon deletes the claim and its volume, so the seam is what a test can watch.
    discardSessions: async (agentId, exceptLeaf) => {
      discarded.push({ agentId, exceptLeaf })
      if (discardFails) throw new Error('session claim delete refused')
    }
  })
  initGitInjection({
    targetFor: (agentId) =>
      agentId.startsWith('local-')
        ? daemonGitCredentialTarget({ shimPath: '/daemon/run/helper.sh', runDir: '/daemon/run' })
        : sandboxGitCredentialTarget(),
    preWarm: async () => undefined,
    capabilityFor: (agentId) => `cap-${agentId}`
  })
})

afterEach(() => {
  workspaces.setPlaneResolver(undefined)
  workspaces.setSourceCacheReader(undefined)
  workspaces.setSourceCacheWriter(undefined)
})

describe('clusterWorkspaceCwd', () => {
  it('puts a checkout one level below the mount, away from the runtime HOME', () => {
    // The mount is also HOME=/agent: a working tree at the root would sit on top of `.claude` and
    // `.codex`, where git reports them as untracked and `git clean` would delete them.
    expect(workspaces.clusterWorkspaceCwd(clusterAgent(), POD_ROOT)).toBe(CHECKOUT)
    // A from-scratch workspace keeps the root — it has no tree to confuse with HOME, and moving it
    // would strand every volume already provisioned.
    expect(workspaces.clusterWorkspaceCwd(clusterAgent({ mode: 'from-scratch' }), POD_ROOT)).toBe(POD_ROOT)
  })

  it('applies the configured working subdirectory inside the pod', () => {
    expect(workspaces.clusterWorkspaceCwd(clusterAgent({ agentDir: 'services/api' }), POD_ROOT)).toBe(
      `${CHECKOUT}/services/api`
    )
  })

  it('names the enclosing checkout in the POD coordinates the cwd is in', async () => {
    // The runtime gets the repository root separately so repo-wide tools can reach `.git` and
    // siblings. Deriving it the local way means `realpathSync` on a path that exists on no
    // filesystem this daemon can see — which throws, and takes every cluster session with it.
    const agent = clusterAgent({ agentDir: 'services/api' })
    expect(
      await workspaces.additionalWorkspaceDirectories(agent, workspaces.clusterWorkspaceCwd(agent, POD_ROOT))
    ).toEqual([CHECKOUT])
    // No subdirectory means the cwd already IS the root, and a second copy of it says nothing.
    expect(await workspaces.additionalWorkspaceDirectories(clusterAgent(), CHECKOUT)).toEqual([])
  })

  it('puts a session-isolated cwd in the clone that session owns, on its own pod (§11)', async () => {
    expect(
      workspaces.clusterWorkspaceCwd(clusterAgent(), POD_ROOT, { isolation: 'session', sessionKey: 'sess-1' })
    ).toBe(sessionCloneOf('sess-1'))
    // The layout is session-layout.ts's in pod coordinates: `<mount>/sessions/<leaf>/workspace`, never a worktree.
    expect(sessionCloneOf('sess-1')).toBe(
      `${POD_ROOT}/sessions/${hostKeyDirName(sessionHostKey('agent-cluster', 'sess-1'))}/workspace`
    )
    expect(sessionCloneOf('sess-1')).not.toContain('/worktrees/')
    // And the configured working subdirectory still applies, one level inside THAT clone.
    const agent = clusterAgent({ agentDir: 'services/api' })
    const scope = { isolation: 'session' as const, sessionKey: 'sess-1' }
    const cwd = workspaces.clusterWorkspaceCwd(agent, POD_ROOT, scope)
    expect(cwd).toBe(`${sessionCloneOf('sess-1')}/services/api`)
    // The repository root handed alongside it is the CLONE, not the shared checkout — widened
    // lexically, because the path exists on no filesystem this daemon could resolve it against.
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, scope)).toEqual([sessionCloneOf('sess-1')])
  })

  it('resolves the console session root to the same clone the runtime stands in', () => {
    // The two composers the console's workspace scope chains must agree, or the panel browses one
    // directory while the runtime writes another.
    const agent = clusterAgent()
    const local = workspaces.sessionWorktreePath(agent, 'sess-1')
    expect(local).toBe(sessionCloneOf('sess-1'))
    expect(
      workspaces.consoleWorkspaceRoot(agent, local, POD_ROOT, { isolation: 'session', sessionKey: 'sess-1' })
    ).toBe(sessionCloneOf('sess-1'))
    // A secondary root's session copy is its clone inside the same session directory.
    expect(
      workspaces.sessionRootDirectory(
        agent,
        {
          path: `${POD_ROOT}/repos/acme/infra/checkout`,
          worktreesPath: `${POD_ROOT}/repos/acme/infra/worktrees`,
          subtreeName: 'acme/infra'
        },
        'sess-1'
      )
    ).toBe(sessionCloneOf('sess-1', 'acme/infra'))
  })
})

describe('preparing a cluster git-repo workspace', () => {
  it('asks the POD whether a checkout exists, and clones inside its fence when it does not', async () => {
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)
    expect(cwd).toBe(CHECKOUT)

    // The existence question went to the pod as git, not to this daemon as a file test.
    expect(calls[0]).toMatchObject({ cwd: CHECKOUT, args: ['rev-parse', '--git-dir'] })

    // And the clone target is RELATIVE to a cwd the shim fences: an absolute target would be argv
    // the fence never inspects, so it could land anywhere on the volume.
    const clone = calls.find((call) => call.args[0] === 'clone')
    expect(clone).toMatchObject({
      cwd: POD_ROOT,
      args: [
        'clone',
        'https://github.com/acme/private.git',
        SANDBOX_CHECKOUT_DIR,
        '--branch',
        'main',
        '--single-branch'
      ]
    })
    // Nothing was created on the daemon's own disk — the whole point of the split.
    expect(existsSync(POD_ROOT)).toBe(false)
  })

  it('pins the placeholder helper in the pod after cloning', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)
    // Written through the runner, in the checkout: a later agent-run git there presents its placeholder, never the image's helper.
    const helper = calls.filter((call) => call.args[0] === 'config' && call.args.includes('--add'))
    expect(helper).toHaveLength(1)
    expect(helper[0]).toMatchObject({ cwd: CHECKOUT })
    expect(helper[0]!.args.at(-1)).toContain('AC_CODEHOST_CREDENTIAL')
    expect(helper[0]!.args.at(-1)).not.toContain('/opt/agentconnect/bin/git-credential')
  })

  it('syncs an existing checkout instead of cloning over it', async () => {
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)

    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
    const fetch = calls.find((call) => call.args[0] === 'fetch')
    expect(fetch).toMatchObject({ cwd: CHECKOUT })
    // The fetch carries the credential pair, or a private repo has nothing to authenticate with.
    expect(fetch!.env).toMatchObject({ AC_AGENT_CHANNEL_AGENT: 'agent-cluster' })
    // The sync pins the configured branch to the fetched tip and checks it out — never a merge.
    expect(calls.find((call) => call.args[0] === 'checkout')).toMatchObject({
      cwd: CHECKOUT,
      args: ['checkout', '--no-recurse-submodules', '--no-track', '-B', 'main', 'refs/remotes/origin/main']
    })
  })

  it('follows a repository rename on a resumed volume, in the pod', async () => {
    // The CP tracks a repository by numeric id, so a rename shows up as a new canonical URL. A
    // resumed volume still points at the old one, and repointing it is what keeps that from being
    // treated as a different workspace.
    checkoutExists = true
    originUrl = 'https://github.com/acme/old-name.git'
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)
    const setUrl = calls.find((call) => call.args[0] === 'remote' && call.args[1] === 'set-url')
    expect(setUrl).toMatchObject({
      cwd: CHECKOUT,
      args: ['remote', 'set-url', 'origin', 'https://github.com/acme/private.git']
    })
  })

  it('refuses a checkout on the volume whose origin is not a trusted GitHub remote', async () => {
    // Fail-closed, exactly as the local path is: a volume that survived from somewhere else must not
    // have daemon-managed git run against whatever origin it carries.
    checkoutExists = true
    originUrl = 'https://evil.example/acme/private.git'
    await expect(workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)).rejects.toThrow(
      /not a trusted GitHub remote/
    )
    expect(calls.some((call) => call.args[0] === 'fetch')).toBe(false)
  })

  it('empties a partial checkout in the pod when a clone fails, then reports the failure', async () => {
    // Left behind, git would refuse to clone into a non-empty directory forever after, while the
    // probe kept saying there is no usable checkout. There is no `rmSync` that can reach it.
    cloneFails = true
    await expect(workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)).rejects.toThrow(/remote hung up/)
    expect(cleared).toEqual([CHECKOUT])
  })

  it.each([
    ['the channel dropped', () => new GitTransportError('shim channel closed')],
    ['the runner refused', () => new WorkspaceViolationError('no running sandbox', 'sandbox-unavailable')]
  ])('neither clones nor empties the checkout when its probe never reached git (%s)', async (_label, failure) => {
    // The checkout is there, so reading this as "clone it" would empty it through the failed clone's cleanup.
    checkoutExists = true
    const thrown = failure()
    probeFailure = thrown
    await expect(workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)).rejects.toBe(thrown)
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
    expect(cleared).toEqual([])
  })

  it('does no git at all for a from-scratch cluster workspace', async () => {
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent({ mode: 'from-scratch' }), POD_ROOT)
    expect(cwd).toBe(POD_ROOT)
    expect(calls).toEqual([])
  })

  it('falls back to the historical mount when a legacy shim reported none', async () => {
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), undefined)
    expect(cwd).toBe(CHECKOUT)
  })
})
describe('replacing a cluster workspace in place', () => {
  /** Activation reads and writes its materialization marker beside the daemon-side bookkeeping
   *  path, so these need a real one — it is the only local state this function keeps. */
  function bookkeepingAgent(overrides: Partial<Agent['workspace']> = {}): Agent {
    const path = join(mkdtempSync(join(tmpdir(), 'ac-cluster-act-')), 'workspace')
    return clusterAgent({ path, ...overrides })
  }

  /**
   * Establish a marker the only way a cluster agent legitimately can: a preparation that PROVED the
   * volume. Here that is a fresh clone, whose `--branch` decided HEAD.
   *
   * Activation deliberately does not seed one, so a test that used it to set up would be asserting
   * against a marker no volume ever backed — which is exactly the circularity under test.
   */
  async function withProvenMarker(overrides: Partial<Agent['workspace']> = {}): Promise<Agent> {
    const agent = bookkeepingAgent(overrides)
    checkoutExists = false
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    calls.length = 0
    return agent
  }

  it('is a no-op for a first activation, leaving the clone to session preparation', async () => {
    // No marker means nothing to replace: the volume either has no checkout, which preparation
    // clones, or has one that convergence fixes. Refusing here would make a git-repo cluster agent
    // impossible to create at all, since `replace` is true whenever there is no previous marker.
    const agent = bookkeepingAgent()
    await expect(
      workspaces.prepareWorkspaceForActivation(agent, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
    expect(calls).toEqual([])
  })

  it('does not seed a marker from the target, which preparation would read back as proof', async () => {
    // The circle this closes: activation recording the TARGET says something about a volume nothing
    // has inspected, and cluster preparation then treats that as attestation of the repository. So an
    // existing unproven volume with a failing pull would be accepted.
    const agent = bookkeepingAgent()
    await workspaces.prepareWorkspaceForActivation(agent, { reconcileMaterialization: true })

    checkoutExists = true
    pullFails = true
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    // Still unproven, so a conversion stays detectable rather than being silently accepted.
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await expect(
      workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
  })

  it('lets a rollback and a same-workspace repair through, which a blanket refusal stranded', async () => {
    // The sequence that matters: a rejected git→git edit restores the original row and re-activates
    // it with `reconcileWorkspace`. When that restoration was refused too, the agent stayed staged
    // and offline — the failure the refusal was supposed to prevent, made permanent.
    const agent = await withProvenMarker()
    await expect(
      workspaces.prepareWorkspaceForActivation(agent, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
    await expect(workspaces.prepareWorkspaceForActivation(agent)).resolves.toBeTypeOf('function')
  })

  it('refreshes the marker after preparation, so a rename elsewhere does not strand a repair', async () => {
    // move away → repository renamed while the agent is on another daemon → move back. Ordinary
    // placement activation asks for no reconciliation, so nothing else refreshes this daemon's
    // marker; preparation converges the shared volume to the new URL and has to record that, or a
    // later repair reads the old marker as a CHANGE and refuses an agent whose checkout is correct.
    const agent = await withProvenMarker()
    const renamed = {
      ...agent,
      workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/renamed.git' }
    } as Agent
    checkoutExists = true
    originUrl = 'https://github.com/acme/private.git'
    await workspaces.prepareClusterWorkspace(renamed, POD_ROOT)
    expect(calls.some((call) => call.args[0] === 'remote' && call.args[1] === 'set-url')).toBe(true)

    await expect(
      workspaces.prepareWorkspaceForActivation(renamed, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
  })

  it('leaves the marker alone when a refused sync keeps the volume on the old branch', async () => {
    // `syncWorkspaceRef` switches to the configured branch, but an uncommitted edit it would rewrite
    // makes git refuse and the volume stays where it was. Recording the new branch there would tell
    // every later activation that nothing changed, and the agent would run the wrong branch
    // indefinitely — silently, which is what makes it expensive.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitBranch: 'release' } } as Agent
    checkoutExists = true
    headBranch = 'main' // the volume never left `main`
    pullFails = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)

    // Unproven, so the edit's replacement is still due: the next preparation empties the checkout
    // and clones the configured branch rather than serving `main` forever.
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    calls.length = 0
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('release')
  })

  it('records the marker once the volume is provably on the configured branch', async () => {
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitBranch: 'release' } } as Agent
    checkoutExists = true
    headBranch = 'release' // the volume IS on it, and the pull succeeded
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    await expect(
      workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
  })

  it('will not trust a rewritten origin that no successful pull backs up, on ANY attempt', async () => {
    // A rewritten URL says nothing about the tree that was already there: the branch name can match
    // in both repositories while the content is the old one. Only a pull that succeeded against the
    // new origin shows otherwise — and the proof has to survive a retry, which is what makes it a
    // question about the stored marker rather than about what this call happened to rewrite.
    const agent = await withProvenMarker()
    const renamed = {
      ...agent,
      workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/renamed.git' }
    } as Agent
    checkoutExists = true
    originUrl = 'https://github.com/acme/private.git' // convergence has to rewrite it
    pullFails = true
    await workspaces.prepareClusterWorkspace(renamed, POD_ROOT)

    // SECOND attempt: `set-url` persisted, so the origin already matches and nothing is rewritten
    // this time. Keyed off that, the proof would evaporate and the marker would advance over a tree
    // no pull has ever reached.
    originUrl = 'https://github.com/acme/renamed.git'
    await workspaces.prepareClusterWorkspace(renamed, POD_ROOT)
    // Nothing an EDIT asked for, so the unproven volume is left in place rather than replaced.
    expect(cleared).toEqual([])

    // And once a pull from the new origin does succeed, it is proven and recorded.
    pullFails = false
    await workspaces.prepareClusterWorkspace(renamed, POD_ROOT)
    await expect(
      workspaces.prepareWorkspaceForActivation(renamed, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
    expect(cleared).toEqual([])
  })

  it('records a conversion of an EXISTING checkout instead of refusing it', async () => {
    // Activation cannot do the replacement itself: it has no atomic swap through the shim and runs
    // before the CP has acknowledged the edit, so anything destructive here would have to survive a
    // rollback that cannot restore it. It records the intent; the pod's preparation carries it out.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await expect(
      workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    ).resolves.toBeTypeOf('function')
    expect(calls).toEqual([])
    expect(cleared).toEqual([])

    checkoutExists = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    // Emptied, then re-cloned from the new repository — the replacement the edit asked for.
    expect(cleared).toEqual([CHECKOUT])
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('https://github.com/acme/other.git')
    // Never converged onto the previous tree, which is what a rewritten origin alone would do.
    expect(calls.some((call) => call.args[1] === 'set-url')).toBe(false)
  })

  it('does not replace the volume twice for one edit', async () => {
    // The marker advances when preparation proves the new workspace, and that — not the intent
    // file — is what ends the conversion. A leftover intent must not re-wipe a converged volume.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
  })

  it('leaves an intent inert once the marker proves the workspace', async () => {
    // An activation rejected before its preparation touched anything: the intent stands, because
    // withdrawing it is unsafe in the case where preparation HAD started. It costs nothing here —
    // the restored definition's marker still proves the volume, so nothing is replaced.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    const rollback = await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    rollback()

    checkoutExists = true
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    expect(cleared).toEqual([])
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
  })

  it('re-materializes when the conversion failed between emptying the checkout and proving it', async () => {
    // `cloneRepoInSandbox` can create the checkout and still throw — the repo-local helper pin runs
    // after the clone's own cleanup — and the marker write after it is best-effort. Either way the
    // volume holds the new tree while nothing has proved it, and the definition that arrives next is
    // as likely to be the CP's rollback as a retry. A marker still naming the emptied workspace
    // would send that rollback down the converge-and-pull path over the rejected tree.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    helperWriteFails = true
    await expect(workspaces.prepareClusterWorkspace(moved, POD_ROOT)).rejects.toThrow(/helper pin refused/)

    helperWriteFails = false
    cleared.length = 0
    calls.length = 0
    await workspaces.prepareWorkspaceForActivation(agent, { reconcileMaterialization: true })
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('https://github.com/acme/private.git')
    // Never the alternative: repointing the rejected tree at the original origin and pulling.
    expect(calls.some((call) => call.args[1] === 'set-url')).toBe(false)
  })

  /** An activation rejected AFTER its preparation already replaced the volume: `ensureHostAsync`
   *  runs before the ACK, so an ACP failure, a supersession or a staging-commit failure all land
   *  here. Returns the daemon state the CP's rollback then activates the original definition into. */
  async function rejectedAfterConversion(runRollback: boolean): Promise<Agent> {
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    const rollback = await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    if (runRollback) rollback()
    cleared.length = 0
    calls.length = 0
    return agent
  }

  it('does not tell the restored definition that the volume never changed', async () => {
    // Nothing reaches a pod's tree to put the old checkout back, so a marker restored to the previous
    // workspace would be a claim about a volume that now holds the REJECTED repository — and the CP's
    // own rollback would be ACKed onto it, silently, with pull failures degrading as usual.
    const original = await rejectedAfterConversion(true)

    await workspaces.prepareWorkspaceForActivation(original, { reconcileMaterialization: true })
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(original, POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('https://github.com/acme/private.git')
  })

  it('recovers the same way when the activation rollback never ran', async () => {
    // The marker describing the volume is what arms the reverse conversion, so recovery does not
    // depend on a rollback closure that a crash — or a failure path that forgets it — never calls.
    const original = await rejectedAfterConversion(false)

    await workspaces.prepareWorkspaceForActivation(original, { reconcileMaterialization: true })
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(original, POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('https://github.com/acme/private.git')
  })

  it('fails closed when the pod will not empty the checkout', async () => {
    // Proceeding would clone into a non-empty directory — or, worse, converge the new origin onto
    // the previous repository's tree and serve it as the new workspace.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    clearFails = true
    await expect(workspaces.prepareClusterWorkspace(moved, POD_ROOT)).rejects.toThrow(/could not replace/)
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
  })

  it('removes the checkout when the workspace converts back to from-scratch', async () => {
    // The pod's volume outlives the mode, and the runtime's cwd becomes the mount root: a `repo/`
    // left behind would sit in the scratch workspace as the previous repository's working tree.
    const agent = await withProvenMarker()
    const scratch = { ...agent, workspace: { ...agent.workspace, mode: 'from-scratch' } } as Agent
    await workspaces.prepareWorkspaceForActivation(scratch, { reconcileMaterialization: true })
    checkoutExists = true
    expect(await workspaces.prepareClusterWorkspace(scratch, POD_ROOT)).toBe(POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
    expect(calls).toEqual([])

    // And the marker now says scratch, so the next session does not empty it again.
    await workspaces.prepareClusterWorkspace(scratch, POD_ROOT)
    expect(cleared).toEqual([CHECKOUT])
  })

  it('leaves every session pod alive when the activation is rejected before its preparation ran', async () => {
    // The retirement deletes claims, and a claim takes its volume — the session's clone AND its runtime
    // HOME — with it, which no rollback restores. Activation runs before the CP has acknowledged the
    // edit and its sandbox-mode rollback is empty, so a retirement here would be irreversible loss for
    // an edit that is then rejected. It records the intent; the conversion carries it out.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    const rollback = await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    rollback()
    expect(discarded).toEqual([])
    expect(cleared).toEqual([])

    // And the restored definition still proves the volume, so its next turns retire nothing either.
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT, {
      sessionKey: 'sess-1',
      isolation: 'session',
      initiatedBy: 'alice'
    })
    expect(discarded).toEqual([])
  })

  it('retires the session pods when the conversion runs, sparing the session it is preparing', async () => {
    // Their clones are of the repository being replaced, so they go with the checkout — but the leaf
    // being prepared keeps its pod and has its own directory emptied instead, or the preparation would
    // be deleting the volume it is about to clone into.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    const leaf = hostKeyDirName(sessionHostKey(agent.id, 'sess-1'))
    const cwd = await workspaces.prepareClusterWorkspace(moved, POD_ROOT, {
      sessionKey: 'sess-1',
      isolation: 'session',
      initiatedBy: 'alice'
    })
    expect(discarded).toEqual([{ agentId: agent.id, exceptLeaf: leaf }])
    expect(cleared).toEqual([CHECKOUT, `${POD_ROOT}/sessions/${leaf}`])
    // Re-cloned from the NEW repository, into the directory the conversion just emptied.
    expect(cwd).toBe(`${POD_ROOT}/sessions/${leaf}/workspace`)
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('https://github.com/acme/other.git')

    // Proven now, so the sibling session that prepares next retires nobody — least of all this one.
    discarded.length = 0
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT, {
      sessionKey: 'sess-2',
      isolation: 'session',
      initiatedBy: 'alice'
    })
    expect(discarded).toEqual([])
  })

  it('retires every session pod for a shared session, which names no leaf to spare', async () => {
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    expect(discarded).toEqual([{ agentId: agent.id, exceptLeaf: undefined }])
    expect(cleared).toEqual([CHECKOUT])
  })

  it('fails closed when a session pod will not retire, and retries on the next preparation', async () => {
    // Fail-closed like the checkout beside it: a retirement nothing proved happened leaves the marker
    // unproven, so the next preparation runs the conversion again instead of cloning over stale pods.
    const agent = await withProvenMarker()
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    discardFails = true
    await expect(workspaces.prepareClusterWorkspace(moved, POD_ROOT)).rejects.toThrow(/session claim delete refused/)
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)

    discardFails = false
    checkoutExists = true
    await workspaces.prepareClusterWorkspace(moved, POD_ROOT)
    expect(discarded).toHaveLength(2)
    expect(cleared).toEqual([CHECKOUT, CHECKOUT])
    expect(calls.find((call) => call.args[0] === 'clone')?.args).toContain('https://github.com/acme/other.git')
  })

  it('leaves a from-scratch cluster workspace alone, whose activation touches only bookkeeping', async () => {
    // It creates and empties the daemon-side directory that IS the bookkeeping identity; the pod's
    // volume is not involved, so refusing here would break the mode that already works. A real path,
    // because this one legitimately does touch this disk.
    const path = join(mkdtempSync(join(tmpdir(), 'ac-cluster-scratch-')), 'workspace')
    await expect(
      workspaces.prepareWorkspaceForActivation(clusterAgent({ mode: 'from-scratch', path }))
    ).resolves.toBeTypeOf('function')
    rmSync(dirname(path), { recursive: true, force: true })
  })
})

/**
 * Session isolation on a pool member, which `--k8s` refused outright until the workspace-fs seam
 * existed. Everything here is the SAME code the self-hosted path runs — the only difference is which
 * filesystem answers `stat`/`mkdir`/`rmTree` and which coordinates the paths are composed in.
 */
describe('per-session clones on the session pod (git-workspace-model §11)', () => {
  const SESSION = { sessionKey: 'sess-1', isolation: 'session' as const, initiatedBy: 'alice' }
  const PRIMARY = 'https://github.com/acme/private.git'

  it('clones the primary into the session directory, blobless and from the remote, with no worktree of the checkout', async () => {
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    expect(cwd).toBe(sessionCloneOf('sess-1'))

    // The directory is the pod's, created through the seam rather than with a daemon-side mkdir, and
    // the clone's `.git` is its own directory — the object store nothing else shares.
    expect(await pod.stat(sessionDirOf('sess-1'))).toBe('dir')
    expect(await pod.stat(`${cwd}/.git`)).toBe('dir')
    const clone = calls.find((call) => call.args[0] === 'clone' && call.args[1] === PRIMARY)
    // Staged beside its target and run from the session directory — the path that names the session's pod.
    expect(clone).toMatchObject({ cwd: sessionDirOf('sess-1') })
    expect(clone!.args[2]).toMatch(new RegExp(`^${cwd}\\.clone-`))
    expect(clone!.args).toEqual(
      expect.arrayContaining(['--filter=blob:none', '--no-checkout', '--branch', 'main', '--single-branch'])
    )
    const staged = clone!.args[2]
    // Put on its own branch at the remote's tip, in the clone, out of subcommands the sandbox admits; the checkout is the parent of nothing.
    const draw = calls.find((call) => call.args[0] === 'branch')
    expect(draw).toMatchObject({ cwd: staged })
    expect(draw!.args.slice(0, 2)).toEqual(['branch', '--no-track'])
    expect(draw!.args.at(-1)).toBe('refs/remotes/origin/main')
    expect(
      calls.some((call) => call.cwd === staged && call.args[0] === 'symbolic-ref' && call.args[1] === 'HEAD')
    ).toBe(true)
    expect(calls.some((call) => call.cwd === staged && call.args[0] === 'reset' && call.args[1] === '--hard')).toBe(
      true
    )
    expect(await pod.stat(`${cwd}/.git`)).toBe('dir')
    expect(await pod.stat(staged!)).toBe('missing')
    expect(calls.some((call) => call.args[0] === 'worktree')).toBe(false)
    expect(await pod.stat(WORKTREES)).toBe('missing')
    // Nothing about it names the daemon's own bookkeeping directory, and nothing landed on this disk.
    expect(JSON.stringify(calls)).not.toContain('/daemon/agents')
    expect(existsSync(SESSIONS)).toBe(false)
    expect(existsSync('/daemon/agents/agent-cluster/sessions')).toBe(false)
  })

  it('reuses the clone on the next turn instead of cloning again', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    calls.length = 0

    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    expect(cwd).toBe(sessionCloneOf('sess-1'))
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
    // Reused because the POD said the clone's `.git` is there, not this daemon's disk.
    expect(await pod.stat(`${cwd}/.git`)).toBe('dir')
  })

  it('gives a second session its own directory', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    const other = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, {
      ...SESSION,
      sessionKey: 'sess-2'
    })
    expect(other).toBe(sessionCloneOf('sess-2'))
    expect(sessionDirOf('sess-2')).not.toBe(sessionDirOf('sess-1'))
    expect(await pod.stat(`${sessionCloneOf('sess-1')}/.git`)).toBe('dir')
  })

  it('fetches the reviewed refs into the clone and checks the exact head out', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const id = workspaces.sessionWorktreeId('sess-1')
    revs[`refs/agentconnect/reviews/${id}/base`] = base
    revs[`refs/agentconnect/reviews/${id}/head`] = head

    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, {
      ...SESSION,
      review: { pullNumber: 7, baseSha: base, headSha: head }
    })
    expect(cwd).toBe(sessionCloneOf('sess-1'))

    // Into the clone's own object store, never the checkout's.
    const fetch = calls.find((call) => call.args[0] === 'fetch')
    expect(fetch).toMatchObject({ cwd: calls.find((call) => call.args[0] === 'clone')!.args[2] })
    expect(fetch!.args).toContain(`+refs/pull/7/head:refs/agentconnect/reviews/${id}/head`)
    // The exact head is the start point, and HEAD is re-verified against it once the branch is drawn there.
    expect(calls.find((call) => call.args[0] === 'branch')!.args.at(-1)).toBe(head)
  })

  it('refuses a review clone whose head ref is not the verified revision', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const id = workspaces.sessionWorktreeId('sess-1')
    revs[`refs/agentconnect/reviews/${id}/base`] = base
    // The head ref resolving elsewhere is exactly the case the verification exists for.
    revs[`refs/agentconnect/reviews/${id}/head`] = 'c'.repeat(40)
    await expect(
      workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, {
        ...SESSION,
        review: { pullNumber: 7, baseSha: base, headSha: head }
      })
    ).rejects.toThrow(/did not resolve to the requested SHA/)
  })

  it('hands a revision-only review an empty directory inside the session directory', async () => {
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, {
      ...SESSION,
      githubReviewRevisionOnly: true
    })
    expect(cwd).toBe(sessionCloneOf('sess-1'))
    // Staged then published by a rename, on the volume — and empty, so nothing was cloned.
    expect(await pod.stat(cwd)).toBe('dir')
    expect(await pod.readdir(cwd)).toEqual([])
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
  })

  it('removes the session directory through the seam, in the pod coordinates it was created in', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    calls.length = 0

    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-1')).toEqual({ outcome: 'removed' })
    // Judged in the clone — its status and its unreachable commits — before the whole directory goes.
    expect(calls.find((call) => call.args[0] === 'status')).toMatchObject({ cwd: sessionCloneOf('sess-1') })
    expect(pod.removed).toContain(sessionDirOf('sess-1'))
    expect(await pod.stat(sessionDirOf('sess-1'))).toBe('missing')
  })

  it('judges only the clones when asked for that half, and only the worktrees for the other', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    // The pod holds no legacy worktree of this session, so that half has nothing to remove.
    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-1', 'worktrees')).toEqual({ outcome: 'absent' })
    expect(await pod.stat(sessionDirOf('sess-1'))).toBe('dir')
    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-1', 'clones')).toEqual({ outcome: 'removed' })
    expect(await pod.stat(sessionDirOf('sess-1'))).toBe('missing')
    // A session that never had a directory on this pod reads as absent, never as a failure.
    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-9', 'clones')).toEqual({ outcome: 'absent' })
  })

  it('keeps a dirty clone, judged by the POD and not by an empty directory on this disk', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    worktreeStatus = ' M a.txt\n'

    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-1')).toEqual({
      outcome: 'retained',
      reason: 'dirty'
    })
    expect(await pod.stat(sessionCloneOf('sess-1'))).toBe('dir')
  })

  it('keeps a leftover the runtime refilled, instead of deleting it recursively', async () => {
    // The `.git` directory is gone, so this is the reclaim-a-provably-empty-leftover branch. On the pod
    // the runtime is still writing to the volume, so emptiness cannot be proved in one round trip and
    // acted on in another — the removal itself has to refuse a directory that is no longer empty.
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    const cwd = sessionCloneOf('sess-1')
    pod.dirs.delete(`${cwd}/.git`)
    pod.files.set(`${cwd}/work.txt`, 'untracked work')

    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-1')).toEqual({
      outcome: 'retained',
      reason: 'dirty'
    })
    expect(await pod.stat(`${cwd}/work.txt`)).toBe('file')
  })

  it('keeps a clone holding commits no remote can reach', async () => {
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    uniqueCommits = '2'

    expect(await workspaces.removeSessionWorktree(clusterAgent(), 'sess-1')).toEqual({
      outcome: 'retained',
      reason: 'unique-commits'
    })
  })

  it('refuses a session directory the pod does not report as a directory', async () => {
    // On the pod the fd-anchored descent is the containment; the daemon still refuses what it sees.
    pod.links.add(sessionDirOf('sess-1'))
    await expect(workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)).rejects.toThrow(
      /must not be a symlink/
    )
  })

  it('leaves a shared session on the checkout, with no session directory at all', async () => {
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, {
      sessionKey: 'sess-1',
      isolation: 'shared'
    })
    expect(cwd).toBe(CHECKOUT)
    expect(await pod.stat(WORKTREES)).toBe('missing')
    expect(await pod.stat(SESSIONS)).toBe('missing')
  })
})

/**
 * Secondary workspace roots on the pod volume (multi-repository-workspaces.md phase 7).
 *
 * Same code as the self-hosted path, same decisions — the only difference is which filesystem
 * answers `stat`/`readdir`/`mkdir`/`rename`/`rmdir` and which coordinates the paths are composed in.
 * So every assertion here is about the POD's `<mount>/repos/<owner>/<repo>` tree, and about nothing
 * appearing on this daemon's own disk, where the runtime would never see it.
 */
describe('secondary roots on the pod volume', () => {
  const REPOS = `${POD_ROOT}/repos`
  const INFRA = `${REPOS}/acme/infra`
  const SHARED = `${REPOS}/example-co/shared-library`

  function agentWithRoots(
    rows: Array<{
      repoFullName: string
      repoId: string
      provider?: string
      materialize?: 'always' | 'decision' | 'on-demand'
    }> = [{ repoFullName: 'acme/infra', repoId: '42' }]
  ): Agent {
    return clusterAgent({ additionalRepos: rows } as Partial<Agent['workspace']>)
  }

  beforeEach(() => {
    remoteDefaultBranch = { 'acme/infra': 'trunk', 'example-co/shared-library': 'release' }
  })

  it('materializes each root under the mount, attested through the seam', async () => {
    await workspaces.prepareClusterWorkspace(agentWithRoots(), POD_ROOT)

    // The clone stages beside the checkout and is published by a rename, on the volume.
    const clone = calls.find((call) => call.args[0] === 'clone' && call.args[1]!.includes('acme/infra'))
    expect(clone!.args[2]).toMatch(new RegExp(`^${INFRA}/checkout\\.clone-`))
    // `--branch` carries what the REMOTE reported, since the CP projects no branch for a secondary.
    expect(clone!.args).toContain('trunk')
    expect(await pod.stat(`${INFRA}/checkout/.git`)).toBe('file')
    expect(JSON.parse((await pod.readFile(`${INFRA}/.materialization.json`))!)).toEqual({
      provider: 'github',
      repoId: '42',
      repoFullName: 'acme/infra',
      branch: 'trunk'
    })
    // Nothing landed on the daemon's own disk, where the runtime would never see it.
    expect(existsSync(REPOS)).toBe(false)
    expect(existsSync('/daemon/agents/agent-cluster/repos')).toBe(false)
  })

  it('materializes a GitLab project under `_gitlab/<id>` from its instance, pinning that instance’s credentials', async () => {
    remoteDefaultBranch['example-group/sub/example-project'] = 'develop'
    const agent = agentWithRoots([
      { repoFullName: 'example-group/sub/example-project', repoId: '4455667', provider: 'gitlab' }
    ])
    const GITLAB = `${REPOS}/_gitlab/4455667`

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT)

    // Cloned from the instance under GitLab's `.git` rule, at the branch the remote reported, by id on the volume.
    const clone = calls.find(
      (call) => call.args[0] === 'clone' && call.args[1] === 'https://gitlab.com/example-group/sub/example-project.git'
    )
    expect(clone!.args[2]).toMatch(new RegExp(`^${GITLAB}/checkout\\.clone-`))
    expect(clone!.args).toEqual(expect.arrayContaining(['--branch', 'develop']))
    // The clone's injected credential block pins gitlab.com, and so does the repo-local pin the checkout gets.
    expect(Object.values(clone!.env)).toContain('credential.https://gitlab.com.helper')
    expect(Object.values(clone!.env)).not.toContain('credential.https://github.com.helper')
    // Written into the staged clone before it is published onto `checkout`.
    const pin = calls.find(
      (call) => call.cwd?.startsWith(`${GITLAB}/checkout`) && call.args[0] === 'config' && call.args.includes('--add')
    )
    expect(pin!.args).toContain('credential.https://gitlab.com.helper')
    expect(JSON.parse((await pod.readFile(`${GITLAB}/.materialization.json`))!)).toEqual({
      provider: 'gitlab',
      repoId: '4455667',
      repoFullName: 'example-group/sub/example-project',
      branch: 'develop'
    })
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([`${GITLAB}/checkout`])
    expect((await workspaces.readySecondaryRoots(agent)).map((root) => root.repoFullName)).toEqual([
      'example-group/sub/example-project'
    ])
    expect(existsSync('/daemon/agents/agent-cluster/repos')).toBe(false)
  })

  it('hands a shared session the checkouts and an isolated one its own clones, in pod paths', async () => {
    const agent = agentWithRoots([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    const shared = { sessionKey: 'sess-1', isolation: 'shared' as const }
    expect(await workspaces.prepareClusterWorkspace(agent, POD_ROOT, shared)).toBe(CHECKOUT)
    expect(await workspaces.additionalWorkspaceDirectories(agent, CHECKOUT, shared)).toEqual([
      `${INFRA}/checkout`,
      `${SHARED}/checkout`
    ])

    checkoutExists = true
    calls.length = 0
    const isolated = { sessionKey: 'sess-2', isolation: 'session' as const, initiatedBy: 'alice' }
    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, isolated)
    expect(calls.some((call) => call.args[0] === 'pull')).toBe(false)
    expect(cwd).toBe(sessionCloneOf('sess-2'))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, isolated)).toEqual([
      sessionCloneOf('sess-2', 'acme/infra'),
      sessionCloneOf('sess-2', 'example-co/shared-library')
    ])
    // Each root was cloned from ITS remote into the session directory, at the branch that remote reported.
    const clones = calls.filter((call) => call.args[0] === 'clone' && call.args.includes('--filter=blob:none'))
    const infra = clones.find((call) => call.args[1] === 'https://github.com/acme/infra')
    expect(infra!.args[2]).toMatch(new RegExp(`^${sessionCloneOf('sess-2', 'acme/infra')}\\.clone-`))
    expect(infra!.args).toEqual(expect.arrayContaining(['--branch', 'trunk']))
    const library = clones.find((call) => call.args[1] === 'https://github.com/example-co/shared-library')
    expect(library!.args).toEqual(expect.arrayContaining(['--branch', 'release']))
    expect(calls.some((call) => call.args[0] === 'worktree' && call.args[1] === 'add')).toBe(false)
  })

  it('prepares only the `always` rows on the agent pod and a session pod, handing each session its clone directory', async () => {
    const agent = agentWithRoots([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }
    ])
    const shared = { sessionKey: 'sess-1', isolation: 'shared' as const }
    const sharedClones = `${POD_ROOT}/clones/${workspaces.sessionWorktreeId('sess-1')}`

    expect(await workspaces.prepareClusterWorkspace(agent, POD_ROOT, shared)).toBe(CHECKOUT)
    expect(await pod.stat(sharedClones)).toBe('dir')
    expect(await workspaces.additionalWorkspaceDirectories(agent, CHECKOUT, shared)).toEqual([
      `${INFRA}/checkout`,
      sharedClones
    ])

    checkoutExists = true
    const isolated = { sessionKey: 'sess-2', isolation: 'session' as const, initiatedBy: 'alice' }
    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, isolated)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, isolated)).toEqual([
      sessionCloneOf('sess-2', 'acme/infra'),
      `${sessionDirOf('sess-2')}/repos`
    ])
    // Neither pod asked about, cloned or checked out the on-demand row, and nothing landed on this disk.
    expect(calls.some((call) => call.args.some((arg) => arg.includes('shared-library')))).toBe(false)
    expect(await pod.stat(SHARED)).toBe('missing')
    expect(existsSync('/daemon/agents/agent-cluster/clones')).toBe(false)
  })

  it('makes a scratch session pod its own directory when every row is on demand, and hands its repos/ out', async () => {
    const agent = clusterAgent({
      mode: 'from-scratch',
      additionalRepos: [{ repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }]
    } as Partial<Agent['workspace']>)
    const isolated = { sessionKey: 'sess-scratch', isolation: 'session' as const }

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, isolated)

    // Made on the session's pod, in its coordinates, with the cwd record and the clone directory inside.
    expect(cwd).toBe(POD_ROOT)
    expect(await pod.stat(sessionDirOf('sess-scratch'))).toBe('dir')
    expect(JSON.parse((await pod.readFile(cwdRecordOf('sess-scratch')))!)).toEqual({ subtreeName: null })
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, isolated)).toEqual([
      `${sessionDirOf('sess-scratch')}/repos`
    ])
    expect(calls.some((call) => call.args.some((arg) => arg.includes('shared-library')))).toBe(false)
    expect(existsSync('/daemon/agents/agent-cluster/sessions')).toBe(false)
  })

  it('makes a grant-only agent’s shared and session-pod sessions their clone directories', async () => {
    const agent = clusterAgent({
      mode: 'from-scratch',
      additionalInstallations: [{ provider: 'github', accountLogin: 'acme', access: 'read', materialize: 'on-demand' }]
    } as Partial<Agent['workspace']>)
    const shared = { sessionKey: 'sess-1', isolation: 'shared' as const }
    const sharedClones = `${POD_ROOT}/clones/${workspaces.sessionWorktreeId('sess-1')}`
    const isolated = { sessionKey: 'sess-scratch', isolation: 'session' as const }

    const sharedCwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, shared)
    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, isolated)

    expect(await pod.stat(sharedClones)).toBe('dir')
    expect(await workspaces.additionalWorkspaceDirectories(agent, sharedCwd, shared)).toEqual([sharedClones])
    expect(await pod.stat(sessionDirOf('sess-scratch'))).toBe('dir')
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, isolated)).toEqual([
      `${sessionDirOf('sess-scratch')}/repos`
    ])
    expect((await workspaces.sessionOnDemandClones(agent, isolated))?.installations).toEqual([
      {
        hostName: 'GitHub',
        accountLogin: 'acme',
        repoFullName: 'acme/<repo>',
        cloneUrl: 'https://github.com/acme/<repo>'
      }
    ])
    // Nothing was cloned on either pod, and nothing landed on this disk.
    expect(calls.some((call) => call.args[0] === 'clone')).toBe(false)
    expect(existsSync('/daemon/agents/agent-cluster/clones')).toBe(false)
  })

  it('clones an on-demand repository into a session pod only as its review’s exact cwd', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const id = workspaces.sessionWorktreeId('sess-review')
    revs[`refs/agentconnect/reviews/${id}/base`] = base
    revs[`refs/agentconnect/reviews/${id}/head`] = head
    const agent = agentWithRoots([
      { repoFullName: 'acme/infra', repoId: '42', materialize: 'on-demand' },
      { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }
    ])
    const resumed = { sessionKey: 'sess-review', isolation: 'session' as const }

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, {
      ...resumed,
      reviewRepoFullName: 'acme/infra',
      review: { pullNumber: 9, baseSha: base, headSha: head }
    })

    expect(cwd).toBe(sessionCloneOf('sess-review', 'acme/infra'))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, resumed)).toEqual([
      sessionCloneOf('sess-review'),
      `${sessionDirOf('sess-review')}/repos`
    ])
    expect(
      (await workspaces.sessionOnDemandClones(agent, resumed))?.repositories.map((repo) => repo.repoFullName)
    ).toEqual(['example-co/shared-library'])
    expect(calls.some((call) => call.args.some((arg) => arg.includes('shared-library')))).toBe(false)
  })

  it('clones a repository only an installation grant covers into a session pod as its review’s cwd, and resumes it there', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const id = workspaces.sessionWorktreeId('sess-review')
    revs[`refs/agentconnect/reviews/${id}/base`] = base
    revs[`refs/agentconnect/reviews/${id}/head`] = head
    remoteDefaultBranch['example-co/tools'] = 'main'
    const agent = clusterAgent({
      additionalRepos: [{ repoFullName: 'acme/infra', repoId: '42', materialize: 'on-demand' }],
      additionalInstallations: [
        { provider: 'github', accountLogin: 'example-co', access: 'read', materialize: 'on-demand' }
      ]
    } as Partial<Agent['workspace']>)
    const resumed = { sessionKey: 'sess-review', isolation: 'session' as const }
    const handed = [sessionCloneOf('sess-review'), `${sessionDirOf('sess-review')}/repos`]

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, {
      ...resumed,
      reviewRepoFullName: 'example-co/tools',
      reviewRepoId: '901',
      review: { pullNumber: 9, baseSha: base, headSha: head }
    })

    expect(cwd).toBe(sessionCloneOf('sess-review', 'example-co/tools'))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, resumed)).toEqual(handed)
    expect(
      (await workspaces.sessionOnDemandClones(agent, resumed))?.repositories.map((repo) => repo.repoFullName)
    ).toEqual(['acme/infra'])
    expect(await pod.stat(`${REPOS}/example-co`)).toBe('missing')
    // A later turn names no review: the session's record and its clone's attestation answer, from the session pod alone.
    pod.ownerAsleep = (path) => !path.startsWith(`${SESSIONS}/`)
    expect(await workspaces.prepareClusterWorkspace(agent, POD_ROOT, resumed)).toBe(cwd)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, resumed)).toEqual(handed)
    // A grant that is gone leaves the record naming nothing it may prepare.
    const revoked = clusterAgent({
      additionalRepos: [{ repoFullName: 'acme/infra', repoId: '42', materialize: 'on-demand' }]
    } as Partial<Agent['workspace']>)
    expect(await workspaces.prepareClusterWorkspace(revoked, POD_ROOT, resumed)).toBe(sessionCloneOf('sess-review'))
  })

  it('judges a shared session’s clone directory on the agent pod, keeping one that holds work', async () => {
    const agent = agentWithRoots([
      { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'on-demand' }
    ])
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT, { sessionKey: 'sess-1', isolation: 'shared' })
    const clone = `${POD_ROOT}/clones/${workspaces.sessionWorktreeId('sess-1')}/example-co/shared-library`
    // What the agent's own clone leaves on the volume.
    await pod.mkdir(`${clone}/.git`)
    worktreeStatus = ' M notes.txt\n'

    expect(await workspaces.hasOnDemandCloneDir(agent, 'sess-1')).toBe(true)
    expect(await workspaces.removeOnDemandClones(agent, 'sess-1')).toEqual({ outcome: 'retained', reason: 'dirty' })
    expect(await pod.stat(`${clone}/.git`)).toBe('dir')
    // Judged by the pod's own Git, in the pod's coordinates.
    expect(calls.some((call) => call.cwd === clone && call.args[0] === 'status')).toBe(true)

    worktreeStatus = ''
    expect(await workspaces.removeOnDemandClones(agent, 'sess-1')).toEqual({ outcome: 'removed' })
    expect(await pod.stat(dirname(dirname(clone)))).toBe('missing')
  })

  it('withholds a root the primary already carries as a submodule, read off the volume', async () => {
    // Decision 11: two copies of one repository at two revisions is what this prevents, and the
    // `.gitmodules` that says so is a file on the POD — the daemon has no local checkout to read.
    pod.files.set(`${CHECKOUT}/.gitmodules`, '[submodule "infra"]\n\turl = https://github.com/acme/infra.git\n')
    const agent = agentWithRoots()

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT)

    expect(calls.some((call) => call.args[0] === 'clone' && call.args[1]!.includes('acme/infra'))).toBe(false)
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd)).toEqual([])
  })

  it('omits a root the remote refuses and still starts the session', async () => {
    // Decision 7: degradation stays local to the root. The session comes up without it, and the
    // next one retries.
    cloneRefusals.add('https://github.com/example-co/shared-library')
    const agent = agentWithRoots([
      { repoFullName: 'acme/infra', repoId: '42' },
      { repoFullName: 'example-co/shared-library', repoId: '815' }
    ])
    const request = { sessionKey: 'sess-1', isolation: 'session' as const }

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)

    expect(cwd).toBe(sessionCloneOf('sess-1'))
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
      sessionCloneOf('sess-1', 'acme/infra')
    ])
    expect(await pod.stat(`${SHARED}/checkout/.git`)).toBe('missing')
  })

  it('makes a reviewed secondary root the cwd at the exact head, with the primary alongside', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const id = workspaces.sessionWorktreeId('sess-review')
    revs[`refs/agentconnect/reviews/${id}/base`] = base
    revs[`refs/agentconnect/reviews/${id}/head`] = head
    const agent = agentWithRoots()
    const request = {
      sessionKey: 'sess-review',
      isolation: 'session' as const,
      reviewRepoFullName: 'acme/infra',
      review: { pullNumber: 9, baseSha: base, headSha: head }
    }

    const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)

    expect(cwd).toBe(sessionCloneOf('sess-review', 'acme/infra'))
    // The reviewed refs were fetched into the session's OWN clone of the secondary, not the shared checkout.
    const fetch = calls.find((call) => call.args[0] === 'fetch')
    const staged = calls.find((call) => call.args[0] === 'clone' && call.args[2]?.startsWith(`${cwd}.clone-`))!.args[2]
    expect(fetch).toMatchObject({ cwd: staged })
    expect(fetch!.args).toContain(`+refs/pull/9/head:refs/agentconnect/reviews/${id}/head`)
    expect(calls.find((call) => call.args[0] === 'branch' && call.cwd === staged)!.args.at(-1)).toBe(head)
    // The primary rides along at its default branch, and the session's own record holds the cwd across
    // a restart — a later hand-out that carries no review resolves the same working directory.
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
      sessionCloneOf('sess-review')
    ])
    // On the session's pod, in its own directory — nothing beside the agent pod's subtree.
    expect(JSON.parse((await pod.readFile(cwdRecordOf('sess-review')))!)).toEqual({ subtreeName: 'acme/infra' })
    expect(await pod.stat(`${INFRA}/.session-cwd-${id}.json`)).toBe('missing')
    expect(
      await workspaces.additionalWorkspaceDirectories(agent, cwd, {
        sessionKey: 'sess-review',
        isolation: 'session'
      })
    ).toEqual([sessionCloneOf('sess-review')])
  })

  it('retires a root the rows no longer authorize, and removes it once nothing holds it', async () => {
    const agent = agentWithRoots()
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT, {
      sessionKey: 'sess-1',
      isolation: 'session' as const
    })
    const retiredAgent = clusterAgent()
    const [retired] = await workspaces.retiredSecondaryRoots(retiredAgent)
    expect(retired).toMatchObject({ subtreeName: 'acme/infra', repoId: '42', subtree: INFRA })

    // The session's copy is a clone in its own directory (§11), not a worktree reading this checkout's
    // object store — so nothing holds the retired subtree, and the session keeps its clone.
    expect(await workspaces.removeRetiredSecondaryRoot(retiredAgent, retired!)).toEqual({ outcome: 'removed' })
    expect(await pod.stat(INFRA)).toBe('missing')
    expect(await pod.stat(`${sessionCloneOf('sess-1', 'acme/infra')}/.git`)).toBe('dir')
    expect(await workspaces.retiredSecondaryRoots(retiredAgent)).toEqual([])

    checkoutExists = true
    expect(await workspaces.removeSessionWorktree(agent, 'sess-1')).toEqual({ outcome: 'removed' })
    expect(await pod.stat(sessionDirOf('sess-1'))).toBe('missing')
  })

  it('keeps a retired root whose checkout holds commits no remote can reach', async () => {
    await workspaces.prepareClusterWorkspace(agentWithRoots(), POD_ROOT)
    const retiredAgent = clusterAgent()
    const [retired] = await workspaces.retiredSecondaryRoots(retiredAgent)
    uniqueCommits = '3'

    expect(await workspaces.removeRetiredSecondaryRoot(retiredAgent, retired!)).toEqual({
      outcome: 'retained',
      reason: 'unique-commits'
    })
    expect(await pod.stat(`${INFRA}/checkout/.git`)).toBe('file')
  })

  it('raises rather than reading a volume that cannot answer as a tree with no roots', async () => {
    // An empty answer here licenses resuming a cross-repository session in the primary checkout and
    // licenses judging only the primary worktree — so a channel that dropped must abort the
    // operation, not degrade into "this agent has no secondary roots".
    const agent = agentWithRoots()
    const request = { sessionKey: 'sess-1', isolation: 'session' as const }
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
    pod.unreadable.add(REPOS)

    await expect(workspaces.retiredSecondaryRoots(clusterAgent())).rejects.toThrow(/cannot list/)
    await expect(workspaces.sessionWorktreeRoots(agent)).rejects.toThrow(/cannot list/)
    // A shared session's cwd record is still kept beside the agent's subtree, so its hand-out raises too.
    await expect(
      workspaces.additionalWorkspaceDirectories(agent, CHECKOUT, { sessionKey: 'sess-2', isolation: 'shared' })
    ).rejects.toThrow(/cannot list/)
    // An isolated session's is in its own directory, so its hand-out never lists the agent's.
    await expect(
      workspaces.additionalWorkspaceDirectories(agent, sessionCloneOf('sess-1'), {
        sessionKey: 'sess-1',
        isolation: 'session'
      })
    ).resolves.toEqual([sessionCloneOf('sess-1', 'acme/infra')])
  })

  it('finds a scratch agent’s secondary worktrees, which have no primary beside them', async () => {
    // The case the retention GC must not answer from this daemon's own disk: a from-scratch agent
    // owns no primary root at all, so its pod-side secondary worktrees are the ONLY thing the
    // dirty/unique-commit rules have to judge.
    const agent = clusterAgent({
      mode: 'from-scratch',
      additionalRepos: [{ repoFullName: 'acme/infra', repoId: '42' }]
    } as Partial<Agent['workspace']>)
    // The prefilter says yes before any volume is bound; the roots themselves need one. It says yes
    // for a scratch agent with no rows LEFT too — a retired root keeps its worktrees (decision 12),
    // and on a pod only the volume can say whether one is there.
    expect(workspaces.mayOwnSessionWorktrees(agent)).toBe(true)
    expect(workspaces.mayOwnSessionWorktrees(clusterAgent({ mode: 'from-scratch' }))).toBe(true)

    // The agent's own pass materializes its subtree; the isolated session's is a clone of its own.
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT, { sessionKey: 'sess-1', isolation: 'session' })

    expect(await workspaces.hasSessionWorktreeRoots(agent)).toBe(true)
    expect(await workspaces.sessionWorktreeRoots(agent)).toEqual([
      { path: `${INFRA}/checkout`, worktreesPath: `${INFRA}/worktrees`, subtreeName: 'acme/infra' }
    ])
    worktreeStatus = ' M a.txt\n'
    expect(await workspaces.removeSessionWorktree(agent, 'sess-1')).toEqual({
      outcome: 'retained',
      reason: 'dirty'
    })
  })

  // Which root holds an isolated session's cwd is a fact about the session, so it lives on the session's pod and a turn never needs the agent's (k8s-daemon-pool.md §4).
  describe('an isolated session’s cwd record', () => {
    const KEY = 'sess-review'
    const resumed = { sessionKey: KEY, isolation: 'session' as const }
    const legacyRecord = (): string => `${INFRA}/.session-cwd-${workspaces.sessionWorktreeId(KEY)}.json`
    /** Only a session pod is bound: every path outside the session directories is the sleeping agent pod's. */
    const agentPodAsleep = (): void => {
      pod.ownerAsleep = (path) => !path.startsWith(`${SESSIONS}/`)
    }
    const handedOut = async (agent: Agent, key = KEY): Promise<string[]> =>
      (await workspaces.sessionAdditionalRoots(agent, { sessionKey: key, isolation: 'session' })).map(
        (root) => root.path
      )

    /** The formal review of the secondary root, the one preparation that makes it the session's cwd. */
    async function reviewInfra(agent: Agent): Promise<string> {
      const base = 'a'.repeat(40)
      const head = 'b'.repeat(40)
      const id = workspaces.sessionWorktreeId(KEY)
      revs[`refs/agentconnect/reviews/${id}/base`] = base
      revs[`refs/agentconnect/reviews/${id}/head`] = head
      return await workspaces.prepareClusterWorkspace(agent, POD_ROOT, {
        ...resumed,
        reviewRepoFullName: 'acme/infra',
        review: { pullNumber: 9, baseSha: base, headSha: head }
      })
    }

    it('answers the standing context and session/new or load from the session pod alone', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, { sessionKey: 'sess-plain', isolation: 'session' })
      const cwd = await reviewInfra(agent)
      agentPodAsleep()

      // A reviewed session: its record names the secondary, so the primary rides along instead.
      expect(await handedOut(agent)).toEqual([sessionCloneOf(KEY)])
      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, resumed)).toEqual([sessionCloneOf(KEY)])
      // One that never reviewed anything has no record, and asks the agent pod nothing either.
      const plain = { sessionKey: 'sess-plain', isolation: 'session' as const }
      expect(await handedOut(agent, 'sess-plain')).toEqual([sessionCloneOf('sess-plain', 'acme/infra')])
      expect(await workspaces.additionalWorkspaceDirectories(agent, sessionCloneOf('sess-plain'), plain)).toEqual([
        sessionCloneOf('sess-plain', 'acme/infra')
      ])
    })

    it('moves a record left beside the agent’s subtree into the session directory when preparation runs', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
      const cwd = await reviewInfra(agent)
      // What a session reviewed before its directory kept the record has there instead.
      await pod.rmTree(cwdRecordOf(KEY))
      await pod.writeFile(legacyRecord(), JSON.stringify({ repoFullName: 'acme/infra' }))

      // A turn asks the session pod alone, so until then it names no reviewed root and never wakes the agent pod.
      agentPodAsleep()
      expect(await handedOut(agent)).toEqual([sessionCloneOf(KEY, 'acme/infra')])

      // Preparation still holds the agent pod: it resumes the reviewed root and moves the record.
      pod.ownerAsleep = () => false
      expect(await workspaces.prepareClusterWorkspace(agent, POD_ROOT, resumed)).toBe(cwd)
      expect(JSON.parse((await pod.readFile(cwdRecordOf(KEY)))!)).toEqual({ subtreeName: 'acme/infra' })
      expect(await pod.stat(legacyRecord())).toBe('missing')
      agentPodAsleep()
      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, resumed)).toEqual([sessionCloneOf(KEY)])
    })

    it('goes with the session directory, which the agent pod is not needed to remove', async () => {
      const agent = agentWithRoots()
      await reviewInfra(agent)
      agentPodAsleep()

      expect(await workspaces.removeSessionWorktree(agent, KEY, 'clones')).toEqual({ outcome: 'removed' })
      expect(await pod.stat(cwdRecordOf(KEY))).toBe('missing')
      expect(await pod.stat(sessionDirOf(KEY))).toBe('missing')
    })

    it('still sweeps a record left beside the agent’s subtree with the legacy half', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
      await reviewInfra(agent)
      await pod.writeFile(legacyRecord(), JSON.stringify({ repoFullName: 'acme/infra' }))

      expect(await workspaces.removeSessionWorktree(agent, KEY, 'worktrees')).toEqual({ outcome: 'absent' })
      expect(await pod.stat(legacyRecord())).toBe('missing')
    })

    it('names the primary when a review degrades to revision-only, leaving a record beside the agent’s subtree nothing reads', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
      await reviewInfra(agent)
      // Only a session that predates its own record reads one there, and this one has its own.
      await pod.writeFile(legacyRecord(), JSON.stringify({ repoFullName: 'acme/infra' }))

      const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, {
        ...resumed,
        githubReviewRevisionOnly: true
      })

      expect(cwd).toBe(sessionCloneOf(KEY))
      expect(JSON.parse((await pod.readFile(cwdRecordOf(KEY)))!)).toEqual({ subtreeName: null })
      expect(await pod.stat(legacyRecord())).toBe('file')
      agentPodAsleep()
      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, resumed)).toEqual([
        sessionCloneOf(KEY, 'acme/infra')
      ])
    })

    it('counts only as a subtree whose clone the session holds, since its runtime can write there', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, resumed)
      // Names that are not a subtree are refused before any path is composed, even one that would land on a clone; a well-formed one needs the clone.
      const forged = [
        '../workspace',
        'acme/infra/.',
        'acme//infra',
        '../../checkout',
        'acme',
        'example-co/shared-library'
      ]
      for (const subtreeName of forged) {
        await pod.writeFile(cwdRecordOf(KEY), JSON.stringify({ subtreeName }))
        expect(await handedOut(agent)).toEqual([sessionCloneOf(KEY, 'acme/infra')])
      }
      await pod.writeFile(cwdRecordOf(KEY), JSON.stringify({ subtreeName: 'acme/infra' }))
      expect(await handedOut(agent)).toEqual([sessionCloneOf(KEY)])
    })
  })

  // An isolated session's clone of an additional repository answers for itself (k8s-daemon-pool.md §4 decision 1): its default branch is the remote's at clone time and its attestation travels inside it.
  describe('an isolated session’s additional repositories', () => {
    const KEY = 'sess-own'
    const request = { sessionKey: KEY, isolation: 'session' as const, initiatedBy: 'alice' }
    const attestationOf = (clone: string): string => `${clone}/.git/agentconnect-materialization.json`
    const attested = async (clone: string): Promise<unknown> => JSON.parse((await pod.readFile(attestationOf(clone)))!)
    const inSession = (key: string) => (call: Invocation) =>
      call.cwd === sessionDirOf(key) || call.cwd?.startsWith(`${sessionDirOf(key)}/`) === true
    /** The agent pod answers nothing outside the session directories; what it was asked is returned. */
    const agentPodFails = (): string[] => {
      const asked: string[] = []
      pod.ownerAsleep = (path) => {
        const agentPod = !path.startsWith(`${SESSIONS}/`)
        if (agentPod) asked.push(path)
        return agentPod
      }
      return asked
    }

    it('resolves each default branch and attestation on the session pod, asking the agent pod nothing about them', async () => {
      const agent = agentWithRoots([
        { repoFullName: 'acme/infra', repoId: '42' },
        { repoFullName: 'example-co/shared-library', repoId: '815' }
      ])
      const asked = agentPodFails()

      const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)

      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([
        sessionCloneOf(KEY, 'acme/infra'),
        sessionCloneOf(KEY, 'example-co/shared-library')
      ])
      // Asked of each remote from the clone's parent, which names the session pod.
      const asks = calls.filter((call) => call.args[0] === 'ls-remote')
      expect(asks.map((call) => call.cwd).sort()).toEqual([
        `${sessionDirOf(KEY)}/repos/acme`,
        `${sessionDirOf(KEY)}/repos/example-co`
      ])
      const infra = calls.find((call) => call.args[0] === 'clone' && call.args[1] === 'https://github.com/acme/infra')
      expect(infra!.args).toEqual(expect.arrayContaining(['--branch', 'trunk']))
      expect(await attested(sessionCloneOf(KEY, 'acme/infra'))).toEqual({
        provider: 'github',
        repoId: '42',
        repoFullName: 'acme/infra',
        branch: 'trunk'
      })
      expect(await attested(sessionCloneOf(KEY, 'example-co/shared-library'))).toEqual({
        provider: 'github',
        repoId: '815',
        repoFullName: 'example-co/shared-library',
        branch: 'release'
      })
      expect((await workspaces.readySecondaryRoots(agent, request)).map((root) => root.branch)).toEqual([
        'trunk',
        'release'
      ])
      // The agent pod was asked nothing, no subtree was made there, and no Git ran outside the session's directory.
      expect(asked).toEqual([])
      expect([...pod.dirs, ...pod.files.keys()].filter((path) => path.startsWith(`${REPOS}/`))).toEqual([])
      expect(calls.filter((call) => !inSession(KEY)(call))).toEqual([])
    })

    it('clones a selected `decision` row on the session pod alone, with the rest on demand (decisions 15 and 19)', async () => {
      const agent = agentWithRoots([
        { repoFullName: 'acme/infra', repoId: '42', materialize: 'decision' },
        { repoFullName: 'example-co/shared-library', repoId: '815', materialize: 'decision' }
      ])
      const selected = { ...request, sessionKey: 'sess-selected' }
      workspaces.setSessionSelection(selected.sessionKey, [
        { provider: 'github', repoFullName: 'acme/infra', repoId: '42' }
      ])
      const asked = agentPodFails()

      const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, selected)

      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, selected)).toEqual([
        sessionCloneOf(selected.sessionKey, 'acme/infra'),
        `${sessionDirOf(selected.sessionKey)}/repos`
      ])
      expect(await attested(sessionCloneOf(selected.sessionKey, 'acme/infra'))).toMatchObject({ repoId: '42' })
      expect(
        (await workspaces.sessionOnDemandClones(agent, selected))?.repositories.map((repo) => repo.repoFullName)
      ).toEqual(['example-co/shared-library'])
      // The unselected row was neither asked about nor cloned, and the agent pod did nothing for either.
      expect(calls.some((call) => call.args.some((arg) => arg.includes('shared-library')))).toBe(false)
      expect(asked).toEqual([])
      expect([...pod.dirs, ...pod.files.keys()].filter((path) => path.startsWith(`${REPOS}/`))).toEqual([])
    })

    it('resumes a clone by its own attestation, asking the remote nothing and following no later default', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      remoteDefaultBranch['acme/infra'] = 'main'
      calls.length = 0
      agentPodFails()

      expect(await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)).toBe(sessionCloneOf(KEY))

      expect(calls.filter((call) => call.args[0] === 'ls-remote' || call.args[0] === 'clone')).toEqual([])
      expect(await attested(sessionCloneOf(KEY, 'acme/infra'))).toMatchObject({ branch: 'trunk' })
      expect((await workspaces.readySecondaryRoots(agent, request)).map((root) => root.branch)).toEqual(['trunk'])
    })

    it('takes a new session at the remote’s current default, not the one the agent pod’s checkout pinned', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      remoteDefaultBranch['acme/infra'] = 'main'
      const later = { ...request, sessionKey: 'sess-later' }

      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, later)

      const clone = sessionCloneOf('sess-later', 'acme/infra')
      const taken = calls.find((call) => call.args[0] === 'clone' && call.args[2]?.startsWith(`${clone}.clone-`))
      expect(taken!.args).toEqual(expect.arrayContaining(['--branch', 'main']))
      expect(await attested(clone)).toMatchObject({ branch: 'main' })
      expect((await workspaces.readySecondaryRoots(agent, later)).map((root) => root.branch)).toEqual(['main'])
      // The earlier session keeps the default it was taken at, and the agent pod's checkout is not moved.
      expect(await attested(sessionCloneOf(KEY, 'acme/infra'))).toMatchObject({ branch: 'trunk' })
      expect(JSON.parse((await pod.readFile(`${INFRA}/.materialization.json`))!)).toMatchObject({ branch: 'trunk' })
    })

    it('refuses, untouched, a clone attesting another repository — omitted as a reference, fatal as the reviewed root', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      const clone = sessionCloneOf(KEY, 'acme/infra')
      const foreign = JSON.stringify({ provider: 'github', repoId: '99', repoFullName: 'acme/infra', branch: 'trunk' })
      await pod.writeFile(attestationOf(clone), foreign)
      calls.length = 0

      const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)

      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([])
      // Only the HEAD probe that found it ran there: no origin, helper or checkout was touched.
      expect(calls.filter((call) => call.cwd === clone).map((call) => call.args[0])).toEqual(['rev-parse'])
      expect(await pod.readFile(attestationOf(clone))).toBe(foreign)
      const id = workspaces.sessionWorktreeId(KEY)
      revs[`refs/agentconnect/reviews/${id}/base`] = 'a'.repeat(40)
      revs[`refs/agentconnect/reviews/${id}/head`] = 'b'.repeat(40)
      const review = { pullNumber: 9, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }
      await expect(
        workspaces.prepareClusterWorkspace(agent, POD_ROOT, { ...request, reviewRepoFullName: 'acme/infra', review })
      ).rejects.toThrow(/does not attest github repository id 42/)
      expect(calls.some((call) => call.cwd === clone && call.args[0] === 'fetch')).toBe(false)
    })

    it('adopts the agent pod’s attestation once for a clone taken before clones carried one, and refuses one it does not vouch for', async () => {
      const agent = agentWithRoots()
      // What preparation left before: the agent pod's attested checkout, beside a session clone that carries nothing.
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      const clone = sessionCloneOf(KEY, 'acme/infra')
      await pod.rmTree(attestationOf(clone))
      remoteDefaultBranch['acme/infra'] = 'main'
      calls.length = 0

      // Preparation still reaches the agent pod, so its marker is copied into the clone, and the remote is not asked.
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      expect(await attested(clone)).toEqual({
        provider: 'github',
        repoId: '42',
        repoFullName: 'acme/infra',
        branch: 'trunk'
      })
      expect(calls.some((call) => call.args[0] === 'ls-remote')).toBe(false)
      // From then on the clone answers alone: the agent pod's marker is not read again.
      const reached: string[] = []
      pod.ownerAsleep = (path) => {
        reached.push(path)
        return false
      }
      const cwd = await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      expect(reached).not.toContain(`${INFRA}/.materialization.json`)
      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, request)).toEqual([clone])

      // Where the agent pod's checkout attests another repository, the clone stays unattested and is left out.
      pod.ownerAsleep = () => false
      await pod.rmTree(attestationOf(clone))
      await pod.writeFile(
        `${INFRA}/.materialization.json`,
        JSON.stringify({ provider: 'github', repoId: '99', repoFullName: 'acme/infra', branch: 'trunk' })
      )
      expect(
        await workspaces.additionalWorkspaceDirectories(
          agent,
          await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request),
          request
        )
      ).toEqual([])
      expect(await pod.stat(attestationOf(clone))).toBe('missing')
    })

    it('answers a session’s push and log target from its own clone, and the agent’s from the agent pod’s checkout', async () => {
      const agent = agentWithRoots()
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
      remoteDefaultBranch['acme/infra'] = 'main'
      await workspaces.prepareClusterWorkspace(agent, POD_ROOT, request)
      const scope = createWorkspaceScope({
        workspaces,
        agentOf: () => agent,
        sessionOf: async (_agentId, sessionId) =>
          sessionId === 'sid-own'
            ? { key: KEY, workspaceIsolation: 'session' }
            : { key: 'sess-shared', workspaceIsolation: 'shared' },
        runtimeRootOf: () => POD_ROOT
      })
      const asked = agentPodFails()

      expect(await scope.target(agent.id, 'acme/infra', 'sid-own')).toMatchObject({ branch: 'main', githubApp: true })
      expect(asked).toEqual([])
      // The agent's own view, and a shared session standing in it, read the agent pod's checkout.
      pod.ownerAsleep = () => false
      expect(await scope.target(agent.id, 'acme/infra')).toMatchObject({ branch: 'trunk' })
      expect(await scope.target(agent.id, 'acme/infra', 'sid-shared')).toMatchObject({ branch: 'trunk' })
    })
  })
})

// An isolated session prepares on its own pod alone; the agent pod is reached only for work due there (k8s-daemon-pool.md §4, step 7).
describe('a confined preparation reaches the agent pod only for work due there (#1896)', () => {
  const KEY = 'sess-own'
  const REQUEST = { sessionKey: KEY, isolation: 'session' as const, initiatedBy: 'alice' }
  const INFRA_ROW = { repoFullName: 'acme/infra', repoId: '42' }
  const INFRA = `${POD_ROOT}/repos/acme/infra`
  const legacyRecord = (): string => `${INFRA}/.session-cwd-${workspaces.sessionWorktreeId(KEY)}.json`
  const attestation = (): string => `${sessionCloneOf(KEY, 'acme/infra')}/.git/agentconnect-materialization.json`
  const recordOf = async (key = KEY): Promise<unknown> => JSON.parse((await pod.readFile(cwdRecordOf(key)))!)
  let reaches = 0
  /** The daemon's on-demand reach as a test sees it: the agent pod is up for the work alone, and each reach is counted. */
  const reachAgentPod: AgentVolumeReach = async (work) => {
    reaches += 1
    const down = agentPodDown
    agentPodDown = false
    try {
      return await work()
    } finally {
      agentPodDown = down
    }
  }
  /** Markers and the conversion intent are this daemon's own files, so each agent gets a real bookkeeping path. */
  const agentOf = (rows: Array<{ repoFullName: string; repoId: string }> = [INFRA_ROW]): Agent =>
    clusterAgent({
      path: join(mkdtempSync(join(tmpdir(), 'ac-cluster-reach-')), 'workspace'),
      additionalRepos: rows
    } as Partial<Agent['workspace']>)
  const prepare = (agent: Agent, request: Parameters<typeof workspaces.prepareClusterWorkspace>[2] = REQUEST) =>
    workspaces.prepareClusterWorkspace(agent, POD_ROOT, request, reachAgentPod)
  /** The formal review that makes the secondary root this session's cwd. */
  const reviewInfra = (agent: Agent): Promise<string> => {
    const id = workspaces.sessionWorktreeId(KEY)
    revs[`refs/agentconnect/reviews/${id}/base`] = 'a'.repeat(40)
    revs[`refs/agentconnect/reviews/${id}/head`] = 'b'.repeat(40)
    return prepare(agent, {
      ...REQUEST,
      reviewRepoFullName: 'acme/infra',
      review: { pullNumber: 9, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) }
    })
  }

  /** From here on the agent pod is down, and only what this test does next is counted. */
  const agentPodAsleep = (): void => {
    agentPodDown = true
    reaches = 0
    agentPodReached = []
  }

  beforeEach(() => {
    reaches = 0
    remoteDefaultBranch = { 'acme/infra': 'trunk' }
  })

  it('prepares, resumes and reviews with the agent pod asleep, recording the primary as the cwd', async () => {
    agentPodAsleep()
    for (const agent of [agentOf([]), agentOf()]) {
      // A fresh volume per agent, since both name the same session.
      pod = new PodWorkspaceFs(POD_ROOT)
      pod.ownerAsleep = (path) => refusedByAgentPod('fs', path)
      const cwd = await prepare(agent)
      expect(cwd).toBe(sessionCloneOf(KEY))
      // A record for the primary too, so a session with none is one prepared before sessions kept it.
      expect(await recordOf()).toEqual({ subtreeName: null })
      expect(await prepare(agent)).toBe(cwd)
      expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, REQUEST)).toEqual(
        agent.workspace.additionalRepos?.length ? [sessionCloneOf(KEY, 'acme/infra')] : []
      )
    }
    const agent = agentOf()
    expect(await reviewInfra(agent)).toBe(sessionCloneOf(KEY, 'acme/infra'))
    expect(await recordOf()).toEqual({ subtreeName: 'acme/infra' })
    expect(await prepare(agent)).toBe(sessionCloneOf(KEY, 'acme/infra'))
    expect(await prepare(agent, { ...REQUEST, githubReviewRevisionOnly: true })).toBe(sessionCloneOf(KEY))
    expect(await recordOf()).toEqual({ subtreeName: null })
    expect(reaches).toBe(0)
    expect(agentPodReached).toEqual([])
  })

  it('reaches the agent pod for a due conversion alone, and converts exactly as before', async () => {
    const agent = agentOf([])
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    const moved = { ...agent, workspace: { ...agent.workspace, gitRepo: 'https://github.com/acme/other.git' } } as Agent
    await workspaces.prepareWorkspaceForActivation(moved, { reconcileMaterialization: true })
    checkoutExists = true
    calls.length = 0
    agentPodAsleep()

    const cwd = await prepare(moved)

    expect(reaches).toBe(1)
    expect(agentPodReached).toEqual([])
    const leaf = hostKeyDirName(sessionHostKey(agent.id, KEY))
    expect(discarded).toEqual([{ agentId: agent.id, exceptLeaf: leaf }])
    expect(cleared).toEqual([CHECKOUT, sessionDirOf(KEY)])
    // The agent pod's checkout is re-cloned from the new repository, then the session clones it afresh.
    expect(calls.filter((call) => call.args[0] === 'clone').map((call) => [call.cwd, call.args[1]])).toEqual([
      [POD_ROOT, 'https://github.com/acme/other.git'],
      [sessionDirOf(KEY), 'https://github.com/acme/other.git']
    ])
    expect(cwd).toBe(sessionCloneOf(KEY))
    // Proven now: the next preparation has nothing due and stays on its own pod.
    await prepare(moved)
    expect(reaches).toBe(1)
    expect(agentPodReached).toEqual([])
  })

  it('moves a cwd record left beside the agent’s subtree once, reaching the agent pod, and never again', async () => {
    const agent = agentOf()
    // The agent pod's subtree of the root, which preparation materialized before sessions answered for their own.
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await reviewInfra(agent)
    // What a session reviewed before its directory kept the record has instead.
    await pod.rmTree(cwdRecordOf(KEY))
    await pod.writeFile(legacyRecord(), JSON.stringify({ repoFullName: 'acme/infra' }))
    agentPodAsleep()

    expect(await prepare(agent)).toBe(sessionCloneOf(KEY, 'acme/infra'))
    expect(reaches).toBe(1)
    expect(await recordOf()).toEqual({ subtreeName: 'acme/infra' })
    expect(await prepare(agent)).toBe(sessionCloneOf(KEY, 'acme/infra'))
    expect(reaches).toBe(1)
    expect(agentPodReached).toEqual([])
    agentPodDown = false
    expect(await pod.stat(legacyRecord())).toBe('missing')
  })

  it('asks the agent pod once for a session that holds an additional clone but predates its record, and never for one that holds none', async () => {
    const agent = agentOf()
    await prepare(agent)
    await pod.rmTree(cwdRecordOf(KEY))
    const bare = agentOf([])
    await prepare(bare, { ...REQUEST, sessionKey: 'sess-bare' })
    await pod.rmTree(cwdRecordOf('sess-bare'))
    agentPodAsleep()

    // Nothing beside the agent's subtree names it, so the primary is recorded and the next preparation asks nothing.
    expect(await prepare(agent)).toBe(sessionCloneOf(KEY))
    expect(reaches).toBe(1)
    expect(await recordOf()).toEqual({ subtreeName: null })
    await prepare(agent)
    expect(reaches).toBe(1)
    // A record there could only name a clone this session holds, and it holds none.
    expect(await prepare(bare, { ...REQUEST, sessionKey: 'sess-bare' })).toBe(sessionCloneOf('sess-bare'))
    expect(reaches).toBe(1)
    expect(await recordOf('sess-bare')).toEqual({ subtreeName: null })
    expect(agentPodReached).toEqual([])
  })

  it('keeps what the agent pod answered even when the rest of that preparation fails', async () => {
    const agent = agentOf()
    await prepare(agent)
    await pod.rmTree(cwdRecordOf(KEY))
    agentPodAsleep()
    // The primary's clone cannot be reached this time, so the preparation fails after the migration and keeps the secondary's.
    pod.ownerAsleep = (path) => path === sessionCloneOf(KEY) || refusedByAgentPod('fs', path)
    await expect(prepare(agent)).rejects.toThrow(/has no bound channel/)
    expect(reaches).toBe(1)
    expect(await recordOf()).toEqual({ subtreeName: null })
    expect(await pod.stat(`${sessionCloneOf(KEY, 'acme/infra')}/.git`)).toBe('dir')

    pod.ownerAsleep = (path) => refusedByAgentPod('fs', path)
    expect(await prepare(agent)).toBe(sessionCloneOf(KEY))
    expect(reaches).toBe(1)
    expect(agentPodReached).toEqual([])
  })

  it('drops a legacy record on revision-only by reaching the agent pod only for a session that predates its own', async () => {
    const agent = agentOf()
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await reviewInfra(agent)
    await pod.rmTree(cwdRecordOf(KEY))
    await pod.writeFile(legacyRecord(), JSON.stringify({ repoFullName: 'acme/infra' }))
    agentPodAsleep()

    expect(await prepare(agent, { ...REQUEST, githubReviewRevisionOnly: true })).toBe(sessionCloneOf(KEY))
    expect(reaches).toBe(1)
    expect(await recordOf()).toEqual({ subtreeName: null })
    // Its own record now names the primary, so a second fallback asks the agent pod nothing.
    expect(await prepare(agent, { ...REQUEST, githubReviewRevisionOnly: true })).toBe(sessionCloneOf(KEY))
    expect(reaches).toBe(1)
    expect(agentPodReached).toEqual([])
    agentPodDown = false
    expect(await pod.stat(legacyRecord())).toBe('missing')
  })

  it('adopts the agent pod’s attestation once for a clone taken before clones carried one', async () => {
    const agent = agentOf()
    // The agent pod's attested checkout of the root, beside a session clone that carries nothing.
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT)
    await prepare(agent)
    await pod.rmTree(attestation())
    remoteDefaultBranch['acme/infra'] = 'main'
    agentPodAsleep()

    const cwd = await prepare(agent)
    expect(reaches).toBe(1)
    expect(JSON.parse((await pod.readFile(attestation()))!)).toMatchObject({ repoId: '42', branch: 'trunk' })
    expect(await workspaces.additionalWorkspaceDirectories(agent, cwd, REQUEST)).toEqual([
      sessionCloneOf(KEY, 'acme/infra')
    ])
    await prepare(agent)
    expect(reaches).toBe(1)
    expect(agentPodReached).toEqual([])
  })

  it('leaves the primary’s legacy worktree stub on the agent pod to retention', async () => {
    const stub = `${WORKTREES}/${workspaces.sessionWorktreeId(KEY)}`
    await pod.mkdir(stub)
    agentPodAsleep()

    await prepare(agentOf())
    await prepare(agentOf([]))

    expect(reaches).toBe(0)
    expect(agentPodReached).toEqual([])
    agentPodDown = false
    expect(await pod.stat(stub)).toBe('dir')
  })

  it('keeps preparing a shared session with the agent pod held', async () => {
    const agent = agentOf()
    const cwd = await prepare(agent, { sessionKey: 'sess-shared', isolation: 'shared' })
    expect(cwd).toBe(CHECKOUT)
    expect(calls.some((call) => call.cwd === POD_ROOT && call.args[0] === 'clone')).toBe(true)
    expect(await pod.stat(`${INFRA}/.materialization.json`)).toBe('file')
    expect(reaches).toBe(0)
  })
})

describe('workspace clones read the Source Cache (source-cache.md §7)', () => {
  const BUNDLE_URL = 'https://cache.example/src/o/anon/r/bundles/b.bundle?X-Amz-Signature=s'
  const BUNDLE_KEY = 'src/o/anon/r/bundles/b.bundle'
  const SESSION = { sessionKey: 'sess-1', isolation: 'session' as const, initiatedBy: 'alice' }
  const SHA = 'f'.repeat(40)

  function reader(
    hit = true,
    target?: SourceCacheWriteTarget
  ): SourceCacheWorkspaceReader & {
    asked: WorkspaceBundleRequest[]
    outcomes: SourceCacheReadOutcome[]
  } {
    const asked: WorkspaceBundleRequest[] = []
    const outcomes: SourceCacheReadOutcome[] = []
    return {
      asked,
      outcomes,
      plan: async (request) => {
        asked.push(request)
        const bundle = hit
          ? {
              url: BUNDLE_URL,
              bundleKey: BUNDLE_KEY as never,
              pointerKey: 'p' as never,
              repoClass: 'anon' as const,
              shape: request.shape,
              bundleCreatedAt: 0,
              bytes: 4096
            }
          : undefined
        return { ...(bundle ? { bundle } : {}), ...(target ? { target: { ...target, shape: request.shape } } : {}) }
      },
      record: (outcome) => outcomes.push(outcome)
    }
  }

  const clones = () => calls.filter((call) => call.args[0] === 'clone')

  const TARGET: SourceCacheWriteTarget = {
    orgId: 'o',
    repoClass: 'cred',
    repoId: 'github:42',
    ref: 'refs/heads/main',
    shape: 'full',
    pointerKey: 'p' as never,
    observedTargetKey: null
  }

  // A writer that records each request and settles only when told to, so a test can prove nothing waited on it.
  function writer(
    behavior: 'hang' | 'reject' = 'hang'
  ): Pick<SourceCacheWriter, 'consider'> & { requests: SourceCacheWriteRequest[] } {
    const requests: SourceCacheWriteRequest[] = []
    return {
      requests,
      consider: (request) => {
        requests.push(request)
        return behavior === 'reject' ? Promise.reject(new Error('boom')) : new Promise(() => {})
      }
    }
  }

  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it('schedules a write-back of the agent pod’s clone without waiting on it, in the class the clone used', async () => {
    const w = writer()
    workspaces.setSourceCacheWriter(w)
    workspaces.setSourceCacheReader(reader(true, TARGET))
    showRefOut = `${SHA} refs/bundles/heads/main\n`
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)
    await settle()

    expect(w.requests).toHaveLength(1)
    expect(w.requests[0]).toMatchObject({
      target: { ...TARGET, shape: 'full' },
      read: { kind: 'hit', tip: SHA, bundleCreatedAt: 0 },
      checkout: CHECKOUT,
      credentialed: true,
      stager: undefined
    })
  })

  it('schedules a session clone’s write-back at its published path, never the staged one', async () => {
    const w = writer('reject')
    workspaces.setSourceCacheWriter(w)
    workspaces.setSourceCacheReader(reader(false, TARGET))
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    await settle()

    expect(w.requests).toHaveLength(1)
    expect(w.requests[0]).toMatchObject({ checkout: cwd, read: { kind: 'uncached' }, credentialed: true })
    expect(w.requests[0]!.target.shape).toBe('blobless')
  })

  it('schedules nothing without a target', async () => {
    const w = writer()
    workspaces.setSourceCacheWriter(w)
    workspaces.setSourceCacheReader(reader(false))
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)
    await settle()
    expect(w.requests).toEqual([])
  })

  it('keeps today’s exact clone argv when the reader plans nothing', async () => {
    const cache = reader(false)
    workspaces.setSourceCacheReader(cache)
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)

    expect(cache.asked).toMatchObject([
      { shape: 'full', branch: 'main', cloneUrl: 'https://github.com/acme/private.git' }
    ])
    expect(clones().map((call) => call.args)).toEqual([
      ['clone', 'https://github.com/acme/private.git', SANDBOX_CHECKOUT_DIR, '--branch', 'main', '--single-branch']
    ])
    expect(calls.some((call) => ['fsck', 'update-ref'].includes(call.args[0]!))).toBe(false)
  })

  it('seeds the agent pod’s full clone from the bundle and deletes the bundle refs in the checkout', async () => {
    const cache = reader()
    workspaces.setSourceCacheReader(cache)
    showRefOut = `${SHA} refs/heads/main\n${SHA} refs/bundles/heads/main\n`
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)

    expect(cache.asked).toMatchObject([{ shape: 'full' }])
    expect(clones().map((call) => call.args)).toEqual([
      [
        'clone',
        'https://github.com/acme/private.git',
        SANDBOX_CHECKOUT_DIR,
        `--bundle-uri=${BUNDLE_URL}`,
        '--branch',
        'main',
        '--single-branch'
      ]
    ])
    expect(calls.find((call) => call.args[0] === 'update-ref')).toMatchObject({
      cwd: CHECKOUT,
      args: ['update-ref', '-d', 'refs/bundles/heads/main']
    })
    // Both shapes verify connectivity: an incomplete bundle can leave a full clone exit 0 with broken history.
    expect(calls.some((call) => call.args[0] === 'fsck')).toBe(true)
    expect(cache.outcomes).toEqual([
      { kind: 'hit', bundleKey: BUNDLE_KEY, shape: 'full', repoClass: 'anon', bytes: 4096 }
    ])
  })

  it('empties the checkout and clones once without the bundle when the bundled clone fails', async () => {
    const cache = reader()
    workspaces.setSourceCacheReader(cache)
    bundledCloneFails = true
    showRefOut = `${SHA} refs/heads/main\n`
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)

    expect(clones().map((call) => call.args.some((arg) => arg.startsWith('--bundle-uri=')))).toEqual([true, false])
    expect(cleared).toEqual([CHECKOUT])
    expect(cache.outcomes).toMatchObject([
      { kind: 'fallback', reason: 'clone-failed', bundleKey: BUNDLE_KEY, repoClass: 'anon' }
    ])
  })

  it('surfaces only the retry’s failure, through the existing clear-and-rethrow', async () => {
    workspaces.setSourceCacheReader(reader())
    cloneFails = true
    await expect(workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)).rejects.toThrow('remote hung up')
    expect(clones()).toHaveLength(2)
    // Once to empty for the retry, once by the clone's own cleanup.
    expect(cleared).toEqual([CHECKOUT, CHECKOUT])
  })

  it('seeds a session’s blobless clone, checks connectivity, and cleans its bundle refs in the staged clone', async () => {
    const cache = reader()
    workspaces.setSourceCacheReader(cache)
    showRefOut = `${SHA} refs/bundles/main\n`
    const cwd = await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)

    expect(cache.asked).toMatchObject([{ shape: 'blobless' }])
    const clone = clones().find((call) => call.args.includes('--filter=blob:none'))!
    expect(clone.args.slice(3)).toEqual([
      `--bundle-uri=${BUNDLE_URL}`,
      '--filter=blob:none',
      '--no-checkout',
      '--branch',
      'main',
      '--single-branch'
    ])
    const staged = clone.args[2]
    expect(calls.find((call) => call.args[0] === 'fsck')).toMatchObject({
      cwd: staged,
      args: ['fsck', '--connectivity-only', '--no-dangling']
    })
    // The check runs under the local env, so it can never fetch the missing objects it is looking for.
    expect(calls.find((call) => call.args[0] === 'fsck')!.env.GIT_NO_LAZY_FETCH).toBe('1')
    expect(calls.find((call) => call.args[0] === 'update-ref')).toMatchObject({ cwd: staged })
    expect(cwd).toBe(sessionCloneOf('sess-1'))
  })

  it('empties a session’s staged clone through the pod before its bundle-less retry', async () => {
    workspaces.setSourceCacheReader(reader())
    bundledCloneFails = true
    showRefOut = ''
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)

    const sessionClones = clones().filter((call) => call.args.includes('--filter=blob:none'))
    expect(sessionClones).toHaveLength(2)
    expect(cleared).toEqual([sessionClones[0]!.args[2]])
    expect(sessionClones[1]!.args.some((arg) => arg.startsWith('--bundle-uri='))).toBe(false)
  })

  it('plans inside the clone phase, so a credentialed plan’s resolveRef shows in startup progress', async () => {
    const phases: Array<StartupPhase | undefined> = []
    const cache = reader()
    const plan = cache.plan
    let planningPhase: StartupPhase | undefined
    cache.plan = async (request) => {
      planningPhase = phases.at(-1)
      return await plan(request)
    }
    workspaces.setSourceCacheReader(cache)
    showRefOut = `${SHA} refs/bundles/main\n`
    await observeStartup(
      (phase) => phases.push(phase),
      () => workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT, SESSION)
    )

    expect(planningPhase).toBe('clone')
  })

  // The wired plane with its clearer removed, so a fallback could not empty the checkout.
  function stripClearPath(): void {
    const plane = (workspaces as unknown as { planeFor(scope: { agentId: string }): ExecutionPlane }).planeFor({
      agentId: clusterAgent().id
    })
    workspaces.setPlaneResolver(() => ({ ...plane, clearPath: undefined }))
  }

  it('plans no bundle on a plane that cannot empty the checkout', async () => {
    stripClearPath()
    const cache = reader()
    workspaces.setSourceCacheReader(cache)
    await workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)

    expect(cache.asked).toEqual([])
    expect(clones().some((call) => call.args.some((arg) => arg.startsWith('--bundle-uri=')))).toBe(false)
  })

  it('fails the fallback loudly, without a retry, when the clearer is gone by then', async () => {
    const cache = reader()
    const plan = cache.plan
    cache.plan = async (request) => {
      stripClearPath()
      return await plan(request)
    }
    workspaces.setSourceCacheReader(cache)
    bundledCloneFails = true
    await expect(workspaces.prepareClusterWorkspace(clusterAgent(), POD_ROOT)).rejects.toThrow(
      /cannot empty .* before a cache fallback retry/
    )
    expect(clones()).toHaveLength(1)
  })

  it('asks for a secondary root’s session clone under its own identity, and writes it back from its own path', async () => {
    remoteDefaultBranch = { 'acme/infra': 'trunk' }
    const cache = reader(false, TARGET)
    const w = writer()
    workspaces.setSourceCacheWriter(w)
    workspaces.setSourceCacheReader(cache)
    const agent = clusterAgent({ additionalRepos: [{ repoFullName: 'acme/infra', repoId: '42' }] } as Partial<
      Agent['workspace']
    >)
    await workspaces.prepareClusterWorkspace(agent, POD_ROOT, SESSION)

    expect(clones().some((call) => call.args[1] === 'https://github.com/acme/infra')).toBe(true)
    const asked = Object.fromEntries(cache.asked.map((request) => [request.cloneUrl, request]))
    expect(Object.keys(asked).sort()).toEqual(['https://github.com/acme/infra', 'https://github.com/acme/private.git'])
    expect(asked['https://github.com/acme/infra']).toMatchObject({
      branch: 'trunk',
      shape: 'blobless',
      additional: { provider: 'github', externalId: '42', path: 'acme/infra' }
    })
    expect(asked['https://github.com/acme/private.git']!.additional).toBeUndefined()
    await settle()
    expect(w.requests.map((request) => request.checkout)).toContain(sessionCloneOf('sess-1', 'acme/infra'))
    expect(w.requests.every((request) => request.credentialed)).toBe(true)
  })
})
