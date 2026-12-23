// Real-VM smoke test for a session directory held on a block disk; needs Linux with a usable /dev/kvm.
// Usage: pnpm --filter @agentconnect.md/daemon exec tsx scripts/smoke-microsandbox-session-disk.mts <image> [cache-dir]
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeLogger } from '../src/log.js'
import type { MicrosandboxEnvironment, MicrosandboxManager } from '../src/microsandbox/driver.js'
import { installedMicrosandbox, installMicrosandbox, openMicrosandbox } from '../src/microsandbox/install.js'
import { prepareMicrosandboxLaunch } from '../src/microsandbox/launch.js'
import { microsandboxSupportMounts } from '../src/microsandbox/support.js'
import { sessionDiskOf, writeSessionDiskRecord } from '../src/workspace/session-layout.js'

const [image, cacheDir] = process.argv.slice(2)
if (!image) throw new Error('usage: smoke-microsandbox-session-disk.mts <image> [cache-dir]')
// Short on purpose: the SDK derives unix socket paths from this root, and they must fit the 108-byte limit.
const root = await mkdtemp(join(tmpdir(), 'acs-'))
const summary: Record<string, number | string> = { image }
const step = (name: string, detail: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ step: name, ...detail }))
const elapsed = (since: number) => Math.round(performance.now() - since)

await mkdir(join(root, 'microsandbox'), { mode: 0o700 })
if (cacheDir) await symlink(resolve(cacheDir), join(root, 'microsandbox', 'cache'))
const sockets = { mcp: join(root, 'mcp.sock'), agent: join(root, 'agent.sock') }
const servers: Server[] = []
for (const path of Object.values(sockets)) {
  const server = createServer((socket) => socket.end())
  await new Promise<void>((done, fail) => {
    server.once('error', fail)
    server.listen(path, done)
  })
  servers.push(server)
}
const managerOptions = {
  root,
  config: { image, cpus: 2, memoryMiB: 2048, diskGiB: 8 },
  sockets,
  log: makeLogger('info')
}
let manager: MicrosandboxManager = await installMicrosandbox(managerOptions)
const sdk = (await import(
  pathToFileURL(createRequire(join(installedMicrosandbox(root)!, 'package.json')).resolve('microsandbox')).href
)) as typeof import('microsandbox')
const volumes = async (): Promise<string[]> => (await sdk.Volume.list()).map((volume) => volume.name)
const sessionVolumes = async (): Promise<string[]> => (await volumes()).filter((name) => name.endsWith('-session'))

const scopeDir = join(root, 'agent')
const hostHome = join(root, 'host-home')
await mkdir(join(scopeDir, 'sessions'), { recursive: true, mode: 0o700 })
await mkdir(hostHome)
const DISK_MIB = 2048

/** One session's launch as the daemon composes it; `disk` writes the record a new session's directory gets. */
function session(leaf: string, disk: boolean, mounts: { source: string; target: string }[] = []) {
  const sessionDir = join(scopeDir, 'sessions', leaf)
  if (!existsSync(sessionDir)) {
    // What the daemon's session-directory hook does: the directory, then the record that names its storage.
    mkdirSync(sessionDir)
    if (disk) writeSessionDiskRecord(sessionDir, DISK_MIB)
    else mkdirSync(join(sessionDir, 'workspace'))
  }
  const launch = prepareMicrosandboxLaunch({
    runtimeId: 'smoke',
    scopeDir,
    cwd: join(sessionDir, 'workspace'),
    daemonRoot: root,
    stateSourceEnv: { HOME: hostHome, PATH: process.env.PATH },
    trustedSessionDir: sessionDir,
    sessionGitDirs: [],
    mounts: mounts.map((mount) => ({ ...mount, mode: 'readonly' as const })),
    trustedMounts: microsandboxSupportMounts(root)
  })
  const environment: MicrosandboxEnvironment = { id: `smoke/${leaf}`, ...launch.microsandbox }
  return { sessionDir, launch, environment }
}

/** A shell line in a session's VM as the runtime user, from the session directory. */
async function guest(
  at: ReturnType<typeof session>,
  script: string,
  options: { timeoutMs?: number; allowFailure?: boolean } = {}
): Promise<string> {
  const result = await manager.exec(at.environment, '/bin/sh', ['-c', script], {
    cwd: at.sessionDir,
    env: at.launch.env,
    timeoutMs: options.timeoutMs ?? 120_000
  })
  if (!options.allowFailure) assert.equal(result.exitCode, 0, `${script}: ${result.stderr}`)
  return result.stdout.trim()
}

/** Wall time of creating and reading back a tree of small files, the shape of a checkout. */
const SMALL_FILES = `
set -e; d="$1"; rm -rf "$d"; mkdir -p "$d"; s=$(date +%s%N)
i=0; while [ $i -lt 4000 ]; do mkdir -p "$d/$((i % 40))"; printf 'x%s' $i > "$d/$((i % 40))/f$i"; i=$((i + 1)); done
sync; m=$(date +%s%N); find "$d" -type f -exec cat {} + > /dev/null; e=$(date +%s%N)
echo "$(( (m - s) / 1000000 )) $(( (e - m) / 1000000 ))"; rm -rf "$d"
`
async function smallFiles(at: ReturnType<typeof session>, directory: string): Promise<[number, number]> {
  const result = await manager.exec(at.environment, '/bin/sh', ['-c', SMALL_FILES, 'sh', directory], {
    cwd: at.sessionDir,
    env: at.launch.env,
    timeoutMs: 300_000
  })
  assert.equal(result.exitCode, 0, result.stderr)
  const [write, read] = result.stdout.trim().split(' ').map(Number)
  return [write!, read!]
}

const LEAF = `session-${'a'.repeat(24)}`
const OLD = `session-${'b'.repeat(24)}`
let passed = false
try {
  const since = performance.now()
  await manager.prepare()
  summary.prepareMs = elapsed(since)
  step('image-and-vm-startup-verified', { ms: summary.prepareMs })

  let held = session(LEAF, true)
  assert.deepEqual(held.environment.sessionDisk, { target: held.sessionDir, sizeMiB: DISK_MIB })
  const boot = performance.now()
  const facts = await guest(held, 'findmnt -n -o FSTYPE --target . && stat -c "%u %a" . && id -u')
  summary.diskSessionBootMs = elapsed(boot)
  const [fstype, owner, mode, runtimeUid] = facts.split(/\s+/)
  assert.equal(fstype, 'ext4', `the session directory is not on its disk: ${facts}`)
  assert.equal(owner, runtimeUid, 'the disk root must belong to the runtime user')
  assert.equal(mode, '700')
  step('session-directory-is-a-block-disk-owned-by-the-runtime-user', { fstype, owner, mode })
  assert.equal((await sessionVolumes()).length, 1, 'one session disk volume')

  // The two host-held directories sit over the disk as mounts of this host's own.
  const layered = await guest(
    held,
    'for d in home files; do findmnt -n -o FSTYPE --target "$PWD/$d"; done; ls -A . | sort | tr "\\n" " "'
  )
  step('home-and-files-layered-over-the-disk', { layered })
  assert.doesNotMatch(layered.split('\n').slice(0, 2).join(' '), /ext4/, 'home and files must stay host directories')
  assert.doesNotMatch(layered, /lost\+found/, 'the disk root must carry no lost+found')
  await guest(
    held,
    'mkdir -p workspace repos/o/r && echo on-disk > workspace/marker && echo from-guest > home/guest-marker && ' +
      'git init -q repos/o/r && git -C repos/o/r -c user.name=s -c user.email=s@example.test commit -q --allow-empty -m first'
  )
  assert.equal(readFileSync(join(held.sessionDir, 'home', 'guest-marker'), 'utf8').trim(), 'from-guest')
  assert.ok(!existsSync(join(held.sessionDir, 'workspace')), 'the workspace must exist only on the disk')
  assert.ok(!existsSync(join(held.sessionDir, 'repos')), 'clones must exist only on the disk')
  assert.ok(sessionDiskOf(held.sessionDir), 'the session must still read as disk-held')
  step('workspace-and-clones-exist-only-on-the-disk')

  const marker = () => guest(held, 'cat workspace/marker && git -C repos/o/r log --format=%s -1')
  await manager.suspend(held.environment.id)
  assert.equal(await marker(), 'on-disk\nfirst')
  step('contents-survive-a-stopped-and-resumed-vm')

  // A daemon restart: a new manager over the same root finds the VM and its disk.
  await manager.suspend(held.environment.id)
  await manager.stopAll()
  manager = await openMicrosandbox(installedMicrosandbox(root)!, managerOptions)
  await manager.prepare()
  assert.equal(await marker(), 'on-disk\nfirst')
  assert.equal(await manager.collectSessionDisks(), 0)
  step('contents-survive-a-daemon-restart')

  // A changed mount list replaces the VM; the disk is named by the session and stays.
  const extra = join(root, 'extra')
  await mkdir(extra)
  await writeFile(join(extra, 'seen'), 'operator-mount\n')
  held = session(LEAF, true, [{ source: extra, target: '/mnt/extra' }])
  assert.equal(await guest(held, 'cat /mnt/extra/seen'), 'operator-mount')
  assert.equal(await marker(), 'on-disk\nfirst')
  step('contents-survive-a-replaced-vm')

  await manager.suspend(held.environment.id, { drain: true })
  await manager.discard(held.environment.id)
  assert.equal((await sessionVolumes()).length, 1, 'removing the VM must keep the session disk')
  assert.equal(await marker(), 'on-disk\nfirst')
  step('contents-survive-a-removed-vm')

  summary.diskAllocatedMiB = Math.round(
    (statSync(join(root, 'microsandbox', 'volumes', (await sessionVolumes())[0]!, 'disk.raw')).blocks * 512) / 2 ** 20
  )
  const [diskWrite, diskRead] = await smallFiles(held, join(held.sessionDir, 'workspace', 'bench'))
  summary.diskSmallFilesWriteMs = diskWrite
  summary.diskSmallFilesReadMs = diskRead

  // A session from before the change: host workspace, no record, the whole directory mounted from this host.
  const old = session(OLD, false)
  assert.equal(old.environment.sessionDisk, undefined)
  assert.doesNotMatch(await guest(old, 'findmnt -n -o FSTYPE --target "$PWD/workspace"'), /ext4/)
  await guest(old, 'echo host-visible > workspace/marker')
  assert.equal(readFileSync(join(old.sessionDir, 'workspace', 'marker'), 'utf8').trim(), 'host-visible')
  assert.equal((await sessionVolumes()).length, 1, 'an existing session must get no disk')
  const [mountedWrite, mountedRead] = await smallFiles(old, join(old.sessionDir, 'workspace', 'bench'))
  summary.mountedSmallFilesWriteMs = mountedWrite
  summary.mountedSmallFilesReadMs = mountedRead
  step('an-existing-session-stays-a-mounted-host-directory', summary)
  await manager.suspend(old.environment.id, { drain: true })
  await manager.discard(old.environment.id)

  // The sweep keeps a disk whose directory stands, and collects it once the directory is gone.
  await manager.suspend(held.environment.id, { drain: true })
  await manager.stopAll()
  manager = await openMicrosandbox(installedMicrosandbox(root)!, managerOptions)
  assert.equal(await manager.collectSessionDisks(), 0)
  assert.equal((await sessionVolumes()).length, 1)
  await rm(held.sessionDir, { recursive: true })
  assert.equal(await manager.collectSessionDisks(), 1)
  assert.deepEqual(await sessionVolumes(), [])
  step('the-sweep-collects-a-disk-only-after-its-directory-is-gone')

  // The same session name again starts from an empty disk, and its removal takes the disk with it.
  await manager.discard(held.environment.id)
  await manager.prepare()
  held = session(LEAF, true)
  assert.equal(await guest(held, 'ls -A . | sort | tr "\\n" " "'), 'files home')
  assert.equal((await sessionVolumes()).length, 1)
  await manager.discardSessionDisk(held.environment.id)
  assert.deepEqual(await sessionVolumes(), [])
  assert.ok(!(await manager.environmentIds()).includes(held.environment.id), 'the VM must go with its disk')
  step('a-recreated-session-starts-empty-and-its-removal-takes-the-disk')

  passed = true
} finally {
  for (const leaf of [LEAF, OLD]) {
    await manager.discardSessionDisk(`smoke/${leaf}`).catch((error: unknown) => console.error(error))
  }
  await manager.stopAll().catch((error: unknown) => console.error(error))
  await Promise.all(servers.map((server) => new Promise<void>((done) => server.close(() => done()))))
  if (passed) await rm(root, { recursive: true, force: true })
  else console.error(`Inspection files retained at ${root}`)
}
console.log(JSON.stringify({ summary }))
process.exit(passed ? 0 : 1)
