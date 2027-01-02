import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type AgentSkillEntry,
  type CodeHostProvider,
  type RepoMaterialization,
  gitRepoLabel,
  normalizeGitCloneUrl,
  normalizeGitUrl,
  normalizeRepoSubdir,
  redactGitUrlSecrets,
  isCodeHostProvider,
  type SessionFileArea
} from '@agentconnect.md/protocol'
import type { Agent } from '../agents/agent-schema.js'
import {
  codeHostCredentials,
  credentialProviderOf,
  specHostCodeHosts,
  specHostsOf as agentSpecHosts,
  type CodeHostSpecHosts
} from '../codehost/credentials.js'
import { formatErr } from '../daemon/text.js'
import { sameSelection, type SelectedRepository } from '../decisions/repo-selection.js'
import type { ExecutionPlane, PlaneResolver, PlaneScope } from '../execution/plane.js'
import { makeLogger } from '../log.js'
import { withStartupPhase } from '../session/startup-progress.js'
import { timeStartupStep } from '../session/startup-timings.js'
import { installSkills, type LocalSkillSource } from '../skills/install-skills.js'
import { isCredentialedSkillSource } from '../skills/skill-ref-resolution.js'
import type { SkillSourceFailureEntry } from '../skills/skill-source-failure.js'
import { acceptedDreamSkillSources } from '../skills/dream-skills.js'
import { reserveBuiltinSkills } from '../skills/builtin-skills.js'
import { bundlePathsFromCheckoutRoot, excludeManagedSkillBundles } from './git-exclude.js'
import {
  canonicalWorkspaceGitUrl,
  cloneGitEnv,
  gitFor,
  mergeGitConfigEnv,
  preWarmGitCred,
  syncWorkspaceRef,
  workspaceGitEnvBase,
  workspaceGitLocalEnv,
  workspaceGitRemoteTarget,
  writeRepoHelperConfig,
  GITHUB_CREDENTIAL_SCOPE,
  SESSION_CLONE_FILTER,
  managedCredentialScope,
  originOnManagedHost,
  scopeCodeHosts,
  type GitCredRepository,
  type ManagedCredentialScope
} from './git-injection.js'
import { GitTransportError, LocalGitRunner, type GitCloneOutput, type GitRunner } from './git-runner.js'
import { ShimChannelLostError } from '../shim/channels.js'
import { cloneFromBundle, type BundleFallbackReason, type BundledCloneReport } from './bundled-clone.js'
import {
  assertDerivableGitDir,
  DERIVE_SCRATCH_PREFIX,
  KeyedSerializer,
  reflinkObjectStore,
  reflinkTrackedFiles,
  sessionCloneSourceIn,
  sessionCloneSourceText,
  SessionDeriveUnavailable,
  type Reflinker,
  type ReflinkerFor,
  type SessionDeriveFallback
} from './session-derive.js'
import type { SourceCacheShape } from '../source-cache/keys.js'
import type { SourceCacheWorkspaceReader, WorkspaceCachePlan } from '../source-cache/read-plan.js'
import type { SourceCacheWriteRequest, SourceCacheWriter } from '../source-cache/write-back.js'
import { localWorkspaceFs, type WorkspaceFs } from './workspace-fs.js'
import { removeTreeSync } from './remove-tree.js'
import { WorkspaceViolationError } from './workspace-files.js'
import { githubSubmoduleRepo, gitmoduleRepos } from './gitmodules.js'
import {
  isRepoSegment,
  onDemandClonesDirIn,
  PRIMARY_CHECKOUT_DIR,
  secondaryRootsDirIn,
  secondarySubtreesIn,
  secondarySubtreesUnder,
  sessionCwdMarkerIn,
  SECONDARY_MATERIALIZATION_FILE,
  WORKTREES_DIR,
  type SecondarySubtree
} from './secondary-layout.js'
import { authorizeWorkspaceGitUrl } from './git-origin-policy.js'
import { blockingBranchRefs, isSessionBranch, sessionBranchName } from './session-branch.js'
import {
  confinedSessionDirIn,
  sessionDiskHolding,
  sessionDiskOf,
  hasSessionsDirIn,
  hasSessionWorktreeIn,
  holdsNoFiles,
  neverCheckedOut,
  isRealDir,
  sessionClonesUnder,
  sessionCwdRecordIn,
  sessionDirIn,
  sessionGitDirsUnder,
  sessionLeafId,
  sessionRootAttestationIn,
  sessionRootCloneIn,
  sessionsDirIn,
  sessionDirsIn,
  agentSessionFilesSegments,
  SESSION_FILE_AREAS,
  SESSION_FILES_DIR,
  DAEMON_OWNED_DIR,
  sessionFileLeavesIn
} from './session-layout.js'
import { sessionKeyDirName } from '../acp/host-key.js'
import { DEFAULT_SHIM_WORKSPACE_ROOT } from '../shim/protocol.js'
import { SANDBOX_CHECKOUT_DIR } from '../shim/sandbox-paths.js'

const skillsLog = makeLogger('info')
const workspaceLog = makeLogger('info')
const WINDOWS_DIRECTORY_RENAME_RETRIES = 10
const WINDOWS_DIRECTORY_RENAME_DELAY_MS = 100
const WINDOWS_TRANSIENT_FS_ERRORS = new Set(['EACCES', 'EBUSY', 'EPERM'])

/**
 * Post-clone skills step (docs/designs/shared-skills.md §6). Installs the agent's
 * enabled Git/managed/accepted-local skills into its resolved ACP cwd through
 * one exact pinned CLI + trusted receipt/reconcile wrapper, then returns that cwd.
 */
export interface PrepareWorkspaceOptions {
  installSkills?: (agent: Agent, cwd: string) => Promise<string[]>
  /** Resolve centrally accepted immutable bundles from the daemon cache. Dream
   * skills and these sources are then reconciled in one ownership transaction. */
  managedSkills?: (agent: Agent) => Promise<LocalSkillSource[]>
  /** Trusted daemon-owned state root shared across agents/workspaces. */
  skillsStateDir?: string
  /** Audited `skills` CLI identity for the selected runtime. */
  skillsAgentId?: string | null
  /** Where a TRACKING Git skill ref points now, so a new session picks up a
   * moved branch head (shared-skills.md §5). Absent ⇒ retained commits stand. */
  resolveGitSkillRef?: (entry: AgentSkillEntry, agent: Agent) => Promise<string | null>
  /** Told the Git Sources a completed install could not install (source-cache.md §11). */
  reportSkillSourceFailures?: (agent: Agent, failures: SkillSourceFailureEntry[]) => void
}

export interface GithubReviewWorkspaceRevision {
  pullNumber: number
  baseSha: string
  headSha: string
  mergeCommitSha?: string
}

/** One checkout the daemon manages for an agent — the primary workspace today, secondary roots later. */
export interface WorkspaceRoot {
  /** Authorized, normalized clone URL (what `gitRepoOf` returns for the primary). */
  cloneUrl: string
  /** Branch the clone tracks. */
  branch: string
  /** The clone itself. */
  path: string
  /** Where this root's per-session worktrees live. */
  worktreesPath: string
  /** The repository's own name — `owner/repo` on GitHub, the namespaced project path on GitLab; absent for the primary. */
  repoFullName?: string
  /** The `<a>/<b>` pair a secondary root's subtree hangs at under `repos/` (`owner/repo`, or `_gitlab/<id>`); absent for the primary. */
  subtreeName?: string
  /** The host that numbers `repoId` — each numbers its own independently (gitlab-com-integration.md §8.1); absent for the primary. */
  provider?: CodeHostProvider
  /** The host's numeric repository or project id — the identity a rename cannot change; absent for the primary. */
  repoId?: string
  /** Credentials ride the github-app helper (vs anonymous). */
  githubApp: boolean
  /** The managed host this root's credential channel pins, resolved from the spec (§24.4). */
  managed?: ManagedCredentialScope
}

/** What places one root's per-session directory: its worktrees parent on the worktree tier, its subtree name on the clone tier (§11) — absent ⇒ the primary's `workspace`. */
export type SessionRootLocator = Pick<WorkspaceRoot, 'path' | 'worktreesPath' | 'subtreeName'>

/** One authorized additional repository as a root beside the primary (design decision 1). */
export interface SecondaryWorkspaceRoot extends WorkspaceRoot {
  repoFullName: string
  subtreeName: string
  provider: CodeHostProvider
  repoId: string
  /** Empty until the remote's default is resolved — by `prepareSecondaryRoot` for the agent's checkout, by a confined session's clone for itself; nothing may clone before that. */
  branch: string
  /** How its row asks to be materialized (decision 13); absent ⇒ `always`. */
  materialize?: RepoMaterialization
}

/** One session's selection (decision 19), primed before its preparation, and the selected roots that preparation readied for it. */
interface SessionSelection {
  repos: readonly SelectedRepository[]
  ready: SecondaryWorkspaceRoot[]
}

/** A selected repository as a row of the spec would carry it, so the same placement builds its root (decision 15). */
function selectedAsRow(repo: SelectedRepository): SecondaryRootRow {
  return { repoFullName: repo.repoFullName, repoId: repo.repoId, provider: repo.provider, materialize: 'decision' }
}

type SecondaryRootRow = { repoFullName: string; repoId: string; provider?: string; materialize?: RepoMaterialization }

type InstallationGrant = Agent['workspace']['additionalInstallations'][number]

/** The repository name an installation grant's clone example stands in for. */
const ON_DEMAND_REPO_PLACEHOLDER = '<repo>'

/** One installation grant as a session is told of it: its host's name, its account, and a clone example for a placeholder repository. */
export interface OnDemandInstallation {
  hostName: string
  accountLogin: string
  /** The grant is on a group, whose subgroups' repositories it covers too. */
  group?: true
  repoFullName: string
  cloneUrl: string
}

/** Where one session clones the authorized repositories it was not handed, and which those are, sorted by name (decision 20). */
export interface OnDemandClones {
  path: string
  repositories: readonly { repoFullName: string; cloneUrl: string }[]
  /** The installation grants, sorted by account; absent when there are none. */
  installations?: readonly OnDemandInstallation[]
}

/** A prepared secondary root, as sessions and the standing context see it. */
export interface ReadyWorkspaceRoot {
  /** The canonical directory handed out as an additional directory — the checkout under `shared`
   *  isolation, this session's own worktree of it under `session` (decision 4). */
  path: string
  repoFullName: string
  branch: string
}

/** A secondary subtree the agent's rows no longer name — retired, never deleted on sight (decision 12). */
export interface RetiredWorkspaceRoot extends SecondarySubtree {
  /** The repository id its `.materialization.json` attests, for the sweep's log line. */
  repoId: string
}

/** What a retired root's removal did, in the vocabulary the worktree GC already reports. */
export type RetiredRootRemoval =
  | { outcome: 'removed' }
  /** The subtree holds work (or a live session's worktree) the daemon must not discard. */
  | { outcome: 'retained'; reason: 'worktrees' | 'dirty' | 'unique-commits' }
  | { outcome: 'failed'; error: string }

/** How one session addresses the agent's roots: the isolation, the key naming its worktrees, and the secondary root a review made its cwd. */
export type SessionRootScope = Pick<
  PrepareSessionWorkspaceRequest,
  'isolation' | 'reviewRepoFullName' | 'reviewRepoId'
> & {
  sessionKey?: string
}

/** How one session addresses a CLUSTER agent's checkout: the isolation, plus the key that names its
 *  worktree. Both are needed — the daemon composes the pod path itself, and an isolation with no key
 *  names no worktree. */
export type ClusterSessionScope = Pick<PrepareSessionWorkspaceRequest, 'isolation'> & { sessionKey?: string }

/** A session's workspace isolation, as its row records it. */
export type SessionIsolation = PrepareSessionWorkspaceRequest['isolation']

/** Where a session's files directory is: a trusted daemon-owned anchor, the segments under it, and the scope whose filesystem holds it. */
export interface SessionFilesLocation {
  anchor: string
  segments: string[]
  scope: { sessionKey?: string }
}

/** Runs `work` with the agent's own volume reachable; a pool preparation of an isolated session holds only its own pod and reaches the agent's through this, for work due there. */
export type AgentVolumeReach = <T>(work: () => Promise<T>) => Promise<T>

/** The agent's volume is already reachable: this disk, an executor's holder, or a preparation that holds the agent pod throughout. */
const reachInPlace: AgentVolumeReach = (work) => work()

/** What a secondary root's `.materialization.json` records about the checkout beside it. */
interface SecondaryMaterialization {
  /** Absent in a marker written before GitLab roots existed, which means github. */
  provider: CodeHostProvider
  repoId: string
  repoFullName: string
  branch: string
}

export interface PrepareSessionWorkspaceRequest {
  sessionKey: string
  isolation: 'shared' | 'session'
  /** Display label of the user who OPENED this logical session — it names the
   * worktree's branch. Presentation only; never an identity or auth input. */
  initiatedBy?: string
  review?: GithubReviewWorkspaceRevision
  /** `owner/repo` the review is about, only with `review`: a secondary root's exact worktree becomes the cwd, the others ride along at their default branches (decisions 5, 6); absent or the primary is the ordinary review. */
  reviewRepoFullName?: string
  /** The reviewed repository's numeric id, which names the root of a repository only an installation grant covers (agent-multi-repo-authorization.md decision 10). */
  reviewRepoId?: string
  /** Use an empty daemon-owned cwd when an exact local review checkout is
   * unavailable. The model must inspect the trusted revision through GitHub. */
  githubReviewRevisionOnly?: true
  /** An OS boundary encloses this session's runtime (§11): its directory is a clone of every root under `sessions/<leaf>/`, never a worktree of the primary. */
  confined?: boolean
}

/** The isolation a session created now is recorded with (§11): its own choice where the agent's workspace can serve one, else the agent's default — and always `shared` for a from-scratch workspace, whose primary is not a repository to clone. The one rule, so the host key and the pod claim cannot answer differently from the row `SessionManager` writes. */
export function effectiveSessionIsolation(
  agent: Pick<Agent, 'workspace'>,
  requested?: 'shared' | 'session'
): 'shared' | 'session' {
  return agent.workspace.mode === 'git-repo' ? (requested ?? agent.workspace.isolation) : 'shared'
}

const PULL_TIMEOUT_MS = 4500
/** How long a finished pull of a checkout serves the next session that would pull it again. */
const PULL_REUSE_MS = 30_000
const REVIEW_FETCH_TIMEOUT_MS = 60_000
/** A derivation's fetches bring the primary checkout up to date and confirm the copy; past this the session fails as a clone that timed out would. */
const DERIVE_FETCH_TIMEOUT_MS = 60_000
/** A derivation's staging directory untouched for this long was left by a dead process. */
const DERIVE_LEFTOVER_STALE_MS = 60 * 60_000
/** Command-scope config that keeps the gc a fetch sets off in the foreground, so the fetch returns only once the repository is still. */
const FOREGROUND_GC_ENV = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'gc.autoDetach',
  GIT_CONFIG_VALUE_0: 'false',
  GIT_CONFIG_KEY_1: 'maintenance.autoDetach',
  GIT_CONFIG_VALUE_1: 'false'
}
const LS_REMOTE_TIMEOUT_MS = 10_000

/** The remote did not answer `ls-remote` within {@link LS_REMOTE_TIMEOUT_MS}. */
export class RemoteTimeoutError extends Error {}
const MATERIALIZATION_FILE = 'workspace-materialization.json'
/** A `.gitmodules` past this is not a submodule declaration anyone wrote; refuse to read it. */
const MAX_GITMODULES_BYTES = 256 * 1024
const CONVERSION_FILE = 'workspace-conversion.json'
/** A session's cwd record is one short JSON object; anything larger is not one the daemon wrote. */
const MAX_SESSION_CWD_RECORD_BYTES = 4096
/** A secondary root's attestation is one short JSON object too. */
const MAX_SECONDARY_MATERIALIZATION_BYTES = 4096
/** Word-pair branch names to try before falling back to a random suffix. */
const SESSION_BRANCH_DRAWS = 5
const GIT_OBJECT_ID = /^[0-9a-f]{40,64}$/i
/** The ref every review fetch writes and verifies, so probing this ONE answers "is this a daemon-owned review snapshot" without listing the ref root. */
const reviewHeadRefFor = (id: string): string => `refs/agentconnect/reviews/${id}/head`

/** Git this daemon runs on its own disk, with no plane between. */
function hostGitRunner(cwd?: string, abort?: AbortSignal): GitRunner {
  return new LocalGitRunner(gitFor(cwd, abort), cwd, (env) => gitFor(cwd, abort, env))
}

// Instance state, not module state: a process can hold more than one daemon (the test suite routinely does), and a k8s daemon and a local one place every scope differently.
export class WorkspaceManager {
  // Single-flight clone lock. Two concurrent sessions (especially multiple agents sharing one repo
  // checkout) must not race into the same dir — the second awaits the first's in-flight clone.
  readonly cloneInFlight = new Map<string, Promise<void>>()
  // Same single-flight, one level up: a secondary root's preparation is a clone OR a converge+pull,
  // and two sessions starting together must share one of them. A separate map because the clone it
  // performs keys `cloneInFlight` by the very same path.
  private readonly secondaryInFlight = new Map<string, Promise<SecondaryWorkspaceRoot | undefined>>()
  // A checkout's pull, single-flight per target (remote and branch): the sessions asking while it runs share it, and one that just succeeded serves the next.
  private readonly pullInFlight = new Map<string, { target: string; pull: Promise<void> }>()
  private readonly pulled = new Map<string, { target: string; at: number }>()
  /** The `always` roots prepared for an agent's current sessions — what the synchronous hand-out reads. */
  private readonly readyRoots = new Map<string, SecondaryWorkspaceRoot[]>()
  /** Each session's selected repositories (decision 19) beside the selected roots readied for it, keyed by session. */
  private readonly sessionSelections = new Map<string, SessionSelection>()
  /** One fetch-and-copy of a primary checkout at a time, so a derivation never copies objects while another's fetch or its gc is writing them. */
  private readonly deriveSources = new KeyedSerializer()
  private sessionDerive: ReflinkerFor | undefined
  /** What the reflink probe answered for each pair of filesystems, for this daemon's life. */
  private readonly reflinkProbes = new Map<string, Promise<Reflinker | SessionDeriveUnavailable>>()
  private planeResolver: PlaneResolver | undefined
  private sourceCacheReader: SourceCacheWorkspaceReader | undefined
  private sourceCacheWriter: Pick<SourceCacheWriter, 'consider'> | undefined
  // Joins every Git this manager runs; aborted once, when shutdown stops waiting on work it could not otherwise cancel.
  private readonly shutdown = new AbortController()

  /** Shutdown's deadline: kill in-flight and later Git, admitted preparation included, which nothing else cancels. */
  cancelGitForShutdown(): void {
    this.shutdown.abort(new Error('daemon shutting down'))
  }

  private withShutdown(abort?: AbortSignal): AbortSignal {
    return abort ? AbortSignal.any([abort, this.shutdown.signal]) : this.shutdown.signal
  }

  /** Where each scope's workspace is placed; every question below asks it, and no resolver or no plane means this daemon's own host and disk. */
  setPlaneResolver(resolver: PlaneResolver | undefined): void {
    this.planeResolver = resolver
  }

  /** How a confined session's clone is derived from the primary checkout on this disk (§11); unset means every session clone comes from the remote. */
  setSessionDerive(reflinkerFor: ReflinkerFor | undefined): void {
    this.sessionDerive = reflinkerFor
    this.reflinkProbes.clear()
  }

  /** The pool member's Source Cache reader (source-cache.md §7); unset means every clone is exactly today's. */
  setSourceCacheReader(reader: SourceCacheWorkspaceReader | undefined): void {
    this.sourceCacheReader = reader
  }

  /** The pool member's Source Cache writer (source-cache.md §9); unset means no clone writes back. */
  setSourceCacheWriter(writer: Pick<SourceCacheWriter, 'consider'> | undefined): void {
    this.sourceCacheWriter = writer
  }

  /** A bundle and write-back target for a primary root's off-disk clone; secondary roots never touch the cache. */
  private async planBundle(
    agent: Agent,
    root: Pick<WorkspaceRoot, 'cloneUrl' | 'branch' | 'subtreeName'>,
    shape: SourceCacheShape,
    path: string
  ): Promise<WorkspaceCachePlan> {
    const reader = this.sourceCacheReader
    if (reader === undefined || root.subtreeName !== undefined || !this.offDisk({ agentId: agent.id, path })) {
      return {}
    }
    // A bundle whose fallback could not empty the checkout would retry into a half-populated directory.
    if (this.planeFor({ agentId: agent.id, path })?.clearPath === undefined) return {}
    return await reader.plan({ agent, cloneUrl: root.cloneUrl, branch: root.branch, shape })
  }

  /** Fire-and-forget write-back after a clone (§9): never awaited by, and never failing, the preparation. */
  private scheduleWriteBack(
    agentId: string,
    checkout: string,
    plan: WorkspaceCachePlan,
    read: SourceCacheWriteRequest['read'],
    credentialed: boolean
  ): void {
    const writer = this.sourceCacheWriter
    const target = plan.target
    if (writer === undefined || target === undefined || this.shutdown.signal.aborted) return
    void (async () => {
      const stager = await this.planeFor({ agentId, path: checkout })?.bundleStagerFor?.(agentId, checkout)
      await writer.consider({
        target,
        read,
        checkout,
        git: this.runnerFor(agentId, checkout).withEnv(workspaceGitLocalEnv()),
        stager,
        credentialed,
        abort: this.shutdown.signal
      })
    })().catch((err: unknown) => {
      workspaceLog.warn(`workspace: source cache write-back for ${checkout} was not run (${formatErr(err)})`)
    })
  }

  /** Empty a checkout before the bundle-less retry; no plane or no clearer is an error, never a silent no-op. */
  private async emptyForBundleRetry(agentId: string, checkout: string): Promise<void> {
    if (this.planeFor({ agentId, path: checkout })?.clearPath === undefined) {
      throw new Error(`workspace: cannot empty ${checkout} for agent "${agentId}" before a cache fallback retry`)
    }
    await this.requireEmptiedSandboxPath(agentId, checkout)
  }

  /** Run a clone through the bundle retry contract, recording its cache outcome and returning how it read the cache. */
  private async cloneWithCache(
    agentId: string,
    cachePlan: WorkspaceCachePlan,
    checkout: string,
    clone: (extra: string[]) => Promise<GitCloneOutput | undefined>
  ): Promise<SourceCacheWriteRequest['read']> {
    const reader = this.sourceCacheReader
    const plan = cachePlan.bundle
    let tip: string | undefined
    let reason: BundleFallbackReason | undefined
    const kind = await cloneFromBundle({
      ...(plan ? { bundle: { url: plan.url, key: plan.bundleKey } } : {}),
      shape: plan?.shape ?? 'full',
      clone,
      checkout: () => this.runnerFor(agentId, checkout).withEnv(workspaceGitLocalEnv()),
      empty: () => this.emptyForBundleRetry(agentId, checkout),
      ...(plan
        ? {
            report: (report: BundledCloneReport) => {
              if (report.kind === 'hit') tip = report.tip
              else reason = report.reason
              reader?.record(
                report.kind === 'hit'
                  ? {
                      kind: 'hit',
                      bundleKey: plan.bundleKey,
                      shape: plan.shape,
                      repoClass: plan.repoClass,
                      bytes: plan.bytes
                    }
                  : { ...report, bundleKey: plan.bundleKey, shape: plan.shape, repoClass: plan.repoClass }
              )
            }
          }
        : {}),
      log: workspaceLog
    })
    return {
      kind,
      ...(tip !== undefined ? { tip } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(kind === 'hit' && plan ? { bundleCreatedAt: plan.bundleCreatedAt } : {})
    }
  }

  private planeFor(scope: PlaneScope): ExecutionPlane | undefined {
    return this.planeResolver?.(scope)
  }

  /** Whether this scope's workspace is off this daemon's disk, its paths in the plane's coordinates — not "a sandbox is in use" (a microsandbox VM mounts this disk), and never a bound channel's answer, which is "no" for a cluster agent that has no pod yet. */
  offDisk(scope: PlaneScope): boolean {
    return this.planeFor(scope)?.workspacesOffDisk ?? false
  }

  /** Whether this host can read nothing at this scope's path: off this disk, or on the disk a VM holds its session directory on. */
  unreadableHere(scope: PlaneScope): boolean {
    return this.offDisk(scope) || (scope.path !== undefined && sessionDiskHolding(scope.path) !== undefined)
  }

  /** The plane's runner for this path, or for the session named, which answers for itself when placed apart from its agent; undefined means its workspace is reachable locally. */
  resolveGitRunner(agentId: string, cwd?: string, abort?: AbortSignal, sessionKey?: string): GitRunner | undefined {
    return this.planeFor({ agentId, path: cwd, ...(sessionKey === undefined ? {} : { sessionKey }) })?.gitRunnerFor(
      agentId,
      cwd,
      this.withShutdown(abort),
      sessionKey
    )
  }

  /** The filesystem this agent's workspace files live in — this daemon's own when nothing claims it. A caller holding a session's scope names it, so a session placed apart from its agent answers for itself. */
  fsFor(agentId: string, scope?: Omit<PlaneScope, 'agentId'>): WorkspaceFs {
    return this.planeFor({ agentId, ...scope })?.workspaceFsFor(agentId, scope)?.fs ?? localWorkspaceFs
  }

  /** The mount this agent's workspace paths are composed in; undefined ⇒ this daemon's own disk. */
  sandboxMountFor(agentId: string, scope?: Omit<PlaneScope, 'agentId'>): string | undefined {
    return this.planeFor({ agentId, ...scope })?.workspaceFsFor(agentId, scope)?.mount
  }

  /** The filesystem an off-disk scope's files are in, 'unbound' while its plane has no channel to them, undefined for a scope on this disk — never this disk in its place. */
  offDiskFsFor(agentId: string, scope: Omit<PlaneScope, 'agentId'>): WorkspaceFs | 'unbound' | undefined {
    if (!this.offDisk({ agentId, ...scope })) return undefined
    return this.planeFor({ agentId, ...scope })?.workspaceFsFor(agentId, scope)?.fs ?? 'unbound'
  }

  /** The plane's error message, or undefined when it emptied the path or has no clearer for it. */
  async clearPath(agentId: string, root: string): Promise<string | undefined> {
    return await this.planeFor({ agentId, path: root })
      ?.clearPath?.(agentId, root)
      .catch((err: unknown) => (err as Error).message)
  }

  // The key is the cwd for a local workspace, where sharing a path means sharing a checkout and
  // coalescing is the intent. For a cluster workspace the same path is a DIFFERENT filesystem per
  // agent, so coalescing there would hand one agent the other's clone; the agent id disambiguates.
  cloneKey(agentId: string, cwd: string): string {
    return this.sandboxMountFor(agentId) ? `${agentId}\u0000${cwd}` : cwd
  }

  async withSkills(agent: Agent, acpCwd: string, opts: PrepareWorkspaceOptions): Promise<string> {
    if (opts.installSkills) {
      await this.excludeInstalledSkills(agent, acpCwd, await opts.installSkills(agent, acpCwd))
      return acpCwd
    }
    // Resolving local sources (managed cache + accepted Dream) is best-effort: a
    // failure to read/validate them means we install none of THOSE sources, not
    // that the workspace fails to come up (git + messaging still have to work).
    let managedSkills: LocalSkillSource[] = []
    let acceptedSkills: LocalSkillSource[] = []
    const agentRoot = (agent as { dir?: string }).dir
    try {
      managedSkills = (await opts.managedSkills?.(agent)) ?? []
      acceptedSkills = agentRoot ? await acceptedDreamSkillSources({ dir: agentRoot }) : []
    } catch (err) {
      skillsLog.warn(`skills: local source resolution failed for "${agent.id}": ${(err as Error).message}`)
    }
    // installSkills fails closed: it degrades acquisition/CLI failures into
    // result.errors but THROWS a safety error when stale executable content cannot
    // be removed or the ledger cannot be proven coherent. Those must block host
    // startup rather than launch ACP with stale/incoherent executable skills, so
    // let them propagate (design: docs/designs/shared-skills.md §2).
    const installed = await installSkills(agent, acpCwd, {
      ...(opts.skillsStateDir ? { stateDir: opts.skillsStateDir } : {}),
      ...(opts.skillsAgentId === undefined ? {} : { skillsAgentId: opts.skillsAgentId }),
      localSkills: reserveBuiltinSkills([...managedSkills, ...acceptedSkills], (msg) => skillsLog.warn(msg)),
      useGitCredential: this.skillGitCredentialEnabled(agent),
      ...(opts.resolveGitSkillRef
        ? { resolveGitRef: (entry: AgentSkillEntry) => opts.resolveGitSkillRef!(entry, agent) }
        : {}),
      warn: (msg) => skillsLog.warn(msg)
    })
    if (installed.sourceFailures) opts.reportSkillSourceFailures?.(agent, installed.sourceFailures)
    await this.excludeInstalledSkills(agent, acpCwd, installed.owned)
    return acpCwd
  }

  /** Tell Git the bundles we just wrote are ours, so the retention GC never reads them as the
   *  user's untracked work and pins this worktree forever (see workspace/git-exclude.ts). */
  private async excludeInstalledSkills(agent: Agent, acpCwd: string, owned: string[]): Promise<void> {
    // Off-disk bundles live OUTSIDE the checkout and never dirty a worktree; worse, the shim would answer rev-parse with its own paths, which this local write would then create on daemon disk.
    if (this.offDisk({ agentId: agent.id, path: acpCwd })) return
    await this.recordExcludedSkills(agent, acpCwd, owned, this.fsFor(agent.id))
  }

  /** A placed session's bundles are installed INTO its checkout on the executor, so its exclude file is written there, through the plane whose shim answered rev-parse. */
  async excludePlacedSessionSkills(agent: Agent, acpCwd: string, owned: string[]): Promise<void> {
    await this.recordExcludedSkills(agent, acpCwd, owned, this.fsFor(agent.id, { path: acpCwd }))
  }

  private async recordExcludedSkills(agent: Agent, acpCwd: string, owned: string[], fs: WorkspaceFs): Promise<void> {
    try {
      const git = this.runnerFor(agent.id, acpCwd).withEnv(workspaceGitLocalEnv())
      const [commonDir = '', checkoutRoot = ''] = (await git.raw(['rev-parse', '--git-common-dir', '--show-toplevel']))
        .split('\n')
        .map((line) => line.trim())
      if (commonDir === '' || checkoutRoot === '') return
      const roots = bundlePathsFromCheckoutRoot(checkoutRoot, acpCwd, owned)
      await excludeManagedSkillBundles(isAbsolute(commonDir) ? commonDir : join(acpCwd, commonDir), roots, fs)
    } catch (err) {
      // A from-scratch workspace has no repository to exclude in, and bookkeeping must not fail a launch.
      skillsLog.debug(`skills: could not record managed bundles as ignored: ${(err as Error).message}`)
    }
  }

  usesGithubApp(agent: Agent): boolean {
    return agent.workspace.mode === 'git-repo' && agent.workspace.gitCredential === 'github-app'
  }

  /** Whether Git skill acquisition may ask the daemon's GitHub credential helper.
   *  True for a GitHub-App workspace (the helper is wired for it anyway) and for
   *  any agent that enables a PRIVATE skill source — the CP mints a read-only,
   *  repository-scoped token for exactly those (shared-skills.md §3). A scratch
   *  or anonymous-git agent with only public sources keeps acquiring anonymously. */
  skillGitCredentialEnabled(agent: Agent): boolean {
    return this.usesGithubApp(agent) || (agent.skills ?? []).some((entry) => isCredentialedSkillSource(entry))
  }

  /** Which managed credential backs this workspace's remote git; undefined ⇒ anonymous. */
  managedCredentialProvider(agent: Agent): CodeHostProvider | undefined {
    if (agent.workspace.mode !== 'git-repo') return undefined
    return credentialProviderOf(agent.workspace.gitCredential)
  }

  usesManagedCredential(agent: Agent): boolean {
    return this.managedCredentialProvider(agent) !== undefined
  }

  /**
   * Whether the spec carries a REPO-BEARING consumer of one spec-hosted provider (§24.4): that
   * provider's workspace, an authorized additional repository on it, or an installation grant there. A hook is deliberately not
   * one — it authorizes a turn, not a repository, so it must not take over the instance's credential path.
   */
  repoBearing(agent: Agent, provider: CodeHostProvider): boolean {
    if (this.managedCredentialProvider(agent) === provider) return true
    const { additionalRepos = [], additionalInstallations = [] } = agent.workspace
    return [...additionalRepos, ...additionalInstallations].some((row) => (row.provider ?? 'github') === provider)
  }

  gitlabRepoBearing(agent: Agent): boolean {
    return this.repoBearing(agent, 'gitlab')
  }

  /** The credential scope this agent's primary workspace pins: its provider plus the spec's GitLab and
   *  Gitea instances (§24.4, gitea-integration.md §9). Anonymous workspaces resolve to github.com, as they always did. */
  managedScopeOf(agent: Agent): ManagedCredentialScope {
    return this.credentialScopeOf(agent, this.managedCredentialProvider(agent))
  }

  /** The scope `provider` pins for this agent, with each repo-bearing host beside it unless `bearing` is false (a dream host). */
  credentialScopeOf(agent: Agent, provider: CodeHostProvider | undefined, bearing = true): ManagedCredentialScope {
    return managedCredentialScope(
      provider,
      agent.gitlabHost,
      bearing && this.gitlabRepoBearing(agent),
      { host: agent.giteaHost, repoBearing: bearing && this.repoBearing(agent, 'gitea') },
      bearing && this.repoBearing(agent, 'azure-devops'),
      bearing && this.repoBearing(agent, 'github')
    )
  }

  /**
   * Whose URL conventions a remote follows. The spec's credential provider answers for a managed
   * workspace; an ANONYMOUS remote has no provider on the spec, so its address is CHECKED against
   * the deployment's GitLab instance (§24.4) — a public clone from that instance still needs
   * GitLab's `.git` suffix rule, and checking is not the same as sniffing a host out of the URL.
   */
  remoteProviderOf(agent: Agent, repository: string): CodeHostProvider | undefined {
    const managed = this.managedCredentialProvider(agent)
    if (managed !== undefined) return managed
    const spec = this.specHostsOf(agent)
    return specHostCodeHosts().find((host) => originOnManagedHost(repository, host.managedHost(spec)))?.provider
  }

  /** The host-carrying fields of this agent's replicated spec — one axis per provider (§24.4, gitea-integration.md §13). */
  specHostsOf(agent: Agent): CodeHostSpecHosts {
    return agentSpecHosts(agent)
  }

  gitRepoOf(agent: Agent): string {
    if (agent.workspace.mode !== 'git-repo' || !agent.workspace.gitRepo) {
      throw new Error(`workspace clone: agent "${agent.id}" has git-repo mode but no gitRepo configured`)
    }
    const provider = this.remoteProviderOf(agent, agent.workspace.gitRepo)
    const host = codeHostCredentials(provider)
    // A MANAGED remote follows its own host's address conventions; an anonymous one is taken as given.
    const address =
      host !== undefined && this.usesManagedCredential(agent)
        ? host.managedRemoteUrl(agent.workspace.gitRepo)
        : agent.workspace.gitRepo
    return authorizeWorkspaceGitUrl(canonicalWorkspaceGitUrl(address, provider), agent.gitlabHost, agent.giteaHost)
  }

  /** The agent's primary checkout as a root, in the coordinates of whichever filesystem holds it.
   *  Throws like `gitRepoOf` when the workspace is not a repository. */
  primaryRoot(agent: Agent): WorkspaceRoot {
    return this.primaryRootAt(agent, this.sandboxMountFor(agent.id))
  }

  /** The same root addressed in one sandbox mount's coordinates; `mount` undefined means this disk.
   *  The cluster path names the mount explicitly rather than asking the resolver, because it already
   *  holds the one its own channel reported and must not depend on a second lookup agreeing. */
  primaryRootAt(agent: Agent, mount: string | undefined): WorkspaceRoot {
    return {
      cloneUrl: this.gitRepoOf(agent),
      branch: agent.workspace.gitBranch,
      path: mount === undefined ? agent.workspace.path : this.clusterWorkspaceCheckout(agent, mount),
      worktreesPath: this.worktreesPathAt(agent, mount),
      // The MANAGED-credential flag (name is historical): a gitlab workspace
      // rides the same helper pin/pre-warm/clone-env paths, spec-derived.
      githubApp: this.usesManagedCredential(agent),
      managed: this.managedScopeOf(agent)
    }
  }

  /** The primary checkout in one mount's coordinates — total, unlike {@link primaryRootAt}, so the
   *  callers that only need the directory do not have to be about a repository. */
  private primaryCheckoutAt(agent: Agent, mount: string | undefined): string {
    return mount === undefined ? agent.workspace.path : this.clusterWorkspaceCheckout(agent, mount)
  }

  /** The agent's own directory — the parent every daemon-owned subtree hangs off. */
  agentRootFor(agent: Agent): string {
    return (agent as { dir?: string }).dir ?? dirname(agent.workspace.path)
  }

  /** `<agentRoot>/repos` — the parent every secondary root's subtree hangs off on THIS disk. */
  secondaryRootsDir(agent: Agent): string {
    return secondaryRootsDirIn(this.agentRootFor(agent))
  }

  /** The same parent in one mount's coordinates: `<mount>/repos` on a pod volume, else this disk. */
  private secondaryRootsDirAt(agent: Agent, mount: string | undefined): string {
    return mount === undefined ? this.secondaryRootsDir(agent) : secondaryRootsDirIn(mount)
  }

  /** The agent's authorized additional repositories as roots, in the coordinates that hold them. */
  private secondaryRootsFor(agent: Agent): SecondaryWorkspaceRoot[] {
    return this.secondaryRootsAt(agent, this.sandboxMountFor(agent.id))
  }

  /** Every authorized additional repository as a root, sorted by name (design decision 1/8), materialized or not. */
  secondaryRoots(agent: Agent): SecondaryWorkspaceRoot[] {
    return this.secondaryRootsAt(agent, undefined)
  }

  /** The same roots addressed in one sandbox mount's coordinates, mirroring {@link primaryRootAt}. */
  secondaryRootsAt(agent: Agent, mount: string | undefined): SecondaryWorkspaceRoot[] {
    return this.rootsAt(agent, mount, agent.workspace.additionalRepos ?? [])
  }

  /** Prime one session's selection (decision 19) before its preparation; the same set keeps the roots already readied for it. */
  setSessionSelection(sessionKey: string, repos: readonly SelectedRepository[]): void {
    const existing = this.sessionSelections.get(sessionKey)
    if (existing && sameSelection(existing.repos, repos)) return
    this.sessionSelections.set(sessionKey, { repos: [...repos], ready: [] })
  }

  /** What one session selected, if it was primed; empty for a session that selected nothing or was never primed. */
  private selectedFor(sessionKey: string | undefined): readonly SelectedRepository[] {
    return sessionKey === undefined ? [] : (this.sessionSelections.get(sessionKey)?.repos ?? [])
  }

  /** Whether preparation checks a root out for one session (decisions 13, 17): an `always` row, or a repository that session selected; `on-demand`, and `decision` not selected, are the agent's to clone. */
  private materializedFor(root: SecondaryRootRow, sessionKey?: string): boolean {
    if ((root.materialize ?? 'always') === 'always') return true
    const identity = repoIdentity({ provider: root.provider ?? 'github', repoId: root.repoId })
    return this.selectedFor(sessionKey).some((repo) => repoIdentity(repo) === identity)
  }

  /** Whether the agent has anything some session may clone, from the spec alone: a row that is not `always`, or any installation grant. */
  private hasOnDemandAuthorizations(agent: Agent): boolean {
    if ((agent.workspace.additionalInstallations ?? []).length > 0) return true
    return (agent.workspace.additionalRepos ?? []).some((row) => !this.materializedFor(row))
  }

  /** The agent's rows plus the selected repositories `extra` adds beyond them, as roots in one mount's coordinates. */
  private rootsWith(
    agent: Agent,
    mount: string | undefined,
    extra: readonly SelectedRepository[]
  ): SecondaryWorkspaceRoot[] {
    const rows = agent.workspace.additionalRepos ?? []
    const known = new Set(rows.map((row) => repoIdentity({ provider: row.provider ?? 'github', repoId: row.repoId })))
    const added = extra.filter((repo) => !known.has(repoIdentity(repo)))
    return this.rootsAt(agent, mount, [...rows, ...added.map(selectedAsRow)])
  }

  /** The roots one session addresses (decision 15): the rows, plus the roster repositories it selected, which have no row of their own. */
  private sessionRootsAt(
    agent: Agent,
    mount: string | undefined,
    sessionKey: string | undefined
  ): SecondaryWorkspaceRoot[] {
    return this.rootsWith(agent, mount, this.selectedFor(sessionKey))
  }

  /** {@link sessionRootsAt} in the coordinates that hold the agent's roots. */
  private sessionRootsFor(agent: Agent, sessionKey: string | undefined): SecondaryWorkspaceRoot[] {
    return this.sessionRootsAt(agent, this.sandboxMountFor(agent.id), sessionKey)
  }

  /** Rows (or selected repositories shaped as rows) as roots under one mount's `repos/`, sorted by name; a row its host cannot place is skipped, fail-closed. */
  private rootsAt(
    agent: Agent,
    mount: string | undefined,
    rows: readonly SecondaryRootRow[]
  ): SecondaryWorkspaceRoot[] {
    const parent = this.secondaryRootsDirAt(agent, mount)
    const roots: SecondaryWorkspaceRoot[] = []
    for (const row of rows) {
      const host = codeHostCredentials(row.provider ?? 'github')
      const placed = host?.placeSecondaryRoot(row)
      if (host === undefined || placed === undefined) {
        // No module for the row's host, or a name its module cannot place: fail closed per row.
        workspaceLog.warn(
          `workspace: agent "${agent.id}" additional repository "${row.repoFullName}" (${row.provider ?? 'github'}) is not a placeable name — skipping it`
        )
        continue
      }
      const base = join(parent, ...placed.subtreeName.split('/'))
      try {
        roots.push({
          ...placed,
          repoId: row.repoId,
          materialize: row.materialize ?? 'always',
          // Rows exist only for App-covered repositories, so credentials ride the same helper a managed
          // primary does; the branch is the remote's default, resolved at materialization.
          cloneUrl: host.secondaryCloneUrl(placed.repoFullName, this.specHostsOf(agent)),
          branch: '',
          path: join(base, 'checkout'),
          worktreesPath: join(base, 'worktrees'),
          githubApp: true,
          managed: host.secondaryCredentialScope(this.specHostsOf(agent))
        })
      } catch (err) {
        workspaceLog.warn(
          `workspace: agent "${agent.id}" additional repository "${placed.repoFullName}" has no authorized clone URL (${formatErr(err)})`
        )
      }
    }
    return roots.sort((a, b) => (a.repoFullName < b.repoFullName ? -1 : a.repoFullName > b.repoFullName ? 1 : 0))
  }

  /** {@link consoleRootNamed} with the branch its `.materialization.json` attests (the CP never projects it) — a read of the root's volume that only a push or pull needs. */
  async consoleSecondaryRoot(agent: Agent, repoFullName: string): Promise<SecondaryWorkspaceRoot | undefined> {
    const root = this.consoleRootNamed(agent, repoFullName)
    if (!root) return undefined
    const recorded = await readSecondaryMaterialization(this.fsFor(agent.id), dirname(root.path))
    // Identity is the numeric repo id, exactly as materialization checks it: a subtree left by a
    // DIFFERENT repository that once held this slug attests nothing about this root's branch.
    return recorded !== undefined && attestsRoot(recorded, root) ? { ...root, branch: recorded.branch } : root
  }

  /** The secondary root a console selector names case-insensitively, in the coordinates that hold it, from the spec alone (no I/O, branch unresolved); a name both hosts hold is refused, never routed to either. */
  consoleRootNamed(agent: Agent, repoFullName: string): SecondaryWorkspaceRoot | undefined {
    const wanted = repoKey(repoFullName)
    const matches = this.secondaryRootsFor(agent).filter((entry) => repoKey(entry.repoFullName) === wanted)
    return matches.length === 1 ? matches[0] : undefined
  }

  /** The primary clone's `owner/repo`, when it names github.com — an App-backed URL is canonicalized
   *  there by the daemon, an anonymous one must already say so. */
  private primaryRepoFullName(agent: Agent): string | undefined {
    if (agent.workspace.mode !== 'git-repo' || !agent.workspace.gitRepo) return undefined
    if (!this.usesGithubApp(agent) && !this.isTrustedGithubOrigin(agent.workspace.gitRepo)) return undefined
    const label = gitRepoLabel(agent.workspace.gitRepo)
    return label.split('/').length === 2 ? label : undefined
  }

  /** The secondary root a review names — a row's, else the one a GitHub installation grant covers — or undefined for the primary or no review; a name with no root throws, the orchestrator's revision-only case. */
  reviewedSecondaryRoot(agent: Agent, scope: SessionRootScope): SecondaryWorkspaceRoot | undefined {
    const name = scope.reviewRepoFullName
    if (name === undefined) return undefined
    const root = this.reviewableRootNamed(agent, name)
    if (root) return root
    const primary = this.primaryRepoFullName(agent)
    if (primary !== undefined && repoKey(primary) === repoKey(name)) return undefined
    const granted =
      scope.reviewRepoId === undefined
        ? undefined
        : this.grantReviewRootAt(agent, this.sandboxMountFor(agent.id), name, scope.reviewRepoId)
    if (granted) return granted
    throw new Error(`github review repository "${name}" is not a workspace root of agent "${agent.id}"`)
  }

  /** The GitHub root a review names — the only host whose reviews reach a secondary root today, so a GitLab project of the same path is not it. */
  private reviewableRootNamed(agent: Agent, name: string): SecondaryWorkspaceRoot | undefined {
    const wanted = repoKey(name)
    return this.secondaryRootsFor(agent).find(
      (entry) => entry.provider === 'github' && repoKey(entry.repoFullName) === wanted
    )
  }

  /** The GitHub installation grant whose account owns a repository; asked only after a row and the primary did not answer, which keep precedence (decision 10). */
  private reviewGrantFor(agent: Agent, repoFullName: string): InstallationGrant | undefined {
    const [owner, repo, ...rest] = repoKey(repoFullName).split('/')
    if (!owner || !repo || rest.length > 0) return undefined
    return (agent.workspace.additionalInstallations ?? []).find(
      (grant) => (grant.provider ?? 'github') === 'github' && grant.accountLogin.toLowerCase() === owner
    )
  }

  /** A grant-covered repository's review root, placed in one mount's coordinates as a row's is; it serves only that review's cwd, never the agent's root set. */
  private grantReviewRootAt(
    agent: Agent,
    mount: string | undefined,
    repoFullName: string,
    repoId: string
  ): SecondaryWorkspaceRoot | undefined {
    const grant = this.reviewGrantFor(agent, repoFullName)
    if (grant === undefined) return undefined
    return this.rootsAt(agent, mount, [{ repoFullName, repoId, provider: 'github', materialize: grant.materialize }])[0]
  }

  /** The grant-covered root a placed session's recorded cwd names, by the attestation its checkout was written with: the session's own clone in `sessionDir`, else the agent's subtree. */
  private async attestedGrantReviewRoot(
    agent: Agent,
    sessionKey: string,
    subtreeName: string,
    sessionDir: string | undefined
  ): Promise<SecondaryWorkspaceRoot | undefined> {
    if (this.reviewGrantFor(agent, subtreeName) === undefined) return undefined
    const key = repoKey(subtreeName)
    let recorded: SecondaryMaterialization | undefined
    if (sessionDir !== undefined) {
      const clone = sessionRootCloneIn(sessionDir, subtreeName)
      recorded = await this.sessionRootAttestation(this.fsFor(agent.id, { sessionKey }), clone)
    } else {
      const entry = (await this.secondarySubtreesFor(agent)).find((held) => repoKey(held.subtreeName) === key)
      if (entry) recorded = await readSecondaryMaterialization(this.fsFor(agent.id), entry.subtree)
    }
    if (!recorded || recorded.provider !== 'github' || repoKey(recorded.repoFullName) !== key) return undefined
    return this.grantReviewRootAt(agent, this.sandboxMountFor(agent.id), recorded.repoFullName, recorded.repoId)
  }

  /**
   * The prepared secondary roots one session is handed — the single answer the additional
   * directories and the standing context are both derived from, so the prompt cannot name a
   * directory the runtime did not get.
   *
   * WHICH roots is preparation's answer (the snapshot below); which PATH each one contributes is
   * the session's, because isolation applies to every root uniformly (decision 4): `shared` hands
   * out the checkout, `session` the worktree keyed by that session. A root whose worktree could not
   * be created contributes nothing to that session and is simply absent here.
   */
  async readySecondaryRoots(agent: Agent, request?: SessionRootScope): Promise<readonly ReadyWorkspaceRoot[]> {
    // The root a review made the cwd is not an additional directory of its own session.
    const ready = this.sessionSecondaryRoots(
      agent,
      await this.sessionCwdSubtreeName(agent, request),
      request?.sessionKey
    )
    const id = await this.sessionWorktreeIdFor(agent, request)
    const roots: ReadyWorkspaceRoot[] = []
    for (const root of ready) {
      if (id === undefined) {
        roots.push({ path: root.path, repoFullName: root.repoFullName, branch: root.branch })
        continue
      }
      const cwd = this.sessionRootDirectory(agent, root, request!.sessionKey!)
      // The `.git` marker is what `worktree add` (or a clone) writes: proof of a checkout, not of a failed attempt's leftover.
      // Asked of the filesystem that holds this session's directory, which is not always the agent's.
      if ((await this.fsFor(agent.id, { path: cwd }).stat(join(cwd, '.git'))) === 'missing') continue
      roots.push({
        path: this.canonicalWorkspacePath(agent.id, cwd),
        repoFullName: root.repoFullName,
        branch: root.branch
      })
    }
    return roots
  }

  /**
   * Every root one session is handed as an additional directory — the secondaries above, plus the
   * PRIMARY when it is not this session's working directory (decision 5).
   *
   * The primary only ever rides along when a review made a secondary root the cwd; an ordinary
   * session stands in the primary itself, where {@link additionalWorkspaceDirectories} widens an
   * `agentDir` cwd back to it instead.
   */
  async sessionAdditionalRoots(agent: Agent, request?: SessionRootScope): Promise<readonly ReadyWorkspaceRoot[]> {
    const primary = await this.primaryReferenceRoot(agent, request)
    const secondaries = await this.readySecondaryRoots(agent, request)
    return primary ? [primary, ...secondaries] : secondaries
  }

  /** The directory this session clones on-demand repositories into, with what it may clone (decision 20) — the one answer the additional directories and the standing context both read; undefined when it was handed every repository. */
  async sessionOnDemandClones(agent: Agent, request?: SessionRootScope): Promise<OnDemandClones | undefined> {
    if (request?.sessionKey === undefined || !this.hasOnDemandAuthorizations(agent)) return undefined
    const roots = this.onDemandRootsOf(agent, await this.sessionCwdSubtreeName(agent, request), request.sessionKey)
    const installations = this.onDemandInstallationsOf(agent)
    if (roots.length === 0 && installations.length === 0) return undefined
    const { dir, fs } = this.onDemandCloneDir(agent, { ...request, sessionKey: request.sessionKey })
    // Only the directory preparation made, asked of the filesystem that holds it: never a link left in its place.
    if ((await fs.stat(dir)) !== 'dir') return undefined
    return {
      path: this.canonicalWorkspacePath(agent.id, dir),
      repositories: roots.map((root) => ({ repoFullName: root.repoFullName, cloneUrl: root.cloneUrl })),
      ...(installations.length > 0 ? { installations } : {})
    }
  }

  /** The finished clones in that directory of repositories this session may clone, at `<owner>/<repo>` as the prompt asks; an unauthorized directory, a link or a clone still checking out is left out. */
  async sessionOnDemandCheckouts(
    agent: Agent,
    request?: SessionRootScope
  ): Promise<readonly { path: string; repoFullName: string }[]> {
    if (request?.sessionKey === undefined || !this.hasOnDemandAuthorizations(agent)) return []
    const rows = new Map(
      this.onDemandRootsOf(agent, await this.sessionCwdSubtreeName(agent, request), request.sessionKey).map(
        (root) => [cloneTargetKey(root.repoFullName), root.repoFullName] as const
      )
    )
    // A clone of a nested path sits under its top group, as the prompt places it.
    const accounts = new Set(
      this.onDemandInstallationsOf(agent).map((grant) => grant.accountLogin.toLowerCase().split('/')[0]!)
    )
    const handed = new Set(
      this.secondaryRootsFor(agent)
        .filter((root) => this.materializedFor(root, request.sessionKey))
        .map((root) => cloneTargetKey(root.repoFullName))
    )
    const { dir, fs } = this.onDemandCloneDir(agent, { ...request, sessionKey: request.sessionKey })
    if ((await fs.stat(dir)) !== 'dir') return []
    const found: { path: string; repoFullName: string }[] = []
    for (const owner of await fs.readdir(dir)) {
      if ((await fs.stat(join(dir, owner))) !== 'dir') continue
      for (const repo of await fs.readdir(join(dir, owner))) {
        const key = `${owner}/${repo}`.toLowerCase()
        const repoFullName = rows.get(key) ?? (accounts.has(owner.toLowerCase()) ? `${owner}/${repo}` : undefined)
        if (repoFullName === undefined || handed.has(key)) continue
        const clone = join(dir, owner, repo)
        // A clone of its own (not a worktree's pointer elsewhere) whose checkout has written its index.
        if ((await fs.stat(clone)) !== 'dir' || (await fs.stat(join(clone, '.git'))) !== 'dir') continue
        if ((await fs.stat(join(clone, '.git', 'index'))) !== 'file') continue
        found.push({ path: this.canonicalWorkspacePath(agent.id, clone), repoFullName })
      }
    }
    return found.sort((a, b) => a.repoFullName.localeCompare(b.repoFullName))
  }

  /** Whether a session standing in `cwdSubtreeName` (a reviewed root, else the primary) has anything to clone on demand. */
  private hasOnDemandFor(agent: Agent, cwdSubtreeName?: string, sessionKey?: string): boolean {
    if (!this.hasOnDemandAuthorizations(agent)) return false
    return (
      this.onDemandInstallationsOf(agent).length > 0 ||
      this.onDemandRootsOf(agent, cwdSubtreeName, sessionKey).length > 0
    )
  }

  /** The agent's installation grants with a clone example each, sorted by account; a grant its host cannot address is skipped, as a row is. */
  private onDemandInstallationsOf(agent: Agent): OnDemandInstallation[] {
    const installations: OnDemandInstallation[] = []
    for (const grant of agent.workspace.additionalInstallations ?? []) {
      const host = codeHostCredentials(grant.provider)
      const repoFullName = `${grant.accountLogin}/${ON_DEMAND_REPO_PLACEHOLDER}`
      try {
        const segments = grant.accountLogin.split('/')
        const placeable = segments.every(isRepoSegment) && (segments.length === 1 || host?.grantsGroups === true)
        if (host === undefined || !placeable) throw new Error('not a placeable account')
        // The host's own clone URL for the placeholder, which a URL parser percent-encodes.
        const cloneUrl = host
          .secondaryCloneUrl(repoFullName, this.specHostsOf(agent))
          .replace(encodeURIComponent(ON_DEMAND_REPO_PLACEHOLDER), ON_DEMAND_REPO_PLACEHOLDER)
        installations.push({
          hostName: host.displayName,
          accountLogin: grant.accountLogin,
          ...(host.grantsGroups ? { group: true as const } : {}),
          repoFullName,
          cloneUrl
        })
      } catch (err) {
        workspaceLog.warn(
          `workspace: agent "${agent.id}" installation grant "${grant.accountLogin}" (${grant.provider}) is skipped (${formatErr(err)})`
        )
      }
    }
    return installations.sort((a, b) =>
      a.accountLogin < b.accountLogin ? -1 : a.accountLogin > b.accountLogin ? 1 : 0
    )
  }

  /** The authorized repositories a session is not handed, sorted: every row preparation does not check out for it, less the reviewed root the session stands in. */
  private onDemandRootsOf(agent: Agent, cwdSubtreeName?: string, sessionKey?: string): SecondaryWorkspaceRoot[] {
    const skip = cwdSubtreeName === undefined ? undefined : repoKey(cwdSubtreeName)
    return this.secondaryRootsFor(agent).filter(
      (root) => !this.materializedFor(root, sessionKey) && repoKey(root.subtreeName) !== skip
    )
  }

  /** Where one session clones those, and the filesystem holding it: its own directory's `repos/` on the confined tier (§11), else `clones/<id>` beside the agent's roots. */
  private onDemandCloneDir(
    agent: Agent,
    scope: SessionRootScope & { sessionKey: string }
  ): { dir: string; fs: WorkspaceFs } {
    const own = this.sessionCwdRecordDir(agent, scope)
    return own === undefined
      ? { dir: this.agentOnDemandCloneDir(agent, scope.sessionKey), fs: this.fsFor(agent.id) }
      : { dir: secondaryRootsDirIn(own), fs: this.fsFor(agent.id, { sessionKey: scope.sessionKey }) }
  }

  /** `clones/<id>` in the coordinates of the agent's own filesystem — its pod's volume on a pool. */
  private agentOnDemandCloneDir(agent: Agent, sessionKey: string): string {
    const mount = this.sandboxMountFor(agent.id)
    return join(onDemandClonesDirIn(mount ?? this.agentRootFor(agent)), this.sessionWorktreeId(sessionKey))
  }

  /** Make the empty directory a session clones on-demand repositories into when it has any — `clones/<id>`, or the `repos/` of a confined session's own directory; a failure leaves the session without one, never without its workspace. */
  private async prepareOnDemandCloneDir(
    agent: Agent,
    sessionKey: string,
    cwdSubtreeName?: string,
    confinedDir?: string
  ): Promise<void> {
    if (!this.hasOnDemandFor(agent, cwdSubtreeName, sessionKey)) return
    const [dir, fs] =
      confinedDir === undefined
        ? [this.agentOnDemandCloneDir(agent, sessionKey), this.fsFor(agent.id)]
        : [secondaryRootsDirIn(confinedDir), this.fsFor(agent.id, { sessionKey })]
    try {
      if ((await fs.stat(dir)) === 'other') throw new Error(`${dir} is not a directory`)
      await fs.mkdir(dir, 0o700)
    } catch (err) {
      workspaceLog.warn(`workspace: agent "${agent.id}" has no on-demand clone directory (${formatErr(err)})`)
    }
  }

  /** The primary's own session directory, as a reference root beside a reviewed secondary's cwd. */
  private async primaryReferenceRoot(
    agent: Agent,
    request?: SessionRootScope
  ): Promise<ReadyWorkspaceRoot | undefined> {
    if (agent.workspace.mode !== 'git-repo' || !agent.workspace.gitRepo) return undefined
    if ((await this.sessionCwdSubtreeName(agent, request)) === undefined) return undefined
    const path = await this.sessionRootPath(agent, this.primaryLocator(agent), request)
    // Same proof the secondaries answer to, of the filesystem that holds it: a checkout the session did not get is not named here.
    if ((await this.fsFor(agent.id, { path }).stat(join(path, '.git'))) === 'missing') return undefined
    return {
      path: this.canonicalWorkspacePath(agent.id, path),
      repoFullName: gitRepoLabel(agent.workspace.gitRepo),
      branch: agent.workspace.gitBranch
    }
  }

  /** One root's directory for a session: its per-session worktree or clone, or the checkout itself when the session shares every root (decision 4). */
  private async sessionRootPath(agent: Agent, root: SessionRootLocator, request?: SessionRootScope): Promise<string> {
    const id = await this.sessionWorktreeIdFor(agent, request)
    return id === undefined ? root.path : this.sessionRootDirectory(agent, root, request!.sessionKey!)
  }

  /** The primary checkout as a locator, in the coordinates of whichever filesystem holds it. */
  private primaryLocator(agent: Agent): SessionRootLocator {
    const mount = this.sandboxMountFor(agent.id)
    return { path: this.primaryCheckoutAt(agent, mount), worktreesPath: this.worktreesPathAt(agent, mount) }
  }

  /** The id naming this session's worktrees, or undefined when it shares the roots' checkouts. A
   *  session whose cwd is a reviewed root is per-session by construction, whatever the caller says. */
  private async sessionWorktreeIdFor(agent: Agent, request?: SessionRootScope): Promise<string | undefined> {
    if (request?.sessionKey === undefined) return undefined
    if (request.isolation !== 'session' && (await this.sessionCwdSubtreeName(agent, request)) === undefined) {
      return undefined
    }
    return this.sessionWorktreeId(request.sessionKey)
  }

  /** The prepared roots one session is handed — the agent's `always` roots and the ones readied for its own selection — sorted by name, minus the one at a subtree name, compared case-insensitively. */
  private sessionSecondaryRoots(
    agent: Agent,
    excludedSubtreeName?: string,
    sessionKey?: string
  ): SecondaryWorkspaceRoot[] {
    const skip = excludedSubtreeName === undefined ? undefined : repoKey(excludedSubtreeName)
    const selected = sessionKey === undefined ? [] : (this.sessionSelections.get(sessionKey)?.ready ?? [])
    return [...(this.readyRoots.get(agent.id) ?? []), ...selected]
      .filter((root) => repoKey(root.subtreeName) !== skip)
      .sort((a, b) => (a.repoFullName < b.repoFullName ? -1 : a.repoFullName > b.repoFullName ? 1 : 0))
  }

  /** The subtree of the secondary root holding this session's cwd: named by the request, else by the record its tier keeps. */
  private async sessionCwdSubtreeName(agent: Agent, request?: SessionRootScope): Promise<string | undefined> {
    // A review names the repository; a GitHub name that matches no current root is its own subtree name.
    if (request?.reviewRepoFullName !== undefined) {
      return this.reviewableRootNamed(agent, request.reviewRepoFullName)?.subtreeName ?? request.reviewRepoFullName
    }
    if (request?.sessionKey === undefined) return undefined
    return await this.recordedSessionCwdSubtree(agent, { ...request, sessionKey: request.sessionKey })
  }

  /** Every `repos/<a>/<b>` subtree the agent's own filesystem holds, in ITS coordinates. */
  private async secondarySubtreesFor(agent: Agent): Promise<SecondarySubtree[]> {
    const mount = this.sandboxMountFor(agent.id)
    return await secondarySubtreesUnder(this.fsFor(agent.id), this.secondaryRootsDirAt(agent, mount))
  }

  /** The directory a session's cwd record lives in: its own on the confined tier (§11), undefined on the worktree tier, whose record stays beside the agent's subtree. */
  private sessionCwdRecordDir(
    agent: Agent,
    scope: SessionRootScope & { sessionKey: string },
    confined = false
  ): string | undefined {
    // Off this disk (a pool pod, an executor) only an isolated session has a directory of its own; here the directory the session stands in answers, as for every other question of its tier.
    if (this.offDisk({ agentId: agent.id, sessionKey: scope.sessionKey })) {
      return confined || scope.isolation === 'session' ? this.sessionDir(agent, scope.sessionKey) : undefined
    }
    return this.confinedSessionDir(agent, scope.sessionKey)
  }

  /** The recorded subtree whose checkout is this session's cwd, durable so a restart re-prepares the same one; `migrate` is preparation's alone, the one reader that moves a confined session's record from beside the agent's subtree into its own directory. */
  private async recordedSessionCwdSubtree(
    agent: Agent,
    scope: SessionRootScope & { sessionKey: string },
    migrate?: { confined?: boolean; reach?: AgentVolumeReach }
  ): Promise<string | undefined> {
    const own = this.sessionCwdRecordDir(agent, scope, migrate?.confined)
    if (own === undefined) return (await this.legacySessionCwdSubtree(agent, scope.sessionKey))?.subtreeName
    // A confined session's own directory answers alone — for a turn always, for preparation unless the session predates its record.
    if (migrate === undefined || !(await this.mayHoldLegacySessionCwd(agent, scope.sessionKey, own))) {
      return await this.sessionCwdRecordAt(agent, scope.sessionKey, own)
    }
    return await (migrate.reach ?? reachInPlace)(async () => {
      const legacy = await this.legacySessionCwdSubtree(agent, scope.sessionKey)
      // Recorded either way, the primary included, so no later preparation asks the agent's filesystem again.
      await this.writeSessionCwdRecord(agent, scope.sessionKey, own, legacy?.subtreeName)
      if (legacy !== undefined) await this.forgetLegacySessionCwdRoots(agent, this.sessionWorktreeId(scope.sessionKey))
      return legacy?.subtreeName
    })
  }

  /** Whether a confined session's cwd may be recorded only beside the agent's subtree: it has no record of its own, which every preparation now writes, yet holds a clone of an additional repository, which is all such a record can name. */
  private async mayHoldLegacySessionCwd(agent: Agent, sessionKey: string, sessionDir: string): Promise<boolean> {
    const fs = this.fsFor(agent.id, { sessionKey })
    if ((await fs.stat(sessionCwdRecordIn(sessionDir))) !== 'missing') return false
    for (const root of this.secondaryRootsFor(agent)) {
      if ((await fs.stat(join(sessionRootCloneIn(sessionDir, root.subtreeName), '.git'))) !== 'missing') return true
    }
    return false
  }

  /** A confined session's record in its own directory; the session's runtime can write there too, so it counts only as a subtree name whose clone the session holds. */
  private async sessionCwdRecordAt(agent: Agent, sessionKey: string, sessionDir: string): Promise<string | undefined> {
    const fs = this.fsFor(agent.id, { sessionKey })
    // Bounded and regular files only, never a link or a pipe the runtime left in its place.
    const read = await fs.readFileBytes(sessionCwdRecordIn(sessionDir), MAX_SESSION_CWD_RECORD_BYTES)
    const subtreeName =
      read !== undefined && 'bytes' in read ? parseSessionCwdRecord(read.bytes.toString('utf8')) : undefined
    if (subtreeName === undefined) return undefined
    return (await fs.stat(join(sessionRootCloneIn(sessionDir, subtreeName), '.git'))) === 'dir'
      ? subtreeName
      : undefined
  }

  /** Record in a confined session's own directory which secondary root's clone is its cwd, `null` for the primary. */
  private async writeSessionCwdRecord(
    agent: Agent,
    sessionKey: string,
    sessionDir: string,
    subtreeName: string | undefined
  ): Promise<void> {
    await this.fsFor(agent.id, { sessionKey }).writeFile(
      sessionCwdRecordIn(sessionDir),
      JSON.stringify({ subtreeName: subtreeName ?? null }, null, 2) + '\n',
      { mode: 0o600 }
    )
  }

  /** {@link consoleSecondaryRoot} for one session: a confined session's branch is the one its own clone attests, so its push and log never read the agent's subtree; a session with no directory of its own stands in the agent's checkout. */
  async sessionConsoleSecondaryRoot(
    agent: Agent,
    repoFullName: string,
    sessionKey: string
  ): Promise<SecondaryWorkspaceRoot | undefined> {
    const sessionDir = this.confinedSessionDir(agent, sessionKey)
    if (sessionDir === undefined) return await this.consoleSecondaryRoot(agent, repoFullName)
    const root = this.consoleRootNamed(agent, repoFullName)
    if (!root) return undefined
    const clone = sessionRootCloneIn(sessionDir, root.subtreeName)
    const recorded = await this.sessionRootAttestation(this.fsFor(agent.id, { sessionKey }), clone)
    return recorded !== undefined && attestsRoot(recorded, root) ? { ...root, branch: recorded.branch } : root
  }

  /** The worktree tier's record, beside the agent's subtree of the root it names; the session's directory of that root must exist too, so a leftover cannot capture a later session hashing to the same id. */
  private async legacySessionCwdSubtree(agent: Agent, sessionKey: string): Promise<SecondarySubtree | undefined> {
    const fs = this.fsFor(agent.id)
    const id = this.sessionWorktreeId(sessionKey)
    for (const entry of await this.secondarySubtreesFor(agent)) {
      if ((await fs.stat(sessionCwdMarkerIn(entry.subtree, id))) === 'missing') continue
      const cwd = this.sessionRootDirectory(agent, entry, sessionKey)
      if ((await this.fsFor(agent.id, { path: cwd }).stat(join(cwd, '.git'))) === 'missing') continue
      return entry
    }
    return undefined
  }

  /** Attest that this session's working directory is one root's worktree, or drop that attestation. */
  private async recordSessionCwdRoot(
    agentId: string,
    subtree: string,
    sessionWorktreeId: string,
    repoFullName?: string
  ): Promise<void> {
    const fs = this.fsFor(agentId)
    const marker = sessionCwdMarkerIn(subtree, sessionWorktreeId)
    if (repoFullName === undefined) {
      await fs.rmTree(marker)
      return
    }
    await fs.writeFile(marker, JSON.stringify({ repoFullName }, null, 2) + '\n', { mode: 0o600 })
  }

  // Prepare the `always` roots, and the ones the session selected, lazily, omitting failures and repositories already present as submodules.
  async prepareSecondaryRoots(agent: Agent, sessionKey?: string): Promise<SecondaryWorkspaceRoot[]> {
    const roots = this.sessionRootsFor(agent, sessionKey).filter((root) => this.materializedFor(root, sessionKey))
    const selection = sessionKey === undefined ? undefined : this.sessionSelections.get(sessionKey)
    if (roots.length === 0) {
      this.readyRoots.delete(agent.id)
      if (selection) selection.ready = []
      return []
    }
    const submodules =
      agent.workspace.mode === 'git-repo'
        ? await this.submoduleReposOf(agent.id, this.primaryCheckoutAt(agent, this.sandboxMountFor(agent.id)))
        : new Set<string>()
    const ready: SecondaryWorkspaceRoot[] = []
    for (const root of roots) {
      if (submodules.has(root.repoFullName.toLowerCase())) {
        workspaceLog.info(
          `workspace: additional repository ${root.repoFullName} is a submodule of another root for agent ` +
            `"${agent.id}" — reachable through its parent, so it is not checked out separately`
        )
        continue
      }
      const prepared = await this.prepareSecondaryRoot(agent, root)
      if (!prepared) continue
      for (const repo of await this.submoduleReposOf(agent.id, root.path)) submodules.add(repo)
      ready.push(prepared)
    }
    // The `always` roots are every session's; a selected root is this session's alone (decision 19).
    this.readyRoots.set(
      agent.id,
      ready.filter((root) => this.materializedFor(root))
    )
    if (selection) selection.ready = ready.filter((root) => !this.materializedFor(root))
    return ready
  }

  /** The github.com repositories a root carries as submodules; empty when it declares none. */
  async submoduleReposOf(agentId: string, rootPath: string): Promise<Set<string>> {
    // The runtime can write this checkout, so a link, a pipe or an oversized file reads as no declaration rather than stalling the daemon.
    const read = await this.fsFor(agentId).readFileBytes(join(rootPath, '.gitmodules'), MAX_GITMODULES_BYTES)
    if (read === undefined || 'tooLarge' in read) return new Set()
    return gitmoduleRepos(read.bytes.toString('utf8'))
  }

  /** One secondary root's clone-or-converge, single-flighted per root like the primary's clone. */
  async prepareSecondaryRoot(
    agent: Agent,
    root: SecondaryWorkspaceRoot,
    pull = agent.workspace.pullOnNewSession
  ): Promise<SecondaryWorkspaceRoot | undefined> {
    const key = this.cloneKey(agent.id, root.path)
    const inflight = this.secondaryInFlight.get(key)
    if (inflight) return await inflight
    const started = this.materializeSecondaryRoot(agent, root, pull).finally(() => {
      this.secondaryInFlight.delete(key)
    })
    this.secondaryInFlight.set(key, started)
    return await started
  }

  private async materializeSecondaryRoot(
    agent: Agent,
    root: SecondaryWorkspaceRoot,
    pull: boolean
  ): Promise<SecondaryWorkspaceRoot | undefined> {
    const fs = this.fsFor(agent.id)
    const subtree = dirname(root.path)
    const marker = join(subtree, SECONDARY_MATERIALIZATION_FILE)
    try {
      await fs.mkdir(subtree, 0o700)
      if ((await fs.stat(join(root.path, '.git'))) === 'missing') {
        // The CP does not project the default branch; resolve remote HEAD before cloning with --branch.
        const branch = await this.resolveRemoteDefaultBranch(agent.id, root)
        const staged = `${root.path}.clone-${randomUUID()}`
        try {
          await this.cloneRootAt(agent.id, { ...root, branch }, staged)
          // Attest before publishing so a crash leaves a retryable marker, never an unattributable checkout.
          await fs.writeFile(marker, secondaryMaterializationText({ ...root, branch }), { mode: 0o600 })
          await this.publishSecondaryCheckout(agent.id, staged, root.path)
        } catch (err) {
          await fs.rmTree(staged)
          throw err
        }
        return { ...root, path: this.canonicalWorkspacePath(agent.id, root.path), branch }
      }
      // Only the numeric repository id attests identity; refuse reused slugs without touching their old checkout.
      const recorded = await readSecondaryMaterialization(fs, subtree)
      if (recorded === undefined || !attestsRoot(recorded, root)) {
        workspaceLog.warn(
          `workspace: the checkout at ${subtree} does not attest ${root.provider} repository id ${root.repoId} ` +
            `(${root.repoFullName}) for agent "${agent.id}" — leaving it untouched and skipping the root`
        )
        return undefined
      }
      const resolved = { ...root, branch: recorded.branch }
      await this.convergeOriginInPlaceFor(agent.id, resolved, root.path)
      await writeRepoHelperConfig(this.runnerFor(agent.id, root.path), root.managed).catch(() => undefined)
      if (pull) await this.pullRoot(agent.id, resolved, root.path)
      return { ...resolved, path: this.canonicalWorkspacePath(agent.id, root.path) }
    } catch (err) {
      // An unavailable reference root is omitted from this session and retried on the next preparation.
      workspaceLog.warn(
        `workspace: additional repository ${root.repoFullName} is unavailable to agent "${agent.id}" (${formatErr(err)})`
      )
      return undefined
    }
  }

  /** Move a staged clone onto the root's path, over nothing or a provably empty leftover. */
  private async publishSecondaryCheckout(agentId: string, staged: string, path: string): Promise<void> {
    const fs = this.fsFor(agentId)
    // The same rule the worktree GC applies: reclaim a provably empty directory, report anything
    // else. A leftover that holds files is a human's or an older attempt's, never ours to remove.
    // One operation, never a proof followed by a delete — `rmdir` refuses a directory that is not
    // empty itself, so a file that arrives first keeps it instead of being discarded.
    if ((await fs.stat(path)) !== 'missing' && !(await fs.rmdir(path))) {
      throw new Error(`${path} is not empty; refusing to replace it`)
    }
    await fs.rename(staged, path)
  }

  /** The branch `origin/HEAD` points at, asked of the remote through the clone's own credentials — from `cwd` when given, the directory that names the machine a session's clone runs on. */
  async resolveRemoteDefaultBranch(agentId: string, root: SecondaryWorkspaceRoot, cwd?: string): Promise<string> {
    const branch = parseSymrefDefaultBranch(await this.readRemoteHead(agentId, root, cwd))
    if (branch === undefined) throw new Error(`remote HEAD of ${root.repoFullName} did not resolve to a branch`)
    return branch
  }

  /** `ls-remote --symref HEAD` of a root through its own clone credentials: empty for an empty repository, and a throw when it cannot be read. */
  async readRemoteHead(agentId: string, root: WorkspaceRoot, cwd?: string): Promise<string> {
    if (root.githubApp) await preWarmGitCred(agentId, 'clone', additionalRepositoryOf(root))
    const env = root.githubApp
      ? { ...workspaceGitEnvBase(root.cloneUrl), ...cloneGitEnv(agentId, root.cloneUrl, root.managed, cwd) }
      : { ...workspaceGitEnvBase(root.cloneUrl), GIT_TERMINAL_PROMPT: '0' }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), LS_REMOTE_TIMEOUT_MS)
    try {
      return await this.runnerFor(agentId, cwd, abort.signal)
        .withEnv(env)
        .raw(['ls-remote', '--symref', root.cloneUrl, 'HEAD'])
    } catch (err) {
      if (abort.signal.aborted) throw new RemoteTimeoutError('git ls-remote timed out', { cause: err })
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  /** A managed root's origin must stay on the host its SPEC resolved (§24.4), never on a host
   *  read back out of the checkout. A prefixed instance additionally pins the path prefix. */
  isTrustedManagedOrigin(input: string, scope: ManagedCredentialScope = GITHUB_CREDENTIAL_SCOPE): boolean {
    return originOnManagedHost(redactGitUrlSecrets(input), scope.host)
  }

  isTrustedGithubOrigin(input: string): boolean {
    const raw = input.trim()
    if (raw.includes('\\')) return false
    const scp = /^[\w.-]+@([\w.-]+):/.exec(raw)
    if (scp) return scp[1]!.toLowerCase() === 'github.com'
    if (!/^(?:https|ssh):\/\//i.test(raw)) return false
    try {
      return new URL(normalizeGitCloneUrl(redactGitUrlSecrets(raw))).hostname.toLowerCase() === 'github.com'
    } catch {
      return false
    }
  }

  /** The plane's runner for this path, else this daemon's own; an off-disk path with none refuses, since its local twin is another directory. */
  runnerFor(agentId: string, cwd?: string, abort?: AbortSignal): GitRunner {
    const remote = this.resolveGitRunner(agentId, cwd, abort)
    if (remote) return remote
    if (this.offDisk({ agentId, path: cwd })) {
      throw new WorkspaceViolationError(
        `agent "${agentId}" has no running sandbox, so its workspace cannot be reached`,
        'sandbox-unavailable'
      )
    }
    return hostGitRunner(cwd, this.withShutdown(abort))
  }

  async clearSandboxPath(agentId: string, root: string): Promise<void> {
    const error = await this.clearPath(agentId, root)
    if (error) {
      workspaceLog.warn(`workspace: could not empty ${root} for agent "${agentId}" after a failed clone (${error})`)
    }
  }

  async requireEmptiedSandboxPath(agentId: string, root: string): Promise<void> {
    const error = await this.clearPath(agentId, root)
    if (error) throw new Error(`workspace: could not replace ${root} for agent "${agentId}" (${error})`)
  }

  /** The console's runner, judged by the session's key when its root has one, as that root was composed; undefined refuses, never this disk in an off-disk runner's place. */
  consoleWorkspaceGitRunner(
    agentId: string,
    cwd?: string,
    abort?: AbortSignal,
    sessionKey?: string
  ): GitRunner | undefined {
    const remote = this.resolveGitRunner(agentId, cwd, abort, sessionKey)
    if (remote) return remote
    if (this.offDisk({ agentId, path: cwd, ...(sessionKey === undefined ? {} : { sessionKey }) })) return undefined
    return hostGitRunner(cwd, this.withShutdown(abort))
  }

  async convergeWorkspaceOrigin(agent: Agent, cwd = agent.workspace.path): Promise<void> {
    const clone = this.cloneInFlight.get(this.cloneKey(agent.id, cwd))
    if (clone) await withStartupPhase('clone', () => clone)
    if (!existsSync(join(cwd, '.git'))) return
    await this.convergeOriginInPlace(agent, cwd)
  }

  markerAttestsRepository(previous: string | undefined, target: string): boolean {
    if (previous === undefined) return false
    const repoOf = (raw: string): string | undefined => {
      try {
        const parsed = JSON.parse(raw) as { repo?: unknown }
        return typeof parsed.repo === 'string' ? parsed.repo.replace(/\.git$/i, '').toLowerCase() : undefined
      } catch {
        return undefined
      }
    }
    const left = repoOf(previous)
    const right = repoOf(target)
    return left !== undefined && right !== undefined && left === right
  }

  async clusterCheckoutBranch(agentId: string, checkout: string): Promise<string> {
    try {
      const head = await this.runnerFor(agentId, checkout)
        .withEnv(workspaceGitLocalEnv())
        .raw(['rev-parse', '--abbrev-ref', 'HEAD'])
      return head.trim()
    } catch {
      return ''
    }
  }

  async convergeOriginInPlace(agent: Agent, cwd: string): Promise<void> {
    await this.convergeOriginInPlaceFor(agent.id, this.primaryRoot(agent), cwd)
  }

  async convergeOriginInPlaceFor(agentId: string, root: WorkspaceRoot, cwd: string): Promise<void> {
    const expected = root.cloneUrl
    const git = this.runnerFor(agentId, cwd).withEnv(workspaceGitLocalEnv())
    let current: string
    try {
      current = (await git.raw(['remote', 'get-url', 'origin'])).trim()
    } catch (cause) {
      if (cause instanceof GitTransportError) throw cause
      if (root.githubApp) throw new UntrustedGithubWorkspaceOriginError({ cause })
      return
    }
    // Managed roots trust exactly the host their spec resolved (§13.2, §24.4).
    if (root.githubApp && !this.isTrustedManagedOrigin(current, root.managed)) {
      throw new UntrustedGithubWorkspaceOriginError()
    }
    const normalizedCurrent = normalizeGitUrl(current)
    let unsafeCurrent = redactGitUrlSecrets(current) !== normalizedCurrent
    try {
      authorizeWorkspaceGitUrl(current, ...scopeCodeHosts(root.managed))
      if (!/^(?:https|ssh):\/\//i.test(current) && !/^[\w.-]+@[\w.-]+:/.test(current)) unsafeCurrent = true
    } catch {
      unsafeCurrent = true
    }
    const mismatched = normalizedCurrent.toLowerCase() !== expected.toLowerCase()
    if ((!mismatched && !unsafeCurrent) || (!unsafeCurrent && !root.githubApp)) return
    // App-backed mismatches and unsafe anonymous origins must converge before
    // daemon-managed Git can proceed. A failed rewrite is fail-closed.
    await git.raw(['remote', 'set-url', 'origin', expected])
  }

  materializationKey(agent: Agent): string {
    if (agent.workspace.mode === 'from-scratch') return JSON.stringify({ mode: 'scratch' })
    const repo = this.gitRepoOf(agent)
    // Both providers treat `.git` as the same repository, so neither canonicalization may replace a checkout over an access-only edit.
    const suffixInsensitive = this.remoteProviderOf(agent, agent.workspace.gitRepo ?? '') !== undefined
    return JSON.stringify({
      mode: 'github',
      repo: (suffixInsensitive ? repo.replace(/\.git$/i, '') : repo).toLowerCase(),
      branch: agent.workspace.gitBranch
    })
  }

  materializationFile(agent: Agent): string {
    const cwd = agent.workspace.path
    return join(dirname(cwd), `.${basename(cwd)}.${MATERIALIZATION_FILE}`)
  }

  readMaterialization(agent: Agent): string | undefined {
    try {
      const value = JSON.parse(readFileSync(this.materializationFile(agent), 'utf8')) as { key?: unknown }
      return typeof value.key === 'string' ? value.key : undefined
    } catch {
      return undefined
    }
  }

  conversionFile(agent: Agent): string {
    const cwd = agent.workspace.path
    return join(dirname(cwd), `.${basename(cwd)}.${CONVERSION_FILE}`)
  }

  readPendingConversion(agent: Agent): string | undefined {
    try {
      const value = JSON.parse(readFileSync(this.conversionFile(agent), 'utf8')) as { key?: unknown }
      return typeof value.key === 'string' ? value.key : undefined
    } catch {
      return undefined
    }
  }

  writePendingConversion(agent: Agent, key: string | undefined): void {
    const file = this.conversionFile(agent)
    if (key === undefined) {
      rmSync(file, { force: true })
      return
    }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, key }, null, 2) + '\n')
  }

  clusterConversionDue(agent: Agent, stored: string | undefined, target: string): boolean {
    if (this.sameMaterialization(agent, stored, target)) return false
    return this.readPendingConversion(agent) !== undefined
  }

  sameMaterialization(agent: Agent, previous: string | undefined, target: string): boolean {
    if (previous === target) return true
    if (!this.usesGithubApp(agent) || previous === undefined) return false
    try {
      const left = JSON.parse(previous) as { mode?: unknown; repo?: unknown; branch?: unknown }
      const right = JSON.parse(target) as { mode?: unknown; repo?: unknown; branch?: unknown }
      if (
        left.mode !== 'github' ||
        right.mode !== 'github' ||
        typeof left.repo !== 'string' ||
        typeof right.repo !== 'string'
      ) {
        return false
      }
      return (
        left.repo.replace(/\.git$/i, '').toLowerCase() === right.repo.replace(/\.git$/i, '').toLowerCase() &&
        left.branch === right.branch
      )
    } catch {
      return false
    }
  }

  recordWorkspaceMaterialization(agent: Agent): void {
    const file = this.materializationFile(agent)
    const temp = `${file}.tmp`
    mkdirSync(dirname(file), { recursive: true })
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, key: this.materializationKey(agent) }, null, 2) + '\n')
      renameSync(temp, file)
    } catch (err) {
      rmSync(temp, { force: true })
      throw err
    }
  }

  /** Follow a canonical rename onto the primary AND every session clone of it (§11); the session leaves whose clone could not be repointed are returned for the caller to evict, since a live host there would keep pushing to the old origin. */
  async convergeGithubAppWorkspaceRename(agent: Agent): Promise<{ unconvergedSessions: string[] }> {
    if (!this.usesGithubApp(agent)) return { unconvergedSessions: [] }
    this.recordWorkspaceMaterialization(agent)
    await this.convergeWorkspaceOrigin(agent)
    return { unconvergedSessions: await this.convergeSessionCloneOrigins(agent) }
  }

  /** Repoint each session's primary clone at the canonical origin, the way the primary just was; a clone that refuses (an origin off the managed host, a locked config) is reported by its leaf, not thrown, so one session cannot hold the rename of the rest. */
  private async convergeSessionCloneOrigins(agent: Agent): Promise<string[]> {
    if (this.offDisk({ agentId: agent.id })) return []
    const root = this.primaryRoot(agent)
    const unconverged: string[] = []
    for (const { leaf, path } of sessionDirsIn(this.agentRootFor(agent))) {
      const clone = sessionRootCloneIn(path)
      try {
        // A disk-held clone is asked of its VM, which this starts; any other is this disk's own.
        const present = sessionDiskOf(path)
          ? (await this.fsFor(agent.id, { path: clone }).stat(join(clone, '.git'))) === 'dir'
          : isRealDir(join(clone, '.git'))
        if (!present) continue
        await this.convergeOriginInPlaceFor(agent.id, root, clone)
      } catch (err) {
        workspaceLog.warn(`workspace: session clone ${leaf} of agent "${agent.id}" kept its origin (${formatErr(err)})`)
        unconverged.push(leaf)
      }
    }
    return unconverged
  }

  ensureWorkspaceMaterialization(agent: Agent): void {
    if (!existsSync(this.materializationFile(agent))) this.recordWorkspaceMaterialization(agent)
  }

  forgetWorkspaceMaterialization(agent: Agent): void {
    rmSync(this.materializationFile(agent), { force: true })
  }

  restoreWorkspaceMaterialization(agent: Agent, key: string | undefined): void {
    if (key === undefined) {
      rmSync(this.materializationFile(agent), { force: true })
      return
    }
    const file = this.materializationFile(agent)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ version: 1, key }, null, 2) + '\n')
  }

  /** Best-effort sync of one root's checkout to its configured remote branch; never block/throw on offline (design §4.3). */
  async pullRoot(agentId: string, root: WorkspaceRoot, cwd: string): Promise<void> {
    const key = `${agentId}\u0000${cwd}`
    const target = `${root.cloneUrl}\u0000${root.branch}`
    // One pull of a checkout at a time: a pull of another branch or remote waits its turn rather than taking this one's answer.
    for (let running = this.pullInFlight.get(key); running; running = this.pullInFlight.get(key)) {
      await running.pull
      if (running.target === target) return
    }
    const now = Date.now()
    for (const [pulledKey, last] of this.pulled) if (now - last.at >= PULL_REUSE_MS) this.pulled.delete(pulledKey)
    if (this.pulled.get(key)?.target === target) return
    const pull = this.pullRootNow(agentId, root, cwd)
      .then((synced) => {
        // Only a pull that reached the remote serves later sessions; a failed one is retried by the next.
        if (synced) this.pulled.set(key, { target, at: Date.now() })
        else this.pulled.delete(key)
      })
      .finally(() => this.pullInFlight.delete(key))
    this.pullInFlight.set(key, { target, pull })
    await pull
  }

  /** Whether the checkout was synced to its remote branch. */
  private async pullRootNow(agentId: string, root: WorkspaceRoot, cwd: string): Promise<boolean> {
    // github-app: warm the credential cache OUTSIDE the pull budget — a cold cache costs a CP round trip.
    if (root.githubApp) await preWarmGitCred(agentId, 'pull', additionalRepositoryOf(root)).catch(() => undefined)
    // Abort-driven budget: the signal KILLS the git child at the deadline, so a wedged pull cannot hold .git/index.lock.
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), PULL_TIMEOUT_MS)
    try {
      const pullTarget = workspaceGitRemoteTarget(root.cloneUrl, root.githubApp ? agentId : undefined, root.managed)
      const git = this.runnerFor(agentId, cwd, abort.signal).withEnv({
        ...workspaceGitLocalEnv(),
        ...pullTarget.env
      })
      await syncWorkspaceRef(git, pullTarget.remote, root.branch)
      return true
    } catch {
      // offline / timed out / refused (a local commit the remote lacks, an edit the sync would rewrite): proceed with the on-disk checkout
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async prepareWorkspace(agent: Agent, opts: PrepareWorkspaceOptions = {}): Promise<string> {
    const root = await this.prepareWorkspaceRoots(agent)
    if (agent.workspace.mode === 'from-scratch') return this.withSkills(agent, root, opts)
    const agentDir = normalizeRepoSubdir(agent.workspace.agentDir)
    return this.withSkills(agent, this.resolveAcpCwd(root, agentDir), opts)
  }

  // Shared sessions and unconfined worktrees discover references from these shared roots.
  private async prepareWorkspaceRoots(agent: Agent, sessionKey?: string): Promise<string> {
    const root = await this.preparePrimaryRoot(agent)
    await this.prepareSecondaryRoots(agent, sessionKey)
    return root
  }

  // Prepare the shared root; only the eventual session cwd must contain the configured agentDir.
  private async preparePrimaryRoot(agent: Agent, pull = agent.workspace.pullOnNewSession): Promise<string> {
    const cwd = agent.workspace.path
    // Fail unsafe config before using either a fresh or existing checkout.
    if (agent.workspace.mode === 'git-repo') normalizeRepoSubdir(agent.workspace.agentDir)
    const root = agent.workspace.mode === 'git-repo' ? this.primaryRoot(agent) : undefined
    mkdirSync(cwd, { recursive: true })
    // The parent a sandboxed host is granted before any session's files exist (§2.4).
    mkdirSync(join(this.agentRootFor(agent), SESSION_FILES_DIR), { recursive: true, mode: 0o700 })

    if (root === undefined) {
      // Memory lives at the agent ROOT and is seeded separately, so from-scratch just needs an empty workspace dir.
      return cwd
    }

    // A first clone has no on-disk fallback, so failure must abort preparation.
    if (!existsSync(join(cwd, '.git'))) {
      await this.cloneRootAt(agent.id, root, root.path)
      return cwd
    }

    // Re-pin adopted checkouts to the current agent; the session env remains available if the config is locked.
    if (root.githubApp) {
      // Follow the CP's canonical repository rename without replacing the checkout.
      await this.convergeWorkspaceOrigin(agent, cwd)
      await writeRepoHelperConfig(this.runnerFor(agent.id, cwd), root.managed).catch(() => undefined)
    } else {
      // Historical anonymous checkouts can retain unsafe origins after their CP row has been sanitized.
      await this.convergeWorkspaceOrigin(agent, cwd)
    }

    if (pull) await this.pullRoot(agent.id, root, cwd)
    return cwd
  }

  /** The agent's worktrees parent, wherever its workspace lives. Total by construction — a
   *  from-scratch workspace has one too. */
  worktreesPathFor(agent: Agent): string {
    return this.worktreesPathAt(agent, this.sandboxMountFor(agent.id))
  }

  /** The same parent in one mount's coordinates: beside the pod's checkout, or under the agent
   *  directory when there is no mount. */
  worktreesPathAt(agent: Agent, mount: string | undefined): string {
    return mount === undefined ? this.localWorktreesPathFor(agent) : join(mount, WORKTREES_DIR)
  }

  /** THIS daemon's disk, always — for the callers whose subject is this host's own filesystem. */
  localWorktreesPathFor(agent: Agent): string {
    return join(this.agentRootFor(agent), WORKTREES_DIR)
  }

  /** The same disk's primary checkout — the one whose `.git` owns every session worktree's index,
   *  refs, and objects. A locally authored agent may keep a path that is not the default one. */
  localPrimaryCheckoutFor(agent: Agent): string {
    return this.primaryCheckoutAt(agent, undefined)
  }

  /** The primary root's worktrees parent, under the name the daemon and CLI already address it by. */
  sessionWorktreeRoot(agent: Agent): string {
    return this.worktreesPathFor(agent)
  }

  // The daemon-owned parents a sandboxed runtime may write (`sandboxBoundary` hides the agent dir and carves back only what it is told): a session with its own directory (§11) gets that alone — the primary's worktrees and the shared secondary checkouts are what its clones keep it out of — while otherwise every sandboxed agent, scratch included, gets the secondary and on-demand clone parents up front, since a root materialized under a long-lived host would otherwise stay invisible until the next spawn.
  trustedWorkspaceWriteRoots(agent: Agent, sessionKey?: string): string[] {
    // This host's own sandbox boundary, so a pod path here would carve out nothing.
    const sessionDir = sessionKey === undefined ? undefined : this.confinedSessionDir(agent, sessionKey)
    if (sessionDir !== undefined) return [sessionDir]
    return [
      ...(agent.workspace.mode === 'git-repo' ? [this.localWorktreesPathFor(agent)] : []),
      this.secondaryRootsDir(agent),
      onDemandClonesDirIn(this.agentRootFor(agent)),
      // Every session this host serves keeps its files under one parent, so the grant is the parent (§2.4).
      join(this.agentRootFor(agent), SESSION_FILES_DIR)
    ]
  }

  /**
   * Containment for a worktrees parent, per AGENT rather than per root.
   *
   * Locally that means resolving symlinks and proving the canonical path stays inside the agent
   * directory. On a pod there is nothing here to resolve them with — and nothing to gain: the shim's
   * fd-anchored descent IS the containment, and it is stronger than any name check this side can
   * make. So the daemon only proves it composed the path under the mount it was given.
   */
  async validateWorktreesRoot(agent: Agent, worktreesPath: string): Promise<string> {
    // Of the filesystem the path is in — an executor's for a session placed there, and this disk for everything of the agent's own.
    const mount = this.sandboxMountFor(agent.id, { path: worktreesPath })
    if ((await this.fsFor(agent.id, { path: worktreesPath }).stat(worktreesPath)) === 'other') {
      throw new Error('session worktree root must not be a symlink')
    }
    if (mount !== undefined) {
      if (escapesRoot(mount, worktreesPath)) throw new Error('session worktree root resolves outside the mount')
      return worktreesPath
    }
    const agentRoot = realpathSync(this.agentRootFor(agent))
    const canonicalRoot = realpathSync(worktreesPath)
    if (escapesRoot(agentRoot, canonicalRoot)) {
      throw new Error('session worktree root resolves outside the agent directory')
    }
    return canonicalRoot
  }

  prepareSessionWorktreeRoot(agent: Agent, worktreesPath = this.worktreesPathFor(agent)): Promise<string> {
    return this.prepareWorktreesRoot(agent, worktreesPath)
  }

  async prepareWorktreesRoot(agent: Agent, worktreesPath: string): Promise<string> {
    // Of the filesystem that holds this parent: a confined session's is its own directory, wherever that session runs.
    const fs = this.fsFor(agent.id, { path: worktreesPath })
    if ((await fs.stat(worktreesPath)) === 'other') {
      throw new Error('session worktree root must not be a symlink')
    }
    await fs.mkdir(worktreesPath, 0o700)
    return await this.validateWorktreesRoot(agent, worktreesPath)
  }

  /** Discard every per-session directory of the agent — the worktrees parent and every session's own clones (§11) alike, since a replaced workspace makes both describe a repository the agent no longer has. An `rmSync`, so its subject can only ever be this daemon's own disk. */
  clearSessionWorktrees(agent: Agent): void {
    removeTreeSync(this.localWorktreesPathFor(agent))
    removeTreeSync(sessionsDirIn(this.agentRootFor(agent)))
  }

  sessionWorktreeId(sessionKey: string): string {
    return createHash('sha256').update(sessionKey).digest('hex').slice(0, 24)
  }

  /** The primary's per-session directory: its clone when the session has its own directory (§11), else its worktree. */
  sessionWorktreePath(agent: Agent, sessionKey: string): string {
    return this.sessionRootDirectory(agent, this.primaryLocator(agent), sessionKey)
  }

  /** `<agentDir>/sessions/<leaf>` — the directory a confined session owns, whether or not it exists yet (§11); the leaf is the session key's, the same one its host's policy directory takes. */
  sessionDir(agent: Agent, sessionKey: string): string {
    // On a pool it is on the session's OWN pod, under the mount the install's pods share; on an executor, under that machine's own root. The leaf routes it there, and the mount is asked for THIS session, which is the one placed.
    const root = this.offDisk({ agentId: agent.id, sessionKey })
      ? (this.sandboxMountFor(agent.id, { sessionKey }) ?? DEFAULT_SHIM_WORKSPACE_ROOT)
      : this.agentRootFor(agent)
    return sessionDirIn(root, sessionKeyDirName(sessionKey))
  }

  /** The session's own directory when it HAS one on this disk, else undefined — the disk, not the request, decides a session's tier, so reads and preparation cannot disagree. */
  confinedSessionDir(agent: Agent, sessionKey: string): string | undefined {
    // A pool member is always the confined tier (§11): every isolated session has its own pod and directory, so the policy answers where no disk can be asked.
    if (this.offDisk({ agentId: agent.id, sessionKey })) return this.sessionDir(agent, sessionKey)
    return confinedSessionDirIn(this.agentRootFor(agent), sessionKey)
  }

  /** Where one session's files directory is (inbound-file-attachments.md §2.4): its own directory's `files` when it has one, else `files/<leaf>` beside the agent's roots; no I/O. */
  sessionFilesLocation(agent: Agent, sessionKey: string, isolation?: SessionIsolation | null): SessionFilesLocation {
    if (isolation === 'session') {
      const own = this.confinedSessionDir(agent, sessionKey)
      if (own !== undefined) return { anchor: own, segments: [SESSION_FILES_DIR], scope: { sessionKey } }
    }
    const mount = this.sandboxMountFor(agent.id)
    // A pool agent without a repository has the mount itself as its checkout, so its leaves stay in the daemon-owned namespace.
    const checkoutIsRoot = mount !== undefined && agent.workspace.mode !== 'git-repo'
    return {
      anchor: mount ?? this.agentRootFor(agent),
      segments: [...agentSessionFilesSegments(checkoutIsRoot), sessionKeyDirName(sessionKey)],
      scope: {}
    }
  }

  /** A session's two areas, made when missing and proven real directories under their anchor; undefined when the filesystem holding them is not reachable or refuses. */
  async sessionFileAreas(
    agent: Agent,
    request: { sessionKey?: string; isolation?: SessionIsolation | null }
  ): Promise<Record<SessionFileArea, string> | undefined> {
    if (request.sessionKey === undefined) return undefined
    const location = this.sessionFilesLocation(agent, request.sessionKey, request.isolation)
    const fs = this.offDiskFsFor(agent.id, location.scope)
    if (fs === 'unbound') return undefined
    try {
      const out = {} as Record<SessionFileArea, string>
      for (const area of SESSION_FILE_AREAS) {
        const dir = join(location.anchor, ...location.segments, area)
        if (fs !== undefined) {
          // The shim's descent from its anchor refuses links, so composing the path is all this side does.
          await fs.mkdir(dir, 0o700)
          if ((await fs.stat(dir)) !== 'dir') return undefined
          out[area] = dir
        } else {
          out[area] = realSessionFilesPath(location, area, true)
        }
      }
      return out
    } catch (err) {
      workspaceLog.warn(`workspace: session files of agent "${agent.id}" are unavailable (${formatErr(err)})`)
      return undefined
    }
  }

  /** Remove one session's `files/<leaf>` beside the agent's roots; never judged dirty, since nothing in it is Git work. A session's own directory takes its files with it. */
  async removeSessionFiles(agent: Agent, sessionKey: string): Promise<SessionWorktreeRemoval> {
    const location = this.sessionFilesLocation(agent, sessionKey, 'shared')
    const fs = this.offDiskFsFor(agent.id, location.scope)
    if (fs === 'unbound') return { outcome: 'failed', error: 'sandbox unreachable' }
    try {
      if (fs !== undefined) {
        const dir = join(location.anchor, ...location.segments)
        if ((await fs.stat(dir)) === 'missing') return { outcome: 'absent' }
        await fs.rmTree(dir)
        return { outcome: 'removed' }
      }
      const dir = join(location.anchor, ...location.segments)
      if (!existsSync(dir) && !isSymlink(dir)) return { outcome: 'absent' }
      // Removes the link itself, never what a swapped-in link points at.
      removeTreeSync(isRealDir(dir) ? realSessionFilesPath(location) : dir)
      return { outcome: 'removed' }
    } catch (err) {
      return { outcome: 'failed', error: (err as Error).message }
    }
  }

  /** The segments under a checkout root that hold other sessions' files: only a pool agent whose checkout is its mount has any (§2.4). */
  sessionFilesInCheckout(agentId: string, root: string): string[] | undefined {
    const mount = this.sandboxMountFor(agentId)
    return mount !== undefined && root === mount ? [DAEMON_OWNED_DIR, SESSION_FILES_DIR] : undefined
  }

  /** Whether this disk holds a `files/<leaf>` for the session; a pool's is asked of its volume by {@link hasSessionFilesOnVolume}. */
  hasLocalSessionFiles(agent: Agent, sessionKey: string): boolean {
    if (this.offDisk({ agentId: agent.id })) return false
    const location = this.sessionFilesLocation(agent, sessionKey, 'shared')
    return isRealDir(join(location.anchor, ...location.segments))
  }

  /** The same question of the agent's own volume; the caller holds it bound. */
  async hasSessionFilesOnVolume(agent: Agent, sessionKey: string): Promise<boolean> {
    const location = this.sessionFilesLocation(agent, sessionKey, 'shared')
    const fs = this.offDiskFsFor(agent.id, location.scope)
    if (fs === 'unbound') return false
    return (await (fs ?? localWorkspaceFs).stat(join(location.anchor, ...location.segments))) === 'dir'
  }

  /** Leaves of this disk's `files/` with the session-leaf shape, for the orphan pass; a pool's are on its volume. */
  sessionFileLeaves(agent: Agent): string[] {
    if (this.offDisk({ agentId: agent.id })) return []
    return sessionFileLeavesIn(join(this.agentRootFor(agent), SESSION_FILES_DIR))
  }

  /** Remove `files/<leaf>` that no row names; the leaf shape was checked by {@link sessionFileLeaves}. */
  removeOrphanSessionFiles(agent: Agent, leaf: string): void {
    const parent = join(this.agentRootFor(agent), SESSION_FILES_DIR)
    if (!isRealDir(parent) || sessionLeafId(leaf) === undefined) return
    removeTreeSync(join(parent, leaf))
  }

  /** The `.git` of every clone a session holds off this disk, asked of the filesystem that holds them; undefined, with no round trip, for one on this disk, whose launch reads them itself. */
  offDiskSessionGitDirs(agent: Agent, sessionKey: string): Promise<string[]> | undefined {
    const scope = { agentId: agent.id, sessionKey }
    if (!this.offDisk(scope)) {
      // A VM session's own disk is as far from this host's reads as a pod's volume, and is asked through its VM.
      const held = confinedSessionDirIn(this.agentRootFor(agent), sessionKey)
      if (held === undefined || !sessionDiskOf(held)) return undefined
      return sessionGitDirsUnder(this.fsFor(agent.id, { sessionKey }), held)
    }
    // Never this disk in its place: a path in another filesystem's coordinates says nothing about it.
    const placement = this.planeFor(scope)?.workspaceFsFor(agent.id, { sessionKey })
    return placement ? sessionGitDirsUnder(placement.fs, this.sessionDir(agent, sessionKey)) : Promise.resolve([])
  }

  /**
   * The tier this session was BORN in, read off the disk — undefined while it stands nowhere yet.
   *
   * Its clones or its worktree are the artifact of that decision, not an inference about it, and an
   * empty `worktrees/<id>` stub counts as neither (see {@link hasSessionWorktreeIn}).
   */
  sessionTierOnDisk(agent: Agent, sessionKey: string): 'confined' | 'worktree' | undefined {
    if (this.offDisk({ agentId: agent.id, sessionKey })) return undefined
    if (this.confinedSessionDir(agent, sessionKey) !== undefined) return 'confined'
    return hasSessionWorktreeIn(this.agentRootFor(agent), this.sessionWorktreeId(sessionKey)) ? 'worktree' : undefined
  }

  /**
   * THE tier rule of §11, asked by every call site: the host key, preparation, the launch and cleanup.
   *
   * A session is served in the tier it was born in for its whole life, so changing the agent's sandbox
   * or isolation moves no live session and cannot leave half of the daemon serving one out of clones
   * the other half does not believe in. A session that stands nowhere yet takes `wanted`: what a
   * session created now would get. On a pool member only `wanted` answers — its session pod holds the
   * directory and no disk here can be asked.
   */
  confinedSessionTier(agent: Agent, sessionKey: string, wanted = false): boolean {
    const born = this.sessionTierOnDisk(agent, sessionKey)
    return born === undefined ? wanted : born === 'confined'
  }

  /** One root's per-session directory: its clone in the session's own directory when the session has one, else its worktree at the session's id — derived, never stored. */
  sessionRootDirectory(agent: Agent, root: SessionRootLocator, sessionKey: string): string {
    const sessionDir = this.confinedSessionDir(agent, sessionKey)
    if (sessionDir !== undefined) return sessionRootCloneIn(sessionDir, root.subtreeName)
    return join(root.worktreesPath, this.sessionWorktreeId(sessionKey))
  }

  /** Every root on this volume with a checkout, retired secondaries included (decision 12); one without — a failed clone, a pod never given the primary — owns no worktree and leaves Git nowhere to run. */
  async sessionWorktreeRoots(agent: Agent): Promise<SessionRootLocator[]> {
    const fs = this.fsFor(agent.id)
    const candidates: SessionRootLocator[] = agent.workspace.mode === 'git-repo' ? [this.primaryLocator(agent)] : []
    for (const { path, worktreesPath, subtreeName } of await this.secondarySubtreesFor(agent)) {
      candidates.push({ path, worktreesPath, subtreeName })
    }
    const roots: SessionRootLocator[] = []
    for (const root of candidates) {
      if ((await fs.stat(join(root.path, '.git'))) !== 'missing') roots.push(root)
    }
    return roots
  }

  /** Whether the agent has any root a session worktree could live under — a scratch workspace with
   *  secondary roots does, which is what makes it a candidate for the retention GC. Reads the
   *  filesystem that holds the roots, so its caller must already hold that agent's volume. */
  async hasSessionWorktreeRoots(agent: Agent): Promise<boolean> {
    return (await this.sessionWorktreeRoots(agent)).length > 0
  }

  /**
   * Whether the agent could own a per-session worktree AT ALL — the prefilter for a caller that has
   * not bound the agent's volume yet, and which may only ever err towards `true`.
   *
   * Deliberately not {@link hasSessionWorktreeRoots}: that one reads the filesystem holding the
   * roots, which for a suspended sandbox is this daemon's own, where a scratch agent's pod-side
   * secondary worktrees are invisible. Answering "no" there is what would let the retention GC
   * delete a session row without ever applying the dirty/unique-commit rules to those worktrees.
   *
   * The rows are not the whole answer either: a retired root keeps its worktrees after its row
   * disappears (decision 12), so a scratch agent whose last authorization was removed may still own
   * one. Locally that is a cheap listing of `repos`; on a pod only the volume can say, so the answer
   * is "maybe" and the bound predicate inside the fence decides.
   */
  mayOwnSessionWorktrees(agent: Agent): boolean {
    if (agent.workspace.mode === 'git-repo') return true
    if ((agent.workspace.additionalRepos ?? []).length > 0) return true
    // A session directory (§11) may hold clones of roots whose rows are gone; it is judged the same way.
    return (
      this.offDisk({ agentId: agent.id }) ||
      secondarySubtreesIn(this.agentRootFor(agent)).length > 0 ||
      hasSessionsDirIn(this.agentRootFor(agent))
    )
  }

  /** Whether one session may own an on-demand clone directory beside the agent's roots (decision 20), even a shared one: the spec says so, or this disk holds one; a pod's volume is asked only once bound. */
  mayOwnOnDemandClones(agent: Agent, sessionKey: string): boolean {
    if (this.hasOnDemandAuthorizations(agent)) return true
    if (this.offDisk({ agentId: agent.id })) return false
    return isRealDir(join(onDemandClonesDirIn(this.agentRootFor(agent)), this.sessionWorktreeId(sessionKey)))
  }

  /** Whether the agent's own filesystem holds this session's on-demand clone directory; the caller holds that volume. */
  async hasOnDemandCloneDir(agent: Agent, sessionKey: string): Promise<boolean> {
    return (await this.fsFor(agent.id).stat(this.agentOnDemandCloneDir(agent, sessionKey))) !== 'missing'
  }

  /** Remove one session's directory from EVERY root that has one (decision 4) and its on-demand clones, folded by {@link foldSessionRemovals}: one kept root keeps the session, and a removal beside it is `partial`. */
  // `scope` lets a pool caller judge the two halves on the pods that hold them: the session's clones on its own pod, the legacy worktrees on the agent's.
  async removeSessionWorktree(
    agent: Agent,
    sessionKey: string,
    scope: 'all' | 'clones' | 'worktrees' = 'all'
  ): Promise<SessionWorktreeRemoval> {
    // Its selection goes with its directories; the next turn primes it again from the row's snapshot.
    this.sessionSelections.delete(sessionKey)
    const roots = scope === 'clones' ? [] : await this.sessionWorktreeRoots(agent)
    const sessionDir = scope === 'worktrees' ? undefined : this.confinedSessionDir(agent, sessionKey)
    // On the agent's own volume, so judged with the half that judges its roots.
    const onDemand = scope !== 'clones' && (await this.hasOnDemandCloneDir(agent, sessionKey))
    if (roots.length === 0 && sessionDir === undefined && !onDemand) {
      if (scope !== 'all') return { outcome: 'absent' }
      return { outcome: 'failed', error: 'agent workspace is not a Git repository' }
    }
    const id = this.sessionWorktreeId(sessionKey)
    const results: SessionWorktreeRemoval[] = []
    // The session's own directory first (§11), its cwd record with it, then any worktree left from before the agent was confined — the legacy loop also drops the shared roots' review refs, registrations and the cwd records kept beside them.
    if (sessionDir !== undefined) results.push(await this.removeSessionClones(agent, sessionDir, id, sessionKey))
    for (const root of roots) results.push(await this.removeRootSessionWorktree(agent, root, id))
    if (onDemand) results.push(await this.removeOnDemandClones(agent, sessionKey))
    return foldSessionRemovals(results)
  }

  /** Remove one session's on-demand clone directory beside the agent's roots (decision 20) by a session clone's rules; anything but clean, pushed clones at `<owner>/<repo>` in it keeps it. */
  async removeOnDemandClones(agent: Agent, sessionKey: string): Promise<SessionWorktreeRemoval> {
    const fs = this.fsFor(agent.id)
    const dir = this.agentOnDemandCloneDir(agent, sessionKey)
    try {
      if ((await fs.stat(dir)) === 'missing') return { outcome: 'absent' }
      const canonical = await this.validateSessionDir(agent, dir)
      const id = this.sessionWorktreeId(sessionKey)
      for (const owner of await fs.readdir(canonical)) {
        // A file, a link or a clone at another depth is the session's own work, which only a human removes.
        if ((await fs.stat(join(canonical, owner))) !== 'dir') return { outcome: 'retained', reason: 'dirty' }
        for (const name of await fs.readdir(join(canonical, owner))) {
          const clone = join(canonical, owner, name)
          if ((await fs.stat(clone)) !== 'dir') return { outcome: 'retained', reason: 'dirty' }
          const kept = await this.judgeSessionClone(agent, clone, id, fs)
          if (kept) return kept
        }
      }
      await fs.rmTree(canonical)
      return { outcome: 'removed' }
    } catch (err) {
      return { outcome: 'failed', error: (err as Error).message }
    }
  }

  /** Leaves of the session directories on this disk, for the sweep that starts from them rather than from rows (#2283). */
  sessionDirLeaves(agent: Agent): string[] {
    if (this.offDisk({ agentId: agent.id })) return []
    return sessionDirsIn(this.agentRootFor(agent))
      .map((dir) => dir.leaf)
      .filter((leaf) => sessionLeafId(leaf) !== undefined)
  }

  /** Remove a session directory no row names, judged on this host since a sweep never boots a VM; `hostGit` false marks a tree a VM wrote, which this host's Git never reads. */
  async removeOrphanSessionDir(agent: Agent, leaf: string, hostGit = true): Promise<SessionWorktreeRemoval> {
    const id = sessionLeafId(leaf)
    if (id === undefined) return { outcome: 'failed', error: `${leaf} is not a session directory` }
    return this.removeSessionClones(agent, sessionDirIn(this.agentRootFor(agent), leaf), id, undefined, true, hostGit)
  }

  // Remove one confined session's directory with every clone in it (§11) under a session worktree's rules — clean tree, no commit unreachable from a remote, review snapshots exempt — over EVERY local ref, not just HEAD: this removes the object store, so a side branch or a stash is work the checked-out branch cannot speak for.
  private async removeSessionClones(
    agent: Agent,
    sessionDir: string,
    id: string,
    sessionKey?: string,
    hostSide = false,
    hostGit = true
  ): Promise<SessionWorktreeRemoval> {
    // Asked of the filesystem holding it: a pool session's directory is on its pod, an executor's on that machine, never on this disk.
    const fs = hostSide
      ? localWorkspaceFs
      : this.fsFor(agent.id, sessionKey === undefined ? { path: sessionDir } : { sessionKey })
    try {
      if ((await fs.stat(sessionDir)) === 'missing') return { outcome: 'absent' }
      const canonical = await this.validateSessionDir(agent, sessionDir, sessionKey, hostSide)
      // A host-side pass sees none of a disk-held directory's clones, and never boots the VM that could judge them.
      if (hostSide && sessionDiskOf(canonical)) return { outcome: 'retained', reason: 'uninspected' }
      for (const clone of await sessionClonesUnder(fs, canonical)) {
        const kept = await this.judgeSessionClone(agent, clone.path, id, fs, hostSide, hostGit)
        if (kept) return kept
      }
      await fs.rmTree(canonical)
      return { outcome: 'removed' }
    } catch (err) {
      return { outcome: 'failed', error: (err as Error).message }
    }
  }

  /** What keeps one clone of a session, or undefined when nothing does and it may go with its directory. */
  private async judgeSessionClone(
    agent: Agent,
    clone: string,
    id: string,
    fs: WorkspaceFs,
    hostSide = false,
    hostGit = true
  ): Promise<SessionWorktreeRemoval | undefined> {
    if ((await fs.stat(join(clone, '.git'))) === 'missing') {
      // No `.git` to interrogate: reclaim only a provably empty leftover, in one operation.
      return (await fs.rmdir(clone)) ? undefined : { outcome: 'retained', reason: 'dirty' }
    }
    // Git parsing a VM's tree here would run outside that VM's boundary, so only a clone with no file in it can go.
    if (!hostGit) return (await holdsNoFiles(fs, clone)) ? undefined : { outcome: 'retained', reason: 'uninspected' }
    const runner = hostSide ? hostGitRunner(clone) : this.runnerFor(agent.id, clone)
    const git = runner.withEnv(workspaceGitLocalEnv())
    // Fetched review refs mark the clone as a daemon-owned review snapshot, reset on every delivery.
    let snapshot: boolean | undefined
    // `show-ref` on the head ref rather than `for-each-ref` over the root: the sandbox admits the one and not the other, and a review that fetched anything fetched this ref.
    const isReviewSnapshot = async () =>
      (snapshot ??= (await git.raw(['show-ref', '--verify', reviewHeadRefFor(id)]).catch(() => '')).trim() !== '')
    let status: string
    try {
      status = await git.raw(['status', '--porcelain'])
    } catch (err) {
      // A sandbox leaves empty mountpoints (`.git`, `.agents`, `.codex`) where it protected a clone that is not there: git cannot read it, and no file means no work (#2246).
      if (await holdsNoFiles(fs, clone)) return undefined
      throw err
    }
    if (status.trim() !== '' && !(await isReviewSnapshot()) && !(await neverCheckedOut(fs, clone, status))) {
      return { outcome: 'retained', reason: 'dirty' }
    }
    const unique = (
      await git.raw(['rev-list', '--count', '--all', '--not', '--remotes', `--glob=refs/agentconnect/reviews/${id}`])
    ).trim()
    if (unique !== '0' && !(await isReviewSnapshot())) return { outcome: 'retained', reason: 'unique-commits' }
    return undefined
  }

  /** Canonicalize a session directory and prove it still resolves inside the agent directory, as every destructive worktree path does through {@link validateWorktreesRoot}. */
  private async validateSessionDir(
    agent: Agent,
    sessionDir: string,
    sessionKey?: string,
    hostSide = false
  ): Promise<string> {
    // Asked of the machine this session runs on: its own, a pod's, or an executor's, which is not the agent's (session-executors.md §7).
    const scope = sessionKey === undefined ? { path: sessionDir } : { sessionKey }
    const fs = hostSide ? localWorkspaceFs : this.fsFor(agent.id, scope)
    if ((await fs.stat(sessionDir)) === 'other') throw new Error('session directory must not be a symlink')
    // On a pod the shim's fd-anchored descent is the containment (see validateWorktreesRoot); this side proves only that it composed the path under the mount.
    const mount = hostSide ? undefined : this.sandboxMountFor(agent.id, scope)
    if (mount !== undefined) {
      if (escapesRoot(mount, sessionDir)) throw new Error('session directory resolves outside the mount')
      return sessionDir
    }
    const agentRoot = realpathSync(this.agentRootFor(agent))
    const canonical = realpathSync(sessionDir)
    if (escapesRoot(agentRoot, canonical)) throw new Error('session directory resolves outside the agent directory')
    return canonical
  }

  /** The agent's secondary subtrees whose `.materialization.json` matches no current `always` row and no repository a session's snapshot still holds (`held`), by repository id and by the directory a rename moved it out of (decisions 12, 13, 19). */
  async retiredSecondaryRoots(agent: Agent, held: readonly SelectedRepository[] = []): Promise<RetiredWorkspaceRoot[]> {
    const fs = this.fsFor(agent.id)
    const heldIds = new Set(held.map(repoIdentity))
    // Where each checked-out repository's subtree IS now: a GitHub rename moves it, a GitLab rename does not.
    const authorized = new Map(
      this.rootsWith(agent, this.sandboxMountFor(agent.id), held)
        .filter((root) => this.materializedFor(root) || heldIds.has(repoIdentity(root)))
        .map((root) => [repoIdentity(root), root.subtreeName])
    )
    const retired: RetiredWorkspaceRoot[] = []
    for (const entry of await this.secondarySubtreesFor(agent)) {
      const recorded = await readSecondaryMaterialization(fs, entry.subtree)
      // No attestation ⇒ not ours to judge, let alone remove: materialization already refuses to
      // adopt such a subtree, and removing one would be exactly the deletion decision 12 forbids.
      if (recorded === undefined) continue
      if (authorized.get(repoIdentity(recorded)) === entry.subtreeName) continue
      retired.push({ ...entry, repoId: recorded.repoId })
    }
    return retired
  }

  /**
   * Remove one retired secondary subtree — the only path that deletes a root, and only from the
   * caller that has already proven the agent idle under its admission fence.
   *
   * The checkout gets exactly the rules a session worktree gets: clean tree, no commit unreachable
   * from a remote. A live (or retained) worktree under it keeps the whole subtree, because its
   * clone is the object store that worktree reads.
   */
  async removeRetiredSecondaryRoot(agent: Agent, root: RetiredWorkspaceRoot): Promise<RetiredRootRemoval> {
    const fs = this.fsFor(agent.id)
    try {
      const subtree = await this.validateSecondarySubtree(agent, root.subtree)
      if ((await fs.stat(root.worktreesPath)) !== 'missing' && (await fs.readdir(root.worktreesPath)).length > 0) {
        return { outcome: 'retained', reason: 'worktrees' }
      }
      if ((await fs.stat(join(root.path, '.git'))) !== 'missing') {
        const git = this.runnerFor(agent.id, root.path).withEnv(workspaceGitLocalEnv())
        if ((await git.raw(['status', '--porcelain'])).trim() !== '') return { outcome: 'retained', reason: 'dirty' }
        // EVERY local ref, not just HEAD: this removes the object store itself, so a side branch, a
        // local tag or a stash entry is work the checked-out branch cannot speak for. Only this
        // daemon's own review refs are disposable — they were fetched verbatim from the remote.
        const unique = await git.raw(['rev-list', '--count', '--all', '--not', '--remotes', '--glob=refs/agentconnect'])
        if (unique.trim() !== '0') return { outcome: 'retained', reason: 'unique-commits' }
      } else if (!(await fs.rmdir(root.path))) {
        // No `.git` to interrogate, so the checkout may hold exactly the untracked work this GC
        // promises never to auto-delete. `rmdir` reclaims it only if the kernel finds it empty —
        // one operation, rather than a proof the runtime can invalidate before the delete uses it.
        return { outcome: 'retained', reason: 'dirty' }
      }
      await fs.rmTree(subtree)
      return { outcome: 'removed' }
    } catch (err) {
      return { outcome: 'failed', error: (err as Error).message }
    }
  }

  /** Canonicalize a secondary subtree and prove it still resolves inside the parent that holds the
   *  agent's roots, the same way every destructive worktree path goes through
   *  {@link validateWorktreesRoot} — and by the same rule on a pod, where there is no symlink to
   *  resolve from here and the shim's own descent is the containment. */
  private async validateSecondarySubtree(agent: Agent, subtree: string): Promise<string> {
    const mount = this.sandboxMountFor(agent.id)
    if ((await this.fsFor(agent.id).stat(subtree)) === 'other') {
      throw new Error('secondary root subtree must not be a symlink')
    }
    if (mount !== undefined) {
      if (escapesRoot(mount, subtree)) throw new Error('secondary root subtree resolves outside the mount')
      return subtree
    }
    const agentRoot = realpathSync(this.agentRootFor(agent))
    const canonical = realpathSync(subtree)
    if (escapesRoot(agentRoot, canonical)) {
      throw new Error('secondary root subtree resolves outside the agent directory')
    }
    return canonical
  }

  // Takes only the root's on-disk halves: the GC has no network target, so it must not need an authorized clone URL.
  async removeRootSessionWorktree(
    agent: Agent,
    root: Pick<WorkspaceRoot, 'path' | 'worktreesPath'>,
    id: string
  ): Promise<SessionWorktreeRemoval> {
    const fs = this.fsFor(agent.id)
    const rootGit = () => this.runnerFor(agent.id, root.path).withEnv(workspaceGitLocalEnv())
    // Drop the stale Git registration, this worktree's daemon-owned review refs, and the attestation
    // that it was a session's working directory. Ref deletion is best-effort: most worktrees never
    // had review refs.
    const cleanupRegistrations = async () => {
      await this.recordSessionCwdRoot(agent.id, dirname(root.path), id)
      await rootGit().raw(['worktree', 'prune'])
      for (const name of ['base', 'head', 'merge']) {
        await rootGit()
          .raw(['update-ref', '-d', `refs/agentconnect/reviews/${id}/${name}`])
          .catch(() => undefined)
      }
    }
    try {
      const rootPath = root.worktreesPath
      if ((await fs.stat(rootPath)) === 'missing') {
        // No root ⇒ no worktree directory can exist; Git may still hold a stale
        // registration/review refs for it.
        await cleanupRegistrations()
        return { outcome: 'absent' }
      }
      // Re-derive cwd from the CANONICAL root: a symlinked root (or symlinked
      // ancestor) must never redirect the destructive branches below outside the
      // agent directory.
      const cwd = join(await this.validateWorktreesRoot(agent, rootPath), id)
      const kind = await fs.stat(cwd)
      if (kind === 'other') throw new Error('session worktree path is a symlink')
      if (kind === 'missing') {
        await cleanupRegistrations()
        return { outcome: 'absent' }
      }
      if ((await fs.stat(join(cwd, '.git'))) === 'missing') {
        // The `.git` marker is gone, so Git no longer considers this a worktree —
        // but a NONEMPTY directory may hold exactly the untracked work this GC
        // promises never to auto-delete (`status` can't run without the marker).
        // Reclaim only a provably empty leftover; report anything else.
        //
        // ONE operation, never a proof followed by a recursive delete: the runtime is still running
        // on this tree, so anything written between the two would be destroyed by a removal that the
        // emptiness proof licensed. `rmdir` refuses a non-empty directory itself, so a file that
        // arrives first keeps the session instead of being deleted.
        if (!(await fs.rmdir(cwd))) return { outcome: 'retained', reason: 'dirty' }
        await cleanupRegistrations()
        return { outcome: 'removed' }
      }
      const worktreeGit = this.runnerFor(agent.id, cwd).withEnv(workspaceGitLocalEnv())
      // Fetched review refs mark this root's worktree as a daemon-owned review snapshot: every
      // delivery re-fetches the exact revision and resets every tracked file (`reset --hard`), so
      // dirty state and local commits alike are disposable by construction and retaining on them
      // protects nothing. Probed lazily — only when a protection would otherwise keep the worktree —
      // and at most once; a probe failure conservatively reads as "not a snapshot".
      let snapshot: boolean | undefined
      // `show-ref` on the head ref rather than `for-each-ref` over the root, for the reason {@link removeSessionClones} gives: the sandbox admits the one and not the other.
      const isReviewSnapshot = async () =>
        (snapshot ??=
          (
            await rootGit()
              .raw(['show-ref', '--verify', reviewHeadRefFor(id)])
              .catch(() => '')
          ).trim() !== '')
      if ((await worktreeGit.raw(['status', '--porcelain'])).trim() !== '' && !(await isReviewSnapshot())) {
        return { outcome: 'retained', reason: 'dirty' }
      }
      // The generated branch this worktree checks out, read BEFORE the removal that
      // unregisters it. Empty for a worktree created before session branches existed.
      const branch = (await worktreeGit.raw(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim()
      // A session branch tracks nothing, so there is no upstream to compare against:
      // a commit is "unique" when no remote ref (and no fetched review ref of this
      // worktree) can reach it.
      const unique = (
        await worktreeGit.raw([
          'rev-list',
          '--count',
          'HEAD',
          '--not',
          '--remotes',
          `--glob=refs/agentconnect/reviews/${id}`
        ])
      ).trim()
      if (unique !== '0' && !(await isReviewSnapshot())) return { outcome: 'retained', reason: 'unique-commits' }
      // Read before the removal: once Git has dropped this worktree's admin dir, it can no longer say where that was.
      const adminDir = await worktreeAdminDir(fs, cwd)
      // --force only for a probed snapshot, whose dirt was judged disposable above. Otherwise none:
      // if the tree went dirty between the check and here, Git refuses and the failure keeps the session.
      await rootGit()
        .raw(['worktree', 'remove', ...(snapshot ? ['--force'] : []), cwd])
        .catch(async (err: unknown) => {
          // Git unregisters a worktree it judged removable even when a read-only skill bundle stops the delete, so finish that delete.
          if (adminDir === undefined || (await fs.stat(adminDir)) !== 'missing') throw err
          await fs.rmTree(cwd)
        })
      await cleanupRegistrations()
      // Only a branch this daemon generated for a session worktree, and only when dropping it can
      // drop no work: either every commit on it was proven reachable from a remote, or the worktree
      // was a review snapshot whose commits the next delivery's reset would discard anyway.
      // Best-effort: a surviving ref is clutter, not a reason to report a removed worktree as retained.
      if (isSessionBranch(branch)) {
        await rootGit()
          .raw(['branch', '-D', branch])
          .catch(() => undefined)
      }
      return { outcome: 'removed' }
    } catch (err) {
      return { outcome: 'failed', error: (err as Error).message }
    }
  }

  /** The path a caller may hold onto. Locally that is the canonical one, since a symlinked ancestor
   *  would otherwise let two names for one directory disagree; on a pod there is no symlink to
   *  resolve from here, and the shim's own descent is what decides where the name lands. */
  canonicalWorkspacePath(agentId: string, path: string): string {
    // Asked of the PATH: one agent's session can stand in a filesystem this daemon cannot resolve names in (session-executors.md §7).
    // A VM's session disk holds names this host cannot resolve either; its shim's descent decides, as a pod's does.
    if (sessionDiskHolding(path) !== undefined) return path
    return this.sandboxMountFor(agentId, { path }) === undefined ? realpathSync(path) : path
  }

  exactObjectId(value: string, label: string): string {
    if (!GIT_OBJECT_ID.test(value)) throw new Error(`github review ${label} is not a Git object id`)
    return value.toLowerCase()
  }

  async revParse(agentId: string, cwd: string, ref: string): Promise<string> {
    return (
      await this.runnerFor(agentId, cwd)
        .withEnv(workspaceGitLocalEnv())
        .raw(['rev-parse', '--verify', `${ref}^{commit}`])
    ).trim()
  }

  /** `blobless` names the one class that needs it: Git the daemon runs to MATERIALIZE objects into a session's partial clone (§11), where resolving a fetched pack against objects the clone filtered out is a promisor fetch. The clone, the branch checkout and a review reset take it from {@link sessionCloneGitEnv}; this fetch is the fourth. Retirement never does — it reads a clone it must judge without a network target. */
  async fetchReviewRevisionIn(
    agentId: string,
    root: WorkspaceRoot,
    worktreeId: string,
    review: GithubReviewWorkspaceRevision,
    blobless = false
  ): Promise<{ base: string; head: string; checkout: string }> {
    const base = this.exactObjectId(review.baseSha, 'base SHA')
    const head = this.exactObjectId(review.headSha, 'head SHA')
    if (!Number.isSafeInteger(review.pullNumber) || review.pullNumber <= 0) {
      throw new Error('github review pull number is invalid')
    }
    const refRoot = `refs/agentconnect/reviews/${worktreeId}`
    const baseRef = `${refRoot}/base`
    const headRef = reviewHeadRefFor(worktreeId)
    const mergeRef = `${refRoot}/merge`
    if (root.githubApp) await preWarmGitCred(agentId, 'pull', additionalRepositoryOf(root))
    const pullTarget = workspaceGitRemoteTarget(root.cloneUrl, root.githubApp ? agentId : undefined, root.managed, {
      blobless
    })
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), REVIEW_FETCH_TIMEOUT_MS)
    try {
      // Without this a blobless clone's review fetch dies in `unpack-objects` ("could not fetch <oid>
      // from promisor remote"), and every review in a confined session degrades to revision-only.
      const fetchEnv = blobless ? { ...pullTarget.env, GIT_NO_LAZY_FETCH: '0' } : pullTarget.env
      // Unfiltered, the server sends the changed blobs as deltas against bases the clone filtered out, and Git lazily fetches those one at a time, one round trip per changed file, which is what pushed a large review past its timeout; filtered, the fetch is one round trip and the checkout batches the blobs.
      const fetchArgs = [
        'fetch',
        '--force',
        '--no-tags',
        '--no-recurse-submodules',
        ...(blobless ? [`--filter=${SESSION_CLONE_FILTER}`] : [])
      ]
      const git = this.runnerFor(agentId, root.path, abort.signal).withEnv(fetchEnv)
      await git.raw([
        ...fetchArgs,
        pullTarget.remote,
        `+${base}:${baseRef}`,
        `+refs/pull/${review.pullNumber}/head:${headRef}`
      ])
      if ((await this.revParse(agentId, root.path, baseRef)).toLowerCase() !== base) {
        throw new Error('github review base ref did not resolve to the requested SHA')
      }
      if ((await this.revParse(agentId, root.path, headRef)).toLowerCase() !== head) {
        throw new Error('github review head ref did not resolve to the requested SHA')
      }

      // A conflicted PR has no merge ref. Head remains an exact, reviewable
      // checkout; when GitHub does provide a merge ref, trust it only after proving
      // both parents are the exact base/head pair carried by the hook.
      await git.raw(['update-ref', '-d', mergeRef]).catch(() => undefined)
      try {
        await git.raw([...fetchArgs, pullTarget.remote, `+refs/pull/${review.pullNumber}/merge:${mergeRef}`])
        const merge = (await this.revParse(agentId, root.path, mergeRef)).toLowerCase()
        const expectedMerge = review.mergeCommitSha ? this.exactObjectId(review.mergeCommitSha, 'merge SHA') : undefined
        const parents = (
          await this.runnerFor(agentId, root.path)
            .withEnv(workspaceGitLocalEnv())
            .raw(['rev-list', '--parents', '-n', '1', mergeRef])
        )
          .trim()
          .toLowerCase()
          .split(/\s+/)
        if (
          (!expectedMerge || merge === expectedMerge) &&
          parents.length === 3 &&
          parents[1] === base &&
          parents[2] === head
        ) {
          return { base, head, checkout: merge }
        }
      } catch {
        // Exact head/base refs above are authoritative; merge is optional.
      }
      return { base, head, checkout: head }
    } finally {
      clearTimeout(timer)
    }
  }

  async prepareGithubRevisionOnlyWorkspace(
    agent: Agent,
    id: string,
    worktreesPath = this.worktreesPathFor(agent)
  ): Promise<string> {
    // The stand-in goes where the session's own directory is, which for a confined one is the parent named here.
    const fs = this.fsFor(agent.id, { path: worktreesPath })
    const root = await this.prepareSessionWorktreeRoot(agent, worktreesPath)
    const cwd = join(root, id)
    if ((await fs.stat(cwd)) === 'other') {
      throw new Error('github review workspace path must not be a symlink')
    }
    const staged = `${cwd}.review-${randomUUID()}`
    await fs.mkdir(staged, 0o700)
    try {
      await fs.rmTree(cwd)
      await fs.rename(staged, cwd)
    } catch (err) {
      await fs.rmTree(staged)
      throw err
    }
    return this.canonicalWorkspacePath(agent.id, cwd)
  }

  /** Where that stand-in goes on THIS session's tier (§11): the primary's slot inside the session's own directory when it is confined, else its worktree beside the primary. Never the other tier's parent, whose leftover is a directory no root can vouch for and which the cwd containment check then refuses. */
  private revisionOnlySessionTarget(agent: Agent, request: PrepareSessionWorkspaceRequest): [string, string] {
    if (this.confinedSessionTier(agent, request.sessionKey, request.confined)) {
      return [PRIMARY_CHECKOUT_DIR, this.sessionDir(agent, request.sessionKey)]
    }
    return [this.sessionWorktreeId(request.sessionKey), this.worktreesPathFor(agent)]
  }

  async addRootSessionWorktree(
    agentId: string,
    root: WorkspaceRoot,
    cwd: string,
    target: string,
    initiatedBy?: string
  ): Promise<void> {
    const git = () => this.runnerFor(agentId, root.path).withEnv(workspaceGitLocalEnv())
    const branch = await this.drawSessionBranch(git(), initiatedBy)
    // --no-track: the start point is a remote-tracking ref, so git's own `branch.autoSetupMerge`
    // would otherwise make `origin/<base>` this branch's upstream. That upstream is what the console's
    // push authorizes against — it would turn the push button into a remote-branch creator — and it
    // leaves a plain `git push` failing under push.default=simple on the name mismatch.
    await git().raw(['worktree', 'add', '-b', branch, '--no-track', cwd, target])
  }

  /** A session branch name no ref in the repository `git` runs in blocks — word pairs first, random bytes once the draws are spent; only a printed ref counts, since a miss exits 1 silently, which one runner resolves and the other throws. */
  private async drawSessionBranch(git: GitRunner, initiatedBy?: string): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const branch = sessionBranchName(initiatedBy, attempt >= SESSION_BRANCH_DRAWS)
      if (attempt >= SESSION_BRANCH_DRAWS) return branch
      const taken = await git
        .raw(['show-ref', ...blockingBranchRefs(branch)])
        .then((out) => out.trim() !== '')
        .catch(() => false)
      if (!taken) return branch
    }
  }

  async prepareSessionWorkspace(
    agent: Agent,
    request: PrepareSessionWorkspaceRequest,
    opts: PrepareWorkspaceOptions = {}
  ): Promise<string> {
    if (request.githubReviewRevisionOnly) {
      if (agent.workspace.mode !== 'git-repo' || request.isolation !== 'session' || request.review) {
        throw new Error('github revision-only workspace requires an isolated git-repo review session')
      }
      // The cwd becomes the primary's own empty directory; a surviving record of another root would refuse that fallback.
      await this.forgetSessionCwdRoots(
        agent,
        request.sessionKey,
        this.sessionCwdRecordDir(agent, request, request.confined === true)
      )
      return await this.prepareGithubRevisionOnlyWorkspace(agent, ...this.revisionOnlySessionTarget(agent, request))
    }
    // Reject unauthorized review roots before materializing anything that could obstruct revision-only fallback.
    const reviewRoot = this.reviewedSecondaryRoot(agent, request)
    // Resolve the durable reviewed cwd before shared shortcuts: scratch resumes can carry neither review nor isolation.
    const cwdRoot = reviewRoot ?? (await this.resumedReviewedRoot(agent, request))
    if (
      (request.isolation === 'session' || cwdRoot) &&
      this.confinedSessionTier(agent, request.sessionKey, request.confined)
    ) {
      await this.preparePrimaryRoot(agent, false)
      return this.prepareConfinedSession(agent, this.sandboxMountFor(agent.id), request, cwdRoot, opts)
    }
    const primary = await this.prepareWorkspaceRoots(agent, request.sessionKey)
    if (cwdRoot) return await this.prepareReviewedRootWorkspace(agent, cwdRoot, request, opts)
    const agentDir = agent.workspace.mode === 'git-repo' ? normalizeRepoSubdir(agent.workspace.agentDir) : undefined
    if (request.isolation === 'shared') {
      const cwd = agent.workspace.mode === 'git-repo' ? this.resolveAcpCwd(primary, agentDir) : primary
      await this.prepareOnDemandCloneDir(agent, request.sessionKey)
      return this.withSkills(agent, cwd, opts)
    }

    // Scratch keeps its original cwd while its secondary roots receive per-session directories.
    const cwd = await this.prepareSessionRoots(
      agent,
      async () =>
        agent.workspace.mode === 'git-repo'
          ? await this.prepareRootSessionDirectory(agent, this.primaryRoot(agent), request)
          : primary,
      this.referenceRootsOf(agent, undefined, request.sessionKey),
      request
    )
    await this.prepareOnDemandCloneDir(agent, request.sessionKey)
    if (agent.workspace.mode === 'from-scratch') return this.withSkills(agent, cwd, opts)
    return this.withSkills(agent, this.resolveAcpCwd(cwd, agentDir), opts)
  }

  /** The post-clone skills step, which only a cwd on this daemon's disk has (an off-disk runtime gets its skills at launch); asked of the cwd's placement, not of the agent's mount, so a channel that dropped mid-preparation cannot turn "the pod owns this" into "write it here". */
  private async withLocalSkills(agent: Agent, acpCwd: string, opts: PrepareWorkspaceOptions): Promise<string> {
    return this.offDisk({ agentId: agent.id, path: acpCwd }) ? acpCwd : await this.withSkills(agent, acpCwd, opts)
  }

  /** The ACP cwd inside one prepared root: validated against this disk locally, composed lexically on
   *  a pod — where the same join `clusterWorkspaceCwd` makes is what the shim's descent re-checks. */
  private resolveRootAcpCwd(agentId: string, root: string, agentDir: string | undefined): string {
    // Asked of the ROOT's placement: a session on an executor stands in that machine's coordinates, not this one's.
    if (this.sandboxMountFor(agentId, { path: root }) === undefined && sessionDiskHolding(root) === undefined) {
      return this.resolveAcpCwd(root, agentDir)
    }
    return agentDir === undefined ? root : join(root, ...agentDir.split('/'))
  }

  // A reviewed secondary owns the cwd at its exact revision, including submodules normally withheld from references.
  private async prepareReviewedRootWorkspace(
    agent: Agent,
    root: SecondaryWorkspaceRoot,
    request: PrepareSessionWorkspaceRequest,
    opts: PrepareWorkspaceOptions
  ): Promise<string> {
    // Reuse prepared roots; materialize a withheld submodule or a row not checked out only when its own review needs it.
    const prepared =
      this.sessionSecondaryRoots(agent, undefined, request.sessionKey).find(
        (entry) => repoKey(entry.subtreeName) === repoKey(root.subtreeName)
      ) ?? (await this.prepareSecondaryRoot(agent, root))
    if (!prepared) {
      throw new Error(`github review checkout of ${root.repoFullName} is unavailable to agent "${agent.id}"`)
    }
    const cwd = await this.prepareSessionRoots(
      agent,
      () => this.prepareRootSessionDirectory(agent, prepared, request),
      this.referenceRootsOf(agent, prepared.subtreeName, request.sessionKey),
      request
    )
    await this.prepareOnDemandCloneDir(agent, request.sessionKey, prepared.subtreeName)
    // Install skills in the reviewed root itself; agentDir belongs only to the primary root.
    const acpCwd = await this.withLocalSkills(agent, this.resolveRootAcpCwd(agent.id, cwd, undefined), opts)
    // Attested LAST, because the attestation says a session was placed here: a preparation that
    // failed a post-step must leave the caller's revision-only fallback a primary cwd it can use,
    // while a later preparation of a placed session — in a fresh process, carrying no review —
    // resolves this same working directory.
    await this.recordSessionCwdRoot(
      agent.id,
      dirname(prepared.path),
      this.sessionWorktreeId(request.sessionKey),
      prepared.repoFullName
    )
    return acpCwd
  }

  /** Drop this session's cwd record: the one in its own directory (`own`, on the confined tier), and any beside the agent's subtrees. */
  private async forgetSessionCwdRoots(agent: Agent, sessionKey: string, own: string | undefined): Promise<void> {
    if (own !== undefined) await this.fsFor(agent.id, { sessionKey }).rmTree(sessionCwdRecordIn(own))
    await this.forgetLegacySessionCwdRoots(agent, this.sessionWorktreeId(sessionKey))
  }

  /** Drop every root's record, beside the agent's subtree, that it holds one session's working directory. */
  private async forgetLegacySessionCwdRoots(agent: Agent, sessionWorktreeId: string): Promise<void> {
    for (const entry of await this.secondarySubtreesFor(agent)) {
      await this.recordSessionCwdRoot(agent.id, entry.subtree, sessionWorktreeId)
    }
  }

  /** The authorized root a session already stands in, from its record — the one read that migrates a confined session's record into its own directory, reaching the agent's volume for that alone. */
  private async resumedReviewedRoot(
    agent: Agent,
    request: PrepareSessionWorkspaceRequest,
    reach?: AgentVolumeReach
  ): Promise<SecondaryWorkspaceRoot | undefined> {
    const recorded = await this.recordedSessionCwdSubtree(agent, request, {
      confined: request.confined === true,
      reach
    })
    if (recorded === undefined) return undefined
    const key = repoKey(recorded)
    const row = this.secondaryRootsFor(agent).find((entry) => repoKey(entry.subtreeName) === key)
    if (row) return row
    const own = this.sessionCwdRecordDir(agent, request, request.confined === true)
    return await this.attestedGrantReviewRoot(agent, request.sessionKey, recorded, own)
  }

  /** The roots that ride along this session, with the label their per-root failure is reported under. */
  private referenceRootsOf(
    agent: Agent,
    cwdSubtreeName?: string,
    sessionKey?: string
  ): { root: WorkspaceRoot; label: string }[] {
    return [
      ...(cwdSubtreeName !== undefined && agent.workspace.mode === 'git-repo'
        ? [{ root: this.primaryRoot(agent), label: 'the workspace repository' }]
        : []),
      ...this.sessionSecondaryRoots(agent, cwdSubtreeName, sessionKey).map((root) => ({
        root,
        label: `additional repository ${root.repoFullName}`
      }))
    ]
  }

  // Prepare at most two independent roots at once; reference failures remain local to that root.
  private async prepareSessionRoots(
    agent: Agent,
    prepareCwd: () => Promise<string>,
    roots: readonly { root: WorkspaceRoot; label: string }[],
    request: PrepareSessionWorkspaceRequest
  ): Promise<string> {
    const rootRequest: PrepareSessionWorkspaceRequest = {
      sessionKey: request.sessionKey,
      isolation: 'session',
      ...(request.initiatedBy !== undefined ? { initiatedBy: request.initiatedBy } : {}),
      ...(request.confined ? { confined: true } : {})
    }
    let cwd = ''
    const preparations = [
      async () => {
        cwd = await prepareCwd()
      },
      ...roots.map(({ root, label }) => async () => {
        try {
          await this.prepareRootSessionDirectory(agent, root, rootRequest)
        } catch (err) {
          workspaceLog.warn(`workspace: ${label} has no session worktree for agent "${agent.id}" (${formatErr(err)})`)
        }
      })
    ]
    const pending = preparations.values()
    const results = await Promise.allSettled(
      Array.from({ length: Math.min(2, preparations.length) }, async () => {
        for (const prepare of pending) await prepare()
      })
    )
    // Drain started work before a required-root failure releases the daemon's workspace mutation gate.
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
    return cwd
  }

  /** The stable per-session worktree of one root, checked out at the reviewed revision when there is one. */
  async prepareRootSessionWorktree(
    agent: Agent,
    root: WorkspaceRoot,
    request: PrepareSessionWorkspaceRequest
  ): Promise<string> {
    const fs = this.fsFor(agent.id)
    const id = this.sessionWorktreeId(request.sessionKey)
    const worktreesRoot = await this.prepareWorktreesRoot(agent, root.worktreesPath)
    const cwd = join(worktreesRoot, id)
    if ((await fs.stat(cwd)) === 'other') {
      throw new Error('session worktree path must not be a symlink')
    }
    const review = request.review ? await this.fetchReviewRevisionIn(agent.id, root, id, request.review) : undefined
    const target = review?.checkout ?? `refs/remotes/origin/${root.branch}`
    let attached = (await fs.stat(join(cwd, '.git'))) !== 'missing'
    if (attached) {
      try {
        await this.revParse(agent.id, cwd, 'HEAD')
      } catch (err) {
        // A Git that never ran says nothing about the worktree, which must not be discarded for it.
        if (err instanceof GitTransportError) throw err
        attached = false
        await fs.rmTree(cwd)
      }
    }
    if (!attached) {
      await fs.rmTree(cwd)
      await this.runnerFor(agent.id, root.path).withEnv(workspaceGitLocalEnv()).raw(['worktree', 'prune'])
      await this.addRootSessionWorktree(agent.id, root, cwd, target, request.initiatedBy)
    } else if (review) {
      // Tracked files alone follow the revision; untracked and ignored files (node_modules, a cargo target, build output) are the session's own intermediates and stay, so a re-review does not rebuild them.
      await this.runnerFor(agent.id, cwd).withEnv(workspaceGitLocalEnv()).raw(['reset', '--hard', target])
    }
    if (review && (await this.revParse(agent.id, cwd, 'HEAD')).toLowerCase() !== review.checkout) {
      throw new Error('github review worktree HEAD does not match the verified revision')
    }
    return cwd
  }

  /** One root's per-session directory on the ONE tier this session is served on (§11) — its record on disk, else the request's. */
  private async prepareRootSessionDirectory(
    agent: Agent,
    root: WorkspaceRoot,
    request: PrepareSessionWorkspaceRequest
  ): Promise<string> {
    // Locally the disk decides — a session that has a directory keeps it; on a pool the request does, and the worktree branch below serves only a session prepared before this tier.
    if (this.confinedSessionTier(agent, request.sessionKey, request.confined)) {
      return (await this.prepareRootSessionClone(agent, root, request)).path
    }
    return await this.prepareRootSessionWorktree(agent, root, request)
  }

  // The stable per-session CLONE of one root (§11) on its own generated branch at the root's tip — or at the reviewed revision, fetched into the clone itself and verified exactly as a worktree's is; its `.git` is the session's own, so nothing it writes touches the primary.
  private async prepareRootSessionClone(
    agent: Agent,
    root: WorkspaceRoot,
    request: PrepareSessionWorkspaceRequest,
    discover?: (read: () => Promise<Set<string>>) => Promise<void>,
    reach: AgentVolumeReach = reachInPlace
  ): Promise<{ path: string; branch: string }> {
    // By the SESSION, not the agent: its clones may live on a machine that holds nothing else of it (session-executors.md §7).
    const fs = this.fsFor(agent.id, { sessionKey: request.sessionKey })
    const id = this.sessionWorktreeId(request.sessionKey)
    const sessionDir = this.sessionDir(agent, request.sessionKey)
    if ((await fs.stat(sessionDir)) === 'other') throw new Error('session directory must not be a symlink')
    await fs.mkdir(sessionDir, 0o700)
    const canonicalSessionDir = await this.validateSessionDir(agent, sessionDir, request.sessionKey)
    const cwd = sessionRootCloneIn(canonicalSessionDir, root.subtreeName)
    if ((await fs.stat(cwd)) === 'other') throw new Error('session clone path must not be a symlink')
    // A clone's `.git` is a directory; a link file there is a worktree, which is never this tier's.
    let attached = (await fs.stat(join(cwd, '.git'))) === 'dir'
    if (attached) {
      try {
        await this.revParse(agent.id, cwd, 'HEAD')
      } catch (err) {
        // A Git that never ran says nothing about the clone, which must not be discarded for it.
        if (err instanceof GitTransportError) throw err
        attached = false
      }
    }
    // A secondary root's clone answers for itself (k8s-daemon-pool.md §4 decision 1): the remote's default at clone time, attested inside the clone.
    const secondary = asSecondaryRoot(root)
    let taken = root
    if (!attached) {
      await fs.rmTree(cwd)
      await fs.mkdir(dirname(cwd), 0o700)
      // Only the primary's clone, and only where both it and the session are on this disk, has a checkout to derive from.
      const derivable = !secondary && this.sessionDerive !== undefined && this.onThisDisk(agent, request.sessionKey)
      for (let attempt = 1; ; attempt++) {
        const staged = `${cwd}.clone-${randomUUID()}`
        let fallback: SessionDeriveFallback | undefined
        try {
          // Asked from the clone's parent, so the remote is reached from the machine, and over the credential route, the clone uses.
          if (secondary) {
            taken = { ...root, branch: await this.resolveRemoteDefaultBranch(agent.id, secondary, dirname(cwd)) }
          }
          // Staged beside the session leaves, where no session's runtime can write, and moved in only when whole; a derivation that started and failed fails the session, as a clone does.
          if (derivable) {
            fallback = await timeStartupStep('derive', () =>
              this.deriveSessionRootAt(agent, root, staged, dirname(canonicalSessionDir))
            )
          }
          const derived = derivable && fallback === undefined
          const writeBack = derived ? () => undefined : await this.cloneSessionRootAt(agent, taken, staged)
          await this.prepareSessionCloneCheckout(agent.id, taken, staged, request, false, discover, derived)
          if (derivable) {
            await fs.writeFile(
              sessionCloneSourceIn(staged),
              sessionCloneSourceText({
                version: 1,
                source: derived ? 'derived' : 'remote',
                ...(fallback !== undefined ? { fallback } : {})
              }),
              { mode: 0o600 }
            )
          }
          if (secondary) {
            await fs.writeFile(
              sessionRootAttestationIn(staged),
              secondaryMaterializationText({ ...secondary, branch: taken.branch }),
              { mode: 0o600 }
            )
          }
          // Publish only after checkout and attestation succeed, so a clone is never resumed unready or unattributed.
          await fs.rename(staged, cwd)
          // Only once the clone sits at its final path, since the bundle is cut in the pod from there.
          writeBack(cwd)
          break
        } catch (err) {
          await fs.rmTree(staged)
          // A sandbox channel renews on a timer and takes the Git running over it along; nothing is published yet, so start over once on the new one.
          if (attempt === 1 && (err instanceof GitTransportError || err instanceof ShimChannelLostError)) {
            workspaceLog.warn(
              `workspace: session clone of ${root.cloneUrl} lost its sandbox channel, starting over (${formatErr(err)})`
            )
            await fs.rmTree(cwd)
            taken = root
            continue
          }
          // A session directory that ended up holding nothing says nothing about the session: reclaim it.
          await fs.rmdir(canonicalSessionDir).catch(() => false)
          throw new Error(`session clone of ${root.cloneUrl} failed: ${formatErr(err)}`, { cause: err })
        }
      }
    } else {
      // Before anything touches the clone, so one that attests another repository is left as it is.
      if (secondary) {
        taken = { ...root, branch: (await this.attestedSessionRoot(agent, secondary, cwd, fs, reach)).branch }
      }
      if (taken.githubApp) {
        // A resumed clone gets the canonical origin and a live helper pin.
        await this.convergeOriginInPlaceFor(agent.id, taken, cwd)
        await writeRepoHelperConfig(this.runnerFor(agent.id, cwd), taken.managed).catch(() => undefined)
      }
      await this.prepareSessionCloneCheckout(agent.id, taken, cwd, request, true, discover)
    }
    // Reclaim only an empty legacy worktree stub; never remove a session's work.
    if (root.worktreesPath) await fs.rmdir(join(root.worktreesPath, id)).catch(() => false)
    return { path: cwd, branch: taken.branch }
  }

  /** What a resumed secondary clone attests about itself; one cloned before clones carried it takes the agent's marker once, reaching the agent's volume for that read alone, and anything not attesting this repository is refused. */
  private async attestedSessionRoot(
    agent: Agent,
    root: SecondaryWorkspaceRoot,
    clone: string,
    fs: WorkspaceFs,
    reach: AgentVolumeReach
  ): Promise<SecondaryMaterialization> {
    let recorded = await this.sessionRootAttestation(fs, clone)
    if (recorded === undefined) {
      recorded = await reach(() => this.agentRootMaterialization(agent, root))
      if (recorded !== undefined && attestsRoot(recorded, root)) {
        await fs.writeFile(sessionRootAttestationIn(clone), secondaryMaterializationText(recorded), { mode: 0o600 })
      }
    }
    if (recorded === undefined || !attestsRoot(recorded, root)) {
      throw new Error(
        `the session clone of ${root.repoFullName} does not attest ${root.provider} repository id ${root.repoId} — leaving it untouched`
      )
    }
    return recorded
  }

  /** A session clone's own attestation, bounded and regular files only: the session's runtime can write its `.git`. */
  private async sessionRootAttestation(fs: WorkspaceFs, clone: string): Promise<SecondaryMaterialization | undefined> {
    const read = await fs.readFileBytes(sessionRootAttestationIn(clone), MAX_SECONDARY_MATERIALIZATION_BYTES)
    return read !== undefined && 'bytes' in read
      ? parseSecondaryMaterialization(read.bytes.toString('utf8'))
      : undefined
  }

  /** The attestation beside the agent's own checkout of one root, in the agent's coordinates. */
  private async agentRootMaterialization(
    agent: Agent,
    root: SecondaryWorkspaceRoot
  ): Promise<SecondaryMaterialization | undefined> {
    const key = repoKey(root.subtreeName)
    const reference = this.secondaryRootsFor(agent).find((entry) => repoKey(entry.subtreeName) === key)
    if (reference === undefined) return undefined
    return await readSecondaryMaterialization(this.fsFor(agent.id), dirname(reference.path))
  }

  // A fresh clone checks out its final target once; a resumed ordinary session keeps its work.
  private async prepareSessionCloneCheckout(
    agentId: string,
    root: WorkspaceRoot,
    cwd: string,
    request: PrepareSessionWorkspaceRequest,
    attached: boolean,
    discover?: (read: () => Promise<Set<string>>) => Promise<void>,
    derived = false
  ): Promise<void> {
    const id = this.sessionWorktreeId(request.sessionKey)
    // Into the clone, never the primary: the refs, and the exact-HEAD proof, are this session's alone.
    const review = request.review
      ? await this.fetchReviewRevisionIn(agentId, { ...root, path: cwd, worktreesPath: '' }, id, request.review, true)
      : undefined
    const target = review?.checkout ?? `refs/remotes/origin/${root.branch}`
    await discover?.(() =>
      timeStartupStep('submodules', () =>
        attached && !review
          ? this.submoduleReposOf(agentId, cwd)
          : this.submoduleReposAtRevision(agentId, root, cwd, target)
      )
    )
    if (!attached) {
      await this.checkoutSessionBranch(agentId, root, cwd, target, request.initiatedBy, derived)
    } else if (review) {
      // Tracked files alone follow the revision, as on the worktree tier: the session keeps its untracked and ignored intermediates across deliveries.
      await this.runnerFor(agentId, cwd)
        .withEnv(this.sessionCloneGitEnv(agentId, root, cwd))
        .raw(['reset', '--hard', target])
    }
    if (review && (await this.revParse(agentId, cwd, 'HEAD')).toLowerCase() !== review.checkout) {
      throw new Error('github review clone HEAD does not match the verified revision')
    }
  }

  // Inspect the selected tree before checkout, fetching only the declaration blob when a partial clone needs it.
  private async submoduleReposAtRevision(
    agentId: string,
    root: WorkspaceRoot,
    cwd: string,
    revision: string
  ): Promise<Set<string>> {
    const git = this.runnerFor(agentId, cwd).withEnv(this.sessionCloneGitEnv(agentId, root, cwd))
    const oid = (await git.raw(['rev-parse', '--revs-only', `${revision}:.gitmodules`])).trim()
    if (!oid) return new Set()
    const { out, overflow } = await git.readBounded(
      ['config', '--blob', oid, '--no-includes', '--null', '--list'],
      MAX_GITMODULES_BYTES
    )
    const repos = new Set<string>()
    if (!overflow) {
      for (const entry of out.toString('utf8').split('\0')) {
        const separator = entry.indexOf('\n')
        if (!/^submodule\..+\.url$/i.test(entry.slice(0, separator))) continue
        const repo = githubSubmoduleRepo(entry.slice(separator + 1))
        if (repo) repos.add(repo)
      }
    }
    return repos
  }

  /** Whether the agent's primary checkout and this session's directory are both on this daemon's own disk. */
  private onThisDisk(agent: Agent, sessionKey: string): boolean {
    const held = confinedSessionDirIn(this.agentRootFor(agent), sessionKey)
    return (
      // A session directory held on its VM's disk is nothing this host can assemble a clone into.
      !(held !== undefined && sessionDiskOf(held)) &&
      !this.offDisk({ agentId: agent.id }) &&
      !this.offDisk({ agentId: agent.id, sessionKey }) &&
      this.sandboxMountFor(agent.id) === undefined &&
      this.sandboxMountFor(agent.id, { sessionKey }) === undefined
    )
  }

  // Derive the session's clone of the primary root from the primary checkout by reflink (§11 "Deriving the clone locally") and leave it at `staged` as a fresh `--no-checkout` clone would be, its tree already seeded. Returns why it does not apply here; once it has started, a failure throws.
  private async deriveSessionRootAt(
    agent: Agent,
    root: WorkspaceRoot,
    staged: string,
    scratchParent: string
  ): Promise<SessionDeriveFallback | undefined> {
    const agentId = agent.id
    const sourceGit = join(root.path, '.git')
    const local = (cwd: string) => this.runnerFor(agentId, cwd).withEnv(workspaceGitLocalEnv())
    let reflink: Reflinker
    try {
      await assertDerivableGitDir(sourceGit)
      // A fresh repository is SHA-1; a checkout in another object format has no objects it can hold.
      if ((await local(root.path).raw(['rev-parse', '--show-object-format'])).trim() !== 'sha1') {
        throw new SessionDeriveUnavailable('primary-unsuitable', 'primary checkout is not a SHA-1 repository')
      }
      reflink = await this.reflinkerBetween(sourceGit, scratchParent)
    } catch (err) {
      if (!(err instanceof SessionDeriveUnavailable)) throw err
      // The standing state of a host, not an event: said once per session at debug, and recorded in the clone.
      workspaceLog.debug(
        `workspace: session clone for agent "${agentId}" is cloned from the remote, not derived (${err.reason}: ${err.message})`
      )
      return err.reason
    }
    const scratch = join(scratchParent, `${DERIVE_SCRATCH_PREFIX}${randomUUID()}`)
    try {
      await this.sweepDeriveLeftovers(scratchParent)
      const tracking = `refs/remotes/origin/${root.branch}`
      await local(root.path).raw(['check-ref-format', '--branch', root.branch])
      await mkdir(scratch, { mode: 0o700 })
      const git = local(scratch)
      await git.raw(['init', '--quiet'])
      const { seed, objects } = await this.deriveSources.run(sourceGit, async () => {
        // The fetch returns only after any gc it set off, so nothing of this daemon's repacks under the copy.
        await this.fetchForDerive(agentId, root, root.path, tracking, false)
        const tip = await this.revParse(agentId, root.path, tracking)
        return { seed: tip, objects: await reflinkObjectStore(sourceGit, join(scratch, '.git'), reflink) }
      })
      for (const [key, value] of [
        // What `clone --filter` writes: a partial clone is a version-1 repository whose origin is a promisor.
        ['core.repositoryformatversion', '1'],
        ['remote.origin.url', root.cloneUrl],
        ['remote.origin.fetch', `+refs/heads/${root.branch}:${tracking}`],
        ['remote.origin.promisor', 'true'],
        ['remote.origin.partialclonefilter', SESSION_CLONE_FILTER],
        [`branch.${root.branch}.remote`, 'origin'],
        [`branch.${root.branch}.merge`, `refs/heads/${root.branch}`]
      ] as const) {
        await git.raw(['config', key, value])
      }
      try {
        // The check after the copy: every commit of the branch is here, read with lazy fetching off. Something else changing the checkout's objects mid-copy is what fails it.
        await git.raw(['update-ref', tracking, seed])
        await git.raw(['rev-list', '--quiet', tracking])
      } catch (err) {
        throw new Error('the objects copied from the primary checkout do not hold its remote branch', { cause: err })
      }
      // The remote, not the checkout, says where the session starts and which tags it has; with the history already here this transfers next to nothing.
      await this.fetchForDerive(agentId, root, scratch, tracking, true)
      const tip = await this.revParse(agentId, scratch, tracking)
      // A clone follows a tag only into the history it fetched; the copy may also hold a history the remote has since rewritten.
      const tags = async (...filter: string[]) =>
        (await git.raw(['tag', '--list', ...filter])).split('\n').filter((name) => name !== '')
      const reached = new Set(await tags('--merged', tracking))
      const strays = (await tags()).filter((name) => !reached.has(name))
      for (let start = 0; start < strays.length; start += 200) {
        await git.raw(['tag', '-d', '--', ...strays.slice(start, start + 200)])
      }
      await git.raw(['update-ref', `refs/heads/${root.branch}`, tip])
      await git.raw(['symbolic-ref', 'HEAD', `refs/heads/${root.branch}`])
      // `clone` records the remote's default branch when it is the one cloned; the checkout's own record of that is the only local witness.
      const remoteHead = await local(root.path)
        .raw(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])
        .then(
          (ref) => ref.trim(),
          () => ''
        )
      if (remoteHead === tracking) await git.raw(['symbolic-ref', 'refs/remotes/origin/HEAD', tracking])
      if (root.githubApp) await writeRepoHelperConfig(this.runnerFor(agentId, scratch), root.managed)
      await git.raw(['read-tree', tip])
      const tracked = (await git.raw(['ls-files', '-z'])).split('\0').filter((path) => path !== '')
      // The checkout's files stand in for the tree's only where they hash to it: the refresh decides per file, and the checkout's reset rewrites the rest.
      const files = await reflinkTrackedFiles(root.path, scratch, tracked, reflink)
      await git.raw(['update-index', '-q', '--refresh']).catch(() => undefined)
      await rename(scratch, staged)
      workspaceLog.info(
        `workspace: session clone for agent "${agentId}" derived from its primary checkout by reflink (${objects} object files, ${files} of ${tracked.length} tracked files)`
      )
      return undefined
    } catch (err) {
      await rm(scratch, { recursive: true, force: true }).catch(() => undefined)
      throw new Error(`deriving it from the primary checkout failed: ${formatErr(err)}`, { cause: err })
    }
  }

  // Whether this disk can share extents is a fact of the daemon's host, not of a session: asked once per pair of filesystems for the daemon's life, said once in the log, and only read after that. An error that is not an answer (a full disk) is not kept.
  private async reflinkerBetween(sourceGitDir: string, targetDir: string): Promise<Reflinker> {
    const [source, target] = await Promise.all([stat(sourceGitDir), stat(targetDir)])
    const key = `${source.dev}\u0000${target.dev}`
    let probed = this.reflinkProbes.get(key)
    if (!probed) {
      probed = this.sessionDerive!(sourceGitDir, targetDir).then(
        (reflink) => {
          workspaceLog.info(`workspace: confined session clones under ${targetDir} are derived by reflink`)
          return reflink
        },
        (err: unknown) => {
          if (!(err instanceof SessionDeriveUnavailable)) {
            this.reflinkProbes.delete(key)
            throw err
          }
          workspaceLog.info(
            `workspace: confined session clones under ${targetDir} are cloned from the remote (${err.message})`
          )
          return err
        }
      )
      this.reflinkProbes.set(key, probed)
    }
    const answer = await probed
    if (answer instanceof SessionDeriveUnavailable) throw answer
    return answer
  }

  /** Fetch the root's branch from its authorized remote into `tracking` of the repository at `cwd`: the primary checkout with any gc it sets off run to the end, or — `sessionClone` — a session's partial clone, filtered and with tags followed. */
  private async fetchForDerive(
    agentId: string,
    root: WorkspaceRoot,
    cwd: string,
    tracking: string,
    sessionClone: boolean
  ): Promise<void> {
    if (root.githubApp) await preWarmGitCred(agentId, 'pull', additionalRepositoryOf(root))
    const target = workspaceGitRemoteTarget(root.cloneUrl, root.githubApp ? agentId : undefined, root.managed, {
      blobless: sessionClone
    })
    const env = sessionClone
      ? { ...target.env, GIT_NO_LAZY_FETCH: '0' }
      : { ...target.env, ...mergeGitConfigEnv(target.env, FOREGROUND_GC_ENV) }
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), DERIVE_FETCH_TIMEOUT_MS)
    try {
      await this.runnerFor(agentId, cwd, abort.signal)
        .withEnv(env)
        .raw([
          'fetch',
          '--no-recurse-submodules',
          ...(sessionClone ? ['--no-auto-maintenance', `--filter=${SESSION_CLONE_FILTER}`] : ['--no-tags']),
          target.remote,
          `+refs/heads/${root.branch}:${tracking}`
        ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Remove derivation staging directories a dead process left beside the session leaves. */
  private async sweepDeriveLeftovers(parent: string): Promise<void> {
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(DERIVE_SCRATCH_PREFIX)) continue
      const path = join(parent, entry.name)
      const age = await stat(path).then(
        (found) => Date.now() - found.mtimeMs,
        () => 0
      )
      if (age > DERIVE_LEFTOVER_STALE_MS) await rm(path, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  // A blobless partial clone of one root for a session (§11) — whole history, file contents on demand — straight from the remote through the daemon's credential path like a primary's first clone: never a hardlink of the primary (a session with write on its own `.git` could reach the shared inodes), never `--shared`; a remote that refuses the filter answers with a full clone, and a clone that fails fails the session.
  // Returns the write-back to schedule once the clone is published at its final path.
  private async cloneSessionRootAt(
    agent: Agent,
    root: WorkspaceRoot,
    cwd: string
  ): Promise<(checkout: string) => void> {
    const agentId = agent.id
    if (root.githubApp) {
      await timeStartupStep('credential', () => preWarmGitCred(agentId, 'clone', additionalRepositoryOf(root)))
    }
    // Run in the target's parent, which names the pod that owns it: a runner with no cwd is the agent pod's.
    const git = this.runnerFor(agentId, dirname(cwd)).withEnv(this.sessionCloneGitEnv(agentId, root, cwd))
    let plan: WorkspaceCachePlan = {}
    // Planning runs inside the clone phase: a credentialed plan's resolveRef round trip is part of the clone's wait.
    const read = await withStartupPhase('clone', async () => {
      plan = await timeStartupStep('cache-plan', () => this.planBundle(agent, root, 'blobless', cwd))
      return this.cloneWithCache(agentId, plan, cwd, (extra) =>
        timeStartupStep('clone', () =>
          git.clone(root.cloneUrl, cwd, [
            ...extra,
            `--filter=${SESSION_CLONE_FILTER}`,
            '--no-checkout',
            '--branch',
            root.branch,
            '--single-branch'
          ])
        )
      )
    })
    if (root.githubApp) {
      await timeStartupStep('git-config', () => writeRepoHelperConfig(this.runnerFor(agentId, cwd), root.managed))
    }
    return (checkout) => this.scheduleWriteBack(agentId, checkout, plan, read, root.githubApp)
  }

  /** The env for daemon-run Git that materializes a session clone's tree (the clone, the branch checkout, a review reset): a blobless clone fetches file contents on demand from the promisor remote, which the usual `GIT_NO_LAZY_FETCH=1` refuses, so these permit it and carry the credential channel; everything local keeps `workspaceGitLocalEnv`. */
  // The cwd travels with it: a session's clone may run in a filesystem this agent's other sessions do not share (session-executors.md §5).
  private sessionCloneGitEnv(agentId: string, root: WorkspaceRoot, cwd?: string): Record<string, string> {
    const base = root.githubApp
      ? { ...workspaceGitEnvBase(root.cloneUrl), ...cloneGitEnv(agentId, root.cloneUrl, root.managed, cwd) }
      : { ...workspaceGitEnvBase(root.cloneUrl), GIT_TERMINAL_PROMPT: '0' }
    return { ...base, GIT_NO_LAZY_FETCH: '0' }
  }

  /** Put the clone on its own generated branch at `target` — the draw {@link addRootSessionWorktree} makes, `--no-track` for the same reason. */
  private async checkoutSessionBranch(
    agentId: string,
    root: WorkspaceRoot,
    cwd: string,
    target: string,
    initiatedBy?: string,
    derived = false
  ): Promise<void> {
    // Three admitted subcommands rather than `checkout -b`, which the sandbox refuses by design: create the branch, point HEAD at it, then materialize the tree HEAD now names.
    const git = this.runnerFor(agentId, cwd).withEnv(this.sessionCloneGitEnv(agentId, root, cwd))
    await timeStartupStep('branch', async () => {
      const branch = await this.drawSessionBranch(
        this.runnerFor(agentId, cwd).withEnv(workspaceGitLocalEnv()),
        initiatedBy
      )
      await git.raw(['branch', '--no-track', branch, target])
      await git.raw(['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
    })
    // The materialization is what may lazily fetch, so it runs under the clone env like the review reset below.
    await timeStartupStep('checkout', async () => {
      // A derived clone's files were indexed on the host; where the runtime's Git sees other stat data (a VM's mount), `status` re-records it first, or the reset would rewrite every file and unshare it.
      if (derived) await git.readBounded(['status', '--porcelain', '--untracked-files=no'], 1024).catch(() => undefined)
      await git.raw(['reset', '--hard'])
    })
  }

  clusterWorkspaceCwd(agent: Agent, runtimeRoot: string | undefined, request?: ClusterSessionScope): string {
    const root = this.clusterSessionRootAt(agent, runtimeRoot, request)
    if (agent.workspace.mode === 'from-scratch') return root
    // The configured working subdirectory is applied LEXICALLY here: validating it means resolving
    // symlinks and stat-ing, which only means something in the filesystem that holds it — so the shim
    // does that when it refuses a cwd outside its own root.
    const agentDir = normalizeRepoSubdir(agent.workspace.agentDir)
    return agentDir === undefined ? root : join(root, ...agentDir.split('/'))
  }

  /** The checkout root a cluster session stands in: its own clone on its own pod when the session is
   *  isolated (§11), the agent pod's checkout when every session shares it. */
  private clusterSessionRootAt(agent: Agent, runtimeRoot: string | undefined, request?: ClusterSessionScope): string {
    const mount = runtimeRoot ?? DEFAULT_SHIM_WORKSPACE_ROOT
    if (agent.workspace.mode !== 'git-repo' || request?.isolation !== 'session' || request.sessionKey === undefined) {
      return this.clusterWorkspaceCheckout(agent, mount)
    }
    return sessionRootCloneIn(sessionDirIn(mount, sessionKeyDirName(request.sessionKey)))
  }

  clusterWorkspaceCheckout(agent: Agent, runtimeRoot: string | undefined): string {
    const root = runtimeRoot ?? DEFAULT_SHIM_WORKSPACE_ROOT
    return agent.workspace.mode === 'from-scratch' ? root : join(root, SANDBOX_CHECKOUT_DIR)
  }

  consoleWorkspaceRoot(
    agent: Agent,
    local: string | undefined,
    runtimeRoot: string | undefined,
    request?: ClusterSessionScope,
    repoScope?: string
  ): string | undefined {
    if (local === undefined || !this.offDisk({ agentId: agent.id, sessionKey: request?.sessionKey })) return local
    // A secondary root's location already came from the mount-aware roots, so it needs no translation.
    if (repoScope !== undefined) return local
    // A session's clone is on its own placement's mount, as `sessionDir` composes it — an executor's root is not the pool's `/agent`.
    const sessionKey = request?.sessionKey
    const mount =
      sessionKey === undefined ? runtimeRoot : (this.sandboxMountFor(agent.id, { sessionKey }) ?? runtimeRoot)
    return this.clusterSessionRootAt(agent, mount, request)
  }

  async prepareClusterWorkspace(
    agent: Agent,
    runtimeRoot: string | undefined,
    request?: PrepareSessionWorkspaceRequest,
    reach: AgentVolumeReach = reachInPlace
  ): Promise<string> {
    const root = runtimeRoot ?? DEFAULT_SHIM_WORKSPACE_ROOT
    // A pool member is always the confined tier (§11): an isolated session prepares on its own pod, whether or not the request says so.
    const confined =
      request?.confined || request?.isolation === 'session' ? { ...request!, confined: true as const } : undefined
    if (!confined) {
      await this.prepareClusterCheckout(agent, root, undefined)
      return await this.prepareClusterSessionCwd(agent, root, request)
    }
    // A due conversion is the one thing a confined preparation does on the agent pod, and it goes first, since it belongs to whichever preparation lands first after the edit; the member-local markers say whether one is due, so the pod is reached only then.
    if (this.clusterConversionDue(agent, this.readMaterialization(agent), this.materializationKey(agent))) {
      await reach(() => this.prepareClusterCheckout(agent, root, confined))
    }
    return await this.prepareClusterConfinedSession(agent, root, confined, reach)
  }

  /** A session placed on an executor (session-executors.md §7): the confined half alone, because the agent's primary checkout stays on its holder and that machine's environment holds only this session's clones. */
  async prepareExecutorWorkspace(
    agent: Agent,
    mount: string | undefined,
    request: PrepareSessionWorkspaceRequest
  ): Promise<string> {
    return await this.prepareClusterConfinedSession(agent, mount ?? DEFAULT_SHIM_WORKSPACE_ROOT, {
      ...request,
      confined: true
    })
  }

  // The agent pod's half: run a due conversion, clone or converge the primary checkout, and prove the marker; the cwd is the caller's.
  private async prepareClusterCheckout(
    agent: Agent,
    root: string,
    confined: PrepareSessionWorkspaceRequest | undefined
  ): Promise<void> {
    const checkout = join(root, SANDBOX_CHECKOUT_DIR)
    const targetMarker = this.materializationKey(agent)
    const stored = this.readMaterialization(agent)
    // The acknowledged edit's replacement, executed here because this is the only code that reaches
    // the volume. Emptying the checkout IS the replacement: a git-repo target then clones below, and a
    // from-scratch one is simply the absence of it. Fail-closed — a clear that did not happen would
    // otherwise leave the previous repository's tree serving as the new workspace.
    //
    // The marker is dropped FIRST, and that order is the whole safety property. Everything from the
    // clear to the proof can fail — the clone, its helper pin, the marker write itself — and a marker
    // left describing the emptied workspace would tell the CP's rollback that nothing changed, so it
    // would repoint the rejected tree and ACK an agent running the wrong repository. Unproven instead:
    // whichever definition arrives next re-materializes the volume before anything runs on it.
    const conversionDue = this.clusterConversionDue(agent, stored, targetMarker)
    // An isolated session's own preparation comes here for the conversion and nothing else (§11): its clones are taken from the remotes, so cloning the primary for it would be a repository no session reads.
    if (confined && !conversionDue) return
    if (conversionDue) {
      this.forgetWorkspaceMaterialization(agent)
      await this.requireEmptiedSandboxPath(agent.id, checkout)
      await this.retireClusterSessionDirectories(agent, confined)
    }

    if (agent.workspace.mode === 'from-scratch') {
      // Provable by construction: the checkout is gone, so the volume holds exactly the scratch
      // workspace the configuration asks for. Recording it is what ends the conversion.
      if (conversionDue) this.recordMaterializationBestEffort(agent)
      return
    }
    // Validated at the execution boundary, exactly as the local path does: a hand-edited agent.json
    // must not turn daemon-managed git into a local-path or remote-helper launcher.
    const repository = this.gitRepoOf(agent)
    const githubApp = this.usesManagedCredential(agent)

    // Whether the volume can be PROVEN to hold what the marker would claim. A fresh clone can, by
    // construction (`--branch` at clone time). An existing one has to be interrogated.
    let volumeMatchesConfig = false
    // A conversion just emptied the checkout, so nothing the old marker attested survives it.
    const repositoryAttested = !conversionDue && this.markerAttestsRepository(stored, targetMarker)
    if (!(await this.clusterCheckoutExists(agent.id, checkout))) {
      await this.cloneRepoInSandbox(agent, root, repository)
      volumeMatchesConfig = true
    } else {
      // A resumed volume carries the PREVIOUS launch's checkout, so the same two things the local
      // path does to one: follow a repository rename onto the canonical URL (and refuse an origin
      // that is not a trusted GitHub remote, which is fail-closed), and re-pin the helper line in
      // `.git/config`, whose agent id goes stale when an agent is recreated over a surviving volume.
      await this.convergeOriginInPlace(agent, checkout)
      if (githubApp) {
        await writeRepoHelperConfig(this.runnerFor(agent.id, checkout), this.managedScopeOf(agent)).catch(
          () => undefined
        )
      }
    }

    let pulled = false
    if (agent.workspace.pullOnNewSession) {
      if (githubApp) await preWarmGitCred(agent.id, 'pull').catch(() => undefined)
      const abort = new AbortController()
      const timer = setTimeout(() => abort.abort(), PULL_TIMEOUT_MS)
      try {
        const pullTarget = workspaceGitRemoteTarget(
          repository,
          githubApp ? agent.id : undefined,
          this.managedScopeOf(agent)
        )
        const git = this.runnerFor(agent.id, checkout, abort.signal).withEnv({
          ...workspaceGitLocalEnv(),
          ...pullTarget.env
        })
        await syncWorkspaceRef(git, pullTarget.remote, agent.workspace.gitBranch)
        pulled = true
      } catch {
        // offline / timed out / refused: proceed with the checkout on the volume, the same degradation the local path accepts.
      } finally {
        clearTimeout(timer)
      }
    }
    // The marker records what the VOLUME holds, and this is the only place that knows — but ONLY when
    // that can be proven, because a marker that overstates is worse than one that lags.
    //
    // The case that made this precise: a volume on branch A, a configuration that now says branch B.
    // `syncWorkspaceRef` switches to B, but a refused sync (an edit it would rewrite, a local commit the
    // remote lacks) is swallowed as ordinary offline degradation and the volume stays on A. Recording B
    // there tells every later activation that nothing changed, and the agent runs the wrong branch
    // indefinitely — silently, which is the property that makes it expensive.
    //
    // Provable means: a fresh clone (its `--branch` decided HEAD), or an existing checkout whose HEAD
    // IS the configured branch AND whose tree is attributable to the configured repository — either
    // because a stored marker already attests it, or because a sync from it just succeeded. A rewritten
    // origin says nothing about the tree that was already there, and a branch name can match in both
    // repositories, so without one of those two the volume is simply unproven.
    //
    // Anything else leaves the marker alone, so a later activation still sees the change and refuses it
    // with a message naming what to do.
    if (!volumeMatchesConfig) {
      const head = await this.clusterCheckoutBranch(agent.id, checkout)
      volumeMatchesConfig = head === agent.workspace.gitBranch && (repositoryAttested || pulled)
    }
    if (volumeMatchesConfig) {
      this.recordMaterializationBestEffort(agent)
    } else {
      workspaceLog.warn(
        `workspace: the volume for agent "${agent.id}" does not provably hold ${repository} @ ` +
          `${agent.workspace.gitBranch} — leaving its materialization marker unchanged`
      )
    }
  }

  // The pool's `clearSessionWorktrees`, run where the conversion runs: every OTHER session pod is retired, its clone being of the old repository, and the session being prepared keeps its pod and has its directory emptied so it clones afresh.
  // Fail-closed like the checkout beside it: a retirement that raised leaves the marker unproven, so the next preparation retries it instead of running on stale clones.
  private async retireClusterSessionDirectories(
    agent: Agent,
    confined: PrepareSessionWorkspaceRequest | undefined
  ): Promise<void> {
    const ownLeaf = confined ? sessionKeyDirName(confined.sessionKey) : undefined
    await this.planeFor({ agentId: agent.id })?.discardSessions(agent.id, ownLeaf)
    if (confined) await this.requireEmptiedSandboxPath(agent.id, this.sessionDir(agent, confined.sessionKey))
  }

  // §11 on a pool: the session's clones live on ITS pod under `<mount>/sessions/<leaf>`, cloned from the remotes exactly as a confined self-hosted session's are; neither the agent pod's checkout nor its secondary roots are consulted, and `reach` is taken only to move over a record an older daemon left beside them for this session.
  private async prepareClusterConfinedSession(
    agent: Agent,
    mount: string,
    request: PrepareSessionWorkspaceRequest,
    reach: AgentVolumeReach = reachInPlace
  ): Promise<string> {
    if (request.githubReviewRevisionOnly) {
      if (agent.workspace.mode !== 'git-repo' || request.isolation !== 'session' || request.review) {
        throw new Error('github revision-only workspace requires an isolated git-repo review session')
      }
      const sessionDir = this.sessionDir(agent, request.sessionKey)
      // A record of another root would refuse this fallback; only a session that predates its own can have one beside the agent's subtree.
      if (await this.mayHoldLegacySessionCwd(agent, request.sessionKey, sessionDir)) {
        await reach(() => this.forgetLegacySessionCwdRoots(agent, this.sessionWorktreeId(request.sessionKey)))
      }
      await this.fsFor(agent.id, { sessionKey: request.sessionKey }).rmTree(sessionCwdRecordIn(sessionDir))
      // An empty daemon-owned cwd INSIDE the session directory, so the session's own pod answers for it, then recorded as the primary's.
      const cwd = await this.prepareGithubRevisionOnlyWorkspace(agent, PRIMARY_CHECKOUT_DIR, sessionDir)
      await this.writeSessionCwdRecord(agent, request.sessionKey, sessionDir, undefined)
      return cwd
    }
    const reviewRoot = this.reviewedSecondaryRoot(agent, request)
    const cwdRoot = reviewRoot ?? (await this.resumedReviewedRoot(agent, request, reach))
    return this.prepareConfinedSession(agent, mount, request, cwdRoot, {}, reach)
  }

  // Discover roots in order, overlapping each checkout with the next root's preparation, with at most two in flight.
  private async prepareConfinedSession(
    agent: Agent,
    mount: string | undefined,
    request: PrepareSessionWorkspaceRequest,
    cwdRoot: SecondaryWorkspaceRoot | undefined,
    opts: PrepareWorkspaceOptions,
    reach: AgentVolumeReach = reachInPlace
  ): Promise<string> {
    // The `always` rows and the session's selected repositories, plus the reviewed root the session stands in whatever its row says (decision 17), a grant-covered one placed here alone.
    const rooted = this.sessionRootsAt(agent, mount, request.sessionKey)
    const isCwd = (root: SecondaryWorkspaceRoot) => repoKey(root.subtreeName) === repoKey(cwdRoot?.subtreeName ?? '')
    const secondaries = [
      ...rooted.filter((root) => this.materializedFor(root, request.sessionKey) || isCwd(root)),
      ...(cwdRoot && !rooted.some(isCwd) ? this.rootsAt(agent, mount, [cwdRoot]) : [])
    ]
    // The agent's own roots, in its coordinates, only to name what `readyRoots` hands a shared reader; nothing here reads or writes them.
    const references = this.sessionRootsFor(agent, request.sessionKey)
    const referenceOf = (root: SecondaryWorkspaceRoot): SecondaryWorkspaceRoot =>
      references.find((entry) => repoKey(entry.subtreeName) === repoKey(root.subtreeName)) ?? root
    const plans = [
      ...(agent.workspace.mode === 'git-repo'
        ? [{ root: this.primaryRootAt(agent, mount), secondary: undefined, required: !cwdRoot }]
        : []),
      ...secondaries.map((root) => ({
        root,
        secondary: root,
        required: repoKey(root.subtreeName) === repoKey(cwdRoot?.subtreeName ?? '')
      }))
    ].sort((a, b) => Number(b.required) - Number(a.required))
    const referenceRequest = { ...request, review: undefined, reviewRepoFullName: undefined }
    const owners = new Map<string, Promise<boolean>[]>()
    const active = new Set<Promise<boolean>>()
    const ready = new Map<string, SecondaryWorkspaceRoot>()
    const failures: unknown[] = []
    let cwd = this.primaryCheckoutAt(agent, mount)
    for (const [index, plan] of plans.entries()) {
      if (!plan.required && plan.secondary) {
        // A failed parent cannot provide its submodule, so omit a root only after an owner succeeds.
        const parents = owners.get(repoKey(plan.secondary.repoFullName)) ?? []
        if ((await Promise.all(parents)).some(Boolean)) continue
      }
      if (active.size === 2) await Promise.race(active)
      let discovered!: () => void
      const discovery = new Promise<void>((resolve) => {
        discovered = resolve
      })
      const preparation = (async () => {
        // No worktree stub is reclaimed beside a secondary's subtree, nor off this disk beside the primary, where it would be on the agent pod: those are pre-§11 leftovers for retention's legacy half.
        const root =
          plan.secondary || mount !== undefined ? { ...(plan.secondary ?? plan.root), worktreesPath: '' } : plan.root
        const { path, branch } = await this.prepareRootSessionClone(
          agent,
          root,
          plan.required ? request : referenceRequest,
          async (read) => {
            if (index < plans.length - 1) {
              for (const repo of await read()) {
                const parents = owners.get(repo) ?? []
                parents.push(preparation)
                owners.set(repo, parents)
              }
            }
            discovered()
          },
          reach
        )
        if (plan.required) cwd = path
        if (plan.secondary) ready.set(plan.secondary.subtreeName, { ...referenceOf(plan.secondary), branch })
        return true
      })()
        .catch((err: unknown) => {
          if (plan.required) failures.push(err)
          else
            workspaceLog.warn(
              `workspace: reference repository ${plan.root.cloneUrl} is unavailable (${formatErr(err)})`
            )
          return false
        })
        .finally(() => {
          active.delete(preparation)
          discovered()
        })
      active.add(preparation)
      await discovery
    }
    await Promise.all(active)
    // A reviewed root the rows do not check out is this session's alone, never another's reference; so is a selected root (decision 19).
    this.readyRoots.set(
      agent.id,
      secondaries.filter((root) => this.materializedFor(root)).flatMap((root) => ready.get(root.subtreeName) ?? [])
    )
    const selection = this.sessionSelections.get(request.sessionKey)
    if (selection) {
      selection.ready = secondaries
        .filter((root) => !this.materializedFor(root) && this.materializedFor(root, request.sessionKey))
        .flatMap((root) => ready.get(root.subtreeName) ?? [])
    }
    if (failures.length) throw failures[0]
    const agentDir =
      !cwdRoot && agent.workspace.mode === 'git-repo' ? normalizeRepoSubdir(agent.workspace.agentDir) : undefined
    const acpCwd = await this.withLocalSkills(
      agent,
      agent.workspace.mode === 'from-scratch' && !cwdRoot ? cwd : this.resolveRootAcpCwd(agent.id, cwd, agentDir),
      opts
    )
    // Recorded last, in the session's own directory, which goes where the session runs; the primary too, so only a session prepared before this has none and asks the agent's subtree.
    const sessionDir = this.sessionDir(agent, request.sessionKey)
    const fs = this.fsFor(agent.id, { sessionKey: request.sessionKey })
    // A session that cloned nothing (a scratch primary, everything on demand) still owns the directory its on-demand clones land in.
    if (!cwdRoot && this.hasOnDemandFor(agent)) {
      if ((await fs.stat(sessionDir)) === 'missing') {
        await fs.mkdir(sessionDir, 0o700).catch((err: unknown) => {
          workspaceLog.warn(
            `workspace: agent "${agent.id}" has no session directory for on-demand clones (${formatErr(err)})`
          )
        })
      }
    }
    if (cwdRoot || (await fs.stat(sessionDir)) === 'dir') {
      await this.writeSessionCwdRecord(agent, request.sessionKey, sessionDir, cwdRoot?.subtreeName)
      // On-demand clones land where a checked-out root's would (decision 20), so they go with the directory.
      await this.prepareOnDemandCloneDir(agent, request.sessionKey, cwdRoot?.subtreeName, sessionDir)
    }
    return acpCwd
  }

  // The agent pod's cwd for a SHARED session, once its checkout is ready: the checkout itself, or a reviewed secondary root's exact worktree (decision 5); an isolated session never reaches here — it prepares on its own pod (§11).

  private async prepareClusterSessionCwd(
    agent: Agent,
    mount: string,
    request?: PrepareSessionWorkspaceRequest
  ): Promise<string> {
    if (request?.githubReviewRevisionOnly) {
      if (agent.workspace.mode !== 'git-repo' || request.isolation !== 'session' || request.review) {
        throw new Error('github revision-only workspace requires an isolated git-repo review session')
      }
      const id = this.sessionWorktreeId(request.sessionKey)
      // The cwd becomes the primary's own empty directory; a surviving record of another root would refuse that fallback.
      await this.forgetLegacySessionCwdRoots(agent, id)
      return await this.prepareGithubRevisionOnlyWorkspace(agent, id, this.worktreesPathAt(agent, mount))
    }
    // Resolved before anything is materialized, as locally: a review naming a repository this agent
    // has no root for leaves no worktree behind for the caller's revision-only fallback.
    const reviewRoot = request ? this.reviewedSecondaryRoot(agent, request) : undefined
    // The volume's own `always` roots and the session's selected ones, in the pod's coordinates: the pass `prepareWorkspace` makes locally, where a root that left the set stops being handed out (decision 12).
    await this.prepareSecondaryRoots(agent, request?.sessionKey)
    const cwdRoot = reviewRoot ?? (request ? await this.resumedReviewedRoot(agent, request) : undefined)
    if (cwdRoot && request) return await this.prepareReviewedRootWorkspace(agent, cwdRoot, request, {})
    if (request) await this.prepareOnDemandCloneDir(agent, request.sessionKey)
    return this.clusterWorkspaceCwd(agent, mount, request)
  }

  recordMaterializationBestEffort(agent: Agent): void {
    try {
      this.recordWorkspaceMaterialization(agent)
      this.writePendingConversion(agent, undefined)
    } catch (err) {
      workspaceLog.warn(
        `workspace: could not record the materialization marker for agent "${agent.id}" (${(err as Error).message})`
      )
    }
  }

  async clusterCheckoutExists(agentId: string, checkout: string): Promise<boolean> {
    try {
      await this.runnerFor(agentId, checkout).withEnv(workspaceGitLocalEnv()).raw(['rev-parse', '--git-dir'])
      return true
    } catch (err) {
      // Only git's own answer means "clone it": an unreached pod still holds the checkout the clone's cleanup would empty.
      if (err instanceof GitTransportError || err instanceof WorkspaceViolationError) throw err
      return false
    }
  }

  async cloneRepoInSandbox(agent: Agent, root: string, repository: string): Promise<void> {
    const checkout = join(root, SANDBOX_CHECKOUT_DIR)
    // Single-flight like the local clone. Per-agent workspace preparation is already serialized by the
    // daemon's own queue, so this is the belt to that braces: two clones into one volume would be a
    // half-written checkout, and the cost of preventing it is a map lookup.
    //
    // The key is captured ONCE and reused for get/set/delete. `cloneKey` is deliberately
    // state-dependent — it includes the agent id only while a sandbox runner is attached — so a clone
    // that fails BECAUSE the channel dropped would otherwise compute a different key on the way out,
    // delete nothing, and leave its own rejection cached under the old one. Every retry after
    // reattachment would then re-await that dead promise until the daemon restarted.
    const key = this.cloneKey(agent.id, checkout)
    const inflight = this.cloneInFlight.get(key)
    if (inflight) return await withStartupPhase('clone', () => inflight)
    const started = this.cloneInSandbox(agent, root, repository, checkout).finally(() => {
      this.cloneInFlight.delete(key)
    })
    this.cloneInFlight.set(key, started)
    return await started
  }

  async cloneInSandbox(agent: Agent, root: string, repository: string, checkout: string): Promise<void> {
    const githubApp = this.usesManagedCredential(agent)
    if (githubApp) await preWarmGitCred(agent.id, 'clone')
    const env = githubApp
      ? { ...workspaceGitEnvBase(repository), ...cloneGitEnv(agent.id, repository, this.managedScopeOf(agent)) }
      : { ...workspaceGitEnvBase(repository), GIT_TERMINAL_PROMPT: '0' }
    let plan: WorkspaceCachePlan = {}
    let read: SourceCacheWriteRequest['read']
    try {
      read = await withStartupPhase('clone', async () =>
        this.cloneWithCache(
          agent.id,
          (plan = await this.planBundle(
            agent,
            { cloneUrl: repository, branch: agent.workspace.gitBranch },
            'full',
            checkout
          )),
          checkout,
          (extra) =>
            this.runnerFor(agent.id, root)
              .withEnv(env)
              .clone(repository, SANDBOX_CHECKOUT_DIR, [
                ...extra,
                '--branch',
                agent.workspace.gitBranch,
                '--single-branch'
              ])
        )
      )
    } catch (err) {
      // Git refuses to clone into a non-empty directory, so a partial checkout is emptied by the pod.
      await this.clearSandboxPath(agent.id, checkout)
      throw err
    }
    if (githubApp) {
      await writeRepoHelperConfig(this.runnerFor(agent.id, checkout), this.managedScopeOf(agent))
    }
    this.scheduleWriteBack(agent.id, checkout, plan, read, githubApp)
  }

  resolvePreparedWorkspaceCwd(agent: Agent): string {
    const agentDir = agent.workspace.mode === 'git-repo' ? normalizeRepoSubdir(agent.workspace.agentDir) : undefined
    return this.resolveAcpCwd(agent.workspace.path, agentDir)
  }

  async additionalWorkspaceDirectories(
    agent: Agent,
    cwd: string,
    request?: Pick<PrepareSessionWorkspaceRequest, 'sessionKey' | 'isolation' | 'reviewRepoFullName'>
  ): Promise<string[]> {
    const widened = await this.widenedCwdRoot(agent, cwd, request)
    const roots = await this.sessionAdditionalRoots(agent, request)
    // Last, and only when there is something to clone into it, so an agent whose rows are all `always` is handed what it always was.
    const onDemand = await this.sessionOnDemandClones(agent, request)
    return [
      ...(widened === undefined ? [] : [widened]),
      ...roots.map((root) => root.path),
      ...(onDemand ? [onDemand.path] : [])
    ]
  }

  /**
   * The checkout root an `agentDir` cwd is widened back to, so repo-wide tools reach `.git` and its
   * siblings — undefined when the cwd already IS that root, or when a review made a secondary root
   * the working directory (decision 5), which has no `agentDir` of its own.
   */
  private async widenedCwdRoot(agent: Agent, cwd: string, request?: SessionRootScope): Promise<string | undefined> {
    if (this.offDisk({ agentId: agent.id, path: cwd }) || sessionDiskHolding(cwd) !== undefined) {
      if (agent.workspace.mode !== 'git-repo') return undefined
      if ((await this.sessionCwdSubtreeName(agent, request)) !== undefined) return undefined
      // `cwd` is in the POD's coordinates, which this daemon cannot `realpathSync` — the path exists
      // on no filesystem it can see, so the check below throws on the workspace it was handed. Undo
      // the lexical join `clusterWorkspaceCwd` made instead; the shim re-checks containment itself.
      const agentDir = normalizeRepoSubdir(agent.workspace.agentDir)
      if (agentDir === undefined) return undefined
      return agentDir.split('/').reduce((path) => dirname(path), cwd)
    }
    // Containment is proven against the root this session actually stands in — the primary, or the
    // secondary a review made the working directory. Widening is the primary's alone.
    const cwdRoot = await this.sessionCwdRootPath(agent, request)
    if (cwdRoot === undefined) return undefined
    const root = realpathSync(cwdRoot)
    const canonicalCwd = realpathSync(cwd)
    if (escapesRoot(root, canonicalCwd)) {
      throw new Error(`prepared workspace cwd "${cwd}" resolves outside its checkout root`)
    }
    if (root === canonicalCwd) return undefined
    return (await this.sessionCwdSubtreeName(agent, request)) === undefined ? root : undefined
  }

  /** The directory this session's cwd must sit under: the reviewed secondary root's, else the primary's; undefined with neither. */
  private async sessionCwdRootPath(agent: Agent, request?: SessionRootScope): Promise<string | undefined> {
    const reviewed = await this.sessionCwdSubtreeName(agent, request)
    if (reviewed !== undefined) {
      const key = repoKey(reviewed)
      // A confined session's clone is its own, so a row or the grant covering it names its root; on the worktree tier only a subtree still on disk vouches, else the primary answers and the containment check refuses.
      const sessionKey = request?.sessionKey
      const sessionDir = sessionKey === undefined ? undefined : this.confinedSessionDir(agent, sessionKey)
      const roots = sessionDir !== undefined ? this.secondaryRootsFor(agent) : await this.secondarySubtreesFor(agent)
      const root =
        roots.find((entry) => repoKey(entry.subtreeName) === key) ??
        (sessionKey === undefined || sessionDir === undefined
          ? undefined
          : await this.attestedGrantReviewRoot(agent, sessionKey, reviewed, sessionDir))
      if (root) return await this.sessionRootPath(agent, root, request)
    }
    if (agent.workspace.mode !== 'git-repo') return undefined
    return await this.sessionRootPath(agent, this.primaryLocator(agent), request)
  }

  resolveAcpCwd(workspaceRoot: string, agentDir: string | undefined): string {
    const canonicalRoot = realpathSync(workspaceRoot)
    if (agentDir === undefined) return canonicalRoot

    let canonicalCandidate: string
    try {
      canonicalCandidate = realpathSync(join(workspaceRoot, ...agentDir.split('/')))
    } catch {
      throw new Error(`workspace working subdirectory "${agentDir}" does not exist`)
    }
    if (!statSync(canonicalCandidate).isDirectory()) {
      throw new Error(`workspace working subdirectory "${agentDir}" is not a directory`)
    }

    const rel = relative(canonicalRoot, canonicalCandidate)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new Error(`workspace working subdirectory "${agentDir}" resolves outside the repository`)
    }
    return canonicalCandidate
  }

  isWorkspaceEmpty(agent: Agent): boolean {
    const cwd = agent.workspace.path
    return !existsSync(cwd) || readdirSync(cwd).length === 0
  }

  cleanupStaleWorkspaceClones(agent: Agent): number {
    const cwd = agent.workspace.path
    const parent = dirname(cwd)
    if (!existsSync(parent)) return 0

    const prefix = `${basename(cwd)}.clone-`
    let removed = 0
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
      if (!STAGED_CLONE_ID.test(entry.name.slice(prefix.length))) continue
      rmSync(join(parent, entry.name), { recursive: true, force: true })
      removed += 1
    }
    return removed
  }

  private async renameWorkspaceDirectory(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(from, to)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code
        if (
          process.platform !== 'win32' ||
          code === undefined ||
          !WINDOWS_TRANSIENT_FS_ERRORS.has(code) ||
          attempt >= WINDOWS_DIRECTORY_RENAME_RETRIES
        ) {
          throw err
        }
        await delay(WINDOWS_DIRECTORY_RENAME_DELAY_MS)
      }
    }
  }

  private async publishStagedWorkspace(cwd: string, staged: string, requireEmpty: boolean): Promise<void> {
    const previous = existsSync(cwd) ? `${cwd}.old-${randomUUID()}` : undefined
    if (previous !== undefined) {
      await this.renameWorkspaceDirectory(cwd, previous)
      if (requireEmpty && readdirSync(previous).length !== 0) {
        await this.renameWorkspaceDirectory(previous, cwd)
        throw new Error('workspace changed while conversion was cloning; retry after making it empty')
      }
    }

    try {
      await this.renameWorkspaceDirectory(staged, cwd)
    } catch (err) {
      if (previous !== undefined && !existsSync(cwd)) {
        try {
          await this.renameWorkspaceDirectory(previous, cwd)
        } catch (restoreErr) {
          mkdirSync(cwd, { recursive: true })
          throw new AggregateError(
            [err, restoreErr],
            'workspace publication failed and the previous workspace could not be restored'
          )
        }
      }
      throw err
    }

    if (previous !== undefined) {
      try {
        removeTreeSync(previous, { maxRetries: 10, retryDelay: 100 })
      } catch (err) {
        workspaceLog.warn(`workspace: could not remove replaced directory "${previous}" (${formatErr(err)})`)
      }
    }
  }

  async prepareWorkspaceForActivation(
    agent: Agent,
    {
      allowExistingCheckout = true,
      reconcileMaterialization = false
    }: { allowExistingCheckout?: boolean; reconcileMaterialization?: boolean } = {}
  ): Promise<() => void> {
    const cwd = agent.workspace.path
    const previousMaterialization = reconcileMaterialization ? this.readMaterialization(agent) : undefined
    const targetMaterialization = this.materializationKey(agent)
    let replace =
      reconcileMaterialization && !this.sameMaterialization(agent, previousMaterialization, targetMaterialization)
    const restoreMarker = () => {
      if (reconcileMaterialization) this.restoreWorkspaceMaterialization(agent, previousMaterialization)
    }

    // An off-disk checkout cannot be replaced from here — the shim offers no staged clone, atomic rename or rollback, and this runs BEFORE the CP acknowledges the edit — so activation only records the intent for `prepareClusterWorkspace` to carry out, and leaves the marker alone: advancing it would attest a volume nothing has inspected.
    if (this.offDisk({ agentId: agent.id })) {
      // Set, never taken back — not by the else branch of this condition, and not by the rollback
      // below, which is why there is nothing to roll back. `ensureHostAsync` runs before the ACK, so
      // preparation may already be replacing the volume when this activation is rejected, and no
      // rollback reaches a pod's tree to undo it. Withdrawing the intent (or restoring the marker)
      // there would tell the CP's restored definition that nothing changed, and it would be ACKed onto
      // the rejected tree. Left standing, the pair says the volume is unattributable and whichever
      // definition arrives next re-materializes it — so recovery needs no rollback to run at all.
      // A stale intent costs nothing: a marker that proves the target ends the conversion.
      //
      // No previous marker means no proven volume to replace, so nothing is asked for — the pod either
      // has no checkout, which preparation clones, or has one that convergence fixes.
      if (reconcileMaterialization && replace && previousMaterialization !== undefined) {
        this.writePendingConversion(agent, targetMaterialization)
      }
      // The session pods are NOT retired here: this runs before the edit is acknowledged and a volume deletion has no rollback, so `prepareClusterWorkspace` retires them when the conversion runs — after the definition is authoritative, and only when the marker no longer proves it.
      return () => {}
    }
    mkdirSync(cwd, { recursive: true })

    if (agent.workspace.mode === 'from-scratch') {
      if (replace) {
        this.clearSessionWorktrees(agent)
        removeTreeSync(cwd)
        mkdirSync(cwd, { recursive: true })
      }
      if (reconcileMaterialization) this.recordWorkspaceMaterialization(agent)
      return () => {
        if (replace) {
          removeTreeSync(cwd)
          mkdirSync(cwd, { recursive: true })
        }
        restoreMarker()
      }
    }
    if (existsSync(join(cwd, '.git'))) {
      if (!replace) {
        if (!allowExistingCheckout) {
          throw new Error('workspace changed after its empty check; retry after making it empty')
        }
        try {
          await this.convergeWorkspaceOrigin(agent, cwd)
        } catch (err) {
          if (!(reconcileMaterialization && err instanceof UntrustedGithubWorkspaceOriginError)) throw err
          // A historical App-backed checkout from a non-GitHub origin cannot be
          // trusted merely by rewriting .git/config: replace its working tree
          // from the installation-authorized GitHub repository.
          replace = true
        }
        if (!replace) {
          this.resolveAcpCwd(cwd, normalizeRepoSubdir(agent.workspace.agentDir))
          if (reconcileMaterialization) this.recordWorkspaceMaterialization(agent)
          return restoreMarker
        }
      }
      // A different repo/branch is cloned below before the old checkout is
      // removed, so network/auth failures leave the current workspace intact.
    }
    if (!replace && !this.isWorkspaceEmpty(agent)) {
      throw new Error('workspace is not empty; remove or move its files before converting')
    }

    const staged = `${cwd}.clone-${randomUUID()}`
    mkdirSync(staged, { recursive: true })
    try {
      await this.cloneRepoAt(agent, staged)
      this.resolveAcpCwd(staged, normalizeRepoSubdir(agent.workspace.agentDir))
      if (replace) {
        this.clearSessionWorktrees(agent)
        await this.publishStagedWorkspace(cwd, staged, false)
        try {
          this.recordWorkspaceMaterialization(agent)
        } catch (err) {
          removeTreeSync(cwd)
          mkdirSync(cwd, { recursive: true })
          restoreMarker()
          throw err
        }
        return () => {
          removeTreeSync(cwd)
          mkdirSync(cwd, { recursive: true })
          restoreMarker()
        }
      }
      // The agent is gated, but an operator can still write directly on disk.
      // Re-check at the swap boundary and fail without touching either tree.
      if (!this.isWorkspaceEmpty(agent)) {
        throw new Error('workspace changed while conversion was cloning; retry after making it empty')
      }
      await this.publishStagedWorkspace(cwd, staged, true)
    } catch (err) {
      rmSync(staged, { recursive: true, force: true })
      throw err
    }

    if (reconcileMaterialization) this.recordWorkspaceMaterialization(agent)

    return () => {
      removeTreeSync(cwd)
      mkdirSync(cwd, { recursive: true })
      restoreMarker()
    }
  }

  // Primary only, deliberately: prefetch runs at reconcile, and decision 7 clones a secondary on the
  // first session that needs it rather than when its row appears.
  async prefetchWorkspace(agent: Agent): Promise<void> {
    if (agent.workspace.mode !== 'git-repo') return
    // Validate at the execution boundary: building the root is what re-authorizes the clone URL.
    const root = this.primaryRoot(agent)
    if (existsSync(join(root.path, '.git'))) {
      await this.convergeWorkspaceOrigin(agent, root.path)
      return
    }
    mkdirSync(root.path, { recursive: true })
    await this.cloneRootAt(agent.id, root, root.path)
  }

  async cloneRepoAt(agent: Agent, cwd: string): Promise<void> {
    // Validate again at the execution boundary: a hand-edited/legacy agent.json
    // must not turn daemon-managed git into a local-path or remote-helper launcher.
    return this.cloneRootAt(agent.id, this.primaryRoot(agent), cwd)
  }

  async cloneRootAt(agentId: string, root: WorkspaceRoot, cwd: string): Promise<void> {
    const key = this.cloneKey(agentId, cwd)
    const inflight = this.cloneInFlight.get(key)
    if (inflight) return withStartupPhase('clone', () => inflight)

    const { cloneUrl, branch, githubApp, managed } = root

    const p = (async () => {
      // github-app: credentials ride the env-injected helper (no repo config yet); SPREAD over process.env — withEnv REPLACES the child env.
      if (githubApp) await preWarmGitCred(agentId, 'clone', additionalRepositoryOf(root))
      const git = githubApp
        ? this.runnerFor(agentId).withEnv({
            ...workspaceGitEnvBase(cloneUrl),
            ...cloneGitEnv(agentId, cloneUrl, managed)
          })
        : this.runnerFor(agentId).withEnv({ ...workspaceGitEnvBase(cloneUrl), GIT_TERMINAL_PROMPT: '0' })
      try {
        await withStartupPhase('clone', () => git.clone(cloneUrl, cwd, ['--branch', branch, '--single-branch']))
      } catch (e) {
        // A failed clone leaves a half-written dir whose stray `.git` would make
        // every later attempt think the checkout exists — clean before rethrowing.
        await this.fsFor(agentId).rmTree(join(cwd, '.git'))
        throw e
      }
      // Pin the repo-local helper so AGENT-run git in this checkout authenticates
      // through the daemon too — the "no credentials on the machine, but the agent
      // can still push" half of the design.
      if (githubApp) {
        await writeRepoHelperConfig(this.runnerFor(agentId, cwd), managed)
      }
    })().finally(() => {
      this.cloneInFlight.delete(key)
    })
    this.cloneInFlight.set(key, p)
    return p
  }
}

/** A local files directory (or one of its areas) by its canonical path, every component below the anchor a real directory, made first when `create`; throws on a link or anything else in the way. */
export function realSessionFilesPath(location: SessionFilesLocation, area?: SessionFileArea, create = false): string {
  let path = realpathSync(location.anchor)
  for (const segment of area === undefined ? location.segments : [...location.segments, area]) {
    path = join(path, segment)
    if (create) {
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
    }
    if (!isRealDir(path))
      throw new WorkspaceViolationError(`session files path "${path}" is not a directory`, 'path-escape')
  }
  return path
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** Whether `path` sits outside `root`, on paths both already expressed in the same coordinates. */
function escapesRoot(root: string, path: string): boolean {
  const rel = relative(root, path)
  return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)
}

/** The identity two `owner/repo` names are compared by: case-insensitive and blind to a `.git` suffix. */
function repoKey(repoFullName: string): string {
  return repoFullName
    .trim()
    .replace(/\.git$/i, '')
    .toLowerCase()
}

/** Where the prompt tells the agent to clone one repository, as a key: its top group and its own name, case-insensitive. */
function cloneTargetKey(repoFullName: string): string {
  const segments = repoKey(repoFullName).split('/')
  return `${segments[0]}/${segments.at(-1)}`
}

/** `ref: refs/heads/<name>\tHEAD` from `ls-remote --symref`; undefined when HEAD names no branch. */
export function parseSymrefDefaultBranch(out: string): string | undefined {
  for (const line of out.split('\n')) {
    const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/.exec(line.trim())
    const branch = match?.[1]
    // A leading dash would reach `clone --branch` as an option, and git's own refname rules bar the rest.
    if (branch && !branch.startsWith('-')) return branch
  }
  return undefined
}

/** The admin dir a worktree's `.git` file names, resolved against the worktree; undefined when that file is unreadable. */
async function worktreeAdminDir(fs: WorkspaceFs, worktree: string): Promise<string | undefined> {
  const read = await fs.readFileBytes(join(worktree, '.git'), MAX_SESSION_CWD_RECORD_BYTES)
  if (read === undefined || !('bytes' in read)) return undefined
  const gitdir = /^gitdir: (.+)$/m.exec(read.bytes.toString('utf8'))?.[1]?.trim()
  if (!gitdir) return undefined
  return isAbsolute(gitdir) ? gitdir : join(worktree, gitdir)
}

/** A secondary root's attestation; `repos/` is runtime-writable, so a link, a pipe or an oversized file reads as none. */
async function readSecondaryMaterialization(
  fs: WorkspaceFs,
  subtree: string
): Promise<SecondaryMaterialization | undefined> {
  const read = await fs.readFileBytes(
    join(subtree, SECONDARY_MATERIALIZATION_FILE),
    MAX_SECONDARY_MATERIALIZATION_BYTES
  )
  return read !== undefined && 'bytes' in read ? parseSecondaryMaterialization(read.bytes.toString('utf8')) : undefined
}

/** A secondary root's attestation as the seam read it; undefined for unparseable or partial. */
function parseSecondaryMaterialization(text: string): SecondaryMaterialization | undefined {
  try {
    const value = JSON.parse(text) as Partial<SecondaryMaterialization>
    if (typeof value.repoId !== 'string' || !value.repoId) return undefined
    if (typeof value.branch !== 'string' || !value.branch) return undefined
    if (typeof value.repoFullName !== 'string' || !value.repoFullName) return undefined
    if (value.provider !== undefined && !isCodeHostProvider(value.provider)) return undefined
    return {
      provider: value.provider ?? 'github',
      repoId: value.repoId,
      repoFullName: value.repoFullName,
      branch: value.branch
    }
  } catch {
    return undefined
  }
}

/** A secondary root's attestation as written — beside the agent's checkout, or inside a session's clone. */
function secondaryMaterializationText({ provider, repoId, repoFullName, branch }: SecondaryMaterialization): string {
  return JSON.stringify({ provider, repoId, repoFullName, branch }, null, 2) + '\n'
}

/** The subtree a session's cwd record names, or undefined for anything but exactly two legal path segments. */
function parseSessionCwdRecord(text: string): string | undefined {
  try {
    const { subtreeName } = JSON.parse(text) as { subtreeName?: unknown }
    if (typeof subtreeName !== 'string') return undefined
    const segments = subtreeName.split('/')
    return segments.length === 2 && segments.every((segment) => isRepoSegment(segment)) ? subtreeName : undefined
  } catch {
    return undefined
  }
}

/** The identity a root is compared to an attestation, a row or a selection by: the numeric id under the host that issued it. */
function repoIdentity(entry: { provider: string; repoId: string }): string {
  return `${entry.provider}:${entry.repoId}`
}

/** Whether an attestation names exactly this root's repository. */
function attestsRoot(recorded: SecondaryMaterialization, root: SecondaryWorkspaceRoot): boolean {
  return repoIdentity(recorded) === repoIdentity(root)
}

/** The root as a secondary one — every identity field its attestation names is set — or undefined for the primary. */
function asSecondaryRoot(root: WorkspaceRoot): SecondaryWorkspaceRoot | undefined {
  const { repoFullName, subtreeName, provider, repoId } = root
  return repoFullName !== undefined && subtreeName !== undefined && provider !== undefined && repoId !== undefined
    ? { ...root, repoFullName, subtreeName, provider, repoId }
    : undefined
}

/** The additional repository a root is, whose own credential its git asks for; undefined for the primary, which warms the workspace's. */
function additionalRepositoryOf({ repoFullName, provider, repoId }: WorkspaceRoot): GitCredRepository | undefined {
  return repoFullName !== undefined && provider !== undefined && repoId !== undefined
    ? { repoFullName, provider, repoId }
    : undefined
}

class UntrustedGithubWorkspaceOriginError extends Error {
  constructor(options?: ErrorOptions) {
    super('workspace origin is not a trusted GitHub remote', options)
    this.name = 'UntrustedGithubWorkspaceOriginError'
  }
}

// Every git operation here routes through this: a direct gitFor still passes locally and then runs
// a cluster agent's git on the wrong filesystem.

/** Empty a path belonging to a cluster agent. A daemon with no clearer registered has no sandbox to
 *  reach, so there is nothing to empty — the local path never calls this. */

/** Empty a cluster path the caller cannot proceed without. A conversion that kept the old checkout
 *  would clone into a non-empty directory, or converge the new origin onto the previous tree. */

/**
 * The console git seam's runner: the agent's own, or — only when workspaces are not in sandboxes at
 * all — this daemon's. `undefined` means "on a sandbox volume, with no channel to reach it".
 *
 * Replaces the previous `workspaceGitRunnerFor`, whose local fallback applied in sandbox mode too.
 * ONE resolution, and that is the point rather than a detail: answering the reachability question
 * separately and resolving afterwards is check-then-use, and a routine detach between the two (the
 * shim re-dials at half the credential TTL) yields a local runner pointed at a path in the POD's
 * coordinates — so a read reports an empty workspace and a write mutates whatever is at that path on
 * this disk. The fallback is therefore not merely unhelpful in sandbox mode, it is refused, so no
 * caller can reintroduce it by ordering its own checks differently.
 */

/**
 * Whether a stored marker already attests that the volume's tree came from the configured
 * REPOSITORY.
 *
 * Durable on purpose. The obvious proxy — "did convergence just rewrite the origin?" — is per call,
 * while `remote set-url` persists: a second attempt after a failed pull finds the origin already
 * correct, concludes nothing was rewritten, and would record a marker for a repository no pull has
 * ever reached. Only something written down survives that, and the marker is the thing written down.
 *
 * Branch is deliberately not compared here; HEAD answers that directly. Absent or unparseable counts
 * as no attestation, so a pull has to prove it.
 */

/**
 * Which branch the pod's checkout is actually on.
 *
 * A refused `syncWorkspaceRef` leaves the volume on whatever branch it held, so this is the only
 * thing that can tell a volume holding the requested branch from one that merely fetched it. Empty
 * when it cannot be established, which counts as "cannot prove it".
 */

/**
 * The convergence itself, for a checkout the caller has already established exists.
 *
 * Split out because establishing that is where the two filesystems differ: locally it is a file
 * test, and for a pod it is a question asked over the channel. What follows is identical, and has to
 * be — this is where a repository rename is followed and where an untrusted origin is refused.
 */

/**
 * That an edit asked this agent's POD volume to be replaced, and which workspace it asked for.
 *
 * A cluster conversion cannot happen where every other one does. The tree is in the pod, the shim
 * offers no rename and no rollback, and activation runs before the edit is even acknowledged — so
 * activation records the intent here and the pod's own preparation carries it out, inside a bound
 * sandbox, where a failed clone is retried like any other. It is deliberately NOT the marker: the
 * marker says what the volume HOLDS, and this says the volume is due to stop holding it.
 *
 * It also separates a conversion from a repository RENAME, which reaches this daemon as the same
 * changed URL but asks for the opposite treatment — repoint the checkout, never replace it. Only a
 * `reconcileWorkspace` activation writes this file, and a rename does not carry one.
 *
 * Its PRESENCE is what gates the replacement; the key it records is for diagnosis. A conversion
 * that cannot be attributed to a workspace is still a conversion — the volume is unattributable
 * from the moment its checkout is emptied until preparation proves the new one.
 */

/**
 * Whether the pod still has to replace its checkout: a replacement was asked for, and the marker
 * does not prove the volume already holds what this preparation is for.
 *
 * Deliberately not "the intent names THIS workspace". A conversion that emptied the checkout and
 * then failed — a clone that threw, its helper pin, even the marker write — leaves a volume no
 * marker can describe, and the definition that arrives next is as likely to be the CP's rollback as
 * a retry of the edit. Either one has to re-materialize, so presence is the gate and the marker is
 * the release: it is written only when preparation proved the volume, which is also when the intent
 * is cleared. That makes a leftover intent inert rather than a repeated wipe.
 */

/** Snapshot the currently-live workspace definition before a cold detach. */

/** Converge the durable identity and remote of an App-backed checkout after a
 * canonical GitHub rename. Advance the marker first within this update so
 * origin convergence is fail-closed and retryable while the target marker holds. */

/** Seed the marker for a pre-v2 workspace without overwriting an earlier
 * materialization. The on-disk spec may already be the target after a crash,
 * while the checkout still belongs to the recorded source. */

/** Say that nothing is known about the volume, for the stretch where nothing IS: a cluster
 *  conversion between emptying the checkout and proving its replacement. Throws rather than
 *  leaving a stale marker behind — the destructive step is ordered after it for that reason. */

/** Daemon-owned parent for logical-session worktrees. It sits beside the main
 * checkout so both stay inside one agent's filesystem/sandbox boundary. */

/** Canonicalize an EXISTING worktree root and prove it (and every ancestor
 * symlink it may hide behind) still resolves inside the agent directory. Every
 * destructive path must go through this — checking only the final entry misses
 * a symlinked `worktrees/` parent redirecting the whole tree elsewhere. */

/** The stable daemon-owned worktree directory for one logical session. Derived,
 * never stored — the id is a hex hash, so the path always sits under the agent's
 * worktrees root. */

/** Fold per-root outcomes conservatively: one retained root keeps the session, a failure is a failure, and a removal beside a kept one is flagged `partial`. */
export function foldSessionRemovals(results: readonly SessionWorktreeRemoval[]): SessionWorktreeRemoval {
  let retained: SessionWorktreeRemoval | undefined
  let failed: SessionWorktreeRemoval | undefined
  let removed = false
  for (const result of results) {
    if (result.outcome === 'retained') retained ??= result
    else if (result.outcome === 'failed') failed ??= result
    else if (result.outcome === 'removed') removed = true
    if (result.partial) removed = true
  }
  const kept = retained ?? failed
  if (kept) return removed ? { ...kept, partial: true } : kept
  return removed ? { outcome: 'removed' } : { outcome: 'absent' }
}

export type SessionWorktreeRemoval = (
  | { outcome: 'removed' }
  | { outcome: 'absent' }
  /** The worktree holds work the daemon must not discard, or one it did not run Git in (`uninspected`) — the caller keeps the session. */
  | { outcome: 'retained'; reason: 'dirty' | 'unique-commits' | 'uninspected' }
  | { outcome: 'failed'; error: string }
) & {
  /** Another root's worktree DID go even though the aggregate keeps the session, so a warm runtime
   *  attachment now names directories that are gone and the caller must evict it anyway. */
  partial?: true
}

/** Retention GC (#485): remove one logical session's worktree, but only when it
 * is provably safe — no dirty/untracked files and no commit unreachable from
 * every remote ref (daemon-owned review refs count as remote-backed: they were
 * fetched verbatim). One exemption: a worktree whose root holds fetched review
 * refs at its id is a daemon-owned review snapshot, hard-reset and cleaned on
 * every delivery — its dirt and local commits are disposable by construction,
 * so both protections are skipped and the removal is forced. Safe candidates go
 * through Git-aware cleanup (`worktree remove` → `worktree prune`) and their
 * review refs are deleted; anything else is reported as retained/failed so the
 * caller keeps the session. The active-turn exclusion is the caller's job —
 * this function only judges the on-disk state. */

/** Replace any earlier checkout with an empty stable cwd. This lets a formal
 * review continue through revision-addressed GitHub tools without exposing a
 * stale or checkout-controlled local repository as evidence. */

/** Check out a session worktree on its OWN generated branch rather than at a
 * detached HEAD, so the work a session produces has a name it can be pushed and
 * reviewed under. A drawn name can already exist in the repository, which
 * `worktree add -b` refuses — so ask git first and draw again, then let random
 * bytes end the search rather than failing the session over a word pair. */

/** Prepare the stable cwd for one logical session. Ordinary worktrees preserve
 * their working state between turns. Review worktrees are daemon-owned snapshots
 * and are reset on every delivery after an exact remote fetch. */

/**
 * The ACP cwd for a CLUSTER agent, in the sandbox pod's own coordinates.
 *
 * `agent.workspace.path` names a directory on the DAEMON's filesystem and stays its
 * bookkeeping identity; the runtime and every shim-executed operation live in the pod,
 * whose volume mounts wherever the image says. Sending the daemon path across (which is
 * what happened before this split) hands the runtime a cwd that exists on no machine it
 * can see. The root comes from the bound shim's hello; a legacy shim that reported none
 * gets the one mount layout such images ever had.
 */

/** Where a CLUSTER agent's tree ROOT is in the pod's coordinates: the mounted volume for a
 *  from-scratch workspace, and the checkout one level down (away from the runtime's HOME) for a
 *  git-repo one. The ACP cwd is derived from it; the console addresses it directly. */

/**
 * The root the CONSOLE's workspace surfaces work in: the CHECKOUT root, in the coordinates of the
 * filesystem that holds it. The panels went without one, so the git seam handed a ShimGitRunner
 * `agent.workspace.path`, the shim's cwd fence refused it, `isRepo` swallowed the refusal, and a
 * cluster agent's Git panel reported "not a git checkout" over a real checkout — while the file
 * reader listed an empty daemon-side directory for the same workspace.
 *
 * NOT {@link clusterWorkspaceCwd}, which is the RUNTIME's cwd and goes one level further in when
 * `agentDir` is configured. The distinction is the local path's, not a cluster nicety: locally the
 * console has always addressed `workspace.path` (the clone root) while the ACP cwd went to the
 * working subdirectory, because the console addresses the REPOSITORY — `isRepo` accepts only an
 * empty `--show-prefix`, `git status` paths are repo-relative, and the file tree browses from the
 * top. Routing the console through the ACP cwd instead put every `agentDir`-configured cluster agent
 * back on "not a git checkout", one level down from the answer.
 *
 * `local` still decides WHETHER there is a workspace to name — absent stays absent, so a
 * shared-workspace sessionId is refused as before — and only the coordinates change.
 */

/**
 * Prepare a CLUSTER agent's workspace on its sandbox pod's volume.
 *
 * A separate function from {@link prepareWorkspace} rather than a branch inside it, because the two
 * differ in every step that touches a filesystem: `existsSync(.git)` becomes a question asked of the
 * POD, `mkdirSync` is the mounted volume's job, and a failed clone cannot be cleaned up with
 * `rmSync`. Sharing the body would mean a conditional at each of those, and the local path — the one
 * every self-hosted daemon runs — is the one that must not acquire new ways to be wrong.
 *
 * Skills are not installed here, but a cluster agent still gets them. What cannot be reused is the
 * LOCAL installer: its acquisition, ledger and executable-content removal are local-filesystem work,
 * and pointing them at a pod path would write onto this daemon's disk. So the daemon acquires and pins
 * the sources itself, then uploads immutable snapshots over the shim's `skills` capability, which
 * publishes them on the pod with the workspace mount as cwd and records ownership in the daemon's
 * `cluster_skill_ledger`. `reconcileClusterSkills` drives that immediately after this function returns.
 */

/** Cluster preparation's marker write: best-effort, because the volume IS prepared and failing a
 *  session over bookkeeping would trade a stale marker for no session at all. The pending
 *  conversion goes with it — the marker now says the volume holds what the edit asked for. */

/**
 * Whether the pod already holds a checkout — asked of the pod, because that is where it would be.
 *
 * `rev-parse --git-dir` rather than a file test: it is in the shim's permitted inventory, and it
 * answers the question that matters (a USABLE repository) instead of the one a `.git` entry answers.
 * A half-written clone has a `.git` and fails this, which is the case that would otherwise make
 * every later session believe the checkout exists.
 */

/**
 * Clone into the pod, with the target RELATIVE to the fenced working directory.
 *
 * That is what keeps it inside the sandbox: the shim validates the `cwd` it is given and refuses one
 * outside its workspace root, so a relative target cannot land anywhere else. An absolute target
 * would be argv the fence never looks at.
 */

/** Resolve the already-prepared ACP cwd without pulling, acquiring sources, or
 * reconciling skills. The daemon cold-host gate calls prepareWorkspace before
 * spawn; SessionManager uses this pure follow-up to consume that same result
 * instead of triggering a second preparation after the host starts. */

/** Return the checkout root that encloses an already-prepared ACP cwd.
 *
 * ACP keeps `cwd` at the configured working subdirectory so relative paths and
 * project instructions retain their existing meaning. Runtimes that support
 * additional workspace directories receive this enclosing root separately,
 * which lets repository-wide tools reach `.git` and sibling paths. */

/** Resolve the checked path ACP receives, closing symlink and prefix-containment gaps. */

/** True only when the daemon-owned working directory has no entries. Missing
 *  directories count as empty. Callers that need a race-free answer must first
 *  gate/drain the agent (workspace conversion does this through agent/detach). */

const STAGED_CLONE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Best-effort startup GC for hard-crash leftovers from workspace conversion.
 *  Match only the exact daemon-owned `<workspace>.clone-<uuid>` siblings so a
 *  similarly named operator directory is never treated as disposable. */

/**
 * Materialize a staged cold workspace edit.
 *
 * A daemon-owned marker records the last committed mode/repo/branch. Matching
 * materializations preserve current files (access and agentDir edits); changed
 * materializations clone first when needed, then replace the workspace.
 * Rollback restores a correct empty base for the old definition to re-clone,
 * but deliberately cannot restore files discarded by an acknowledged replace.
 */

/**
 * Eagerly clone a git-repo workspace that has no checkout yet — for reconcile-time
 * prefetch so the repo is warm before the first message arrives. No-op for
 * from-scratch or an already-cloned checkout (the session-time `prepareWorkspace`
 * stays authoritative and still owns pull + hard-fail). Reuses the single-flight
 * lock so a prefetch and a concurrent session-start clone never race into the same
 * dir. The caller invokes this fire-and-forget and logs any rejection — clone
 * failure here is non-fatal because `prepareWorkspace` re-clones (and hard-fails)
 * on the first session as the backstop.
 */

/** Clone agent.workspace.gitRepo @ gitBranch into cwd, single-flight per cwd. */
