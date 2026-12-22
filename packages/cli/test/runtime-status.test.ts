import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runtimeStatusLines } from '../src/runtime-status.js'

const root = (status?: unknown, lockPid: number | null = process.pid): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-cli-runtime-status-'))
  if (lockPid !== null) writeFileSync(join(dir, 'daemon.lock'), String(lockPid))
  if (status !== undefined) writeFileSync(join(dir, 'runtime-status.json'), JSON.stringify(status))
  return dir
}
const lines = (runtimes: Array<{ id: string; state: string }>, pid = process.pid): string[] =>
  runtimeStatusLines(root({ pid, runtimes }), 'agentconnect')

describe('runtimeStatusLines', () => {
  it('says a daemon with no usable runtime is not ready, with the command that fixes it', () => {
    expect(
      lines([
        { id: 'claude-acp', state: 'login-required' },
        { id: 'codex-acp', state: 'not-installed' }
      ])
    ).toEqual([
      'ready:    NO (no usable runtime, so agents on this daemon cannot answer)',
      'runtimes:',
      '  claude-acp: login required. Run `agentconnect auth --runtime claude-acp`',
      '  codex-acp: not installed on this host'
    ])
  })

  it('is ready with one usable runtime, and undecided while a check is unsettled', () => {
    const login = { id: 'a', state: 'login-required' }
    expect(lines([login, { id: 'b', state: 'ready' }])[0]).toBe('ready:    yes')
    expect(lines([login, { id: 'b', state: 'unconfirmed' }])[0]).toMatch(/not yet/)
    expect(lines([])).toEqual([expect.stringMatching(/NO/), 'runtimes: none found on this host'])
  })

  it('reports unknown for a missing file or one an earlier daemon left', () => {
    expect(runtimeStatusLines(root(), 'agentconnect')).toEqual([expect.stringMatching(/^runtimes: unknown/)])
    expect(lines([{ id: 'a', state: 'ready' }], process.pid + 1)).toEqual([expect.stringMatching(/^runtimes: unknown/)])
  })

  it('prints nothing when no daemon runs from this root', () => {
    expect(runtimeStatusLines(root({ pid: 1, runtimes: [] }, null), 'agentconnect')).toEqual([])
  })
})
