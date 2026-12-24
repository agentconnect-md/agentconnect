import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  rmSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { home as hostHomeDir, runtimeStateLocations } from './probe.js'
import { extractOmpCredentials } from './omp-credentials.js'
import { MAX_SEED_FILE_BYTES } from './runtime-seeded-credentials.js'
import { withDescentSync } from '../shim/safe-descent.js'
import { readRegularFileSync, RegularFileError } from '../fs/regular-file.js'
import { looksLikePlaceholder } from '../credential-proxy/placeholder.js'
import { restoreProxiedDeepSeekKey, restoreProxiedFileKeys, restoreProxiedOmpKeys } from './proxied-key-restore.js'
import { isDeepSeekRuntime } from './model-provider-config.js'
import { probePackageCacheDir } from '../paths.js'
import type { RuntimeDef } from '../config/config-schema.js'
import type { RuntimeStateLocation } from './probe.js'

// The runtimes whose sign-in and config files an srt launch projects with the credential proxy's placeholders (github-app-git-credentials.md, Provider keys).
const PROJECTED_KEY_RUNTIMES = new Set(['pi-acp', 'grok-build', 'qwen-code', 'amp-acp', 'kimi', 'omp', 'cline'])

/** The files of a location a protecting launch may have projected, relative to it: the location itself when it is a file, else its seeded and non-OAuth sign-in files. */
function projectedKeyFiles(runtimeId: string, location: RuntimeStateLocation, destination: string): string[] {
  if (runtimeId === 'opencode') return ['opencode.json', 'opencode.jsonc']
  if (!PROJECTED_KEY_RUNTIMES.has(runtimeId)) return []
  let stat
  try {
    stat = lstatSync(destination)
  } catch {
    return []
  }
  if (stat.isFile()) return ['']
  if (!stat.isDirectory()) return []
  const seeded =
    location.seedFiles ??
    readdirSync(destination, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isRuntimeHomeSeedFile(entry.name))
      .map((entry) => entry.name)
  const signIns = (location.credentialFiles ?? []).filter((file) => file.format !== 'oauth').map((file) => file.path)
  return [...new Set([...seeded, ...signIns])]
}

const LEGACY_RUNTIME_STATE: Record<string, string[]> = {
  'claude-acp': ['.claude'],
  'codex-acp': ['.codex']
}

/** Persistent private user environment for an agent runtime while it is sandboxed. */
export function runtimeHomePath(scopeDir: string): string {
  return join(resolve(scopeDir), 'home')
}

function ensurePrivateDir(path: string): void {
  if (existsSync(path)) {
    const stat = lstatSync(path)
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`runtime HOME path is not a real directory: ${path}`)
    }
  }
  mkdirSync(path, { recursive: true, mode: 0o700 })
  try {
    chmodSync(path, 0o700)
  } catch {
    // Windows and unusual filesystems may not implement POSIX modes.
  }
}

function containedDestination(home: string, destination: string): string {
  if (isAbsolute(destination)) throw new Error(`runtime HOME destination must be relative: ${destination}`)
  const target = resolve(home, destination)
  const rel = relative(home, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`runtime HOME destination escapes the private HOME: ${destination}`)
  }
  return target
}

function assertNoDestinationSymlink(home: string, target: string): void {
  let current = home
  for (const part of relative(home, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    if (!existsSync(current)) return
    if (lstatSync(current).isSymbolicLink()) {
      throw new Error(`runtime HOME destination contains a symlink: ${current}`)
    }
  }
}

export function projectRuntimeHomeSeedFile(
  home: string,
  destination: string,
  source: string,
  project: (text: string, retained: boolean) => string | undefined
): void {
  const target = containedDestination(home, destination)
  assertNoDestinationSymlink(home, target)
  if (!existsSync(target) && !existsSync(source)) return
  const segments = relative(home, target).split(sep)
  const leaf = segments.pop()!
  withDescentSync(home, segments, (parent) => {
    const destination = join(parent, leaf)
    let retained = true
    let input: number
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    try {
      input = openSync(destination, flags)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      retained = false
      try {
        input = openSync(source, flags)
      } catch (error) {
        if (['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return
        throw error
      }
    }
    let original: string
    try {
      const stat = fstatSync(input)
      if (!stat.isFile() || stat.size > MAX_SEED_FILE_BYTES) {
        if (retained) throw new Error('runtime HOME credential source must be a small regular file')
        return
      }
      const bytes = Buffer.alloc(stat.size + 1)
      let length = 0
      while (length < bytes.length) {
        const count = readSync(input, bytes, length, bytes.length - length, length)
        if (!count) break
        length += count
      }
      if (length > stat.size) throw new Error('runtime HOME credential file changed during projection')
      original = bytes.subarray(0, length).toString('utf8')
    } finally {
      closeSync(input)
    }
    const content = project(original, retained)
    if (content === undefined) {
      if (retained) throw new Error('Cannot protect the existing private runtime credential file')
      return
    }
    if (retained && content === original) return
    const temporary = join(parent, `.credential-${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 })
      renameSync(temporary, destination)
    } finally {
      try {
        unlinkSync(temporary)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  })
}

// A retained private `.claude.json` carries per-project state and can outgrow the seed bound legitimately.
const MAX_PRIVATE_CONFIG_BYTES = 64 * 1024 * 1024

function projectedJson(source: string, keys: readonly string[]): string | undefined {
  const raw = readRegularFileSync(source, MAX_SEED_FILE_BYTES).toString('utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const sourceObject = parsed as Record<string, unknown>
  const projected: Record<string, unknown> = {}
  for (const key of keys) {
    if (Object.hasOwn(sourceObject, key)) projected[key] = sourceObject[key]
  }
  if (Object.keys(projected).length === 0) return undefined
  return `${JSON.stringify(projected)}\n`
}

function copySeedFile(
  source: string,
  destination: string,
  excludedDestinations: ReadonlySet<string>,
  seedJsonKeys?: readonly string[]
): void {
  if (excludedDestinations.has(destination)) return
  if (existsSync(destination)) {
    if (lstatSync(destination).isSymbolicLink()) {
      throw new Error(`runtime HOME destination contains a symlink: ${destination}`)
    }
    if (seedJsonKeys?.includes('primaryApiKey')) {
      try {
        const sourceStat = lstatSync(source)
        if (!sourceStat.isFile() || sourceStat.size > MAX_SEED_FILE_BYTES) return
        const projected = JSON.parse(projectedJson(source, ['primaryApiKey']) ?? '{}') as Record<string, unknown>
        const existing: unknown = JSON.parse(
          readRegularFileSync(destination, MAX_PRIVATE_CONFIG_BYTES).toString('utf8')
        )
        if (
          existing &&
          typeof existing === 'object' &&
          !Array.isArray(existing) &&
          // A credential-proxy placeholder an srt launch projected gives way to the host's key once that launch stops protecting it.
          (!Object.hasOwn(existing, 'primaryApiKey') ||
            looksLikePlaceholder(String((existing as Record<string, unknown>).primaryApiKey))) &&
          typeof projected.primaryApiKey === 'string' &&
          projected.primaryApiKey.trim()
        ) {
          writeFileSync(destination, `${JSON.stringify({ ...existing, primaryApiKey: projected.primaryApiKey })}\n`, {
            encoding: 'utf8',
            mode: 0o600
          })
        }
      } catch (error) {
        // A FIFO or device in place of either file fails like a symlink; otherwise the private config stays authoritative.
        if (error instanceof RegularFileError && error.reason === 'not-a-file') throw error
      }
    }
    return
  }
  let stat
  try {
    stat = lstatSync(source)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SEED_FILE_BYTES) return
  ensurePrivateDir(dirname(destination))
  try {
    if (seedJsonKeys) {
      const projected = projectedJson(source, seedJsonKeys)
      if (projected === undefined) return
      writeFileSync(destination, projected, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    } else {
      copyFileSync(source, destination, constants.COPYFILE_EXCL)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    throw error
  }
  try {
    chmodSync(destination, seedJsonKeys ? 0o600 : stat.mode & 0o700 ? stat.mode & 0o700 : 0o600)
  } catch {
    // Best effort; the private parent still prevents access by other users.
  }
}

// Seed only small top-level configuration files; runtime-generated state starts private.
export function isRuntimeHomeSeedFile(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    /\.(json|toml|ya?ml)$/.test(lower) ||
    /(^|[._-])(auth|credential|config|settings|account|profile|token|oauth|installation)([._-]|$)/.test(lower)
  )
}

function seedLocation(
  home: string,
  source: string,
  destination: string,
  excludedDestinations: ReadonlySet<string>,
  seedFiles?: readonly string[],
  seedJsonKeys?: readonly string[]
): void {
  let stat
  try {
    stat = lstatSync(source)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) return
  if (stat.isFile()) {
    copySeedFile(source, destination, excludedDestinations, seedJsonKeys)
    return
  }
  if (!stat.isDirectory()) return

  ensurePrivateDir(destination)
  if (seedFiles) {
    for (const file of seedFiles) {
      const sourceFile = containedDestination(source, file)
      const destinationFile = containedDestination(destination, file)
      assertNoDestinationSymlink(home, destinationFile)
      copySeedFile(sourceFile, destinationFile, excludedDestinations, seedJsonKeys)
    }
    return
  }
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (!entry.isFile() || !isRuntimeHomeSeedFile(entry.name)) continue
    copySeedFile(join(source, entry.name), join(destination, entry.name), excludedDestinations, seedJsonKeys)
  }
}

/** Initialize the runtime's conventional config locations from the real host HOME.
 * Existing private files always win, so later starts never overwrite agent state. */
export function prepareRuntimeHome(
  runtimeId: string,
  scopeDir: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
  targetHome?: string,
  excludedDestinations: readonly string[] = [],
  inheritCredentials = true,
  signInOnly = false
): string {
  const home = targetHome ? resolve(targetHome) : runtimeHomePath(scopeDir)
  ensurePrivateDir(home)
  const excluded = new Set(excludedDestinations.map((destination) => containedDestination(home, destination)))
  const inherited = inheritCredentials ? runtimeStateLocations(runtimeId, hostEnv) : []
  // Codex's whole configuration is seeded beside its sign-in, MCP servers included; Claude Code's seed is its sign-in state alone.
  const locations =
    signInOnly && runtimeId === 'codex-acp'
      ? inherited.map((location) => ({ ...location, seedFiles: ['auth.json'] }))
      : inherited
  const credentialDestinations = locations.flatMap((location) =>
    (location.credentialFiles ?? []).map((file) => containedDestination(home, join(location.destination, file.path)))
  )
  // rc.6-era native memory supported Claude and Codex and lived directly under
  // the agent root. Move only those historical paths before host seeding.
  if (!targetHome) {
    for (const entry of LEGACY_RUNTIME_STATE[runtimeId] ?? []) {
      const legacy = join(resolve(scopeDir), entry)
      const destination = join(home, entry)
      if (!existsSync(legacy) || existsSync(destination)) continue
      if (lstatSync(legacy).isSymbolicLink()) {
        throw new Error(`legacy runtime state is a symlink: ${legacy}`)
      }
      renameSync(legacy, destination)
    }
  }
  for (const location of locations) {
    const destination = containedDestination(home, location.destination)
    assertNoDestinationSymlink(home, destination)
    const locationExcluded = new Set([...excluded, ...credentialDestinations])
    seedLocation(home, location.source, destination, locationExcluded, location.seedFiles, location.seedJsonKeys)
    for (const file of location.credentialFiles ?? []) {
      const credentialDestination = join(destination, file.path)
      // An excluded login is shared through a link its credential step validates, so it is not seeded here.
      if (excluded.has(credentialDestination)) continue
      assertNoDestinationSymlink(home, credentialDestination)
      seedLocation(home, join(location.source, file.path), credentialDestination, excluded)
      if (file.format === 'dsh' || file.format === 'dsh-env')
        restoreProxiedDeepSeekKey(credentialDestination, join(location.source, file.path), file.format)
    }
    // Files a protecting launch projects are excluded then; any other launch restores their keys.
    for (const name of projectedKeyFiles(runtimeId, location, destination)) {
      const file = join(destination, name)
      if (excluded.has(file)) continue
      assertNoDestinationSymlink(home, file)
      restoreProxiedFileKeys(file, join(location.source, name))
    }
    if (runtimeId === 'omp' && !excluded.has(join(destination, 'agent.db'))) {
      if (existsSync(join(destination, 'agent.db')))
        restoreProxiedOmpKeys(destination, join(location.source, 'agent.db'))
      extractOmpCredentials(join(location.source, 'agent.db'), join(destination, 'agent.db'))
    }
  }
  // Seeding makes the runtime's state directory only from the host's, so a launch on its own credential needs it made here.
  for (const path of privateHomeDirs(runtimeId, home, hostEnv)) if (!lexists(path)) ensurePrivateDir(path)
  return home
}

function lexists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

const AMBIENT_STATE_ENV = new Set([
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'MUSE_PROJECTS_HOME',
  'MUSE_SESSIONS',
  'MUSE_AUTH_PATH',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'GEMINI_HOME',
  'ANTIGRAVITY_GEMINI_DIR',
  'CURSOR_CONFIG_DIR',
  'HERMES_HOME',
  'INTERPRETER_HOME',
  'KIRO_HOME',
  'ZEROCLAW_CONFIG_DIR',
  'ZEROCLAW_DATA_DIR',
  'AMP_SETTINGS_FILE',
  'PI_CODING_AGENT_DIR',
  'GROK_HOME',
  'GROK_AUTH_PATH',
  'QWEN_HOME',
  'QWEN_RUNTIME_DIR',
  'CLINE_DIR',
  'CLINE_DATA_DIR',
  'CLINE_PROVIDER_SETTINGS_PATH',
  'KIMI_CODE_HOME',
  'KIMI_SHARE_DIR',
  // Qoder (a Gemini-CLI fork) resolves its config + agents dirs from these; drop
  // the host values so the child falls back to the private HOME. Covers both the
  // international and CN brands plus the shared Gemini fallback.
  'QODER_CONFIG_DIR',
  'QODER_CLI_HOME',
  'QODERCN_CONFIG_DIR',
  'QODERCN_CLI_HOME',
  'GEMINI_CLI_HOME',
  // DeepSeek Harness state root; $DSH_PATH (the harness install location) is not
  // user state and stays inherited.
  'DSH_HOME',
  // OpenClaw state/config roots. The gateway connection overrides
  // ($OPENCLAW_GATEWAY_URL/_TOKEN/_PASSWORD) are credentials, not state — inherited.
  'OPENCLAW_HOME',
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_CONFIG_PATH'
])

function inheritedEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || AMBIENT_STATE_ENV.has(name)) continue
    // npm's ambient cache/userconfig overrides defeat HOME isolation. Explicit
    // runtime/agent env is merged later and may intentionally add them back.
    if (name.startsWith('NPM_CONFIG_') || name.startsWith('npm_config_')) continue
    out[name] = value
  }
  return out
}

/** Launcher caches a disposable probe HOME keeps across sweeps, or each rebuilds an install tree or re-fetches dsh-acp's runtime archive; probe launches only (see `hostPackageCache` in prepareRuntimeLaunch). */
export function hostPackageCacheEnv(
  command: string | undefined,
  hostEnv: NodeJS.ProcessEnv = process.env,
  runtimeId?: string,
  runtime?: RuntimeDef,
  daemonRoot?: string
): Record<string, string> {
  const env: Record<string, string> = {}
  if (command === 'npx') {
    // A daemon's own cache, so the sweep can drop the per-version trees a registry bump leaves behind.
    env.npm_config_cache = daemonRoot
      ? probePackageCacheDir(daemonRoot)
      : hostEnv.npm_config_cache || hostEnv.NPM_CONFIG_CACHE || join(hostHomeDir(hostEnv), '.npm')
  } else if (command === 'uvx') {
    const cacheHome = hostEnv.XDG_CACHE_HOME || join(hostHomeDir(hostEnv), '.cache')
    env.UV_CACHE_DIR = hostEnv.UV_CACHE_DIR || join(cacheHome, 'uv')
  }
  if ((runtimeId !== undefined || runtime !== undefined) && isDeepSeekRuntime(runtimeId ?? '', runtime)) {
    const cacheBase =
      (process.platform === 'win32' && hostEnv.LOCALAPPDATA) ||
      hostEnv.XDG_CACHE_HOME ||
      join(hostHomeDir(hostEnv), '.cache')
    env.DSH_ACP_CACHE_DIR = hostEnv.DSH_ACP_CACHE_DIR || join(cacheBase, 'dsh-acp')
  }
  return env
}

type RuntimePrivateEnv = (home: string, hostEnv: NodeJS.ProcessEnv) => Record<string, string>

const RUNTIME_PRIVATE_ENV: Record<string, RuntimePrivateEnv> = {
  'claude-acp': (home) => ({ CLAUDE_CONFIG_DIR: join(home, '.claude') }),
  'codex-acp': (home) => ({ CODEX_HOME: join(home, '.codex') }),
  'github-copilot-cli': (home) => ({ COPILOT_HOME: join(home, '.copilot') }),
  cursor: (home) => ({ CURSOR_CONFIG_DIR: join(home, '.cursor') }),
  'hermes-agent': (home) => ({ HERMES_HOME: join(home, '.hermes') }),
  hermes: (home) => ({ HERMES_HOME: join(home, '.hermes') }),
  'open-interpreter': (home) => ({
    INTERPRETER_HOME: join(home, '.openinterpreter'),
    CODEX_HOME: join(home, '.codex')
  }),
  'kiro-cli': (home) => ({ KIRO_HOME: join(home, '.kiro') }),
  zeroclaw: (home) => ({
    ZEROCLAW_CONFIG_DIR: join(home, '.zeroclaw'),
    ZEROCLAW_DATA_DIR: join(home, '.zeroclaw', 'data')
  }),
  // Pin global state even when CONFIG_DIR_NAME is customized. That variable may
  // still select the project-local directory, but auth always resolves through
  // the reviewed private-HOME link prepared by runtime-credentials.
  'qoder-cli': (home) => ({ QODER_CONFIG_DIR: join(home, '.qoder') }),
  'qoder-cli-cn': (home) => ({ QODERCN_CONFIG_DIR: join(home, '.qoder-cn') }),
  omp: (home) => ({ PI_CODING_AGENT_DIR: join(home, '.omp', 'agent') }),
  'pi-acp': (home) => ({ PI_CODING_AGENT_DIR: join(home, '.pi', 'agent') }),
  'grok-build': (home) => ({ GROK_HOME: join(home, '.grok'), GROK_AUTH_PATH: join(home, '.grok', 'auth.json') }),
  'qwen-code': (home) => ({ QWEN_HOME: join(home, '.qwen'), QWEN_RUNTIME_DIR: join(home, '.qwen') }),
  cline: (home) => ({
    CLINE_DIR: join(home, '.cline'),
    CLINE_DATA_DIR: join(home, '.cline', 'data')
  }),
  'amp-acp': (home, hostEnv) => {
    const env: Record<string, string> = {}
    if (hostEnv.AMP_SETTINGS_FILE) {
      env.AMP_SETTINGS_FILE = join(home, '.config', 'amp', basename(hostEnv.AMP_SETTINGS_FILE))
    }
    return env
  },
  'dsh-acp': (home) => ({ DSH_HOME: join(home, '.dsh') }),
  openclaw: (home) => ({ OPENCLAW_STATE_DIR: join(home, '.openclaw') }),
  kimi: (home, hostEnv) => {
    const env: Record<string, string> = {}
    if (hostEnv.KIMI_CODE_HOME) env.KIMI_CODE_HOME = join(home, '.kimi-code')
    if (hostEnv.KIMI_SHARE_DIR) env.KIMI_SHARE_DIR = join(home, '.kimi')
    return env
  }
}

/** Build the exact child environment. Host PATH/network/provider env survives, while
 * all conventional user state resolves below the private runtime HOME. */
export function runtimeHomeEnvironment(
  runtimeId: string,
  home: string,
  explicitEnv: Record<string, string> = {},
  hostEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  return {
    ...inheritedEnvironment(hostEnv),
    ...explicitEnv,
    ...privateHomeEnvironment(runtimeId, home, hostEnv),
    ...(process.platform === 'win32' ? { USERPROFILE: home } : {})
  }
}

/** Take back out of a sign-in-only home the configuration a protected API key is projected with, MCP servers included. */
export function dropProjectedConfig(home: string): void {
  rmSync(join(home, '.codex', 'config.toml'), { force: true })
}

/** The state directories directly below `home` that a runtime's variables name. */
export function privateHomeDirs(runtimeId: string, home: string, hostEnv: NodeJS.ProcessEnv = {}): string[] {
  return Object.entries(RUNTIME_PRIVATE_ENV[runtimeId]?.(home, hostEnv) ?? {})
    .filter(([name, path]) => !/_(PATH|FILE)$/.test(name) && dirname(path) === home)
    .map(([, path]) => path)
}

/** The variables alone that move a runtime's user state below `home`, on whichever machine that is. */
export function privateHomeEnvironment(
  runtimeId: string,
  home: string,
  hostEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    ...(RUNTIME_PRIVATE_ENV[runtimeId]?.(home, hostEnv) ?? {})
  }
}
