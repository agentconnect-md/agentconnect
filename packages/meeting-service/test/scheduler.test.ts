import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { apiConfig, noRunners } from './config.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import { claimName, type ClusterClaim, type ClusterPod, type PoolCluster } from '../src/scheduler/cluster.js'
import type { Scheduler } from '../src/scheduler/scheduler.js'
import { prisma } from './setup.db.js'

const env = {
  MEETING_POOL_MIN_PODS: '1',
  MEETING_POOL_WARM_PODS: '1',
  MEETING_POOL_MAX_PODS: '3'
}
const config = apiConfig(env)

class FakeCluster implements PoolCluster {
  claims = new Map<string, ClusterClaim>()
  pods = new Map<string, ClusterPod>()
  async createClaim(podRowId: string) {
    this.claims.set(claimName(podRowId), { name: claimName(podRowId), podRowId })
  }
  failDeletes = 0
  async deleteClaim(name: string) {
    if (this.failDeletes > 0) {
      this.failDeletes--
      throw new Error('the API server refused')
    }
    this.claims.delete(name)
  }
  async listClaims() {
    return [...this.claims.values()]
  }
  async listPods() {
    return [...this.pods.values()]
  }
  /** The warm pool binds a pod to a claim, with two browser containers. */
  bind(podRowId: string, name = `pod-${podRowId.slice(0, 8)}`, image?: string): ClusterPod {
    const pod: ClusterPod = {
      name,
      uid: `uid-${name}`,
      podRowId,
      ip: '192.0.2.7',
      node: 'node-a',
      ...(image ? { image } : {}),
      finished: false,
      browsers: [0, 1].map((slot) => ({ slot, restarts: 0, terminated: false }))
    }
    this.pods.set(podRowId, pod)
    return pod
  }
}

let t: number
const clock = { now: () => new Date(t) }
const advance = (ms: number) => {
  t += ms
}
let cluster: FakeCluster
let app: MeetingServiceApp
let scheduler: Scheduler
let store: ReturnType<typeof memoryObjectStore>

const rows = () => prisma.pod.findMany({ orderBy: { createdAt: 'asc' } })

/** A claimed pod whose runners have all connected, as the hub would leave it. */
async function readyPod(slots = 2, image?: string): Promise<string> {
  const pod = await prisma.pod.create({
    data: {
      claimName: `claim-${t}-${Math.random()}`,
      state: 'ready',
      slots,
      createdAt: clock.now(),
      readyAt: clock.now()
    }
  })
  const bound = cluster.bind(pod.id, undefined, image)
  await prisma.pod.update({
    where: { id: pod.id },
    data: { claimName: claimName(pod.id), podName: bound.name, podUid: bound.uid }
  })
  await cluster.createClaim(pod.id)
  for (let slot = 0; slot < slots; slot++)
    await prisma.podSlot.create({ data: { podId: pod.id, slot, connectedAt: clock.now(), lastSeenAt: clock.now() } })
  return pod.id
}

const heard = (podId: string) => prisma.podSlot.updateMany({ where: { podId }, data: { lastSeenAt: clock.now() } })

async function join(code = 'abc-defg-hij', meetings = app.meetings) {
  const answer = await meetings.join({
    orgId: 'org-1',
    agentId: '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11',
    sessionId: `session-${code}`,
    requesterUserId: 'user-1',
    agentName: 'Helper',
    routeTicket: 'amrt1.x.y',
    url: `https://meet.google.com/${code}`
  })
  if (!answer.ok) throw new Error(answer.code)
  return answer.meeting
}

const attemptOf = async (meetingId: string) => {
  const meeting = await prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })
  return prisma.meetingAttempt.findUniqueOrThrow({ where: { id: meeting.currentAttemptId! } })
}

async function inCall(meetingId: string) {
  const attempt = await attemptOf(meetingId)
  await app.meetings.report(attempt.id, { state: 'signing_in' })
  await app.meetings.report(attempt.id, { state: 'joining' })
  await app.meetings.report(attempt.id, { state: 'in_call' })
  return attempt
}

beforeEach(async () => {
  t = Date.now()
  cluster = new FakeCluster()
  store = memoryObjectStore()
  await prisma.botAccount.create({
    data: { email: 'notetaker@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
  })
  app = await buildApp({
    config,
    prisma,
    clock,
    review: noRunners,
    cluster,
    objectStore: store
  })
  scheduler = app.scheduler!
  scheduler.startedLeading()
})

afterEach(async () => {
  await app.shutdown()
})

describe('the pool (§5.3)', () => {
  it('sweeps nothing while it does not hold the Lease', async () => {
    scheduler.stoppedLeading()
    await scheduler.sweep()
    expect(await rows()).toHaveLength(0)
    expect(cluster.claims.size).toBe(0)
  })

  it('claims up to the minimum, records the bound pod, and replaces one that never became ready', async () => {
    await scheduler.sweep()
    const [first] = await rows()
    expect(first).toMatchObject({ state: 'starting', claimName: claimName(first!.id) })
    expect([...cluster.claims.keys()]).toEqual([first!.claimName])
    await scheduler.sweep()
    expect(await rows()).toHaveLength(1)

    const bound = cluster.bind(first!.id)
    await scheduler.sweep()
    expect(await prisma.pod.findUniqueOrThrow({ where: { id: first!.id } })).toMatchObject({
      podName: bound.name,
      podUid: bound.uid,
      slots: 2,
      nodeName: 'node-a',
      podIp: '192.0.2.7'
    })

    advance(181_000)
    await scheduler.sweep()
    const after = await rows()
    expect(after.map((row) => row.state)).toEqual(['deleted', 'starting'])
    expect(cluster.claims.has(first!.claimName)).toBe(false)
    expect(cluster.claims.has(after[1]!.claimName)).toBe(true)
  })

  it('keeps a warm pod beside a busy one, and releases an idle pod beyond the target after the idle time', async () => {
    const busy = await readyPod()
    advance(1)
    const warm = await readyPod()
    advance(1)
    const extra = await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    expect((await attemptOf(meeting.id)).podId).toBe(busy)
    await scheduler.sweep()
    expect((await rows()).map((row) => row.state)).toEqual(['ready', 'ready', 'ready'])
    advance(601_000)
    for (const pod of [busy, warm, extra]) await heard(pod)
    await scheduler.sweep()
    const states = Object.fromEntries((await rows()).map((row) => [row.id, row.state]))
    expect(states).toEqual({ [busy]: 'ready', [warm]: 'deleted', [extra]: 'ready' })
    expect(cluster.claims.has(claimName(warm))).toBe(false)
  })

  it('drains a pod after crashes in a row, and releases it once it holds no meeting', async () => {
    const pod = await readyPod()
    advance(1)
    await readyPod()
    const meeting = await join()
    await prisma.pod.update({ where: { id: pod }, data: { consecutiveCrashes: 3 } })
    await scheduler.sweep()
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: pod } })).state).toBe('draining')
    expect(cluster.claims.has(claimName(pod))).toBe(true)
    const attempt = await attemptOf(meeting.id)
    await app.meetings.report(attempt.id, { state: 'failed', reason: 'meeting_not_found' })
    await scheduler.sweep()
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: pod } })).state).toBe('deleted')
    expect(cluster.claims.has(claimName(pod))).toBe(false)
  })

  it('deletes a meeting claim the table does not hold', async () => {
    await readyPod()
    cluster.claims.set('meeting-stray', { name: 'meeting-stray' })
    await scheduler.sweep()
    expect(cluster.claims.has('meeting-stray')).toBe(false)
  })
})

describe('runner images', () => {
  it('places only on pods seen on the current image, and drains and replaces the others', async () => {
    const old = await readyPod(1, 'meeting:v1')
    advance(1)
    const fresh = await readyPod(1, 'meeting:v2')
    // Placed before the image was known, as during a rollout: it keeps its meeting.
    const kept = await join('kep-tkep-tkk')
    expect((await attemptOf(kept.id)).podId).toBe(old)
    await app.meetings.report((await attemptOf(kept.id)).id, { state: 'signing_in' })
    scheduler.stoppedLeading()
    const current = await buildApp({
      config: apiConfig({ ...env, MEETING_RUNNER_IMAGE: 'meeting:v2' }),
      prisma,
      clock,
      review: noRunners,
      cluster,
      objectStore: store
    })
    try {
      await expect(join('abc-defg-hij', current.meetings)).rejects.toThrow('busy')
      current.scheduler!.startedLeading()
      await current.scheduler!.sweep()
      expect(await prisma.pod.findUniqueOrThrow({ where: { id: old } })).toMatchObject({
        image: 'meeting:v1',
        state: 'draining'
      })
      expect(cluster.claims.has(claimName(old))).toBe(true)
      const placed = await join('abc-defg-hij', current.meetings)
      expect((await attemptOf(placed.id)).podId).toBe(fresh)
      await current.meetings.report((await attemptOf(kept.id)).id, { state: 'failed', reason: 'meeting_not_found' })
      await current.scheduler!.sweep()
      expect((await prisma.pod.findUniqueOrThrow({ where: { id: old } })).state).toBe('deleted')
      expect(cluster.claims.has(claimName(old))).toBe(false)
      expect((await rows()).filter((row) => row.state === 'starting')).toHaveLength(1)
    } finally {
      await current.shutdown()
    }
  })
})

describe('assigned attempts (§5.2)', () => {
  it('fails an attempt still assigned after 15 seconds, and its meeting, as pod_lost', async () => {
    await readyPod()
    const meeting = await join()
    advance(14_000)
    await scheduler.sweep()
    expect((await attemptOf(meeting.id)).state).toBe('assigned')
    advance(2_000)
    await scheduler.sweep()
    expect(await attemptOf(meeting.id)).toMatchObject({ state: 'failed', reason: 'pod_lost' })
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      state: 'failed',
      reason: 'pod_lost'
    })
    expect(await prisma.meetingAttempt.count()).toBe(1)
    expect(await prisma.eventOutbox.findMany({ select: { kind: true } })).toEqual([{ kind: 'failed' }])
  })
})

describe('lost pods and slots (§5.3, §5.5)', () => {
  it('restarts a meeting elsewhere when the cluster reports its pod gone', async () => {
    const first = await readyPod()
    const meeting = await join()
    const attempt = await inCall(meeting.id)
    expect(attempt.podId).toBe(first)
    advance(1)
    const second = await readyPod()
    cluster.pods.delete(first)
    await scheduler.sweep()
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: first } })).state).toBe('lost')
    expect(cluster.claims.has(claimName(first))).toBe(false)
    const next = await attemptOf(meeting.id)
    expect(next).toMatchObject({ podId: second, part: 2, state: 'assigned' })
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).state).toBe('rejoining')
    expect(await prisma.transcriptSegment.findFirst({ where: { meetingId: meeting.id } })).toMatchObject({
      kind: 'gap',
      gapReason: 'pod_lost'
    })
  })

  it('ends a meeting told to leave when its pod is gone', async () => {
    const pod = await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    await app.meetings.leave(meeting.id, 'left')
    cluster.pods.delete(pod)
    await scheduler.sweep()
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      state: 'ended',
      reason: 'left'
    })
  })

  // Each pre-admission state with what its runner had reported when the leave came.
  const BEFORE_ADMISSION = [
    ['allocating', []],
    ['opening the browser', [{ state: 'signing_in', step: 'browser' }]],
    ['signing in', [{ state: 'signing_in', step: 'sign_in' }]],
    ['opening', [{ state: 'joining', step: 'opening' }]],
    ['joining', [{ state: 'joining', step: 'prejoin' }]],
    ['waiting', [{ state: 'joining', step: 'prejoin' }, { state: 'waiting' }]]
  ] as const

  it.each(BEFORE_ADMISSION)(
    'ends a meeting told to leave while %s: an ended event, no ready, no usage, and its slot free again',
    async (_name, reports) => {
      await readyPod(1)
      const meeting = await join()
      const attempt = await attemptOf(meeting.id)
      for (const report of reports) await app.meetings.report(attempt.id, report)
      await app.meetings.leave(meeting.id, 'left')
      await app.meetings.report(attempt.id, { state: 'ended', reason: 'left' })
      expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
        state: 'ended',
        reason: 'left',
        admittedAt: null,
        recordingState: 'none'
      })
      advance(10 * 60_000)
      expect(await app.scheduler!.finalize()).toBe(0)
      expect(await prisma.eventOutbox.findMany({ select: { kind: true } })).toEqual([{ kind: 'ended' }])
      expect(await prisma.meetingUsage.count()).toBe(0)
      await prisma.podSlot.updateMany({ data: { lastSeenAt: clock.now() } })
      expect((await attemptOf((await join('xyz-abcd-efg')).id)).podId).toBe(attempt.podId)
    }
  )

  it.each(['sign_in_failed', 'pod_lost', 'denied', 'join_timeout'] as const)(
    'ends rather than retries or fails when a bot told to leave reports %s first',
    async (reason) => {
      await readyPod()
      const meeting = await join()
      const attempt = await attemptOf(meeting.id)
      await app.meetings.leave(meeting.id, 'left')
      await app.meetings.report(attempt.id, { state: 'failed', reason })
      expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
        state: 'ended',
        reason: 'left'
      })
      expect(await prisma.meetingAttempt.count()).toBe(1)
    }
  )

  it('ends a meeting told to leave whose runner never took it', async () => {
    await readyPod()
    const meeting = await join()
    await app.meetings.leave(meeting.id, 'left')
    expect(await app.meetings.expireAssigned(new Date(t + 1))).toBe(1)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      state: 'ended',
      reason: 'left'
    })
    expect(await prisma.eventOutbox.findMany({ select: { kind: true } })).toEqual([{ kind: 'ended' }])
  })

  it('ends a slot whose browser container restarted, places its replacement elsewhere, and keeps the slot out until a runner returns', async () => {
    const pod = await readyPod()
    advance(1)
    await readyPod()
    const meeting = await join()
    const attempt = await inCall(meeting.id)
    await scheduler.sweep()
    const browser = cluster.pods.get(pod)!.browsers[attempt.slot]!
    browser.restarts = 1
    browser.startedAt = new Date(t + 1)
    advance(2)
    await scheduler.sweep()
    expect((await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).reason).toBe('pod_lost')
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: pod } })).state).toBe('ready')
    const next = await attemptOf(meeting.id)
    expect(next.part).toBe(2)
    expect({ podId: next.podId, slot: next.slot }).not.toEqual({ podId: pod, slot: attempt.slot })
    const lost = await prisma.podSlot.findUniqueOrThrow({ where: { podId_slot: { podId: pod, slot: attempt.slot } } })
    expect(lost.connectedAt).toBeNull()
    const other = await attemptOf((await join('xyz-abcd-efg')).id)
    expect({ podId: other.podId, slot: other.slot }).not.toEqual({ podId: pod, slot: attempt.slot })
  })

  it('leaves an attempt placed after the container restarted alone', async () => {
    const pod = await readyPod()
    const meeting = await join()
    const attempt = await inCall(meeting.id)
    await scheduler.sweep()
    const browser = cluster.pods.get(pod)!.browsers[attempt.slot]!
    browser.restarts = 1
    browser.startedAt = new Date(t - 1)
    await scheduler.sweep()
    expect((await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).state).toBe('in_call')
  })

  it('finishes the attempts of a pod marked lost by a sweep that stopped part-way', async () => {
    const pod = await readyPod()
    advance(1)
    const spare = await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    await prisma.pod.update({ where: { id: pod }, data: { state: 'lost' } })
    await scheduler.sweep()
    expect(await attemptOf(meeting.id)).toMatchObject({ part: 2, podId: spare })
    expect(cluster.claims.has(claimName(pod))).toBe(false)
  })

  it('places a rejoin on the meeting clock from when it got back in, and ends the gap there', async () => {
    await readyPod()
    const meeting = await join()
    const first = await inCall(meeting.id)
    advance(60_000)
    await app.meetings.report(first.id, { state: 'failed', reason: 'browser_crashed' })
    advance(30_000)
    const second = await attemptOf(meeting.id)
    // A file row made before the service hears the bot is back.
    const file = await prisma.recordingFile.create({
      data: {
        meetingId: meeting.id,
        attemptId: second.id,
        kind: 'audio',
        part: 2,
        startMs: 0,
        objectKey: 'recordings/part-002.ogg',
        contentType: 'audio/ogg',
        state: 'uploading'
      }
    })
    await inCall(meeting.id)
    expect(second.part).toBe(2)
    expect((await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: second.id } })).clockOffsetMs).toBe(90_000)
    expect((await prisma.recordingFile.findUniqueOrThrow({ where: { id: file.id } })).startMs).toBe(90_000)
    expect(await prisma.transcriptSegment.findFirstOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      kind: 'gap',
      startMs: 60_000,
      endMs: 90_000,
      gapReason: 'browser_restarted'
    })
  })

  const gaps = (meetingId: string) =>
    prisma.transcriptSegment.findMany({ where: { meetingId, kind: 'gap' }, orderBy: { seq: 'asc' } })
  const lose = async (meetingId: string, reason: 'call_lost' | 'join_timeout' = 'call_lost') =>
    app.meetings.report((await attemptOf(meetingId)).id, { state: 'failed', reason })
  const meetingOf = (id: string) => prisma.meeting.findUniqueOrThrow({ where: { id } })

  it('comes back from a lost call with one gap, however many browsers it takes, and blames no pod (§5.5)', async () => {
    const pod = await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    advance(60_000)
    await lose(meeting.id)
    expect(await meetingOf(meeting.id)).toMatchObject({ state: 'rejoining', restarts: 1 })
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: pod } })).consecutiveCrashes).toBe(0)
    advance(20_000)
    await lose(meeting.id, 'join_timeout')
    advance(20_000)
    await inCall(meeting.id)
    expect(await meetingOf(meeting.id)).toMatchObject({ state: 'in_call', restarts: 2 })
    expect(await gaps(meeting.id)).toMatchObject([{ startMs: 60_000, endMs: 100_000, gapReason: 'browser_restarted' }])
  })

  it('marks in the transcript where it lost a call it could not come back to (§5.5)', async () => {
    await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    advance(60_000)
    await lose(meeting.id)
    for (let i = 0; i < 3; i++) {
      advance(20_000)
      await lose(meeting.id, 'join_timeout')
    }
    expect(await meetingOf(meeting.id)).toMatchObject({ state: 'failed', reason: 'call_lost', restarts: 3 })
    expect(await gaps(meeting.id)).toMatchObject([{ startMs: 60_000, endMs: 60_000, gapReason: 'call_lost' }])
  })

  it('stays out when it loses the call again soon while its account is in another meeting, so two never chase each other (§5.5)', async () => {
    await readyPod()
    const one = await join()
    await inCall(one.id)
    const two = await join('xyz-abcd-efg')
    await inCall(two.id)
    // Each is put out by the other's return, once.
    for (const meeting of [one, two]) {
      advance(30_000)
      await lose(meeting.id)
      expect((await meetingOf(meeting.id)).state).toBe('rejoining')
      advance(30_000)
      await inCall(meeting.id)
    }
    advance(30_000)
    await lose(one.id)
    expect(await meetingOf(one.id)).toMatchObject({ state: 'failed', reason: 'call_lost', restarts: 1 })
    expect((await gaps(one.id)).map((gap) => gap.gapReason)).toEqual(['browser_restarted', 'call_lost'])
    // Alone with its account now, the other one may still come back.
    await lose(two.id)
    expect(await meetingOf(two.id)).toMatchObject({ state: 'rejoining', restarts: 2 })
  })

  it('comes back from a second loss that is not soon after the first (§5.5)', async () => {
    await readyPod()
    const one = await join()
    await inCall(one.id)
    await inCall((await join('xyz-abcd-efg')).id)
    await lose(one.id)
    await inCall(one.id)
    advance(10 * 60_000)
    await lose(one.id)
    expect(await meetingOf(one.id)).toMatchObject({ state: 'rejoining', restarts: 2 })
  })

  it("takes a replayed rejoin's time from the runner, within the attempt's life", async () => {
    await readyPod()
    const meeting = await join()
    const first = await inCall(meeting.id)
    advance(60_000)
    await app.meetings.report(first.id, { state: 'failed', reason: 'browser_crashed' })
    const second = await attemptOf(meeting.id)
    advance(10_000)
    const backIn = t
    advance(20_000)
    await app.meetings.report(second.id, { state: 'in_call', at: backIn })
    expect((await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: second.id } })).clockOffsetMs).toBe(70_000)
    const third = await attemptOf(meeting.id)
    expect(third.id).toBe(second.id)
    advance(1_000)
    await app.meetings.report(second.id, { state: 'failed', reason: 'browser_crashed' })
    const fourth = await attemptOf(meeting.id)
    await app.meetings.report(fourth.id, { state: 'in_call', at: 0 })
    expect((await prisma.meetingAttempt.findUniqueOrThrow({ where: { id: fourth.id } })).clockOffsetMs).toBe(91_000)
  })

  it('ends a meeting told to leave when its browser crashes before confirming, without a replacement', async () => {
    await readyPod()
    const meeting = await join()
    const attempt = await inCall(meeting.id)
    await app.meetings.leave(meeting.id, 'left')
    await app.meetings.report(attempt.id, { state: 'failed', reason: 'browser_crashed' })
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      state: 'ended',
      reason: 'left'
    })
    expect(await prisma.meetingAttempt.count()).toBe(1)
  })

  it('finishes an upload left open on a lost pod with what arrived', async () => {
    const pod = await readyPod()
    const meeting = await join()
    const attempt = await inCall(meeting.id)
    const prefix = `org-1/${meeting.id}/`
    await store.put(`${prefix}parts/audio-1/00001`, Buffer.from('ogg-1'), 'application/octet-stream')
    await prisma.recordingFile.create({
      data: {
        meetingId: meeting.id,
        attemptId: attempt.id,
        kind: 'audio',
        part: 1,
        startMs: 0,
        objectKey: `${prefix}audio-1.ogg`,
        contentType: 'audio/ogg',
        state: 'uploading',
        parts: [1]
      }
    })
    cluster.pods.delete(pod)
    await scheduler.sweep()
    expect(await prisma.recordingFile.findFirstOrThrow()).toMatchObject({ state: 'partial', bytes: 5n })
    expect(await (await store.get(`${prefix}audio-1.ogg`)).text()).toBe('ogg-1')
  })
})

describe('the fence (§5.3)', () => {
  it('releases a pod silent past the fence time, and keeps its meeting reserved', async () => {
    const pod = await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    advance(299_000)
    await scheduler.sweep()
    expect(cluster.claims.has(claimName(pod))).toBe(true)
    advance(2_000)
    await scheduler.sweep()
    expect(cluster.claims.has(claimName(pod))).toBe(false)
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: pod } })).state).toBe('draining')
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).state).toBe('in_call')
  })

  it('tries a fence again when deleting the claim failed', async () => {
    const pod = await readyPod()
    const meeting = await join()
    await inCall(meeting.id)
    advance(301_000)
    cluster.failDeletes = 1
    await expect(scheduler.sweep()).rejects.toThrow('refused')
    expect(cluster.claims.has(claimName(pod))).toBe(true)
    await scheduler.sweep()
    expect(cluster.claims.has(claimName(pod))).toBe(false)
    expect((await prisma.pod.findUniqueOrThrow({ where: { id: pod } })).state).toBe('draining')
  })

  it('counts silence only from when this replica took the Lease', async () => {
    const pod = await readyPod()
    await join()
    advance(400_000)
    scheduler.startedLeading()
    await scheduler.sweep()
    expect(cluster.claims.has(claimName(pod))).toBe(true)
  })
})
