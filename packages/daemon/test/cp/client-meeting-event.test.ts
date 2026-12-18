// A meeting service event over the control socket reaches the daemon's wake handler (google-meeting-service.md §8.3, #5038).
import { describe, expect, it, vi } from 'vitest'
import { buildEnvelope, type SessionMeetingEvent } from '@agentconnect.md/protocol'
import { CpClient, type CpClientDeps } from '../../src/cp/client.js'
import { FakeTransport } from './fake-transport.js'
import { FakeClock } from './fake-clock.js'

const DAEMON_ID = '22222222-2222-4222-8222-222222222222'
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const tick = () => new Promise((r) => setImmediate(r))

async function ready(meetingEvent?: CpClientDeps['meetingEvent']) {
  const t = new FakeTransport()
  const info = vi.fn()
  const warn = vi.fn()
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
    orgForAgent: () => 'org-a',
    configApply: {
      applyConfigPush() {},
      applyReconcileSnapshot() {},
      applyDutyGrant() {},
      applyDutyRevoke() {},
      upsertCron() {},
      removeCron() {},
      runCron() {},
      applyRouteAssign() {},
      applyRouteUpdate() {}
    },
    ...(meetingEvent ? { meetingEvent } : {}),
    clock: new FakeClock(),
    connect: async () => t,
    log: { trace() {}, debug() {}, info, warn, error() {} },
    jitter: () => 0
  } as unknown as CpClientDeps
  const client = new CpClient(deps)
  client.start()
  await tick()
  const auth = t.lastSent()
  const authOk = { daemonId: DAEMON_ID, sessionEpoch: 1, heartbeatSec: 15, dutyLeaseMs: 120_000 }
  t.pushInbound(
    JSON.stringify(
      buildEnvelope(
        'auth/ok',
        { ...authOk, serverTime: '2026-12-18T00:00:00.000Z', organizationMode: 'connection' },
        { corr: auth.id }
      )
    )
  )
  await tick()
  const reg = t.lastSent()
  const registered = { routingEpoch: 1, serverFeatures: [], assignments: [], crons: [], leases: [] }
  t.pushInbound(
    JSON.stringify(
      buildEnvelope('register/ok', { ...registered, drop: { assignments: [], crons: [] } }, { corr: reg.id })
    )
  )
  await tick()
  return { client, t, info, warn }
}

const event: SessionMeetingEvent = {
  eventId: '00000000-0000-4000-8000-0000000000e1',
  ticketId: '00000000-0000-4000-8000-0000000000f1',
  sessionId: 'session-1',
  agentId: AGENT,
  meetingId: '00000000-0000-4000-8000-0000000000b1',
  seq: 1,
  kind: 'failed',
  requesterUserId: 'user-1',
  at: '2026-12-18T00:00:00.000Z'
}

async function push(t: FakeTransport): Promise<Record<string, unknown> | undefined> {
  const frame = buildEnvelope('session/meeting-event', event, { ext: { epoch: 1 } })
  t.pushInbound(JSON.stringify(frame))
  for (let i = 0; i < 5; i++) await tick()
  return t.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>).find((f) => f.corr === frame.id)
}

describe('session/meeting-event', () => {
  it('hands the event to the daemon’s wake handler and answers with its result', async () => {
    const handler = vi.fn(async (req: SessionMeetingEvent) => ({ eventId: req.eventId, ok: true as const }))
    const { client, t } = await ready(handler)
    const reply = await push(t)
    expect(handler).toHaveBeenCalledWith(event)
    expect(reply).toMatchObject({ type: 'session/meeting-event/result', payload: { eventId: event.eventId, ok: true } })
    await client.stop()
  })

  it('answers unavailable without a handler, and says so in the log', async () => {
    const { client, t, info, warn } = await ready()
    const reply = await push(t)
    expect(reply).toMatchObject({ payload: { ok: false, code: 'unavailable' } })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('has no handler'))
    expect(info).toHaveBeenCalledWith(expect.stringContaining('not delivered: unavailable'))
    await client.stop()
  })
})
