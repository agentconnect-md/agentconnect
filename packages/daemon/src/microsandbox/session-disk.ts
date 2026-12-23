import type { Sandbox } from 'microsandbox'
import { z } from 'zod'
import { localSpec } from './exec.js'

export interface SessionDisk {
  target: string
  sizeMiB: number
}

const ConfigSchema = z.object({ runtime: z.object({ user: z.string().nullish() }) })

// Run once per VM boot, before the shim: msb formats the disk with a root-owned root directory, and refuses an owner for a disk mount.
const OWN_SCRIPT = `
import grp, json, os, pwd, sys
config = json.loads(sys.argv[1])
user, _, group = config['user'].partition(':')
account = pwd.getpwuid(int(user)) if user.isdigit() else pwd.getpwnam(user)
uid = account.pw_uid
gid = (int(group) if group.isdigit() else grp.getgrnam(group).gr_gid) if group else account.pw_gid
target = config['target']
if not os.path.ismount(target):
    raise SystemExit('session disk is not mounted at ' + target)
fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    found = os.fstat(fd)
    if (found.st_uid, found.st_gid) != (uid, gid):
        os.fchown(fd, uid, gid)
    os.fchmod(fd, 0o700)
finally:
    os.close(fd)
`

/** Prove the session's disk is mounted at its directory and hand its root to the runtime's user; without the proof a session would write to the VM's disposable root disk. */
export async function prepareSessionDisk(sandbox: Sandbox, disk: SessionDisk | undefined): Promise<void> {
  if (!disk) return
  const { runtime } = ConfigSchema.parse(await localSpec(sandbox))
  const config = { target: disk.target, user: runtime.user ?? 'root' }
  const result = await sandbox.execWith('/usr/bin/python3', (exec) =>
    exec
      .user('root')
      .args(['-I', '-c', OWN_SCRIPT, JSON.stringify(config)])
      .timeoutMilliseconds(30_000)
  )
  if (!result.success) throw new Error(`microsandbox session disk setup failed: ${result.stderr().trim()}`)
}
