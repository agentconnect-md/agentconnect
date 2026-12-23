// The lock on a meeting's session (google-meeting-service.md §8.5): its options and the adapter versions it opens on.
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CallLockError,
  CODEX_LOCKED_FEATURES,
  LOCK_VERSIONS,
  codexConfigWithCallLock,
  judgesUnnamed,
  lockedRuntimeOf,
  lockRefusal
} from '../src/meetings/call-lock.js'
import { makePodCallCwd } from '../src/meetings/call-place.js'
import { localWorkspaceFs } from '../src/workspace/workspace-fs.js'

describe('the lock', () => {
  it('covers Claude Code and Codex, and no other runtime', () => {
    expect(['claude-acp', 'claude', 'codex-acp', 'codex', 'opencode', undefined].map(lockedRuntimeOf)).toEqual([
      'claude',
      'claude',
      'codex',
      'codex',
      undefined,
      undefined
    ])
  })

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

  it("wins over what Codex's configuration held, and keeps the rest", () => {
    const raw = JSON.stringify({
      openai_base_url: 'https://gateway.example.test/v1',
      web_search: 'live',
      features: { shell_tool: true, other: true }
    })
    const config = JSON.parse(codexConfigWithCallLock(raw)) as Record<string, unknown>
    expect(config).toMatchObject({
      openai_base_url: 'https://gateway.example.test/v1',
      web_search: 'disabled',
      project_doc_max_bytes: 0
    })
    expect(config.features).toEqual({
      other: true,
      ...Object.fromEntries(CODEX_LOCKED_FEATURES.map((name) => [name, false]))
    })
    for (const bad of ['[]', '{', '{"features":[]}']) expect(() => codexConfigWithCallLock(bad)).toThrow()
  })

  it('opens on a checked version only', () => {
    expect(lockRefusal('claude', LOCK_VERSIONS.claude.first)).toBeUndefined()
    expect(lockRefusal('claude', '0.130.0')).toBeUndefined()
    expect(lockRefusal('claude', '0.119.1')).toContain('older than')
    expect(lockRefusal('codex', '2.17.0-agentconnect.1')).toBeUndefined()
    expect(lockRefusal('codex', '2.17.0')).toContain('older than')
    for (const version of ['2.17.0-agentconnect.2', '2.18.0'])
      expect(lockRefusal('codex', version)).toContain('newer than')
    for (const version of [undefined, '', 'latest', '2.17.0-beta.1'])
      expect(lockRefusal('codex', version)).toContain('unknown')
  })

  it('opens on the adapters the runtime image pins', () => {
    const dockerfile = readFileSync(new URL('../../../docker/runtime-sandbox.Dockerfile', import.meta.url), 'utf8')
    const pinned = (name: string) => new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(dockerfile)?.[1]
    expect(lockRefusal('claude', pinned('CLAUDE_ACP_VERSION'))).toBeUndefined()
    expect(lockRefusal('codex', pinned('CODEX_ACP_VERSION'))).toBeUndefined()
  })
})

describe("a pool pod's empty directory", () => {
  const KEY = 'webchat:conversation:call'
  it('is made anew beside a home of its own, and refuses when it cannot be', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-call-pod-'))
    const cwd = await makePodCallCwd(localWorkspaceFs, root, KEY)
    writeFileSync(join(cwd, 'left.txt'), 'from an earlier launch')
    expect(await makePodCallCwd(localWorkspaceFs, root, KEY)).toBe(cwd)
    expect(readdirSync(cwd)).toEqual([])
    for (const state of ['.claude', '.codex']) expect(existsSync(join(cwd, '..', 'home', state))).toBe(true)
    const blocked = mkdtempSync(join(tmpdir(), 'ac-call-pod-'))
    writeFileSync(join(blocked, 'calls'), 'in the way')
    await expect(makePodCallCwd(localWorkspaceFs, blocked, KEY)).rejects.toBeInstanceOf(CallLockError)
  })
})
