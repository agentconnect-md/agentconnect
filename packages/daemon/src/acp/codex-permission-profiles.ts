import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'

/** codex-acp's approval policy and reviewer per permission profile; Codex profiles carry none of their own. */
export const CODEX_ACP_PERMISSION_PROFILE_APPROVALS_ENV = 'CODEX_ACP_PERMISSION_PROFILE_APPROVALS'

// An adapter that reads this maps its built-in modes itself and hides the profile modes, so a launch never sets it.
export const CODEX_ACP_PERMISSION_PROFILE_CONFIG_ENV = 'CODEX_ACP_PERMISSION_PROFILE_CONFIG'

/** Each Codex mode the daemon offers, the daemon profile that stands in for it, and who answers its approvals. */
const PROFILES = {
  'read-only': { id: 'agentconnect-protected-read-only', approvalsReviewer: 'user' },
  'workspace-write': { id: 'agentconnect-protected-workspace-ask', approvalsReviewer: 'user' },
  agent: { id: 'agentconnect-protected-workspace', approvalsReviewer: 'auto_review' },
  'agent-full-access': { id: 'agentconnect-protected-full-access', approvalsReviewer: 'user' }
} as const

/** The Codex mode whose approvals the daemon answers itself (approval-gate's "Full access asks no one"). */
export const CODEX_FULL_ACCESS_MODE = 'agent-full-access'

/** The adapter's `permission-profile:` mode for each Codex mode the daemon offers. */
export const CODEX_PROFILE_MODES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(PROFILES).map(([mode, { id }]) => [mode, `permission-profile:${id}`]))
)

/** One Codex permission profile table, as `CODEX_CONFIG.permissions.<id>` carries it. */
export interface CodexProfile {
  extends?: string
  filesystem?: Record<string, string>
  network?: Record<string, boolean>
}

export type CodexProfiles = Record<string, CodexProfile>

const WRITABLE_PROFILES = [PROFILES['workspace-write'].id, PROFILES.agent.id, PROFILES['agent-full-access'].id]

/** Reopen this session's exact admin directories, within the launcher's existing Git grants. */
export async function codexSessionPermissionProfiles(
  launchProfiles: CodexProfiles,
  gitRoots: readonly string[],
  directories: readonly string[]
): Promise<CodexProfiles | undefined> {
  const profiles = structuredClone(launchProfiles)
  let changed = false
  for (const directory of new Set(directories)) {
    const dotGit = join(directory, '.git')
    let target: string | undefined
    try {
      const stat = await lstat(dotGit)
      if (!stat.isFile() || stat.size > 8192) continue
      const pointer = /^gitdir: (.+)$/m.exec(await readFile(dotGit, 'utf8'))?.[1]?.trim()
      if (pointer) target = await realpath(resolve(directory, pointer))
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
    if (!target) continue
    const root = gitRoots.find((candidate) => dirname(target) === join(candidate, 'worktrees'))
    if (!root) continue
    // Codex can protect a missing file, but a read-only directory must exist before sandbox setup.
    for (const gitDir of [root, target]) await mkdir(join(gitDir, 'hooks'), { recursive: true })
    for (const id of WRITABLE_PROFILES) {
      const filesystem = profiles[id]?.filesystem
      if (filesystem?.[root] !== 'write' || filesystem[`${join(root, 'worktrees')}/**`] !== 'write') continue
      filesystem[target] = 'write'
      for (const name of ['hooks', 'config', 'config.worktree']) filesystem[join(target, name)] = 'read'
      changed = true
    }
  }
  return changed ? profiles : undefined
}

export interface CodexPermissionProfileOptions {
  /** Denied outright: credentials, and the files and links that hold them. */
  protectedRoots: readonly string[]
  /** Runtime state the model's tools read back but must not change (a private `.codex`): `read` in every profile. */
  readOnlyRoots?: readonly string[]
  /** Owner checkouts' `.git`, whose `worktrees/**` hold the session worktrees' admin dirs. */
  writableGitMetadataRoots?: readonly string[]
  /** A session's own clones' `.git` (git-workspace-model §11): exact entries, nothing hangs off them. */
  sessionGitMetadataRoots?: readonly string[]
  /** A confined session's private HOME (§11) — a SIBLING of the cwd, so `:workspace` never reaches it. */
  sessionHomeRoot?: string
  /** Operator-declared writable `sandbox.mounts` the outer boundary already opened: a shared package store, outside the cwd. */
  sharedWriteRoots?: readonly string[]
  allowModelToolUnixSockets?: boolean
  disableUnifiedExec?: boolean
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPermissionKey = (key: string): boolean =>
  key === 'permissions' ||
  key.startsWith('permissions.') ||
  key === 'default_permissions' ||
  key.startsWith('default_permissions.')

/** Prevent session config from redefining the daemon-owned profiles selected by
 * the adapter. Invalid/non-object input remains the adapter's responsibility. */
export function codexConfigWithoutPermissionOverrides(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return raw

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!isPlainObject(parsed)) return raw

  const keys = Object.keys(parsed).filter(isPermissionKey)
  for (const key of keys) delete parsed[key]
  return keys.length > 0 ? JSON.stringify(parsed) : raw
}

/** Build every daemon profile from daemon-owned canonical paths. */
export function codexPermissionProfiles(opts: CodexPermissionProfileOptions): CodexProfiles | undefined {
  const protectedRoots = [...new Set(opts.protectedRoots.map((root) => normalize(root)))]
  const writableGitMetadataRoots = [...new Set((opts.writableGitMetadataRoots ?? []).map((root) => normalize(root)))]
  const sessionGitMetadataRoots = [...new Set((opts.sessionGitMetadataRoots ?? []).map((root) => normalize(root)))]
  const sessionHomeRoot = opts.sessionHomeRoot === undefined ? undefined : normalize(opts.sessionHomeRoot)
  const sharedWriteRoots = [...new Set((opts.sharedWriteRoots ?? []).map((root) => normalize(root)))]
  // The session's own `.codex` is read, not denied, in every profile: Codex execs its linux-sandbox helper from `$CODEX_HOME/tmp/arg0`, which a deny would mask.
  const readOnlyRoots = [
    ...new Set([
      ...(opts.readOnlyRoots ?? []).map((root) => normalize(root)),
      ...(sessionHomeRoot === undefined ? [] : [join(sessionHomeRoot, '.codex')])
    ])
  ]
  const policyRoots = [
    ...protectedRoots,
    ...readOnlyRoots,
    ...writableGitMetadataRoots,
    ...sessionGitMetadataRoots,
    ...(sessionHomeRoot === undefined ? [] : [sessionHomeRoot]),
    ...sharedWriteRoots
  ]
  if (policyRoots.length === 0 && !opts.allowModelToolUnixSockets && !opts.disableUnifiedExec) return undefined
  if (policyRoots.some((root) => !isAbsolute(root))) {
    throw new Error('Codex permission roots must be absolute paths')
  }

  // A `.codex` denied whole (an executor's HOME this daemon cannot list) keeps only a writable helper carve-out, since bwrap reopens writable descendants alone.
  const deniedCodexHome = sessionHomeRoot === undefined ? undefined : join(sessionHomeRoot, '.codex')
  const helperCarveOut: Array<[string, string]> =
    deniedCodexHome !== undefined && protectedRoots.includes(deniedCodexHome)
      ? [[join(deniedCodexHome, 'tmp', 'arg0'), 'write']]
      : []
  // Session setup adds exact worktree admin grants; hooks/config remain readable but protected.
  const workspaceFilesystem: Array<[string, string]> = [
    ...writableGitMetadataRoots.map((root): [string, string] => [root, 'write']),
    ...writableGitMetadataRoots.flatMap((root): Array<[string, string]> => [
      // Codex strips only a literal `/**` suffix, so Windows' `\**` from join reads as a write glob and aborts its start.
      [`${join(root, 'worktrees')}/**`, 'write'],
      [join(root, 'hooks'), 'read'],
      [join(root, 'config'), 'read']
    ]),
    ...sessionGitMetadataRoots.flatMap((root): Array<[string, string]> => [
      [root, 'write'],
      [join(root, 'hooks'), 'read'],
      [join(root, 'config'), 'read']
    ]),
    // §11's per-session HOME holds the package caches and runtime state.
    ...(sessionHomeRoot === undefined ? [] : ([[sessionHomeRoot, 'write']] as Array<[string, string]>)),
    // Most specific wins: the private state is read-only below the writable HOME, and its credentials are denied below that.
    ...readOnlyRoots.map((root): [string, string] => [root, 'read']),
    // A shared store sits outside the cwd, so `:workspace` alone would refuse the very install it exists for; the read-only mode keeps refusing it.
    ...sharedWriteRoots.map((root): [string, string] => [root, 'write']),
    ...protectedRoots.map((root): [string, string] => [root, 'deny']),
    ...helperCarveOut
  ]
  // Restricted network seccomp rejects AF_UNIX connect(), so the inner network opens only for the daemon's credential channel.
  const network = opts.allowModelToolUnixSockets ? { network: { enabled: true } } : {}
  const workspace: CodexProfile = {
    extends: ':workspace',
    ...(workspaceFilesystem.length > 0 ? { filesystem: Object.fromEntries(workspaceFilesystem) } : {}),
    ...network
  }
  // Codex's restricted Linux sandbox recreates `/dev` after binding a writable `/` (openai/codex#48155); each metadata name it protects is opened at `/`, where it cannot create a mount point.
  const fullAccessFilesystem = Object.fromEntries([
    [':root', 'write'],
    ['/.git', 'write'],
    ['/.agents', 'write'],
    ['/.codex', 'write'],
    ['/.aws', 'write'],
    ...sharedWriteRoots.map((root): [string, string] => [root, 'write']),
    ...readOnlyRoots.map((root): [string, string] => [root, 'read']),
    ...protectedRoots.map((root): [string, string] => [root, 'deny']),
    ...helperCarveOut
  ])

  return {
    [PROFILES['read-only'].id]: {
      extends: ':read-only',
      ...(protectedRoots.length > 0
        ? { filesystem: Object.fromEntries(protectedRoots.map((root) => [root, 'deny'])) }
        : {}),
      ...network
    },
    [PROFILES['workspace-write'].id]: structuredClone(workspace),
    [PROFILES.agent.id]: workspace,
    [PROFILES['agent-full-access'].id]: {
      filesystem: fullAccessFilesystem,
      network: { enabled: true, allow_local_binding: true, dangerously_allow_all_unix_sockets: true }
    }
  }
}

/** Define the daemon profiles in `CODEX_CONFIG` and give each its approvals; the adapter offers them as `permission-profile:` modes. */
export function applyCodexPermissionProfile(
  env: Record<string, string>,
  opts: CodexPermissionProfileOptions,
  inheritedCodexConfig?: string
): void {
  const profiles = codexPermissionProfiles(opts)
  if (!profiles) return

  const raw = codexConfigWithoutPermissionOverrides(env.CODEX_CONFIG ?? inheritedCodexConfig)
  const config: unknown = raw?.trim() ? JSON.parse(raw) : {}
  if (!isPlainObject(config)) throw new Error('CODEX_CONFIG must be a JSON object')
  config.permissions = profiles
  config.default_permissions = PROFILES.agent.id
  // Temporary until the bundled Codex includes the openai/codex#34115 fix: Guardian approval can otherwise hide the canonical unified-exec process.
  if (opts.disableUnifiedExec) {
    delete config['features.unified_exec']
    config.features = { ...(isPlainObject(config.features) ? config.features : {}), unified_exec: false }
  }
  env.CODEX_CONFIG = JSON.stringify(config)
  env[CODEX_ACP_PERMISSION_PROFILE_APPROVALS_ENV] = JSON.stringify(
    Object.fromEntries(
      Object.values(PROFILES).map(({ id, approvalsReviewer }) => [
        id,
        { approvalPolicy: 'on-request', approvalsReviewer }
      ])
    )
  )
  // A session the daemon selects no mode for starts in a daemon profile too, never in a built-in mode.
  env.INITIAL_AGENT_MODE = CODEX_PROFILE_MODES[env.INITIAL_AGENT_MODE ?? ''] ?? CODEX_PROFILE_MODES.agent!
  delete env[CODEX_ACP_PERMISSION_PROFILE_CONFIG_ENV]
}

/** The daemon profiles a prepared launch env defines, or undefined when it defines none. */
export function codexLaunchProfiles(env: Readonly<Record<string, string | undefined>>): CodexProfiles | undefined {
  if (!env[CODEX_ACP_PERMISSION_PROFILE_APPROVALS_ENV] || !env.CODEX_CONFIG) return undefined
  const config: unknown = JSON.parse(env.CODEX_CONFIG)
  if (!isPlainObject(config) || !isPlainObject(config.permissions)) return undefined
  return config.default_permissions === PROFILES.agent.id ? (config.permissions as CodexProfiles) : undefined
}
