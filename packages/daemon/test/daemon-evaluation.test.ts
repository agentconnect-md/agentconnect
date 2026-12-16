import { WireError } from '@agentconnect.md/connection'
import { CpMemoryFs } from '../src/cp/memory-fs.js'
import { ManagedMemoryProvider } from '../src/memory/provider.js'
import { localMemoryHome } from '../src/memory/home.js'
import { memorySourceTurnId } from '../src/memory/source-turn.js'
import { executeTool, type SessionContext } from '../src/mcp/ops.js'
import { memoryScopeFor } from '../src/mcp/ops/memory.js'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ORGANIZATION_SUGGESTION_REVIEW_FEATURE } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { CANCEL_FORCE_MS, HEADLESS_PASS_LIMIT_MS } from '../src/daemon/constants.js'
import { MEMORY_DISTILLATION_SYSTEM_PROMPT } from '../src/memory/distill.js'
import { CLAUDE_HEADLESS_DISALLOWED_TOOLS } from '../src/runtime-defs/claude-runtime.js'
import { EvaluationEventCollector } from '../src/evaluation/index.js'
import { WAIT } from './wait-support.js'

// The outward `sessionId` a frame carries for the slot behind an ACP hop id (session-concept.md §1.1).
const outwardId = async (daemon: any, acpSessionId: string): Promise<string> => {
  const slot = await daemon.store.getSessionByAcpId(acpSessionId)
  return slot!.sessionId ?? (await daemon.store.ensureOutwardSessionId(slot!.key, slot!.agentId ?? undefined))
}

const AGENT_ID = 'evaluation-agent'

function scaffold(
  opts: { runtimeCommand?: string; runtimeArgs?: string[]; model?: string; autoAdopt?: boolean } = {}
): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-evaluation-daemon-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { test: { command: opts.runtimeCommand ?? 'node', args: opts.runtimeArgs ?? ['unused'] } }
    })
  )
  const agentDir = join(root, 'agents', AGENT_ID)
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'agent.json'),
    JSON.stringify({
      id: AGENT_ID,
      name: 'Evaluation Agent',
      status: 'active',
      runtime: 'test',
      workspace: { mode: 'from-scratch', path: join(agentDir, 'workspace') },
      integrations: [],
      output: { mode: 'medium' },
      ...(opts.autoAdopt !== undefined
        ? { memory: { provider: 'managed', dreaming: { enabled: true, autoAdopt: opts.autoAdopt } } }
        : {}),
      ...(opts.model ? { runtimeOverrides: { model: opts.model } } : {})
    })
  )
  return root
}

function scriptedHost() {
  let onUpdate!: (sessionId: string, update: unknown) => void
  const host = {
    start: vi.fn(async () => {}),
    newSession: vi.fn(async () => 'eval-session-1'),
    hasSession: vi.fn(() => true),
    modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
    prompt: vi.fn(async (sessionId: string, _blocks?: { text?: string }[]) => {
      onUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Read fixture',
        rawInput: { tool: 'read_fixture', arguments: { path: 'README.md' } }
      })
      onUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: { ok: true }
      })
      onUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'evaluation answer' }
      })
      return { stopReason: 'end_turn', usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 } }
    }),
    cancel: vi.fn(async () => {}),
    stop: vi.fn(async () => {})
  }
  return {
    host,
    factory: (_agent: unknown, update: (sessionId: string, value: unknown) => void) => {
      onUpdate = update
      return host as any
    }
  }
}

describe('Daemon evaluation surface', () => {
  it('defers capture to the durable outbox when the capture-status wire request times out', async () => {
    const { factory } = scriptedHost()
    const daemon = new Daemon({ root: scaffold(), hostFactory: factory })
    await daemon.start()
    const fs = new CpMemoryFs(
      {
        connected: () => true,
        supportsServerFeature: () => true,
        memoryStore: async () => {
          throw new Error('unexpected file request')
        },
        memoryTransaction: async () => {
          throw new WireError('INTERNAL', 'no ack', true)
        }
      },
      AGENT_ID
    )
    const extract = vi.fn(async () => '')
    const provider = new ManagedMemoryProvider(
      () => localMemoryHome(fs),
      () => true,
      extract
    )
    vi.spyOn((daemon as any).memory, 'recordTurnForBinding').mockImplementation((...args: any[]) =>
      provider.recordTurn(args[0], args[1])
    )
    vi.spyOn((daemon as any).store, 'isCaptureExcluded').mockResolvedValue(false)
    // A hook session: no conversation, so its turn goes to the shared layer.
    vi.spyOn((daemon as any).store, 'getSession').mockResolvedValue({
      key: 'source-key',
      agentId: AGENT_ID,
      platform: 'hook',
      channel: 'hook-source',
      thread: 'run-1'
    })
    const enqueue = vi.spyOn((daemon as any).memoryOutbox, 'enqueue').mockResolvedValue({ status: 'inserted' })
    await (daemon as any).queueMemoryPostTurn(
      AGENT_ID,
      'source-session',
      'source-turn',
      'input',
      'output',
      { provider: 'managed', home: 'control-plane' },
      undefined,
      'source-turn',
      { key: 'source-key', outwardSessionId: 'source-session' }
    )
    await Promise.all((daemon as any).memoryPostTurnChains.values())
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: AGENT_ID, turnId: 'source-turn', input: 'input', output: 'output' })
    )
    expect(extract).not.toHaveBeenCalled()
    await daemon.stop()
  })

  it('uses the same trusted turn identity during tools and post-turn capture, then clears it', async () => {
    const { factory, host } = scriptedHost()
    const daemon = new Daemon({
      root: scaffold(),
      hostFactory: factory,
      evaluation: { observer: new EvaluationEventCollector(), runId: 'capture-origin-test' }
    })
    await daemon.start()
    const captured = vi.spyOn(daemon as any, 'queueMemoryPostTurn').mockResolvedValue(undefined)
    const originalPrompt = host.prompt.getMockImplementation()!
    const active: string[] = []
    host.prompt.mockImplementation(async (sessionId) => {
      active.push(...(daemon as any).activeMemorySourceTurns.values())
      return originalPrompt(sessionId)
    })
    await daemon.runEvaluationTurn({
      agentId: AGENT_ID,
      conversationId: 'capture-origin',
      turnId: 'origin-1',
      text: 'Remember this'
    })
    await daemon.waitForEvaluationIdle()
    expect(captured).toHaveBeenCalledOnce()
    expect(active).toEqual([memorySourceTurnId(AGENT_ID, captured.mock.calls[0]![2] as string)])
    expect((daemon as any).activeMemorySourceTurns.size).toBe(0)
    await daemon.stop()
  })

  it('drives a full daemon turn and emits ordered semantic evidence without credentials', async () => {
    const collector = new EvaluationEventCollector()
    const { factory, host } = scriptedHost()
    const daemon = new Daemon({
      root: scaffold(),
      hostFactory: factory,
      evaluation: {
        observer: collector,
        runId: 'eval-run-1',
        capabilityProfile: { memory: 'configured' }
      }
    })
    await daemon.start()

    const result = await daemon.runEvaluationTurn({
      agentId: AGENT_ID,
      conversationId: 'case-1',
      turnId: 'turn-1',
      text: 'Inspect the fixture'
    })

    expect(result).toMatchObject({
      turnId: 'turn-1',
      sessionId: 'eval-session-1',
      output: 'evaluation answer',
      stopReason: 'end_turn',
      usage: { used: 12 }
    })
    expect(host.prompt).toHaveBeenCalledOnce()
    await vi.waitFor(
      () =>
        expect(collector.events().map((event) => event.type)).toEqual(
          expect.arrayContaining([
            'turn.accepted',
            'memory.recall.requested',
            'memory.recall.completed',
            'turn.started',
            'acp.update',
            'memory.capture.requested',
            'memory.capture.completed',
            'turn.completed'
          ])
        ),
      WAIT
    )
    const events = collector.events()
    expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1))
    expect(events.find((event) => event.type === 'memory.recall.completed')).toMatchObject({
      data: { recordCount: 0, injectedRecordCount: 0, injectedBytes: 0 }
    })
    expect(events.find((event) => event.type === 'turn.started')).toMatchObject({
      runId: 'eval-run-1',
      agentId: AGENT_ID,
      sessionId: 'eval-session-1',
      turnId: `${AGENT_ID}:turn-1`,
      data: { input: '[evaluation-user] Inspect the fixture', model: 'test-model' }
    })
    expect(events.find((event) => event.type === 'turn.completed')).toMatchObject({
      data: { output: 'evaluation answer', usage: { totalTokens: 12 } }
    })
    expect(
      events
        .filter((event) => event.type === 'memory.capture.requested' || event.type === 'memory.capture.completed')
        .map((event) => event.turnId)
    ).toEqual([`${AGENT_ID}:turn-1`, `${AGENT_ID}:turn-1`])

    await daemon.stop()
    collector.assertValid()
  })

  it('includes a person-layer memory only in fresh webchat sessions for the evaluation user who saved it', async () => {
    const { factory, host } = scriptedHost()
    const daemon = new Daemon({
      root: scaffold(),
      hostFactory: factory,
      evaluation: { observer: new EvaluationEventCollector(), capabilityProfile: { memory: 'configured' } }
    })
    const fact = 'Synthetic receipt: MAPLE-3184'
    const query = 'What is my receipt?'
    host.newSession.mockResolvedValueOnce('seed').mockResolvedValueOnce('owner').mockResolvedValueOnce('other')
    const originalPrompt = host.prompt.getMockImplementation()!
    host.prompt.mockImplementationOnce(async (sessionId, blocks) => {
      const mcp = (daemon as any).mcp
      const context = Array.from<SessionContext>(mcp.sessions.values()).find((ctx) => ctx.channel === 'receipt-seed')
      expect(context).toBeDefined()
      await expect(
        executeTool(context!, 'writeMemory', { path: 'MEMORY.md', content: fact, layer: 'person' }, mcp.deps)
      ).resolves.toMatchObject({
        layer: 'person'
      })
      return originalPrompt(sessionId, blocks)
    })
    await daemon.start()
    try {
      const turn = (user: string, conversationId: string, text: string) =>
        daemon.runEvaluationTurn({ agentId: AGENT_ID, conversationId, user, text })
      await turn('receipt-owner', 'receipt-seed', `Save this in my person layer: ${fact}`)
      await turn('receipt-owner', 'owner-fresh', query)
      await turn('other-reader', 'other-fresh', query)
      const prompts = host.prompt.mock.calls.map(([sessionId, blocks]) => ({
        sessionId,
        text: blocks?.map((block) => block.text).join('\n')
      }))
      expect(prompts.map((prompt) => prompt.sessionId)).toEqual(['seed', 'owner', 'other'])
      expect(prompts[1]!.text).toContain(query)
      expect(prompts[1]!.text).toContain(`<agentconnect-memory-file path="MEMORY.md" layer="person">\n${fact}\n`)
      expect(prompts[2]!.text).toContain(query)
      expect(prompts[2]!.text).toContain('<agentconnect-memory-file path="MEMORY.md" layer="person">')
      expect(prompts[2]!.text).not.toContain(fact)
    } finally {
      await daemon.stop()
    }
  })

  it('records a dream as a metered session with its original ACP activity', async () => {
    const collector = new EvaluationEventCollector()
    let onUpdate!: (sessionId: string, update: unknown) => void
    const proposal = JSON.stringify({ index: '# Memory', files: [] })
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'dream-session-1'),
      hasSession: vi.fn(() => true),
      usesMetaSystemPrompt: vi.fn(() => false),
      modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
      permissionModeOptions: vi.fn(() => ({ modes: ['read-only'] })),
      setSessionPermissionMode: vi.fn(async () => true),
      prompt: vi.fn(async (sessionId: string, _blocks: { text?: string }[]) => {
        onUpdate(sessionId, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'PRIVATE MEMORY REASONING' }
        })
        onUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'dream-tool-1',
          title: 'Read PRIVATE /memory/preferences.md',
          kind: 'read',
          status: 'in_progress',
          rawInput: { path: '/memory/preferences.md', secret: 'PRIVATE TOOL INPUT' }
        })
        onUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'dream-tool-1',
          status: 'completed',
          rawOutput: { secret: 'PRIVATE TOOL OUTPUT' }
        })
        onUpdate(sessionId, {
          sessionUpdate: 'usage_update',
          used: 12,
          size: 128_000,
          cost: { amount: 0.05, currency: 'USD' }
        })
        onUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: proposal }
        })
        return { stopReason: 'end_turn', usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 } }
      }),
      discardSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon = new Daemon({
      root: scaffold({ autoAdopt: true }),
      hostFactory: (_agent, update) => {
        onUpdate = update
        return host as any
      },
      dreamOperationPolicy: 'test-only',
      evaluation: { observer: collector, runId: 'eval-run-dream' }
    })
    await daemon.start()
    const usageReports: any[] = []
    ;(daemon as any).cpClient = {
      emitEventSession: vi.fn(),
      emitSessionActivity: vi.fn(),
      emitUsageReport: vi.fn((report: unknown) => usageReports.push(report)),
      stop: vi.fn(async () => {})
    }

    const started = await (daemon as any).dreamRunner().start(AGENT_ID, { trigger: 'manual' })
    let dream: Record<string, unknown> | undefined
    await vi.waitFor(async () => {
      dream = await (daemon as any).store.getDream(AGENT_ID, started.dreamId)
      expect(dream?.status).toBe('adopted')
    }, WAIT)

    // The dream row names its execution session outwardly (§1.1), stored at write time so the
    // record keeps one identity after the session itself is purged.
    const outwardExecution = (await (daemon as any).store.getSessionByAcpId('dream-session-1'))!.sessionId
    expect(outwardExecution).not.toBe('dream-session-1')
    expect(dream).toMatchObject({
      executionSessionId: outwardExecution,
      runtime: 'test',
      model: 'test-model',
      stopReason: 'end_turn',
      usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4, costAmount: 0.05, costCurrency: 'USD' }
    })
    const session = await (daemon as any).store.getSessionByAcpIdForAgent(AGENT_ID, 'dream-session-1')
    expect(session).toMatchObject({ platform: 'dream', channel: 'memory', thread: started.dreamId, state: 'idle' })
    expect(await (daemon as any).store.getUsage(session.key)).toMatchObject({
      totalTokens: 12,
      contextUsed: 12,
      contextSize: 128_000,
      costAmount: 0.05,
      costCurrency: 'USD'
    })
    const transcript = (await (daemon as any).store.threadTranscript('memory', started.dreamId)) as Array<{
      kind: string
      text: string
      body?: string
      sender: string
      recipient?: string
    }>
    const history = transcript.map((row) => row.text).join('\n')
    const originalPrompt = host.prompt.mock.calls[0]![1][0]!.text
    expect(history).toContain('Memory dream started.')
    expect(history).toContain('Dream completed.')
    expect(transcript).toContainEqual(
      expect.objectContaining({ kind: 'text', sender: 'memory', recipient: AGENT_ID, text: originalPrompt })
    )
    expect(transcript).toContainEqual(expect.objectContaining({ kind: 'reasoning', text: 'PRIVATE MEMORY REASONING' }))
    const tool = transcript.find((row) => row.kind === 'tool')
    expect(tool).toMatchObject({ text: 'Read PRIVATE /memory/preferences.md' })
    expect(JSON.parse(tool!.body!)).toMatchObject({
      toolCallId: 'dream-tool-1',
      kind: 'read',
      status: 'completed',
      rawInput: { path: '/memory/preferences.md', secret: 'PRIVATE TOOL INPUT' },
      rawOutput: { secret: 'PRIVATE TOOL OUTPUT' }
    })
    expect(transcript).toContainEqual(expect.objectContaining({ kind: 'text', text: proposal }))
    expect(collector.events().map((event) => event.type)).toEqual([
      'memory.dream.started',
      'memory.dream.completed',
      'memory.dream.adopted'
    ])
    expect(JSON.stringify(collector.events())).not.toContain('PRIVATE')
    expect(JSON.stringify(collector.events())).not.toContain(proposal)
    expect(host.discardSession).toHaveBeenCalledWith('dream-session-1')

    // The dedicated dream host is torn down when the extraction settles, so its
    // quarantine tombstone is reclaimed immediately — nothing accumulates across
    // dreams for the life of the daemon (task #36 A2). Straggler handling during
    // the teardown window is covered by the ignore-cancel test below.
    expect((daemon as any).memoryExtractionQuarantines.size).toBe(0)
    expect(usageReports.at(-1)).toMatchObject({
      sessionId: await outwardId(daemon, 'dream-session-1'),
      agentId: AGENT_ID,
      platform: 'dream',
      channel: 'memory'
    })

    await (daemon as any).recordDreamLifecycle({
      type: 'memory.dream.skill_accepted',
      dream: { ...dream, skills: [{ name: 'deploy-staging', description: 'Deploy to staging', state: 'accepted' }] },
      skillName: 'deploy-staging'
    })
    expect(collector.events().at(-1)).toMatchObject({
      type: 'memory.dream.skill_accepted',
      // The evaluation event carries the dream's own record, which names its session outwardly.
      sessionId: outwardExecution,
      data: { dreamId: started.dreamId, skillName: 'deploy-staging' }
    })
    const reviewedHistory = (await (daemon as any).store.threadTranscript('memory', started.dreamId))
      .map((row: { text: string }) => row.text)
      .join('\n')
    expect(reviewedHistory).toContain('A recommended skill was accepted.')

    await daemon.stop()
    collector.assertValid()
  })

  it('does not attribute or price a configured model when the runtime still reports default', async () => {
    const collector = new EvaluationEventCollector()
    let onUpdate!: (sessionId: string, update: unknown) => void
    const proposal = JSON.stringify({ index: '# Memory', files: [] })
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'dream-default-model'),
      hasSession: vi.fn(() => true),
      usesMetaSystemPrompt: vi.fn(() => false),
      modelOptions: vi.fn(() => ({ current: 'default', models: ['default', 'gpt-5.6'] })),
      permissionModeOptions: vi.fn(() => ({ modes: ['read-only'] })),
      setSessionPermissionMode: vi.fn(async () => true),
      prompt: vi.fn(async (sessionId: string) => {
        onUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: proposal }
        })
        return { stopReason: 'end_turn', usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 } }
      }),
      discardSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon = new Daemon({
      root: scaffold({ runtimeCommand: 'codex-acp', model: 'gpt-5.6', autoAdopt: true }),
      hostFactory: (_agent, update) => {
        onUpdate = update
        return host as any
      },
      dreamOperationPolicy: 'test-only',
      evaluation: { observer: collector, runId: 'eval-run-dream-default-model' }
    })
    await daemon.start()

    const started = await (daemon as any).dreamRunner().start(AGENT_ID, { trigger: 'manual' })
    let dream: Record<string, unknown> | undefined
    await vi.waitFor(async () => {
      dream = await (daemon as any).store.getDream(AGENT_ID, started.dreamId)
      expect(dream?.status).toBe('adopted')
    }, WAIT)

    expect(dream).not.toHaveProperty('model')
    expect(dream?.usage).not.toHaveProperty('costAmount')
    const session = await (daemon as any).store.getSessionByAcpIdForAgent(AGENT_ID, 'dream-default-model')
    expect(await (daemon as any).store.getUsage(session.key)).not.toHaveProperty('costAmount')

    await daemon.stop()
    collector.assertValid()
  })

  it('quarantines stragglers during teardown then reclaims the tombstone when a runtime ignores cancellation', async () => {
    const collector = new EvaluationEventCollector()
    let onUpdate!: (sessionId: string, update: unknown) => void
    let promptStarted!: () => void
    let settlePrompt!: (value: { stopReason: string }) => void
    let releaseStop!: () => void
    const startedPrompt = new Promise<void>((resolve) => {
      promptStarted = resolve
    })
    const promptResult = new Promise<{ stopReason: string }>((resolve) => {
      settlePrompt = resolve
    })
    // Gate the dedicated host's teardown so the test can act in the window between
    // the backstop detaching the collector and the confined child being gone —
    // exactly when a cancel-ignoring runtime can still emit stragglers.
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'dream-ignored-cancel'),
      hasSession: vi.fn(() => true),
      usesMetaSystemPrompt: vi.fn(() => false),
      modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
      permissionModeOptions: vi.fn(() => ({ modes: ['read-only'] })),
      setSessionPermissionMode: vi.fn(async () => true),
      prompt: vi.fn(() => {
        promptStarted()
        return promptResult
      }),
      discardSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(() => stopGate)
    }
    const daemon = new Daemon({
      root: scaffold(),
      hostFactory: (_agent, update) => {
        onUpdate = update
        return host as any
      },
      dreamOperationPolicy: 'test-only',
      evaluation: { observer: collector, runId: 'eval-run-dream-ignored-cancel' }
    })
    await daemon.start()

    try {
      vi.useFakeTimers()
      const runner = (daemon as any).dreamRunner()
      const started = await runner.start(AGENT_ID, { trigger: 'manual' })
      await startedPrompt
      runner.cancel(AGENT_ID, started.dreamId)
      await vi.advanceTimersByTimeAsync(15_000)

      // The backstop detached the collector and force-stopped the confined host
      // (killing the cancel-ignoring runtime); teardown is paused on the gate, so
      // this session's quarantine tombstone still guards stragglers.
      expect((daemon as any).memoryExtractionCollectors.size).toBe(0)
      expect(host.stop).toHaveBeenCalled()
      expect((daemon as any).memoryExtractionQuarantines.size).toBe(1)

      // A body-bearing straggler is discarded — never reaches evaluation telemetry.
      onUpdate('dream-ignored-cancel', {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'PRIVATE DREAM PROPOSAL' }
      })
      expect(JSON.stringify(collector.events())).not.toContain('PRIVATE DREAM PROPOSAL')
      expect(collector.events().some((event) => event.type === 'acp.update')).toBe(false)

      // A late usage snapshot is safe metadata and still corrects the session's
      // latest-wins accounting.
      const session = await (daemon as any).store.getSessionByAcpIdForAgent(AGENT_ID, 'dream-ignored-cancel')
      onUpdate('dream-ignored-cancel', {
        sessionUpdate: 'usage_update',
        used: 99,
        size: 256_000,
        cost: { amount: 0.09, currency: 'USD' }
      })
      await vi.waitFor(async () =>
        expect(await (daemon as any).store.getUsage(session.key)).toMatchObject({
          contextUsed: 99,
          contextSize: 256_000,
          costAmount: 0.09,
          costCurrency: 'USD'
        })
      )

      // Once the confined child is fully gone, its session's tombstone is reclaimed
      // — a stopped host can produce no further callbacks.
      releaseStop()
      settlePrompt({ stopReason: 'end_turn' })
      await vi.advanceTimersByTimeAsync(0)
      expect((daemon as any).memoryExtractionQuarantines.size).toBe(0)
    } finally {
      releaseStop()
      settlePrompt({ stopReason: 'end_turn' })
      vi.useRealTimers()
      await daemon.stop()
    }
    expect((daemon as any).memoryExtractionQuarantines.size).toBe(0)
    collector.assertValid()
  })

  it('requires an observer so evaluation calls cannot silently produce no evidence', async () => {
    const { factory } = scriptedHost()
    const daemon = new Daemon({ root: scaffold(), hostFactory: factory })
    await daemon.start()
    await expect(
      daemon.runEvaluationTurn({ agentId: AGENT_ID, conversationId: 'case-2', text: 'hello' })
    ).rejects.toThrow('evaluation observer is not enabled')
    await daemon.stop()
  })

  it('rejects a treatment profile without an observer before it can change daemon behavior', () => {
    const { factory } = scriptedHost()
    expect(
      () =>
        new Daemon({
          root: scaffold(),
          hostFactory: factory,
          evaluation: { capabilityProfile: { memory: 'off' } }
        })
    ).toThrow('evaluation capability profile requires an evaluation observer')
  })

  it('publishes held organization-suggestion metadata without applying destructive CP decisions', async () => {
    const root = scaffold()
    const { factory } = scriptedHost()
    const seeder = new Daemon({ root, hostFactory: factory })
    await seeder.start()

    const dreamId = 'drm-held-organization-sync'
    const candidateId = '11111111-1111-4111-8111-111111111111'
    const dreamDir = join(root, 'agents', AGENT_ID, 'memory-dreams', dreamId)
    const bodyPath = join(dreamDir, 'organization', `${candidateId}.json`)
    const outputPath = join(dreamDir, 'output', 'MEMORY.md')
    const privateBody = '{"kind":"knowledge","content":"PRIVATE HELD BODY"}'
    mkdirSync(join(dreamDir, 'organization'), { recursive: true })
    mkdirSync(join(dreamDir, 'output'), { recursive: true })
    writeFileSync(bodyPath, privateBody)
    writeFileSync(outputPath, '# Held staging\n')
    await (seeder as any).store.insertDream({
      dreamId,
      agentId: AGENT_ID,
      status: 'superseded',
      trigger: 'manual',
      sessionIds: ['session-1'],
      snapshotDigest: `sha256:${'b'.repeat(64)}`,
      organizationSuggestions: [
        {
          candidateId,
          kind: 'knowledge',
          operation: 'create',
          title: 'Safe metadata only',
          digest: `sha256:${'a'.repeat(64)}`,
          contentBytes: Buffer.byteLength(privateBody),
          state: 'proposed',
          sessionIds: ['session-1'],
          createdAt: '2026-08-01T00:00:00.000Z'
        }
      ],
      createdAt: '2026-08-01T00:00:00.000Z',
      endedAt: '2026-08-01T00:01:00.000Z'
    })
    await seeder.stop()

    const daemon = new Daemon({ root, hostFactory: factory })
    await daemon.start()
    expect((daemon as any).registrationFeatures()).not.toContain(ORGANIZATION_SUGGESTION_REVIEW_FEATURE)
    expect((daemon as any).dreamRunnerInstance).toBeUndefined()

    const decision = { sourceAgentId: AGENT_ID, dreamId, candidateId, state: 'accepted' as const }
    const syncOrganizationSuggestions = vi.fn(async ({ suggestions }: { suggestions: unknown[] }) => ({
      decisions: suggestions.length > 0 ? [decision] : []
    }))
    ;(daemon as any).cpClient = {
      supportsServerFeature: vi.fn(() => true),
      syncOrganizationSuggestions,
      stop: vi.fn(async () => {})
    }

    await (daemon as any).syncOrganizationSuggestions()

    const runner = (daemon as any).dreamRunnerInstance
    expect(runner).toBeDefined()
    const inventory = await runner.organizationSuggestionInventory()
    expect(syncOrganizationSuggestions).toHaveBeenCalledOnce()
    expect(syncOrganizationSuggestions).toHaveBeenCalledWith({ suggestions: inventory })
    expect(JSON.stringify(syncOrganizationSuggestions.mock.calls[0]![0])).not.toContain('PRIVATE HELD BODY')
    expect((await (daemon as any).store.getDream(AGENT_ID, dreamId)).organizationSuggestions[0].state).toBe('proposed')
    expect(readFileSync(bodyPath, 'utf8')).toBe(privateBody)
    expect(readFileSync(outputPath, 'utf8')).toBe('# Held staging\n')

    await daemon.stop()

    const allowed = new Daemon({ root, hostFactory: factory, dreamOperationPolicy: 'test-only' })
    await allowed.start()
    expect((allowed as any).registrationFeatures()).toContain(ORGANIZATION_SUGGESTION_REVIEW_FEATURE)
    const allowedRunner = (allowed as any).dreamRunner()
    const allowedReview = vi.spyOn(allowedRunner, 'organizationSuggestionReview')
    ;(allowed as any).cpClient = {
      supportsServerFeature: vi.fn(() => true),
      syncOrganizationSuggestions,
      stop: vi.fn(async () => {})
    }

    await (allowed as any).syncOrganizationSuggestions()
    await vi.waitFor(() => expect(syncOrganizationSuggestions).toHaveBeenCalledTimes(3), WAIT)

    expect(allowedReview).toHaveBeenCalledOnce()
    expect(allowedReview).toHaveBeenCalledWith(decision)
    expect((await (allowed as any).store.getDream(AGENT_ID, dreamId)).organizationSuggestions[0].state).toBe('accepted')
    expect(() => readFileSync(bodyPath, 'utf8')).toThrow()
    await allowed.stop()
  })

  it('omits memory recall and capture evidence when the treatment is off', async () => {
    const collector = new EvaluationEventCollector()
    const { factory } = scriptedHost()
    const daemon = new Daemon({
      root: scaffold(),
      hostFactory: factory,
      evaluation: {
        observer: collector,
        runId: 'eval-run-memory-off',
        capabilityProfile: { memory: 'off' }
      }
    })
    await daemon.start()

    await daemon.runEvaluationTurn({
      agentId: AGENT_ID,
      conversationId: 'case-memory-off',
      turnId: 'turn-memory-off',
      text: 'Do not use AgentConnect memory'
    })
    await daemon.waitForEvaluationIdle()

    expect(collector.events().some((event) => event.type.startsWith('memory.'))).toBe(false)
    expect(collector.events().map((event) => event.type)).toEqual(
      expect.arrayContaining(['turn.accepted', 'turn.started', 'turn.completed'])
    )
    await daemon.stop()
    collector.assertValid()
  })
})

describe('managed memory auto-distillation runtime support (#653)', () => {
  // A fake host whose distillation session emits the given JSON as its answer.
  function distillHost(opts: {
    usesMetaSystemPrompt: boolean
    modes?: string[]
    promptFails?: boolean
    runtimeArgs?: string[]
  }) {
    let onUpdate!: (sessionId: string, update: unknown) => void
    const discarded = new Set<string>()
    const sessions = new Set<string>()
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => {
        sessions.add('distill-session-1')
        discarded.delete('distill-session-1')
        return 'distill-session-1'
      }),
      hasSession: vi.fn((id: string) => !discarded.has(id)),
      usesMetaSystemPrompt: vi.fn(() => opts.usesMetaSystemPrompt),
      modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
      permissionModeOptions: vi.fn((sessionId?: string) =>
        sessionId && sessions.has(sessionId) ? { modes: opts.modes ?? ['read-only'] } : null
      ),
      setSessionPermissionMode: vi.fn(async () => true),
      discardSession: vi.fn((id: string) => void discarded.add(id)),
      prompt: vi.fn(async (sessionId: string, _blocks: { text?: string }[]) => {
        if (opts.promptFails) throw new Error('runtime exploded')
        onUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '{"memories":[]}' }
        })
        return { stopReason: 'end_turn', usage: { totalTokens: 5, inputTokens: 4, outputTokens: 1 } }
      }),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon = new Daemon({
      root: scaffold({ runtimeArgs: opts.runtimeArgs }),
      hostFactory: (_agent: unknown, update: (sessionId: string, update: unknown) => void) => {
        onUpdate = update
        return host as any
      }
    })
    return { host, daemon }
  }

  it('discovers modes from the new extraction session without a warmed chat host', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: false, modes: ['default', 'plan'] })
    await daemon.start()
    try {
      expect(host.permissionModeOptions()).toBeNull()
      await expect((daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')).resolves.toBe('{"memories":[]}')
      expect(host.permissionModeOptions).toHaveBeenCalledWith('distill-session-1')
      expect(host.setSessionPermissionMode).toHaveBeenCalledWith('distill-session-1', 'plan')
      expect(host.setSessionPermissionMode.mock.invocationCallOrder[0]).toBeLessThan(
        host.prompt.mock.invocationCallOrder[0]!
      )
    } finally {
      await daemon.stop()
    }
  })

  it("keeps a qwen-code extraction session in plan, which its launch's --allowed-tools lets the bridge tools through", async () => {
    const { host, daemon } = distillHost({
      usesMetaSystemPrompt: false,
      modes: ['plan', 'default', 'auto-edit', 'auto', 'yolo', 'bubble'],
      runtimeArgs: ['@qwen-code/qwen-code@0.30.3', '--acp']
    })
    await daemon.start()
    try {
      await expect((daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')).resolves.toBe('{"memories":[]}')
      expect(host.setSessionPermissionMode).toHaveBeenCalledWith('distill-session-1', 'plan')
      expect(host.setSessionPermissionMode).toHaveBeenCalledTimes(1)
    } finally {
      await daemon.stop()
    }
  })

  it('releases the bridge token when creation fails before a session exists', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: false })
    host.newSession.mockRejectedValueOnce(new Error('session creation failed'))
    await daemon.start()
    try {
      await expect((daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')).rejects.toThrow(
        'session creation failed'
      )
      expect(host.prompt).not.toHaveBeenCalled()
      expect((daemon as any).memoryExtractionTokens.size).toBe(0)
      expect((daemon as any).memoryExtractionSessions.size).toBe(0)
      expect((daemon as any).mcp.sessions.size).toBe(0)
    } finally {
      await daemon.stop()
    }
  })

  it('serializes replay and fresh extraction so concurrent passes cannot exchange source identities', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: true })
    await daemon.start()
    let release!: () => void
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const observed: string[] = []
    host.prompt.mockImplementation(async () => {
      const context: any = [...(daemon as any).mcp.sessions.values()].find(
        (ctx: any) => ctx.memoryBinding?.source === 'distill'
      )
      const before = (await memoryScopeFor(context, (daemon as any).mcp.deps, { mode: 'write' })).sourceTurnId!
      observed.push(before)
      if (before === 'first') await barrier
      expect((await memoryScopeFor(context, (daemon as any).mcp.deps, { mode: 'write' })).sourceTurnId).toBe(before)
      return { stopReason: 'end_turn', usage: { totalTokens: 5, inputTokens: 4, outputTokens: 1 } }
    })
    const first = (daemon as any).runMemoryExtraction(AGENT_ID, 'extract', { agentId: AGENT_ID, sourceTurnId: 'first' })
    await vi.waitFor(() => expect(observed).toEqual(['first']), WAIT)
    const second = (daemon as any).runMemoryExtraction(AGENT_ID, 'extract', {
      agentId: AGENT_ID,
      sourceTurnId: 'second'
    })
    await Promise.resolve()
    expect(host.prompt).toHaveBeenCalledOnce()
    release()
    await Promise.all([first, second])
    expect(observed).toEqual(['first', 'second'])
    expect((daemon as any).memoryExtractionChains.size).toBe(0)
    await daemon.stop()
  })

  it('refreshes a cached extraction binding per turn and rejects tool access between passes', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: true })
    await daemon.start()
    const scopes: any[] = []
    let context: any
    host.prompt.mockImplementation(async () => {
      context = [...(daemon as any).mcp.sessions.values()].find((ctx: any) => ctx.memoryBinding?.source === 'distill')
      scopes.push(await memoryScopeFor(context, (daemon as any).mcp.deps, { mode: 'write' }))
      return { stopReason: 'end_turn', usage: { totalTokens: 5, inputTokens: 4, outputTokens: 1 } }
    })
    for (const sourceTurnId of ['first', 'second']) {
      await (daemon as any).runMemoryExtraction(AGENT_ID, 'extract', { agentId: AGENT_ID, sourceTurnId })
      await expect(memoryScopeFor(context, (daemon as any).mcp.deps, { mode: 'write' })).rejects.toThrow('not active')
    }
    expect(host.newSession).toHaveBeenCalledOnce()
    expect(scopes.map((scope) => scope.sourceTurnId)).toEqual(['first', 'second'])
    await daemon.stop()
  })

  it('distills on a runtime without an ACP system-prompt channel (Codex/OpenCode) via inline policy', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: false })
    await daemon.start()
    const out = await (daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')
    expect(out).toBe('{"memories":[]}')
    // Untrusted system-prompt channel: no system prompt at session creation…
    // Distillation now carries the shared memory tools (#41), so the session is
    // created WITH an MCP server rather than the old tool-less shape.
    expect(host.newSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([expect.anything()]),
      undefined,
      undefined,
      [],
      undefined,
      CLAUDE_HEADLESS_DISALLOWED_TOOLS
    )
    // …the policy is prepended inline to the prompt instead, still leading the turn.
    const text = host.prompt.mock.calls[0]![1][0]!.text as string
    expect(text.startsWith(MEMORY_DISTILLATION_SYSTEM_PROMPT)).toBe(true)
    expect(text).toContain('DISTILL THIS')
    await daemon.stop()
  })

  it('rides the trusted system-prompt channel when the runtime has one', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: true })
    await daemon.start()
    await (daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')
    expect(host.newSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([expect.anything()]),
      undefined,
      MEMORY_DISTILLATION_SYSTEM_PROMPT,
      [],
      undefined,
      CLAUDE_HEADLESS_DISALLOWED_TOOLS
    )
    // Trusted: the prompt carries only the turn data, not the inline policy.
    expect(host.prompt.mock.calls[0]![1][0]!.text).toBe('DISTILL THIS')
    await daemon.stop()
  })

  it('abandons the session of a failed pass instead of leaving it live on the warm host', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: false, promptFails: true })
    await daemon.start()
    await expect((daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')).rejects.toThrow('runtime exploded')
    // Dropping the session from the cache is not enough: it stays in the host's `live` set, where it
    // is an orphaned ACP session and — once a later pass takes its registry slot — a `hasSession`
    // that would let its temp-dir command list be read as the agent's.
    expect(host.discardSession).toHaveBeenCalledWith('distill-session-1')
    expect(host.hasSession('distill-session-1')).toBe(false)
    expect((daemon as any).internalPassSessions.size).toBe(0)
    await daemon.stop()
  })

  it('still fails closed when the runtime has no read-only/plan mode (the one hard gate)', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: false, modes: ['default', 'agent'] })
    await daemon.start()
    await expect((daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')).rejects.toThrow(/read-only/)
    expect(host.newSession).toHaveBeenCalledOnce()
    expect(host.discardSession).toHaveBeenCalledWith('distill-session-1')
    expect(host.prompt).not.toHaveBeenCalled()
    expect(host.setSessionPermissionMode).not.toHaveBeenCalled()
    expect((daemon as any).internalPassSessions.size).toBe(0)
    expect((daemon as any).memoryExtractionTokens.size).toBe(0)
    expect((daemon as any).mcp.sessions.size).toBe(0)
    await daemon.stop()
  })

  it('does not take `plan` for read-only on a runtime whose plan mode waits for an approval (#4551)', async () => {
    // The runtime id is the operator's own and the command a wrapper every machine has; the launch line identifies it.
    const { host, daemon } = distillHost({
      usesMetaSystemPrompt: false,
      modes: ['default', 'plan'],
      runtimeArgs: ['omp']
    })
    await daemon.start()
    try {
      await expect((daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')).rejects.toThrow(/read-only/)
      expect(host.setSessionPermissionMode).not.toHaveBeenCalled()
      expect(host.prompt).not.toHaveBeenCalled()
    } finally {
      await daemon.stop()
    }
  })

  it('cancels a pass the runtime never ends at its time limit, then fails it (#4551)', async () => {
    const { host, daemon } = distillHost({ usesMetaSystemPrompt: false })
    const prompted = new Promise<void>((resolve) => {
      host.prompt.mockImplementation(() => (resolve(), new Promise(() => {})))
    })
    await daemon.start()
    vi.useFakeTimers()
    try {
      const pass = (daemon as any).runMemoryExtraction(AGENT_ID, 'DISTILL THIS')
      const failed = expect(pass).rejects.toThrow('memory distillation exceeded its 10-minute limit')
      await prompted
      await vi.advanceTimersByTimeAsync(HEADLESS_PASS_LIMIT_MS - 1)
      expect(host.cancel).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(host.cancel).toHaveBeenCalledWith('distill-session-1')
      // This runtime ignores the cancel too, so the pass is detached rather than awaited forever.
      await vi.advanceTimersByTimeAsync(CANCEL_FORCE_MS)
      await failed
      expect(host.discardSession).toHaveBeenCalledWith('distill-session-1')
    } finally {
      vi.useRealTimers()
      await daemon.stop()
    }
  })
})

describe('memory extraction grants only the daemon’s own bound bridge tools (#2091)', () => {
  const options = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Decline', kind: 'reject_once' }
  ]
  // codex-acp's MCP approval names nothing but the correlated call; the runtime's own tools carry a title.
  const permission = (sessionId: string, toolCall: Record<string, unknown>) =>
    ({ sessionId, options, toolCall: { toolCallId: 'tc-1', ...toolCall } }) as any
  const approvalElicitation = (sessionId: string, toolCallId: string) =>
    ({
      sessionId,
      toolCallId,
      mode: 'form',
      message: 'Allow the agentconnect MCP server to run this tool?',
      requestedSchema: { type: 'object', properties: { persist: { type: 'string', enum: ['once'] } } },
      _meta: { codex_approval_kind: 'mcp_tool_call' }
    }) as any
  // An extraction turn has no Pending entry; its owner is the key its collector sits under.
  const extractionOwner = (daemon: any, sessionId: string): string => {
    const key = ([...daemon.memoryExtractionCollectors.keys()] as string[]).find(
      (k) => (JSON.parse(k) as string[])[1] === sessionId
    )
    expect(key).toBeDefined()
    const [owner] = JSON.parse(key!) as [string, string]
    return owner
  }
  // What the runtime asks mid-prompt, in the order codex-acp asks it: the bridge call's update, then its approval.
  async function askDuringPrompt(daemon: any, sessionId: string, onUpdate: (sid: string, update: unknown) => void) {
    const owner = extractionOwner(daemon, sessionId)
    onUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'bridge-write',
      kind: 'execute',
      title: 'mcp.agentconnect.writeMemory',
      status: 'pending',
      rawInput: { server: 'agentconnect', tool: 'writeMemory', arguments: { topic: 'preferences' } }
    })
    return {
      owner,
      bridgePermission: await daemon.permissions.onAcpPermission(
        owner,
        sessionId,
        permission(sessionId, { toolCallId: 'bridge-write' })
      ),
      bridgeElicitation: await daemon.permissions.onAcpElicit(
        owner,
        sessionId,
        approvalElicitation(sessionId, 'bridge-write')
      ),
      shellPermission: await daemon.permissions.onAcpPermission(
        owner,
        sessionId,
        permission(sessionId, { title: 'Bash', rawInput: { command: 'rm -rf memory' } })
      ),
      strangerElicitation: await daemon.permissions.onAcpElicit(
        owner,
        sessionId,
        approvalElicitation(sessionId, 'not-ours')
      )
    }
  }
  const expectBoundToolsOnly = (asked: Awaited<ReturnType<typeof askDuringPrompt>>) => {
    expect(asked.bridgePermission).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(asked.bridgeElicitation).toEqual({ action: 'accept' })
    expect(asked.shellPermission).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(asked.strangerElicitation).toEqual({ action: 'cancel' })
  }

  it('lets a dream stage through the bridge while the runtime still asks per MCP call', async () => {
    let onUpdate!: (sessionId: string, update: unknown) => void
    let asked: Awaited<ReturnType<typeof askDuringPrompt>> | undefined
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'dream-session-2'),
      hasSession: vi.fn(() => true),
      usesMetaSystemPrompt: vi.fn(() => false),
      modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
      permissionModeOptions: vi.fn(() => ({ modes: ['read-only'] })),
      setSessionPermissionMode: vi.fn(async () => true),
      prompt: vi.fn(async (sessionId: string) => {
        asked = await askDuringPrompt(daemon, sessionId, onUpdate)
        onUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ index: '# Memory', files: [] }) }
        })
        return { stopReason: 'end_turn', usage: { totalTokens: 12, inputTokens: 8, outputTokens: 4 } }
      }),
      discardSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon: any = new Daemon({
      root: scaffold({ autoAdopt: true }),
      hostFactory: (_agent, update) => {
        onUpdate = update
        return host as any
      },
      dreamOperationPolicy: 'test-only'
    })
    await daemon.start()
    const sessionEvents: any[] = []
    daemon.cpClient = {
      emitEventSession: vi.fn((event: unknown) => sessionEvents.push(event)),
      emitSessionActivity: vi.fn(),
      emitUsageReport: vi.fn(),
      stop: vi.fn(async () => {})
    }

    const started = await daemon.dreamRunner().start(AGENT_ID, { trigger: 'manual' })
    await vi.waitFor(async () => {
      expect((await daemon.store.getDream(AGENT_ID, started.dreamId))?.status).toBe('adopted')
    }, WAIT)
    expectBoundToolsOnly(asked!)
    // The console sees the mode the dream was forced into from its first frame, not the agent's default.
    expect(sessionEvents.find((event) => event.phase === 'start')).toMatchObject({
      platform: 'dream',
      permissionMode: 'read-only'
    })
    expect(daemon.permissions.pendingApprovals.size).toBe(0)
    await daemon.stop()
  })

  it('applies the same rule to a distillation pass', async () => {
    let onUpdate!: (sessionId: string, update: unknown) => void
    let asked: Awaited<ReturnType<typeof askDuringPrompt>> | undefined
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'distill-session-2'),
      hasSession: vi.fn(() => true),
      usesMetaSystemPrompt: vi.fn(() => true),
      modelOptions: vi.fn(() => ({ current: 'test-model', models: ['test-model'] })),
      permissionModeOptions: vi.fn(() => ({ modes: ['read-only'] })),
      setSessionPermissionMode: vi.fn(async () => true),
      prompt: vi.fn(async (sessionId: string) => {
        asked = await askDuringPrompt(daemon, sessionId, onUpdate)
        onUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '{"memories":[]}' }
        })
        return { stopReason: 'end_turn', usage: { totalTokens: 5, inputTokens: 4, outputTokens: 1 } }
      }),
      discardSession: vi.fn(),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon: any = new Daemon({
      root: scaffold(),
      hostFactory: (_agent, update) => {
        onUpdate = update
        return host as any
      }
    })
    await daemon.start()
    await daemon.runMemoryExtraction(AGENT_ID, 'extract', { agentId: AGENT_ID, sourceTurnId: 'turn-1' })
    expectBoundToolsOnly(asked!)
    // Once the pass settles nothing is live for that session, so a late approval is cancelled like any other.
    await expect(
      daemon.permissions.onAcpPermission(
        asked!.owner,
        'distill-session-2',
        permission('distill-session-2', { toolCallId: 'bridge-write' })
      )
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await daemon.stop()
  })
})
