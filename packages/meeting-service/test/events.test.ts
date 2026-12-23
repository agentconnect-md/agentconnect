import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { apiConfig, noRunners } from './config.js'
import type { EventKind } from '../src/generated/prisma/client.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import type { PoolCluster } from '../src/scheduler/cluster.js'
import { fakeControlPlane, type EventsCall, type FakeServer } from './fakes.js'
import { prisma } from './setup.db.js'

const AGENT = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const dir = mkdtempSync(join(tmpdir(), 'meeting-events-'))
const tokenFile = join(dir, 'cp-token')

const T0 = Date.parse('2026-12-17T10:00:00Z')
let t: number
const clock = { now: () => new Date(t) }
let cp: FakeServer<EventsCall>
type Result = { id: string; status: 'delivered' | 'retry' | 'rejected'; code?: string }
type Answer = { status: number; json: unknown }
let answer: (call: EventsCall) => Answer | Promise<Answer>
const all = (status: Result['status'], code?: string) => (call: EventsCall) => ({
  status: 200,
  json: { results: call.events.map((e) => ({ id: e.id, status, ...(code ? { code } : {}) })) }
})
let app: MeetingServiceApp

const cluster: PoolCluster = {
  createClaim: async () => undefined,
  deleteClaim: async () => undefined,
  listClaims: async () => [],
  listPods: async () => []
}

beforeEach(async () => {
  t = T0
  writeFileSync(tokenFile, 'cp-service-token\n')
  answer = all('delivered')
  cp = await fakeControlPlane((call) => answer(call))
  const config = apiConfig({
    CP_INTERNAL_URL: cp.url,
    MEETING_CP_TOKEN_FILE: tokenFile,
    MEETING_OUTBOX_MAX_AGE_SEC: '3600'
  })
  app = await buildApp({ config, prisma, clock, review: noRunners, cluster, objectStore: memoryObjectStore() })
  app.scheduler!.startedLeading()
})

afterEach(async () => {
  await app.shutdown()
  await cp.close()
})

let codes = 0
async function meetingWith(...kinds: EventKind[]) {
  const meeting = await prisma.meeting.create({
    data: {
      orgId: 'org-1',
      agentId: AGENT,
      sessionId: 'session-1',
      requesterUserId: 'user-1',
      agentName: 'Helper',
      routeTicket: `amrt1.ticket-${++codes}`,
      meetingCode: `abc-defg-${String(codes).padStart(3, '0')}`,
      state: 'ended',
      createdAt: clock.now(),
      lastEventSeq: kinds.length
    }
  })
  for (const [i, kind] of kinds.entries())
    await prisma.eventOutbox.create({
      data: { meetingId: meeting.id, seq: i + 1, kind, createdAt: clock.now(), nextAttemptAt: clock.now() }
    })
  return meeting
}

describe('the event outbox (§9.3)', () => {
  it('posts due events with the routing ticket and no content, and marks them delivered', async () => {
    const meeting = await meetingWith('admitted')
    expect(await app.scheduler!.sendEvents()).toBe(1)
    expect(cp.calls).toHaveLength(1)
    expect(cp.calls[0]!.path).toBe('/api/v1/internal/meeting-service/events')
    expect(cp.calls[0]!.authorization).toBe('Bearer cp-service-token')
    const [event] = cp.calls[0]!.events
    expect(Object.keys(event!).sort()).toEqual(['at', 'id', 'kind', 'meetingId', 'route', 'seq'])
    expect(event).toMatchObject({
      route: 'amrt1.ticket-1',
      meetingId: meeting.id,
      seq: 1,
      kind: 'admitted',
      at: new Date(T0).toISOString()
    })
    expect(await prisma.eventOutbox.findFirstOrThrow()).toMatchObject({ deliveredAt: clock.now(), attempts: 1 })
    expect(await app.scheduler!.sendEvents()).toBe(0)
    expect(cp.calls).toHaveLength(1)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      readyDeliveredAt: null
    })
  })

  it("stamps the meeting when its ready event is delivered, so the outbox's pruning does not lose it", async () => {
    const meeting = await meetingWith('ended', 'ready')
    answer = all('retry')
    await app.scheduler!.sendEvents()
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      readyDeliveredAt: null
    })
    t += 10_000
    answer = all('delivered')
    while ((await app.scheduler!.sendEvents()) > 0) t += 1_000
    expect(await prisma.eventOutbox.count({ where: { deliveredAt: null } })).toBe(0)
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).readyDeliveredAt).not.toBeNull()
  })

  it("keeps a meeting's events in order: a later one waits while an earlier one backs off", async () => {
    await meetingWith('admitted', 'ended')
    answer = all('retry')
    await app.scheduler!.sendEvents()
    expect(cp.calls[0]!.events.map((e) => e.seq)).toEqual([1])
    expect(await prisma.eventOutbox.findFirstOrThrow({ where: { seq: 1 } })).toMatchObject({
      attempts: 1,
      nextAttemptAt: new Date(T0 + 5_000)
    })
    t += 4_000
    await app.scheduler!.sendEvents()
    expect(cp.calls).toHaveLength(1)
    t += 1_000
    await app.scheduler!.sendEvents()
    expect(await prisma.eventOutbox.findFirstOrThrow({ where: { seq: 1 } })).toMatchObject({
      attempts: 2,
      nextAttemptAt: new Date(T0 + 15_000)
    })
    answer = all('delivered')
    t += 10_000
    await app.scheduler!.sendEvents()
    await app.scheduler!.sendEvents()
    expect(cp.calls.map((c) => c.events.map((e) => [e.seq, e.kind]))).toEqual([
      [[1, 'admitted']],
      [[1, 'admitted']],
      [[1, 'admitted']],
      [[2, 'ended']]
    ])
  })

  it('counts a try before its request, so what is said meanwhile is not taken for told (§8.5)', async () => {
    await meetingWith('speech')
    let during: number | undefined
    answer = async (call) => {
      during = (await prisma.eventOutbox.findFirstOrThrow()).attempts
      return all('delivered')(call)
    }
    expect(await app.scheduler!.sendEvents()).toBe(1)
    expect(during).toBe(1)
  })

  it('sends speech in a request of its own, lets nothing wait for it, and gives it up after two minutes', async () => {
    const meeting = await meetingWith('admitted', 'speech', 'ended')
    // An older Control Plane refuses the kind, and the whole request with it.
    answer = (call) =>
      call.events.some((e) => e.kind === 'speech') ? { status: 400, json: {} } : all('delivered')(call)
    await app.scheduler!.sendEvents()
    // Speech and ended wait for admitted, so the daemon never takes it for old.
    expect(cp.calls.map((c) => c.events.map((e) => e.kind))).toEqual([['admitted']])
    await app.scheduler!.sendEvents()
    expect(
      cp.calls
        .slice(1)
        .map((c) => c.events.map((e) => e.kind))
        .sort()
    ).toEqual([['ended'], ['speech']])
    const speech = async () =>
      await prisma.eventOutbox.findFirstOrThrow({ where: { meetingId: meeting.id, kind: 'speech' } })
    expect(await speech()).toMatchObject({ deliveredAt: null, droppedReason: null })
    expect(await prisma.eventOutbox.count({ where: { deliveredAt: null } })).toBe(1)
    t += 2 * 60_000 + 1
    await app.scheduler!.sendEvents()
    expect(await speech()).toMatchObject({ droppedReason: 'expired' })
  })

  it('drops a rejected event, retries all on a failed request, and drops what grew too old', async () => {
    await meetingWith('failed')
    answer = all('rejected', 'session_gone')
    await app.scheduler!.sendEvents()
    expect(await prisma.eventOutbox.findFirstOrThrow()).toMatchObject({ droppedReason: 'session_gone' })
    await meetingWith('admitted')
    answer = () => ({ status: 503, json: {} })
    await app.scheduler!.sendEvents()
    const waiting = await prisma.eventOutbox.findFirstOrThrow({ where: { kind: 'admitted' } })
    expect(waiting).toMatchObject({ attempts: 1, deliveredAt: null, droppedReason: null })
    t += 3_600_001
    answer = all('delivered')
    expect(await app.scheduler!.sendEvents()).toBe(0)
    expect(await prisma.eventOutbox.findFirstOrThrow({ where: { kind: 'admitted' } })).toMatchObject({
      droppedReason: 'expired'
    })
    expect(cp.calls).toHaveLength(2)
  })

  it("drops an operator join's events, which have no session to wake", async () => {
    const operator = await meetingWith('admitted')
    await prisma.meeting.update({ where: { id: operator.id }, data: { routeTicket: '' } })
    await meetingWith('admitted')
    expect(await app.scheduler!.sendEvents()).toBe(1)
    expect(cp.calls[0]!.events.map((e) => e.route)).toEqual(['amrt1.ticket-' + codes])
    expect(await prisma.eventOutbox.findFirstOrThrow({ where: { meetingId: operator.id } })).toMatchObject({
      droppedReason: 'no_route'
    })
  })

  it('sends at most a hundred events in one request', async () => {
    for (let i = 0; i < 101; i++) await meetingWith('ready')
    expect(await app.scheduler!.sendEvents()).toBe(100)
    expect(await app.scheduler!.sendEvents()).toBe(1)
    expect(cp.calls.map((c) => c.events.length)).toEqual([100, 1])
  })

  it('sends nothing while this replica does not lead', async () => {
    await meetingWith('admitted')
    app.scheduler!.stoppedLeading()
    expect(await app.scheduler!.sendEvents()).toBe(0)
    expect(cp.calls).toHaveLength(0)
  })
})
