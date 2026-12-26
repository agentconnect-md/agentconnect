import { existsSync, lstatSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { sessionKeyDirName } from '../acp/host-key.js'
import {
  isRepoSegment,
  PRIMARY_CHECKOUT_DIR,
  SECONDARY_ROOTS_DIR,
  secondarySubtreesIn,
  WORKTREES_DIR
} from './secondary-layout.js'
import type { SessionFileArea } from '@agentconnect.md/protocol'
import { readRegularFileSync } from '../fs/regular-file.js'
import type { WorkspaceFs } from './workspace-fs.js'

// The on-disk shape of one confined session's directory, `<agentDir>/sessions/<leaf>/{workspace,repos/<a>/<b>,home}` (git-workspace-model.md §11) — separate from the manager, like secondary-layout.ts, so the launch path derives a session host's grants without the whole workspace module.

/** Every confined session's directory hangs off one agent-owned parent. */
export const SESSIONS_DIR = 'sessions'

/** `<agentRoot>/sessions` — the parent of every session directory. */
export function sessionsDirIn(agentRoot: string): string {
  return join(agentRoot, SESSIONS_DIR)
}

/** `<agentRoot>/sessions/<leaf>` — one session's own directory. */
export function sessionDirIn(agentRoot: string, leaf: string): string {
  return join(sessionsDirIn(agentRoot), leaf)
}

/**
 * THE record of a session's tier (§11): its own directory when this disk holds one, else undefined.
 *
 * One function, so preparation, launch, the console reads and retirement cannot answer differently.
 * The leaf is the session key's, never a host key's — a session is one tier whichever host serves it.
 */
export function confinedSessionDirIn(agentRoot: string, sessionKey: string): string | undefined {
  const dir = sessionDirIn(agentRoot, sessionKeyDirName(sessionKey))
  return isRealDir(dir) ? dir : undefined
}

/** The confined session directory `path` is in, by the same record; undefined for a path outside every one. */
export function confinedSessionDirOf(agentRoot: string, path: string): string | undefined {
  const rel = relative(agentRoot, path)
  if (rel === '' || isAbsolute(rel)) return undefined
  const [parent, leaf] = rel.split(sep)
  if (parent !== SESSIONS_DIR || leaf === undefined || sessionLeafId(leaf) === undefined) return undefined
  const dir = sessionDirIn(agentRoot, leaf)
  return isRealDir(dir) ? dir : undefined
}

/**
 * The other half of that record: whether the session already stands in a per-session WORKTREE of any
 * root — the primary's or a secondary's.
 *
 * The `.git` marker is the proof, exactly as {@link sessionGitDirsIn} takes it for a clone. An empty
 * `worktrees/<id>` stub is therefore absent, not a worktree: it is what a failed or degraded
 * preparation leaves behind, and counting it would pin the session to a tier nothing on disk serves —
 * a cwd no checkout root contains, which is how such a session stopped being able to recover at all.
 */
export function hasSessionWorktreeIn(agentRoot: string, sessionWorktreeId: string): boolean {
  const parents = [
    join(agentRoot, WORKTREES_DIR),
    ...secondarySubtreesIn(agentRoot).map((entry) => entry.worktreesPath)
  ]
  return parents.some((parent) => existsSync(join(parent, sessionWorktreeId, '.git')))
}

/** Whether nothing has this name: true only for ENOENT, so an I/O or permission error is never read as absence. */
export function missingByName(path: string): boolean {
  try {
    lstatSync(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

/** `<sessionDir>/.session-disk.json` on the HOST — the record that a VM session's directory is a block disk in its VM, written when the directory is made and gone with it (§11). */
export function sessionDiskRecordIn(sessionDir: string): string {
  return join(sessionDir, '.session-disk.json')
}

/** Record, in a session directory just made, that its VM holds it on a disk of this size. */
export function writeSessionDiskRecord(sessionDir: string, sizeMiB: number): void {
  writeFileSync(sessionDiskRecordIn(sessionDir), JSON.stringify({ version: 1, sizeMiB }), { mode: 0o600, flag: 'wx' })
}

/** What a session directory's own record says; undefined only when there is none. A record that cannot be read or parsed throws: taking it for absent would mount the host directory over a session whose work is on a disk. */
export function sessionDiskRecordOf(sessionDir: string): { sizeMiB: number } | undefined {
  const path = sessionDiskRecordIn(sessionDir)
  let text: string
  try {
    text = readRegularFileSync(path, 1024).toString('utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`session disk record ${path} cannot be read`, { cause: error })
  }
  let size: unknown
  try {
    const record = JSON.parse(text) as { version?: unknown; sizeMiB?: unknown }
    size = record.version === 1 ? record.sizeMiB : undefined
  } catch {
    size = undefined
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`session disk record ${path} is not valid`)
  }
  return { sizeMiB: size }
}

/** The disk a session's directory is held on in its VM, read off the host; undefined for a session whose directory is this host's own, which stays mounted as it is. */
// A directory holding clones on the host is never a disk's, whatever a file its runtime could write says.
export function sessionDiskOf(sessionDir: string): { sizeMiB: number } | undefined {
  if (isRealDir(join(sessionDir, PRIMARY_CHECKOUT_DIR)) || isRealDir(join(sessionDir, SECONDARY_ROOTS_DIR))) {
    return undefined
  }
  return sessionDiskRecordOf(sessionDir)
}

/** The disk-held session directory `path` lies on, read off its own ancestors; undefined for its HOME and files, which stay this host's, and for every other path. */
export function sessionDiskHolding(path: string): string | undefined {
  const parts = path.split(sep)
  for (let index = parts.length - 1; index >= 1; index--) {
    if (parts[index - 1] !== SESSIONS_DIR || sessionLeafId(parts[index]!) === undefined) continue
    const sessionDir = parts.slice(0, index + 1).join(sep)
    const inside = parts[index + 1]
    if (inside === 'home' || inside === SESSION_FILES_DIR || inside === '.session-disk.json') return undefined
    return sessionDiskOf(sessionDir) ? sessionDir : undefined
  }
  return undefined
}

/** One root's clone inside a session directory: the primary's `workspace`, a secondary's `repos/<subtree name>`. */
export function sessionRootCloneIn(sessionDir: string, subtreeName?: string): string {
  if (subtreeName === undefined) return join(sessionDir, PRIMARY_CHECKOUT_DIR)
  return join(sessionDir, SECONDARY_ROOTS_DIR, ...subtreeName.split('/'))
}

/** `<sessionDir>/home` — the session's own runtime HOME (state, temp, XDG, package caches), gone with the leaf. */
export function sessionHomeIn(sessionDir: string): string {
  return join(sessionDir, 'home')
}

/** The session files directory's name: `<sessionDir>/files` for a session with its own directory, `<agentRoot>/files/<leaf>` otherwise (inbound-file-attachments.md §2.4). */
export const SESSION_FILES_DIR = 'files'

/** The daemon-owned namespace a pool agent without a repository keeps its session files under, since its checkout is the mount itself. */
export const DAEMON_OWNED_DIR = '.agentconnect'

/** The two areas, in the order the console lists them. */
export const SESSION_FILE_AREAS = ['outputs', 'uploads'] as const satisfies readonly SessionFileArea[]

/** `<sessionDir>/files` — the files directory of a session with its own directory. */
export function sessionFilesIn(sessionDir: string): string {
  return join(sessionDir, SESSION_FILES_DIR)
}

/** The parent of every other session's files directory, as segments under the agent's root (or a pool mount). */
export function agentSessionFilesSegments(checkoutIsRoot: boolean): string[] {
  return checkoutIsRoot ? [DAEMON_OWNED_DIR, SESSION_FILES_DIR] : [SESSION_FILES_DIR]
}

/** Leaves of `<parent>` that carry the session-leaf shape, sorted; anything else there is not ours to judge. */
export function sessionFileLeavesIn(parent: string): string[] {
  if (!isRealDir(parent)) return []
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && sessionLeafId(entry.name) !== undefined)
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** `<sessionDir>/.session-cwd.json` — which secondary root's clone is the session's cwd, kept with the session wherever it runs and gone with the leaf. */
export function sessionCwdRecordIn(sessionDir: string): string {
  return join(sessionDir, '.session-cwd.json')
}

/** `<clone>/.git/agentconnect-materialization.json` — which repository a session's secondary clone holds and the default branch it was taken at, published with the clone and gone with it. */
export function sessionRootAttestationIn(clone: string): string {
  return join(clone, '.git', 'agentconnect-materialization.json')
}

/** Every `repos/<a>/<b>` clone ON DISK in a session directory, sorted by name; symlinks are skipped. */
export function sessionSecondaryClonesIn(sessionDir: string): { subtreeName: string; path: string }[] {
  const parent = join(sessionDir, SECONDARY_ROOTS_DIR)
  const out: { subtreeName: string; path: string }[] = []
  for (const owner of realDirEntries(parent)) {
    for (const repo of realDirEntries(join(parent, owner))) {
      out.push({ subtreeName: `${owner}/${repo}`, path: join(parent, owner, repo) })
    }
  }
  return out
}

/** Every clone a session directory holds — the primary's when it has one, then the secondaries'. */
export function sessionClonesIn(sessionDir: string): { subtreeName?: string; path: string }[] {
  const primary = sessionRootCloneIn(sessionDir)
  return [...(isRealDir(primary) ? [{ path: primary }] : []), ...sessionSecondaryClonesIn(sessionDir)]
}

/** {@link sessionClonesIn} asked of the filesystem that HOLDS the directory — a pod's volume as much as this disk. */
export async function sessionClonesUnder(
  fs: Pick<WorkspaceFs, 'stat' | 'readdir'>,
  sessionDir: string
): Promise<{ subtreeName?: string; path: string }[]> {
  const out: { subtreeName?: string; path: string }[] = []
  const primary = sessionRootCloneIn(sessionDir)
  if ((await fs.stat(primary)) === 'dir') out.push({ path: primary })
  const parent = join(sessionDir, SECONDARY_ROOTS_DIR)
  for (const owner of await dirEntriesUnder(fs, parent)) {
    for (const repo of await dirEntriesUnder(fs, join(parent, owner))) {
      out.push({ subtreeName: `${owner}/${repo}`, path: join(parent, owner, repo) })
    }
  }
  return out
}

/** Whether `dir` holds nothing but empty directories, within `budget` entries — a tree with no file in it holds no work. */
export async function holdsNoFiles(
  fs: Pick<WorkspaceFs, 'stat' | 'readdir'>,
  dir: string,
  budget = { entries: 64 }
): Promise<boolean> {
  for (const name of await fs.readdir(dir)) {
    if (--budget.entries < 0) return false
    const path = join(dir, name)
    if ((await fs.stat(path)) !== 'dir' || !(await holdsNoFiles(fs, path, budget))) return false
  }
  return true
}

/** Whether `clone`, whose `git status --porcelain` is `status`, is as `git clone --no-checkout` leaves it: with no index Git lists its whole tree as deleted, though nobody worked in it. */
export async function neverCheckedOut(
  fs: Pick<WorkspaceFs, 'stat' | 'readdir'>,
  clone: string,
  status: string
): Promise<boolean> {
  if (!status.split('\n').every((line) => line === '' || line.startsWith('D  '))) return false
  const gitDir = join(clone, '.git')
  if ((await fs.stat(gitDir)) !== 'dir') return false
  for (const trace of ['index', 'worktrees']) if ((await fs.stat(join(gitDir, trace))) !== 'missing') return false
  const budget = { entries: 64 }
  for (const name of await fs.readdir(clone)) {
    if (name === '.git') continue
    const path = join(clone, name)
    if ((await fs.stat(path)) !== 'dir' || !(await holdsNoFiles(fs, path, budget))) return false
  }
  return true
}

/** Child directories of `dir` whose names are legal repository segments, sorted, as `fs` reports them; a missing parent is empty. */
async function dirEntriesUnder(fs: Pick<WorkspaceFs, 'stat' | 'readdir'>, dir: string): Promise<string[]> {
  if ((await fs.stat(dir)) !== 'dir') return []
  const names: string[] = []
  for (const name of await fs.readdir(dir)) {
    if (isRepoSegment(name) && (await fs.stat(join(dir, name))) === 'dir') names.push(name)
  }
  return names.sort()
}

/** The `.git` DIRECTORY of every clone in a session directory — a clone's own, never a worktree's link file. */
export function sessionGitDirsIn(sessionDir: string): string[] {
  return sessionClonesIn(sessionDir)
    .map((clone) => join(clone.path, '.git'))
    .filter(isRealDir)
}

/** {@link sessionGitDirsIn} asked of the filesystem that HOLDS the directory; its `stat` follows no symlink, so a linked `.git` is refused there too. */
export async function sessionGitDirsUnder(
  fs: Pick<WorkspaceFs, 'stat' | 'readdir'>,
  sessionDir: string
): Promise<string[]> {
  const gitDirs: string[] = []
  for (const clone of await sessionClonesUnder(fs, sessionDir)) {
    const gitDir = join(clone.path, '.git')
    if ((await fs.stat(gitDir)) === 'dir') gitDirs.push(gitDir)
  }
  return gitDirs
}

/** Whether `path` is a directory in its own right — never a symlink to one. */
export function isRealDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Real (never symlinked) child directories whose names are legal repository segments, sorted. */
function realDirEntries(dir: string): string[] {
  if (!isRealDir(dir)) return []
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isRepoSegment(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** Whether the agent has any session directory at all — the cheap prefilter the retention GC wants. */
export function hasSessionsDirIn(agentRoot: string): boolean {
  return existsSync(sessionsDirIn(agentRoot))
}

/** The worktree id a session directory's leaf carries (`session-<id>`, as sessionKeyDirName names it), else undefined. */
export function sessionLeafId(leaf: string): string | undefined {
  return /^session-([a-f0-9]{24})$/.exec(leaf)?.[1]
}

/** Every session directory ON DISK under `<agentRoot>/sessions`, by leaf name, sorted; symlinks are skipped. */
export function sessionDirsIn(agentRoot: string): { leaf: string; path: string }[] {
  const parent = sessionsDirIn(agentRoot)
  if (!isRealDir(parent)) return []
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ leaf: entry.name, path: join(parent, entry.name) }))
      .sort((a, b) => (a.leaf < b.leaf ? -1 : a.leaf > b.leaf ? 1 : 0))
  } catch {
    return []
  }
}
