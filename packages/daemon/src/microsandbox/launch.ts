import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { hostKeyDirName, hostKeySessionKey, type HostKey } from '../acp/host-key.js'
import { sandboxBoundary } from '../acp/sandbox.js'
import { applyCodexPermissionProfile } from '../acp/codex-permission-profiles.js'
import type { RuntimeDef, SandboxMount } from '../config/config-schema.js'
import { AGENT_CHANNEL_SOCKET_ENV } from '../agent-channel/env.js'
import { privateRuntimeHomeFor, runtimeGitMetadataRoots, type PreparedRuntimeLaunch } from '../launch/prepare.js'
import { callHomeIn } from '../meetings/call-place.js'
import { nativeRuntimeMemorySpecFor } from '../memory/runtime/capabilities.js'
import {
  claudeProviderCredentialFiles,
  isClaudeRuntimeDef,
  prepareClaudeProtectedSettings
} from '../runtime-defs/claude-runtime.js'
import { runtimeExecutableHints } from '../runtime-defs/executable-hints.js'
import {
  canonicalPath,
  compactReadRoots,
  contains,
  normalizeSandboxMounts,
  SandboxMountError,
  protectedSandboxRoots
} from '../runtimes/read-roots.js'
import { sharedCredentialProfile } from '../runtimes/runtime-credentials.js'
import { runtimeHomeEnvironment } from '../runtimes/runtime-home.js'
import { CLAUDE_STATE_SECRETS, CODEX_STATE_SECRETS, privateRuntimeState } from '../runtimes/private-runtime-state.js'
import { SANDBOX_TUNNEL_PATHS } from '../shim/sandbox-paths.js'
import { SESSIONS_DIR, sessionDiskOf, sessionFilesIn, sessionHomeIn } from '../workspace/session-layout.js'
import { OVERLAY_BASE_ROOT, OVERLAY_STATE_ROOT } from './overlay.js'
import { microsandboxCredentialStep, type MicrosandboxSecret } from './secrets.js'

const IMAGE_PATH = '/opt/agentconnect/pathbin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const HOST_IPC_ENV = [
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'DBUS_SESSION_BUS_ADDRESS',
  'DBUS_SYSTEM_BUS_ADDRESS',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'PULSE_SERVER',
  'PIPEWIRE_REMOTE',
  'GPG_AGENT_INFO',
  'GNOME_KEYRING_CONTROL',
  'SESSION_MANAGER',
  'TMUX',
  'VSCODE_IPC_HOOK_CLI',
  'NOTIFY_SOCKET',
  'TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE',
  'DOCKER_HOST',
  'CONTAINER_HOST',
  'BUILDKIT_HOST',
  'PODMAN_HOST'
]

export interface PrepareMicrosandboxLaunchOptions {
  runtimeId: string
  runtime?: RuntimeDef
  scopeDir: string
  daemonRoot?: string
  agentsRoot?: string
  cwd: string
  hostKey?: HostKey
  // Legacy VM sessions retain the agent's HOME while their ACP hosts have independent keys.
  homeKey?: HostKey
  explicitEnv?: Record<string, string>
  inheritRuntimeCredentials?: boolean
  stateSourceEnv?: NodeJS.ProcessEnv
  nativeMemory?: boolean
  trustedSessionDir?: string
  /** The `.git` of a disk-held session's clones, listed in its VM since this host cannot see them. */
  sessionGitDirs?: string[]
  trustedWorkspaceWriteRoots?: string[]
  trustedRuntimeReadRoots?: string[]
  trustedPrimaryCheckout?: string
  allowModelToolUnixSockets?: boolean
  trustedMounts?: SandboxMount[]
  mounts: SandboxMount[]
}

export function microsandboxRuntimeHome(scopeDir: string, hostKey?: HostKey, sessionDir?: string): string {
  if (sessionDir) return join(sessionDir, 'home')
  const home = privateRuntimeHomeFor(scopeDir, hostKey)
  return hostKey && hostKeySessionKey(hostKey) !== undefined && home === join(scopeDir, 'home')
    ? join(scopeDir, 'runtime-homes', hostKeyDirName(hostKey), 'home')
    : home
}

/** The daemon's own derived mounts, normalized like operator ones; a fault in them is the daemon's, so it is not typed as `sandbox.mounts`. */
function daemonOwnedMounts(mounts: SandboxMount[], hostEnv: NodeJS.ProcessEnv): SandboxMount[] {
  try {
    return normalizeSandboxMounts(mounts, hostEnv, 'microsandbox')
  } catch (error) {
    if (error instanceof SandboxMountError) throw new Error(`daemon-owned microsandbox mount: ${error.message}`)
    throw error
  }
}

export function prepareMicrosandboxLaunch(opts: PrepareMicrosandboxLaunchOptions): PreparedRuntimeLaunch & {
  microsandbox: {
    mounts: SandboxMount[]
    workspaceRoot: string
    sessionDisk?: { target: string; sizeMiB: number }
    secrets?: MicrosandboxSecret[]
  }
} {
  if (opts.runtime?.externalExecution) {
    throw new Error(`runtime "${opts.runtimeId}" executes outside the microsandbox VM`)
  }
  const scopeDir = realpathSync(resolve(opts.scopeDir))
  const hostEnv = opts.stateSourceEnv ?? process.env
  const sessionDir = opts.trustedSessionDir ? realpathSync(opts.trustedSessionDir) : undefined
  if (sessionDir) {
    const parts = relative(scopeDir, sessionDir).split(sep)
    if (parts.length !== 2 || parts[0] !== SESSIONS_DIR || !parts[1] || !statSync(sessionDir).isDirectory()) {
      throw new Error('microsandbox session directory must be one existing scopeDir/sessions/<leaf> directory')
    }
  }
  let runtimeHome = microsandboxRuntimeHome(scopeDir, opts.homeKey ?? opts.hostKey, sessionDir)
  const inCall = callHomeIn(scopeDir, opts.hostKey) !== undefined
  const boundary = sandboxBoundary({ agentDir: scopeDir, cwd: opts.cwd, runtimeHome, managedMemory: !inCall })
  if (sessionDir && !contains(sessionDir, boundary.writable[0]!)) {
    throw new Error('microsandbox cwd is outside its session directory')
  }
  const scopePath = (path: string): string =>
    sandboxBoundary({ agentDir: scopeDir, cwd: path, runtimeHome }).writable[0]!
  // A disk-held session directory is the VM's own filesystem; only its HOME and files stay this host's, mounted over it.
  const sessionDisk = sessionDir ? sessionDiskOf(sessionDir) : undefined
  const hostHeld = sessionDir && sessionDisk ? [sessionHomeIn(sessionDir), sessionFilesIn(sessionDir)] : []
  const onSessionDisk = (path: string): boolean =>
    hostHeld.length > 0 && contains(sessionDir!, path) && !hostHeld.some((held) => contains(held, path))
  const writable = [
    ...boundary.writable,
    ...(sessionDir ? [sessionDir] : []),
    ...(opts.trustedWorkspaceWriteRoots ?? []).map(scopePath),
    ...hostHeld
  ].filter((path) => !onSessionDisk(path))
  const configDirs = [join(scopeDir, 'run', 'config-files'), join(scopeDir, '.agentconnect', 'runtime-policy')].map(
    scopePath
  )
  for (const path of [...writable, ...configDirs]) mkdirSync(path, { recursive: true, mode: 0o700 })

  const credentialStep = microsandboxCredentialStep(
    opts.runtimeId,
    opts.runtime,
    hostEnv,
    opts.explicitEnv,
    opts.inheritRuntimeCredentials
  )
  const { protectedCredentials, credentials } = credentialStep
  runtimeHome = credentialStep.seedHome(scopeDir, runtimeHome, [], inCall)
  writable.push(...(credentials?.writablePaths ?? []))
  const readRoots = (opts.trustedRuntimeReadRoots ?? []).filter((path) => {
    if (!existsSync(path)) return false
    const stat = statSync(path)
    return stat.isFile() || stat.isDirectory()
  })
  const automaticSource = (path: string): string => {
    const source = realpathSync(path)
    if (contains(source, scopeDir) || (hostEnv.HOME && contains(source, resolve(hostEnv.HOME)))) {
      throw new Error(`microsandbox automatic mount would expose an entire agent or host HOME: ${source}`)
    }
    return source
  }
  const writeRoots = compactReadRoots(writable.map(automaticSource))
  const nativeMemory = opts.nativeMemory && nativeRuntimeMemorySpecFor(opts.runtime, opts.runtimeId)
  const memoryMounts: SandboxMount[] = []
  if (nativeMemory && !sessionDir && runtimeHome !== join(scopeDir, 'home')) {
    const targets = nativeMemory.readRoots(runtimeHome).map(scopePath)
    for (const [index, root] of nativeMemory.readRoots(join(scopeDir, 'home')).entries()) {
      const source = scopePath(root)
      const target = targets[index]!
      for (const path of [source, target]) mkdirSync(path, { recursive: true, mode: 0o700 })
      memoryMounts.push({ source, target, mode: 'writable' })
    }
  }
  const automatic: SandboxMount[] = [
    ...compactReadRoots([...configDirs, ...readRoots].map(automaticSource))
      .filter((path) => !writeRoots.some((write) => contains(write, path)))
      .map((source) => ({ source, target: source, mode: 'readonly' as const })),
    ...writeRoots.map((source) => ({ source, target: source, mode: 'writable' as const })),
    ...daemonOwnedMounts([...(opts.trustedMounts ?? []), ...memoryMounts], hostEnv).map((mount) => ({
      ...mount,
      source: automaticSource(mount.source)
    }))
  ]
  const configured = normalizeSandboxMounts(opts.mounts, hostEnv, 'microsandbox', runtimeHome)
  const protectedPaths = protectedSandboxRoots({ ...opts, hostEnv })
  const protectedSources = [...protectedPaths.boundary, ...protectedPaths.runtimeState].map((path) =>
    canonicalPath(path, hostEnv)
  )
  if (configured.some(({ source }) => protectedSources.some((path) => contains(source, path)))) {
    throw new SandboxMountError('sandbox.mounts source would reopen a protected host path')
  }
  const ownedTargets = [
    '/run',
    '/var/run',
    '/var/lib/docker',
    OVERLAY_BASE_ROOT,
    OVERLAY_STATE_ROOT,
    ...(sessionDir && sessionDisk ? [sessionDir] : []),
    join(runtimeHome, '.run'),
    ...automatic.map((mount) => mount.target)
  ]
  for (const mount of configured) {
    const withinHome = mount.target !== runtimeHome && contains(runtimeHome, mount.target)
    if (
      ownedTargets.some(
        (target) =>
          contains(mount.target, target) ||
          (contains(target, mount.target) && !(withinHome && contains(target, runtimeHome)))
      )
    ) {
      throw new SandboxMountError(`sandbox.mounts target overlaps an automatic microsandbox mount: ${mount.target}`)
    }
  }

  const env = { ...runtimeHomeEnvironment(opts.runtimeId, runtimeHome, opts.explicitEnv, hostEnv), ...credentials?.env }
  credentialStep.protectEnv(env)
  for (const name of HOST_IPC_ENV) delete env[name]
  // Drop ambient Docker client settings, but keep explicit guest config, including materialized registry config.
  for (const name of [
    'TESTCONTAINERS_HOST_OVERRIDE',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS',
    'DOCKER_TLS_VERIFY'
  ]) {
    if (opts.explicitEnv?.[name] === undefined) delete env[name]
  }
  for (const { envVar } of opts.runtime ? runtimeExecutableHints(opts.runtime) : []) {
    if (opts.explicitEnv?.[envVar] === undefined) delete env[envVar]
  }
  env.PATH = opts.explicitEnv?.PATH ?? IMAGE_PATH
  env.TMPDIR = env.TMP = env.TEMP = '/tmp'
  env.CLAUDE_TMPDIR = env.CLAUDE_CODE_TMPDIR = '/tmp'
  env.XDG_RUNTIME_DIR = join(runtimeHome, '.run')
  if (existsSync(env.XDG_RUNTIME_DIR) && !lstatSync(env.XDG_RUNTIME_DIR).isDirectory()) {
    throw new Error('microsandbox private XDG runtime path must be a real directory')
  }
  mkdirSync(env.XDG_RUNTIME_DIR, { recursive: true, mode: 0o700 })
  env[AGENT_CHANNEL_SOCKET_ENV] = SANDBOX_TUNNEL_PATHS.agent
  const mounts = [...automatic, ...configured]
  const protectedSourcesForLaunch = protectedCredentials?.sources.map((path) => canonicalPath(path, hostEnv)) ?? []
  const exposes = ({ source }: SandboxMount) => protectedSourcesForLaunch.some((path) => contains(source, path))
  if (configured.some(exposes))
    throw new SandboxMountError('sandbox.mounts would expose a protected host credential source')
  if (automatic.some(exposes))
    throw new Error('an automatic microsandbox mount would expose a protected host credential source')
  const credentialProfile = sharedCredentialProfile(opts.runtimeId, opts.runtime)
  const claudeRuntime = Boolean(opts.runtime && isClaudeRuntimeDef(opts.runtime))
  const claudeSettings = claudeRuntime ? prepareClaudeProtectedSettings(scopeDir, env) : undefined
  const privateStateTargets = [
    ...(protectedCredentials?.seedExclusions.map((path) => join(runtimeHome, path)) ?? []),
    ...(credentialProfile === 'codex'
      ? [join(runtimeHome, '.codex')]
      : claudeRuntime
        ? [join(runtimeHome, '.claude'), join(runtimeHome, '.claude.json')]
        : [])
  ]
  // The state directory is read-only to the model's tools and only its secrets are denied (privateRuntimeState);
  // the whole directory still guards the overlap check above.
  const runtimeState =
    credentialProfile === 'codex'
      ? privateRuntimeState(join(runtimeHome, '.codex'), CODEX_STATE_SECRETS)
      : claudeRuntime
        ? privateRuntimeState(join(runtimeHome, '.claude'), CLAUDE_STATE_SECRETS)
        : { readOnly: [], secret: [] }
  const stateDirs = new Set([join(runtimeHome, '.codex'), join(runtimeHome, '.claude')])
  const privateState = [
    ...privateStateTargets
      .filter((path) => !stateDirs.has(path))
      .filter(existsSync)
      .map((path) => realpathSync(path)),
    ...runtimeState.secret
  ]
  const credentialSources = [...(credentials?.writablePaths ?? []), ...privateState].map((path) =>
    existsSync(path) ? realpathSync(path) : path
  )
  const providerFiles = claudeSettings ? claudeProviderCredentialFiles(env, opts.cwd).map(({ path }) => path) : []
  for (const { target } of configured) {
    if ([...privateStateTargets, ...providerFiles].some((path) => contains(path, target) || contains(target, path))) {
      throw new SandboxMountError(`sandbox.mounts target overlaps protected runtime state: ${target}`)
    }
  }
  for (const path of providerFiles) {
    const mount = mounts
      .filter(({ target }) => contains(target, path))
      .sort((a, b) => b.target.length - a.target.length)[0]
    if (mount) credentialSources.push(join(mount.source, relative(mount.target, path)))
  }
  const protectedCredentialRoots = compactReadRoots([
    ...privateState,
    ...providerFiles,
    ...mounts.flatMap(({ source, target }) =>
      credentialSources.flatMap((path) =>
        contains(source, path) ? [join(target, relative(source, path))] : contains(path, source) ? [target] : []
      )
    )
  ])
  const readOnlyStateRoots = runtimeState.readOnly
  const sharedWriteRoots = configured
    .filter(
      ({ mode, target }) =>
        mode !== 'readonly' &&
        ![...protectedCredentialRoots, ...readOnlyStateRoots].some((root) => contains(root, target))
    )
    .map(({ target }) => target)
  const gitMetadataWriteRoots = sessionDisk
    ? (opts.sessionGitDirs ?? []).filter(onSessionDisk)
    : runtimeGitMetadataRoots(scopeDir, opts.trustedPrimaryCheckout, sessionDir).filter((path) =>
        mounts.some(({ target, mode }) => mode !== 'readonly' && contains(target, path))
      )
  if (credentialProfile === 'codex') {
    applyCodexPermissionProfile(env, {
      protectedRoots: protectedCredentialRoots,
      readOnlyRoots: readOnlyStateRoots,
      ...(sessionDir
        ? { sessionGitMetadataRoots: gitMetadataWriteRoots }
        : { writableGitMetadataRoots: gitMetadataWriteRoots }),
      ...(sessionDir || (opts.hostKey && hostKeySessionKey(opts.hostKey)) ? { sessionHomeRoot: runtimeHome } : {}),
      sharedWriteRoots,
      allowModelToolUnixSockets: opts.allowModelToolUnixSockets === true,
      disableUnifiedExec: true
    })
  }
  return {
    env,
    inheritProcessEnv: false,
    gitMetadataWriteRoots,
    runtimeHome,
    toolSandbox: {
      protectedCredentialRoots,
      ...(readOnlyStateRoots.length > 0 ? { readOnlyStateRoots } : {}),
      ...(opts.allowModelToolUnixSockets ? { allowModelToolUnixSockets: true } : {}),
      ...(claudeSettings ? { claudeProtectedSettings: claudeSettings } : {}),
      ...(sharedWriteRoots.length > 0 ? { sharedWriteRoots } : {})
    },
    microsandbox: {
      mounts,
      workspaceRoot: scopeDir,
      ...(sessionDir && sessionDisk ? { sessionDisk: { target: sessionDir, sizeMiB: sessionDisk.sizeMiB } } : {}),
      ...(protectedCredentials ? { secrets: protectedCredentials.secrets } : {})
    }
  }
}
