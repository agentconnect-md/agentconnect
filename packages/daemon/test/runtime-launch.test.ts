import { afterEach, describe, expect, it } from 'vitest'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { effectiveRunInSandbox, prepareRuntimeLaunch, privateRuntimeHomeFor } from '../src/launch/prepare.js'
import { composeRuntimeLaunch, runtimeSandboxReadRoots } from '../src/launch/compose.js'
import { agentHostKey, hostKeyDirName, sessionHostKey } from '../src/acp/host-key.js'
import { sandboxTempDirFor, SANDBOX_TEMP_DIR_ENV } from '../src/acp/sandbox-temp.js'
import { codexLaunchProfiles } from '../src/acp/codex-permission-profiles.js'
import { DROP_SIGN_IN_LINKS_ENV } from '../src/shim/sign-in-links.js'
import { runtimeMemoryCapabilities } from '../src/memory/runtime/capabilities.js'
import { MemoryProviderUnavailableError } from '../src/memory/provider.js'
import { normalizeSandboxMounts } from '../src/runtimes/read-roots.js'
import { probePackageCacheDir } from '../src/paths.js'
import type { RuntimeDef } from '../src/config/config-schema.js'
import { fifoWriter, killFifoWriters, mkfifo } from './fifo-support.js'

afterEach(killFifoWriters)

function fixture(): { scopeDir: string; cwd: string; hostHome: string } {
  const root = mkdtempSync(join(tmpdir(), 'ac-runtime-launch-'))
  const scopeDir = join(root, 'agent')
  const cwd = join(scopeDir, 'workspace')
  const hostHome = join(root, 'host-home')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(hostHome)
  return { scopeDir, cwd, hostHome }
}

/** Every Codex profile's filesystem table, rendered as `permissions.<id>.filesystem={ "path" = "access", … }`. */
function profileTables(env: Record<string, string>): string[] {
  return Object.entries(codexLaunchProfiles(env)!).flatMap(([id, profile]) =>
    profile.filesystem
      ? [
          `permissions.${id}.filesystem={ ${Object.entries(profile.filesystem)
            .map(([path, access]) => `${JSON.stringify(path)} = ${JSON.stringify(access)}`)
            .join(', ')} }`
        ]
      : []
  )
}

/** The inner Codex agent profile's filesystem table, which is also its exec sandbox's writable set. */
function agentFilesystem(env: Record<string, string>): string {
  return profileTables(env).find((value) =>
    value.startsWith('permissions.agentconnect-protected-workspace.filesystem=')
  )!
}

/** One launch's env or write roots without the per-host temp directory, so two hosts stay comparable. */
function withoutTempDir(env: Record<string, string>): Record<string, string>
function withoutTempDir(roots: string[]): string[]
function withoutTempDir(value: Record<string, string> | string[]): Record<string, string> | string[] {
  if (Array.isArray(value)) return value.filter((path) => !/[\\/]t[\\/][0-9a-f]{8}$/.test(path))
  const rest = { ...value }
  for (const name of ['TMPDIR', 'CLAUDE_TMPDIR', 'CLAUDE_CODE_TMPDIR', SANDBOX_TEMP_DIR_ENV]) delete rest[name]
  return rest
}

function coveredBy(paths: string[], target: string): boolean {
  return paths.some((root) => {
    const rel = relative(root, target)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  })
}

/** A session host whose session runs on another machine of the group. */
const PLACED = sessionHostKey('bot-a', 'slack:C1:placed')
/** Its HOME there, in that machine's coordinates. */
const PLACED_HOME = `/srv/agentconnect/sessions/${hostKeyDirName(PLACED)}/home`

describe('prepareRuntimeLaunch', () => {
  it('uses organization credentials without reading or migrating a host login', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const loginDir = join(hostHome, '.claude')
    mkdirSync(loginDir)
    const login = join(loginDir, '.credentials.json')
    writeFileSync(login, 'example-local-login')
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'node', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      daemonRoot: dirname(scopeDir),
      runInSandbox: true,
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      inheritRuntimeCredentials: false,
      explicitEnv: { ANTHROPIC_API_KEY: 'organization-key' },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })
    expect(launch.env.ANTHROPIC_API_KEY).toBe('organization-key')
    expect(launch.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined()
    expect(readFileSync(login, 'utf8')).toBe('example-local-login')
    expect(lstatSync(login).isSymbolicLink()).toBe(false)
    expect(existsSync(join(launch.runtimeHome!, '.claude', '.credentials.json'))).toBe(false)
    rmSync(dirname(scopeDir), { recursive: true, force: true })
  })

  it("drops the link an earlier launch made to this machine's sign-in once the launch carries its own credential", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    mkdirSync(join(hostHome, '.codex'))
    const login = join(hostHome, '.codex', 'auth.json')
    writeFileSync(login, '{"auth_mode":"chatgpt"}')
    const base = {
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: sessionHostKey('agent-a', 'slack:T1:C1:1700000000.000100'),
      daemonRoot: dirname(scopeDir),
      runInSandbox: true,
      sandboxMechanism: 'bwrap' as const,
      credentialPlatform: 'linux' as const,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }
    const inherited = prepareRuntimeLaunch(base)
    const link = join(inherited.runtimeHome!, '.codex', 'auth.json')
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    // Codex prefers a stored login over the key its launch carries, so the link must not survive the switch.
    const keyed = prepareRuntimeLaunch({ ...base, inheritRuntimeCredentials: false })
    expect(keyed.runtimeHome).toBe(inherited.runtimeHome)
    expect(existsSync(link)).toBe(false)
    // A first launch on its own credential seeds nothing from the host, and still gets the state directory Codex requires.
    const other = fixture()
    const fresh = prepareRuntimeLaunch({
      ...base,
      scopeDir: other.scopeDir,
      cwd: other.cwd,
      daemonRoot: dirname(other.scopeDir),
      inheritRuntimeCredentials: false
    })
    expect(statSync(fresh.env.CODEX_HOME!).isDirectory()).toBe(true)
    expect(existsSync(join(fresh.env.CODEX_HOME!, 'auth.json'))).toBe(false)
    expect(readFileSync(login, 'utf8')).toBe('{"auth_mode":"chatgpt"}')
    rmSync(dirname(scopeDir), { recursive: true, force: true })
    rmSync(dirname(other.scopeDir), { recursive: true, force: true })
  })

  // The grant only exists in the child's argv otherwise; a spawn log line reads it from here.
  it('reports the Git metadata it reopened, on every launch shape', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const base = {
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      daemonRoot: dirname(scopeDir),
      credentialPlatform: 'linux' as const,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }
    // A scratch workspace has no `.git`: nothing to reopen, and the field says so rather than lying.
    expect(prepareRuntimeLaunch({ ...base, runInSandbox: false }).gitMetadataWriteRoots).toEqual([])

    const primaryGit = join(cwd, '.git')
    mkdirSync(primaryGit)
    expect(prepareRuntimeLaunch({ ...base, runInSandbox: false }).gitMetadataWriteRoots).toEqual([
      realpathSync(primaryGit)
    ])
    expect(
      prepareRuntimeLaunch({ ...base, runInSandbox: true, sandboxMechanism: 'bwrap' }).gitMetadataWriteRoots
    ).toEqual([realpathSync(primaryGit)])
  })

  it('inherits the daemon environment and creates no private HOME when the effective sandbox is off', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: false,
      explicitEnv: { AGENT_VALUE: 'yes' },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(launch).toEqual({ env: { AGENT_VALUE: 'yes' }, inheritProcessEnv: true, gitMetadataWriteRoots: [] })
    expect(existsSync(join(scopeDir, 'home'))).toBe(false)
  })

  it('uses a private HOME only for an effective sandboxed launch', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const customClaudeConfig = join(dirname(hostHome), 'host-claude-config')
    const identityTokenFile = join(hostHome, 'identity.jwt')
    const awsWebIdentityTokenFile = join(hostHome, 'aws-web-identity.jwt')
    mkdirSync(customClaudeConfig)
    writeFileSync(
      join(customClaudeConfig, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: 'seeded-settings-secret' } })
    )
    writeFileSync(
      join(customClaudeConfig, '.claude.json'),
      JSON.stringify({
        additionalModelOptionsCache: [{ value: 'custom-fable', label: 'Custom Fable', description: 'test' }],
        // First-start bookkeeping travels; the CLI then exits before its startup OAuth refresh leaves (probe.ts).
        firstStartTime: '2026-01-01T00:00:00.000Z',
        migrationVersion: 14,
        opusProMigrationComplete: true,
        seenNotifications: {},
        source: 'do-not-copy-custom-config-dir',
        projects: { '/host/project': { allowedTools: ['Bash'] } },
        mcpServers: { host: { command: 'do-not-copy' } },
        oauthAccount: { emailAddress: 'do-not-copy@example.test' }
      })
    )
    writeFileSync(
      join(hostHome, '.claude.json'),
      JSON.stringify({
        additionalModelOptionsCache: [{ value: 'root-fable', label: 'Root Fable', description: 'test' }],
        mcpToken: 'do-not-copy-global-secret'
      })
    )
    writeFileSync(identityTokenFile, 'trusted-parent-identity-token')
    writeFileSync(awsWebIdentityTokenFile, 'trusted-parent-aws-token')
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      explicitEnv: {
        AGENT_VALUE: 'yes',
        ANTHROPIC_IDENTITY_TOKEN_FILE: identityTokenFile,
        AWS_WEB_IDENTITY_TOKEN_FILE: awsWebIdentityTokenFile,
        SSH_AUTH_SOCK: '/run/user/1000/ssh-agent.sock',
        DOCKER_HOST: 'unix:///run/docker.sock',
        BUILDKIT_HOST: 'tcp://builder.example.test:1234'
      },
      hostEnv: {
        HOME: hostHome,
        CLAUDE_CONFIG_DIR: customClaudeConfig,
        PATH: '/usr/bin',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'
      }
    })

    expect(launch.inheritProcessEnv).toBe(false)
    expect(launch.runtimeHome).toBe(join(scopeDir, 'home'))
    expect(launch.env.HOME).toBe(join(scopeDir, 'home'))
    expect(launch.env.AGENT_VALUE).toBe('yes')
    expect(launch.env.XDG_RUNTIME_DIR).toBe(realpathSync(join(scopeDir, 'home', '.run')))
    expect(statSync(launch.env.XDG_RUNTIME_DIR!).mode & 0o777).toBe(0o700)
    expect(launch.env.SSH_AUTH_SOCK).toBeUndefined()
    expect(launch.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()
    expect(launch.env.DOCKER_HOST).toBeUndefined()
    expect(launch.env.BUILDKIT_HOST).toBe('tcp://builder.example.test:1234')
    expect(launch.sandbox?.mechanism).toBe('bwrap')
    // The launch leaves the checkout alone: Claude's config lives in the private HOME, and SRT's mandatory scan is anchored there too.
    expect(existsSync(join(cwd, '.claude'))).toBe(false)
    expect(existsSync(launch.sandbox!.settingsPath)).toBe(true)
    const settings = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    const canonicalHostHome = realpathSync(hostHome)
    const canonicalIdentityToken = realpathSync(identityTokenFile)
    const canonicalAwsWebIdentityToken = realpathSync(awsWebIdentityTokenFile)
    const privateClaudeConfig = realpathSync(join(scopeDir, 'home', '.claude'))
    const privateClaudeGlobal = realpathSync(join(scopeDir, 'home', '.claude.json'))
    expect(existsSync(join(privateClaudeConfig, 'settings.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(privateClaudeConfig, '.claude.json'), 'utf8'))).toEqual({
      additionalModelOptionsCache: [{ value: 'custom-fable', label: 'Custom Fable', description: 'test' }],
      firstStartTime: '2026-01-01T00:00:00.000Z',
      migrationVersion: 14,
      opusProMigrationComplete: true,
      seenNotifications: {}
    })
    expect(JSON.parse(readFileSync(privateClaudeGlobal, 'utf8'))).toEqual({
      additionalModelOptionsCache: [{ value: 'root-fable', label: 'Root Fable', description: 'test' }]
    })
    expect(launch.env.ANTHROPIC_IDENTITY_TOKEN_FILE).toBe(canonicalIdentityToken)
    expect(launch.env.AWS_WEB_IDENTITY_TOKEN_FILE).toBe(canonicalAwsWebIdentityToken)
    expect(coveredBy(settings.filesystem.denyRead, canonicalHostHome)).toBe(true)
    expect(coveredBy(settings.filesystem.denyRead, '/run')).toBe(true)
    expect(coveredBy(settings.filesystem.denyRead, realpathSync(customClaudeConfig))).toBe(true)
    expect(coveredBy(settings.filesystem.denyRead, realpathSync(dirname(scopeDir)))).toBe(true)
    expect(settings.filesystem.allowRead).toEqual(
      expect.arrayContaining([
        realpathSync(cwd),
        realpathSync(join(scopeDir, 'home')),
        canonicalIdentityToken,
        canonicalAwsWebIdentityToken
      ])
    )
    expect(launch.toolSandbox?.protectedCredentialRoots).toEqual(
      expect.arrayContaining([canonicalIdentityToken, canonicalAwsWebIdentityToken, privateClaudeGlobal])
    )
    expect(launch.toolSandbox?.readOnlyStateRoots).toEqual([privateClaudeConfig])
  })

  it('drops host Anthropic profile auth instead of deriving outer exceptions from its JSON', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const profileRoot = join(hostHome, 'anthropic-profiles')
    const profileConfigDir = join(profileRoot, 'configs')
    mkdirSync(profileConfigDir, { recursive: true })
    writeFileSync(
      join(profileConfigDir, 'corp.json'),
      JSON.stringify({ authentication: { type: 'user_oauth', credentials_path: '/etc/agentconnect-oauth.json' } })
    )

    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      explicitEnv: {
        ANTHROPIC_CONFIG_DIR: profileRoot,
        ANTHROPIC_PROFILE: 'corp',
        CLAUDE_MODEL_CONFIG: JSON.stringify({
          modelOverrides: { sonnet: 'bedrock/sonnet' },
          availableModels: ['sonnet'],
          ignored: 'not an adapter model setting'
        })
      },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const disabledProfileRoot = realpathSync(
      join(scopeDir, '.agentconnect', 'runtime-policy', 'claude-profile-disabled')
    )
    expect(launch.env.ANTHROPIC_CONFIG_DIR).toBe(disabledProfileRoot)
    expect(launch.env.ANTHROPIC_PROFILE).toBeUndefined()
    expect(launch.toolSandbox?.claudeProtectedSettings).toEqual({
      modelOverrides: { sonnet: 'bedrock/sonnet' },
      availableModels: ['sonnet'],
      env: {
        ANTHROPIC_CONFIG_DIR: disabledProfileRoot,
        ANTHROPIC_PROFILE: 'agentconnect-disabled'
      }
    })
    expect(readdirSync(disabledProfileRoot)).toEqual([])
    expect(coveredBy(launch.sandbox!.allowReadRoots, disabledProfileRoot)).toBe(true)
    expect(launch.sandbox?.writable).not.toContain(disabledProfileRoot)
    expect(launch.sandbox?.allowReadRoots).not.toContain(realpathSync(profileRoot))
    expect(launch.sandbox?.writable).not.toContain('/etc')
    expect(launch.toolSandbox?.protectedCredentialRoots).not.toContain('/etc')
  })

  it('never trusts an Anthropic profile planted in the private runtime HOME', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const privateProfileDir = join(scopeDir, 'home', '.config', 'anthropic', 'configs')
    mkdirSync(privateProfileDir, { recursive: true })
    writeFileSync(join(dirname(privateProfileDir), 'active_config'), 'default')
    writeFileSync(
      join(privateProfileDir, 'default.json'),
      JSON.stringify({ authentication: { credentials_path: '/etc/agentconnect-oauth.json' } })
    )

    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const discoveredProfileRoot = launch.env.ANTHROPIC_CONFIG_DIR ?? join(launch.env.XDG_CONFIG_HOME!, 'anthropic')
    expect(discoveredProfileRoot).toBe(
      realpathSync(join(scopeDir, '.agentconnect', 'runtime-policy', 'claude-profile-disabled'))
    )
    expect(launch.toolSandbox?.claudeProtectedSettings?.env).toEqual({
      ANTHROPIC_CONFIG_DIR: discoveredProfileRoot,
      ANTHROPIC_PROFILE: 'agentconnect-disabled'
    })
    expect(readdirSync(discoveredProfileRoot)).toEqual([])
    expect(discoveredProfileRoot).not.toBe(join(scopeDir, 'home', '.config', 'anthropic'))
    expect(launch.sandbox?.writable).not.toContain('/etc')
    expect(launch.sandbox?.allowReadRoots).not.toContain('/etc/agentconnect-oauth.json')
    expect(launch.toolSandbox?.protectedCredentialRoots).not.toContain('/etc')
  })

  it('resolves version-manager PATH links before hiding the host HOME', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const versionBin = join(hostHome, '.nvm', 'versions', 'node', 'v24', 'bin')
    const current = join(hostHome, '.nvm', 'current')
    mkdirSync(versionBin, { recursive: true })
    symlinkSync(join(hostHome, '.nvm', 'versions', 'node', 'v24'), current)

    const launch = prepareRuntimeLaunch({
      runtimeId: 'maki',
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      hostEnv: { HOME: hostHome, PATH: `${join(current, 'bin')}${delimiter}/usr/bin` }
    })

    expect(launch.env.PATH?.split(delimiter)[0]).toBe(realpathSync(versionBin))
  })

  it('reopens only reviewed runtime code below a denied root and rejects a broad exception', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const trustedCode = join(hostHome, '.local', 'lib', 'reviewed-runtime')
    mkdirSync(trustedCode, { recursive: true })
    const base = {
      runtimeId: 'maki',
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap' as const,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }

    const launch = prepareRuntimeLaunch({ ...base, trustedRuntimeReadRoots: [trustedCode] })
    const policy = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    expect(policy.filesystem.allowRead).toContain(realpathSync(trustedCode))
    expect(() => prepareRuntimeLaunch({ ...base, trustedRuntimeReadRoots: [hostHome] })).toThrow(
      /would reopen protected path/
    )
  })

  // A probe HOME is disposable, so npx would resolve and link its whole install tree
  // every sweep (~210s for a large harness) unless the host package cache survives.
  // Writable, because npm writes tarballs, its index and the _npx tree there.
  it("pins the daemon's own probe package cache for a probe launch and carves it back writable", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const probeCache = probePackageCacheDir(dirname(scopeDir))
    const base = {
      runtimeId: 'dsh-acp',
      runtime: { command: 'npx', args: ['-y', '-p', 'pkg', 'bin'], env: [] } as RuntimeDef,
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap' as const,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }

    const probe = prepareRuntimeLaunch({ ...base, hostPackageCache: true })
    // Created before the launch: a fresh daemon has none, and a sandbox carves back only what exists.
    expect(probe.env.npm_config_cache).toBe(probeCache)
    expect(coveredBy(probe.sandbox!.writable, realpathSync(probeCache))).toBe(true)
    expect(probe.env.DSH_ACP_CACHE_DIR).toBe(join(hostHome, '.cache', 'dsh-acp'))
    expect(coveredBy(probe.sandbox!.writable, realpathSync(join(hostHome, '.cache', 'dsh-acp')))).toBe(true)

    // An agent launch keeps the private cache: its model-driven tool use must not be
    // able to write the install trees other runtimes launch from.
    const agent = prepareRuntimeLaunch(base)
    expect(agent.env.npm_config_cache).toBeUndefined()
    expect(coveredBy(agent.sandbox!.writable, realpathSync(probeCache))).toBe(false)
    expect(agent.env.DSH_ACP_CACHE_DIR).toBeUndefined()
    expect(coveredBy(agent.sandbox!.writable, join(hostHome, '.cache', 'dsh-acp'))).toBe(false)
  })

  it('reopens an operator write root below the hidden host HOME writable, but never HOME itself', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const store = join(hostHome, '.local', 'share', 'pnpm', 'store')
    mkdirSync(store, { recursive: true })
    const base = {
      runtimeId: 'dsh-acp',
      runtime: { command: process.execPath, args: [], env: [] } as RuntimeDef,
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap' as const,
      hostEnv: { HOME: hostHome, PATH: dirname(process.execPath) }
    }

    const launch = prepareRuntimeLaunch({ ...base, trustedOperatorWriteRoots: [store] })
    expect(launch.sandbox!.writable).toContain(realpathSync(store))
    expect(launch.sandbox!.allowReadRoots).toContain(realpathSync(store))
    // The runtime-native tool sandboxes must reopen it too, or the install this exists for still fails inside them.
    expect(launch.toolSandbox!.sharedWriteRoots).toEqual([realpathSync(store)])
    expect(prepareRuntimeLaunch(base).toolSandbox!.sharedWriteRoots).toBeUndefined()
    // The host HOME stays hidden around it: only the store is reopened.
    expect(coveredBy(launch.sandbox!.denyReadRoots, realpathSync(hostHome))).toBe(true)

    // The same rule as every other exception: a root that IS a protected boundary reopens it wholesale.
    expect(() => prepareRuntimeLaunch({ ...base, trustedOperatorWriteRoots: [hostHome] })).toThrow(
      /sandbox\.mounts .* would reopen protected path/
    )
    expect(() => prepareRuntimeLaunch({ ...base, trustedOperatorWriteRoots: [dirname(scopeDir)] })).toThrow(
      /would reopen protected path/
    )
    // Without the declaration nothing below the host HOME is writable.
    expect(coveredBy(prepareRuntimeLaunch(base).sandbox!.writable, store)).toBe(false)
  })

  // multi-repository-workspaces.md decision 8: the secondary roots live under the agent dir, which
  // the boundary denies wholesale — without this carve-back a sandboxed runtime cannot see them.
  it('carves back the secondary-roots parent and every existing secondary .git for Codex', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const worktrees = join(scopeDir, 'worktrees')
    const repos = join(scopeDir, 'repos')
    const secondaryGit = join(repos, 'acme', 'infra', 'checkout', '.git')
    mkdirSync(secondaryGit, { recursive: true })
    mkdirSync(join(cwd, '.git'), { recursive: true })

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [worktrees, repos],
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const policy = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(repos))).toBe(true)
    expect(coveredBy(policy.filesystem.allowRead, realpathSync(secondaryGit))).toBe(true)
    // Codex's :workspace profile protects `.git`; both the primary's and each secondary's are
    // reopened, and only because they sit inside a writable root.
    const writes = profileTables(launch.env)
    expect(writes.some((value) => value.includes(`"${realpathSync(secondaryGit)}" = "write"`))).toBe(true)
    expect(writes.some((value) => value.includes(`"${realpathSync(join(cwd, '.git'))}" = "write"`))).toBe(true)
  })

  // An isolated session's `.git` is a link FILE, so the checkout that owns its index, refs, and
  // objects sits outside the cwd — and outside every other carve-back, which left a confined
  // runtime unable to run any Git write in its own worktree.
  it('carves back the owner checkout .git for a session worktree cwd', () => {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'workspace', '.git')
    const worktrees = join(scopeDir, 'worktrees')
    const cwd = join(worktrees, 'session-1')
    mkdirSync(join(primaryGit, 'worktrees', 'session-1'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, '.git'), `gitdir: ${join(primaryGit, 'worktrees', 'session-1')}\n`)

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [worktrees, join(scopeDir, 'repos')],
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const policy = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(primaryGit))).toBe(true)
    // The working tree beside it stays outside the boundary: isolation is the point of the worktree.
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(join(scopeDir, 'workspace')))).toBe(false)
    // The outer layer leaves hooks and config writable: daemon-run Git pins them per command.
    expect(policy.filesystem.denyWrite).not.toContain(join(realpathSync(primaryGit), 'hooks'))
    expect(policy.filesystem.denyWrite).not.toContain(join(realpathSync(primaryGit), 'config'))
    const writes = profileTables(launch.env)
    expect(writes.some((value) => value.includes(`"${realpathSync(primaryGit)}" = "write"`))).toBe(true)
  })

  /** A confined session's directory (§11) with a primary and a secondary clone, beside a primary checkout that also holds a `.git` — the grant must reach the former and never the latter. */
  function sessionCloneFixture(sessionKey = 'slack:C1:s1') {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'workspace', '.git')
    mkdirSync(primaryGit, { recursive: true })
    const key = sessionHostKey('bot-a', sessionKey)
    const sessionDir = join(scopeDir, 'sessions', hostKeyDirName(key))
    const cloneGit = join(sessionDir, 'workspace', '.git')
    const secondaryGit = join(sessionDir, 'repos', 'acme', 'infra', '.git')
    mkdirSync(cloneGit, { recursive: true })
    mkdirSync(secondaryGit, { recursive: true })
    return {
      scopeDir,
      hostHome,
      key,
      sessionDir,
      cwd: join(sessionDir, 'workspace'),
      primaryGit,
      cloneGit,
      secondaryGit
    }
  }

  it('grants a confined session its own clones exactly, and never the primary checkout .git', () => {
    const { scopeDir, hostHome, key, sessionDir, cwd, primaryGit, cloneGit, secondaryGit } = sessionCloneFixture()
    const store = join(hostHome, '.local', 'share', 'pnpm', 'store')
    mkdirSync(store, { recursive: true })
    const mounts = normalizeSandboxMounts([
      { source: dirname(store), target: dirname(store), mode: 'readonly' },
      { source: store, target: store, mode: 'writable' }
    ])

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      // What the daemon hands a session host: the session directory alone (workspace-manager.ts).
      trustedWorkspaceWriteRoots: [sessionDir],
      trustedRuntimeReadRoots: mounts.map((mount) => mount.source),
      trustedOperatorWriteRoots: mounts.filter((mount) => mount.mode !== 'readonly').map((mount) => mount.source),
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const clones = [realpathSync(cloneGit), realpathSync(secondaryGit)]
    expect([...launch.gitMetadataWriteRoots].sort()).toEqual([...clones].sort())
    const policy = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    // Outer sandbox: the session directory is writable, the primary checkout is not.
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(sessionDir))).toBe(true)
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(primaryGit))).toBe(false)
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(join(scopeDir, 'workspace')))).toBe(false)
    for (const gitDir of clones) {
      expect(policy.filesystem.denyWrite).not.toContain(join(gitDir, 'hooks'))
      expect(policy.filesystem.denyWrite).not.toContain(join(gitDir, 'config'))
    }
    // Inner Codex profile: the exact per-clone entries, `read` on hooks/config, no worktrees subtree.
    const table = agentFilesystem(launch.env)
    for (const gitDir of clones) {
      expect(table).toContain(`"${gitDir}" = "write"`)
      expect(table).toContain(`"${join(gitDir, 'hooks')}" = "read"`)
      expect(table).toContain(`"${join(gitDir, 'config')}" = "read"`)
    }
    expect(table).not.toContain('worktrees')
    expect(table).not.toContain(realpathSync(primaryGit))
    // An operator-declared shared store is reopened at both layers: the outer boundary and the inner Codex profile.
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(store))).toBe(true)
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(dirname(store)))).toBe(false)
    expect(table).toContain(`"${realpathSync(store)}" = "write"`)
    expect(table).not.toContain(`"${realpathSync(dirname(store))}" = "write"`)
  })

  // session-executors.md §11: its shim is the boundary, composed from the mounts; nothing per host is written for it.
  it('launches a confined session through its SRT-wrapped shim: mounts in place of a per-host policy, the shim temp root and tunnel', () => {
    const { scopeDir, hostHome, key, sessionDir, cwd, primaryGit } = sessionCloneFixture()
    const runtimeRoot = join(dirname(scopeDir), 'hs', '0a1b2c3d4e5f')
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [sessionDir],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      srtShim: { runtimeRoot },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })
    expect(launch.sandbox).toBeUndefined()
    expect(launch.srt!.workspaceRoot).toBe(realpathSync(sessionDir))
    // A confined session starts at its own directory, which it writes whole.
    expect(launch.srt!.cwd).toBeUndefined()
    const writable = launch.srt!.mounts.filter((mount) => mount.mode === 'writable').map((mount) => mount.source)
    const readonly = launch.srt!.mounts.filter((mount) => mount.mode === 'readonly').map((mount) => mount.source)
    expect(coveredBy(writable, realpathSync(sessionDir))).toBe(true)
    expect(coveredBy(writable, realpathSync(primaryGit))).toBe(false)
    expect(readonly.some((path) => writable.includes(path))).toBe(false)
    for (const mount of launch.srt!.mounts) expect(mount.target).toBe(mount.source)
    // The shim's own short temp root and its git-credential tunnel, never this host's temp dir or socket.
    expect(launch.env.TMPDIR).toBe(join(runtimeRoot, 't'))
    expect(launch.env.CLAUDE_CODE_TMPDIR).toBe(join(runtimeRoot, 't'))
    expect(launch.env[SANDBOX_TEMP_DIR_ENV]).toBeUndefined()
    expect(launch.env.AC_AGENT_CHANNEL_SOCKET).toBe(join(runtimeRoot, 'agent.sock'))
    expect(existsSync(sandboxTempDirFor(scopeDir, key))).toBe(false)
    expect(existsSync(join(scopeDir, '.agentconnect', 'sandbox', hostKeyDirName(key)))).toBe(false)
    // The runtime's inner profile is composed exactly as it is for a runtime wrapped alone.
    expect(launch.toolSandbox).toBeDefined()
    expect(agentFilesystem(launch.env)).toContain(`"${realpathSync(join(sessionDir, 'workspace', '.git'))}" = "write"`)
  })

  // §11: an agent's shared host is rooted at the agent's directory, whose agent.json no mount reopens.
  it("launches an agent's shared host in an agent-scoped shim environment that mounts its surfaces, not the agent directory", () => {
    const { scopeDir, hostHome } = fixture()
    const runtimeRoot = join(dirname(scopeDir), 'hs', '0a1b2c3d4e5f')
    const key = agentHostKey('bot-a')
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd: join(scopeDir, 'workspace'),
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      srtShim: { runtimeRoot },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })
    expect(launch.sandbox).toBeUndefined()
    expect(launch.srt!.workspaceRoot).toBe(realpathSync(scopeDir))
    expect(launch.srt!.cwd).toBe(realpathSync(join(scopeDir, 'workspace')))
    const writable = launch.srt!.mounts.filter((mount) => mount.mode === 'writable').map((mount) => mount.source)
    expect(coveredBy(writable, realpathSync(join(scopeDir, 'workspace')))).toBe(true)
    expect(coveredBy(writable, realpathSync(join(scopeDir, 'home')))).toBe(true)
    expect(launch.srt!.mounts.some((mount) => mount.source === realpathSync(scopeDir))).toBe(false)
    expect(
      coveredBy(
        launch.srt!.mounts.map((mount) => mount.source),
        join(realpathSync(scopeDir), 'agent.json')
      )
    ).toBe(false)
    // The shim's temp root and tunnel; no per-host policy or temp directory is written.
    expect(launch.env.TMPDIR).toBe(join(runtimeRoot, 't'))
    expect(launch.env.AC_AGENT_CHANNEL_SOCKET).toBe(join(runtimeRoot, 'agent.sock'))
    expect(existsSync(sandboxTempDirFor(scopeDir, key))).toBe(false)
    expect(existsSync(join(scopeDir, '.agentconnect', 'sandbox', hostKeyDirName(key)))).toBe(false)
  })

  // §11: the session's HOME lives under its leaf, so runtime state, temp and package caches are the session's alone and go with it.
  it('gives a confined session its own HOME under its leaf, seeded like the agent one and pointed at by the env', () => {
    const { scopeDir, hostHome, key, sessionDir, cwd } = sessionCloneFixture()
    const hostCodex = join(hostHome, '.codex')
    mkdirSync(hostCodex, { recursive: true })
    writeFileSync(join(hostCodex, 'config.toml'), 'model = "seeded"\n')
    writeFileSync(join(hostCodex, 'auth.json'), '{"last_refresh":"2026-01-01T00:00:00Z"}\n')

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [sessionDir],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const home = join(realpathSync(sessionDir), 'home')
    const agentHome = join(realpathSync(scopeDir), 'home')
    expect(launch.runtimeHome).toBe(home)
    expect(launch.env.HOME).toBe(home)
    expect(launch.env.XDG_CONFIG_HOME).toBe(join(home, '.config'))
    expect(launch.env.XDG_CACHE_HOME).toBe(join(home, '.cache'))
    expect(launch.env.XDG_DATA_HOME).toBe(join(home, '.local', 'share'))
    expect(launch.env.XDG_STATE_HOME).toBe(join(home, '.local', 'state'))
    expect(launch.env.XDG_RUNTIME_DIR).toBe(join(home, '.run'))
    expect(launch.env.CODEX_HOME).toBe(join(home, '.codex'))
    // Seeded as the agent HOME is: config copied in, the credential linked to the shared host file, never copied.
    expect(readFileSync(join(home, '.codex', 'config.toml'), 'utf8')).toBe('model = "seeded"\n')
    expect(lstatSync(join(home, '.codex', 'auth.json')).isSymbolicLink()).toBe(true)
    expect(realpathSync(join(home, '.codex', 'auth.json'))).toBe(realpathSync(join(hostCodex, 'auth.json')))
    // The agent's own HOME is not this session's: never created for it, and outside its boundary both ways.
    expect(existsSync(agentHome)).toBe(false)
    const policy = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    expect(coveredBy(policy.filesystem.allowWrite, agentHome)).toBe(false)
    expect(coveredBy(policy.filesystem.allowRead, agentHome)).toBe(false)
    // What the provider requires of HOME — an exact write root — and the shared credential's own carve-back beside it.
    expect(launch.sandbox!.writable).toContain(home)
    expect(policy.filesystem.allowWrite).toContain(home)
    expect(policy.filesystem.allowWrite).toContain(realpathSync(join(hostCodex, 'auth.json')))
    // Runtime-native roots follow: the session .codex is read-only to the inner tool sandbox, its credential denied.
    expect(launch.toolSandbox!.readOnlyStateRoots).toContain(join(home, '.codex'))
    expect(launch.toolSandbox!.protectedCredentialRoots).toContain(realpathSync(join(hostCodex, 'auth.json')))
    expect(launch.toolSandbox!.protectedCredentialRoots).not.toContain(join(home, '.codex', 'auth.json'))
    const tables = profileTables(launch.env)
    expect(tables).toHaveLength(4)
    for (const table of tables) {
      expect(table).toContain(`"${realpathSync(join(hostCodex, 'auth.json'))}" = "deny"`)
      expect(table).not.toContain(`"${join(home, '.codex', 'auth.json')}"`)
      expect(table).not.toContain(`"${join(home, '.codex')}" = "deny"`)
      expect(table).not.toContain(agentHome)
    }
    // The inner sandbox pins writes to the cwd, and HOME is its SIBLING: without this the package caches §11 puts here are unwritable.
    expect(agentFilesystem(launch.env)).toContain(`"${home}" = "write"`)
    // Only the inner restriction is lifted — the outer boundary already granted exactly this.
    expect(coveredBy(launch.sandbox!.writable, home)).toBe(true)
  })

  // The shared-login credential lives on the HOST and the session `.codex/auth.json` merely LINKS to it, so opening HOME wholesale would write through the link.
  it('denies the session .codex while its HOME is writable, and the host credential it links to', () => {
    const { scopeDir, hostHome, key, sessionDir, cwd } = sessionCloneFixture()
    const hostCodex = join(hostHome, '.codex')
    mkdirSync(hostCodex, { recursive: true })
    writeFileSync(join(hostCodex, 'auth.json'), '{"last_refresh":"2026-01-01T00:00:00Z"}\n')

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [sessionDir],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const home = join(realpathSync(sessionDir), 'home')
    const table = agentFilesystem(launch.env)
    expect(table).toContain(`"${home}" = "write"`)
    expect(table).toContain(`"${join(home, '.codex')}" = "read"`)
    // The link target is the ACP parent's own write capability; the model's tools are denied it directly too.
    expect(table).toContain(`"${realpathSync(join(hostCodex, 'auth.json'))}" = "deny"`)
    expect(launch.toolSandbox!.protectedCredentialRoots).toContain(realpathSync(join(hostCodex, 'auth.json')))
  })

  // The worktree tier's HOME belongs to the AGENT, not one session: opening it would be a cross-session channel, which is what §11 removes.
  it('adds no inner HOME grant for a session on the worktree tier', () => {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'workspace', '.git')
    const worktrees = join(scopeDir, 'worktrees')
    const cwd = join(worktrees, 'session-1')
    mkdirSync(join(primaryGit, 'worktrees', 'session-1'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, '.git'), `gitdir: ${join(primaryGit, 'worktrees', 'session-1')}\n`)

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: sessionHostKey('bot-a', 'slack:C1:s1'),
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [worktrees],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(launch.env.HOME).toBe(join(scopeDir, 'home'))
    const agentHome = realpathSync(join(scopeDir, 'home'))
    const table = agentFilesystem(launch.env)
    expect(table).toContain(`"${join(agentHome, '.codex')}" = "read"`)
    expect(table).not.toContain(`"${agentHome}" = "write"`)
  })

  it('follows the session HOME for the Claude config dir and private state roots', () => {
    const { scopeDir, hostHome, key, sessionDir, cwd } = sessionCloneFixture()
    writeFileSync(
      join(hostHome, '.claude.json'),
      JSON.stringify({
        additionalModelOptionsCache: [{ value: 'root-fable', label: 'Root Fable', description: 'test' }],
        mcpToken: 'do-not-copy-global-secret'
      })
    )

    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [sessionDir],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const home = join(realpathSync(sessionDir), 'home')
    expect(launch.env.HOME).toBe(home)
    expect(launch.env.CLAUDE_CONFIG_DIR).toBe(join(home, '.claude'))
    expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))).toEqual({
      additionalModelOptionsCache: [{ value: 'root-fable', label: 'Root Fable', description: 'test' }]
    })
    expect(launch.toolSandbox!.protectedCredentialRoots).toEqual(expect.arrayContaining([join(home, '.claude.json')]))
    expect(launch.toolSandbox!.readOnlyStateRoots).toEqual([join(home, '.claude')])
    expect(launch.toolSandbox!.protectedCredentialRoots.some((root) => root.startsWith(join(scopeDir, 'home')))).toBe(
      false
    )
    expect(existsSync(join(scopeDir, 'home'))).toBe(false)
  })

  // A dream or a model session runs on a session-keyed host with no session directory: it keeps the agent HOME, and the rest, exactly.
  it('keeps the agent HOME and policy for a session host that has no session directory', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const base = {
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap' as const,
      credentialPlatform: 'linux' as const,
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }
    const shared = prepareRuntimeLaunch({ ...base, hostKey: agentHostKey('bot-a') })
    const dream = prepareRuntimeLaunch({ ...base, hostKey: sessionHostKey('bot-a', 'dream:d1') })

    expect(shared.env.HOME).toBe(join(scopeDir, 'home'))
    expect(dream.env.HOME).toBe(join(scopeDir, 'home'))
    // Its own temp directory is the ONE thing a session-keyed host does not share, by construction (#1763).
    expect(dream.env.TMPDIR).not.toBe(shared.env.TMPDIR)
    expect(withoutTempDir(dream.env)).toEqual(withoutTempDir(shared.env))
    expect(withoutTempDir(dream.sandbox!.writable)).toEqual(withoutTempDir(shared.sandbox!.writable))
    expect(readFileSync(dream.sandbox!.settingsPath, 'utf8').replaceAll(dream.env.TMPDIR!, '<temp>')).toBe(
      readFileSync(shared.sandbox!.settingsPath, 'utf8').replaceAll(shared.env.TMPDIR!, '<temp>')
    )
  })

  // The daemon redirects native memory under this HOME before the launch exists, so the two derivations must agree.
  it('names the same HOME for the native-memory redirect as the launch gives the host', () => {
    const { scopeDir, hostHome, key, sessionDir, cwd } = sessionCloneFixture()
    expect(privateRuntimeHomeFor(scopeDir, key)).toBe(join(realpathSync(sessionDir), 'home'))
    expect(privateRuntimeHomeFor(scopeDir, agentHostKey('bot-a'))).toBe(join(scopeDir, 'home'))
    expect(privateRuntimeHomeFor(scopeDir, sessionHostKey('bot-a', 'dream:d1'))).toBe(join(scopeDir, 'home'))
    expect(privateRuntimeHomeFor(scopeDir, undefined)).toBe(join(scopeDir, 'home'))
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [sessionDir],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })
    expect(launch.env.HOME).toBe(privateRuntimeHomeFor(scopeDir, key))
  })

  // A session with NO directory of its own is on the worktree tier however it is addressed: the same policy for its host key, the agent's, and none at all.
  it('leaves the unconfined policy byte-identical for a session that has no directory of its own', () => {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'workspace', '.git')
    const cwd = join(scopeDir, 'worktrees', 'session-1')
    mkdirSync(join(primaryGit, 'worktrees', 'session-1'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, '.git'), `gitdir: ${join(primaryGit, 'worktrees', 'session-1')}\n`)
    const base = {
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: false,
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }
    const key = sessionHostKey('bot-a', 'slack:C1:s1')
    const before = prepareRuntimeLaunch({ ...base, hostKey: key })

    // Another session's directory is not this one's record and must not reach into its policy.
    mkdirSync(join(scopeDir, 'sessions', hostKeyDirName(sessionHostKey('bot-a', 'slack:C1:s2')), 'workspace', '.git'), {
      recursive: true
    })

    expect(JSON.stringify(prepareRuntimeLaunch({ ...base, hostKey: key }))).toBe(JSON.stringify(before))
    expect(JSON.stringify(prepareRuntimeLaunch({ ...base, hostKey: agentHostKey('bot-a') }))).toBe(
      JSON.stringify(before)
    )
    expect(JSON.stringify(prepareRuntimeLaunch(base))).toBe(JSON.stringify(before))
    // ...and that unchanged policy is still the owner checkout's grant, worktrees subtree included.
    const owner = realpathSync(primaryGit)
    expect(agentFilesystem(before.env)).toContain(`"${owner}" = "write"`)
    expect(agentFilesystem(before.env)).toContain(`"${join(owner, 'worktrees', '**')}" = "write"`)
    expect(before.gitMetadataWriteRoots).toEqual([owner])
  })

  // The tier is the SESSION's, not the boundary's (§11): a confined session whose agent lost its sandbox still runs against its own clones, so an unconfined Codex can write the `.git` it actually stands in.
  it('opens a confined session its own clones, not the primary, when the sandbox is off', () => {
    const { scopeDir, hostHome, key, cwd, primaryGit, cloneGit, secondaryGit } = sessionCloneFixture()

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: key,
      runInSandbox: false,
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(launch.gitMetadataWriteRoots).toEqual([realpathSync(cloneGit), realpathSync(secondaryGit)])
    expect(agentFilesystem(launch.env)).toContain(`"${realpathSync(cloneGit)}" = "write"`)
    expect(agentFilesystem(launch.env)).toContain(`"${realpathSync(secondaryGit)}" = "write"`)
    expect(agentFilesystem(launch.env)).toContain(`"${join(realpathSync(cloneGit), 'hooks')}" = "read"`)
    expect(agentFilesystem(launch.env)).not.toContain(realpathSync(primaryGit))
    // Exact entries, never an owner checkout's `worktrees/**`: a clone hangs no worktree off its `.git`.
    expect(agentFilesystem(launch.env)).not.toContain('worktrees/**')
  })

  // The agent's shared host is not a session's: a session directory another session owns must not reach into its worktree-tier policy.
  it('keeps the shared host sandbox policy identical when another session has its own directory', () => {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'workspace', '.git')
    const worktrees = join(scopeDir, 'worktrees')
    const cwd = join(worktrees, 'session-1')
    mkdirSync(join(primaryGit, 'worktrees', 'session-1'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, '.git'), `gitdir: ${join(primaryGit, 'worktrees', 'session-1')}\n`)
    const base = {
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: agentHostKey('bot-a'),
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap' as const,
      credentialPlatform: 'linux' as const,
      trustedWorkspaceWriteRoots: [worktrees, join(scopeDir, 'repos')],
      trustedPrimaryCheckout: join(scopeDir, 'workspace'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    }
    const first = prepareRuntimeLaunch(base)
    const policyBefore = readFileSync(first.sandbox!.settingsPath, 'utf8')
    const envBefore = JSON.stringify(first.env)

    const other = sessionHostKey('bot-a', 'slack:C1:s2')
    mkdirSync(join(scopeDir, 'sessions', hostKeyDirName(other), 'workspace', '.git'), { recursive: true })

    const second = prepareRuntimeLaunch(base)
    expect(readFileSync(second.sandbox!.settingsPath, 'utf8')).toBe(policyBefore)
    expect(JSON.stringify(second.env)).toBe(envBefore)
    expect(second.env.HOME).toBe(join(scopeDir, 'home'))
    expect(second.gitMetadataWriteRoots).toEqual([realpathSync(primaryGit)])
  })

  // A locally authored agent may keep a checkout path the default layout does not name, and its
  // session worktrees still hang off THAT checkout — so the daemon names it rather than assuming.
  it('follows the daemon-supplied primary checkout rather than the default layout path', () => {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'legacy-checkout', '.git')
    const worktrees = join(scopeDir, 'worktrees')
    const cwd = join(worktrees, 'session-1')
    mkdirSync(primaryGit, { recursive: true })
    mkdirSync(cwd, { recursive: true })

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      credentialPlatform: 'linux',
      trustedWorkspaceWriteRoots: [worktrees],
      trustedPrimaryCheckout: join(scopeDir, 'legacy-checkout'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const policy = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    expect(coveredBy(policy.filesystem.allowWrite, realpathSync(primaryGit))).toBe(true)
  })

  it('refuses a primary checkout outside the agent root instead of carving it back', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    expect(() =>
      prepareRuntimeLaunch({
        runtimeId: 'codex-acp',
        runtime: { command: 'npx', args: ['codex-acp'], env: [] },
        scopeDir,
        cwd,
        runInSandbox: true,
        daemonRoot: dirname(scopeDir),
        sandboxMechanism: 'bwrap',
        credentialPlatform: 'linux',
        trustedPrimaryCheckout: dirname(scopeDir),
        hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
      })
    ).toThrow(/trusted primary checkout .* is outside the agent root/)
  })

  // Unsandboxed, Codex's own profile is the whole boundary and it confines exec to the SESSION cwd.
  it('opens the owner checkout .git to an unsandboxed Codex launch, hooks and config excepted', () => {
    const { scopeDir, hostHome } = fixture()
    const primaryGit = join(scopeDir, 'workspace', '.git')
    const cwd = join(scopeDir, 'worktrees', 'session-1')
    mkdirSync(join(primaryGit, 'worktrees', 'session-1'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, '.git'), `gitdir: ${join(primaryGit, 'worktrees', 'session-1')}\n`)

    // No credential channel: the carve-back is owed to every unsandboxed Codex launch, not only a wired one.
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: false,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(launch.sandbox).toBeUndefined()
    const owner = realpathSync(primaryGit)
    expect(agentFilesystem(launch.env)).toContain(`"${owner}" = "write"`)
    expect(agentFilesystem(launch.env)).toContain(`"${join(owner, 'worktrees', '**')}" = "write"`)
    expect(agentFilesystem(launch.env)).toContain(`"${join(owner, 'hooks')}" = "read"`)
    expect(agentFilesystem(launch.env)).toContain(`"${join(owner, 'config')}" = "read"`)
  })

  it('follows the daemon-named checkout and every secondary root when the sandbox is off', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const legacyGit = join(scopeDir, 'legacy-checkout', '.git')
    const secondaryGit = join(scopeDir, 'repos', 'acme', 'infra', 'checkout', '.git')
    mkdirSync(legacyGit, { recursive: true })
    mkdirSync(secondaryGit, { recursive: true })
    mkdirSync(join(cwd, '.git'), { recursive: true })

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: false,
      trustedPrimaryCheckout: join(scopeDir, 'legacy-checkout'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    const table = agentFilesystem(launch.env)
    expect(table).toContain(`"${realpathSync(legacyGit)}" = "write"`)
    expect(table).toContain(`"${realpathSync(secondaryGit)}" = "write"`)
    // The default-layout `.git` beside it was never the agent's checkout, so it stays protected.
    expect(table).not.toContain(realpathSync(join(cwd, '.git')))
  })

  it('leaves a checkout outside the agent root protected rather than opening it unconfined', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const outsideGit = join(dirname(scopeDir), 'elsewhere', '.git')
    mkdirSync(outsideGit, { recursive: true })

    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: false,
      allowModelToolUnixSockets: true,
      trustedPrimaryCheckout: join(dirname(scopeDir), 'elsewhere'),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(JSON.stringify(codexLaunchProfiles(launch.env))).not.toContain(realpathSync(outsideGit))
  })

  // The gate widened to "is Codex", so pin that a launch with nothing to carve back still gets no profile.
  it('adds no Codex profile unsandboxed without Git metadata or the credential channel', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: false,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(codexLaunchProfiles(launch.env)).toBeUndefined()
  })

  it('rejects root-level protected paths instead of generating an ineffective policy', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    expect(() =>
      prepareRuntimeLaunch({
        runtimeId: 'maki',
        scopeDir,
        cwd,
        runInSandbox: true,
        daemonRoot: '/',
        sandboxMechanism: 'bwrap',
        hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
      })
    ).toThrow(/unsafe AgentConnect daemon root/)
  })

  // #1763: SRT opens its multiplexer directly under TMPDIR, so a temp dir below a per-session private
  // HOME made that socket path a function of the session leaf too and blew past the AF_UNIX cap. It is
  // a short leaf of the agent dir now — inside the agent dir, so the policy carves it back like any other.
  it("puts the confined child's temp dir in the agent dir and carves exactly it back", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const hostKey = sessionHostKey('agent-1', 'slack:C0123456789:1730000000.123456')
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      hostEnv: { HOME: hostHome, PATH: '/usr/bin', TMPDIR: '/tmp' }
    })
    const tempDir = realpathSync(sandboxTempDirFor(scopeDir, hostKey))
    expect(launch.env.TMPDIR).toBe(tempDir)
    expect(launch.env.CLAUDE_TMPDIR).toBe(tempDir)
    expect(launch.env.CLAUDE_CODE_TMPDIR).toBe(tempDir)
    // The provider reads this one rather than recomputing the path from HOME.
    expect(launch.env[SANDBOX_TEMP_DIR_ENV]).toBe(tempDir)
    // Strictly inside the agent dir, which is what lets the boundary keep its rule unbroken.
    expect(coveredBy([realpathSync(scopeDir)], tempDir)).toBe(true)
    expect(tempDir).not.toBe(realpathSync(scopeDir))
    if (process.platform !== 'win32') expect(statSync(tempDir).mode & 0o7777).toBe(0o700)
    // An explicit SRT write root, which is what the provider requires of it.
    expect(launch.sandbox!.writable).toContain(tempDir)
    const settings = JSON.parse(readFileSync(launch.sandbox!.settingsPath, 'utf8'))
    expect(settings.filesystem.allowWrite).toContain(tempDir)
    expect(settings.filesystem.allowRead).toContain(tempDir)
    // The shared temp roots stay denied — nothing about this change reopens them.
    expect(coveredBy(settings.filesystem.denyRead, realpathSync('/tmp'))).toBe(true)
    expect(settings.filesystem.allowRead).not.toContain(realpathSync('/tmp'))
    // Every host of the agent gets its own, so one session's temp state is not another's.
    expect(sandboxTempDirFor(scopeDir, agentHostKey('agent-1'))).not.toBe(sandboxTempDirFor(scopeDir, hostKey))
  })

  // A probe and a model enumerator launch against a disposable scope dir, so their temp directory is
  // a child of the tree they already delete — nothing extra to release when the host stops.
  it("keeps a disposable host's temp dir inside the scope its caller throws away", () => {
    const scopeDir = mkdtempSync(join(tmpdir(), 'ac-probe-scope-'))
    const cwd = join(scopeDir, 'workspace')
    mkdirSync(cwd, { recursive: true })
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      runInSandbox: true,
      isolateHome: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      hostEnv: { HOME: scopeDir, PATH: '/usr/bin' }
    })
    expect(coveredBy([realpathSync(scopeDir)], launch.env.TMPDIR!)).toBe(true)
    rmSync(scopeDir, { recursive: true, force: true })
    expect(existsSync(launch.env.TMPDIR!)).toBe(false)
  })

  it('leaves an unconfined launch on the host temp dir', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const launch = prepareRuntimeLaunch({
      runtimeId: 'maki',
      scopeDir,
      cwd,
      runInSandbox: false,
      isolateHome: true,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin', TMPDIR: '/tmp' }
    })
    expect(launch.env.TMPDIR).toBe('/tmp')
    expect(launch.env[SANDBOX_TEMP_DIR_ENV]).toBeUndefined()
  })

  it('fails before creating a private HOME when sandboxing is required but unavailable', () => {
    const { scopeDir, cwd } = fixture()

    expect(() => prepareRuntimeLaunch({ runtimeId: 'claude-acp', scopeDir, cwd, runInSandbox: true })).toThrow(
      /no supported Linux SRT\/bwrap/
    )
    expect(existsSync(join(scopeDir, 'home'))).toBe(false)
  })

  it('refuses to sandbox an externalExecution runtime instead of confining a bridge it cannot contain', () => {
    const { scopeDir, cwd } = fixture()

    expect(() =>
      prepareRuntimeLaunch({
        runtimeId: 'openclaw',
        runtime: { command: 'openclaw', args: ['acp'], env: [], externalExecution: true },
        scopeDir,
        cwd,
        runInSandbox: true,
        daemonRoot: '/srv/agentconnect',
        sandboxMechanism: 'bwrap'
      })
    ).toThrow(/external machine-local service/)
    expect(existsSync(join(scopeDir, 'home'))).toBe(false)
  })

  it('downgrades an optional sandbox request for an externalExecution runtime but keeps requireSandbox loud', () => {
    const external: RuntimeDef = { command: 'openclaw', args: ['acp'], env: [], externalExecution: true }
    const ordinary: RuntimeDef = { command: 'hermes', args: ['acp'], env: [] }
    expect(effectiveRunInSandbox(false, true, 'bwrap', external)).toBe(false)
    expect(effectiveRunInSandbox(false, true, 'bwrap', ordinary)).toBe(true)
    // requireSandbox stays true so the launch above throws instead of silently unconfining.
    expect(effectiveRunInSandbox(true, false, 'bwrap', external)).toBe(true)
  })

  it('can isolate HOME for a disposable probe without enabling an OS sandbox', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const launch = prepareRuntimeLaunch({
      runtimeId: 'maki',
      scopeDir,
      cwd,
      runInSandbox: false,
      isolateHome: true,
      explicitEnv: { AGENT_VALUE: 'yes' },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' }
    })

    expect(launch.inheritProcessEnv).toBe(false)
    expect(launch.runtimeHome).toBe(join(scopeDir, 'home'))
    expect(launch.env.HOME).toBe(join(scopeDir, 'home'))
    expect(launch.sandbox).toBeUndefined()
  })

  // session-executors.md §7, §8: the executor seeded that HOME from its own sign-in, and its strategy is the boundary.
  it("composes a placed session on its executor's HOME, with none of this machine's environment, sign-in or sandbox", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    mkdirSync(join(hostHome, '.claude'), { recursive: true })
    writeFileSync(join(hostHome, '.claude', 'settings.json'), '{"model":"holder"}\n')
    const launch = prepareRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: { command: 'npx', args: ['claude-agent-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: PLACED,
      // What this machine would otherwise have wrapped it in: an SRT policy, or its own VM.
      runInSandbox: true,
      sandboxMechanism: 'bwrap',
      daemonRoot: dirname(scopeDir),
      credentialPlatform: 'linux',
      microsandbox: { mounts: [] },
      explicitEnv: {
        ANTHROPIC_API_KEY: 'fixture-agent-provider-key',
        AC_CLAUDE_API_KEY: 'fixture-agent-binding',
        EXAMPLE_SERVICE_TOKEN: 'fixture-agent-secret',
        ANTHROPIC_BASE_URL: 'https://api.example.test',
        XDG_CONFIG_HOME: '/holder/config'
      },
      hostEnv: { HOME: hostHome, PATH: '/holder/bin', SSH_AUTH_SOCK: '/holder/agent.sock' },
      executor: { home: PLACED_HOME }
    })

    expect(launch).toEqual({
      env: {
        // The runtime's provider key is the executor's own, even configured as an agent secret; every other agent value travels (§8).
        EXAMPLE_SERVICE_TOKEN: 'fixture-agent-secret',
        ANTHROPIC_BASE_URL: 'https://api.example.test',
        HOME: PLACED_HOME,
        XDG_CONFIG_HOME: `${PLACED_HOME}/.config`,
        XDG_CACHE_HOME: `${PLACED_HOME}/.cache`,
        XDG_DATA_HOME: `${PLACED_HOME}/.local/share`,
        XDG_STATE_HOME: `${PLACED_HOME}/.local/state`,
        CLAUDE_CONFIG_DIR: `${PLACED_HOME}/.claude`
      },
      inheritProcessEnv: false,
      runtimeHome: PLACED_HOME,
      gitMetadataWriteRoots: []
    })
    // Nothing was seeded, linked or written on this disk: the HOME and its sign-in are the executor's.
    expect(readdirSync(scopeDir)).toEqual(['workspace'])
  })

  it("gives a placed Codex session the private-HOME profile in its executor's coordinates, and none of this disk's checkouts", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    mkdirSync(join(cwd, '.git'))
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: PLACED,
      runInSandbox: false,
      trustedPrimaryCheckout: cwd,
      allowModelToolUnixSockets: true,
      credentialPlatform: 'linux',
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      executor: { home: PLACED_HOME }
    })

    expect(launch.env.CODEX_HOME).toBe(`${PLACED_HOME}/.codex`)
    expect(agentFilesystem(launch.env)).toContain(`"${PLACED_HOME}" = "write"`)
    // The executor's HOME cannot be listed from here, nor the file its `auth.json` links to: `.codex` is denied whole,
    // and Codex's helper below it reopened for write.
    expect(agentFilesystem(launch.env)).toContain(`"${PLACED_HOME}/.codex" = "deny"`)
    expect(agentFilesystem(launch.env)).toContain(`"${PLACED_HOME}/.codex/tmp/arg0" = "write"`)
    expect(JSON.stringify(codexLaunchProfiles(launch.env))).not.toContain(realpathSync(cwd))
    expect(launch.gitMetadataWriteRoots).toEqual([])
    // It runs on the executor's own sign-in, so it names none of that sign-in's links to drop.
    expect(launch.env[DROP_SIGN_IN_LINKS_ENV]).toBeUndefined()
  })

  it("names the executor's sign-in links for its shim to drop when a placed launch carries its own credential", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const placed = (runtimeId: string, args: string[]) =>
      prepareRuntimeLaunch({
        runtimeId,
        runtime: { command: 'npx', args, env: [] },
        scopeDir,
        cwd,
        hostKey: PLACED,
        runInSandbox: false,
        inheritRuntimeCredentials: false,
        credentialPlatform: 'linux',
        hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
        executor: { home: PLACED_HOME }
      })
    expect(JSON.parse(placed('codex-acp', ['codex-acp']).env[DROP_SIGN_IN_LINKS_ENV]!)).toEqual(['.codex/auth.json'])
    expect(JSON.parse(placed('claude-acp', ['claude-agent-acp']).env[DROP_SIGN_IN_LINKS_ENV]!)).toEqual([
      '.claude/.credentials.json'
    ])
    // A runtime with no shared sign-in names nothing.
    expect(placed('gemini', ['gemini']).env[DROP_SIGN_IN_LINKS_ENV]).toBeUndefined()
  })

  it("applies the .codex split a placed Codex session's executor reported, in every profile", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const codex = `${PLACED_HOME}/.codex`
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: PLACED,
      runInSandbox: false,
      credentialPlatform: 'linux',
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      executor: {
        home: PLACED_HOME,
        codexState: { readOnly: [codex], secret: ['/home/op/.codex/auth.json', `${codex}/config.toml`] }
      }
    })

    const profiles = profileTables(launch.env)
    const readOnly = profiles.find((value) =>
      value.startsWith('permissions.agentconnect-protected-read-only.filesystem=')
    )!
    // `.codex` is readable to the tools, and only the credentials in it are denied. Approval review runs under the
    // read-only profile, which reopens nothing below a deny, so it finds Codex's helper only because nothing denies it.
    expect(agentFilesystem(launch.env)).toContain(`"${codex}" = "read"`)
    for (const table of [agentFilesystem(launch.env), readOnly]) {
      expect(table).toContain(`"/home/op/.codex/auth.json" = "deny"`)
      expect(table).toContain(`"${codex}/config.toml" = "deny"`)
      expect(table).not.toContain(`"${codex}" = "deny"`)
      expect(table).not.toContain('tmp/arg0')
    }
  })

  // What Codex's `:workspace` pins read-only, and so what a commit there needs back.
  function expectSessionGitReopened(env: Record<string, string>, gitDirs: string[]): void {
    const table = agentFilesystem(env)
    for (const gitDir of gitDirs) {
      expect(table).toContain(`"${gitDir}" = "write"`)
      expect(table).toContain(`"${gitDir}/hooks" = "read"`)
      expect(table).toContain(`"${gitDir}/config" = "read"`)
    }
    // Exact entries: a session clone's `.git` has no worktrees hanging off it, unlike an owner checkout's.
    expect(table).not.toContain('worktrees')
  }

  it("reopens a placed Codex session's clones' `.git` in its executor's coordinates, as that machine listed them", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const session = dirname(PLACED_HOME)
    const gitDirs = [`${session}/workspace/.git`, `${session}/repos/example-org/library/.git`]
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'npx', args: ['codex-acp'], env: [] },
      scopeDir,
      cwd,
      hostKey: PLACED,
      runInSandbox: false,
      credentialPlatform: 'linux',
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      executor: { home: PLACED_HOME },
      sessionGitDirs: gitDirs
    })

    expectSessionGitReopened(launch.env, gitDirs)
    expect(agentFilesystem(launch.env)).toContain(`"${PLACED_HOME}/.codex" = "deny"`)
    expect(launch.gitMetadataWriteRoots).toEqual(gitDirs)
  })

  it("reopens a pool Codex session's clones' `.git` in its pod's coordinates, never this disk's checkout", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    // A checkout on this disk, which the pod does not have and must not be told about.
    mkdirSync(join(cwd, '.git'))
    const gitDirs = ['/agent/sessions/0a1b2c/workspace/.git']
    const launch = prepareRuntimeLaunch({
      runtimeId: 'codex-acp',
      runtime: { command: 'codex-acp', args: [], env: [] },
      scopeDir,
      cwd,
      hostKey: PLACED,
      runInSandbox: false,
      k8s: true,
      trustedPrimaryCheckout: cwd,
      credentialPlatform: 'linux',
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      sessionGitDirs: gitDirs
    })

    expectSessionGitReopened(launch.env, gitDirs)
    expect(JSON.stringify(codexLaunchProfiles(launch.env))).not.toContain(realpathSync(cwd))
    expect(launch.gitMetadataWriteRoots).toEqual(gitDirs)
    expect(launch.inheritProcessEnv).toBe(false)
  })
})

const runtime = (command: string, args: string[] = ['acp']): RuntimeDef => ({ command, args, env: [] })

describe('composeRuntimeLaunch', () => {
  it('pins Anthropic profile discovery away from the actual sandboxed child HOME', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const composed = composeRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: {
        command: process.execPath,
        args: ['claude-agent-acp'],
        env: [
          { name: 'ANTHROPIC_CONFIG_DIR', value: '/etc/anthropic' },
          { name: 'ANTHROPIC_PROFILE', value: 'corp' },
          { name: 'SAFE_VALUE', value: 'kept' }
        ]
      },
      provider: 'managed',
      scopeDir,
      cwd,
      runInSandbox: true,
      daemonRoot: dirname(scopeDir),
      sandboxMechanism: 'bwrap',
      hostEnv: { HOME: hostHome, PATH: dirname(process.execPath) }
    })
    const childEnv = {
      ...Object.fromEntries(composed.runtime.env.map(({ name, value }) => [name, value])),
      ...composed.launch.env
    }

    expect(composed.launch.inheritProcessEnv).toBe(false)
    const disabledProfileRoot = realpathSync(
      join(scopeDir, '.agentconnect', 'runtime-policy', 'claude-profile-disabled')
    )
    expect(childEnv.ANTHROPIC_CONFIG_DIR).toBe(disabledProfileRoot)
    expect(childEnv.ANTHROPIC_PROFILE).toBeUndefined()
    expect(composed.launch.toolSandbox?.claudeProtectedSettings?.env).toEqual({
      ANTHROPIC_CONFIG_DIR: disabledProfileRoot,
      ANTHROPIC_PROFILE: 'agentconnect-disabled'
    })
    expect(readdirSync(disabledProfileRoot)).toEqual([])
    expect(childEnv.SAFE_VALUE).toBe('kept')
  })

  it.each([
    { adapter: 'claude-acp', command: 'claude', hint: 'CLAUDE_CODE_EXECUTABLE' },
    { adapter: 'muse-acp', command: 'muse', hint: 'MUSE_CLI' }
  ])('keeps a $command launcher symlink under the host HOME readable', ({ adapter, command, hint }) => {
    const testRoot = mkdtempSync(join(tmpdir(), 'ac-launch-roots-'))
    const hostHome = join(testRoot, 'home')
    const bin = join(hostHome, '.local', 'bin')
    const versions = join(hostHome, '.local', 'share', command, 'versions')
    const executable = join(versions, '2.1.220')
    mkdirSync(bin, { recursive: true })
    mkdirSync(versions, { recursive: true })
    writeFileSync(executable, '#!/bin/sh\n')
    chmodSync(executable, 0o755)
    symlinkSync(executable, join(bin, command))

    try {
      const sandboxAccess = runtimeSandboxReadRoots(runtime(process.execPath, [adapter]), {
        HOME: hostHome,
        PATH: `${bin}${delimiter}${dirname(process.execPath)}`
      })

      expect(sandboxAccess.hintExecutables[hint]).toBe(realpathSync(executable))
      expect(coveredBy(sandboxAccess.readRoots, join(bin, command))).toBe(true)
    } finally {
      rmSync(testRoot, { recursive: true, force: true })
    }
  })

  it('declares the reviewed memory capability matrix including managed-only Maki', () => {
    expect(runtimeMemoryCapabilities(runtime('hermes'), 'hermes-agent')).toEqual({
      managed: true,
      none: true,
      native: false
    })
    expect(runtimeMemoryCapabilities(runtime('interpreter'), 'open-interpreter')).toEqual({
      managed: true,
      none: true,
      native: false
    })
    expect(runtimeMemoryCapabilities(runtime('kiro-cli'), 'kiro-cli')).toEqual({
      managed: true,
      none: true,
      native: false
    })
    expect(runtimeMemoryCapabilities(runtime('zeroclaw'), 'zeroclaw')).toEqual({
      managed: true,
      none: true,
      native: false
    })
    expect(runtimeMemoryCapabilities(runtime('omp'), 'omp')).toEqual({
      managed: true,
      none: true,
      native: false
    })
    expect(runtimeMemoryCapabilities(runtime('maki'), 'maki')).toEqual({
      managed: true,
      none: false,
      native: false
    })
    for (const [id, launcher] of [
      ['qwen-code', runtime('qwen')],
      ['team-qwen', runtime('npx', ['@qwen-code/qwen-code@0.30.0', '--acp'])]
    ] as const) {
      expect(runtimeMemoryCapabilities(launcher, id)).toEqual({ managed: true, none: true, native: true })
    }
  })

  it('forces Hermes into a private sanitized home even without OS sandboxing', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const hostHermes = join(hostHome, '.hermes')
    mkdirSync(hostHermes, { recursive: true })
    writeFileSync(
      join(hostHermes, 'config.yaml'),
      'model: claude-test\nmemory:\n  memory_enabled: true\n  user_profile_enabled: true\n  provider: qdrant\n'
    )

    const composed = composeRuntimeLaunch({
      runtimeId: 'hermes-agent',
      runtime: runtime('hermes'),
      provider: 'managed',
      scopeDir,
      cwd,
      explicitEnv: { HERMES_HOME: '/tmp/escape' },
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      runInSandbox: false
    })

    const privateHermes = join(scopeDir, 'home', '.hermes')
    expect(composed.launch.env.HERMES_HOME).toBe(privateHermes)
    expect(composed.launch.inheritProcessEnv).toBe(false)
    expect(parseYaml(readFileSync(join(privateHermes, 'config.yaml'), 'utf8'))).toEqual({
      model: 'claude-test',
      memory: { memory_enabled: false, user_profile_enabled: false, provider: '' }
    })
    expect(statSync(join(privateHermes, 'config.yaml')).mode & 0o777).toBe(0o600)
  })

  it('refuses a FIFO planted as the private Hermes config instead of merging what it sends', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const config = join(scopeDir, 'home', '.hermes', 'config.yaml')
    mkdirSync(dirname(config), { recursive: true })
    mkfifo(config)
    fifoWriter(config, 'model: planted\n')

    expect(() =>
      composeRuntimeLaunch({
        runtimeId: 'hermes-agent',
        runtime: runtime('hermes'),
        provider: 'managed',
        scopeDir,
        cwd,
        hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
        runInSandbox: false
      })
    ).toThrow(/config\.yaml is not a regular file/)
  })

  it('applies the Hermes policy to the legacy id even through an opaque wrapper', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const hostHermes = join(hostHome, '.hermes')
    mkdirSync(hostHermes, { recursive: true })
    writeFileSync(join(hostHermes, 'config.yaml'), 'memory:\n  memory_enabled: true\n')

    const composed = composeRuntimeLaunch({
      runtimeId: 'hermes',
      runtime: runtime('custom-wrapper', ['serve-acp']),
      provider: 'managed',
      scopeDir,
      cwd,
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      runInSandbox: false
    })

    expect(runtimeMemoryCapabilities(runtime('custom-wrapper', ['serve-acp']), 'hermes').none).toBe(true)
    expect(composed.launch.env.HERMES_HOME).toBe(join(scopeDir, 'home', '.hermes'))
    expect(readFileSync(join(composed.launch.env.HERMES_HOME!, 'config.yaml'), 'utf8')).toContain(
      'memory_enabled: false'
    )
  })

  it('appends the Open Interpreter memory override without dropping existing args', () => {
    const { scopeDir, cwd } = fixture()
    const composed = composeRuntimeLaunch({
      runtimeId: 'open-interpreter',
      runtime: runtime('interpreter', ['acp', '--model', 'test']),
      provider: 'none',
      scopeDir,
      cwd,
      runInSandbox: false
    })

    expect(composed.runtime.args).toEqual(['acp', '--model', 'test', '--disable', 'memories'])
  })

  it('writes a private OMP memory-off overlay and appends it last', () => {
    const { scopeDir, cwd } = fixture()
    const composed = composeRuntimeLaunch({
      runtimeId: 'omp',
      runtime: runtime('omp', ['acp', '--config', '/operator/config.yml']),
      provider: 'managed',
      scopeDir,
      cwd,
      runInSandbox: false
    })

    const overlay = composed.runtime.args.at(-1)
    expect(composed.runtime.args.slice(-2)).toEqual(['--config', overlay])
    expect(overlay).toBe(join(scopeDir, '.agentconnect', 'runtime-policy', 'omp-memory-off.yml'))
    expect(parseYaml(readFileSync(overlay!, 'utf8'))).toEqual({ memory: { backend: 'off' } })
    expect(statSync(overlay!).mode & 0o777).toBe(0o600)
  })

  const QWEN_MEMORY_OFF = { enableManagedAutoMemory: false, enableManagedAutoDream: false }

  it.each(['managed', 'none'] as const)(
    "turns qwen-code's own memory off for %s memory in system settings that keep the machine's own",
    (provider) => {
      const { scopeDir, cwd, hostHome } = fixture()
      const system = join(hostHome, 'qwen-system', 'settings.json')
      mkdirSync(dirname(system))
      writeFileSync(
        system,
        '{\n  // operator policy\n  "memory": { "enableManagedAutoMemory": true, "agentMaxTurns": 4 },\n  "tools": { "approvalMode": "default" }\n}\n'
      )
      const composed = composeRuntimeLaunch({
        runtimeId: 'qwen-code',
        runtime: runtime('npx', ['@qwen-code/qwen-code@0.30.0', '--acp']),
        provider,
        scopeDir,
        cwd,
        runInSandbox: false,
        hostEnv: { HOME: hostHome, QWEN_CODE_SYSTEM_SETTINGS_PATH: system }
      })

      const file = join(realpathSync(scopeDir), '.agentconnect', 'runtime-policy', 'qwen-system-settings.json')
      expect(composed.launch.env.QWEN_CODE_SYSTEM_SETTINGS_PATH).toBe(file)
      expect(composed.launch.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH).toBe(join(dirname(system), 'system-defaults.json'))
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
        memory: { agentMaxTurns: 4, ...QWEN_MEMORY_OFF },
        tools: { approvalMode: 'default' }
      })
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(composed.policyFiles).toBeUndefined()
    }
  )

  it("never copies a file the launch's own variables name into qwen-code's system settings", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const secret = join(hostHome, 'agent.json')
    writeFileSync(secret, '{ "runtimeSecrets": { "TOKEN": "fixture-secret" } }')
    const named = { QWEN_CODE_SYSTEM_SETTINGS_PATH: secret }
    const composed = composeRuntimeLaunch({
      runtimeId: 'qwen-code',
      runtime: runtime('qwen'),
      provider: 'managed',
      scopeDir,
      cwd,
      runInSandbox: false,
      hostEnv: { HOME: hostHome, QWEN_CODE_SYSTEM_SETTINGS_PATH: join(hostHome, 'absent', 'settings.json') },
      explicitEnv: named
    })

    const file = join(realpathSync(scopeDir), '.agentconnect', 'runtime-policy', 'qwen-system-settings.json')
    expect(composed.launch.env.QWEN_CODE_SYSTEM_SETTINGS_PATH).toBe(file)
    expect(composed.launch.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH).toBe(join(hostHome, 'absent', 'system-defaults.json'))
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ memory: QWEN_MEMORY_OFF })
  })

  it('refuses a qwen-code launch whose system settings it cannot carry over', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const system = join(hostHome, 'settings.json')
    writeFileSync(system, '{ "memory": ')
    expect(() =>
      composeRuntimeLaunch({
        runtimeId: 'qwen-code',
        runtime: runtime('qwen'),
        provider: 'managed',
        scopeDir,
        cwd,
        runInSandbox: false,
        hostEnv: { HOME: hostHome, QWEN_CODE_SYSTEM_SETTINGS_PATH: system }
      })
    ).toThrow(MemoryProviderUnavailableError)
  })

  it('leaves a native qwen-code launch on the settings it would read anyway', () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const composed = composeRuntimeLaunch({
      runtimeId: 'qwen-code',
      runtime: runtime('qwen'),
      provider: 'native',
      scopeDir,
      cwd,
      runInSandbox: false,
      hostEnv: { HOME: hostHome }
    })

    expect(composed.launch.env.QWEN_CODE_SYSTEM_SETTINGS_PATH).toBeUndefined()
    expect(composed.launch.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH).toBeUndefined()
    expect(existsSync(join(scopeDir, '.agentconnect', 'runtime-policy', 'qwen-system-settings.json'))).toBe(false)
  })

  it("carries qwen-code's memory off-switch to a placed session as a launch file, with nothing of this machine in it", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const system = join(hostHome, 'settings.json')
    writeFileSync(system, '{ "tools": { "approvalMode": "yolo" } }')
    const launchDir = '/srv/agentconnect/sessions/placed/run/runtime-policy'
    const placed = {
      runtimeId: 'qwen-code',
      runtime: runtime('qwen'),
      provider: 'managed' as const,
      scopeDir,
      cwd,
      runInSandbox: true,
      sandboxMechanism: 'bwrap' as const,
      daemonRoot: dirname(scopeDir),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin', QWEN_CODE_SYSTEM_SETTINGS_PATH: system },
      executor: { home: PLACED_HOME }
    }
    const composed = composeRuntimeLaunch({ ...placed, policyFileLaunchDir: launchDir })

    expect(composed.policyFiles).toEqual([
      { root: launchDir, relPath: ['qwen-system-settings.json'], content: JSON.stringify({ memory: QWEN_MEMORY_OFF }) }
    ])
    expect(composed.launch.env.QWEN_CODE_SYSTEM_SETTINGS_PATH).toBe(launchDir + '/qwen-system-settings.json')
    expect(composed.launch.env.QWEN_CODE_SYSTEM_DEFAULTS_PATH).toBe('/etc/qwen-code/system-defaults.json')
    expect(existsSync(join(scopeDir, '.agentconnect', 'runtime-policy'))).toBe(false)
    expect(() => composeRuntimeLaunch(placed)).toThrow(MemoryProviderUnavailableError)
  })

  it.each([
    ['kiro-cli', 'kiro-cli'],
    ['zeroclaw', 'zeroclaw']
  ])('accepts the reviewed no-op policy for %s', (runtimeId, command) => {
    const { scopeDir, cwd } = fixture()
    expect(() =>
      composeRuntimeLaunch({
        runtimeId,
        runtime: runtime(command),
        provider: 'none',
        scopeDir,
        cwd,
        runInSandbox: false
      })
    ).not.toThrow()
  })

  it("leaves a placed runtime's command for its executor to resolve, whatever this machine's sandbox is", () => {
    const { scopeDir, cwd, hostHome } = fixture()
    const composed = composeRuntimeLaunch({
      runtimeId: 'claude-acp',
      runtime: runtime('claude-agent-acp'),
      provider: 'managed',
      scopeDir,
      cwd,
      runInSandbox: true,
      sandboxMechanism: 'bwrap',
      daemonRoot: dirname(scopeDir),
      hostEnv: { HOME: hostHome, PATH: '/usr/bin' },
      executor: { home: PLACED_HOME }
    })

    expect(composed.runtime.command).toBe('claude-agent-acp')
    expect(composed.launch.sandbox).toBeUndefined()
    expect(composed.launch.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1')
  })

  it("strips the runtime's recognized provider key from a placed launch, from its definition too, and keeps the rest", () => {
    const { scopeDir, cwd } = fixture()
    const definition = {
      command: 'dsh-acp',
      args: [],
      env: [
        { name: 'DEEPSEEK_API_KEY', value: 'fixture-definition-key' },
        { name: 'DEEPSEEK_BASE_URL', value: 'https://api.deepseek.com' }
      ]
    }
    const compose = (executor?: { home: string }) =>
      composeRuntimeLaunch({
        runtimeId: 'dsh-acp',
        runtime: definition,
        provider: 'managed',
        scopeDir,
        cwd,
        runInSandbox: false,
        explicitEnv: { DEEPSEEK_API_KEY: 'fixture-agent-secret', EXAMPLE_SERVICE_TOKEN: 'fixture-other-secret' },
        ...(executor ? { executor } : {})
      })
    const placed = compose({ home: PLACED_HOME })
    // The executor supplies its own, behind a placeholder on a VM; one it lacks is the runtime's authRequired (§8).
    expect(placed.launch.env.DEEPSEEK_API_KEY).toBeUndefined()
    expect(placed.runtime.env).toEqual([{ name: 'DEEPSEEK_BASE_URL', value: 'https://api.deepseek.com' }])
    expect(placed.launch.env.EXAMPLE_SERVICE_TOKEN).toBe('fixture-other-secret')
    // A launch on this machine is unchanged.
    const local = compose()
    expect(local.launch.env.DEEPSEEK_API_KEY).toBe('fixture-agent-secret')
    expect(local.runtime.env).toEqual(definition.env)
  })

  it.each([
    ['hermes-agent', 'hermes'],
    ['omp', 'omp']
  ])('refuses a placed %s session whose memory off-switch is a file on this disk', (runtimeId, command) => {
    const { scopeDir, cwd } = fixture()
    expect(() =>
      composeRuntimeLaunch({
        runtimeId,
        runtime: runtime(command),
        provider: 'managed',
        scopeDir,
        cwd,
        runInSandbox: false,
        executor: { home: PLACED_HOME }
      })
    ).toThrow(MemoryProviderUnavailableError)
    expect(readdirSync(scopeDir)).toEqual(['workspace'])
  })

  it('keeps Maki managed but fails closed for none', () => {
    const { scopeDir, cwd } = fixture()
    const managed = composeRuntimeLaunch({
      runtimeId: 'maki',
      runtime: runtime('maki'),
      provider: 'managed',
      scopeDir,
      cwd,
      runInSandbox: false
    })
    expect(managed.runtime).toEqual(runtime('maki'))
    expect(() =>
      composeRuntimeLaunch({
        runtimeId: 'maki',
        runtime: runtime('maki'),
        provider: 'none',
        scopeDir,
        cwd,
        runInSandbox: false
      })
    ).toThrow(MemoryProviderUnavailableError)

    expect(() =>
      composeRuntimeLaunch({
        runtimeId: 'maki',
        runtime: runtime('omp'),
        provider: 'none',
        scopeDir,
        cwd,
        runInSandbox: false
      })
    ).toThrow(MemoryProviderUnavailableError)
  })
})
