import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'

const key = (identity: string[]) => `workspace:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`

/** The keys a workspace's skill ledger is kept under: the directory itself (path, inode), so a later launch over the same directory finds its receipts and a replaced directory starts clean. */
export async function workspaceIncarnationOf(dir: string): Promise<{ incarnation: string; deviceIncarnation: string }> {
  const stat = await lstat(dir, { bigint: true })
  if (!stat.isDirectory()) throw new Error('skill workspace root is unsafe')
  const path = await realpath(dir)
  // No device: a reboot can renumber a Btrfs subvolume's under unchanged files. The key that held it lets its ledger be adopted.
  return {
    incarnation: key([path, String(stat.ino)]),
    deviceIncarnation: key([path, String(stat.dev), String(stat.ino)])
  }
}

/** The same keys for a workspace this host cannot see: its session disk's record stands for it, written once with the disk and replaced with it. */
export async function diskWorkspaceIncarnationOf(
  dir: string,
  record: string
): Promise<{ incarnation: string; deviceIncarnation: string }> {
  const stat = await lstat(record, { bigint: true })
  if (!stat.isFile()) throw new Error('skill workspace root is unsafe')
  const incarnation = key([dir, 'session-disk', String(stat.ino), String(stat.mtimeNs)])
  // No ledger was ever kept under a device-numbered key for a disk, so there is none to adopt.
  return { incarnation, deviceIncarnation: incarnation }
}

/** The ledger key for installs into `cwd` below a workspace whose identity is `incarnation`. */
export function cwdWorkspaceIncarnation(incarnation: string, cwd: string): string {
  return `workspace:${createHash('sha256')
    .update(JSON.stringify([incarnation, cwd]))
    .digest('hex')}`
}
