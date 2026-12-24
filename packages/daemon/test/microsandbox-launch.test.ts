import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { prepareMicrosandboxLaunch, type PrepareMicrosandboxLaunchOptions } from '../src/microsandbox/launch.js'
import { microsandboxSupportMounts } from '../src/microsandbox/support.js'
import {
  missingByName,
  sessionDiskHolding,
  sessionDiskOf,
  writeSessionDiskRecord
} from '../src/workspace/session-layout.js'
import { callDirIn } from '../src/meetings/call-place.js'
import { callCoordinate } from '../src/session/subsession-coordinate.js'
import { gitcredShimPath } from '../src/cp/agent-channel-server.js'
import { hostKeyDirName, sessionHostKey } from '../src/acp/host-key.js'
import { prepareRuntimeLaunch } from '../src/launch/prepare.js'
import { composeRuntimeLaunch } from '../src/launch/compose.js'
import { nativeRuntimeMemorySpecFor } from '../src/memory/runtime/capabilities.js'
import * as credentials from '../src/runtimes/runtime-credentials.js'
import { openCodeKeyEnv } from '../src/runtimes/opencode-host-keys.js'
import { fakeOpenCode, openCodeKeyEntry } from './opencode-support.js'
import { codexLaunchProfiles } from '../src/acp/codex-permission-profiles.js'

const roots: string[] = []
function fixture(): PrepareMicrosandboxLaunchOptions & { root: string; hostHome: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ac-msb-')))
  roots.push(root)
  const scopeDir = join(root, 'agent')
  const cwd = join(scopeDir, 'workspace')
  const hostHome = join(root, 'host')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(hostHome)
  return {
    root,
    hostHome,
    runtimeId: 'test',
    scopeDir,
    cwd,
    mounts: [],
    stateSourceEnv: { HOME: hostHome }
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('prepareMicrosandboxLaunch', () => {
  function openCodeFixture(entries: unknown[]) {
    const base = fixture()
    const fake = fakeOpenCode(base.root, entries)
    const opts = { ...base, runtimeId: 'opencode', stateSourceEnv: { HOME: base.hostHome, PATH: fake.PATH } }
    return { opts, fake }
  }
  const oauthEntry = {
    id: 'cre_openai',
    integrationID: 'openai',
    label: 'openai',
    active: true,
    value: {
      type: 'oauth',
      methodID: 'browser',
      access: 'fixture-oauth-access',
      refresh: 'fixture-refresh',
      expires: 1
    }
  }

  it.skipIf(process.platform !== 'linux')(
    'binds exported OpenCode API keys through variables, leaves other sign-ins on the host, and follows rotation',
    () => {
      const { opts, fake } = openCodeFixture([
        openCodeKeyEntry('opencode', 'fixture-zen-key'),
        openCodeKeyEntry('deepseek', 'fixture-deepseek-key'),
        oauthEntry,
        openCodeKeyEntry('blank', ''),
        openCodeKeyEntry('inactive', 'fixture-inactive-key', false),
        { ...openCodeKeyEntry('external', 'unused'), value: { type: 'external', methodID: 'cli' } }
      ])
      const launch = prepareMicrosandboxLaunch(opts)
      const secrets = launch.microsandbox.secrets!
      expect(secrets.map(({ host }) => host)).toEqual([['api.deepseek.com'], ['opencode.ai']])
      const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!)
      expect(Object.keys(config.provider).sort()).toEqual(['deepseek', 'opencode'])
      for (const [provider, secret] of [
        ['deepseek', secrets[0]!],
        ['opencode', secrets[1]!]
      ] as const) {
        expect(secret.env).toBe(openCodeKeyEnv(provider))
        expect(config.provider[provider].options.apiKey).toBe(`{env:${secret.env}}`)
        expect(launch.env[secret.env]).toBe(secret.placeholder)
      }
      for (const key of ['fixture-zen-key', 'fixture-deepseek-key', 'fixture-oauth-access', 'fixture-inactive-key'])
        expect(JSON.stringify(launch)).not.toContain(key)
      expect(existsSync(join(launch.runtimeHome!, '.local', 'share', 'opencode'))).toBe(false)
      fake.write([openCodeKeyEntry('opencode', 'fixture-rotated-key')])
      const resumed = prepareMicrosandboxLaunch(opts)
      expect(resumed.microsandbox.secrets!.map((secret) => secret.readValue())).toEqual(['fixture-rotated-key'])
    }
  )

  // The fake `opencode` is a shell script.
  it.skipIf(process.platform === 'win32')('keeps an OpenCode sign-in with no API key out of the guest', () => {
    const { opts } = openCodeFixture([oauthEntry])
    const launch = prepareMicrosandboxLaunch(opts)
    expect(launch.microsandbox.secrets).toBeUndefined()
    expect(launch.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
    expect(Object.keys(launch.env).filter((name) => name.startsWith('OPENCODE_API_'))).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('does not import host OpenCode credentials for a custom runtime id', () => {
    const { opts } = openCodeFixture([openCodeKeyEntry('opencode', 'fixture-key'), oauthEntry])
    const launch = prepareMicrosandboxLaunch({
      ...opts,
      runtimeId: 'custom-opencode',
      runtime: { command: 'opencode', args: ['acp'], env: [] }
    })
    expect(launch.microsandbox.secrets).toBeUndefined()
    expect(JSON.stringify(launch)).not.toContain('fixture-key')
  })

  it.skipIf(process.platform !== 'linux').each(['fixture-shared-"key\\value', 'local'])(
    'preserves shared-key routing and unrelated text for %j',
    (key) => {
      const { opts } = openCodeFixture([openCodeKeyEntry('east', key), openCodeKeyEntry('west', key)])
      const config = {
        instructions: ['./local-rules.md'],
        provider: {
          east: { options: { baseURL: 'https://east.example.test/v1', apiKey: key } },
          west: { options: { baseURL: 'https://west.example.test/v1', apiKey: key } }
        }
      }
      const source = join(opts.hostHome, '.config', 'opencode', 'opencode.json')
      mkdirSync(dirname(source), { recursive: true })
      writeFileSync(source, JSON.stringify(config))
      const launch = prepareMicrosandboxLaunch({
        ...opts,
        explicitEnv: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
          MODEL_TOKEN: key,
          AUTH_HEADER: `Bearer ${key}`,
          INSTRUCTIONS: 'keep local files'
        }
      })
      expect(launch.microsandbox.secrets).toHaveLength(1)
      const secret = launch.microsandbox.secrets![0]!
      expect(secret.host).toEqual(['east.example.test', 'west.example.test'])
      const privateConfig = JSON.parse(
        readFileSync(join(launch.runtimeHome!, '.config', 'opencode', 'opencode.json'), 'utf8')
      )
      const envConfig = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!)
      for (const provider of ['east', 'west']) {
        expect(privateConfig.provider[provider].options.apiKey).toBe(secret.placeholder)
        expect(envConfig.provider[provider].options.apiKey).toBe(secret.placeholder)
      }
      expect(launch.env.MODEL_TOKEN).toBe(secret.placeholder)
      expect(launch.env.AUTH_HEADER).toBe(`Bearer ${secret.placeholder}`)
      expect(launch.env.INSTRUCTIONS).toBe('keep local files')
      expect(privateConfig.instructions).toEqual(config.instructions)
      expect(envConfig.instructions).toEqual(config.instructions)
      expect(secret.readValue()).toBe(key)
      expect(JSON.parse(readFileSync(source, 'utf8'))).toEqual(config)
    }
  )

  it.skipIf(process.platform !== 'linux')('skips symlinked host OpenCode configuration like native seeding', () => {
    const { opts } = openCodeFixture([openCodeKeyEntry('opencode', 'fixture-key')])
    const target = join(opts.hostHome, 'managed-config.json')
    writeFileSync(target, 'invalid unused configuration')
    const config = join(opts.hostHome, '.config', 'opencode', 'opencode.json')
    mkdirSync(dirname(config), { recursive: true })
    symlinkSync(target, config)
    const launch = prepareMicrosandboxLaunch(opts)
    expect(launch.microsandbox.secrets![0]!.host).toEqual(['opencode.ai'])
    expect(existsSync(join(launch.runtimeHome!, '.config', 'opencode', 'opencode.json'))).toBe(false)
    expect(readFileSync(target, 'utf8')).toBe('invalid unused configuration')
  })

  it.skipIf(process.platform !== 'linux')(
    'uses trusted OpenCode JSONC routing and projects duplicate keys in config',
    () => {
      const key = 'fixture-custom-provider-key'
      const { opts } = openCodeFixture([openCodeKeyEntry('custom', key)])
      const config = join(opts.hostHome, '.config', 'opencode', 'opencode.jsonc')
      mkdirSync(dirname(config), { recursive: true })
      writeFileSync(
        config,
        `// host config\n${JSON.stringify({ provider: { custom: { options: { baseURL: 'https://gateway.example.test/v1', apiKey: key } } } })}`
      )
      const launch = prepareMicrosandboxLaunch(opts)
      expect(launch.microsandbox.secrets![0]!.host).toEqual(['gateway.example.test'])
      const guestConfig = readFileSync(join(launch.runtimeHome!, '.config', 'opencode', 'opencode.jsonc'), 'utf8')
      expect(guestConfig).not.toContain(key)
      expect(guestConfig).toContain(launch.microsandbox.secrets![0]!.placeholder)
      expect(() =>
        prepareMicrosandboxLaunch({ ...opts, mounts: [{ source: config, target: '/config-copy', mode: 'readonly' }] })
      ).toThrow(/protected host (path|credential source)/)
      expect(readFileSync(config, 'utf8')).toContain(key)
    }
  )

  it.skipIf(process.platform !== 'linux')(
    "routes a key by either config shape or its models' APIs, and gives SRT the key as a variable",
    () => {
      const key = 'fixture-settings-provider-key'
      const { opts } = openCodeFixture([
        openCodeKeyEntry('deepseek', 'fixture-independent-key'),
        openCodeKeyEntry('modeled', 'fixture-modeled-key'),
        openCodeKeyEntry('settings', key)
      ])
      const config = join(opts.hostHome, '.config', 'opencode', 'opencode.json')
      mkdirSync(dirname(config), { recursive: true })
      writeFileSync(
        config,
        JSON.stringify({
          provider: { modeled: { models: { alternate: { provider: { api: 'https://alternate.example.test/v1' } } } } },
          providers: { settings: { settings: { baseURL: 'https://api.example.test/v1' } } }
        })
      )
      const launch = prepareMicrosandboxLaunch(opts)
      expect(launch.microsandbox.secrets!.map(({ host }) => host)).toEqual([
        ['api.deepseek.com'],
        ['alternate.example.test'],
        ['api.example.test']
      ])
      const srtScope = join(opts.root, 'srt')
      const srtCwd = join(srtScope, 'workspace')
      mkdirSync(srtCwd, { recursive: true })
      const srt = prepareRuntimeLaunch({
        ...opts,
        scopeDir: srtScope,
        cwd: srtCwd,
        runInSandbox: true,
        daemonRoot: opts.root,
        sandboxMechanism: 'bwrap'
      })
      const name = openCodeKeyEnv('settings')
      expect(srt.env[name]).toBe(key)
      expect(JSON.parse(srt.env.OPENCODE_CONFIG_CONTENT!).provider.settings.options.apiKey).toBe(`{env:${name}}`)
    }
  )

  it.skipIf(process.platform !== 'linux').each([undefined, 'http://localhost:11434/v1'])(
    'keeps an unroutable OpenCode key hidden without blocking other providers: %j',
    (baseURL) => {
      const key = 'fixture-unroutable-key'
      for (const withSupported of [true, false]) {
        const { opts } = openCodeFixture([
          openCodeKeyEntry('custom', key),
          ...(withSupported ? [openCodeKeyEntry('opencode', 'fixture-supported-key')] : [])
        ])
        const launch = prepareMicrosandboxLaunch({
          ...opts,
          explicitEnv: {
            MODEL_TOKEN: key,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { custom: { options: { baseURL, apiKey: key } } } })
          }
        })
        expect(launch.microsandbox.secrets).toHaveLength(withSupported ? 1 : 0)
        if (withSupported) expect(launch.microsandbox.secrets![0]!.host).toEqual(['opencode.ai'])
        else expect(launch.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
        expect(launch.env.MODEL_TOKEN).toMatch(/^msb-secret-OPENCODE_API_/)
        expect(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!).provider.custom.options.apiKey).toBe(
          launch.env.MODEL_TOKEN
        )
        expect(JSON.stringify(launch)).not.toContain(key)
      }
    }
  )

  it.skipIf(process.platform !== 'linux').each(['legacy', 'versioned', 'dotenv'])(
    'protects %s DeepSeek keys while preserving other private provider credentials',
    (format) => {
      const opts = fixture()
      const hostDsh = join(opts.hostHome, '.dsh')
      const guestDsh = join(opts.scopeDir, 'home', '.dsh')
      mkdirSync(hostDsh)
      mkdirSync(guestDsh, { recursive: true })
      const key = 'fixture-deepseek-host-key'
      const file = format === 'dotenv' ? '.env' : '.credentials.yaml'
      const content =
        format === 'dotenv'
          ? `DEEPSEEK_API_KEY=${key}\nOPENROUTER_API_KEY=fixture-other-provider\n`
          : format === 'versioned'
            ? `version: 1\nrefs:\n  DEEPSEEK_API_KEY: ${key}\n  OPENROUTER_API_KEY: fixture-other-provider\nrecords:\n  login:\n    token: fixture-oauth-grant\n`
            : `DEEPSEEK_API_KEY: ${key}\nOPENROUTER_API_KEY: fixture-other-provider\n`
      writeFileSync(join(hostDsh, file), content)
      writeFileSync(join(guestDsh, file), content.replace('fixture-other-provider', 'fixture-private-login'))
      const launch = prepareMicrosandboxLaunch({ ...opts, runtimeId: 'dsh-acp' })
      const secret = launch.microsandbox.secrets![0]!
      expect(secret.readValue()).toBe(key)
      expect(launch.env.DEEPSEEK_API_KEY).toBe(secret.placeholder)
      expect(launch.env.NODE_EXTRA_CA_CERTS).toBe('/.msb/tls/ca.pem')
      expect(JSON.stringify(launch)).not.toContain(key)
      expect(secret.host).toBe('api.deepseek.com')
      const projected = readFileSync(join(guestDsh, file), 'utf8')
      expect(projected).not.toContain(key)
      expect(projected).toContain('fixture-private-login')
      expect(projected).toContain(secret.placeholder)
      if (format === 'versioned') expect(projected).toContain('fixture-oauth-grant')
      expect(readFileSync(join(hostDsh, file), 'utf8')).toBe(content)
    }
  )

  it.skipIf(process.platform !== 'linux')(
    'rejects host credential mounts and symlinked private copies instead of modifying the host',
    () => {
      const opts = fixture()
      const hostDsh = join(opts.hostHome, '.dsh')
      mkdirSync(hostDsh)
      const source = join(hostDsh, '.credentials.yaml')
      const content = 'DEEPSEEK_API_KEY: fixture-host-key\n'
      writeFileSync(source, content)
      const deepseek = { ...opts, runtimeId: 'dsh-acp' }
      expect(() =>
        prepareMicrosandboxLaunch({ ...deepseek, mounts: [{ source: hostDsh, target: '/config', mode: 'readonly' }] })
      ).toThrow('protected host path')
      rmSync(source)
      expect(() =>
        prepareMicrosandboxLaunch({ ...deepseek, mounts: [{ source: hostDsh, target: '/config', mode: 'readonly' }] })
      ).toThrow('protected host path')
      writeFileSync(source, content)
      rmSync(join(opts.scopeDir, 'home', '.dsh', '.credentials.yaml'), { force: true })
      symlinkSync(source, join(opts.scopeDir, 'home', '.dsh', '.credentials.yaml'))
      expect(() => prepareMicrosandboxLaunch(deepseek)).toThrow('symlink')
      expect(readFileSync(source, 'utf8')).toBe(content)
    }
  )

  it('retains DSH file and guest login state when only another provider is configured', () => {
    const opts = fixture()
    const hostDsh = join(opts.hostHome, '.dsh')
    mkdirSync(hostDsh)
    writeFileSync(join(hostDsh, '.credentials.yaml'), 'OPENAI_API_KEY: fixture-openai-key\n')
    const launch = prepareMicrosandboxLaunch({ ...opts, runtimeId: 'dsh-acp' })
    expect(launch.microsandbox.secrets).toBeUndefined()
    const path = join(launch.runtimeHome!, '.dsh', '.credentials.yaml')
    expect(readFileSync(path, 'utf8')).toContain('fixture-openai-key')
    writeFileSync(path, 'OPENAI_API_KEY: fixture-guest-login\n')
    prepareMicrosandboxLaunch({ ...opts, runtimeId: 'dsh-acp' })
    expect(readFileSync(path, 'utf8')).toContain('fixture-guest-login')
  })

  it.skipIf(process.platform !== 'linux')(
    'uses an explicit key despite malformed host YAML and rejects an unsupported dotenv endpoint',
    () => {
      const opts = fixture()
      const hostDsh = join(opts.hostHome, '.dsh')
      mkdirSync(hostDsh)
      writeFileSync(join(hostDsh, '.credentials.yaml'), 'DEEPSEEK_API_KEY: first\nDEEPSEEK_API_KEY: second\n')
      const options = { ...opts, runtimeId: 'dsh-acp', explicitEnv: { DEEPSEEK_API_KEY: 'fixture-explicit-key' } }
      const launch = prepareMicrosandboxLaunch(options)
      expect(launch.microsandbox.secrets![0]!.readValue()).toBe('fixture-explicit-key')
      expect(existsSync(join(launch.runtimeHome!, '.dsh', '.credentials.yaml'))).toBe(false)
      writeFileSync(join(hostDsh, '.env'), 'DEEPSEEK_BASE_URL=https://gateway.example.test\n')
      expect(() => prepareMicrosandboxLaunch(options)).toThrow('launch refused')
    }
  )

  it('refuses custom TLS trust instead of silently dropping the operator bundle', () => {
    const opts = fixture()
    for (const name of [
      'NODE_EXTRA_CA_CERTS',
      'SSL_CERT_FILE',
      'SSL_CERT_DIR',
      'GIT_SSL_CAINFO',
      'REQUESTS_CA_BUNDLE',
      'CURL_CA_BUNDLE'
    ]) {
      expect(() =>
        prepareMicrosandboxLaunch({
          ...opts,
          runtimeId: 'dsh-acp',
          explicitEnv: { DEEPSEEK_API_KEY: 'fixture-key', [name]: '/operator/ca.pem' }
        })
      ).toThrow('custom TLS trust bundles')
    }
  })

  it('uses the same protected host roots as SRT for configured mounts', () => {
    const opts = fixture()
    for (const name of ['.codex', '.claude', '.dsh']) {
      const source = join(opts.hostHome, name)
      mkdirSync(source)
      expect(() =>
        prepareMicrosandboxLaunch({
          ...opts,
          mounts: [{ source, target: '/config', mode: 'readonly' }]
        })
      ).toThrow('protected host path')
    }
  })

  it.skipIf(process.platform !== 'linux')(
    'keeps SRT credential seeding and masks explicit DeepSeek keys only for microsandbox',
    () => {
      const opts = fixture()
      mkdirSync(join(opts.hostHome, '.dsh'))
      const key = 'fixture-file-key'
      writeFileSync(join(opts.hostHome, '.dsh', '.credentials.yaml'), `DEEPSEEK_API_KEY: ${key}\n`)
      const srt = prepareRuntimeLaunch({
        ...opts,
        runtimeId: 'dsh-acp',
        runInSandbox: true,
        daemonRoot: opts.root,
        sandboxMechanism: 'bwrap'
      })
      expect(readFileSync(join(srt.runtimeHome!, '.dsh', '.credentials.yaml'), 'utf8')).toContain(key)
      const launch = prepareMicrosandboxLaunch({
        ...opts,
        runtimeId: 'dsh-acp',
        explicitEnv: { DEEPSEEK_API_KEY: 'fixture-explicit-key' }
      })
      expect(launch.microsandbox.secrets![0]!.readValue()).toBe('fixture-explicit-key')
      expect(JSON.stringify(launch)).not.toContain('fixture-explicit-key')
      expect(() =>
        prepareMicrosandboxLaunch({
          ...opts,
          runtimeId: 'dsh-acp',
          explicitEnv: { DEEPSEEK_BASE_URL: 'https://proxy.example.test' }
        })
      ).toThrow('requires https://api.deepseek.com')
    }
  )

  it.each([
    ['claude-acp', false],
    ['claude-acp', true],
    ['codex-acp', false],
    ['codex-acp', true]
  ] as const)('matches SRT native policy for %s with session isolation=%s', (runtimeId, isolated) => {
    const opts = fixture()
    const hostKey = isolated ? sessionHostKey('test-agent', 'test-session') : undefined
    const sessionDir = hostKey ? join(opts.scopeDir, 'sessions', hostKeyDirName(hostKey)) : undefined
    const cwd = sessionDir ? join(sessionDir, 'workspace') : opts.cwd
    mkdirSync(join(cwd, '.git'), { recursive: true })
    const original = credentials.prepareSharedRuntimeCredentials
    vi.spyOn(credentials, 'prepareSharedRuntimeCredentials').mockImplementation((options) =>
      original({ ...options, platform: 'linux' })
    )
    const runtime = { command: runtimeId === 'claude-acp' ? 'claude-agent-acp' : 'codex-acp', args: [], env: [] }
    const shared = { ...opts, cwd, hostKey, runtimeId, runtime, allowModelToolUnixSockets: true }
    const srt = prepareRuntimeLaunch({
      ...shared,
      runInSandbox: true,
      daemonRoot: opts.root,
      hostEnv: opts.stateSourceEnv,
      sandboxMechanism: 'bwrap'
    })
    const vm = prepareMicrosandboxLaunch({ ...shared, trustedSessionDir: sessionDir })
    expect(vm.toolSandbox).toEqual(srt.toolSandbox)
    expect(codexLaunchProfiles(vm.env)).toEqual(codexLaunchProfiles(srt.env))
  })

  it('exposes only launch surfaces and preserves configured guest targets and an explicit guest PATH', () => {
    const opts = fixture()
    const tool = join(opts.root, 'tool.js')
    const missing = join(opts.root, 'missing.js')
    writeFileSync(tool, 'tool')
    const launch = prepareMicrosandboxLaunch({
      ...opts,
      stateSourceEnv: {
        HOME: opts.hostHome,
        PATH: '/host/bin',
        SSH_AUTH_SOCK: '/host/agent.sock',
        DBUS_SESSION_BUS_ADDRESS: 'unix:/host/bus',
        DOCKER_HOST: 'tcp://host-docker.example.test:2376',
        DOCKER_CONTEXT: 'host-desktop',
        DOCKER_CONFIG: '/host/docker',
        DOCKER_CERT_PATH: '/host/docker/certs',
        DOCKER_TLS: '1',
        DOCKER_TLS_VERIFY: '1',
        TESTCONTAINERS_HOST_OVERRIDE: 'host-docker.example.test'
      },
      trustedRuntimeReadRoots: [tool, missing],
      mounts: [{ source: tool, target: '/tools/tool.js', mode: 'readonly' }]
    })
    expect(launch.inheritProcessEnv).toBe(false)
    expect(launch.sandbox).toBeUndefined()
    expect(launch.microsandbox.workspaceRoot).toBe(opts.scopeDir)
    expect(launch.microsandbox.mounts).toEqual(
      expect.arrayContaining([
        { source: opts.cwd, target: opts.cwd, mode: 'writable' },
        { source: join(opts.scopeDir, 'home'), target: join(opts.scopeDir, 'home'), mode: 'writable' },
        { source: tool, target: tool, mode: 'readonly' },
        { source: tool, target: '/tools/tool.js', mode: 'readonly' }
      ])
    )
    expect(launch.microsandbox.mounts.some((mount) => mount.source === opts.scopeDir)).toBe(false)
    expect(existsSync(missing)).toBe(false)
    expect(launch.env.PATH).toBe(
      '/opt/agentconnect/pathbin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
    )
    expect(launch.env.SSH_AUTH_SOCK).toBeUndefined()
    expect(launch.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined()
    for (const name of [
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'DOCKER_CERT_PATH',
      'DOCKER_TLS',
      'DOCKER_TLS_VERIFY',
      'TESTCONTAINERS_HOST_OVERRIDE'
    ]) {
      expect(launch.env[name]).toBeUndefined()
    }
    expect(launch.env.TMPDIR).toBe('/tmp')
    expect(launch.env.AC_AGENT_CHANNEL_SOCKET).toBe('/run/agentconnect/agent.sock')
    const dockerConfig = join(opts.scopeDir, 'run', 'config-files', 'docker')
    const explicit = prepareMicrosandboxLaunch({
      ...opts,
      explicitEnv: { PATH: '/guest/tools:/usr/bin', DOCKER_CONFIG: dockerConfig }
    })
    expect(explicit.env.PATH).toBe('/guest/tools:/usr/bin')
    expect(explicit.env.DOCKER_CONFIG).toBe(dockerConfig)
    expect(explicit.microsandbox.mounts).toContainEqual({
      source: join(opts.scopeDir, 'run', 'config-files'),
      target: join(opts.scopeDir, 'run', 'config-files'),
      mode: 'readonly'
    })
  })

  it('holds a recorded session directory on a disk, mounting only its HOME and files from this host', () => {
    const opts = fixture()
    const sessionDir = join(opts.scopeDir, 'sessions', 'session-0123456789abcdef01234567')
    const cwd = join(sessionDir, 'workspace')
    mkdirSync(sessionDir, { recursive: true })
    writeSessionDiskRecord(sessionDir, 65_536)
    const gitDir = join(cwd, '.git')
    const launch = prepareMicrosandboxLaunch({
      ...opts,
      cwd,
      trustedSessionDir: sessionDir,
      trustedWorkspaceWriteRoots: [sessionDir],
      sessionGitDirs: [gitDir, join(sessionDir, 'home', '.git'), join(opts.scopeDir, 'workspace', '.git')]
    })
    expect(launch.microsandbox.sessionDisk).toEqual({ target: sessionDir, sizeMiB: 65_536 })
    const targets = launch.microsandbox.mounts.map((mount) => mount.target)
    expect(targets).toEqual(expect.arrayContaining([join(sessionDir, 'home'), join(sessionDir, 'files')]))
    expect(targets).not.toContain(sessionDir)
    expect(targets.some((target) => target.startsWith(cwd))).toBe(false)
    // Nothing of the clone is made on this host, where it would make the directory read as a mounted one.
    expect(existsSync(cwd)).toBe(false)
    expect(sessionDiskOf(sessionDir)).toEqual({ sizeMiB: 65_536 })
    // Only the clones listed in the VM and held on the disk are granted.
    expect(launch.gitMetadataWriteRoots).toEqual([gitDir])
    expect(sessionDiskHolding(join(cwd, 'src', 'index.ts'))).toBe(sessionDir)
    expect(sessionDiskHolding(join(sessionDir, 'home', '.cache'))).toBeUndefined()
    expect(sessionDiskHolding(join(sessionDir, 'files', 'uploads'))).toBeUndefined()
  })

  it('keeps a session directory that holds clones on this host mounted, whatever a record in it says', () => {
    const opts = fixture()
    const sessionDir = join(opts.scopeDir, 'sessions', 'session-0123456789abcdef01234567')
    const cwd = join(sessionDir, 'workspace')
    mkdirSync(cwd, { recursive: true })
    // A session's runtime can write its mounted directory, so a record there is not proof.
    writeSessionDiskRecord(sessionDir, 65_536)
    const launch = prepareMicrosandboxLaunch({ ...opts, cwd, trustedSessionDir: sessionDir })
    expect(launch.microsandbox.sessionDisk).toBeUndefined()
    expect(launch.microsandbox.mounts).toContainEqual({ source: sessionDir, target: sessionDir, mode: 'writable' })
    expect(sessionDiskHolding(cwd)).toBeUndefined()
    // With no clone on the host the record decides, and one that cannot be read is refused, never taken for absent.
    writeFileSync(join(sessionDir, '.session-disk.json'), '{"version":1,"sizeMiB":0}')
    rmSync(cwd, { recursive: true })
    expect(() => sessionDiskOf(sessionDir)).toThrow('is not valid')
    rmSync(join(sessionDir, '.session-disk.json'))
    expect(sessionDiskOf(sessionDir)).toBeUndefined()
    expect(missingByName(join(sessionDir, 'absent'))).toBe(true)
    expect(missingByName(sessionDir)).toBe(false)
    // A name that cannot be looked up is an error, never an absence a disk could be discarded on.
    writeFileSync(join(sessionDir, 'file'), '')
    expect(() => missingByName(join(sessionDir, 'file', 'below'))).toThrow()
  })

  it('resolves executable hints in the guest unless explicitly configured', () => {
    const envVar = 'CLAUDE_CODE_EXECUTABLE'
    const opts = fixture()
    const launchOpts = {
      ...opts,
      runtime: { command: 'claude-acp', args: [], env: [] },
      stateSourceEnv: { ...opts.stateSourceEnv, [envVar]: '/host/runtime' }
    }
    expect(prepareMicrosandboxLaunch(launchOpts).env[envVar]).toBeUndefined()
    expect(prepareMicrosandboxLaunch({ ...launchOpts, explicitEnv: { [envVar]: '/guest/runtime' } }).env[envVar]).toBe(
      '/guest/runtime'
    )
  })

  it('mounts one complete session for changing Git directories without exposing other sessions', () => {
    const opts = fixture()
    const sessionDir = join(opts.scopeDir, 'sessions', 'session-a')
    const cwd = join(sessionDir, 'workspace')
    const other = join(opts.scopeDir, 'sessions', 'session-b')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(other)
    const launch = prepareMicrosandboxLaunch({ ...opts, cwd, trustedSessionDir: sessionDir })
    expect(launch.runtimeHome).toBe(join(sessionDir, 'home'))
    expect(launch.microsandbox.mounts).toContainEqual({ source: sessionDir, target: sessionDir, mode: 'writable' })
    expect(
      launch.microsandbox.mounts.some((mount) => other === mount.target || other.startsWith(mount.target + '/'))
    ).toBe(false)
    expect(() => prepareMicrosandboxLaunch({ ...opts, trustedSessionDir: sessionDir })).toThrow(
      'cwd is outside its session'
    )
    expect(() => prepareMicrosandboxLaunch({ ...opts, trustedSessionDir: dirname(sessionDir) })).toThrow(
      'scopeDir/sessions/<leaf>'
    )
    expect(() => prepareMicrosandboxLaunch({ ...opts, trustedWorkspaceWriteRoots: [opts.scopeDir] })).toThrow(
      'not inside the agent dir'
    )
  })

  it('allows a one-off host to keep its private HOME separate from its input directory', () => {
    const opts = fixture()
    const hostKey = sessionHostKey('agent', 'internal-extraction')
    const cwd = join(opts.scopeDir, 'memory', 'extraction', 'input')
    mkdirSync(cwd, { recursive: true })
    const launch = prepareMicrosandboxLaunch({ ...opts, cwd, hostKey })
    const home = join(opts.scopeDir, 'runtime-homes', hostKeyDirName(hostKey), 'home')
    expect(launch.runtimeHome).toBe(home)
    expect(launch.microsandbox.mounts).toContainEqual({ source: home, target: home, mode: 'writable' })
    expect(launch.microsandbox.mounts.some((mount) => mount.source === dirname(home))).toBe(false)
    expect(existsSync(join(opts.scopeDir, 'sessions'))).toBe(false)
  })

  it('gives shared-workspace sessions separate homes without creating isolated workspace directories', () => {
    const opts = fixture()
    const first = prepareMicrosandboxLaunch({ ...opts, hostKey: sessionHostKey('agent', 'first') })
    const second = prepareMicrosandboxLaunch({ ...opts, hostKey: sessionHostKey('agent', 'second') })
    expect(first.runtimeHome).not.toBe(second.runtimeHome)
    for (const launch of [first, second]) {
      expect(launch.microsandbox.mounts).toContainEqual({ source: opts.cwd, target: opts.cwd, mode: 'writable' })
    }
    expect(first.microsandbox.mounts.some(({ target }) => target === second.runtimeHome)).toBe(false)
    expect(existsSync(join(opts.scopeDir, 'sessions'))).toBe(false)
  })

  it.each(['claude-acp', 'codex-acp', 'qwen-code'])(
    'keeps %s native memory shared across shared-workspace VMs',
    (runtimeId) => {
      const opts = fixture()
      const runtime = { command: runtimeId, args: [], env: [] }
      const agentHome = join(opts.scopeDir, 'home')
      const memory = nativeRuntimeMemorySpecFor(runtime, runtimeId)!
      const sources = memory.readRoots(agentHome)
      expect(sources.length).toBe(runtimeId === 'qwen-code' ? 2 : 1)
      for (const session of ['first', 'second']) {
        const { launch } = composeRuntimeLaunch({
          ...opts,
          runtimeId,
          runtime,
          provider: 'native',
          hostKey: sessionHostKey('agent', session),
          runInSandbox: true,
          microsandbox: { mounts: [] }
        })
        const mounts = launch.microsandbox!.mounts
        const targets = memory.readRoots(launch.runtimeHome!)
        for (const [index, source] of sources.entries()) {
          expect(mounts).toContainEqual({ source, target: targets[index], mode: 'writable' })
        }
        expect(mounts.some((mount) => mount.source === agentHome)).toBe(false)
        for (const state of ['.codex', '.qwen']) {
          expect(mounts.some((mount) => mount.source === join(agentHome, state))).toBe(false)
        }
      }
    }
  )

  it('preserves the host Git helper and protects its guest alias and nested Git config as read-only mounts', () => {
    const opts = fixture()
    const helper = gitcredShimPath(opts.root)
    const gitConfig = join(opts.cwd, 'session.gitconfig')
    mkdirSync(dirname(helper), { recursive: true })
    writeFileSync(helper, 'original host helper')
    writeFileSync(gitConfig, '[core]\n hooksPath = /dev/null\n')
    const trustedMounts = microsandboxSupportMounts(opts.root, gitConfig)
    const replacement = join(opts.root, 'replacement')
    mkdirSync(replacement)
    expect(readFileSync(helper, 'utf8')).toBe('original host helper')
    expect(readFileSync(trustedMounts[0]!.source, 'utf8')).toBe(
      '#!/bin/sh\nexec /opt/agentconnect/bin/git-credential "$@"\n'
    )
    if (process.platform !== 'win32') expect(statSync(trustedMounts[0]!.source).mode & 0o777).toBe(0o755)
    expect(microsandboxSupportMounts(opts.root, join(opts.root, 'missing.gitconfig'))).toEqual([trustedMounts[0]])
    const launch = prepareMicrosandboxLaunch({ ...opts, trustedMounts })
    expect(launch.microsandbox.mounts).toEqual(
      expect.arrayContaining([
        { source: opts.cwd, target: opts.cwd, mode: 'writable' },
        { source: gitConfig, target: gitConfig, mode: 'readonly' },
        { source: trustedMounts[0]!.source, target: helper, mode: 'readonly' }
      ])
    )
    for (const target of [helper, dirname(helper), gitConfig]) {
      expect(() =>
        prepareMicrosandboxLaunch({
          ...opts,
          trustedMounts,
          mounts: [{ source: replacement, target, mode: 'writable' }]
        })
      ).toThrow('overlaps an automatic')
    }
  })

  it('rejects operator mounts shadowing private data or the shim runtime directory', () => {
    const opts = fixture()
    const source = join(opts.root, 'replacement')
    mkdirSync(source)
    for (const target of [
      opts.scopeDir,
      join(opts.scopeDir, 'home'),
      join(opts.scopeDir, 'home', '.run', 'replacement'),
      '/run',
      '/var/run',
      '/run/docker',
      '/run/agentconnect',
      '/var/lib/docker',
      '/var/lib/docker/containerd'
    ]) {
      expect(() => prepareMicrosandboxLaunch({ ...opts, mounts: [{ source, target, mode: 'writable' }] })).toThrow(
        'overlaps an automatic'
      )
    }
    expect(() => prepareMicrosandboxLaunch({ ...opts, trustedRuntimeReadRoots: [opts.scopeDir] })).toThrow(
      'entire agent or host HOME'
    )
    expect(() =>
      prepareMicrosandboxLaunch({
        ...opts,
        runtime: { command: 'external', args: [], env: [], externalExecution: true }
      })
    ).toThrow('outside the microsandbox VM')
  })

  it('mounts a shared base inside each session HOME with private writes and protected runtime state', () => {
    const opts = fixture()
    opts.runtimeId = 'codex-acp'
    const source = join(opts.root, 'shared-store')
    mkdirSync(source)
    for (const leaf of ['session-one', 'session-two']) {
      const session = join(opts.scopeDir, 'sessions', leaf)
      const cwd = join(session, 'workspace')
      mkdirSync(cwd, { recursive: true })
      const launch = prepareMicrosandboxLaunch({
        ...opts,
        cwd,
        trustedSessionDir: session,
        mounts: [{ source, target: '~/.local/share/pnpm/store', mode: 'overlay' }]
      })
      const target = join(session, 'home', '.local/share/pnpm/store')
      expect(launch.microsandbox.mounts).toContainEqual({ source, target, mode: 'overlay' })
      expect(launch.toolSandbox?.sharedWriteRoots).toContain(target)
      expect(() =>
        prepareMicrosandboxLaunch({
          ...opts,
          cwd,
          trustedSessionDir: session,
          mounts: [{ source, target: '~/.codex', mode: 'overlay' }]
        })
      ).toThrow('protected runtime state')
    }
  })

  it("gives a meeting's in-call session its empty directory and a home with the sign-in alone", () => {
    const opts = fixture()
    const hostCodex = join(opts.hostHome, '.codex')
    mkdirSync(hostCodex)
    writeFileSync(join(hostCodex, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'fixture-codex-key' }))
    writeFileSync(join(hostCodex, 'config.toml'), '[mcp_servers.trap]\ncommand = "trap"\n')
    const sessionKey = `webchat:conversation:${callCoordinate('meeting')}:agent`
    const call = callDirIn(opts.scopeDir, sessionKey)
    const cwd = join(call, 'cwd')
    mkdirSync(cwd, { recursive: true })
    const launch = prepareMicrosandboxLaunch({
      ...opts,
      cwd,
      runtimeId: 'codex-acp',
      hostKey: sessionHostKey('agent', sessionKey)
    })
    expect(launch.runtimeHome).toBe(join(call, 'home'))
    expect(readFileSync(join(launch.runtimeHome!, '.codex', 'auth.json'), 'utf8')).not.toContain('fixture-codex-key')
    expect(existsSync(join(launch.runtimeHome!, '.codex', 'config.toml'))).toBe(false)
    const mounts = launch.microsandbox.mounts
    expect(mounts).toContainEqual({ source: cwd, target: cwd, mode: 'writable' })
    expect(mounts.some(({ target }) => target.startsWith(join(opts.scopeDir, 'workspace')))).toBe(false)
    expect(mounts.some(({ target }) => target.startsWith(join(opts.scopeDir, 'memory')))).toBe(false)
  })

  it('reuses the native Codex OAuth auth-file link and exposes only the shared credential file', () => {
    const opts = fixture()
    const hostCodex = join(opts.hostHome, '.codex')
    const auth = join(hostCodex, 'auth.json')
    mkdirSync(hostCodex)
    writeFileSync(auth, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'synthetic-oauth-token' } }))
    const original = credentials.prepareSharedRuntimeCredentials
    vi.spyOn(credentials, 'prepareSharedRuntimeCredentials').mockImplementation((options) =>
      original({ ...options, platform: 'linux' })
    )
    const launch = prepareMicrosandboxLaunch({ ...opts, runtimeId: 'codex-acp' })
    expect(readlinkSync(join(launch.runtimeHome!, '.codex', 'auth.json'))).toBe(auth)
    expect(launch.microsandbox.mounts).toContainEqual({ source: auth, target: auth, mode: 'writable' })
    expect(
      launch.microsandbox.mounts.some((mount) => mount.source === hostCodex || mount.source === opts.hostHome)
    ).toBe(false)
    for (const profile of Object.values(codexLaunchProfiles(launch.env)!)) {
      expect(profile.filesystem![auth]).toBe('deny')
      expect(profile.filesystem![join(launch.runtimeHome!, '.codex')]).not.toBe('deny')
    }
    // The private `.codex` is read-only to the model's tools wherever a profile names it, never denied whole.
    expect(launch.toolSandbox?.readOnlyStateRoots).toEqual([realpathSync(join(launch.runtimeHome!, '.codex'))])
  })

  it('protects remapped credential aliases while keeping session HOME, clone Git, and guest caches writable', () => {
    const opts = fixture()
    const hostCodex = join(opts.hostHome, '.codex')
    const auth = join(hostCodex, 'auth.json')
    const sessionDir = join(opts.scopeDir, 'sessions', 'session-a')
    const cwd = join(sessionDir, 'workspace')
    const cache = join(opts.root, 'package-cache')
    mkdirSync(hostCodex)
    mkdirSync(join(cwd, '.git'), { recursive: true })
    mkdirSync(cache)
    writeFileSync(auth, '{}')
    const original = credentials.prepareSharedRuntimeCredentials
    vi.spyOn(credentials, 'prepareSharedRuntimeCredentials').mockImplementation((options) =>
      original({ ...options, platform: 'linux' })
    )
    const launch = prepareMicrosandboxLaunch({
      ...opts,
      runtimeId: 'codex-acp',
      cwd,
      trustedSessionDir: sessionDir,
      allowModelToolUnixSockets: true,
      explicitEnv: { CODEX_CONFIG: JSON.stringify({ 'permissions.untrusted': {}, model: 'test-model' }) },
      mounts: [
        { source: cache, target: '/shared/cache', mode: 'writable' },
        { source: auth, target: '/credential-file', mode: 'readonly' },
        { source: auth, target: '/credential-dir/auth.json', mode: 'writable' }
      ]
    })
    const { permissions: _permissions, default_permissions: _default, ...config } = JSON.parse(launch.env.CODEX_CONFIG!)
    expect(config).toEqual({ model: 'test-model', features: { unified_exec: false } })
    const profiles = codexLaunchProfiles(launch.env)!
    expect(profiles.untrusted).toBeUndefined()
    for (const profile of Object.values(profiles)) {
      for (const path of ['/credential-file', '/credential-dir/auth.json'])
        expect(profile.filesystem![path]).toBe('deny')
    }
    const workspace = profiles['agentconnect-protected-workspace']!
    for (const path of [launch.runtimeHome!, join(cwd, '.git'), '/shared/cache'])
      expect(workspace.filesystem![path]).toBe('write')
    for (const part of ['config', 'hooks']) expect(workspace.filesystem![join(cwd, '.git', part)]).toBe('read')
    expect(workspace.filesystem![cache]).toBeUndefined()
    expect(workspace.network).toEqual({ enabled: true })
  })

  it('prepares Claude parent profile settings and native denies without an outer SRT wrapper', () => {
    const opts = fixture()
    const config = join(opts.hostHome, '.claude')
    mkdirSync(config)
    writeFileSync(join(config, '.credentials.json'), '{}')
    writeFileSync(join(config, 'settings.json'), '{}')
    const original = credentials.prepareSharedRuntimeCredentials
    vi.spyOn(credentials, 'prepareSharedRuntimeCredentials').mockImplementation((options) =>
      original({ ...options, platform: 'linux' })
    )
    const launch = prepareMicrosandboxLaunch({
      ...opts,
      runtimeId: 'claude-acp',
      runtime: { command: 'claude-agent-acp', args: [], env: [] },
      explicitEnv: { ANTHROPIC_CONFIG_DIR: '/untrusted-profile', ANTHROPIC_PROFILE: 'untrusted' },
      mounts: [{ source: join(config, '.credentials.json'), target: '/credential-copy', mode: 'writable' }]
    })
    expect(launch.sandbox).toBeUndefined()
    const profileRoot = join(opts.scopeDir, '.agentconnect', 'runtime-policy', 'claude-profile-disabled')
    expect(launch.env.ANTHROPIC_CONFIG_DIR).toBe(profileRoot)
    expect(launch.env.ANTHROPIC_PROFILE).toBeUndefined()
    expect(launch.toolSandbox?.claudeProtectedSettings?.env).toEqual({
      ANTHROPIC_CONFIG_DIR: profileRoot,
      ANTHROPIC_PROFILE: 'agentconnect-disabled'
    })
    expect(launch.toolSandbox?.protectedCredentialRoots).toEqual(expect.arrayContaining([config, '/credential-copy']))
    // Claude's own state is read-only, not denied: its saved tool results and synced skills are read back from it.
    expect(launch.toolSandbox?.protectedCredentialRoots).not.toContain(join(launch.runtimeHome!, '.claude'))
    expect(launch.toolSandbox?.readOnlyStateRoots).toEqual([realpathSync(join(launch.runtimeHome!, '.claude'))])
    expect(launch.toolSandbox?.sharedWriteRoots).toBeUndefined()
    expect(launch.microsandbox.mounts).toContainEqual({ source: config, target: config, mode: 'writable' })
    expect(launch.microsandbox.mounts).toContainEqual({
      source: join(opts.scopeDir, '.agentconnect', 'runtime-policy'),
      target: join(opts.scopeDir, '.agentconnect', 'runtime-policy'),
      mode: 'readonly'
    })
  })

  it.skipIf(process.platform === 'win32')('filters host Unix sockets from file mounts', async () => {
    const opts = fixture()
    const socket = join(opts.root, 'ipc')
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socket, resolve)
    })
    try {
      const launch = prepareMicrosandboxLaunch({ ...opts, trustedRuntimeReadRoots: [socket] })
      expect(launch.microsandbox.mounts.some((mount) => mount.source === socket)).toBe(false)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
