import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { skillLedgerLocation, treeDigest } from '../src/skills/skill-install-ledger.js'
import { legacySandboxSkillLedger } from '../src/skills/sandbox-skill-ledger.js'
import { microsandboxSkillTarget } from '../src/microsandbox/shim.js'
import { writeSessionDiskRecord } from '../src/workspace/session-layout.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

it('retains skill authority across VM replacement but revokes it when storage is replaced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-identity-'))
  roots.push(root)
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const session = { request: async () => undefined, hasCapability: () => true }
  const first = await microsandboxSkillTarget(session, cwd)
  // A replaced VM binds a new session over the same bind-mounted storage.
  const replacement = { ...session }
  expect((await microsandboxSkillTarget(replacement, cwd)).workspaceIncarnation).toBe(first.workspaceIncarnation)
  await rename(cwd, join(root, 'retired'))
  await mkdir(cwd)
  expect((await microsandboxSkillTarget(replacement, cwd)).workspaceIncarnation).not.toBe(first.workspaceIncarnation)
})

it('keys a disk-held workspace, which this host cannot see, on its session disk record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-disk-'))
  roots.push(root)
  const sessionDir = join(root, 'sessions', `session-${'a'.repeat(24)}`)
  await mkdir(sessionDir, { recursive: true })
  writeSessionDiskRecord(sessionDir, 1024)
  const cwd = join(sessionDir, 'workspace')
  const session = { request: async () => undefined, hasCapability: () => true }
  const first = await microsandboxSkillTarget(session, cwd)
  // A replaced VM attaches the same disk, whose record is untouched.
  expect((await microsandboxSkillTarget({ ...session }, cwd)).workspaceIncarnation).toBe(first.workspaceIncarnation)
  expect((await microsandboxSkillTarget(session, join(sessionDir, 'repos', 'o', 'r'))).workspaceIncarnation).not.toBe(
    first.workspaceIncarnation
  )
  // The session directory made again gets a new record and a new disk.
  await rename(sessionDir, join(root, 'retired'))
  await mkdir(sessionDir)
  writeSessionDiskRecord(sessionDir, 1024)
  expect((await microsandboxSkillTarget(session, cwd)).workspaceIncarnation).not.toBe(first.workspaceIncarnation)
})

it('keys a workspace on its path and inode, not the device number a reboot can renumber', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-device-'))
  roots.push(root)
  const stat = await lstat(root, { bigint: true })
  const path = await realpath(root)
  const key = (identity: string[]) => `workspace:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
  const session = { request: async () => undefined, hasCapability: () => true }
  expect(await microsandboxSkillTarget(session, root)).toMatchObject({
    workspaceIncarnation: key([path, String(stat.ino)]),
    // The key a ledger was kept under before, which the daemon adopts when the new one has none.
    deviceIncarnation: key([path, String(stat.dev), String(stat.ino)])
  })
})

it('keeps a local VM on daemon acquisition even when its shim holds every capability', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-git-'))
  roots.push(root)
  const session = { request: async () => undefined, hasCapability: () => true }
  expect((await microsandboxSkillTarget(session, root)).client.gitInPod).toBe(false)
})

it('adopts only a ready daemon-owned receipt for the same workspace and agent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-ledger-'))
  roots.push(root)
  const cwd = join(root, 'workspace'),
    state = join(root, 'state')
  await mkdir(cwd)
  expect(await legacySandboxSkillLedger('agent', cwd, state)).toBeUndefined()
  const location = await skillLedgerLocation(cwd, state)
  const info = await lstat(cwd, { bigint: true })
  const files = [{ path: 'SKILL.md', mode: 0o600, size: 1, sha256: 'a'.repeat(64) }]
  const ledger = {
    version: 3,
    phase: 'ready',
    workspaceRealpath: location.workspaceRealpath,
    workspaceIdentity: location.workspaceIdentity,
    agentId: 'agent',
    runtime: 'codex',
    cliVersion: '1.5.21',
    gitResolutions: [],
    owned: [
      {
        relativeRoot: '.agents/skills/fixture',
        sourceKey: 'managed:fixture',
        treeDigest: treeDigest(files),
        files,
        identity: { dev: String(info.dev), ino: String(info.ino) }
      }
    ]
  }
  await writeFile(location.file, JSON.stringify(ledger), { mode: 0o600 })
  expect((await legacySandboxSkillLedger('agent', cwd, state))?.roots[0]).toMatchObject({
    path: '.agents/skills/fixture',
    files,
    digest: treeDigest(files)
  })
  await expect(legacySandboxSkillLedger('another-agent', cwd, state)).rejects.toThrow('another agent')
  await writeFile(location.file, JSON.stringify({ ...ledger, workspaceIdentity: { dev: '0', ino: '0' } }))
  await expect(legacySandboxSkillLedger('agent', cwd, state)).rejects.toThrow()
})

it('recovers an interrupted host publication before transferring its receipts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-ledger-'))
  roots.push(root)
  const cwd = join(root, 'workspace'),
    state = join(root, 'state')
  await mkdir(cwd)
  const location = await skillLedgerLocation(cwd, state)
  await writeFile(
    location.file,
    JSON.stringify({
      version: 3,
      phase: 'applying',
      workspaceRealpath: location.workspaceRealpath,
      workspaceIdentity: location.workspaceIdentity,
      agentId: 'agent',
      runtime: 'codex',
      cliVersion: '1.5.21',
      priorGitResolutions: [],
      prior: [],
      pending: [],
      operations: []
    }),
    { mode: 0o600 }
  )
  expect(await legacySandboxSkillLedger('agent', cwd, state)).toEqual({ roots: [], gitResolutions: [] })
})
