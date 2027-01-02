import { describe, it, expect, vi } from 'vitest'
import {
  buildEnvelope,
  AGENT_SKILL_STATUS_V1_FEATURE,
  WEBCHAT_VOICE_USAGE_V1_FEATURE,
  SESSION_LIVE_TAIL_FEATURE,
  DECISION_PROVIDER_PROFILES,
  DECISION_RAW_JSON_MAX_CHARS,
  DECISION_TOOLS_V1_FEATURE,
  PROVIDER_CREDENTIALS_V1_FEATURE
} from '@agentconnect.md/protocol'
import { CpClient, type CpClientDeps } from '../../src/cp/client.js'
import { WorkspaceConflictError, WorkspaceViolationError } from '../../src/cp/workspace-reader.js'
import {
  MemoryHistoryNotLocalError,
  MemoryHomeUnavailableError,
  MemorySandboxUnavailableError
} from '../../src/cp/memory-reader.js'
import { TaskViolationError } from '../../src/cp/task-reader.js'
import { AgentWakeViolationError } from '../../src/cp/agent-wake.js'
import { AssistantActivityViolationError } from '../../src/cp/assistant-activity.js'
import { createRuntimeCommandsReader } from '../../src/cp/runtime-commands-reader.js'
import { RuntimeCommandsCache } from '../../src/runtimes/runtime-commands.js'
import { FakeTransport } from './fake-transport.js'
import { FakeClock } from './fake-clock.js'

const DAEMON_ID = '22222222-2222-4222-8222-222222222222'
const CRON_ID = '55555555-5555-4555-8555-555555555555'
const CRON_AGENT_ID = '66666666-6666-4666-8666-666666666666'
const MOVE_ID = '77777777-7777-4777-8777-777777777777'
const SESSION_KEY = { platform: 'slack', channel: 'C1' }
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const tick = () => new Promise((r) => setImmediate(r))

function frame(type: string, payload: unknown, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ ...buildEnvelope(type as any, payload), ...extra })
}

async function readyClient(
  over: Partial<CpClientDeps> = {},
  serverFeatures: string[] = ['hook-report-ack-v1'],
  organizationMode: 'connection' | 'frame' = 'connection'
) {
  const t = new FakeTransport()
  const clock = new FakeClock()
  // Merge configApply/sessionRead/workspaceRead overrides into the default mocks — do NOT let ...over clobber them.
  const {
    configApply: configApplyOver,
    sessionRead: _sessionReadOver,
    workspaceRead: _workspaceReadOver,
    workspaceGit: _workspaceGitOver,
    taskReader: _taskReaderOver,
    ...overRest
  } = over
  const configApply = {
    applyConfigPush: vi.fn(),
    applyReconcileSnapshot: vi.fn(),
    applyAgentUpsert: vi.fn(async () => ({ ok: true })),
    applyAgentRemove: vi.fn(),
    applyAgentDetach: vi.fn(async () => ({ ok: true })),
    applyAgentActivate: vi.fn(async () => ({ ok: true })),
    upsertCron: vi.fn(),
    removeCron: vi.fn(),
    runCron: vi.fn(() => ({ ok: true })),
    applyRouteAssign: vi.fn(),
    applyRouteUpdate: vi.fn(),
    applyRelayRoster: vi.fn(),
    applyCollabRoutes: vi.fn(),
    applyIntegrationUpsert: vi.fn(),
    applyIntegrationRemove: vi.fn(),
    applyMcpServerUpsert: vi.fn(),
    applyMcpServerRemove: vi.fn(),
    applyAgentLaunch: vi.fn(async () => ({
      agentId: DAEMON_ID,
      launchId: DAEMON_ID,
      startedAt: '2026-06-26T00:00:00.000Z',
      runtime: 'claude'
    })),
    applyAgentStop: vi.fn(async () => ({ ok: true })),
    applyDaemonDrain: vi.fn(async (_d: unknown, onProgress: (p: unknown) => void) => {
      onProgress({ remaining: 0, drained: [] })
      return { released: [SESSION_KEY] }
    }),
    applyDaemonRestart: vi.fn(() => ({ accepted: true, willDrainUntil: '2026-06-26T00:00:25.000Z' })),
    applyDaemonUpgrade: vi.fn(() => ({ accepted: true, willDrainUntil: '2026-06-26T00:00:25.000Z' })),
    ...((configApplyOver as any) ?? {})
  }
  const sessionRead = {
    list: vi.fn(() => ({ sessions: [] })),
    history: vi.fn(() => ({ sessionId: DAEMON_ID, messages: [] })),
    thread: vi.fn(() => ({ sessionId: DAEMON_ID, rootId: 'root-1', messages: [] })),
    toolBody: vi.fn(() => ({ sessionId: DAEMON_ID, toolCallId: 'tool', data: '', totalBytes: 0 })),
    ...((over.sessionRead as any) ?? {})
  }
  const workspaceRead = {
    list: vi.fn(async () => ({ agentId: 'a', path: '', exists: true, entries: [] })),
    read: vi.fn(async () => ({ agentId: 'a', path: 'f', exists: false })),
    write: vi.fn(async () => ({ agentId: 'a', path: 'f', size: 0, mtime: '2026-06-26T00:00:00.000Z' })),
    delete: vi.fn(async () => ({ agentId: 'a', path: 'f' })),
    ...((over.workspaceRead as any) ?? {})
  }
  const workspaceGit = {
    status: vi.fn(async () => ({ agentId: 'a', isRepo: false, clean: true })),
    diff: vi.fn(async () => ({ agentId: 'a', path: 'f', isRepo: false, exists: false })),
    log: vi.fn(async () => ({ agentId: 'a', isRepo: false, commits: [], truncated: false })),
    pull: vi.fn(async () => ({ agentId: 'a', isRepo: false, ok: false })),
    ...((over.workspaceGit as any) ?? {})
  }
  const taskReader = {
    list: vi.fn(async () => ({ agentId: 'a', sessionId: 'acp-1', tracked: false, tasks: [], truncated: false })),
    ...((over.taskReader as any) ?? {})
  }
  const deps = {
    url: 'wss://cp/daemon/ws',
    token: 't',
    daemonId: DAEMON_ID,
    agentVersion: '0.0.0',
    host: 'h',
    heartbeatDefaultMs: 15000,
    maxAgents: 4,
    capabilities: () => ({ platforms: ['slack'], runtimes: [], acp: true, features: [] }),
    runtimeProfiles: () => [],
    localState: () => ({ assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }),
    loadSnapshot: () => ({ cpu: 0.1, mem: 0.2, agents: 1 }),
    activeSessions: () => 2,
    configApply,
    sessionRead,
    workspaceRead,
    workspaceGit,
    taskReader,
    clock,
    monotonicNow: () => clock.now(),
    connect: async () => t,
    log: silent,
    jitter: () => 0,
    ...overRest
  }
  const client = new CpClient(deps as unknown as CpClientDeps)
  client.start()
  await tick()
  const auth = t.lastSent()
  t.pushInbound(
    JSON.stringify(
      buildEnvelope(
        'auth/ok',
        {
          daemonId: DAEMON_ID,
          sessionEpoch: 5,
          heartbeatSec: 15,
          serverTime: '2026-06-26T00:00:00.000Z',
          organizationMode
        },
        { corr: auth.id }
      )
    )
  )
  await tick()
  const reg = t.lastSent()
  t.pushInbound(
    JSON.stringify(
      buildEnvelope(
        'register/ok',
        {
          routingEpoch: 1,
          serverFeatures,
          assignments: [],
          crons: [],
          leases: [],
          drop: { assignments: [], crons: [] }
        },
        { corr: reg.id }
      )
    )
  )
  await tick()
  t.sent.length = 0 // clear handshake frames
  vi.clearAllMocks() // reset mock call counts after handshake
  return { t, clock, client, configApply, workspaceRead, workspaceGit, taskReader }
}

describe('CpClient dispatch', () => {
  it('serves scoped Decision previews and refuses a mismatched organization before evaluation', async () => {
    const result = {
      status: 'answered' as const,
      model: 'jev-1.13.0',
      answer: { type: 'boolean' as const, value: true, probability: 0.9 },
      usage: { inputTokens: 4, outputTokens: 1 }
    }
    const decisionEvaluator = {
      catalog: () => ({
        providers: DECISION_PROVIDER_PROFILES.map((profile) => ({ ...profile, cloudAvailable: false }))
      }),
      evaluate: vi.fn(
        async (_input: { onRawRequest?: (text: string) => void; onRawResponse?: (text: string) => void }) => result
      )
    }
    const { client, t } = await readyClient({ decisionEvaluator, orgForAgent: () => 'example-org' }, [], 'frame')
    try {
      const payload = {
        agentId: CRON_AGENT_ID,
        evaluationId: MOVE_ID,
        decision: {
          name: 'Reply',
          providerId: 'typesafe',
          model: 'jev-latest',
          question: { type: 'boolean', instructions: 'Reply?', criteria: { true: 'Useful', false: 'Noise' } }
        },
        state: { text: 'Example' }
      }
      t.pushInbound(frame('decision/preview', payload, { orgId: 'other-org' }))
      await tick()
      expect(t.lastSent()).toMatchObject({ type: 'error', payload: { code: 'SCOPE_DENIED' } })
      expect(decisionEvaluator.evaluate).not.toHaveBeenCalled()
      t.pushInbound(frame('decision/preview', payload, { orgId: 'example-org' }))
      await tick()
      expect(t.lastSent()).toMatchObject({
        type: 'decision/preview/result',
        orgId: 'example-org',
        payload: { evaluation: result }
      })
      expect(decisionEvaluator.evaluate).toHaveBeenCalledTimes(1)
      // The bodies come back only when the Try asks for them, for its detail.
      expect(t.lastSent().payload).not.toHaveProperty('rawRequest')
      decisionEvaluator.evaluate.mockImplementationOnce(
        async (input: { onRawRequest?: (text: string) => void; onRawResponse?: (text: string) => void }) => {
          input.onRawRequest?.('{"model":"jev-latest"}')
          input.onRawResponse?.('x'.repeat(DECISION_RAW_JSON_MAX_CHARS + 1))
          return result
        }
      )
      t.pushInbound(frame('decision/preview', { ...payload, raw: true }, { orgId: 'example-org' }))
      await tick()
      expect(t.lastSent()).toMatchObject({
        type: 'decision/preview/result',
        payload: {
          evaluation: result,
          rawRequest: { text: '{"model":"jev-latest"}', truncated: false },
          rawResponse: { truncated: true }
        }
      })
      // An older Control Plane parses neither the provider's message nor the unknown_model reason.
      const rejected = { status: 'unavailable', reason: 'unknown_model', detail: 'Model example-1 does not exist' }
      decisionEvaluator.evaluate.mockResolvedValue(rejected as never)
      t.pushInbound(frame('decision/preview', payload, { orgId: 'example-org' }))
      await tick()
      expect(t.lastSent().payload).toEqual({ evaluation: { status: 'unavailable', reason: 'unsupported_input' } })
      t.pushInbound(frame('decision/preview', { ...payload, unavailableDetail: true }, { orgId: 'example-org' }))
      await tick()
      expect(t.lastSent().payload).toEqual({ evaluation: rejected })
      t.pushInbound(frame('decision/catalog', {}, { orgId: 'example-org' }))
      await tick()
      expect(t.lastSent()).toMatchObject({
        type: 'decision/catalog/result',
        orgId: 'example-org',
        payload: {
          providers: [
            { id: 'typesafe', cloudAvailable: false },
            { id: 'openai', cloudAvailable: false, models: [{ id: 'gpt-6-luna' }] },
            { id: 'openrouter', cloudAvailable: false }
          ]
        }
      })
    } finally {
      await client.stop()
    }
  })

  it('leases organization-scoped provider credentials, invalidates updates, and cancels pending requests', async () => {
    const unsupported = await readyClient()
    await expect(
      unsupported.client.requestProviderCredentials({ agentId: CRON_AGENT_ID, provider: 'typesafe' })
    ).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
    expect(unsupported.t.sent).toHaveLength(0)
    const { client, t } = await readyClient(
      { orgForAgent: () => 'example-org' },
      [PROVIDER_CREDENTIALS_V1_FEATURE],
      'frame'
    )
    const pending = client.requestProviderCredentials({ agentId: CRON_AGENT_ID, provider: 'typesafe' })
    const request = t.lastSent()
    expect(request).toMatchObject({
      type: 'provider-credentials/request',
      orgId: 'example-org',
      payload: { agentId: CRON_AGENT_ID, provider: 'typesafe' }
    })
    const credentials = { apiKey: 'example-provider-key', endpoint: null, headers: { 'x-extra': 'example-header' } }
    t.pushInbound(
      JSON.stringify(
        buildEnvelope('provider-credentials/reply', { credentials }, { corr: request.id, orgId: 'example-org' })
      )
    )
    await expect(pending).resolves.toEqual({ credentials })
    const sent = t.sent.length
    await expect(client.requestProviderCredentials({ agentId: CRON_AGENT_ID, provider: 'typesafe' })).resolves.toEqual({
      credentials
    })
    expect(t.sent).toHaveLength(sent)
    t.pushInbound(frame('provider-credentials/changed', { provider: 'typesafe' }, { orgId: 'example-org' }))
    const abort = new AbortController()
    const cancelled = client.requestProviderCredentials({ agentId: CRON_AGENT_ID, provider: 'typesafe' }, abort.signal)
    abort.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    await client.stop()
    await unsupported.client.stop()
  })

  it('expires cached absence and rejects reads raced by invalidation or changed agent scope', async () => {
    let orgId = 'example-org'
    const { client, t, clock } = await readyClient(
      { orgForAgent: () => orgId },
      [PROVIDER_CREDENTIALS_V1_FEATURE],
      'frame'
    )
    const payload = { agentId: CRON_AGENT_ID, provider: 'typesafe' as const }
    const read = client.requestProviderCredentials(payload)
    t.pushInbound(frame('provider-credentials/reply', { credentials: null }, { corr: t.lastSent().id, orgId }))
    await expect(read).resolves.toEqual({ credentials: null })
    const sent = t.sent.length
    await expect(client.requestProviderCredentials(payload)).resolves.toEqual({ credentials: null })
    expect(t.sent).toHaveLength(sent)
    clock.advance(60_000)
    const expired = client.requestProviderCredentials(payload)
    const request = t.lastSent()
    expect(request.type).toBe('provider-credentials/request')
    t.pushInbound(frame('provider-credentials/changed', { provider: 'typesafe' }, { orgId }))
    t.pushInbound(frame('provider-credentials/reply', { credentials: null }, { corr: request.id, orgId }))
    await expect(expired).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
    const changed = client.requestProviderCredentials(payload)
    const changedRequest = t.lastSent()
    orgId = 'another-org'
    t.pushInbound(
      frame('provider-credentials/reply', { credentials: null }, { corr: changedRequest.id, orgId: 'example-org' })
    )
    await expect(changed).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
    await client.stop()
  })

  it('asks for provider credentials again when the control plane is slow to answer', async () => {
    const orgId = 'example-org'
    const { client, t, clock } = await readyClient(
      { orgForAgent: () => orgId },
      [PROVIDER_CREDENTIALS_V1_FEATURE],
      'frame'
    )
    const read = client.requestProviderCredentials({ agentId: CRON_AGENT_ID, provider: 'typesafe' })
    read.catch(() => undefined)
    const request = t.lastSent()
    const sent = t.sent.length
    clock.advance(5_000)
    expect(t.sent).toHaveLength(sent + 1)
    expect(t.lastSent()).toEqual(request)
    t.pushInbound(frame('provider-credentials/reply', { credentials: null }, { corr: request.id, orgId }))
    await expect(read).resolves.toEqual({ credentials: null })
    await client.stop()
  })

  it('asks the Control Plane every time for a request that names its purpose, and keeps its answer out of the cache', async () => {
    const orgId = 'example-org'
    const { client, t } = await readyClient({ orgForAgent: () => orgId }, [PROVIDER_CREDENTIALS_V1_FEATURE], 'frame')
    const plain = { agentId: CRON_AGENT_ID, provider: 'openai' as const }
    const voice = { ...plain, purpose: 'webchat-voice' as const }
    const credentials = { apiKey: 'example-provider-key', endpoint: null, headers: {} }
    const cachedRead = client.requestProviderCredentials(plain)
    t.pushInbound(frame('provider-credentials/reply', { credentials }, { corr: t.lastSent().id, orgId }))
    await expect(cachedRead).resolves.toEqual({ credentials })
    // The cached credential does not answer for voice input: the budget is the Control Plane's to check on each clip.
    const off = client.requestProviderCredentials(voice)
    expect(t.lastSent()).toMatchObject({ type: 'provider-credentials/request', payload: voice })
    t.pushInbound(frame('provider-credentials/reply', { credentials: null }, { corr: t.lastSent().id, orgId }))
    await expect(off).resolves.toEqual({ credentials: null })
    // An organization with voice input off is answered as one with no credential, which must not become what another read gets.
    const sent = t.sent.length
    await expect(client.requestProviderCredentials(plain)).resolves.toEqual({ credentials })
    expect(t.sent).toHaveLength(sent)
    const limited = client.requestProviderCredentials(voice)
    expect(t.sent).toHaveLength(sent + 1)
    t.pushInbound(
      frame('error', { code: 'RATE_LIMITED', message: 'used', retryable: false }, { corr: t.lastSent().id, orgId })
    )
    await expect(limited).rejects.toMatchObject({ code: 'RATE_LIMITED' })
    await client.stop()
  })

  it('negotiates Decision reads and sends only agent-scoped configuration identifiers', async () => {
    const unsupported = await readyClient()
    await expect(unsupported.client.decisionList({ requesterAgentId: CRON_AGENT_ID, limit: 10 })).rejects.toThrow(
      'does not support'
    )
    await expect(
      unsupported.client.decisionGet({ requesterAgentId: CRON_AGENT_ID, decisionId: MOVE_ID })
    ).rejects.toThrow('does not support')
    expect(unsupported.t.sent).toHaveLength(0)
    const { client, t } = await readyClient({ orgForAgent: () => 'example-org' }, [DECISION_TOOLS_V1_FEATURE], 'frame')
    const listed = client.decisionList({ requesterAgentId: CRON_AGENT_ID, query: 'Reply', limit: 10 })
    const listReq = t.lastSent()
    expect(listReq).toMatchObject({
      type: 'decision/list',
      orgId: 'example-org',
      payload: { requesterAgentId: CRON_AGENT_ID, query: 'Reply', limit: 10 }
    })
    t.pushInbound(
      frame('decision/list/result', { items: [], nextCursor: null }, { corr: listReq.id, orgId: 'example-org' })
    )
    await expect(listed).resolves.toEqual({ items: [], nextCursor: null })
    const read = client.decisionGet({ requesterAgentId: CRON_AGENT_ID, decisionId: MOVE_ID })
    const getReq = t.lastSent()
    expect(getReq).toMatchObject({
      type: 'decision/get',
      orgId: 'example-org',
      payload: { requesterAgentId: CRON_AGENT_ID, decisionId: MOVE_ID }
    })
    t.pushInbound(frame('decision/get/result', { decision: null }, { corr: getReq.id, orgId: 'example-org' }))
    await expect(read).resolves.toEqual({ decision: null })
    await client.stop()
    await unsupported.client.stop()
  })

  it('tracks additive CP features negotiated through register/ok', async () => {
    const { client } = await readyClient({}, ['hook-report-ack-v1', 'gitcred-actions-v1'])
    expect(client.supportsServerFeature('gitcred-actions-v1')).toBe(true)
    expect(client.supportsServerFeature('future-feature')).toBe(false)
  })

  it('emits body-free session activity only when the CP negotiated live tails', async () => {
    const activity = {
      sessionId: 'session-live',
      agentId: CRON_AGENT_ID,
      revision: '12',
      ts: '2026-07-27T00:00:00.000Z'
    }
    const current = await readyClient({}, [SESSION_LIVE_TAIL_FEATURE])
    current.client.emitSessionActivity(activity)
    expect(JSON.parse(current.t.sent[0]!)).toMatchObject({
      type: 'event/session-activity',
      payload: activity
    })

    const legacy = await readyClient({}, [])
    legacy.client.emitSessionActivity(activity)
    expect(legacy.t.sent).toHaveLength(0)
  })

  it('sends agent/skill-status only to a CP that stores it', async () => {
    const status = {
      agentId: CRON_AGENT_ID,
      failed: [{ name: 'other-host', code: 'sha_fetch_refused' as const }],
      ts: '2026-07-27T00:00:00.000Z'
    }
    const current = await readyClient({}, [AGENT_SKILL_STATUS_V1_FEATURE])
    current.client.emitAgentSkillStatus(status)
    expect(JSON.parse(current.t.sent[0]!)).toMatchObject({ type: 'agent/skill-status', payload: status })

    const legacy = await readyClient({}, [])
    legacy.client.emitAgentSkillStatus(status)
    expect(legacy.t.sent).toHaveLength(0)
  })

  it('sends usage/webchat-voice only to a CP that adds it, and says whether it left', async () => {
    const report = {
      reportId: '99999999-9999-4999-8999-999999999999',
      agentId: CRON_AGENT_ID,
      day: '2026-07-27',
      calls: 2,
      billedSeconds: 14.5
    }
    const current = await readyClient({}, [WEBCHAT_VOICE_USAGE_V1_FEATURE])
    expect(current.client.emitWebchatVoiceUsage(report)).toBe('sent')
    const sent = JSON.parse(current.t.sent[0]!)
    expect(sent).toMatchObject({ type: 'usage/webchat-voice', payload: report })
    // The report names an agent and never an organization.
    expect(Object.keys(sent.payload).sort()).toEqual(['agentId', 'billedSeconds', 'calls', 'day', 'reportId'])

    const legacy = await readyClient({}, [])
    expect(legacy.client.emitWebchatVoiceUsage(report)).toBe('unsupported')
    expect(legacy.t.sent).toHaveLength(0)

    // A dropped link takes nothing: the caller keeps the report and sends it later.
    current.t.simulateClose(1006, 'gone')
    expect(current.client.emitWebchatVoiceUsage(report)).toBe('unavailable')
    expect(current.t.sent).toHaveLength(1)
  })

  it('stamps agent-scoped outbound frames with orgId in frame organization mode', async () => {
    const { t, client } = await readyClient(
      { orgForAgent: (agentId) => (agentId === CRON_AGENT_ID ? 'org-1' : undefined) },
      [SESSION_LIVE_TAIL_FEATURE],
      'frame'
    )

    client.emitSessionActivity({
      sessionId: 'session-live',
      agentId: CRON_AGENT_ID,
      revision: '12',
      ts: '2026-07-27T00:00:00.000Z'
    })

    expect(JSON.parse(t.sent[0]!)).toMatchObject({ type: 'event/session-activity', orgId: 'org-1' })
  })

  it('keeps hook/report correlated until the CP durably ACKs it', async () => {
    const { t, client } = await readyClient()
    let settled = false
    const reporting = client
      .emitHookReport({
        hookId: '11111111-1111-4111-8111-111111111111',
        agentId: CRON_AGENT_ID,
        deliveryKey: 'delivery-1',
        status: 'success'
      })
      .then(() => {
        settled = true
      })
    const request = t.lastSent()
    expect(request.type).toBe('hook/report')
    await tick()
    expect(settled).toBe(false)

    t.pushInbound(JSON.stringify(buildEnvelope('ack', { ok: true }, { corr: request.id })))
    await reporting
    expect(settled).toBe(true)
  })

  it('emits a heartbeat every heartbeatSec with the load snapshot', async () => {
    const { t, clock } = await readyClient()
    clock.advance(15000)
    const hb = JSON.parse(t.sent[0]!)
    expect(hb.type).toBe('heartbeat')
    expect(hb.payload.load).toEqual({ cpu: 0.1, mem: 0.2, agents: 1 })
    expect(hb.payload.activeSessions).toBe(2)
  })

  it('surfaces the degradedScopes dep in the heartbeat payload', async () => {
    const { t, clock } = await readyClient({ degradedScopes: () => ['x'] })
    clock.advance(15000)
    const hb = JSON.parse(t.sent[0]!)
    expect(hb.type).toBe('heartbeat')
    expect(hb.payload.degradedScopes).toEqual(['x'])
  })

  it('defaults degradedScopes to [] when no dep is provided', async () => {
    const { t, clock } = await readyClient()
    clock.advance(15000)
    const hb = JSON.parse(t.sent[0]!)
    expect(hb.payload.degradedScopes).toEqual([])
  })

  it('applies config/push (no reply — it is an EVT)', async () => {
    const { t, configApply } = await readyClient()
    t.pushInbound(frame('config/push', { keys: { 'logging.level': 'debug' } }, { epoch: 5 }))
    expect(configApply.applyConfigPush).toHaveBeenCalledWith({ 'logging.level': 'debug' })
    expect(t.sent).toHaveLength(0)
  })

  it('upserts a cron and acks ok', async () => {
    const { t, configApply } = await readyClient()
    const f = JSON.parse(
      frame(
        'cron/upsert',
        {
          cronId: CRON_ID,
          agentId: CRON_AGENT_ID,
          schedule: '0 * * * *',
          timezone: 'UTC',
          target: { channel: 'C1' },
          trigger: 'hi',
          enabled: true
        },
        { epoch: 5 }
      )
    )
    t.pushInbound(JSON.stringify(f))
    expect(configApply.upsertCron).toHaveBeenCalled()
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('ack')
    expect(ack.payload.ok).toBe(true)
    expect(ack.corr).toBe(f.id)
  })

  it('cron/run acks with the configApply verdict (console "Run now")', async () => {
    const { t, configApply } = await readyClient({
      configApply: { runCron: vi.fn(() => ({ ok: false, reason: 'unknown cron' })) } as any
    })
    const f = JSON.parse(frame('cron/run', { cronId: CRON_ID }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    expect(configApply.runCron).toHaveBeenCalledWith(CRON_ID)
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('ack')
    expect(ack.corr).toBe(f.id)
    expect(ack.payload).toEqual({ ok: false, reason: 'unknown cron' })
  })

  it('daemon/runtimes/probe starts a probe and acks where the deployment takes requests', async () => {
    const runtimeProbe = vi.fn()
    const { t } = await readyClient({ runtimeProbe })
    const f = JSON.parse(frame('daemon/runtimes/probe', {}, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    expect(runtimeProbe).toHaveBeenCalledOnce()
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('ack')
    expect(ack.corr).toBe(f.id)
    expect(ack.payload).toEqual({ ok: true })
  })

  it('daemon/runtimes/probe is refused, not ignored, where the deployment takes no requests', async () => {
    const { t } = await readyClient()
    const f = JSON.parse(frame('daemon/runtimes/probe', {}, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('ack')
    expect(ack.payload.ok).toBe(false)
  })

  it('errors a cron with a bad schedule', async () => {
    const { t } = await readyClient({
      configApply: {
        upsertCron: () => {
          throw new Error('bad cron')
        }
      } as any
    })
    const f = JSON.parse(
      frame(
        'cron/upsert',
        {
          cronId: CRON_ID,
          agentId: CRON_AGENT_ID,
          schedule: 'not-a-cron',
          timezone: 'UTC',
          target: { channel: 'C1' },
          trigger: 'hi',
          enabled: true
        },
        { epoch: 5 }
      )
    )
    t.pushInbound(JSON.stringify(f))
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.corr).toBe(f.id)
  })

  it('applies route/assign (no longer a no-op) and acks ok', async () => {
    const { t, configApply } = await readyClient()
    const f = JSON.parse(
      frame(
        'route/assign',
        {
          sessionKey: SESSION_KEY,
          agentId: DAEMON_ID,
          workspaceId: DAEMON_ID,
          bindRules: [{ match: { kind: 'auto' } }]
        },
        { epoch: 5 }
      )
    )
    t.pushInbound(JSON.stringify(f))
    expect(configApply.applyRouteAssign).toHaveBeenCalled()
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('route/assign/ack')
    expect(ack.payload.ok).toBe(true)
    expect(ack.corr).toBe(f.id)
  })

  it('applies agent/upsert and replies after the live reconcile barrier', async () => {
    const { t, configApply } = await readyClient()
    t.pushInbound(
      frame(
        'agent/upsert',
        { agentId: DAEMON_ID, spec: { name: 'helper', model: 'opus' } },
        { epoch: 5, agentId: DAEMON_ID }
      )
    )
    // Legacy payloads still receive the inbound collection default, but the
    // outbound list remains absent with its optional policy so a mixed-version
    // update cannot clear an existing selected allow-list. skills defaults to [].
    expect(configApply.applyAgentUpsert).toHaveBeenCalledWith({
      agentId: DAEMON_ID,
      spec: {
        name: 'helper',
        model: 'opus',
        mcpServers: [],
        skills: [],
        managedSkills: [],
        allowedCallerAgentIds: []
      }
    })
    await vi.waitFor(() => expect(t.sent).toHaveLength(1))
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('ack')
    expect(ack.payload.ok).toBe(true)
  })

  it('applies agent/remove (EVT, no reply)', async () => {
    const { t, configApply } = await readyClient()
    t.pushInbound(frame('agent/remove', { agentId: DAEMON_ID }, { epoch: 5, agentId: DAEMON_ID }))
    await tick()
    expect(configApply.applyAgentRemove).toHaveBeenCalledWith(DAEMON_ID)
    expect(t.sent).toHaveLength(0)
  })

  it('contains a synchronous agent/remove admission failure in the EVT rejection path', async () => {
    const error = vi.fn()
    const applyAgentRemove = vi.fn(() => {
      throw new Error('marker write failed')
    })
    const { t } = await readyClient({
      configApply: { applyAgentRemove } as any,
      log: { ...silent, error }
    })

    t.pushInbound(frame('agent/remove', { agentId: DAEMON_ID }, { epoch: 5, agentId: DAEMON_ID }))
    await tick()

    expect(applyAgentRemove).toHaveBeenCalledWith(DAEMON_ID)
    expect(error).toHaveBeenCalledWith('cp: agent/remove failed closed: marker write failed')
    expect(t.sent).toHaveLength(0)
  })

  it('detaches an agent and replies with the lifecycle ACK', async () => {
    const { t, configApply } = await readyClient()
    const payload = { agentId: DAEMON_ID, moveId: MOVE_ID }
    const f = JSON.parse(frame('agent/detach', payload, { epoch: 5, agentId: DAEMON_ID }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(configApply.applyAgentDetach).toHaveBeenCalledWith(payload)
    expect(JSON.parse(t.sent[0]!)).toMatchObject({ type: 'ack', corr: f.id, payload: { ok: true } })
  })

  it('activates an agent and preserves a negative lifecycle ACK', async () => {
    const { t, configApply } = await readyClient({
      configApply: { applyAgentActivate: vi.fn(async () => ({ ok: false, reason: 'runtime unavailable' })) } as any
    })
    const payload = { agentId: DAEMON_ID, moveId: MOVE_ID, spec: { name: 'helper' }, integrations: [], crons: [] }
    const f = JSON.parse(frame('agent/activate', payload, { epoch: 5, agentId: DAEMON_ID }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(configApply.applyAgentActivate).toHaveBeenCalledWith({
      ...payload,
      spec: { name: 'helper', mcpServers: [], skills: [], managedSkills: [], allowedCallerAgentIds: [] }
    })
    expect(JSON.parse(t.sent[0]!)).toMatchObject({
      type: 'ack',
      corr: f.id,
      payload: { ok: false, reason: 'runtime unavailable' }
    })
  })

  it('applies route/update (EVT, no reply)', async () => {
    const { t, configApply } = await readyClient()
    t.pushInbound(
      frame('route/update', { routingEpoch: 2, rules: [{ match: { kind: 'dm' }, agentId: DAEMON_ID }] }, { epoch: 5 })
    )
    expect(configApply.applyRouteUpdate).toHaveBeenCalled()
    expect(t.sent).toHaveLength(0)
  })

  it('applies relay/roster (EVT, no reply) → converge the relay dial set (shared-bot-relay.md §5)', async () => {
    const { t, configApply } = await readyClient()
    const relays = [{ relayId: DAEMON_ID, url: 'wss://relay-0.example.test' }]
    t.pushInbound(frame('relay/roster', { relays }, { epoch: 5 }))
    expect(configApply.applyRelayRoster).toHaveBeenCalledWith(relays)
    expect(t.sent).toHaveLength(0)
  })

  it('rejects a stale-epoch control frame with STALE_EPOCH', async () => {
    const { t } = await readyClient() // sessionEpoch = 5
    const f = JSON.parse(frame('config/push', { keys: {} }, { epoch: 4 }))
    t.pushInbound(JSON.stringify(f))
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.payload.code).toBe('STALE_EPOCH')
  })

  it('launches an agent and replies agent/launched', async () => {
    const { t, configApply } = await readyClient()
    const f = JSON.parse(
      frame(
        'agent/launch',
        {
          agentId: DAEMON_ID,
          runtime: 'claude',
          workspaceId: DAEMON_ID,
          capabilities: [],
          spec: { name: 'helper' },
          mode: 'long_lived'
        },
        { epoch: 5 }
      )
    )
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(configApply.applyAgentLaunch).toHaveBeenCalled()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('agent/launched')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.agentId).toBe(DAEMON_ID)
  })

  it('stops an agent and acks ok', async () => {
    const { t, configApply } = await readyClient()
    const f = JSON.parse(
      frame('agent/stop', { agentId: DAEMON_ID, launchId: DAEMON_ID, reason: 'rebalance' }, { epoch: 5 })
    )
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(configApply.applyAgentStop).toHaveBeenCalled()
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('ack')
    expect(ack.payload.ok).toBe(true)
    expect(ack.corr).toBe(f.id)
  })

  it('replies workspace/write/ok from the scratch workspace file seam', async () => {
    const write = vi.fn(async () => ({
      agentId: 'a1',
      path: 'notes.md',
      size: 7,
      mtime: '2026-06-26T00:01:00.000Z'
    }))
    const { t, workspaceRead } = await readyClient({ workspaceRead: { write } as any })
    const payload = {
      agentId: 'a1',
      path: 'notes.md',
      contentBase64: Buffer.from('updated').toString('base64'),
      ifMatchMtime: '2026-06-26T00:00:00.000Z'
    }
    const f = JSON.parse(frame('workspace/write', payload, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceRead.write).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/write/ok')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.size).toBe(7)
  })

  it('replies workspace/delete/ok from the scratch workspace file seam', async () => {
    const del = vi.fn(async () => ({ agentId: 'a1', path: 'notes.md' }))
    const { t, workspaceRead } = await readyClient({ workspaceRead: { delete: del } as any })
    const payload = {
      agentId: 'a1',
      path: 'notes.md',
      ifMatchMtime: '2026-06-26T00:00:00.000Z'
    }
    const f = JSON.parse(frame('workspace/delete', payload, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceRead.delete).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/delete/ok')
    expect(rep.corr).toBe(f.id)
  })

  it('replies workspace/mkdir/ok from the scratch workspace file seam', async () => {
    const mkdir = vi.fn(async () => ({ agentId: 'a1', path: 'skills/reference' }))
    const { t, workspaceRead } = await readyClient({ workspaceRead: { mkdir } as any })
    const payload = { agentId: 'a1', path: 'skills/reference' }
    const f = JSON.parse(frame('workspace/mkdir', payload, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceRead.mkdir).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/mkdir/ok')
    expect(rep.corr).toBe(f.id)
  })

  it('replies workspace/gitstatus/result from the workspaceGit seam', async () => {
    const status = vi.fn(async () => ({
      agentId: 'a1',
      isRepo: true,
      clean: false,
      branch: 'main',
      ahead: 0,
      behind: 2,
      files: [{ path: 'src/x.ts', index: ' ', workingDir: 'M' }]
    }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { status } as any })
    const f = JSON.parse(frame('workspace/gitstatus', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceGit.status).toHaveBeenCalledWith('a1', undefined, undefined)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitstatus/result')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.clean).toBe(false)
    expect(rep.payload.behind).toBe(2)
  })

  it('forwards the repo scope of a gitstatus / gitpull to the seam', async () => {
    const status = vi.fn(async () => ({ agentId: 'a1', isRepo: true, clean: true }))
    const scoped = await readyClient({ workspaceGit: { status } as any })
    scoped.t.pushInbound(frame('workspace/gitstatus', { agentId: 'a1', repo: 'acme/infra' }, { epoch: 5 }))
    await tick()
    expect(scoped.workspaceGit.status).toHaveBeenCalledWith('a1', undefined, 'acme/infra')

    const pull = vi.fn(async () => ({ agentId: 'a1', isRepo: true, ok: true }))
    const pulled = await readyClient({ workspaceGit: { pull } as any })
    pulled.t.pushInbound(frame('workspace/gitpull', { agentId: 'a1', repo: 'acme/infra' }, { epoch: 5 }))
    await tick()
    expect(pulled.workspaceGit.pull).toHaveBeenCalledWith('a1', 'acme/infra')
  })

  it('replies workspace/gitpull/result (a failed pull is data, not an error)', async () => {
    const pull = vi.fn(async () => ({ agentId: 'a1', isRepo: true, ok: false, detail: 'pull timed out' }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { pull } as any })
    const f = JSON.parse(frame('workspace/gitpull', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceGit.pull).toHaveBeenCalledWith('a1', undefined)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitpull/result')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.ok).toBe(false)
    expect(rep.payload.detail).toBe('pull timed out')
  })

  it('replies workspace/gitdiff/result and forwards the whole scoped request', async () => {
    const diff = vi.fn(async () => ({
      agentId: 'a1',
      path: 'src/x.ts',
      isRepo: true,
      exists: true,
      diff: '@@ -1 +1 @@\n-a\n+b\n',
      truncated: true
    }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { diff } as any })
    const payload = { agentId: 'a1', sessionId: 'acp-1', path: 'src/x.ts', staged: true }
    const f = JSON.parse(frame('workspace/gitdiff', payload, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceGit.diff).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitdiff/result')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.diff).toContain('@@ -1 +1 @@')
    expect(rep.payload.truncated).toBe(true)
  })

  it('replies workspace/gitdiff/result for a binary path (data, not an error)', async () => {
    const diff = vi.fn(async () => ({ agentId: 'a1', path: 'logo.png', isRepo: true, exists: true, binary: true }))
    const { t } = await readyClient({ workspaceGit: { diff } as any })
    const f = JSON.parse(frame('workspace/gitdiff', { agentId: 'a1', path: 'logo.png', staged: false }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitdiff/result')
    expect(rep.payload.binary).toBe(true)
    expect(rep.payload.diff).toBeUndefined()
  })

  it('replies workspace/gitlog/result from the workspaceGit seam', async () => {
    const log = vi.fn(async () => ({
      agentId: 'a1',
      isRepo: true,
      tracking: 'origin/main',
      truncated: false,
      commits: [
        {
          sha: 'a'.repeat(40),
          shortSha: 'aaaaaaa',
          subject: 'Add the dock',
          author: 'Ada Lovelace',
          committedAt: '2026-07-02T07:00:00+00:00',
          pushed: false
        }
      ]
    }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { log } as any })
    const payload = { agentId: 'a1', sessionId: 'acp-1', limit: 20 }
    const f = JSON.parse(frame('workspace/gitlog', payload, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(workspaceGit.log).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitlog/result')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.commits[0].pushed).toBe(false)
    expect(rep.payload.tracking).toBe('origin/main')
  })

  it('replies workspace/gitstage/result and workspace/gitunstage/result with the FRESH status', async () => {
    const staged = {
      agentId: 'a1',
      isRepo: true,
      clean: false,
      branch: 'main',
      files: [{ path: 'src/x.ts', index: 'M', workingDir: ' ' }]
    }
    const stage = vi.fn(async () => staged)
    const unstage = vi.fn(async () => ({ ...staged, files: [{ path: 'src/x.ts', index: ' ', workingDir: 'M' }] }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { stage, unstage } as any })

    const payload = { agentId: 'a1', sessionId: 'acp-1', paths: ['src/x.ts'] }
    t.pushInbound(frame('workspace/gitstage', payload, { epoch: 5 }))
    await tick()
    expect(workspaceGit.stage).toHaveBeenCalledWith(payload)
    const stageRep = JSON.parse(t.sent[0]!)
    expect(stageRep.type).toBe('workspace/gitstage/result')
    expect(stageRep.payload.files[0].index).toBe('M')

    t.sent.length = 0
    t.pushInbound(frame('workspace/gitunstage', payload, { epoch: 5 }))
    await tick()
    expect(workspaceGit.unstage).toHaveBeenCalledWith(payload)
    const unstageRep = JSON.parse(t.sent[0]!)
    expect(unstageRep.type).toBe('workspace/gitunstage/result')
    expect(unstageRep.payload.files[0].workingDir).toBe('M')
  })

  it('replies workspace/gitcommit/result (a refusal is data, not an error frame)', async () => {
    const commit = vi.fn(async () => ({
      agentId: 'a1',
      isRepo: true,
      ok: false,
      reason: 'no-identity' as const,
      detail: 'no registered identity'
    }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { commit } as any })
    const payload = { agentId: 'a1', sessionId: 'acp-1', message: 'feat: x' }
    t.pushInbound(frame('workspace/gitcommit', payload, { epoch: 5 }))
    await tick()
    expect(workspaceGit.commit).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitcommit/result')
    expect(rep.payload.ok).toBe(false)
    expect(rep.payload.reason).toBe('no-identity')
  })

  it('replies workspace/gitpush/result (a diverged branch is data, not an error frame)', async () => {
    const push = vi.fn(async () => ({
      agentId: 'a1',
      isRepo: true,
      ok: false,
      ahead: 2,
      reason: 'diverged' as const,
      detail: 'pull first'
    }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { push } as any })
    const payload = { agentId: 'a1', sessionId: 'acp-1' }
    t.pushInbound(frame('workspace/gitpush', payload, { epoch: 5 }))
    await tick()
    expect(workspaceGit.push).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitpush/result')
    expect(rep.payload.reason).toBe('diverged')
    expect(rep.payload.ahead).toBe(2)
  })

  it('replies workspace/gitmessage/result, and a runtime that declines is data', async () => {
    const message = vi.fn(async () => ({ agentId: 'a1', ok: true, message: 'feat(dock): draft it' }))
    const { t, workspaceGit } = await readyClient({ workspaceGit: { message } as any })
    const payload = { agentId: 'a1', sessionId: 'acp-1' }
    t.pushInbound(frame('workspace/gitmessage', payload, { epoch: 5 }))
    await tick()
    expect(workspaceGit.message).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/gitmessage/result')
    expect(rep.payload.message).toBe('feat(dock): draft it')
  })

  it('replies workspace/repocheck/result, and an unreadable repository is data', async () => {
    const checkRepo = vi.fn(async () => ({ agentId: 'a1', ok: false, credential: 'managed', reason: 'not-found' }))
    const { t } = await readyClient({ workspaceGit: { checkRepo } as any })
    const payload = { agentId: 'a1', repo: 'acme/infra' }
    t.pushInbound(frame('workspace/repocheck', payload, { epoch: 5 }))
    await tick()
    expect(checkRepo).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('workspace/repocheck/result')
    expect(rep.payload.reason).toBe('not-found')
  })

  it('joins a RETRANSMITTED gitmessage REQ into the pass it already started', async () => {
    // The correlator re-sends identical bytes when a REP is slow, and a model pass is always slower
    // than one ack window — running it again would bill the press twice.
    let release!: (value: { agentId: string; ok: boolean; message: string }) => void
    const message = vi.fn(
      () => new Promise<{ agentId: string; ok: boolean; message: string }>((resolve) => (release = resolve))
    )
    const { t } = await readyClient({ workspaceGit: { message } as any })
    const req = frame('workspace/gitmessage', { agentId: 'a1' }, { epoch: 5 })
    t.pushInbound(req)
    t.pushInbound(req) // the retransmit: same id, same bytes
    await tick()
    expect(message).toHaveBeenCalledTimes(1)

    release({ agentId: 'a1', ok: true, message: 'feat: once' })
    await tick()
    // Both arrivals are answered, and the second one does NOT start a pass of its own.
    const reps = t.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === 'workspace/gitmessage/result')
    expect(reps).toHaveLength(2)
    expect(new Set(reps.map((f) => f.corr)).size).toBe(1)
    expect(message).toHaveBeenCalledTimes(1)

    // The entry is released once it settles, so a later press with a fresh id runs a fresh pass.
    t.pushInbound(frame('workspace/gitmessage', { agentId: 'a1' }, { epoch: 5 }))
    await tick()
    expect(message).toHaveBeenCalledTimes(2)
  })

  it('maps a busy-agent CONFLICT on a git write to CONFLICT with its reason', async () => {
    // The coordinator's refusal — the console renders "the agent is working", not a failure.
    const { t } = await readyClient({
      workspaceGit: {
        commit: async () => {
          throw new WorkspaceConflictError('the agent is working in this workspace; retry when it is idle')
        }
      } as any
    })
    const f = JSON.parse(frame('workspace/gitcommit', { agentId: 'a1', message: 'feat: x' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.corr).toBe(f.id)
    expect(err.payload.code).toBe('CONFLICT')
    expect(err.payload.details).toEqual({ reason: 'stale' })
  })

  it('carries the violation REASON in the error frame details (400-able, not an opaque 503)', async () => {
    const { t } = await readyClient({
      workspaceRead: {
        read: async () => {
          throw new WorkspaceViolationError('path escapes the workspace root', 'path-escape')
        }
      } as any
    })
    const f = JSON.parse(frame('workspace/read', { agentId: 'a1', path: '../x', offset: 0, limit: 10 }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.payload.code).toBe('BAD_PAYLOAD')
    expect(err.payload.details).toEqual({ reason: 'path-escape' })
  })

  it('refuses a memory read of a sleeping sandbox with the same reason the workspace reader carries', async () => {
    // The memory tree of a cluster agent is on its sandbox volume: the CP maps this reason to the
    // transient 503 + code the console answers by waking the sandbox, not to a bad request.
    const { t } = await readyClient({
      memoryReader: {
        list: async () => {
          throw new MemorySandboxUnavailableError('agent "a1" has no running sandbox, so its memory cannot be reached')
        }
      } as any
    })
    const f = JSON.parse(frame('memory/list', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.corr).toBe(f.id)
    expect(err.payload.code).toBe('BAD_PAYLOAD')
    expect(err.payload.details).toEqual({ reason: 'sandbox-unavailable' })
  })

  it('refuses a control-plane home that is out of reach with its own reason, and shows a misrouted change-log page as a bug', async () => {
    // Every home reason is "not now" for the console and rides the same shape, so the CP answers 503 with it; a page
    // of a change log the home keeps itself was routed to the wrong side — that is INTERNAL, with the message, not an empty page.
    const warn = vi.fn()
    const { t } = await readyClient({
      log: { ...silent, warn },
      memoryReader: {
        list: async () => {
          throw new MemoryHomeUnavailableError(
            'migrating',
            'agent "a1" keeps its memory in the Control Plane, which is still receiving the copy of its tree'
          )
        },
        history: async () => {
          throw new MemoryHistoryNotLocalError("this store's change log is kept by its memory home")
        }
      } as any
    })
    const list = JSON.parse(frame('memory/list', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(list))
    await tick()
    const refused = JSON.parse(t.sent[0]!)
    expect(refused.type).toBe('error')
    expect(refused.corr).toBe(list.id)
    expect(refused.payload.code).toBe('BAD_PAYLOAD')
    expect(refused.payload.details).toEqual({ reason: 'migrating' })
    expect(refused.payload.message).toContain('still receiving the copy')

    const history = JSON.parse(frame('memory/history', { agentId: 'a1', path: 'notes.md', limit: 5 }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(history))
    await tick()
    const bug = JSON.parse(t.sent[1]!)
    expect(bug.type).toBe('error')
    expect(bug.corr).toBe(history.id)
    expect(bug.payload.code).toBe('INTERNAL')
    expect(bug.payload.message).toContain('change log is kept by its memory home')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('memory/history failed'))
  })

  it('refuses a daemon home on a pool member with pool-daemon-home, the same 503 shape as every other home reason', async () => {
    const { t } = await readyClient({
      memoryReader: {
        list: async () => {
          throw new MemoryHomeUnavailableError(
            'pool-daemon-home',
            'agent "a1" has a daemon memory home, but the pool keeps memory in the Control Plane: waiting for the binding to be flipped (homeMigration)'
          )
        }
      } as any
    })
    const list = JSON.parse(frame('memory/list', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(list))
    await tick()
    const refused = JSON.parse(t.sent[0]!)
    expect(refused.type).toBe('error')
    expect(refused.corr).toBe(list.id)
    expect(refused.payload.code).toBe('BAD_PAYLOAD')
    expect(refused.payload.details).toEqual({ reason: 'pool-daemon-home' })
    expect(refused.payload.message).toContain('homeMigration')
  })

  it('answers a place-layer clear with whether there was one, and nothing else', async () => {
    const clearChannel = vi.fn(async (req: { agentId: string; channelKey: string }) => ({ ...req, cleared: true }))
    const { t } = await readyClient({ memoryReader: { clearChannel } as any })
    const f = JSON.parse(frame('memory/channel/clear', { agentId: 'a1', channelKey: 'place-1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('memory/channel/clear/ok')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload).toEqual({ agentId: 'a1', channelKey: 'place-1', cleared: true })
    expect(clearChannel).toHaveBeenCalledWith({ agentId: 'a1', channelKey: 'place-1' })
  })

  it('maps an unknown-agent workspace git violation to BAD_PAYLOAD', async () => {
    const { t } = await readyClient({
      workspaceGit: {
        status: async () => {
          throw new WorkspaceViolationError('unknown agent "nope"', 'unknown-agent')
        }
      } as any
    })
    const f = JSON.parse(frame('workspace/gitstatus', { agentId: 'nope' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.corr).toBe(f.id)
    expect(err.payload.code).toBe('BAD_PAYLOAD')
    expect(err.payload.details).toEqual({ reason: 'unknown-agent' })
  })

  it('replies task/list/result from the taskReader seam', async () => {
    const list = vi.fn(async () => ({
      agentId: 'a1',
      sessionId: 'acp-1',
      tracked: true,
      truncated: false,
      tasks: [
        {
          id: 't1',
          description: 'Sleep 15',
          state: 'running' as const,
          subagent: false,
          startedAt: '2026-06-26T00:00:00.000Z'
        }
      ]
    }))
    const { t, taskReader } = await readyClient({ taskReader: { list } as any })
    const payload = { agentId: 'a1', sessionId: 'acp-1' }
    const f = JSON.parse(frame('task/list', payload, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(taskReader.list).toHaveBeenCalledWith(payload)
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('task/list/result')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.tasks[0].state).toBe('running')
    expect(rep.payload.tracked).toBe(true)
  })

  it('replies runtime/commands/list from what the runtime advertised over ACP', async () => {
    const commands = new RuntimeCommandsCache()
    commands.record(
      'a1',
      'acp-1',
      {
        sessionUpdate: 'available_commands_update',
        availableCommands: [{ name: 'code-review', description: 'Review the diff', input: { hint: '[pr]' } }]
      },
      Date.parse('2026-06-26T00:00:00.000Z')
    )
    const { t } = await readyClient({
      runtimeCommandsReader: createRuntimeCommandsReader(commands, (id) => id === 'a1')
    })
    const f = JSON.parse(frame('runtime/commands', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('runtime/commands/list')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload).toEqual({
      reported: true,
      updatedAt: '2026-06-26T00:00:00.000Z',
      sessionId: 'acp-1',
      commands: [{ name: 'code-review', description: 'Review the diff', hint: '[pr]', skill: false }]
    })
  })

  it('replies runtime/commands/list with reported:false before any advertisement', async () => {
    const { t } = await readyClient({
      runtimeCommandsReader: createRuntimeCommandsReader(new RuntimeCommandsCache(), () => true)
    })
    t.pushInbound(frame('runtime/commands', { agentId: 'a1' }, { epoch: 5 }))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('runtime/commands/list')
    expect(rep.payload).toEqual({ reported: false, commands: [] })
  })

  it('maps an unknown-agent task violation to BAD_PAYLOAD with its reason', async () => {
    const { t } = await readyClient({
      taskReader: {
        list: async () => {
          throw new TaskViolationError('unknown agent "nope"', 'unknown-agent')
        }
      } as any
    })
    const f = JSON.parse(frame('task/list', { agentId: 'nope', sessionId: 'acp-1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.corr).toBe(f.id)
    expect(err.payload.code).toBe('BAD_PAYLOAD')
    expect(err.payload.details).toEqual({ reason: 'unknown-agent' })
  })

  it('answers the Activity view’s reads and edits from its seam, only for the agent’s own organization', async () => {
    const agentId = CRON_AGENT_ID
    const assistantActivity = {
      read: vi.fn(async () => ({ operation: 'drafts' as const, drafts: [], truncated: false })),
      write: vi.fn(async () => ({ operation: 'delete-item' as const, found: true }))
    }
    const { client, t } = await readyClient({ assistantActivity, orgForAgent: () => 'example-org' }, [], 'frame')
    try {
      // A frame naming another organization never reaches the store.
      t.pushInbound(
        frame('assistant/activity/write', { agentId, operation: 'delete-item', itemId: 'i1' }, { orgId: 'other-org' })
      )
      await tick()
      expect(t.lastSent()).toMatchObject({ type: 'error', payload: { code: 'SCOPE_DENIED' } })
      expect(assistantActivity.write).not.toHaveBeenCalled()

      const read = JSON.parse(
        frame('assistant/activity/read', { agentId, operation: 'drafts', limit: 5 }, { orgId: 'example-org' })
      )
      t.pushInbound(JSON.stringify(read))
      await tick()
      expect(assistantActivity.read).toHaveBeenCalledWith({ agentId, operation: 'drafts', limit: 5 })
      expect(t.lastSent()).toMatchObject({
        type: 'assistant/activity/read/result',
        corr: read.id,
        orgId: 'example-org',
        payload: { operation: 'drafts', drafts: [], truncated: false }
      })

      t.pushInbound(
        frame('assistant/activity/write', { agentId, operation: 'delete-item', itemId: 'i1' }, { orgId: 'example-org' })
      )
      await tick()
      expect(assistantActivity.write).toHaveBeenCalledWith({ agentId, operation: 'delete-item', itemId: 'i1' })
      expect(t.lastSent()).toMatchObject({
        type: 'assistant/activity/write/result',
        payload: { operation: 'delete-item', found: true }
      })
    } finally {
      await client.stop()
    }
  })

  it('hands a console draft decision to the seam, only for the agent’s own organization, and replies with its outcome', async () => {
    const agentId = CRON_AGENT_ID
    const decision = { operation: 'decide-draft' as const, result: 'decided' as const, status: 'succeeded' as const }
    const assistantActivity = {
      read: vi.fn(async () => ({ operation: 'drafts' as const, drafts: [], truncated: false })),
      write: vi.fn(async () => ({ ...decision, failure: null }))
    }
    const { client, t } = await readyClient({ assistantActivity, orgForAgent: () => 'example-org' }, [], 'frame')
    const req = {
      agentId,
      operation: 'decide-draft',
      draftId: 'draft-1',
      choice: 'approve',
      decider: { userId: 'usr-editor', name: 'Grace' }
    }
    try {
      t.pushInbound(frame('assistant/activity/write', req, { orgId: 'other-org' }))
      await tick()
      expect(t.lastSent()).toMatchObject({ type: 'error', payload: { code: 'SCOPE_DENIED' } })
      expect(assistantActivity.write).not.toHaveBeenCalled()

      const write = JSON.parse(frame('assistant/activity/write', req, { orgId: 'example-org' }))
      t.pushInbound(JSON.stringify(write))
      await tick()
      expect(assistantActivity.write).toHaveBeenCalledWith(req)
      expect(t.lastSent()).toMatchObject({
        type: 'assistant/activity/write/result',
        corr: write.id,
        payload: { ...decision, failure: null }
      })
    } finally {
      await client.stop()
    }
  })

  it('refuses an Activity request with its machine reason, and as an unknown agent where no seam is wired', async () => {
    const agentId = CRON_AGENT_ID
    const { t } = await readyClient({
      assistantActivity: {
        read: async () => {
          throw new AssistantActivityViolationError('not in assistant mode', 'assistant-mode-off')
        },
        write: async () => {
          throw new Error('disk on fire')
        }
      }
    })
    t.pushInbound(frame('assistant/activity/read', { agentId, operation: 'subsessions', limit: 5 }, { epoch: 5 }))
    await tick()
    expect(t.lastSent()).toMatchObject({
      type: 'error',
      payload: { code: 'BAD_PAYLOAD', details: { reason: 'assistant-mode-off' } }
    })
    t.pushInbound(frame('assistant/activity/write', { agentId, operation: 'delete-item', itemId: 'i1' }))
    await tick()
    expect(t.lastSent()).toMatchObject({
      type: 'error',
      payload: { code: 'INTERNAL', message: 'assistant/activity/write failed' }
    })

    const bare = await readyClient()
    bare.t.pushInbound(frame('assistant/activity/read', { agentId, operation: 'drafts', limit: 5 }))
    await tick()
    expect(bare.t.lastSent()).toMatchObject({
      type: 'error',
      payload: { code: 'BAD_PAYLOAD', details: { reason: 'unknown-agent' } }
    })
  })

  it('replies agent/wake/ok from the waker seam, and unsupported when none is wired', async () => {
    const wake = vi.fn(async (req: { agentId: string }) => ({ agentId: req.agentId, state: 'starting' as const }))
    const { t } = await readyClient({ agentWake: { wake } })
    const f = JSON.parse(frame('agent/wake', { agentId: 'a1' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(wake).toHaveBeenCalledWith({ agentId: 'a1' })
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('agent/wake/ok')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload).toEqual({ agentId: 'a1', state: 'starting' })

    const bare = await readyClient()
    const g = JSON.parse(frame('agent/wake', { agentId: 'a1' }, { epoch: 5 }))
    bare.t.pushInbound(JSON.stringify(g))
    await tick()
    expect(JSON.parse(bare.t.sent[0]!).payload).toEqual({ agentId: 'a1', state: 'unsupported' })
  })

  it('maps an unknown-agent wake violation to BAD_PAYLOAD with its reason', async () => {
    const { t } = await readyClient({
      agentWake: {
        wake: async () => {
          throw new AgentWakeViolationError('unknown agent "nope"', 'unknown-agent')
        }
      }
    })
    const f = JSON.parse(frame('agent/wake', { agentId: 'nope' }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const err = JSON.parse(t.sent[0]!)
    expect(err.type).toBe('error')
    expect(err.corr).toBe(f.id)
    expect(err.payload.code).toBe('BAD_PAYLOAD')
    expect(err.payload.details).toEqual({ reason: 'unknown-agent' })
  })

  it('drains: enters DRAINING, emits drain/progress, replies drain/done, returns to READY', async () => {
    const { t, client } = await readyClient()
    const f = JSON.parse(
      frame('daemon/drain', { scope: { kind: 'daemon' }, deadline: '2026-06-26T00:00:25.000Z' }, { epoch: 5 })
    )
    t.pushInbound(JSON.stringify(f))
    await tick()
    const progress = JSON.parse(t.sent[0]!)
    expect(progress.type).toBe('drain/progress')
    expect(progress.corr).toBeUndefined() // EVT, not correlated
    const done = JSON.parse(t.sent[1]!)
    expect(done.type).toBe('drain/done')
    expect(done.corr).toBe(f.id)
    expect(client.state).toBe('READY')
  })

  it('acks daemon/restart with daemon/control/ack', async () => {
    const { t, configApply } = await readyClient()
    const f = JSON.parse(frame('daemon/restart', { reason: 'redeploy', drainFirst: true }, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    expect(configApply.applyDaemonRestart).toHaveBeenCalled()
    const ack = JSON.parse(t.sent[0]!)
    expect(ack.type).toBe('daemon/control/ack')
    expect(ack.payload.accepted).toBe(true)
    expect(ack.corr).toBe(f.id)
  })

  it('answers session/list with a session/list/page reply correlated to the req', async () => {
    const { t } = await readyClient()
    const f = JSON.parse(frame('session/list', {}, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('session/list/page')
    expect(rep.corr).toBe(f.id)
  })

  it('answers session/history with a session/history/page reply correlated to the req', async () => {
    const { t } = await readyClient()
    const f = JSON.parse(
      frame('session/history', { agentId: CRON_AGENT_ID, sessionId: DAEMON_ID, limit: 50 }, { epoch: 5 })
    )
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('session/history/page')
    expect(rep.corr).toBe(f.id)
  })

  it('answers session/thread with a session/thread/page reply correlated to the req', async () => {
    const { t } = await readyClient()
    const f = JSON.parse(
      frame(
        'session/thread',
        { agentId: CRON_AGENT_ID, sessionId: DAEMON_ID, rootId: 'root-1', limit: 50 },
        { epoch: 5 }
      )
    )
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('session/thread/page')
    expect(rep.corr).toBe(f.id)
    expect(rep.payload.rootId).toBe('root-1')
  })

  it('answers session/child-status/probe from the daemon-owned handler, correlated to the req', async () => {
    const { t } = await readyClient()
    const f = JSON.parse(
      frame('session/child-status/probe', { parentSessionId: 'acp-parent-1', childSessionId: 'k' }, { epoch: 5 })
    )
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect(rep.type).toBe('session/child-status/probe/ok')
    expect(rep.corr).toBe(f.id)
  })

  const PREPARE = {
    agentId: CRON_AGENT_ID,
    sessionKey: 'slack:C1:1700000000.000100',
    executorDaemonId: DAEMON_ID,
    launchId: '55555555-5555-4555-8555-555555555555',
    strategy: 'host'
  }
  const RELEASE = {
    agentId: CRON_AGENT_ID,
    sessionKey: PREPARE.sessionKey,
    executorDaemonId: DAEMON_ID,
    launchId: PREPARE.launchId
  }

  // It advertises `session-executors-v1`, so a relayed prepare must be ANSWERED: an ignored frame costs the Control Plane its whole relay budget.
  it('refuses a relayed executor/prepare at once while it has no executor facet', async () => {
    const { t } = await readyClient()
    const f = JSON.parse(frame('executor/prepare', PREPARE, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect([rep.type, rep.corr, rep.payload]).toEqual([
      'executor/prepare/result',
      f.id,
      { status: 'refused', reason: 'facet_off' }
    ])
  })

  it("hands a relayed executor/prepare to the executor facet and returns its answer as it came, the pipe's key included", async () => {
    const ready = {
      status: 'ready',
      generation: 8,
      endpoint: { host: '192.0.2.10', port: 40123 },
      psk: 'test-only-pipe-key',
      runtimeRoot: '/home/agent/workspace/hs/0a1b2c3d4e5f',
      liveCount: 1
    }
    const executorPrepare = vi.fn(async () => ready)
    const lines: string[] = []
    const keep = (line: string): void => void lines.push(line)
    const { t } = await readyClient({
      executorPrepare: executorPrepare as never,
      log: { trace: keep, debug: keep, info: keep, warn: keep, error: keep }
    })
    const f = JSON.parse(frame('executor/prepare', PREPARE, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(executorPrepare).toHaveBeenCalledWith(PREPARE)
    const rep = JSON.parse(t.sent[0]!)
    expect([rep.type, rep.corr, rep.payload]).toEqual(['executor/prepare/result', f.id, ready])
    // The key rides the reply and nothing else.
    expect(lines.filter((line) => line.includes(ready.psk))).toEqual([])
  })

  it('answers a preparation that failed with a retryable error, so the holder retires that launch', async () => {
    const { t } = await readyClient({
      executorPrepare: (async () => Promise.reject(new Error('host shim startup timed out'))) as never
    })
    const f = JSON.parse(frame('executor/prepare', PREPARE, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    const rep = JSON.parse(t.sent[0]!)
    expect([rep.type, rep.corr]).toEqual(['error', f.id])
    expect(rep.payload).toMatchObject({ code: 'INTERNAL', retryable: true })
  })

  it('hands a relayed executor/release to the facet, and answers unknown while it has none', async () => {
    const bare = await readyClient()
    bare.t.pushInbound(frame('executor/release', RELEASE, { epoch: 5 }))
    await tick()
    expect(JSON.parse(bare.t.sent[0]!).payload).toEqual({ status: 'unknown' })

    const executorRelease = vi.fn(async () => ({ status: 'released' }))
    const { t } = await readyClient({ executorRelease: executorRelease as never })
    const f = JSON.parse(frame('executor/release', RELEASE, { epoch: 5 }))
    t.pushInbound(JSON.stringify(f))
    await tick()
    expect(executorRelease).toHaveBeenCalledWith(RELEASE)
    expect([JSON.parse(t.sent[0]!).type, JSON.parse(t.sent[0]!).payload]).toEqual([
      'executor/release/result',
      { status: 'released' }
    ])
  })
})

describe('CpClient executor facts (session-executors.md §6)', () => {
  it('sends hostedSessions on the heartbeat only while the executor facet reports a count', async () => {
    const facet: { hosted?: number } = {}
    const { t, clock } = await readyClient({ hostedSessions: () => facet.hosted })
    clock.advance(15000)
    expect(JSON.parse(t.sent[0]!).payload).not.toHaveProperty('hostedSessions')
    facet.hosted = 3
    clock.advance(15000)
    const hb = JSON.parse(t.sent[1]!)
    // Beside `activeSessions`, which keeps its own meaning.
    expect([hb.payload.hostedSessions, hb.payload.activeSessions]).toEqual([3, 2])
  })

  it("publishes the control connection's local address, unmapped, as where a peer reaches this machine", async () => {
    const { t, client } = await readyClient()
    expect(client.localAddress()).toBeUndefined()
    ;(t as unknown as { localAddress: string }).localAddress = '::ffff:192.0.2.10'
    expect(client.localAddress()).toBe('192.0.2.10')
    ;(t as unknown as { localAddress: string }).localAddress = '2001:db8::10'
    expect(client.localAddress()).toBe('2001:db8::10')
  })

  it('asks agent/exists install-wide, and throws rather than answer "gone" when the Control Plane cannot be asked', async () => {
    const legacy = await readyClient()
    await expect(legacy.client.agentsExist([CRON_AGENT_ID])).rejects.toThrow('does not answer agent/exists')
    expect(legacy.t.sent).toHaveLength(0)

    const { t, client } = await readyClient({}, ['agent-exists-v1'], 'frame')
    const asking = client.agentsExist([CRON_AGENT_ID, DAEMON_ID])
    await tick()
    const req = JSON.parse(t.sent[0]!)
    expect(req).toMatchObject({ type: 'agent/exists', payload: { agentIds: [CRON_AGENT_ID, DAEMON_ID] } })
    expect(req.orgId).toBeUndefined()
    t.pushInbound(JSON.stringify(buildEnvelope('agent/exists/ok', { existing: [CRON_AGENT_ID] }, { corr: req.id })))
    expect([...(await asking)]).toEqual([CRON_AGENT_ID])
  })
})

describe('CpClient computer-lease/acquire (D→C REQ)', () => {
  const COMPUTER = '88888888-8888-4888-8888-888888888888'
  const ask = {
    computerId: COMPUTER,
    agentId: CRON_AGENT_ID,
    sessionId: 'out-1',
    requestedAt: '2026-10-21T00:00:00.000Z',
    waitMs: 5000
  }

  it('asks a queueing Control Plane to hold the reply, and an older one without the wait', async () => {
    const { t, client } = await readyClient({}, ['computer-lease-v1', 'computer-lease-queue-v1'])
    const queued = client.computerLeaseAcquire(ask)
    await tick()
    const req = JSON.parse(t.sent[0]!)
    expect(req).toMatchObject({ type: 'computer-lease/acquire', payload: { waitMs: 5000 } })
    const reply = {
      granted: false,
      code: 'computer_busy',
      message: 'busy',
      queued: { position: 1, waitedMs: 0, leftMs: 40_000 }
    }
    t.pushInbound(JSON.stringify(buildEnvelope('computer-lease/acquire/result', reply, { corr: req.id })))
    await expect(queued).resolves.toEqual(reply)

    const legacy = await readyClient({}, ['computer-lease-v1'])
    void legacy.client.computerLeaseAcquire(ask).catch(() => undefined)
    await tick()
    expect(JSON.parse(legacy.t.sent[0]!).payload.waitMs).toBeUndefined()
  })
})

describe('CpClient memory/home/migrated (D→C REQ)', () => {
  it('names the agent, stamps its org, unwraps memory/home/migrated/ok, and surfaces CONFLICT by code', async () => {
    const { client, t } = await readyClient(
      { orgForAgent: (agentId) => (agentId === CRON_AGENT_ID ? 'org-1' : undefined) },
      ['agent-memory-store-v1'],
      'frame'
    )
    const pending = client.memoryHomeMigrated({ agentId: CRON_AGENT_ID })
    await tick()
    const req = JSON.parse(t.sent[0]!)
    expect(req).toMatchObject({ type: 'memory/home/migrated', orgId: 'org-1', payload: { agentId: CRON_AGENT_ID } })
    t.pushInbound(
      JSON.stringify(buildEnvelope('memory/home/migrated/ok', { accepted: true }, { corr: req.id, orgId: 'org-1' }))
    )
    await expect(pending).resolves.toEqual({ accepted: true })

    // The home moved on since the flip: the CP's refusal arrives as itself, for the caller to stop on.
    const moved = client.memoryHomeMigrated({ agentId: CRON_AGENT_ID })
    await tick()
    const second = JSON.parse(t.sent[1]!)
    t.pushInbound(
      JSON.stringify(
        buildEnvelope(
          'error',
          { code: 'CONFLICT', message: 'the agent memory home is no longer the Control Plane', retryable: false },
          { corr: second.id }
        )
      )
    )
    await expect(moved).rejects.toMatchObject({ code: 'CONFLICT', retryable: false })
  })

  it('refuses before sending when the CP never advertised the feature, and sends exactly once on one deadline', async () => {
    const older = await readyClient({}, [])
    await expect(older.client.memoryHomeMigrated({ agentId: CRON_AGENT_ID })).rejects.toMatchObject({
      code: 'INTERNAL',
      retryable: false
    })
    expect(older.t.sent).toHaveLength(0)

    const { client, t, clock } = await readyClient({}, ['agent-memory-store-v1'])
    const reports = () => t.sent.filter((raw) => JSON.parse(raw).type === 'memory/home/migrated')
    const pending = client.memoryHomeMigrated({ agentId: CRON_AGENT_ID })
    await tick()
    clock.advance(29_000)
    expect(reports()).toHaveLength(1)
    clock.advance(1_000)
    await expect(pending).rejects.toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(reports()).toHaveLength(1)
  })
})

describe('CpClient memory/store (D→C REQ)', () => {
  const op = { op: 'memory-read', root: '.', rel: 'memory/index.md', offset: 0, limit: 1024 } as const

  it('names the agent, stamps its org, and unwraps memory/store/ok', async () => {
    const { client, t } = await readyClient(
      { orgForAgent: (agentId) => (agentId === CRON_AGENT_ID ? 'org-1' : undefined) },
      ['agent-memory-store-v1'],
      'frame'
    )
    const pending = client.memoryStore({ agentId: CRON_AGENT_ID, op })
    await tick()
    const req = JSON.parse(t.sent[0]!)
    expect(req).toMatchObject({ type: 'memory/store', orgId: 'org-1', payload: { agentId: CRON_AGENT_ID, op } })
    t.pushInbound(
      JSON.stringify(
        buildEnvelope('memory/store/ok', { ok: true, value: { exists: false } }, { corr: req.id, orgId: 'org-1' })
      )
    )
    await expect(pending).resolves.toEqual({ ok: true, value: { exists: false } })
  })

  it('refuses before sending when the CP never advertised the feature, and surfaces an error REP by code', async () => {
    const older = await readyClient({}, [])
    await expect(older.client.memoryStore({ agentId: CRON_AGENT_ID, op })).rejects.toMatchObject({
      code: 'INTERNAL',
      retryable: false
    })
    expect(older.t.sent).toHaveLength(0)

    const { client, t } = await readyClient({}, ['agent-memory-store-v1'])
    const pending = client.memoryStore({ agentId: CRON_AGENT_ID, op })
    await tick()
    const req = JSON.parse(t.sent[0]!)
    t.pushInbound(
      JSON.stringify(
        buildEnvelope(
          'error',
          { code: 'SCOPE_DENIED', message: 'agent is not served here', retryable: false },
          { corr: req.id }
        )
      )
    )
    await expect(pending).rejects.toMatchObject({ code: 'SCOPE_DENIED', retryable: false })
  })

  it('sends an op exactly once — a late reply must never append a chunk twice — and fails on one deadline', async () => {
    const { client, t, clock } = await readyClient({}, ['agent-memory-store-v1'])
    const stores = () => t.sent.filter((raw) => JSON.parse(raw).type === 'memory/store')
    const pending = client.memoryStore({ agentId: CRON_AGENT_ID, op })
    await tick()
    // Well past the default ack timeout and its retransmissions: still the one frame.
    clock.advance(29_000)
    expect(stores()).toHaveLength(1)
    clock.advance(1_000)
    await expect(pending).rejects.toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(stores()).toHaveLength(1)
  })

  it('waits out a dropped link instead of queueing on the dead socket, then fails retryable', async () => {
    const { client, t, clock } = await readyClient({}, ['agent-memory-store-v1'])
    expect(client.connected()).toBe(true)
    t.simulateClose(1006, 'gone')
    await tick()
    expect(client.connected()).toBe(false)
    const outcome = client.memoryStore({ agentId: CRON_AGENT_ID, op }).catch((err: unknown) => err)
    for (let elapsed = 0; elapsed < 12_000; elapsed += 1000) {
      clock.advance(1000)
      await tick()
    }
    await expect(outcome).resolves.toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(t.sent.filter((text) => JSON.parse(text).type === 'memory/store')).toHaveLength(0)
  })
})

describe('CpClient memory/history/append (D→C REQ)', () => {
  const record = {
    id: '99999999-9999-4999-8999-999999999999',
    path: 'notes.md',
    event: 'add',
    after: 'v1',
    at: '2026-01-01T00:00:00.000Z',
    scope: 'agent',
    source: 'tool'
  } as const
  const batch = { agentId: CRON_AGENT_ID, root: '.', records: [record] }

  it('names the agent, stamps its org, and unwraps memory/history/append/ok', async () => {
    const { client, t } = await readyClient(
      { orgForAgent: (agentId) => (agentId === CRON_AGENT_ID ? 'org-1' : undefined) },
      ['agent-memory-store-v1'],
      'frame'
    )
    const pending = client.memoryHistoryAppend(batch)
    await tick()
    const req = JSON.parse(t.sent[0]!)
    expect(req).toMatchObject({ type: 'memory/history/append', orgId: 'org-1', payload: batch })
    t.pushInbound(
      JSON.stringify(buildEnvelope('memory/history/append/ok', { accepted: true }, { corr: req.id, orgId: 'org-1' }))
    )
    await expect(pending).resolves.toEqual({ accepted: true })
  })

  it('refuses before sending without the feature, sends exactly once, and fails on one deadline', async () => {
    const older = await readyClient({}, [])
    await expect(older.client.memoryHistoryAppend(batch)).rejects.toMatchObject({ code: 'INTERNAL', retryable: false })
    expect(older.t.sent).toHaveLength(0)

    const { client, t, clock } = await readyClient({}, ['agent-memory-store-v1'])
    const appends = () => t.sent.filter((raw) => JSON.parse(raw).type === 'memory/history/append')
    const pending = client.memoryHistoryAppend(batch)
    await tick()
    clock.advance(29_000)
    expect(appends()).toHaveLength(1)
    clock.advance(1_000)
    await expect(pending).rejects.toMatchObject({ code: 'INTERNAL', retryable: true })
    expect(appends()).toHaveLength(1)
  })
})
