import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { z } from 'zod'
import { AgentSpec as AgentSpecSchema, type AgentSpec } from '@agentconnect.md/protocol'
import {
  agentMoveStages,
  agentRemovalTombstones,
  applySpecFields,
  clearAgentMoveStage,
  clearAgentRemoval,
  commitAgentMove,
  markAgentRemoval,
  readAgentMoveStage,
  stageAgentMove
} from '../src/agents/write-agent.js'
import { AgentSchema } from '../src/agents/agent-schema.js'

/** Applies a spec onto an agent that already exists, as the registry does. */
const apply = (raw: Record<string, unknown>, spec: AgentSpec): void =>
  applySpecFields(raw, spec, { agentId: 'bot-a', agentDir: '/agents/bot-a', creating: false })

// The wire (pre-parse) shape: a CP spec leaves defaulted fields absent, and so do these fixtures.
const baseSpec = (over: Partial<z.input<typeof AgentSpecSchema>> = {}): AgentSpec =>
  ({
    name: 'bot-a',
    runtime: 'claude',
    env: {},
    ...over
  }) as AgentSpec

describe('durable agent removal tombstones', () => {
  it('hashes arbitrary CP ids instead of using them as filesystem paths', () => {
    const parent = mkdtempSync(join(tmpdir(), 'ac-remove-marker-'))
    const agentsDir = join(parent, 'agents')
    const outside = join(parent, 'outside')
    mkdirSync(agentsDir, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'sentinel'), 'keep')
    const hostileId = '../../outside'

    markAgentRemoval(agentsDir, hostileId)
    expect(agentRemovalTombstones(agentsDir)).toEqual(new Set([hostileId]))
    expect(readdirSync(join(agentsDir, '.removed'))).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)])

    clearAgentRemoval(agentsDir, hostileId)
    expect(agentRemovalTombstones(agentsDir)).toEqual(new Set())
    expect(readFileSync(join(outside, 'sentinel'), 'utf8')).toBe('keep')
  })

  it('mirrors the marker into daemon-root obligations and clears both stores', () => {
    const parent = mkdtempSync(join(tmpdir(), 'ac-remove-marker-'))
    const agentsDir = join(parent, 'agents')
    const obligationDir = join(parent, 'state', 'agent-removals')
    mkdirSync(agentsDir, { recursive: true })

    markAgentRemoval(agentsDir, 'bot-a', obligationDir)
    expect(agentRemovalTombstones(agentsDir, obligationDir)).toEqual(new Set(['bot-a']))
    expect(readdirSync(join(agentsDir, '.removed'))).toHaveLength(1)
    expect(readdirSync(obligationDir)).toHaveLength(1)

    clearAgentRemoval(agentsDir, 'bot-a', obligationDir)
    expect(agentRemovalTombstones(agentsDir, obligationDir)).toEqual(new Set())
    expect(readdirSync(join(agentsDir, '.removed'))).toEqual([])
    expect(readdirSync(obligationDir)).toEqual([])
  })

  it('fails startup when a marker store root is replaced by a symlink', () => {
    const parent = mkdtempSync(join(tmpdir(), 'ac-remove-marker-'))
    const agentsDir = join(parent, 'agents')
    const obligationDir = join(parent, 'state', 'agent-removals')
    mkdirSync(agentsDir, { recursive: true })
    markAgentRemoval(agentsDir, 'bot-a', obligationDir)

    const localStore = join(agentsDir, '.removed')
    const redirected = join(parent, 'redirected-markers')
    mkdirSync(redirected)
    rmSync(localStore, { recursive: true })
    symlinkSync(redirected, localStore, 'dir')

    expect(() => agentRemovalTombstones(agentsDir, obligationDir)).toThrow(
      'cannot enumerate durable agent removal tombstones'
    )
  })
})

describe('agent move stages', () => {
  it('go from staging to committed, and a newer move starts over', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ac-move-stage-'))
    const first = '77777777-7777-4777-8777-777777777777'
    const second = '88888888-8888-4888-8888-888888888888'

    stageAgentMove(dir, 'bot-a', first, true)
    expect(readAgentMoveStage(dir, 'bot-a')).toEqual({ moveId: first, state: 'staging', requireEmptyWorkspace: true })
    commitAgentMove(dir, 'bot-a', first)
    expect(agentMoveStages(dir)).toEqual(new Map([['bot-a', { moveId: first, state: 'committed' }]]))
    stageAgentMove(dir, 'bot-a', second)
    expect(readAgentMoveStage(dir, 'bot-a')).toEqual({ moveId: second, state: 'staging' })
    expect(() => commitAgentMove(dir, 'bot-a', first)).toThrow('staging fence changed')
    clearAgentMoveStage(dir, 'bot-a')
    expect(readAgentMoveStage(dir, 'bot-a')).toBeUndefined()
  })
})

describe('applySpecFields', () => {
  it('clears a model Decision on null while an older omitted field retains it', () => {
    const modelSelection = {
      decisionId: '33333333-3333-4333-8333-333333333333',
      rules: [{ when: { type: 'boolean', values: [true] }, runtime: 'claude', model: 'model-capable' }]
    }
    const raw: Record<string, unknown> = { id: 'bot-a', name: 'bot-a', runtime: 'claude', modelSelection }
    apply(raw, baseSpec())
    expect(raw.modelSelection).toEqual(modelSelection)
    apply(raw, baseSpec({ modelSelection: null }))
    expect(raw).not.toHaveProperty('modelSelection')
  })
  it('keeps the repository selector, leaves it on omission, and clears it on null', () => {
    const repositorySelector = { providerId: 'typesafe', model: 'jev-latest' }
    const raw: Record<string, unknown> = { id: 'bot-a', name: 'bot-a', runtime: 'claude' }
    apply(raw, baseSpec({ repositorySelector }))
    expect(raw.repositorySelector).toEqual(repositorySelector)
    expect(
      AgentSchema.parse({ ...raw, workspace: { mode: 'from-scratch', path: '/agents/bot-a/workspace' } })
        .repositorySelector
    ).toEqual(repositorySelector)
    apply(raw, baseSpec())
    expect(raw.repositorySelector).toEqual(repositorySelector)
    apply(raw, baseSpec({ repositorySelector: null }))
    expect(raw).not.toHaveProperty('repositorySelector')
  })
  it('stores assistant mode, leaves it on omission, and clears it on null', () => {
    const assistantMode = { enabled: true, limits: { permissionWaitHours: 24 } }
    const raw: Record<string, unknown> = { id: 'bot-a', name: 'bot-a', runtime: 'claude' }
    apply(raw, baseSpec({ assistantMode }))
    expect(raw.assistantMode).toEqual(assistantMode)
    expect(
      AgentSchema.parse({ ...raw, workspace: { mode: 'from-scratch', path: '/agents/bot-a/workspace' } }).assistantMode
    ).toEqual(assistantMode)
    apply(raw, baseSpec())
    expect(raw.assistantMode).toEqual(assistantMode)
    apply(raw, baseSpec({ assistantMode: null }))
    expect(raw).not.toHaveProperty('assistantMode')
  })
  it('stores computer use, leaves it on omission, and clears it on null', () => {
    const computerUse = { enabled: true, computers: ['00000000-0000-4000-8000-000000000001'] }
    const raw: Record<string, unknown> = { id: 'bot-a', name: 'bot-a', runtime: 'claude' }
    apply(raw, baseSpec({ computerUse }))
    expect(
      AgentSchema.parse({ ...raw, workspace: { mode: 'from-scratch', path: '/agents/bot-a/workspace' } }).computerUse
    ).toEqual(computerUse)
    apply(raw, baseSpec())
    expect(raw.computerUse).toEqual(computerUse)
    apply(raw, baseSpec({ computerUse: null }))
    expect(raw).not.toHaveProperty('computerUse')
  })
  it("stores the agent's own commit identity, and clears it when the spec omits it (back on the built-in App)", () => {
    const gitCommitIdentity = {
      name: 'ops-agent-example[bot]',
      email: '5150+ops-agent-example[bot]@users.noreply.github.com'
    }
    const raw: Record<string, unknown> = { id: 'bot-a', name: 'bot-a', runtime: 'claude' }
    apply(raw, baseSpec({ gitCommitIdentity }))
    expect(
      AgentSchema.parse({ ...raw, workspace: { mode: 'from-scratch', path: '/agents/bot-a/workspace' } })
        .gitCommitIdentity
    ).toEqual(gitCommitIdentity)
    apply(raw, baseSpec())
    expect(raw).not.toHaveProperty('gitCommitIdentity')
  })

  it('merges displayName from the CP spec', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      displayName: 'Old Bot',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ displayName: 'Support Bot' }))

    expect(raw.displayName).toBe('Support Bot')
    expect(raw.origin).toBe('cp')
  })

  it('leaves the stored displayName alone when the spec omits it', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      displayName: 'Hand-authored Bot',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec())

    expect(raw.displayName).toBe('Hand-authored Bot')
  })

  it('clears displayName when the CP spec sends null', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      displayName: 'Support Bot',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ displayName: null }))

    expect(raw).not.toHaveProperty('displayName')
  })

  it('merges description from the CP spec', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      description: 'Old prompt',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ description: 'You deploy things.' }))

    expect(raw.description).toBe('You deploy things.')
  })

  it('leaves the stored description alone when the spec omits it', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      description: 'Hand-authored prompt',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec())

    expect(raw.description).toBe('Hand-authored prompt')
  })

  it('clears description when the CP spec sends "" (cleared to empty text)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      description: 'Old prompt',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ description: '' }))

    expect(raw).not.toHaveProperty('description')
  })

  it('switches the runtime when the CP spec changes it (regression: #370)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ runtime: 'codex' }))

    expect(raw.runtime).toBe('codex')
  })

  it('leaves the stored runtime alone when the spec omits it', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'codex',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ runtime: undefined }))

    expect(raw.runtime).toBe('codex')
  })

  it('folds a pause change into raw.pause (#288)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ pause: true }))

    expect(raw.pause).toBe(true)
  })

  it('leaves a stored pause untouched when the spec omits it (#288)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      pause: true,
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    // Spec has no pause key ⇒ a hand-edited pause must survive a CP upsert.
    apply(raw, baseSpec({ pause: undefined }))

    expect(raw.pause).toBe(true)
  })

  it('folds an introduceOnJoin change into raw.introduceOnJoin (#536)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ introduceOnJoin: true }))

    expect(raw.introduceOnJoin).toBe(true)
  })

  it('leaves a stored introduceOnJoin untouched when the spec omits it (#536)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      introduceOnJoin: true,
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ introduceOnJoin: undefined }))

    expect(raw.introduceOnJoin).toBe(true)
  })

  it('writes no knowledge switch an older Control Plane still sends, and loads an agent that holds one', () => {
    const seeded = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    const raw: Record<string, unknown> = structuredClone(seeded)
    apply(raw, baseSpec({ autoPublishKnowledge: true }))
    expect(raw).not.toHaveProperty('autoPublishKnowledge')
    expect(AgentSchema.parse({ ...seeded, autoPublishKnowledge: true })).not.toHaveProperty('autoPublishKnowledge')
  })

  it('folds the builtin preset marker into raw.builtin', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ builtin: true }))

    expect(raw.builtin).toBe(true)
  })

  it('leaves a stored builtin marker untouched when the spec omits it (older CP)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      builtin: true,
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ builtin: undefined }))

    expect(raw.builtin).toBe(true)
  })

  it('folds a model change into runtimeOverrides.model', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ model: 'opus' }))

    expect((raw.runtimeOverrides as { model?: string }).model).toBe('opus')
  })

  it('folds spec.secrets (Record) into runtimeOverrides.secrets (array), like env', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ env: { PUBLIC_URL: 'https://x' }, secrets: { API_KEY: 'sk-1', DB_PASSWORD: 'p@ss' } }))

    const ro = raw.runtimeOverrides as { env?: unknown; secrets?: unknown }
    expect(ro.env).toEqual([{ name: 'PUBLIC_URL', value: 'https://x' }])
    expect(ro.secrets).toEqual([
      { name: 'API_KEY', value: 'sk-1' },
      { name: 'DB_PASSWORD', value: 'p@ss' }
    ])
  })

  it('clears a stale runtimeOverrides.model when the spec sends model: null (runtime switch → default)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      // The previous runtime's model, left over.
      runtimeOverrides: { model: 'opus', env: [{ name: 'FOO', value: 'bar' }] },
      reasoningEffort: 'high',
      permissionMode: 'plan',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    // Switch runtime with model/effort/permissionMode reset to default (null ⇒ clear).
    // env still rides in the same runtimeOverrides bag (always shipped) and must survive.
    apply(
      raw,
      baseSpec({
        runtime: 'codex',
        model: null,
        reasoningEffort: null,
        permissionMode: null,
        env: { FOO: 'bar' }
      })
    )

    expect(raw.runtime).toBe('codex')
    // The stale model override is gone; env in the same bag survives.
    expect((raw.runtimeOverrides as { model?: string }).model).toBeUndefined()
    expect((raw.runtimeOverrides as { env?: unknown }).env).toEqual([{ name: 'FOO', value: 'bar' }])
    expect(raw.reasoningEffort).toBeUndefined()
    expect(raw.permissionMode).toBeUndefined()
  })

  it('writes what people can do in chat, and an agent.json without it reads as only talking', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      allowRuntimeChangesInChat: true,
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    // The retired boolean grants nothing.
    expect(AgentSchema.parse(raw).chatActions).toBe('talk')

    apply(raw, baseSpec({ chatActions: 'approve' }))
    expect(AgentSchema.parse(raw).chatActions).toBe('approve')

    // Absent leaves the written level alone.
    apply(raw, baseSpec({ chatActions: undefined }))
    expect(raw.chatActions).toBe('approve')
  })

  it('persists who the agent answers in chat, and reads an agent.json without it as everyone', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    expect(AgentSchema.parse(raw).chatAccess).toBe('conversation')
    apply(raw, baseSpec({ chatAccess: 'restricted' }))
    expect(AgentSchema.parse(raw).chatAccess).toBe('restricted')
    // Absent leaves the written setting alone.
    apply(raw, baseSpec({ chatAccess: undefined }))
    expect(raw.chatAccess).toBe('restricted')
  })

  it('leaves runtimeOverrides.model alone when the spec omits model (absent ≠ clear)', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      runtimeOverrides: { model: 'opus' },
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    // model undefined (key absent) ⇒ hand-authored override survives a partial upsert.
    apply(raw, baseSpec({ model: undefined, env: undefined }))

    expect((raw.runtimeOverrides as { model?: string }).model).toBe('opus')
  })

  it('preserves the relative workspace.path on update', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ runtime: 'codex' }))

    expect((raw.workspace as { path?: string }).path).toBe('./workspace')
  })

  it('persists explicit-repo GitHub credentials for a scratch workspace', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(raw, baseSpec({ workspace: { mode: 'scratch', gitCredential: 'github-app' } }))

    expect(raw.workspace).toMatchObject({
      mode: 'from-scratch',
      path: './workspace',
      gitCredential: 'github-app'
    })
  })

  it('mirrors the CP additional-repository allowlist, including its removal', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    const additionalRepos = [{ repoFullName: 'example-co/shared-library', repoId: '815' }]

    apply(raw, baseSpec({ workspace: { mode: 'scratch', additionalRepos } }))
    expect(raw.workspace).toMatchObject({ additionalRepos })

    apply(raw, baseSpec({ workspace: { mode: 'scratch', additionalRepos: [] } }))
    expect(raw.workspace).toMatchObject({ additionalRepos: [] })
  })

  it('mirrors the CP installation grants beside the allowlist, including their removal', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    const additionalInstallations = [
      { provider: 'github', accountLogin: 'example-org', access: 'read', materialize: 'on-demand' } as const
    ]

    apply(raw, baseSpec({ workspace: { mode: 'scratch', additionalInstallations } }))
    // A grant is never expanded into repository rows.
    expect(raw.workspace).toMatchObject({ additionalInstallations })
    expect(raw.workspace).not.toHaveProperty('additionalRepos.0')

    apply(raw, baseSpec({ workspace: { mode: 'scratch', additionalInstallations: [] } }))
    expect(raw.workspace).toMatchObject({ additionalInstallations: [] })
  })

  it('persists and normalizes a GitHub working subdirectory', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'git-repo', path: './workspace', agentDir: 'old/path' }
    }

    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'github',
          gitRepo: 'https://github.com/acme/repo',
          branch: 'main',
          agentDir: './services/api'
        }
      })
    )

    expect((raw.workspace as { agentDir?: string }).agentDir).toBe('services/api')
  })

  it('sanitizes legacy clone credentials and refuses unsafe replicated transports', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'git-repo', path: './workspace' }
    }

    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'github',
          gitRepo: 'https://legacy-user:legacy-token@example.com/repo?token=query-secret',
          branch: 'main'
        }
      })
    )
    expect((raw.workspace as { gitRepo: string }).gitRepo).toBe('https://example.com/repo')

    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'github',
          gitRepo: 'https://legacy-user:legacy-token@other-host.example/acme/repo?token=query-secret',
          branch: 'main',
          gitCredential: 'github-app'
        }
      })
    )
    expect((raw.workspace as { gitRepo: string }).gitRepo).toBe('https://github.com/acme/repo')

    expect(() =>
      apply(raw, baseSpec({ workspace: { mode: 'github', gitRepo: 'file:///tmp/repo', branch: 'main' } }))
    ).toThrow('git clone url must use https or ssh')
  })

  it('clears a stale working subdirectory for repo-root and scratch specs', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'git-repo', path: './workspace', agentDir: 'old/path' }
    }

    apply(raw, baseSpec({ workspace: { mode: 'github', gitRepo: 'https://github.com/acme/repo', branch: 'main' } }))
    expect(raw.workspace).not.toHaveProperty('agentDir')

    ;(raw.workspace as Record<string, unknown>).agentDir = 'stale/path'
    apply(raw, baseSpec({ workspace: { mode: 'scratch' } }))
    expect(raw.workspace).not.toHaveProperty('agentDir')
  })

  it('keeps a historical invalid working subdirectory during replication', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'git-repo', path: './workspace' }
    }

    apply(
      raw,
      baseSpec({
        workspace: { mode: 'github', gitRepo: 'https://github.com/acme/repo', branch: 'main', agentDir: '../legacy' }
      })
    )

    expect((raw.workspace as { agentDir?: string }).agentDir).toBe('../legacy')
  })

  // The host-neutral arm (git-workspace-model.md §3) is a near-identity map onto the daemon's own
  // (git-repo, gitCredential) pair: `mode` says there is a repository, `credential` says who vouches.
  it('maps a github-credentialed git workspace onto the App marker and canonical address', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'git',
          gitRepo: 'https://legacy-user:legacy-token@other-host.example/acme/repo?token=query-secret',
          branch: 'main',
          credential: { provider: 'github' }
        }
      })
    )

    expect(raw.workspace).toMatchObject({
      mode: 'git-repo',
      gitRepo: 'https://github.com/acme/repo',
      gitBranch: 'main',
      gitCredential: 'github-app'
    })
    expect(raw.workspace).not.toHaveProperty('gitlabProjectId')
  })

  it('maps a gitlab-credentialed git workspace onto the marker plus the rename-stable project id', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'git',
          gitRepo: 'https://gitlab.example.test/gitlab/example-group/example-project.git',
          branch: 'main',
          agentDir: './services/api',
          credential: { provider: 'gitlab', projectId: '123' }
        }
      })
    )

    expect(raw.workspace).toMatchObject({
      mode: 'git-repo',
      gitRepo: 'https://gitlab.example.test/gitlab/example-group/example-project.git',
      agentDir: 'services/api',
      gitCredential: 'gitlab',
      gitlabProjectId: '123'
    })
  })

  it('replicates an anonymous git workspace with no credential marker, still sanitizing url secrets', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }

    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'git',
          gitRepo: 'https://legacy-user:legacy-token@git.example.test/team/repo.git?token=query-secret',
          branch: 'main'
        }
      })
    )

    // Anonymous never re-badges onto the GitHub canonicalizer: the foreign host survives verbatim.
    expect(raw.workspace).toMatchObject({
      mode: 'git-repo',
      gitRepo: 'https://git.example.test/team/repo.git'
    })
    expect(raw.workspace).not.toHaveProperty('gitCredential')
    expect(raw.workspace).not.toHaveProperty('gitlabProjectId')
  })

  it('clears both credential markers when a credentialed git workspace becomes anonymous', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    const gitRepo = 'https://gitlab.example.test/gitlab/example-group/example-project.git'

    apply(
      raw,
      baseSpec({
        workspace: { mode: 'git', gitRepo, branch: 'main', credential: { provider: 'gitlab', projectId: '123' } }
      })
    )
    expect(raw.workspace).toMatchObject({ gitCredential: 'gitlab', gitlabProjectId: '123' })

    apply(raw, baseSpec({ workspace: { mode: 'git', gitRepo, branch: 'main' } }))
    expect(raw.workspace).not.toHaveProperty('gitCredential')
    expect(raw.workspace).not.toHaveProperty('gitlabProjectId')
  })

  it('maps an Azure DevOps workspace onto its marker, surrogate id and routing, keeps its rows’ routing, and clears them when it becomes anonymous', () => {
    const raw: Record<string, unknown> = {
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: './workspace' }
    }
    const routing = {
      organization: 'example-org',
      projectId: '00000000-0000-4000-8000-000000000001',
      repositoryId: '00000000-0000-4000-8000-000000000011'
    }
    const second = { ...routing, repositoryId: '00000000-0000-4000-8000-000000000012' }
    apply(
      raw,
      baseSpec({
        workspace: {
          mode: 'git',
          gitRepo: 'https://example-org@dev.azure.com/example-org/Example%20Project/_git/Example%20Repo',
          branch: 'main',
          credential: { provider: 'azure-devops', repoId: '42', connectionId: 'connection-1', azureDevOps: routing },
          additionalRepos: [
            {
              repoFullName: 'example-org/Example Project/Second Repo',
              repoId: '43',
              provider: 'azure-devops',
              azureDevOps: second
            }
          ]
        }
      })
    )
    expect(raw.workspace).toMatchObject({
      mode: 'git-repo',
      gitRepo: 'https://dev.azure.com/example-org/Example%20Project/_git/Example%20Repo',
      gitCredential: 'azure-devops',
      azureDevOpsRepoId: '42',
      azureDevOps: routing
    })
    const written = raw
    const parsed = AgentSchema.parse({
      ...written,
      workspace: { ...(written.workspace as Record<string, unknown>), path: '/agents/bot-a/workspace' }
    })
    expect(parsed.workspace.azureDevOps).toEqual(routing)
    expect(parsed.workspace.additionalRepos[0]?.azureDevOps).toEqual(second)

    const gitRepo = 'https://dev.azure.com/example-org/Example%20Project/_git/Example%20Repo'
    apply(raw, baseSpec({ workspace: { mode: 'git', gitRepo, branch: 'main' } }))
    for (const key of ['gitCredential', 'azureDevOpsRepoId', 'azureDevOps']) {
      expect(raw.workspace).not.toHaveProperty(key)
    }
  })
})

describe('applySpecFields hookRoutings (code-host-decisions.md §3.2)', () => {
  const routing = {
    routingId: '11111111-1111-4111-8111-111111111111',
    provider: 'github',
    repoId: '123',
    repoFullName: 'example-org/example-repo',
    family: 'issues',
    config: {
      enabled: true,
      decisionId: '22222222-2222-4222-8222-222222222222',
      rules: [],
      otherwise: { type: 'default_agent' }
    },
    definition: {
      id: '22222222-2222-4222-8222-222222222222',
      orgId: 'org-1',
      name: 'Triage',
      providerId: 'typesafe',
      model: 'jev-1.13.0',
      question: { type: 'boolean', instructions: 'Bug?', criteria: { true: 'Yes', false: 'No' } }
    },
    members: []
  }
  const parsed = (spec: Record<string, unknown>) => AgentSpecSchema.parse({ name: 'a', ...spec })

  it('writes shipped routings, keeps them when absent, and clears them on []', () => {
    const raw: Record<string, unknown> = {}
    apply(raw, parsed({ hookRoutings: [routing] }))
    expect(raw.hookRoutings).toEqual([routing])
    apply(raw, parsed({}))
    expect(raw.hookRoutings).toEqual([routing])
    apply(raw, parsed({ hookRoutings: [] }))
    expect(raw.hookRoutings).toEqual([])
  })
})
