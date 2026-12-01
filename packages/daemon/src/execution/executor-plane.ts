// The holder's execution plane for its sessions placed on other machines of the group (session-executors.md §4, §7): the pool's remote path with the Kubernetes half replaced by one relayed `prepare` and a TLS-PSK pipe.
import { randomUUID } from 'node:crypto'
import type { Socket } from 'node:net'
import { ClientTransport, systemClock, type Clock } from '@agentconnect.md/connection'
import type { ExecutorPrepareResult, ExecutorReleaseResult } from '@agentconnect.md/protocol'
import { proxyTrustEnv } from '../credential-proxy/ca.js'
import { AGENT_CHANNEL_SOCKET_ENV } from '../agent-channel/env.js'
import type { PrivateRuntimeState } from '../runtimes/private-runtime-state.js'
import { sessionKeyDirName } from '../acp/host-key.js'
import type { RuntimeDef } from '../config/config-schema.js'
import { clusterMetrics } from '../metrics/cluster-metrics.js'
import { codehostProxyUrl } from '../remote/codehost-spawn.js'
import { ChannelBinder } from '../remote/channel-binder.js'
import { LaunchRegistry } from '../remote/launch-registry.js'
import { sandboxSubjectSessionLeaf, sessionSandboxSubject, type SandboxSubject } from '../remote/sandbox-subject.js'
import { RemoteShimDriver } from '../remote/shim-driver.js'
import { LaunchRetiredError } from '../remote/shim-endpoint.js'
import { TunnelBinder } from '../remote/tunnel-binder.js'
import { spawnSubject } from '../shim/binding.js'
import { ShimFileSink, type ShimRequester } from '../shim/channels.js'
import type { ShimTransport } from '../shim/client.js'
import { ShimDialer } from '../shim/dialer.js'
import { ShimGitRunner, type GitExecPayload } from '../shim/git-exec.js'
import { ClusterSkillClient, cwdSkillRequester } from '../shim/skill-client.js'
import type { ShimCapability } from '../shim/protocol.js'
import { shimPaths } from '../shim/sandbox-paths.js'
import type { ShimSession } from '../shim/session.js'
import { ShimWorkspaceFiles } from '../shim/workspace-files-channel.js'
import { ShimWorkspaceFs } from '../shim/workspace-fs-channel.js'
import type { TunnelListenOptions, TunnelName } from '../shim/tunnel.js'
import { GitTransportError, type GitRunner } from '../workspace/git-runner.js'
import type { DaemonGitProxyRoute } from '../workspace/git-injection.js'
import { RoutedWorkspaceFiles, WorkspaceViolationError, type WorkspaceFiles } from '../workspace/workspace-files.js'
import { SESSIONS_DIR, sessionDirIn, sessionHomeIn } from '../workspace/session-layout.js'
import type { WorkspacePlacement } from '../workspace/workspace-fs.js'
import { ExecutorEndpoints, ExecutorUnavailableError, type ExecutorLaunch } from './executor-endpoint.js'
import type { PlacementChoice } from './executor-placement.js'
import type { ExecutionPlane, PlaneLaunch, PlaneScope, PlaneSpawn } from './plane.js'

/** What a runtime in an executor environment may do, local or remote. The pool's list without `automerge`: the merge-when-ready watcher runs in the holder process (§7). */
export const EXECUTOR_GRANTS: ShimCapability[] = [
  'acp',
  'materialize',
  'exec',
  'read',
  'tunnel',
  'skills',
  'skills-wide',
  'skills-receipts'
]

/** A day, as a local VM's binding credential takes (#2165): a renewal proves nothing new on a pipe that is already authenticated. */
const CREDENTIAL_TTL_MS = 24 * 60 * 60_000
const CHANNEL_TIMEOUT_MS = 60_000

/** One session this holder placed on another machine. */
export interface PlacedSession {
  agentId: string
  sessionKey: string
  leaf: string
  subject: SandboxSubject
  executorDaemonId: string
  strategy: string
  /** The launch this holder last prepared, so a retirement can name it; what it cannot name, the executor's backstop owns (§6). */
  launchId?: string
}

export interface ExecutorPlaneDeps {
  /** Sends `executor/prepare` through this daemon's control connection; a throw is "the CP could not be asked". */
  prepare: (launch: ExecutorLaunch) => Promise<ExecutorPrepareResult>
  /** Sends `executor/release`; a throw leaves the environment to the executor's backstop (§7). */
  release: (placed: PlacedSession, launchId: string) => Promise<ExecutorReleaseResult>
  /** The session's environment is gone: re-place it, record the new verdict and tell the user, or answer undefined to leave it where it is (§7). */
  replace: (placed: PlacedSession, lastSeenAt: string | null) => Promise<PlacementChoice | undefined>
  /** Which of this daemon's own sockets a session needs a tunnel to, and where each one is — the same policy the pool's plane is given. */
  tunnelsFor?: (agentId: string, placed: PlacedSession | undefined) => TunnelName[]
  tunnelSocketPath?: (tunnel: TunnelName, agentId: string) => string | undefined
  /** Tags a subject's daemon-socket connection with that subject (the agent channel binds a pod window to its pod). */
  tunnelGreeting?: (subject: string, tunnel: TunnelName) => Buffer | undefined
  /** What a `listen` carries beside the name: `codehost`'s or `provider`'s routes and the CA its sessions trust. */
  tunnelListenOptions?: (agentId: string, tunnel: TunnelName) => TunnelListenOptions | undefined
  /** Prepares one Git invocation with this binding's current code-host route. */
  mapGitEnv?: (agentId: string, env: Record<string, string>, route?: DaemonGitProxyRoute) => Record<string, string>
  log: { info: (m: string) => void; warn: (m: string) => void; debug?: (m: string) => void }
  clock?: Clock
  /** Test seams: the dial's budget and the loss grace. */
  channelTimeoutMs?: number
  lossGraceMs?: number
}

/**
 * The bridge command an executor environment runs for this daemon's tool server: that machine's own
 * bundle, under the helper root its reply named, and undefined when it has none there.
 *
 * `node` is resolved by the shim in its OWN filesystem, which is where the command is spawned.
 */
export function executorMcpBridge(roots: {
  helperRoot?: string
  missingHelpers: string[]
}): { command: string; args: string[] } | undefined {
  if (roots.missingHelpers.includes('mcpBridgeEntry')) return undefined
  return { command: 'node', args: [shimPaths(undefined, roots.helperRoot).mcpBridgeEntry] }
}

/** The executor's daemon root, which its shim's reported workspace root (`<root>/sessions/<leaf>`) names; undefined when it reported something else. */
export function executorMount(workspaceRoot: string | undefined, leaf: string): string | undefined {
  const suffix = `/${SESSIONS_DIR}/${leaf}`
  if (!workspaceRoot?.endsWith(suffix)) return undefined
  return workspaceRoot.slice(0, -suffix.length)
}

export class ExecutorPlane implements ExecutionPlane {
  /** A session placed here runs in the executor's own directories, in the executor's coordinates. */
  readonly workspacesOffDisk = true
  private readonly placements = new Map<string, PlacedSession>()
  private readonly bySubject = new Map<string, PlacedSession>()
  /** Launches the executor answered as retired, so the bind that was dialing one can tell that from a link that failed. */
  private readonly retired = new WeakSet<ExecutorLaunch>()
  private readonly registry: LaunchRegistry<ExecutorLaunch>
  private readonly binder: ChannelBinder<ExecutorLaunch>
  private readonly endpoints: ExecutorEndpoints
  private readonly dialer: ShimDialer
  private readonly tunnels: TunnelBinder
  private readonly driver: RemoteShimDriver<ExecutorLaunch>
  private readonly clock: Clock

  constructor(private readonly deps: ExecutorPlaneDeps) {
    this.clock = deps.clock ?? systemClock
    this.endpoints = new ExecutorEndpoints({
      prepare: (launch) => deps.prepare(launch),
      relocate: (launch, lastSeenAt) => this.relocate(launch, lastSeenAt),
      now: () => this.clock.now(),
      log: deps.log,
      ...(deps.lossGraceMs === undefined ? {} : { lossGraceMs: deps.lossGraceMs })
    })
    this.dialer = new ShimDialer({
      // No pod verifier: every peer of this dialer is an executor environment, whose proof is the pipe below (§6).
      dial: (url, options, record) => this.dialThroughPipe(url, options, record),
      onConnection: (connection) => this.binder.onChannelBound(connection),
      credentialTtlMs: CREDENTIAL_TTL_MS,
      metrics: clusterMetrics,
      clock: this.clock,
      log: deps.log
    })
    // The registry allocates nothing: the executor owns its environment's generation and names it in the reply, which `resolve` applies to the launch (§6).
    this.registry = new LaunchRegistry<ExecutorLaunch>({
      generations: { nextSandboxGeneration: () => Promise.resolve(0) },
      clock: this.clock
    })
    const tunnelsFor = deps.tunnelsFor
    this.tunnels = new TunnelBinder({
      // The policy may depend on where the subject runs, which only this plane knows.
      ...(tunnelsFor === undefined
        ? {}
        : { tunnelsFor: (agentId, subject) => tunnelsFor(agentId, this.bySubject.get(subject)) }),
      ...(deps.tunnelSocketPath === undefined ? {} : { tunnelSocketPath: deps.tunnelSocketPath }),
      ...(deps.tunnelGreeting === undefined ? {} : { tunnelGreeting: deps.tunnelGreeting }),
      ...(deps.tunnelListenOptions === undefined ? {} : { tunnelListenOptions: deps.tunnelListenOptions }),
      log: deps.log
    })
    this.binder = new ChannelBinder<ExecutorLaunch>({
      registry: this.registry,
      endpoints: this.endpoints,
      clock: this.clock,
      log: deps.log,
      metrics: clusterMetrics,
      channelTimeoutMs: deps.channelTimeoutMs ?? CHANNEL_TIMEOUT_MS,
      connectChannel: async (record, address, timeoutMs) => {
        const launch = this.registry.currentLaunch(spawnSubject(record))
        try {
          return await this.dialer.connect(address, record, timeoutMs)
        } catch (error) {
          // The executor answered and the pipe would not open: the session does NOT move (§7), but this launch is given up so the next bind prepares a new one.
          this.forgetLaunch(spawnSubject(record), 'its pipe could not be opened')
          // The executor let the launch go before this bind reached it, so nothing ran on it and the bind itself may prepare the next.
          if (launch && this.retired.delete(launch)) {
            throw new LaunchRetiredError(
              `the executor retired the launch of ${spawnSubject(record)} before it was bound`
            )
          }
          throw error
        }
      },
      revokeChannel: (subject) => this.dialer.revoke(subject),
      onChannelReady: (subject, session) => this.tunnels.ensure(subject, session)
    })
    this.driver = new RemoteShimDriver<ExecutorLaunch>({
      ensureLaunch: (subject) => this.ensureLaunch(subject),
      endpoints: this.endpoints,
      binder: this.binder,
      // A session's launch is the only one held: an agent's own environment stays on its holder (§7).
      grantsFor: () => EXECUTOR_GRANTS,
      clock: this.clock,
      log: deps.log,
      metrics: clusterMetrics,
      // Only a VM's launch asks for it, and only a shim that keeps its seeded trust files beside the proxy CA is switched.
      codehostFor: (subject) => {
        const listening = this.tunnels.listeningAt(subject, 'codehost')
        return listening?.guestTrust ? listening.proxy : undefined
      },
      // A host session's organization key is switched at spawn, once its slot exists: it is registered as the launch is built.
      providerFor: (subject) => this.proxyListener(subject, 'provider'),
      // A restricted MCP grant's relay, served by an executor whose shim advertises `mcp-grant`.
      mcpGrantFor: (subject) => this.proxyListener(subject, 'mcp-grant')
    })
  }

  /** A proxy tunnel's listener on the subject's bound shim, asked for again since a slot or grant is registered as the launch is built. */
  private async proxyListener(subject: string, tunnel: 'provider' | 'mcp-grant') {
    const session = this.binder.sessionFor(subject)
    if (session) await this.tunnels.ensure(subject, session)
    return this.tunnels.listeningAt(subject, tunnel)?.proxy
  }

  /** Record where a session was born, or where it moved to. */
  place(input: Omit<PlacedSession, 'subject' | 'leaf'>): PlacedSession {
    const leaf = sessionKeyDirName(input.sessionKey)
    const existing = this.placements.get(input.sessionKey)
    const placed: PlacedSession = Object.assign(
      existing ?? { ...input, leaf, subject: sessionSandboxSubject(input.agentId, leaf) },
      input
    )
    this.placements.set(placed.sessionKey, placed)
    this.bySubject.set(placed.subject, placed)
    return placed
  }

  /** Where a session is placed, or undefined for one that runs on this machine. */
  placementOf(sessionKey: string): PlacedSession | undefined {
    return this.placements.get(sessionKey)
  }

  /** The session one placed subject belongs to. */
  sessionKeyFor(subject: string): string | undefined {
    return this.bySubject.get(subject)?.sessionKey
  }

  /**
   * The roots this session's environment reported (§5): the daemon-side paths — the Git config
   * directory, the git-credential socket and the MCP endpoint — are derived from them rather than
   * from the image's constants, because an executor chose them. Undefined before its `prepare`.
   */
  rootsFor(sessionKey: string): { runtimeRoot: string; helperRoot?: string; missingHelpers: string[] } | undefined {
    const placed = this.placements.get(sessionKey)
    const ready = placed && this.registry.currentLaunch(placed.subject)?.ready
    if (!ready) return undefined
    return {
      runtimeRoot: ready.runtimeRoot,
      ...(ready.helperRoot === undefined ? {} : { helperRoot: ready.helperRoot }),
      missingHelpers: ready.missingHelpers ?? []
    }
  }

  /** The loopback proxy a placed session's shim serves for its code-host traffic, and the trust bundle it wrote there; undefined while its shim serves none. */
  codehostProxyFor(sessionKey: string): { url: string; trustBundle: string } | undefined {
    const placed = this.placements.get(sessionKey)
    const proxy = placed && this.tunnels.listeningAt(placed.subject, 'codehost')?.proxy
    if (!proxy) return undefined
    return { url: codehostProxyUrl(proxy), trustBundle: proxy.trustBundle }
  }

  /** The code-host names a placed srt session's boundary routes to its shim's codehost socket, and the trust bundle that shim wrote; undefined while it routes none. */
  srtCodehostFor(sessionKey: string): { domains: string[]; trustBundle: string } | undefined {
    const placed = this.placements.get(sessionKey)
    const listening = placed && this.tunnels.listeningAt(placed.subject, 'codehost')
    if (!listening?.srt?.domains.length || !listening.proxy) return undefined
    return { domains: listening.srt.domains, trustBundle: listening.proxy.trustBundle }
  }

  /** The runtime a placed session starts: the command its executor named for its own install (§8), else this machine's definition as before. */
  runtimeDefFor(sessionKey: string, runtime: RuntimeDef): RuntimeDef {
    const placed = this.placements.get(sessionKey)
    const named = placed && this.registry.currentLaunch(placed.subject)?.ready?.runtimeLaunch
    return named ? { ...runtime, command: named.command, args: [...named.args] } : runtime
  }

  /** The roots of the session whose environment holds this path, for a caller that has one rather than a key. */
  rootsForPath(agentId: string, path: string | undefined): ReturnType<ExecutorPlane['rootsFor']> {
    const placed = this.placedFor({ agentId, ...(path === undefined ? {} : { path }) })
    return placed ? this.rootsFor(placed.sessionKey) : undefined
  }

  /** Birth (§7): the first candidate that takes it; any refusal moves on, except `strategy_mismatch`, whose environment holds the session's work and so fails the turn (§5). */
  async prepareAt(
    agentId: string,
    sessionKey: string,
    choices: PlacementChoice[]
  ): Promise<{ placed: PlacedSession } | { refused: 'full' | 'none' }> {
    let full = false
    for (const choice of choices) {
      const placed = this.place({
        agentId,
        sessionKey,
        executorDaemonId: choice.daemonId,
        strategy: choice.strategy
      })
      try {
        await this.endpoints.resolve(await this.ensureLaunch(placed.subject))
        return { placed }
      } catch (error) {
        full ||= error instanceof ExecutorUnavailableError && error.why === 'full'
        this.forgetLaunch(placed.subject, 'nothing was prepared there')
        if (error instanceof ExecutorUnavailableError && error.why === 'strategy_mismatch') {
          this.unplace(agentId, sessionKey)
          throw error
        }
        this.deps.log.warn(
          `executor: daemon ${choice.daemonId} prepared nothing for ${placed.leaf} (${message(error)})`
        )
      }
    }
    this.unplace(agentId, sessionKey)
    return { refused: full ? 'full' : 'none' }
  }

  /** The plane a scope resolves to: this one only for a session this holder placed elsewhere, and for the paths in its environment. */
  planeFor(scope: PlaneScope): ExecutionPlane | undefined {
    return this.placedFor(scope) ? this : undefined
  }

  /** Bring the session's environment up and bind its shim without starting a runtime, so its workspace can be prepared in it. */
  async ensureChannel(subject: SandboxSubject): Promise<void> {
    await this.driver.ensureBoundChannel(subject)
  }

  /** Run `work` while the session's environment is held against the idle sweep — one hold around the whole operation, as the pool takes one lease. */
  async withEnvironment<T>(subject: SandboxSubject, work: () => Promise<T>): Promise<T> {
    const launch = await this.ensureLaunch(subject)
    this.endpoints.retain(launch)
    try {
      await this.ensureChannel(subject)
      return await work()
    } finally {
      this.endpoints.release(launch)
    }
  }

  /** Where this session's paths are composed — the executor's own root — or undefined before its shim has reported one. */
  mountFor(subject: SandboxSubject): string | undefined {
    const leaf = sandboxSubjectSessionLeaf(subject)
    return leaf === undefined ? undefined : executorMount(this.binder.workspaceRootFor(subject), leaf)
  }

  /** The session's HOME on that root — the one its executor seeded from its own sign-in (§7, §8) — or undefined before a root is known. */
  homeFor(subject: SandboxSubject): string | undefined {
    const leaf = sandboxSubjectSessionLeaf(subject)
    const mount = this.mountFor(subject)
    return leaf === undefined || mount === undefined ? undefined : sessionHomeIn(sessionDirIn(mount, leaf))
  }

  /** The skills seam over one session's shim, installing into the runtime's cwd (its checkout) when one is named; undefined until its channel is bound. */
  skillClientFor(subject: string, cwd?: string): ClusterSkillClient | undefined {
    const session = this.boundSession(subject)
    if (!session?.hasCapability('skills')) return undefined
    return new ClusterSkillClient(
      // The shim's own root is the session directory, above the checkout the runtime scans for project skills.
      cwd === undefined ? session : cwdSkillRequester(session, cwd),
      session.hasCapability('skills-wide'),
      false,
      session.hasCapability('skills-receipts'),
      // Executors keep daemon acquisition in P2 (source-cache.md §13), whatever their shim advertises.
      false
    )
  }

  /** The incarnation a skill receipt is fenced on: the session directory the executor reported, which outlives a launch (an idle close, a restart), else the launch for an executor that reports none. */
  workspaceIncarnationFor(subject: string): string | undefined {
    const launch = this.registry.currentLaunch(subject)
    return launch?.ready?.stableWorkspaceIncarnation ?? launch?.ready?.workspaceIncarnation ?? launch?.sandboxUid
  }

  /** The device-bearing identity the ledger was kept under before the stable one, adopted once; undefined when the executor reports only one. */
  deviceWorkspaceIncarnationFor(subject: string): string | undefined {
    const ready = this.registry.currentLaunch(subject)?.ready
    return ready?.stableWorkspaceIncarnation ? ready.workspaceIncarnation : undefined
  }

  /** The session `.codex` split its executor reported (prepareExecutorLaunch), for the HOME the holder launches in; undefined for an executor that reports none, or classified another HOME. */
  codexStateFor(subject: SandboxSubject, home: string): PrivateRuntimeState | undefined {
    const reported = this.registry.currentLaunch(subject)?.ready?.codexState
    return reported?.home === home ? { readOnly: reported.readOnly, secret: reported.secret } : undefined
  }

  shimGenerationFor(subject: string): number | undefined {
    return this.registry.currentLaunch(subject)?.generation
  }

  /** Subjects this holder has a launch for, and since when — the idle sweep's candidates. */
  launched(): Array<{ subject: SandboxSubject; agentId: string; since: number }> {
    return this.registry.launched()
  }

  /**
   * Idle (§7): the pipe closes and the launch goes with it — the coupling the pool's suspend path
   * already has — so the reply its `prepare` returned goes too and the next turn's new launch id
   * prepares the environment again.
   */
  suspendIdle(subject: SandboxSubject): Promise<'suspended' | 'busy' | 'absent'> {
    if (!this.registry.currentLaunch(subject)) return Promise.resolve('absent')
    if (this.endpoints.isHeld(subject)) return Promise.resolve('busy')
    this.forgetLaunch(subject, 'the session went idle')
    return Promise.resolve('suspended')
  }

  /** The holder retired the session: its environment goes, named by the launch this holder last prepared (§6). */
  async retire(agentId: string, sessionKey: string): Promise<void> {
    const placed = this.placements.get(sessionKey)
    if (!placed || placed.agentId !== agentId) return
    const launchId = this.registry.currentLaunch(placed.subject)?.launchId ?? placed.launchId
    this.forgetLaunch(placed.subject, 'the session retired')
    this.unplace(agentId, sessionKey)
    if (!launchId) return
    await this.deps
      .release(placed, launchId)
      .then((result) =>
        this.deps.log.info(
          `executor: released ${placed.leaf} on daemon ${placed.executorDaemonId} (${result.status === 'refused' ? `refused: ${result.reason}` : result.status})`
        )
      )
      .catch((error: unknown) =>
        // Never fatal: an unreleased environment is what the executor's own backstop collects (§7).
        this.deps.log.warn(
          `executor: releasing ${placed.leaf} failed (${message(error)}) — its executor will collect it`
        )
      )
  }

  /** This agent is no longer served here: its launches and channels go, and its environments stay for the successor to attach to (§7). */
  releaseAgent(agentId: string): void {
    for (const placed of [...this.placements.values()]) {
      if (placed.agentId !== agentId) continue
      this.forgetLaunch(placed.subject, 'the agent is no longer served here')
      this.unplace(agentId, placed.sessionKey)
    }
  }

  /** Forget where a session was placed; its environment is the caller's to release or leave. */
  private unplace(agentId: string, sessionKey: string): void {
    const placed = this.placements.get(sessionKey)
    if (!placed || placed.agentId !== agentId) return
    this.placements.delete(sessionKey)
    this.bySubject.delete(placed.subject)
  }

  // ExecutionPlane

  spawnFor({ hostKey }: PlaneLaunch): PlaneSpawn {
    // A placed session always has its own host, and the driver launches into the environment that host names.
    return { driver: this.driver, hostKey }
  }

  gitRunnerFor(agentId: string, cwd?: string, abort?: AbortSignal, sessionKey?: string): GitRunner | undefined {
    const placed = this.placedFor({
      agentId,
      ...(cwd === undefined ? {} : { path: cwd }),
      ...(sessionKey === undefined ? {} : { sessionKey })
    })
    const session = placed && this.boundSession(placed.subject)
    const launch = placed && this.registry.currentLaunch(placed.subject)
    if (!placed || !session || !launch) return undefined
    const executorDaemonId = placed.executorDaemonId
    const strategy = placed.strategy
    const requester: ShimRequester = {
      request: async (capability, payload, options) => {
        if (
          this.placements.get(placed.sessionKey) !== placed ||
          placed.executorDaemonId !== executorDaemonId ||
          placed.strategy !== strategy ||
          this.registry.currentLaunch(placed.subject) !== launch ||
          this.boundSession(placed.subject) !== session
        ) {
          throw new GitTransportError('the executor Git binding is no longer current')
        }
        this.endpoints.retain(launch)
        try {
          const { env } = payload as GitExecPayload
          if (env === undefined) return await session.request(capability, payload, options)
          const roots = this.rootsFor(placed.sessionKey)
          const srt = this.srtCodehostFor(placed.sessionKey)
          const listening = this.tunnels.listeningAt(placed.subject, 'codehost')
          const proxy = listening?.proxy
          const route: DaemonGitProxyRoute | undefined =
            strategy === 'srt'
              ? srt && { trustBundle: srt.trustBundle, domains: srt.domains }
              : proxy && (strategy !== 'microsandbox' || listening?.guestTrust)
                ? { proxyUrl: codehostProxyUrl(proxy), trustBundle: proxy.trustBundle }
                : undefined
          const mapped = this.deps.mapGitEnv?.(agentId, env, route) ?? env
          return await session.request(
            capability,
            {
              ...(payload as GitExecPayload),
              env: {
                ...mapped,
                ...(roots ? { [AGENT_CHANNEL_SOCKET_ENV]: shimPaths(roots.runtimeRoot).tunnels.agent } : {}),
                ...(srt ? proxyTrustEnv({ bundlePath: srt.trustBundle }) : {})
              }
            },
            options
          )
        } finally {
          this.endpoints.release(launch)
        }
      }
    }
    return new ShimGitRunner(requester, cwd, undefined, abort)
  }

  workspaceFsFor(agentId: string, scope?: Omit<PlaneScope, 'agentId'>): WorkspacePlacement | undefined {
    const placed = this.placedFor({ agentId, ...scope })
    const session = placed && this.boundSession(placed.subject)
    const root = placed && this.binder.workspaceRootFor(placed.subject)
    const mount = placed && this.mountFor(placed.subject)
    if (!session || !root || !mount) return undefined
    // The anchor is the shim's own root, which is the session's directory; the mount is the root the daemon composes paths on.
    return { fs: new ShimWorkspaceFs(session, root), mount }
  }

  /** The console's file operations on a placed session's roots, run by its shim and refused while its pipe is closed, never read off this disk; undefined for any other scope. */
  workspaceFilesFor(agentId: string, scope?: Omit<PlaneScope, 'agentId'>): WorkspaceFiles | undefined {
    const placed = this.placedFor({ agentId, ...scope })
    if (!placed) return undefined
    return new RoutedWorkspaceFiles(async () => {
      const session = this.boundSession(placed.subject)
      if (session) return new ShimWorkspaceFiles(session)
      // Path-free: the message rides the wire to the Control Plane, and the subject already names the session.
      throw new WorkspaceViolationError(
        `session "${placed.subject}" has no pipe to its executor, so this workspace cannot be reached`,
        'sandbox-unavailable'
      )
    })
  }

  async clearPath(agentId: string, root: string): Promise<string | undefined> {
    const session = this.sessionForScope({ agentId, path: root })
    if (!session) return `session ${root} has no bound channel to its executor`
    return await new ShimFileSink(session).clear(root)
  }

  /** A replaced workspace leaves every other session holding the old repository: each one's environment is released (§11). */
  async discardSessions(agentId: string, exceptLeaf?: string): Promise<void> {
    for (const placed of [...this.placements.values()]) {
      if (placed.agentId !== agentId || placed.leaf === exceptLeaf) continue
      await this.retire(agentId, placed.sessionKey)
    }
  }

  async stop(): Promise<void> {
    this.tunnels.releaseAll('the daemon is shutting down')
    this.dialer.stop()
    for (const { subject } of this.registry.launched()) this.registry.forgetLaunch(subject)
  }

  // Internals

  private async ensureLaunch(subject: SandboxSubject): Promise<ExecutorLaunch> {
    const placed = this.bySubject.get(subject)
    if (!placed) throw new Error(`session ${subject} is not placed on an executor`)
    const current = this.registry.currentLaunch(subject)
    if (current) return current
    // One uuid per launch, and the only identity `prepare` carries: a resend joins it, a new one advances the fence (§6).
    const launchId = randomUUID()
    placed.launchId = launchId
    return await this.registry.recordLaunch(subject, launchId, {
      leaf: placed.leaf,
      sessionKey: placed.sessionKey,
      executorDaemonId: placed.executorDaemonId,
      strategy: placed.strategy,
      launchId
    })
  }

  private async relocate(launch: ExecutorLaunch, lastSeenAt: string | null): Promise<PlacementChoice | undefined> {
    const placed = this.bySubject.get(launch.subject)
    if (!placed) return undefined
    const next = await this.deps.replace(placed, lastSeenAt).catch((error: unknown) => {
      this.deps.log.warn(`executor: re-placing ${placed.leaf} failed (${message(error)})`)
      return undefined
    })
    if (!next) return undefined
    this.place({ ...placed, executorDaemonId: next.daemonId, strategy: next.strategy })
    return next
  }

  /** Give up a launch: the pipe closes, the session ends, and the reply its `prepare` returned goes with them. */
  private forgetLaunch(subject: string, reason: string): void {
    this.dialer.revoke(subject)
    this.binder.loseChannel(subject, reason)
    this.binder.forget(subject)
    this.tunnels.release(subject, reason)
    this.registry.forgetLaunch(subject)
  }

  private boundSession(subject: string): ShimSession | undefined {
    const session = this.binder.sessionFor(subject)
    return session?.isAttached() ? session : undefined
  }

  private sessionForScope(scope: PlaneScope): ShimSession | undefined {
    const placed = this.placedFor(scope)
    return placed ? this.boundSession(placed.subject) : undefined
  }

  /** The placed session a scope names: its key when the caller holds one, else the session whose environment holds the path. */
  private placedFor(scope: PlaneScope): PlacedSession | undefined {
    const named = scope.sessionKey === undefined ? undefined : this.placements.get(scope.sessionKey)
    if (named) return named.agentId === scope.agentId ? named : undefined
    if (scope.sessionKey !== undefined || scope.path === undefined) return undefined
    for (const placed of this.placements.values()) {
      if (placed.agentId !== scope.agentId) continue
      const root = this.binder.workspaceRootFor(placed.subject)
      if (root && (scope.path === root || scope.path.startsWith(`${root}/`))) return placed
    }
    return undefined
  }

  private async dialThroughPipe(
    url: string,
    options: { subprotocol: string; path: string; handshakeTimeoutMs?: number },
    record: { agentId: string; subject?: string }
  ): Promise<ShimTransport> {
    const launch = this.registry.currentLaunch(spawnSubject(record))
    if (!launch) throw new Error(`session ${spawnSubject(record)} has no launch to dial`)
    const socket = await this.endpoints.connect(launch).catch(async (error: unknown) => {
      // A restarted executor never opens this launch's pipe again, and the dialer would retry it forever: give the launch up so the next turn prepares a new one.
      if (this.registry.currentLaunch(launch.subject) === launch && !(await this.endpoints.stillHeld(launch))) {
        this.retired.add(launch)
        this.forgetLaunch(launch.subject, 'its executor no longer holds the environment')
      }
      throw error
    })
    try {
      // The dialer is handed a connected socket instead of opening one, exactly as the local VM starter does.
      return (await ClientTransport.dial(url, {
        ...options,
        createConnection: () => socket as unknown as Socket
      })) as unknown as ShimTransport
    } catch (error) {
      socket.destroy()
      throw error
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
