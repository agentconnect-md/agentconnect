import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import stripJsonComments from 'strip-json-comments'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { prepareRuntimeLaunch, type PreparedRuntimeLaunch } from './prepare.js'
import { readRegularFileSync } from '../fs/regular-file.js'
import { MAX_SEED_FILE_BYTES } from '../runtimes/runtime-seeded-credentials.js'
import type { SandboxMechanism } from '../acp/sandbox.js'
import type { SpawnFile } from '../acp/spawn-driver.js'
import type { HostKey } from '../acp/host-key.js'
import {
  describeRuntime,
  runtimeMemoryCapabilities,
  runtimeMemoryDisabledEnv,
  runtimeMemoryPolicyId
} from '../memory/runtime/capabilities.js'
import { MemoryProviderUnavailableError, type MemoryProviderKind } from '../memory/provider.js'
import type { RuntimeDef, SandboxMount } from '../config/config-schema.js'
import type { PrivateRuntimeState } from '../runtimes/private-runtime-state.js'
import { CLAUDE_PROFILE_ENV, isClaudeRuntimeDef } from '../runtime-defs/claude-runtime.js'
import { runtimeExecutableHints } from '../runtime-defs/executable-hints.js'
import { resolveCommandPath } from '../runtimes/probe.js'
import { resolveTrustedExecutable, trustedRuntimeReadRoots } from '../runtimes/read-roots.js'
import { isRecognizedCredentialEnv, type MicrosandboxCredentials } from '../microsandbox/secrets.js'

export interface ComposedRuntimeLaunch {
  runtime: RuntimeDef
  launch: PreparedRuntimeLaunch
  /** Generated policy files a runtime on another filesystem reads, written there by the launch's driver. */
  policyFiles?: SpawnFile[]
}

export function runtimeSandboxReadRoots(
  runtime: RuntimeDef,
  stateSourceEnv: NodeJS.ProcessEnv = process.env
): { readRoots: string[]; runtimeExecutable: string; hintExecutables: Record<string, string> } {
  const trustedRuntimeEnv: NodeJS.ProcessEnv = {
    ...stateSourceEnv,
    ...Object.fromEntries(runtime.env.map((entry) => [entry.name, entry.value]))
  }
  // A hint resolves against the host PATH, so carve it back or the child spawns a path the sandbox hides.
  const hintCommands = runtimeExecutableHints(runtime).flatMap(({ envVar, command }) => {
    const effective = trustedRuntimeEnv[envVar] || resolveCommandPath(command, trustedRuntimeEnv)
    return effective ? [{ envVar, command: effective }] : []
  })
  return {
    readRoots: trustedRuntimeReadRoots({
      runtime,
      hostEnv: stateSourceEnv,
      executableCommands: hintCommands.map(({ command }) => command)
    }),
    runtimeExecutable: resolveTrustedExecutable(runtime.command, trustedRuntimeEnv),
    hintExecutables: Object.fromEntries(
      hintCommands.map(({ envVar, command }) => [envVar, resolveTrustedExecutable(command, trustedRuntimeEnv)])
    )
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertGeneratedDestination(root: string, destination: string): void {
  const trustedRoot = resolve(root)
  const target = resolve(destination)
  const rel = relative(trustedRoot, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`generated runtime policy escapes the agent root: ${destination}`)
  }

  let current = trustedRoot
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part)
    if (!existsSync(current)) break
    if (lstatSync(current).isSymbolicLink()) {
      throw new Error(`generated runtime policy destination contains a symlink: ${current}`)
    }
  }
}

function atomicPrivateWrite(root: string, destination: string, content: string): void {
  assertGeneratedDestination(root, destination)
  const parent = dirname(destination)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  assertGeneratedDestination(root, destination)

  const temp = join(parent, `.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, destination)
    chmodSync(destination, 0o600)
  } catch (error) {
    try {
      unlinkSync(temp)
    } catch {
      // The temp may not have been created or may already have been renamed.
    }
    throw error
  }
}

function memoryUnavailable(runtime: RuntimeDef, runtimeId: string, provider: MemoryProviderKind): never {
  throw new MemoryProviderUnavailableError(
    `${provider} memory is not supported for this runtime (off-switch unverified): ${describeRuntime(runtime, runtimeId)}; use managed or register a verified runtime-memory policy`
  )
}

function sanitizeHermesConfig(scopeDir: string, launch: PreparedRuntimeLaunch): void {
  const hermesHome = launch.env.HERMES_HOME
  if (!hermesHome) throw new Error('private Hermes launch did not produce HERMES_HOME')
  const path = join(hermesHome, 'config.yaml')
  assertGeneratedDestination(scopeDir, path)

  let raw: string | undefined
  try {
    // HERMES_HOME is inside the runtime HOME, which the runtime can write: refuse a FIFO rather than wait on it.
    raw = readRegularFileSync(path, MAX_SEED_FILE_BYTES).toString('utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let config: Record<string, unknown> = {}
  if (raw !== undefined) {
    const parsed = parseYaml(raw) as unknown
    if (parsed !== null && !isObject(parsed)) throw new Error('Hermes config.yaml must contain a YAML object')
    config = parsed ?? {}
  }
  if (config.memory !== undefined && !isObject(config.memory)) {
    throw new Error('Hermes config.yaml memory must contain a YAML object')
  }
  config.memory = {
    ...(config.memory ?? {}),
    memory_enabled: false,
    user_profile_enabled: false,
    provider: ''
  }
  atomicPrivateWrite(scopeDir, path, stringifyYaml(config))
}

function writeOmpOverlay(scopeDir: string): string {
  const path = join(resolve(scopeDir), '.agentconnect', 'runtime-policy', 'omp-memory-off.yml')
  atomicPrivateWrite(scopeDir, path, stringifyYaml({ memory: { backend: 'off' } }))
  return path
}

const QWEN_SYSTEM_SETTINGS_ENV = 'QWEN_CODE_SYSTEM_SETTINGS_PATH'
const QWEN_SYSTEM_DEFAULTS_ENV = 'QWEN_CODE_SYSTEM_DEFAULTS_PATH'
const QWEN_SYSTEM_SETTINGS_FILE = 'qwen-system-settings.json'

/** Where qwen-code reads its system settings on a platform when no variable names another file. */
function qwenSystemSettingsDefault(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return '/Library/Application Support/QwenCode/settings.json'
  if (platform === 'win32') return 'C:\\ProgramData\\qwen-code\\settings.json'
  return '/etc/qwen-code/settings.json'
}

/** A machine's own system settings with qwen-code's memory and its dream off; that scope outranks user and workspace settings. */
function qwenSystemSettings(existing?: string): string {
  let settings: unknown = {}
  if (existing !== undefined) {
    try {
      settings = JSON.parse(stripJsonComments(existing))
    } catch {
      settings = undefined
    }
  }
  if (!isObject(settings)) throw new Error('Qwen Code system settings must contain a JSON object')
  const memory = isObject(settings.memory) ? settings.memory : {}
  return JSON.stringify({
    ...settings,
    memory: { ...memory, enableManagedAutoMemory: false, enableManagedAutoDream: false }
  })
}

/** Point a qwen-code launch at system settings that turn its memory off: on this disk, or carried to a runtime that reads another filesystem. */
function applyQwenMemoryOff(
  launch: PreparedRuntimeLaunch,
  opts: { scopeDir: string; trustedEnv?: NodeJS.ProcessEnv; launchDir?: string }
): SpawnFile[] {
  // No trusted environment: a VM, a pod and an executor are Linux and see none of this machine's variables or system files.
  const local = opts.trustedEnv !== undefined
  const path = local && process.platform === 'win32' ? win32 : posix
  // Daemon-owned variables alone name the file read below: the launch's own could name any file here and have it copied to where a sandbox reads.
  const replaced =
    opts.trustedEnv?.[QWEN_SYSTEM_SETTINGS_ENV] || qwenSystemSettingsDefault(local ? process.platform : 'linux')
  // qwen-code looks for its system defaults beside the system settings, so the move would take them along.
  launch.env[QWEN_SYSTEM_DEFAULTS_ENV] ||=
    opts.trustedEnv?.[QWEN_SYSTEM_DEFAULTS_ENV] || path.join(path.dirname(replaced), 'system-defaults.json')
  if (opts.launchDir !== undefined) {
    launch.env[QWEN_SYSTEM_SETTINGS_ENV] = posix.join(opts.launchDir, QWEN_SYSTEM_SETTINGS_FILE)
    return [{ root: opts.launchDir, relPath: [QWEN_SYSTEM_SETTINGS_FILE], content: qwenSystemSettings() }]
  }
  let existing: string | undefined
  if (local) {
    try {
      existing = readRegularFileSync(replaced, MAX_SEED_FILE_BYTES).toString('utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  // The real path: a sandbox or a VM is given the agent root's canonical directories, not a link that leads to them.
  const scopeDir = realpathSync(resolve(opts.scopeDir))
  const file = join(scopeDir, '.agentconnect', 'runtime-policy', QWEN_SYSTEM_SETTINGS_FILE)
  atomicPrivateWrite(scopeDir, file, qwenSystemSettings(existing))
  launch.env[QWEN_SYSTEM_SETTINGS_ENV] = file
  return []
}

/** Compose the complete per-runtime memory launch mutation. Runtime/home env is
 * prepared first; verified memory env/argv/generated-file controls are applied
 * last so operator config cannot silently re-enable persistent harness memory. */
export function composeRuntimeLaunch(opts: {
  runtimeId: string
  runtime: RuntimeDef
  provider: MemoryProviderKind
  scopeDir: string
  cwd: string
  hostKey?: HostKey
  explicitEnv?: Record<string, string>
  inheritRuntimeCredentials?: boolean
  stateSourceEnv?: NodeJS.ProcessEnv
  hostEnv?: NodeJS.ProcessEnv
  isolateHome?: boolean
  runInSandbox: boolean
  daemonRoot?: string
  agentsRoot?: string
  /** Additional daemon-owned code/socket/config paths required by trusted
   * descendants such as the AgentConnect MCP bridge. */
  runtimeReadRoots?: string[]
  /** Operator-declared writable `sandbox.mounts`, already normalized. */
  runtimeWriteRoots?: string[]
  trustedWorkspaceWriteRoots?: string[]
  trustedPrimaryCheckout?: string
  sandboxMechanism?: SandboxMechanism
  mcpSocketPath?: string
  allowModelToolUnixSockets?: boolean
  /** True in --k8s: the runtime runs in a sandbox pod, so this daemon's env must not travel. */
  k8s?: boolean
  /** A pod's or an executor's directory for generated policy files, which only the launch's driver can write. */
  policyFileLaunchDir?: string
  /** Probe launches only — keep npx/uvx on the host package cache. */
  hostPackageCache?: boolean
  microsandbox?: {
    mounts: SandboxMount[]
    homeKey?: HostKey
    trustedSessionDir?: string
    trustedMounts?: SandboxMount[]
  }
  /** A session placed on another machine: its HOME there (see prepareRuntimeLaunch). */
  executor?: { home: string; codexState?: PrivateRuntimeState }
  /** A session whose clones are off this disk: their `.git` where they are (see prepareRuntimeLaunch). */
  sessionGitDirs?: string[]
  /** A confined session launched through the SRT-wrapped shim rooted here (see prepareRuntimeLaunch). */
  srtShim?: { runtimeRoot: string }
  /** An srt launch's host provider keys behind credential-proxy placeholders (see prepareRuntimeLaunch). */
  ambientCredentials?: MicrosandboxCredentials
}): ComposedRuntimeLaunch {
  const policyId = runtimeMemoryPolicyId(opts.runtime, opts.runtimeId)
  const capabilities = runtimeMemoryCapabilities(opts.runtime, opts.runtimeId)

  if (opts.provider === 'native' && !capabilities.native) {
    memoryUnavailable(opts.runtime, opts.runtimeId, opts.provider)
  }
  if ((opts.provider === 'none' || opts.provider === 'external') && !capabilities.none) {
    memoryUnavailable(opts.runtime, opts.runtimeId, opts.provider)
  }

  const protectedMemory = opts.provider !== 'native'
  const stateSourceEnv = opts.stateSourceEnv ?? opts.hostEnv ?? process.env
  // externalExecution can never launch sandboxed — skip executable resolution so
  // prepareRuntimeLaunch reports the refusal instead of a resolution failure.
  const sandboxAccess =
    opts.runInSandbox && !opts.microsandbox && !opts.executor && opts.runtime.externalExecution !== true
      ? runtimeSandboxReadRoots(opts.runtime, stateSourceEnv)
      : undefined
  const launch = prepareRuntimeLaunch({
    ...(opts.microsandbox ? { microsandbox: { ...opts.microsandbox, nativeMemory: opts.provider === 'native' } } : {}),
    ...(opts.k8s === true ? { k8s: true } : {}),
    ...(opts.executor ? { executor: opts.executor } : {}),
    ...(opts.sessionGitDirs ? { sessionGitDirs: opts.sessionGitDirs } : {}),
    ...(opts.srtShim ? { srtShim: opts.srtShim } : {}),
    ...(opts.ambientCredentials ? { ambientCredentials: opts.ambientCredentials } : {}),
    runtimeId: opts.runtimeId,
    runtime: opts.runtime,
    scopeDir: opts.scopeDir,
    cwd: opts.cwd,
    hostKey: opts.hostKey,
    runInSandbox: opts.runInSandbox,
    isolateHome: opts.isolateHome || (protectedMemory && policyId === 'hermes-agent'),
    explicitEnv: opts.explicitEnv,
    inheritRuntimeCredentials: opts.inheritRuntimeCredentials,
    stateSourceEnv,
    hostEnv: opts.hostEnv,
    daemonRoot: opts.daemonRoot,
    agentsRoot: opts.agentsRoot,
    trustedRuntimeReadRoots: [...(sandboxAccess?.readRoots ?? []), ...(opts.runtimeReadRoots ?? [])],
    trustedWorkspaceWriteRoots: opts.trustedWorkspaceWriteRoots,
    trustedOperatorWriteRoots: opts.runtimeWriteRoots,
    trustedPrimaryCheckout: opts.trustedPrimaryCheckout,
    sandboxMechanism: opts.sandboxMechanism,
    mcpSocketPath: opts.mcpSocketPath,
    allowModelToolUnixSockets: opts.allowModelToolUnixSockets,
    ...(opts.hostPackageCache ? { hostPackageCache: true as const } : {})
  })
  // Pin each carved-back executable so the child never resolves a hint to a path outside the sandbox.
  for (const [envVar, executable] of Object.entries(sandboxAccess?.hintExecutables ?? {})) {
    if (!launch.env[envVar]) launch.env[envVar] = executable
  }
  // A placed launch carries no runtime credential from the definition either (§8).
  const runtimeEnv = opts.executor
    ? opts.runtime.env.filter(({ name }) => !isRecognizedCredentialEnv(opts.runtimeId, opts.runtime, name))
    : opts.runtime.env
  const composed: RuntimeDef = {
    ...opts.runtime,
    command: sandboxAccess?.runtimeExecutable ?? opts.runtime.command,
    args: [...opts.runtime.args],
    // AcpHost merges runtime.env before launch.env. Filter here as well as in
    // prepareRuntimeLaunch so omission cannot restore a disabled profile selector.
    env:
      opts.runInSandbox && isClaudeRuntimeDef(opts.runtime)
        ? runtimeEnv.filter(({ name }) => !CLAUDE_PROFILE_ENV.some((profileName) => profileName === name))
        : [...runtimeEnv]
  }

  if (!protectedMemory) return { runtime: composed, launch }

  let policyFiles: SpawnFile[] = []
  try {
    // A placed launch inherits nothing, so its own env is all the runtime reads.
    const effectiveEnv: NodeJS.ProcessEnv = { ...(opts.executor ? {} : (opts.hostEnv ?? process.env)), ...launch.env }
    Object.assign(launch.env, runtimeMemoryDisabledEnv(opts.runtime, effectiveEnv, opts.runtimeId) ?? {})
    // Both policies are a file written on this disk, which a runtime on another machine cannot read.
    if (opts.executor && (policyId === 'hermes-agent' || policyId === 'omp')) {
      throw new MemoryProviderUnavailableError(
        `${describeRuntime(opts.runtime, opts.runtimeId)} keeps its memory off-switch in a file this daemon writes, which a session on another machine cannot read`
      )
    }

    if (policyId === 'hermes-agent') sanitizeHermesConfig(opts.scopeDir, launch)
    if (policyId === 'open-interpreter') composed.args.push('--disable', 'memories')
    if (policyId === 'omp') composed.args.push('--config', writeOmpOverlay(opts.scopeDir))
    if (policyId === 'qwen-code') {
      const otherFilesystem = opts.k8s === true || opts.executor !== undefined
      if (otherFilesystem && opts.policyFileLaunchDir === undefined) {
        throw new MemoryProviderUnavailableError(
          `${describeRuntime(opts.runtime, opts.runtimeId)} keeps its memory off-switch in a file, and this launch names no directory for it on the runtime's filesystem`
        )
      }
      // This daemon's environment and the runtime's definition, as runtimeSandboxReadRoots trusts them; never the agent's variables.
      const trustedEnv: NodeJS.ProcessEnv = {
        ...stateSourceEnv,
        ...Object.fromEntries(opts.runtime.env.map(({ name, value }) => [name, value]))
      }
      policyFiles = applyQwenMemoryOff(launch, {
        scopeDir: opts.scopeDir,
        ...(otherFilesystem || opts.microsandbox ? {} : { trustedEnv }),
        ...(otherFilesystem ? { launchDir: opts.policyFileLaunchDir } : {})
      })
    }
  } catch (error) {
    if (error instanceof MemoryProviderUnavailableError) throw error
    throw new MemoryProviderUnavailableError(error instanceof Error ? error.message : String(error))
  }

  return { runtime: composed, launch, ...(policyFiles.length > 0 ? { policyFiles } : {}) }
}
