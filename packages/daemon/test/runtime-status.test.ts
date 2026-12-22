import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Daemon } from '../src/daemon.js'
import { runtimeReadiness, writeRuntimeStatus } from '../src/runtimes/runtime-status.js'

it('counts a runtime ready only once a probe answered and nothing is reported missing', () => {
  expect(runtimeReadiness({ acpProtocolVersion: 1 })).toBe('ready')
  expect(runtimeReadiness({})).toBe('unconfirmed')
  expect(runtimeReadiness({ acpProtocolVersion: 1, authRequired: true })).toBe('login-required')
  expect(runtimeReadiness({ unavailableReason: 'host-binary-missing', authRequired: true })).toBe('not-installed')
})

it('writes the reported runtimes under the root without aliases', () => {
  const root = mkdtempSync(join(tmpdir(), 'ac-runtime-status-'))
  const profile = { version: '1', models: [], acpSupport: 'full' as const, toolCalling: true, acpProtocolVersion: 1 }
  writeRuntimeStatus(root, [
    { ...profile, runtime: 'claude-acp' },
    { ...profile, runtime: 'claude', aliasOf: 'claude-acp' }
  ])
  expect(JSON.parse(readFileSync(join(root, 'runtime-status.json'), 'utf8'))).toEqual({
    pid: process.pid,
    runtimes: [{ id: 'claude-acp', state: 'ready' }]
  })
})

it('writes the file from the facts report even with no Control Plane client', () => {
  const root = mkdtempSync(join(tmpdir(), 'ac-runtime-status-'))
  const daemon = new Daemon({ root }) as any
  daemon.root = root
  daemon.runtimeFactsHost().emitDaemonRuntimes([{ runtime: 'claude-acp', authRequired: true }], [])
  expect(JSON.parse(readFileSync(join(root, 'runtime-status.json'), 'utf8')).runtimes).toEqual([
    { id: 'claude-acp', state: 'login-required' }
  ])
})
