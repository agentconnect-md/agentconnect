// Where the session that answers in a call runs, and which models may answer in it without their name said (google-meeting-service.md §8.5).
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { judgesUnnamed } from '../src/meetings/call-models.js'
import { CallPlaceError, makePodCallCwd } from '../src/meetings/call-place.js'
import { localWorkspaceFs } from '../src/workspace/workspace-fs.js'

describe('answering in a call', () => {
  it('lets only a measured model answer without its name, however its runtime spells it', () => {
    for (const model of [
      'claude-opus-5-6',
      'claude-opus-5-6[1m]',
      'claude-sonnet-5-6-20261201',
      'anthropic/claude-opus-5.6',
      'gpt-6.3-astra',
      'gpt-6.3-astra[medium]'
    ])
      expect([model, judgesUnnamed(model)]).toEqual([model, true])
    for (const model of [
      'claude-fable-5-2',
      'claude-haiku-5-5',
      'claude-opus-5-5',
      'gpt-6.3-astra-mini',
      'default',
      '',
      null,
      undefined
    ])
      expect([model, judgesUnnamed(model)]).toEqual([model, false])
  })
})

describe("a pool pod's empty directory", () => {
  const KEY = 'webchat:conversation:call'
  it('is made anew beside a home of its own, and refuses when it cannot be', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-call-pod-'))
    const cwd = await makePodCallCwd(localWorkspaceFs, root, KEY, 'dsh-acp')
    writeFileSync(join(cwd, 'left.txt'), 'from an earlier launch')
    expect(await makePodCallCwd(localWorkspaceFs, root, KEY, 'dsh-acp')).toBe(cwd)
    expect(readdirSync(cwd)).toEqual([])
    expect(readdirSync(join(cwd, '..', 'home'))).toEqual(['.dsh'])
    const blocked = mkdtempSync(join(tmpdir(), 'ac-call-pod-'))
    writeFileSync(join(blocked, 'calls'), 'in the way')
    await expect(makePodCallCwd(localWorkspaceFs, blocked, KEY, 'codex-acp')).rejects.toBeInstanceOf(CallPlaceError)
  })
})
