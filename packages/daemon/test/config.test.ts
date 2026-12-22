import { describe, it, expect } from 'vitest'
import { chmodSync, mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HANDBOOK_ENV, HANDBOOK_WRITE_ENV, loadConfig, retiredKeyError } from '../src/config/load-config.js'
import {
  ConfigSchema,
  McpServerDefSchema,
  RuntimeDefSchema,
  sessionRetentionMs,
  workspaceRetentionMs
} from '../src/config/config-schema.js'
import { CP_URL_ENV, WORKSPACE_GIT_ORIGINS_ENV } from '@agentconnect.md/protocol'

function tmpRoot(config: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-cfg-'))
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'config.json'), JSON.stringify(config))
  return root
}

describe('loadConfig', () => {
  describe(`${WORKSPACE_GIT_ORIGINS_ENV} (the operator's clone policy, in a cluster)`, () => {
    const withEnv = <T>(value: string | undefined, run: () => T): T => {
      const previous = process.env[WORKSPACE_GIT_ORIGINS_ENV]
      if (value === undefined) delete process.env[WORKSPACE_GIT_ORIGINS_ENV]
      else process.env[WORKSPACE_GIT_ORIGINS_ENV] = value
      try {
        return run()
      } finally {
        if (previous === undefined) delete process.env[WORKSPACE_GIT_ORIGINS_ENV]
        else process.env[WORKSPACE_GIT_ORIGINS_ENV] = previous
      }
    }

    it('replaces the default list, so a self-managed host can be the only one served', () => {
      const cfg = withEnv('https://gitlab.example.test', () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      expect(cfg.security.workspaceGitAllowedOrigins).toEqual(['https://gitlab.example.test'])
    })

    it("accepts the bare '*' wildcard entry", () => {
      const cfg = withEnv('*', () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      expect(cfg.security.workspaceGitAllowedOrigins).toEqual(['*'])
    })

    it('takes a list, trimming the spacing a values file is likely to hand it', () => {
      const cfg = withEnv(' https://github.com , https://gitlab.example.test:8443 ', () =>
        loadConfig({ root: tmpRoot({ version: 1 }) })
      )
      expect(cfg.security.workspaceGitAllowedOrigins).toEqual([
        'https://github.com',
        'https://gitlab.example.test:8443'
      ])
    })

    it('never overrides a list the config file states', () => {
      const root = tmpRoot({ version: 1, security: { workspaceGitAllowedOrigins: ['https://gitlab.example.test'] } })
      const cfg = withEnv('https://elsewhere.example.test', () => loadConfig({ root }))
      expect(cfg.security.workspaceGitAllowedOrigins).toEqual(['https://gitlab.example.test'])
    })

    // Fatal, not dropped: a silently missing origin is a clone refused later with nothing pointing here.
    it('refuses a malformed entry rather than serving a shorter list', () => {
      expect(() =>
        withEnv('https://gitlab.example.test/group', () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      ).toThrow(WORKSPACE_GIT_ORIGINS_ENV)
    })

    it('is ignored when blank', () => {
      const cfg = withEnv('   ', () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      expect(cfg.security.workspaceGitAllowedOrigins).toEqual(['*'])
    })
  })

  it('loads and validates a minimal config, applying defaults', () => {
    const root = tmpRoot({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] } }
    })
    const cfg = loadConfig({ root })
    expect(cfg.version).toBe(1)
    expect(cfg.runtimes!.claude!.command).toBe('npx')
    expect(cfg.security.isolateAccountApps).toBe(true)
    expect(cfg.security.workspaceGitAllowedOrigins).toEqual(['*'])
    expect(cfg.sandbox).toEqual({
      host: true,
      srt: true,
      microsandbox: { cpus: 2, memoryMiB: 2048, diskGiB: 10, workspaceDiskGiB: 64 },
      env: {},
      mounts: [],
      share: false
    })
    expect(cfg.features.turnFinalContextRefresh).toBe(true)
    expect(cfg.limits.maxAgents).toBe(32)
    expect(cfg.agentsDir).toContain('agents')
    expect(cfg.sessions.retention).toBe('90d') // #485 session retention defaults on
    expect(cfg.sessions.workspaceRetention).toBe('7d')
  })

  it('defaults explicit mounts to read-only without selecting another backend', () => {
    const cfg = ConfigSchema.parse({
      version: 1,
      sandbox: { mounts: [{ source: '/opt/toolchain', target: '/opt/toolchain' }] }
    })
    expect(cfg.sandbox).toEqual({
      host: true,
      srt: true,
      microsandbox: { cpus: 2, memoryMiB: 2048, diskGiB: 10, workspaceDiskGiB: 64 },
      env: {},
      mounts: [{ source: '/opt/toolchain', target: '/opt/toolchain', mode: 'readonly' }],
      share: false
    })
    expect(() =>
      ConfigSchema.parse({
        version: 1,
        sandbox: { mounts: [{ source: '/opt/toolchain', target: '/opt/toolchain', readOnly: true }] }
      })
    ).toThrow()
  })

  it('keeps sandbox.share off unless the machine owner sets it, and takes nothing but a boolean', () => {
    expect(ConfigSchema.parse({ version: 1, sandbox: { microsandbox: true } }).sandbox.share).toBe(false)
    expect(ConfigSchema.parse({ version: 1, sandbox: { share: true } }).sandbox.share).toBe(true)
    expect(() => ConfigSchema.parse({ version: 1, sandbox: { share: 'yes' } })).toThrow()
  })

  it('keeps the store in SQLite unless the owner names a PostgreSQL credentials file (#2188)', () => {
    expect(ConfigSchema.parse({ version: 1 }).store).toEqual({ backend: 'sqlite' })
    expect(ConfigSchema.parse({ version: 1, store: { backend: 'postgres', configFile: 'pg.json' } }).store).toEqual({
      backend: 'postgres',
      configFile: 'pg.json'
    })
    expect(() => ConfigSchema.parse({ version: 1, store: { backend: 'postgres' } })).toThrow()
    expect(() => ConfigSchema.parse({ version: 1, store: { backend: 'mysql' } })).toThrow()
  })

  it('rejects a strategy it does not implement, and the retired backend key', () => {
    expect(() => ConfigSchema.parse({ version: 1, sandbox: { backend: 'srt' } })).toThrow()
    expect(() => ConfigSchema.parse({ version: 1, sandbox: { docker: true } })).toThrow()
    expect(() => ConfigSchema.parse({ version: 1, security: { requireSandbox: true } })).toThrow()
  })

  it('offers every strategy by default and takes false, true or parameters for each (session-executors.md §5)', () => {
    const table = (sandbox: Record<string, unknown>) => {
      const parsed = ConfigSchema.parse({ version: 1, sandbox }).sandbox
      return { host: parsed.host, srt: parsed.srt, microsandbox: parsed.microsandbox }
    }
    expect(table({})).toEqual({
      host: true,
      srt: true,
      microsandbox: { cpus: 2, memoryMiB: 2048, diskGiB: 10, workspaceDiskGiB: 64 }
    })
    expect(table({ host: false, srt: {}, microsandbox: false })).toEqual({
      host: false,
      srt: true,
      microsandbox: false
    })
    expect(table({ microsandbox: true }).microsandbox).toEqual({
      cpus: 2,
      memoryMiB: 2048,
      diskGiB: 10,
      workspaceDiskGiB: 64
    })
    expect(table({ microsandbox: { cpus: 4 } }).microsandbox).toEqual({
      cpus: 4,
      memoryMiB: 2048,
      diskGiB: 10,
      workspaceDiskGiB: 64
    })
    expect(() => table({ host: 'yes' })).toThrow()
    expect(() => table({ srt: { profile: 'strict' } })).toThrow()
  })

  it('refuses a file that still sets a retired key, naming its replacement (#2463)', () => {
    const load = (config: unknown) => () => loadConfig({ root: tmpRoot(config) })
    expect(load({ version: 1, sandbox: { backend: 'microsandbox', microsandbox: { cpus: 4 } } })).toThrow(
      'sandbox.backend is no longer supported: remove "backend: "microsandbox"" — the sandbox table offers every strategy by default'
    )
    expect(load({ version: 1, security: { requireSandbox: true } })).toThrow(
      'security.requireSandbox is no longer supported: set "sandbox": { "host": false } instead'
    )
    expect(load({ version: 1, security: { requireSandbox: false } })).toThrow(
      'security.requireSandbox is no longer supported: remove it (sandbox.host is on by default)'
    )
    // The replacement loads without a word.
    expect(loadConfig({ root: tmpRoot({ version: 1, sandbox: { host: false } }) }).sandbox.host).toBe(false)
    expect(retiredKeyError({ version: 1, sandbox: { host: false }, security: {} })).toBeUndefined()
  })

  it('loads sandbox environment values literally, including empty values', () => {
    const env = { PNPM_CONFIG_STORE_DIR: '${HOME}/.local/share/pnpm/store', EMPTY: '' }
    expect(loadConfig({ root: tmpRoot({ version: 1, sandbox: { env } }) }).sandbox.env).toEqual(env)
  })

  it.each([{ 'BAD=NAME': 'value' }, { TOKEN: 'value\0' }, { PORT: 8080 }])(
    'rejects invalid sandbox environment entries: %j',
    (env) => {
      expect(() => ConfigSchema.parse({ version: 1, sandbox: { env } })).toThrow()
    }
  )

  it('allows the release image default without adding Docker lifecycle configuration', () => {
    const microsandbox = (value: unknown) =>
      ConfigSchema.parse({ version: 1, sandbox: { microsandbox: value } }).sandbox.microsandbox
    expect(microsandbox({})).toEqual({ cpus: 2, memoryMiB: 2048, diskGiB: 10, workspaceDiskGiB: 64 })
    for (const image of ['', '  ']) expect(() => microsandbox({ image })).toThrow()
    expect(microsandbox({ image: 'registry.example.test/runtime:test' })).toEqual({
      image: 'registry.example.test/runtime:test',
      cpus: 2,
      memoryMiB: 2048,
      diskGiB: 10,
      workspaceDiskGiB: 64
    })
    expect(() => microsandbox({ docker: true })).toThrow('docker')
  })

  it.each([
    ['cpus', 255],
    ['memoryMiB', 0xffffffff],
    ['diskGiB', Math.floor(0xffffffff / 1024)]
  ])('bounds microsandbox %s to positive integers supported by the backend', (field, max) => {
    const config = (value: number) => ({
      version: 1,
      sandbox: { microsandbox: { image: 'registry.example.test/runtime:test', [field]: value } }
    })
    for (const value of [0, -1, 1.5, Number(max) + 1]) {
      expect(() => ConfigSchema.parse(config(value))).toThrow()
    }
    expect(() => ConfigSchema.parse(config(Number(max)))).not.toThrow()
  })

  it.each(['sandboxReadRoots', 'sandboxWriteRoots'])('rejects removed security.%s rather than ignoring it', (field) => {
    expect(() => ConfigSchema.parse({ version: 1, security: { [field]: [] } })).toThrow(field)
  })

  // A pool daemon has no config file, so the two Handbook switches reach it through its environment.
  describe('the Handbook switches (organization-handbook.md §5, §8)', () => {
    const withEnv = <T>(env: Record<string, string | undefined>, run: () => T): T => {
      const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]))
      const set = (values: Record<string, string | undefined>) => {
        for (const [name, value] of Object.entries(values))
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
      }
      set(env)
      try {
        return run()
      } finally {
        set(previous)
      }
    }
    const none = { [HANDBOOK_ENV]: undefined, [HANDBOOK_WRITE_ENV]: undefined }

    it('are both on unless something turns them off', () => {
      const cfg = withEnv(none, () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      expect(cfg.features).toMatchObject({ handbook: true, handbookWrite: true })
      const other = withEnv(none, () =>
        loadConfig({ root: tmpRoot({ version: 1, features: { sessionSteering: false } }) })
      )
      expect(other.features).toMatchObject({ handbook: true, handbookWrite: true, sessionSteering: false })
    })

    it('are read from the config file, each on its own', () => {
      const root = tmpRoot({ version: 1, features: { handbook: false, handbookWrite: false } })
      const cfg = withEnv(none, () => loadConfig({ root }))
      expect(cfg.features).toMatchObject({ handbook: false, handbookWrite: false })
      const reads = withEnv(none, () =>
        loadConfig({ root: tmpRoot({ version: 1, features: { handbookWrite: false } }) })
      )
      expect(reads.features).toMatchObject({ handbook: true, handbookWrite: false })
    })

    it.each(['false', '0', ' FALSE '])('are turned off by the environment where the file is silent (%j)', (value) => {
      const cfg = withEnv({ [HANDBOOK_ENV]: value, [HANDBOOK_WRITE_ENV]: value }, () =>
        loadConfig({ root: tmpRoot({ version: 1 }) })
      )
      expect(cfg.features).toMatchObject({ handbook: false, handbookWrite: false })
    })

    it('are set one at a time', () => {
      const cfg = withEnv({ [HANDBOOK_ENV]: undefined, [HANDBOOK_WRITE_ENV]: 'false' }, () =>
        loadConfig({ root: tmpRoot({ version: 1, features: { sessionSteering: false } }) })
      )
      expect(cfg.features).toMatchObject({ handbook: true, handbookWrite: false, sessionSteering: false })
    })

    it('yield to a file that states the switch', () => {
      const root = tmpRoot({ version: 1, features: { handbook: false, handbookWrite: false } })
      const cfg = withEnv({ [HANDBOOK_ENV]: 'true', [HANDBOOK_WRITE_ENV]: 'true' }, () => loadConfig({ root }))
      expect(cfg.features).toMatchObject({ handbook: false, handbookWrite: false })
    })

    it.each(['', 'true', '1', 'off', 'no'])('stay on for any other value (%j)', (value) => {
      const cfg = withEnv({ [HANDBOOK_ENV]: value, [HANDBOOK_WRITE_ENV]: value }, () =>
        loadConfig({ root: tmpRoot({ version: 1 }) })
      )
      expect(cfg.features).toMatchObject({ handbook: true, handbookWrite: true })
    })
  })

  // An in-cluster daemon is born with no config file and no key: the deployment injects the
  // control plane's address, and the pod's projected token is the credential.
  describe(`${CP_URL_ENV} (the in-cluster bootstrap)`, () => {
    const withEnv = <T>(value: string | undefined, run: () => T): T => {
      const previous = process.env[CP_URL_ENV]
      if (value === undefined) delete process.env[CP_URL_ENV]
      else process.env[CP_URL_ENV] = value
      try {
        return run()
      } finally {
        if (previous === undefined) delete process.env[CP_URL_ENV]
        else process.env[CP_URL_ENV] = previous
      }
    }

    it('supplies the control-plane URL and turns the connection on', () => {
      const cfg = withEnv('wss://api.example.test/daemon/ws', () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      expect(cfg.controlPlane.url).toBe('wss://api.example.test/daemon/ws')
      expect(cfg.controlPlane.enabled).toBe(true)
      expect(cfg.controlPlane.key).toBeUndefined()
    })

    it('never overrides a URL the config or a flag already stated', () => {
      const root = tmpRoot({ version: 1, controlPlane: { enabled: true, url: 'wss://configured.example.test/x' } })
      const cfg = withEnv('wss://api.example.test/daemon/ws', () => loadConfig({ root }))
      expect(cfg.controlPlane.url).toBe('wss://configured.example.test/x')
    })

    it('still yields to --no-cp', () => {
      const cfg = withEnv('wss://api.example.test/daemon/ws', () =>
        loadConfig({ root: tmpRoot({ version: 1 }), overrides: { noCp: true } })
      )
      expect(cfg.controlPlane.enabled).toBe(false)
    })

    it('is ignored when blank, rather than configuring an empty endpoint', () => {
      const cfg = withEnv('   ', () => loadConfig({ root: tmpRoot({ version: 1 }) }))
      expect(cfg.controlPlane.url).toBeUndefined()
      expect(cfg.controlPlane.enabled).toBe(false)
    })
  })

  it("session retention accepts 'never' or any '<n>d' and maps to sweep windows", () => {
    expect(loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: 'never' } }) }).sessions.retention).toBe(
      'never'
    )
    // Any positive integer day count is a valid window.
    expect(loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: '3d' } }) }).sessions.retention).toBe('3d')
    expect(loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: '90d' } }) }).sessions.retention).toBe('90d')
    // Legacy keywords from existing local config files normalize to day counts.
    expect(loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: '2weeks' } }) }).sessions.retention).toBe(
      '14d'
    )
    expect(loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: '1month' } }) }).sessions.retention).toBe(
      '30d'
    )
    // Zero / non-day shapes are rejected.
    expect(() => loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: '0d' } }) })).toThrow()
    expect(() => loadConfig({ root: tmpRoot({ version: 1, sessions: { retention: '7' } }) })).toThrow()
    expect(sessionRetentionMs('never')).toBeNull()
    expect(sessionRetentionMs('7d')).toBe(7 * 24 * 3_600_000)
    expect(sessionRetentionMs('3d')).toBe(3 * 24 * 3_600_000)
    expect(sessionRetentionMs('30d')).toBe(30 * 24 * 3_600_000)
    expect(sessionRetentionMs('90d')).toBe(90 * 24 * 3_600_000)
  })

  it('reclaims a workspace no later than its row, and never keeps it past a purge', () => {
    const DAY = 24 * 3_600_000
    expect(workspaceRetentionMs({ retention: '90d', workspaceRetention: '7d' })).toBe(7 * DAY)
    expect(workspaceRetentionMs({ retention: '3d', workspaceRetention: '7d' })).toBe(3 * DAY)
    expect(workspaceRetentionMs({ retention: '30d', workspaceRetention: 'never' })).toBe(30 * DAY)
    expect(workspaceRetentionMs({ retention: 'never', workspaceRetention: '7d' })).toBe(7 * DAY)
    expect(workspaceRetentionMs({ retention: 'never', workspaceRetention: 'never' })).toBeNull()
    expect(() => loadConfig({ root: tmpRoot({ version: 1, sessions: { workspaceRetention: '0d' } }) })).toThrow()
  })

  it.skipIf(process.platform === 'win32')('repairs an existing config file to owner-only permissions', () => {
    const root = tmpRoot({ version: 1 })
    const file = join(root, 'config.json')
    chmodSync(file, 0o644)

    loadConfig({ root })

    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('rejects an invalid config (bad version)', () => {
    const root = tmpRoot({ version: 2, runtimes: {} })
    expect(() => loadConfig({ root })).toThrow()
  })

  it('throws a clear error when the config file is missing and not optional', () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-cfg-')) // no config.json written
    expect(() => loadConfig({ root })).toThrow(/config not found/)
  })

  it('optional: returns schema defaults (CP disabled, no runtimes) when config is absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-cfg-')) // no config.json written
    const cfg = loadConfig({ root, optional: true })
    expect(cfg.version).toBe(1)
    expect(cfg.runtimes).toBeUndefined() // none from file → resolveRuntimes fills from registry
    expect(cfg.limits.maxAgents).toBe(32)
    expect(cfg.agentsDir).toContain('agents')
  })

  it('autoCreate: writes an empty config (CP disabled) when absent and runs local', () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-cfg-')) // no config.json written
    const file = join(root, 'config.json')
    expect(existsSync(file)).toBe(false)
    const cfg = loadConfig({ root, autoCreate: true })
    expect(existsSync(file)).toBe(true) // file was generated
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1 })
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(cfg.controlPlane?.enabled).toBe(false) // fully local, no CP
    expect(cfg.limits.maxAgents).toBe(32)
  })

  it('applies CLI/env overrides over file values', () => {
    const root = tmpRoot({
      version: 1,
      controlPlane: { enabled: true, url: 'wss://file.example/daemon' },
      runtimes: { claude: { command: 'npx', args: [] } }
    })
    const cfg = loadConfig({
      root,
      overrides: { apiUrl: 'wss://override.example/daemon', logLevel: 'debug' }
    })
    expect(cfg.controlPlane?.url).toBe('wss://override.example/daemon')
    expect(cfg.logging.level).toBe('debug')
  })

  it('serves AHP by default and lets the file opt out', () => {
    expect(loadConfig({ root: tmpRoot({ version: 1 }) }).features.ahp.mode).toBe('on')
    expect(loadConfig({ root: tmpRoot({ version: 1, features: { ahp: { mode: 'off' } } }) }).features.ahp.mode).toBe(
      'off'
    )
  })

  it('lets --ahp-mode override the file and refuses an unknown mode', () => {
    const root = tmpRoot({ version: 1, features: { ahp: { mode: 'shadow' } } })
    expect(loadConfig({ root }).features.ahp.mode).toBe('shadow')
    expect(loadConfig({ root, overrides: { ahpMode: 'on' } }).features.ahp.mode).toBe('on')
    expect(() => loadConfig({ root, overrides: { ahpMode: 'yes' } })).toThrow('--ahp-mode must be off, shadow or on')
  })

  it('allows the daemon to opt out of account-app isolation explicitly', () => {
    const root = tmpRoot({ version: 1, security: { isolateAccountApps: false } })
    expect(loadConfig({ root }).security.isolateAccountApps).toBe(false)
  })

  it('enables turn-final context refresh only through the explicit rollout flag', () => {
    const root = tmpRoot({ version: 1, features: { turnFinalContextRefresh: true } })
    expect(loadConfig({ root }).features.turnFinalContextRefresh).toBe(true)
  })

  it('normalizes an operator-owned workspace Git origin allowlist', () => {
    const root = tmpRoot({
      version: 1,
      security: {
        workspaceGitAllowedOrigins: ['HTTPS://Git.Example.:443/', 'ssh://git.example:2222']
      }
    })
    expect(loadConfig({ root }).security.workspaceGitAllowedOrigins).toEqual([
      'https://git.example',
      'ssh://git.example:2222'
    ])
  })

  it('allows remote Git to be disabled and rejects path-scoped origin rules', () => {
    expect(
      loadConfig({ root: tmpRoot({ version: 1, security: { workspaceGitAllowedOrigins: [] } }) }).security
    ).toMatchObject({ workspaceGitAllowedOrigins: [] })
    const root = tmpRoot({
      version: 1,
      security: { workspaceGitAllowedOrigins: ['https://git.example/acme'] }
    })
    expect(() => loadConfig({ root })).toThrow(/workspace Git origins/)
  })

  it('passing --api-url/--api-key enables the control plane (defaults off)', () => {
    const root = tmpRoot({ version: 1 }) // no controlPlane block → enabled defaults false
    const cfg = loadConfig({ root, overrides: { apiUrl: 'ws://cp/daemon/ws', apiKey: 'tok' } })
    expect(cfg.controlPlane.enabled).toBe(true)
    expect(cfg.controlPlane.url).toBe('ws://cp/daemon/ws')
    expect(cfg.controlPlane.key).toBe('tok')
  })

  it('--no-cp wins even when --api-url is also passed', () => {
    const root = tmpRoot({ version: 1 })
    const cfg = loadConfig({ root, overrides: { apiUrl: 'ws://cp/daemon/ws', noCp: true } })
    expect(cfg.controlPlane.enabled).toBe(false)
  })

  it('loads configured MCP servers (defaults applied)', () => {
    const root = tmpRoot({
      version: 1,
      mcpServers: {
        files: { command: 'mcp-files' },
        search: { transport: 'http', url: 'http://localhost:9000/mcp' }
      }
    })
    const cfg = loadConfig({ root })
    expect(cfg.mcpServers?.files).toEqual({ transport: 'stdio', command: 'mcp-files', args: [], env: [], headers: [] })
    expect(cfg.mcpServers?.search?.url).toBe('http://localhost:9000/mcp')
  })

  it('accepts operator-owned runtime and stdio MCP read roots', () => {
    expect(RuntimeDefSchema.parse({ command: 'runtime', readRoots: ['/opt/runtime'] }).readRoots).toEqual([
      '/opt/runtime'
    ])
    expect(McpServerDefSchema.parse({ command: 'mcp', readRoots: ['/opt/mcp'] }).readRoots).toEqual(['/opt/mcp'])
  })

  it('loads an operator-owned stdio memory-plugin allowlist', () => {
    const root = tmpRoot({
      version: 1,
      memoryPlugins: {
        'mem0-oss': {
          command: '/opt/agentconnect/mem0-wrapper',
          args: ['--stdio'],
          env: [{ name: 'MEM0_DIALECT', value: 'oss' }],
          secretEnv: { apiKey: 'MEM0_API_KEY' }
        }
      }
    })
    expect(loadConfig({ root }).memoryPlugins?.['mem0-oss']).toEqual({
      command: '/opt/agentconnect/mem0-wrapper',
      args: ['--stdio'],
      env: [{ name: 'MEM0_DIALECT', value: 'oss' }],
      secretEnv: { apiKey: 'MEM0_API_KEY' }
    })
  })

  it('rejects path-like command references and colliding static/secret env targets', () => {
    expect(() =>
      loadConfig({
        root: tmpRoot({ version: 1, memoryPlugins: { '../../tenant-command': { command: 'wrapper' } } })
      })
    ).toThrow(/commandRef/)
    expect(() =>
      loadConfig({
        root: tmpRoot({
          version: 1,
          memoryPlugins: {
            local: {
              command: 'wrapper',
              env: [{ name: 'MEM0_API_KEY', value: 'static' }],
              secretEnv: { apiKey: 'MEM0_API_KEY' }
            }
          }
        })
      })
    ).toThrow(/secret env/)
  })
})

describe('McpServerDefSchema', () => {
  it('defaults to stdio and fills args/env/headers', () => {
    const def = McpServerDefSchema.parse({ command: 'mcp-files' })
    expect(def).toEqual({ transport: 'stdio', command: 'mcp-files', args: [], env: [], headers: [] })
  })

  it('accepts http/sse defs with a url', () => {
    expect(McpServerDefSchema.parse({ transport: 'http', url: 'http://h/mcp' }).transport).toBe('http')
    expect(McpServerDefSchema.parse({ transport: 'sse', url: 'http://h/sse' }).transport).toBe('sse')
  })

  it('rejects a stdio def without a command', () => {
    expect(() => McpServerDefSchema.parse({})).toThrow(/command/)
    expect(() => McpServerDefSchema.parse({ transport: 'stdio', url: 'http://h' })).toThrow(/command/)
  })

  it('rejects an http/sse def without a url', () => {
    expect(() => McpServerDefSchema.parse({ transport: 'http', command: 'x' })).toThrow(/url/)
    expect(() => McpServerDefSchema.parse({ transport: 'sse' })).toThrow(/url/)
  })
})
