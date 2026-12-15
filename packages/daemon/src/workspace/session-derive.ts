import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

// Deriving a confined session's clone from the agent's primary checkout by filesystem reflink (git-workspace-model.md §11): a whitelist copy of its object files and tracked files into a fresh repository, so no ref, config, hook or untracked file of the checkout comes along.

/** Why a session clone was taken from the remote on a host that derives them: a standing condition, never a derivation that started and failed. */
export type SessionDeriveFallback = 'no-primary' | 'reflink-unsupported' | 'primary-unsuitable'

/** A derivation that does not apply here; the caller clones from the remote instead. */
export class SessionDeriveUnavailable extends Error {
  constructor(
    readonly reason: SessionDeriveFallback,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'SessionDeriveUnavailable'
  }
}

/** Where a session clone's objects came from, recorded inside its `.git`. */
export interface SessionCloneSource {
  version: 1
  source: 'derived' | 'remote'
  /** Set on a remote clone made where derivation is on but did not apply. */
  fallback?: SessionDeriveFallback
}

/** The record's path inside a clone; informational only, since the session's runtime can write its `.git`. */
export function sessionCloneSourceIn(clone: string): string {
  return join(clone, '.git', 'agentconnect-session-source.json')
}

export function sessionCloneSourceText(source: SessionCloneSource): string {
  return JSON.stringify(source, null, 2) + '\n'
}

/** Copies named regular files of one directory into another by sharing extents, never by duplicating bytes. */
export interface Reflinker {
  files(sourceDir: string, targetDir: string, names: readonly string[]): Promise<void>
}

/** A reflinker from a Git directory into an existing directory, or a refusal when the two cannot share extents. */
export type ReflinkerFor = (sourceGitDir: string, targetDir: string) => Promise<Reflinker>

const execFileAsync = promisify(execFile)
const COPY_CONCURRENCY = 16
// Well under every platform's argv ceiling, with room for long names.
const CP_BATCH = 200

async function inParallel<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const pending = items.values()
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (const item of pending) await work(item)
    })
  )
}

/** Linux filesystems that never share extents, by `statfs` magic: no clone is attempted on them. */
const NEVER_REFLINKS = new Map<number, string>([
  [0xef53, 'ext2/3/4'],
  [0x01021994, 'tmpfs'],
  [0x4d44, 'vfat'],
  [0x2011bab0, 'exfat'],
  [0x5346544e, 'ntfs'],
  [0x65735546, 'fuse'],
  [0xf2f52010, 'f2fs']
])
/** What `FICLONE` answers when the filesystem, or this pair of files, cannot share. */
const CLONE_REFUSED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL', 'ENOSYS', 'ENOTTY', 'EPERM'])

// Linux: the FICLONE ioctl through Node, which fails instead of copying when the filesystem cannot share.
const ficloneReflinker: Reflinker = {
  async files(sourceDir, targetDir, names) {
    await inParallel(names, COPY_CONCURRENCY, (name) =>
      copyFile(join(sourceDir, name), join(targetDir, name), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
    )
  }
}

// macOS: Node cannot force a clone there and `cp -c` copies when it cannot clone, so this is offered only between directories `platformReflinkerFor` found on one APFS volume.
const clonefileReflinker: Reflinker = {
  async files(sourceDir, targetDir, names) {
    for (let start = 0; start < names.length; start += CP_BATCH) {
      const batch = names.slice(start, start + CP_BATCH).map((name) => join(sourceDir, name))
      await execFileAsync('/bin/cp', ['-c', '--', ...batch, targetDir])
    }
  }
}

/** The type of the filesystem a directory is on, as `mount` names it; macOS has no stat format that prints it. */
async function mountTypeOf(dir: string): Promise<string> {
  const usage = (await execFileAsync('/bin/df', ['-P', dir])).stdout.trim().split('\n').at(-1) ?? ''
  // `Filesystem 512-blocks Used Available Capacity Mounted on`, and a mount point may hold spaces.
  const mountPoint = usage.split(/\s+/).slice(5).join(' ')
  const mounts = (await execFileAsync('/sbin/mount')).stdout.split('\n')
  const line = mounts.find((entry) => entry.includes(` on ${mountPoint} (`))
  return /\(([^,)]+)[,)]/.exec(line?.slice(line.lastIndexOf(' (')) ?? '')?.[1] ?? ''
}

/** The platform's forced reflink from a Git directory into an existing directory; refuses when the two cannot share extents. */
export const platformReflinkerFor: ReflinkerFor = async (sourceGitDir, targetDir) => {
  const refuse = (why: string, cause?: unknown) =>
    new SessionDeriveUnavailable('reflink-unsupported', `reflink unavailable: ${why}`, { cause })
  if (process.platform === 'linux') {
    const [source, target] = await Promise.all([stat(sourceGitDir), stat(targetDir)])
    if (source.dev !== target.dev) throw refuse('the directories are on different filesystems')
    const known = NEVER_REFLINKS.get((await statfs(targetDir)).type)
    if (known !== undefined) throw refuse(`${known} cannot share extents`)
    const probe = join(targetDir, `.reflink-probe-${process.pid}-${Date.now()}`)
    try {
      // The type does not say whether an xfs was made with reflink or what an overlay sits on, so one real clone decides the rest.
      await copyFile(join(sourceGitDir, 'HEAD'), probe, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      // Only the kernel saying "not on this filesystem" is a refusal; a full disk or an exhausted inode table is an error someone has to see.
      if (!CLONE_REFUSED.has(code)) throw err
      throw refuse(code, err)
    } finally {
      await rm(probe, { force: true })
    }
    return ficloneReflinker
  }
  if (process.platform === 'darwin') {
    const [source, target] = await Promise.all([stat(sourceGitDir), stat(targetDir)])
    if (source.dev !== target.dev) throw refuse('the directories are on different volumes')
    const type = await mountTypeOf(targetDir).catch(() => '')
    if (type !== 'apfs') throw refuse(`the volume is ${type || 'of an unknown type'}, not apfs`)
    return clonefileReflinker
  }
  throw refuse(`no forced reflink on ${process.platform}`)
}

/** An error with its errno code kept in front, which is what tells a full disk from a file that vanished. */
function describe(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  const message = err instanceof Error ? err.message : String(err)
  return code && !message.includes(code) ? `${code}: ${message}` : message
}

const LOOSE_DIR = /^[0-9a-f]{2}$/
const LOOSE_OBJECT = /^[0-9a-f]{38}([0-9a-f]{24})?$/
const PACK_FILE = /^(pack-[0-9a-f]+)\.(pack|idx|rev|promisor)$/

/** Every directory a derivation stages beside the session leaves starts with this; a session leaf never does. */
export const DERIVE_SCRATCH_PREFIX = '.derive-'

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false
  )
}

/** Refuse a checkout whose objects cannot be taken whole by copying its own object files. */
export async function assertDerivableGitDir(gitDir: string): Promise<void> {
  const unsuitable = (why: string) => new SessionDeriveUnavailable('primary-unsuitable', `primary checkout ${why}`)
  const [admin, objects] = await Promise.all([lstat(gitDir), lstat(join(gitDir, 'objects'))]).catch(() => {
    throw new SessionDeriveUnavailable('no-primary', 'no primary checkout on this disk')
  })
  // A link file is a worktree and a symlink is someone else's directory: neither is the checkout's own store.
  if (!admin.isDirectory() || !objects.isDirectory()) throw unsuitable('has no object store of its own')
  if (await exists(join(gitDir, 'objects', 'info', 'alternates')))
    throw unsuitable('borrows objects through alternates')
  if (await exists(join(gitDir, 'shallow'))) throw unsuitable('is shallow')
}

/** Reflink a repository's loose objects and packs — no cruft pack, no reachability index, nothing else of it — into a fresh repository's `.git`; returns the file count. */
export async function reflinkObjectStore(
  sourceGitDir: string,
  targetGitDir: string,
  reflink: Reflinker
): Promise<number> {
  const source = join(sourceGitDir, 'objects')
  const target = join(targetGitDir, 'objects')
  let copied = 0
  const copy = async (dir: string, names: string[]) => {
    if (names.length === 0) return
    await mkdir(join(target, dir), { recursive: true })
    await reflink.files(join(source, dir), join(target, dir), names)
    copied += names.length
  }
  try {
    const packEntries = await readdir(join(source, 'pack'), { withFileTypes: true }).catch(() => [])
    const packFiles = packEntries.filter((entry) => entry.isFile()).map((entry) => entry.name)
    // A cruft pack holds only what a gc found unreachable, which is never the remote's history.
    const cruft = new Set(packFiles.filter((name) => name.endsWith('.mtimes')).map((name) => name.slice(0, -7)))
    await copy(
      'pack',
      packFiles.filter((name) => {
        const pack = PACK_FILE.exec(name)?.[1]
        return pack !== undefined && !cruft.has(pack)
      })
    )
    const fanout = (await readdir(source, { withFileTypes: true })).filter(
      (entry) => entry.isDirectory() && LOOSE_DIR.test(entry.name)
    )
    await inParallel(fanout, 4, async (entry) => {
      const loose = await readdir(join(source, entry.name), { withFileTypes: true })
      await copy(
        entry.name,
        loose.filter((object) => object.isFile() && LOOSE_OBJECT.test(object.name)).map((object) => object.name)
      )
    })
  } catch (err) {
    throw new Error(`copying the primary checkout's objects failed (${describe(err)})`, { cause: err })
  }
  return copied
}

/** Reflink the regular files the source tree holds at `paths` (repository-relative, `/`-separated) into `target`; content is not trusted, so the caller refreshes the index and resets. Returns the file count. */
export async function reflinkTrackedFiles(
  sourceTree: string,
  target: string,
  paths: readonly string[],
  reflink: Reflinker
): Promise<number> {
  const byDir = new Map<string, Set<string>>()
  for (const path of paths) {
    const cut = path.lastIndexOf('/')
    const dir = cut < 0 ? '' : path.slice(0, cut)
    let names = byDir.get(dir)
    if (!names) byDir.set(dir, (names = new Set()))
    names.add(path.slice(cut + 1))
  }
  let copied = 0
  await inParallel([...byDir], 8, async ([dir, wanted]) => {
    const segments = dir === '' ? [] : dir.split('/')
    const entries = await readdir(join(sourceTree, ...segments), { withFileTypes: true }).catch(() => [])
    const names = entries.filter((entry) => entry.isFile() && wanted.has(entry.name)).map((entry) => entry.name)
    if (names.length === 0) return
    const targetDir = join(target, ...segments)
    await mkdir(targetDir, { recursive: true })
    await reflink.files(join(sourceTree, ...segments), targetDir, names)
    copied += names.length
  })
  return copied
}

/** One operation at a time per key, in arrival order; a failure releases the next. */
export class KeyedSerializer {
  private readonly tails = new Map<string, Promise<unknown>>()

  run<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(key) ?? Promise.resolve()).then(operation, operation)
    const tail = run.catch(() => undefined)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return run
  }
}
