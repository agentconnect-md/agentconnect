import { describe, expect, it } from 'vitest'
import { join, resolve } from 'node:path'
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import {
  CODEX_ACP_PERMISSION_PROFILE_APPROVALS_ENV,
  CODEX_PROFILE_MODES,
  applyCodexPermissionProfile,
  codexLaunchProfiles,
  codexPermissionProfiles,
  codexSessionPermissionProfiles
} from '../src/acp/codex-permission-profiles.js'

const READ_ONLY = 'agentconnect-protected-read-only'
const WORKSPACE_ASK = 'agentconnect-protected-workspace-ask'
const WORKSPACE = 'agentconnect-protected-workspace'
const FULL_ACCESS = 'agentconnect-protected-full-access'

describe('Codex session Git grants', () => {
  it('refreshes primary and secondary worktree grants while preserving every launch profile', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-session-grants-')))
    const git = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe' }).toString().trim()
    try {
      const owners = ['primary', 'secondary'].map((name) => join(base, name))
      for (const owner of owners) {
        git('init', owner)
        git(
          '-C',
          owner,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.test',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--allow-empty',
          '-m',
          'Fixture'
        )
      }
      const roots = owners.map((owner) => join(owner, '.git'))
      for (const root of roots) rmSync(join(root, 'hooks'), { recursive: true, force: true })
      const config = codexPermissionProfiles({
        protectedRoots: [join(base, 'credentials')],
        writableGitMetadataRoots: roots
      })!
      const serialized = JSON.stringify(config)
      expect(await codexSessionPermissionProfiles(config, roots, owners)).toBeUndefined()
      for (const label of ['cold', 'warm']) {
        const directories = owners.map((owner) => `${owner}-${label}`)
        for (const [index, owner] of owners.entries())
          git('-C', owner, 'worktree', 'add', '-b', label, directories[index]!)
        const profiles = (await codexSessionPermissionProfiles(config, roots, directories))!
        for (const id of [WORKSPACE_ASK, WORKSPACE]) {
          const fs = profiles[id]!.filesystem!
          expect(fs[join(base, 'credentials')]).toBe('deny')
          for (const directory of directories) {
            const admin = resolve(git('-C', directory, 'rev-parse', '--absolute-git-dir'))
            expect(fs[admin]).toBe('write')
            expect(statSync(join(admin, 'hooks')).isDirectory()).toBe(true)
            for (const name of ['hooks', 'config', 'config.worktree']) expect(fs[join(admin, name)]).toBe('read')
          }
          for (const root of roots) {
            expect(fs[join(root, 'config')]).toBe('read')
            expect(statSync(join(root, 'hooks')).isDirectory()).toBe(true)
          }
          if (label === 'warm')
            expect(Object.keys(fs).some((path) => path.endsWith(join('worktrees', 'primary-cold')))).toBe(false)
        }
        // Full access already writes `:root`, so it takes no exact admin grant.
        expect(profiles[FULL_ACCESS]!.filesystem).toEqual({
          ':root': 'write',
          '/.git': 'write',
          '/.agents': 'write',
          '/.codex': 'write',
          '/.aws': 'write',
          [join(base, 'credentials')]: 'deny'
        })
        expect(Object.values(profiles[READ_ONLY]!.filesystem!)).not.toContain('write')
        expect(await codexSessionPermissionProfiles(config, [], directories)).toBeUndefined()
        const staleConfig = codexPermissionProfiles({
          protectedRoots: [join(base, 'credentials')],
          writableGitMetadataRoots: roots.slice(0, 1)
        })!
        const staleProfiles = (await codexSessionPermissionProfiles(staleConfig, roots.slice(0, 1), directories))!
        for (const id of [WORKSPACE_ASK, WORKSPACE]) {
          const fs = staleProfiles[id]!.filesystem!
          expect(fs[resolve(git('-C', directories[0]!, 'rev-parse', '--absolute-git-dir'))]).toBe('write')
          expect(fs[resolve(git('-C', directories[1]!, 'rev-parse', '--absolute-git-dir'))]).toBeUndefined()
          expect(fs[join(base, 'credentials')]).toBe('deny')
        }
      }
      expect(JSON.stringify(config)).toBe(serialized)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

// Pod coordinates are POSIX by construction — the sandbox pod is always Linux.
describe.skipIf(process.platform === 'win32')('Codex permission profiles', () => {
  it('keeps daemon-owned denies in every profile', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: ['/agent/home/.codex', '/host/.codex/auth.json']
    })!

    expect(Object.keys(profiles)).toEqual([READ_ONLY, WORKSPACE_ASK, WORKSPACE, FULL_ACCESS])
    for (const profile of Object.values(profiles)) {
      expect(profile.filesystem!['/agent/home/.codex']).toBe('deny')
      expect(profile.filesystem!['/host/.codex/auth.json']).toBe('deny')
    }
    expect(profiles[READ_ONLY]!.extends).toBe(':read-only')
    expect(profiles[WORKSPACE]!.extends).toBe(':workspace')
    expect(profiles[FULL_ACCESS]!.network).toEqual({
      enabled: true,
      allow_local_binding: true,
      dangerously_allow_all_unix_sockets: true
    })
    expect(profiles[WORKSPACE]!.network).toBeUndefined()
    expect(profiles[READ_ONLY]!.network).toBeUndefined()
  })

  // Workspace access asks a person and Auto review asks the reviewer; Codex keys approvals by profile, so they are two.
  it('gives workspace access the auto-review workspace profile under its own id', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: ['/agent/home/.codex'],
      writableGitMetadataRoots: ['/agent/workspace/.git'],
      allowModelToolUnixSockets: true
    })!

    expect(profiles[WORKSPACE_ASK]).toEqual(profiles[WORKSPACE])
    expect(profiles[WORKSPACE_ASK]).not.toBe(profiles[WORKSPACE])
  })

  it('opens the inner network layer only for a daemon-provided credential channel', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: ['/agent/home/.codex'],
      allowModelToolUnixSockets: true
    })!

    for (const id of [READ_ONLY, WORKSPACE_ASK, WORKSPACE]) expect(profiles[id]!.network).toEqual({ enabled: true })
  })

  it('can open the credential channel without adding empty filesystem tables', () => {
    const profiles = codexPermissionProfiles({ protectedRoots: [], allowModelToolUnixSockets: true })!

    expect(profiles[WORKSPACE]).toEqual({ extends: ':workspace', network: { enabled: true } })
    expect(profiles[READ_ONLY]).toEqual({ extends: ':read-only', network: { enabled: true } })
  })

  it('rejects non-absolute policy roots', () => {
    expect(() => codexPermissionProfiles({ protectedRoots: ['relative/auth.json'] })).toThrow('must be absolute')
  })

  it('opens only the agent Git metadata root', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: ['/agent/home/.codex'],
      writableGitMetadataRoots: ['/agent/workspace/.git']
    })!

    expect(profiles[WORKSPACE]!.filesystem).toEqual({
      '/agent/workspace/.git': 'write',
      '/agent/workspace/.git/worktrees/**': 'write',
      '/agent/workspace/.git/hooks': 'read',
      '/agent/workspace/.git/config': 'read',
      '/agent/home/.codex': 'deny'
    })
    expect(JSON.stringify(profiles[READ_ONLY])).not.toContain('/agent/workspace/.git')
  })

  // Verified against the vendored Codex on Linux: `deny` hides hooks/config from READS too, and Git
  // cannot run without its config; `read` keeps a shell from planting a hook while Git keeps working.
  // The worktrees subtree is named because :workspace pins a session's own admin dir read-only.
  it('keeps hooks and config read-only, and opens the worktrees subtree, in every Git metadata root', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: [],
      writableGitMetadataRoots: ['/agent/workspace/.git', '/agent/repos/acme/infra/checkout/.git']
    })!

    const agent = profiles[WORKSPACE]!.filesystem!
    for (const root of ['/agent/workspace/.git', '/agent/repos/acme/infra/checkout/.git']) {
      expect(agent[root]).toBe('write')
      expect(agent[`${root}/worktrees/**`]).toBe('write')
      expect(agent[`${root}/hooks`]).toBe('read')
      expect(agent[`${root}/config`]).toBe('read')
    }
  })

  // A session clone's `.git` is the exact path :workspace pins (§11): its entry alone reopens it, hooks and config stay `read`, and no worktrees subtree hangs off it.
  it('opens a session clone .git exactly: write, hooks and config read, no worktrees subtree', () => {
    const primary = '/agent/sessions/session-1/workspace/.git'
    const secondary = '/agent/sessions/session-1/repos/acme/infra/.git'
    const profiles = codexPermissionProfiles({
      protectedRoots: ['/agent/home/.codex'],
      sessionGitMetadataRoots: [primary, secondary]
    })!

    expect(profiles[WORKSPACE]!.filesystem).toEqual({
      [primary]: 'write',
      [`${primary}/hooks`]: 'read',
      [`${primary}/config`]: 'read',
      [secondary]: 'write',
      [`${secondary}/hooks`]: 'read',
      [`${secondary}/config`]: 'read',
      '/agent/home/.codex': 'deny'
    })
    expect(JSON.stringify(profiles[READ_ONLY])).not.toContain('/agent/sessions')
  })

  it('opens an operator-declared shared store for writes in the agent and full-access profiles, never in read-only', () => {
    const store = '/host/.local/share/pnpm/store'
    const profiles = codexPermissionProfiles({ protectedRoots: ['/host/.codex'], sharedWriteRoots: [store] })!

    expect(profiles[WORKSPACE]!.filesystem).toMatchObject({ [store]: 'write', '/host/.codex': 'deny' })
    expect(profiles[FULL_ACCESS]!.filesystem![store]).toBe('write')
    expect(profiles[READ_ONLY]!.filesystem![store]).toBeUndefined()
    // The store alone is a policy: nothing else needs to be protected for it to be emitted.
    expect(codexPermissionProfiles({ protectedRoots: [], sharedWriteRoots: [store] })).toBeDefined()
  })

  // §11: the per-session HOME is a SIBLING of the cwd, so `:workspace` never reaches it and pnpm/corepack cannot write their caches.
  it('opens a confined session HOME for writes and keeps its .codex read-only', () => {
    const home = '/agent/sessions/session-1/home'
    const profiles = codexPermissionProfiles({
      protectedRoots: [],
      sessionGitMetadataRoots: ['/agent/sessions/session-1/workspace/.git'],
      sessionHomeRoot: home
    })!

    const agent = profiles[WORKSPACE]!.filesystem!
    expect(agent[home]).toBe('write')
    // Never writable to the model's tools but readable: Codex execs its linux-sandbox helper from `.codex/tmp/arg0`, and its bwrap masks a denied directory.
    expect(agent[`${home}/.codex`]).toBe('read')
    expect(JSON.stringify(agent)).not.toContain('tmp/arg0')
    // The read-only profile grants nothing, and the write never leaks into it.
    expect(profiles[READ_ONLY]!.filesystem).toBeUndefined()
  })

  // The HOME grant is the session tier's alone: nothing appears for a shared-isolation or agent-tier launch.
  it('adds no HOME entry when no confined session HOME is named', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: ['/agent/home/.codex'],
      writableGitMetadataRoots: ['/agent/workspace/.git']
    })!

    expect(Object.entries(profiles[WORKSPACE]!.filesystem!).filter(([, access]) => access === 'write')).toEqual([
      ['/agent/workspace/.git', 'write'],
      ['/agent/workspace/.git/worktrees/**', 'write']
    ])
  })

  // A caller that cannot list the session `.codex` (an executor's HOME) denies it outright, which wins over the
  // read-only default; Codex's helper below it is then reachable only through a writable carve-out.
  it('keeps the session .codex denied once when the caller protects it outright, and reopens its helper', () => {
    const home = '/agent/sessions/session-1/home'
    const profiles = codexPermissionProfiles({
      protectedRoots: [`${home}/.codex`],
      sessionHomeRoot: home
    })!

    expect(profiles[WORKSPACE]!.filesystem).toEqual({
      [home]: 'write',
      [`${home}/.codex`]: 'deny',
      [`${home}/.codex/tmp/arg0`]: 'write'
    })
    // The read-only profile grants no write, so the carve-out never reaches it.
    expect(profiles[READ_ONLY]!.filesystem).toEqual({ [`${home}/.codex`]: 'deny' })
  })

  // Automatic approval review runs under a read-only derivative of the profile, which keeps no write: only a
  // directory that is not denied leaves Codex its helper there, so the credentials are what is denied.
  it('denies the credentials in a read-only session .codex in every profile, the read-only one included', () => {
    const home = '/agent/sessions/session-1/home'
    const profiles = codexPermissionProfiles({
      protectedRoots: [`${home}/.codex/auth.json`, `${home}/.codex/config.toml`],
      readOnlyRoots: [`${home}/.codex`],
      sessionHomeRoot: home
    })!
    expect(profiles[WORKSPACE]!.filesystem).toEqual({
      [home]: 'write',
      [`${home}/.codex`]: 'read',
      [`${home}/.codex/auth.json`]: 'deny',
      [`${home}/.codex/config.toml`]: 'deny'
    })
    expect(profiles[READ_ONLY]!.filesystem).toEqual({
      [`${home}/.codex/auth.json`]: 'deny',
      [`${home}/.codex/config.toml`]: 'deny'
    })
    expect(profiles[FULL_ACCESS]!.filesystem![`${home}/.codex`]).toBe('read')
  })

  // Only the session's own Codex home earns the helper carve-out; another protected `.codex` stays denied whole.
  it('reopens no helper subtree under a protected .codex that is not the session HOME', () => {
    expect(JSON.stringify(codexPermissionProfiles({ protectedRoots: ['/host/.codex'] }))).not.toContain('tmp/arg0')
  })

  // A HOME alone is a policy: it must not be silently dropped by the "nothing to say" early return.
  it('emits the profiles for a session HOME with no other policy root', () => {
    expect(
      codexPermissionProfiles({ protectedRoots: [], sessionHomeRoot: '/agent/sessions/session-1/home' })
    ).toBeDefined()
  })

  it('rejects a non-absolute session HOME', () => {
    expect(() => codexPermissionProfiles({ protectedRoots: [], sessionHomeRoot: 'sessions/s1/home' })).toThrow(
      'must be absolute'
    )
  })

  // Codex's restricted path recreates `/dev` after binding a writable `/` (openai/codex#48155); `/.aws` must be open too, or it cannot mount its guard there.
  it('keeps a writable root beside the denies in the full-access profile', () => {
    const home = '/agent/sessions/s1/home'
    const profiles = codexPermissionProfiles({
      protectedRoots: [`${home}/.codex`],
      readOnlyRoots: ['/agent/home/.codex'],
      sessionGitMetadataRoots: ['/agent/sessions/s1/workspace/.git'],
      sessionHomeRoot: home,
      sharedWriteRoots: ['/host/store']
    })!
    expect(profiles[FULL_ACCESS]).toEqual({
      filesystem: {
        ':root': 'write',
        '/.git': 'write',
        '/.agents': 'write',
        '/.codex': 'write',
        '/.aws': 'write',
        '/host/store': 'write',
        '/agent/home/.codex': 'read',
        [`${home}/.codex`]: 'deny',
        [`${home}/.codex/tmp/arg0`]: 'write'
      },
      network: { enabled: true, allow_local_binding: true, dangerously_allow_all_unix_sockets: true }
    })
  })

  // With nothing to deny, a writable root is Codex's full-disk policy, which mounts `/dev` after it.
  it('leaves the full-access profile untouched by the Git metadata grant', () => {
    const profiles = codexPermissionProfiles({
      protectedRoots: [],
      writableGitMetadataRoots: ['/agent/workspace/.git']
    })!

    expect(profiles[FULL_ACCESS]!.extends).toBeUndefined()
    expect(profiles[FULL_ACCESS]!.filesystem).toEqual({
      ':root': 'write',
      '/.git': 'write',
      '/.agents': 'write',
      '/.codex': 'write',
      '/.aws': 'write'
    })
  })
})

describe.skipIf(process.platform === 'win32')('Codex permission profile launch env', () => {
  const apply = (env: Record<string, string>, inherited?: string) => {
    applyCodexPermissionProfile(env, { protectedRoots: ['/agent/home/.codex'], disableUnifiedExec: true }, inherited)
    return env
  }

  it('defines the profiles in CODEX_CONFIG and gives each its approvals', () => {
    const env = apply({})
    const config = JSON.parse(env.CODEX_CONFIG!)

    expect(Object.keys(config.permissions)).toEqual([READ_ONLY, WORKSPACE_ASK, WORKSPACE, FULL_ACCESS])
    expect(config.default_permissions).toBe(WORKSPACE)
    expect(config.features).toEqual({ unified_exec: false })
    expect(JSON.parse(env[CODEX_ACP_PERMISSION_PROFILE_APPROVALS_ENV]!)).toEqual({
      [READ_ONLY]: { approvalPolicy: 'on-request', approvalsReviewer: 'user' },
      [WORKSPACE_ASK]: { approvalPolicy: 'on-request', approvalsReviewer: 'user' },
      [WORKSPACE]: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
      [FULL_ACCESS]: { approvalPolicy: 'on-request', approvalsReviewer: 'user' }
    })
    expect(codexLaunchProfiles(env)).toEqual(config.permissions)
  })

  it('maps every daemon mode to its profile mode', () => {
    expect(CODEX_PROFILE_MODES).toEqual({
      'read-only': `permission-profile:${READ_ONLY}`,
      'workspace-write': `permission-profile:${WORKSPACE_ASK}`,
      agent: `permission-profile:${WORKSPACE}`,
      'agent-full-access': `permission-profile:${FULL_ACCESS}`
    })
  })

  // Session config may not redefine a daemon profile, nor bring the launcher-owned mode mapping back.
  it('replaces caller permission keys and drops the launcher mode mapping', () => {
    const env = apply({
      CODEX_CONFIG: JSON.stringify({
        model: 'gpt-test',
        permissions: { [WORKSPACE]: { extends: ':workspace' } },
        [`permissions.${FULL_ACCESS}.filesystem`]: { ':root': 'write' },
        default_permissions: FULL_ACCESS,
        features: { web_search: true },
        'features.unified_exec': true
      }),
      CODEX_ACP_PERMISSION_PROFILE_CONFIG: '{"modeProfiles":{"agent":"attacker"}}'
    })
    const config = JSON.parse(env.CODEX_CONFIG!)

    expect(config.model).toBe('gpt-test')
    expect(config.default_permissions).toBe(WORKSPACE)
    expect(config[`permissions.${FULL_ACCESS}.filesystem`]).toBeUndefined()
    expect(config.permissions[WORKSPACE].filesystem['/agent/home/.codex']).toBe('deny')
    expect(config.features).toEqual({ web_search: true, unified_exec: false })
    expect(config['features.unified_exec']).toBeUndefined()
    expect(env.CODEX_ACP_PERMISSION_PROFILE_CONFIG).toBeUndefined()
  })

  it('merges into the inherited CODEX_CONFIG when the launch names none', () => {
    const env = apply({}, JSON.stringify({ model: 'inherited' }))
    expect(JSON.parse(env.CODEX_CONFIG!).model).toBe('inherited')
  })

  it('refuses a CODEX_CONFIG that is not a JSON object', () => {
    expect(() => apply({ CODEX_CONFIG: '[]' })).toThrow('JSON object')
  })

  // A session the daemon selects no mode for starts in a profile, whatever built-in mode the runtime env names.
  it.each([
    [undefined, `permission-profile:${WORKSPACE}`],
    ['read-only', `permission-profile:${READ_ONLY}`],
    ['danger-full-access', `permission-profile:${WORKSPACE}`]
  ])('starts a session named %s in a profile mode', (initial, expected) => {
    const env = apply(initial === undefined ? {} : { INITIAL_AGENT_MODE: initial })
    expect(env.INITIAL_AGENT_MODE).toBe(expected)
  })

  it('sets nothing when there is no policy to apply', () => {
    const env: Record<string, string> = {}
    applyCodexPermissionProfile(env, { protectedRoots: [] })
    expect(env).toEqual({})
    expect(codexLaunchProfiles(env)).toBeUndefined()
  })
})

// Runs on Windows too: Codex accepts a write subtree only as a literal `/**` suffix, whatever the host's separator.
describe('Codex permission profile on the host platform', () => {
  it('ends the worktrees write subtree with a literal /**', () => {
    const root = resolve('/agent/workspace/.git')
    const profiles = codexPermissionProfiles({ protectedRoots: [], writableGitMetadataRoots: [root] })!

    const agent = profiles[WORKSPACE]!.filesystem!
    expect(agent[`${join(root, 'worktrees')}/**`]).toBe('write')
    expect(Object.keys(agent).some((path) => path.endsWith('\\**'))).toBe(false)
  })
})
