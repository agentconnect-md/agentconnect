// The Handbook's write frames go only to a Control Plane that advertised them, and a refusal keeps its code (organization-handbook.md §8).
import { describe, it, expect } from 'vitest'
import { HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE, buildEnvelope } from '@agentconnect.md/protocol'
import { CpClient, type CpClientDeps } from '../../src/cp/client.js'
import { messageReference } from '../../src/messages/provenance.js'
import { FakeTransport } from './fake-transport.js'
import { FakeClock } from './fake-clock.js'

const DAEMON_ID = '22222222-2222-4222-8222-222222222222'
const AGENT = '33333333-3333-4333-8333-333333333333'
const OBSERVATION = '44444444-4444-4444-8444-444444444444'
const ORG = 'org-a'

const tick = () => new Promise((r) => setImmediate(r))

/** A frame-mode client that reached READY against a Control Plane advertising `serverFeatures`. */
async function ready(serverFeatures: string[]) {
  const transports: FakeTransport[] = []
  const deps = {
    url: 'wss://cp.example.test/daemon/ws',
    token: 't',
    daemonId: DAEMON_ID,
    agentVersion: '0.0.0',
    host: 'h',
    heartbeatDefaultMs: 15_000,
    maxAgents: 4,
    capabilities: () => ({ platforms: [], runtimes: [], acp: true, features: [] }),
    runtimeProfiles: () => [],
    localState: () => ({ assignments: [], crons: [], leases: [], agents: [], integrations: [], stagedAgents: [] }),
    loadSnapshot: () => ({ cpu: 0, mem: 0, agents: 0 }),
    activeSessions: () => 0,
    orgForAgent: (id: string) => (id === AGENT ? ORG : undefined),
    configApply: { applyConfigPush() {}, applyReconcileSnapshot() {} },
    clock: new FakeClock(),
    connect: async () => {
      const transport = new FakeTransport()
      transports.push(transport)
      return transport
    },
    log: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
    jitter: () => 0
  } as unknown as CpClientDeps
  const client = new CpClient(deps)
  client.start()
  await tick()
  const t = transports[0]!
  const authOk = {
    daemonId: DAEMON_ID,
    sessionEpoch: 1,
    heartbeatSec: 15,
    dutyLeaseMs: 120_000,
    serverTime: '2026-12-20T00:00:00.000Z',
    organizationMode: 'frame'
  }
  t.pushInbound(JSON.stringify(buildEnvelope('auth/ok', authOk, { corr: t.lastSent().id })))
  await tick()
  const snapshot = {
    routingEpoch: 1,
    serverFeatures,
    assignments: [],
    crons: [],
    leases: [],
    drop: { assignments: [], crons: [] }
  }
  t.pushInbound(JSON.stringify(buildEnvelope('register/ok', snapshot, { corr: t.lastSent().id })))
  await tick()
  return { client, t }
}

const sentOf = (t: FakeTransport, type: string) => t.sent.map((raw) => JSON.parse(raw)).filter((f) => f.type === type)

const observe = {
  agentId: AGENT,
  items: [
    {
      kind: 'observe' as const,
      key: 'o1',
      text: 'Production releases are cut on Tuesdays',
      topic: 'release-train',
      source: '#release-train',
      evidence: [
        {
          sessionId: 'ses-1',
          messageRef: messageReference({ platform: 'slack', channel: 'C1', messageId: '100.1' }),
          class: 'witness' as const
        }
      ]
    }
  ]
}

describe('CpClient Handbook writes', () => {
  it('sends nothing to a Control Plane that serves only the reads', async () => {
    const { client, t } = await ready([HANDBOOK_FEATURE])
    await expect(client.handbookObserve(observe)).rejects.toThrow('control plane does not take Handbook writes')
    await expect(client.handbookPool({ agentId: AGENT, limit: 100 })).rejects.toThrow('does not take Handbook writes')
    await expect(client.handbookOutcomes({ agentId: AGENT, limit: 200 })).rejects.toThrow(
      'does not take Handbook writes'
    )
    for (const type of ['handbook/observe', 'handbook/pool', 'handbook/outcomes']) expect(sentOf(t, type)).toEqual([])
    client.stop()
  })

  it('sends a batch in the agent’s organization and resolves each item’s result', async () => {
    const { client, t } = await ready([HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE])
    const answer = client.handbookObserve(observe)
    await tick()
    const [sent] = sentOf(t, 'handbook/observe')
    expect(sent.orgId).toBe(ORG)
    expect(sent.payload).toEqual(observe)
    const ok = { learning: true, items: [{ key: 'o1', outcome: 'pending', observationId: OBSERVATION, counted: 1 }] }
    t.pushInbound(JSON.stringify(buildEnvelope('handbook/observe/ok', ok, { corr: sent.id, orgId: ORG })))
    await expect(answer).resolves.toEqual(ok)
    client.stop()
  })

  it('reads the pool and the outcome feed', async () => {
    const { client, t } = await ready([HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE])
    const pooled = client.handbookPool({ agentId: AGENT, limit: 100 })
    await tick()
    const [pool] = sentOf(t, 'handbook/pool')
    expect(pool.payload).toEqual({ agentId: AGENT, limit: 100 })
    const none = { learning: true, observations: [] }
    t.pushInbound(JSON.stringify(buildEnvelope('handbook/pool/ok', none, { corr: pool.id, orgId: ORG })))
    await expect(pooled).resolves.toEqual(none)

    const fed = client.handbookOutcomes({ agentId: AGENT, cursor: 'c1', limit: 200 })
    await tick()
    const [outcomes] = sentOf(t, 'handbook/outcomes')
    expect(outcomes.payload).toEqual({ agentId: AGENT, cursor: 'c1', limit: 200 })
    const page = {
      items: [{ observationId: OBSERVATION, factId: null, topic: 'release-train', status: 'expired' }],
      cursor: 'c2',
      more: false
    }
    t.pushInbound(JSON.stringify(buildEnvelope('handbook/outcomes/ok', page, { corr: outcomes.id, orgId: ORG })))
    await expect(fed).resolves.toEqual(page)
    client.stop()
  })

  it('keeps a refusal’s code, which decides whether a batch is worth holding', async () => {
    const { client, t } = await ready([HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE])
    const answer = client.handbookObserve(observe)
    await tick()
    const [sent] = sentOf(t, 'handbook/observe')
    const error = { code: 'SCOPE_DENIED', message: 'daemon did not advertise Handbook writes', retryable: false }
    t.pushInbound(JSON.stringify(buildEnvelope('error', error, { corr: sent.id })))
    await expect(answer).rejects.toMatchObject({ code: 'SCOPE_DENIED' })
    client.stop()
  })
})
