// The lock on a meeting's session (google-meeting-service.md §8.5): its options and the adapter versions it opens on.
import { describe, expect, it } from 'vitest'
import {
  CODEX_LOCKED_FEATURES,
  LOCK_VERSIONS,
  codexConfigWithCallLock,
  lockedRuntimeOf,
  lockRefusal
} from '../src/meetings/call-lock.js'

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
})
