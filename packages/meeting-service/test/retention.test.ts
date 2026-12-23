import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { buildCli } from '../src/cli.js'
import { apiConfig, noRunners } from './config.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import { KEEP_GRACE_MS, KeptRecordings } from '../src/files/kept.js'
import { Recordings } from '../src/files/recordings.js'
import { countTranscription } from '../src/meetings/usage.js'
import { claimName, type ClusterClaim, type ClusterPod, type PoolCluster } from '../src/scheduler/cluster.js'
import { Retention } from '../src/scheduler/retention.js'
import type { Scheduler } from '../src/scheduler/scheduler.js'
import { prisma } from './setup.db.js'

// Retention and the meter (google-meeting-service.md §10.4, §14) on a fake clock.

const config = apiConfig()

const HOUR = 3_600_000
const DAY = 86_400_000
const AGENT = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'

class FakeCluster implements PoolCluster {
  claims = new Map<string, ClusterClaim>()
  pods = new Map<string, ClusterPod>()
  async createClaim(podRowId: string) {
    this.claims.set(claimName(podRowId), { name: claimName(podRowId), podRowId })
  }
  async deleteClaim(name: string) {
    this.claims.delete(name)
  }
  async listClaims() {
    return [...this.claims.values()]
  }
  async listPods() {
    return [...this.pods.values()]
  }
}

let t: number
const clock = { now: () => new Date(t) }
const advance = (ms: number) => {
  t += ms
}
let app: MeetingServiceApp
let scheduler: Scheduler
let store: ReturnType<typeof memoryObjectStore>

async function readyPod(): Promise<string> {
  const pod = await prisma.pod.create({
    data: {
      claimName: `claim-${Math.random()}`,
      state: 'ready',
      slots: 1,
      createdAt: clock.now(),
      readyAt: clock.now()
    }
  })
  await prisma.podSlot.create({ data: { podId: pod.id, slot: 0, connectedAt: clock.now(), lastSeenAt: clock.now() } })
  return pod.id
}

async function join(code = 'abc-defg-hij') {
  const answer = await app.meetings.join({
    orgId: 'org-1',
    agentId: AGENT,
    sessionId: `session-${code}`,
    requesterUserId: 'user-1',
    agentName: 'Helper',
    routeTicket: 'amrt1.x.y',
    url: `https://meet.google.com/${code}`
  })
  if (!answer.ok) throw new Error(answer.code)
  return answer.meeting
}

const current = async (meetingId: string) => {
  const meeting = await prisma.meeting.findUniqueOrThrow({ where: { id: meetingId } })
  return meeting.currentAttemptId!
}

async function inCall(meetingId: string): Promise<string> {
  const attempt = await current(meetingId)
  for (const state of ['signing_in', 'joining', 'in_call'] as const) await app.meetings.report(attempt, { state })
  return attempt
}

/** A meeting ten minutes in the call, with content in every place retention clears. */
async function endedMeeting() {
  const meeting = await join()
  const attempt = await inCall(meeting.id)
  await countTranscription(prisma, { ...meeting, admittedAt: clock.now() }, 1, 10_000, clock.now())
  const prefix = Recordings.meetingPrefix(meeting.orgId, meeting.id)
  await prisma.transcriptSegment.create({
    data: { meetingId: meeting.id, version: 'live', seq: 1, kind: 'speech', startMs: 0, endMs: 10_000, text: 'hello' }
  })
  await prisma.meetingParticipant.create({
    data: { meetingId: meeting.id, name: 'Ada', firstSeenAt: clock.now(), lastSeenAt: clock.now() }
  })
  await prisma.chatMessage.create({
    data: { meetingId: meeting.id, kind: 'notice', text: 'Notetaker for Helper', state: 'sent', createdAt: clock.now() }
  })
  await prisma.recordingFile.create({
    data: {
      meetingId: meeting.id,
      attemptId: attempt,
      kind: 'audio',
      part: 1,
      objectKey: `${prefix}audio-1.ogg`,
      contentType: 'audio/ogg',
      bytes: 4,
      state: 'ready',
      parts: [3]
    }
  })
  await store.put(`${prefix}audio-1.ogg`, Buffer.from('OggS'), 'audio/ogg')
  await store.put(`${prefix}parts/audio-1/00003`, Buffer.from('left'), 'application/octet-stream')
  await store.put(`${prefix}transcript.json`, Buffer.from('{}'), 'application/json')
  advance(600_000)
  await app.meetings.report(attempt, { state: 'ended', reason: 'alone' })
  return { meeting, prefix }
}

const content = async (meetingId: string) => ({
  segments: await prisma.transcriptSegment.count({ where: { meetingId } }),
  participants: await prisma.meetingParticipant.count({ where: { meetingId } }),
  chats: await prisma.chatMessage.count({ where: { meetingId } })
})

beforeEach(async () => {
  t = Date.parse('2026-12-01T09:00:00Z')
  store = memoryObjectStore()
  await prisma.botAccount.create({
    data: { email: 'notetaker@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
  })
  app = await buildApp({ config, prisma, clock, review: noRunners, cluster: new FakeCluster(), objectStore: store })
  scheduler = app.scheduler!
  scheduler.startedLeading()
  await readyPod()
})

afterEach(async () => {
  await app.shutdown()
})

describe('retention (§10.4)', () => {
  it('deletes content 7 days after the end, the meeting row 90 days later, and usage after a year', async () => {
    const { meeting, prefix } = await endedMeeting()
    const unrelated = 'org-2/00000000-0000-4000-8000-000000000001/audio-1.ogg'
    await store.put(unrelated, Buffer.from('OggS'), 'audio/ogg')

    advance(7 * DAY - HOUR)
    await scheduler.housekeep()
    expect(await content(meeting.id)).toEqual({ segments: 1, participants: 1, chats: 1 })
    expect([...store.objects.keys()].filter((key) => key.startsWith(prefix))).toHaveLength(3)

    advance(HOUR)
    await scheduler.housekeep()
    const purged = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    expect(purged.purgedAt).toEqual(clock.now())
    expect(await content(meeting.id)).toEqual({ segments: 0, participants: 0, chats: 0 })
    expect([...store.objects.keys()]).toEqual([unrelated])
    expect(await prisma.recordingFile.findMany({ where: { meetingId: meeting.id } })).toEqual([
      expect.objectContaining({ state: 'deleted', parts: [] })
    ])
    expect(await prisma.meetingStateHistory.count({ where: { meetingId: meeting.id } })).toBeGreaterThan(0)

    advance(90 * DAY - HOUR)
    await scheduler.housekeep()
    expect(await prisma.meeting.findUnique({ where: { id: meeting.id } })).not.toBeNull()
    advance(DAY)
    await scheduler.housekeep()
    expect(await prisma.meeting.findUnique({ where: { id: meeting.id } })).toBeNull()
    expect(await prisma.meetingStateHistory.count()).toBe(0)
    expect(await prisma.meetingAttempt.count()).toBe(0)
    expect(await prisma.eventOutbox.count()).toBe(0)
    expect(await prisma.meetingUsage.findUnique({ where: { meetingId: meeting.id } })).not.toBeNull()

    advance(365 * DAY - 97 * DAY)
    await scheduler.housekeep()
    expect(await prisma.meetingUsage.findUnique({ where: { meetingId: meeting.id } })).toBeNull()
  })

  it('deletes only the keys its rows name, leaving an unrecorded part to the bucket backstop', async () => {
    const { meeting, prefix } = await endedMeeting()
    const orphan = `${prefix}parts/audio-1/00009`
    await store.put(orphan, Buffer.from('lost'), 'application/octet-stream')
    advance(7 * DAY)
    await scheduler.housekeep()
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).purgedAt).not.toBeNull()
    expect([...store.objects.keys()]).toEqual([orphan])
  })

  it('leaves a live meeting and one not yet expired alone, and purges nothing while not leading', async () => {
    const live = await join('xyz-abcd-efg')
    await inCall(live.id)
    advance(30 * DAY)
    scheduler.stoppedLeading()
    await scheduler.housekeep()
    scheduler.startedLeading()
    await scheduler.housekeep()
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: live.id } })).toMatchObject({
      state: 'in_call',
      purgedAt: null
    })
  })

  it('keeps a meeting whose objects could not be deleted for the next run', async () => {
    const { meeting } = await endedMeeting()
    advance(7 * DAY)
    const remove = store.delete
    store.delete = async () => {
      throw new Error('the object store refused')
    }
    await scheduler.housekeep()
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).purgedAt).toBeNull()
    expect(await content(meeting.id)).toEqual({ segments: 1, participants: 1, chats: 1 })
    store.delete = remove
    advance(HOUR)
    await scheduler.housekeep()
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).purgedAt).not.toBeNull()
  })

  it('lets no finalizer write a transcript once the meeting expired', async () => {
    const { meeting, prefix } = await endedMeeting()
    store.objects.delete(`${prefix}transcript.json`)
    advance(7 * DAY)
    expect(await scheduler.finalize()).toBe(0)
    expect(store.objects.has(`${prefix}transcript.json`)).toBe(false)
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).readyAt).toBeNull()
    await scheduler.housekeep()
    expect([...store.objects.keys()].filter((key) => key.startsWith(prefix))).toEqual([])
  })

  it('keeps expired meetings that could not be purged from taking the finalizer from newer ones', async () => {
    for (let i = 0; i < 6; i++)
      await prisma.meeting.create({
        data: {
          orgId: 'org-1',
          agentId: AGENT,
          sessionId: `session-old-${i}`,
          requesterUserId: 'user-1',
          agentName: 'Helper',
          routeTicket: 'amrt1.x.y',
          meetingCode: `old-code-${i}`,
          state: 'ended',
          createdAt: clock.now(),
          admittedAt: clock.now(),
          endedAt: clock.now(),
          expiresAt: clock.now()
        }
      })
    store.delete = async () => {
      throw new Error('access denied')
    }
    const { meeting } = await endedMeeting()
    advance(DAY)
    await scheduler.housekeep()
    expect(await scheduler.finalize()).toBe(1)
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).readyAt).not.toBeNull()
  })

  describe('a recording the notes keep (§8.4)', () => {
    const asked: string[][] = []
    let present: string[]
    const kept = () =>
      new KeptRecordings({
        prisma,
        store,
        clock,
        keptTagging: 'ac-cache=live',
        controlPlaneUrl: 'http://control-plane.example.test',
        tokenFile: '/run/token',
        readFile: () => 'service-token\n',
        fetch: async (url, init) => {
          expect(String(url)).toBe('http://control-plane.example.test/api/v1/internal/meeting-service/notes')
          expect((init?.headers as Record<string, string>).authorization).toBe('Bearer service-token')
          const body = JSON.parse(String(init?.body)) as { meetings: { meetingId: string }[] }
          asked.push(body.meetings.map((m) => m.meetingId))
          return Response.json({ present })
        }
      })

    beforeEach(() => {
      asked.length = 0
      present = []
    })

    const taggingRetention = () =>
      new Retention({
        prisma,
        store,
        clock,
        options: { retentionDays: 7, auditRetentionDays: 365, prefix: 'meetings/', keptTagging: 'ac-cache=live' }
      })
    // The transcript's row, as finalizing writes it.
    async function withTranscript(meetingId: string, prefix: string) {
      const objectKey = `${prefix}transcript.json`
      await prisma.recordingFile.create({
        data: { meetingId, kind: 'transcript', part: 1, objectKey, contentType: 'application/json', state: 'ready' }
      })
      return objectKey
    }

    it('keeps the transcript with the audio past retention, and deletes both once the notes are gone', async () => {
      const { meeting, prefix } = await endedMeeting()
      const transcript = await withTranscript(meeting.id, prefix)
      expect(await kept().keep(meeting.id)).toBe(1)
      expect(store.tags.get(transcript)).toBe('ac-cache=live')
      advance(7 * DAY)
      await scheduler.housekeep()
      expect(await content(meeting.id)).toEqual({ segments: 0, participants: 0, chats: 0 })
      expect([...store.objects.keys()].sort()).toEqual([`${prefix}audio-1.ogg`, transcript])
      present = [meeting.id]
      advance(120 * DAY)
      expect(await kept().reconcile()).toBe(0)
      expect(store.objects.has(transcript)).toBe(true)
      // Notes saved again renew the hold; once they are deleted, the next check takes both files.
      expect(await kept().keep(meeting.id)).toBe(1)
      present = []
      expect(await kept().reconcile()).toBe(0)
      advance(KEEP_GRACE_MS + 1000)
      expect(await kept().reconcile()).toBe(1)
      expect([...store.objects.keys()]).toEqual([])
      const files = await prisma.recordingFile.findMany({ where: { meetingId: meeting.id } })
      expect(files.map((file) => file.state)).toEqual(['deleted', 'deleted'])
    })

    it('keeps shared screens with the notes, and deletes them and the presenter with the notes or by retention (§7.6)', async () => {
      const { meeting, prefix } = await endedMeeting()
      const video = async (seq: number, state: 'ready' | 'uploading') => {
        const objectKey = `${prefix}video-1-${seq}.webm`
        await prisma.recordingFile.create({
          data: {
            ...{ meetingId: meeting.id, kind: 'video', part: 1, seq, share: 1, presenter: 'Ada', state, objectKey },
            contentType: 'video/webm',
            parts: state === 'uploading' ? [1] : []
          }
        })
        const key = state === 'ready' ? objectKey : `${prefix}parts/video-1-${seq}/00001`
        await store.put(key, Buffer.from('webm'), 'video/webm')
        return key
      }
      const whole = await video(1, 'ready')
      await video(2, 'uploading')
      expect(await kept().keep(meeting.id)).toBe(1)
      expect(store.tags.get(whole)).toBe('ac-cache=live')
      advance(7 * DAY)
      await scheduler.housekeep()
      expect([...store.objects.keys()].sort()).toEqual([`${prefix}audio-1.ogg`, whole])
      advance(KEEP_GRACE_MS)
      expect(await kept().reconcile()).toBe(1)
      expect([...store.objects.keys()]).toEqual([])
      const rows = await prisma.recordingFile.findMany({ where: { meetingId: meeting.id, kind: 'video' } })
      expect(rows.map((r) => [r.state, r.presenter])).toEqual([
        ['deleted', null],
        ['deleted', null]
      ])
    })

    it('saves the transcript of a meeting held when only audio was kept, before the bucket or the purge takes it', async () => {
      const { meeting, prefix } = await endedMeeting()
      const transcript = await withTranscript(meeting.id, prefix)
      const holdAsBefore = () =>
        prisma.meeting.update({ where: { id: meeting.id }, data: { recordingKeptAt: clock.now() } })
      await holdAsBefore()
      present = [meeting.id]
      advance(KEEP_GRACE_MS + 1000)
      await kept().reconcile()
      expect(store.tags.get(transcript)).toBe('ac-cache=live')
      // With no check in between, the purge tags it itself.
      store.tags.clear()
      const retention = taggingRetention()
      advance(7 * DAY)
      expect(await retention.purge()).toBe(1)
      expect(store.tags.get(transcript)).toBe('ac-cache=live')
      expect(store.objects.has(transcript)).toBe(true)
    })

    it('lets a transcript the bucket already took go, and still keeps the audio', async () => {
      const { meeting, prefix } = await endedMeeting()
      const transcript = await withTranscript(meeting.id, prefix)
      store.objects.delete(transcript)
      expect(await kept().keep(meeting.id)).toBe(1)
      advance(7 * DAY)
      const retention = taggingRetention()
      expect(await retention.purge()).toBe(1)
      expect([...store.objects.keys()]).toEqual([`${prefix}audio-1.ogg`])
      expect(
        (await prisma.recordingFile.findFirstOrThrow({ where: { meetingId: meeting.id, kind: 'transcript' } })).state
      ).toBe('deleted')
    })

    it('keeps the audio and the row past retention while the notes exist, and purges the rest', async () => {
      const { meeting, prefix } = await endedMeeting()
      expect(await kept().keep(meeting.id)).toBe(1)
      expect(store.tags.get(`${prefix}audio-1.ogg`)).toBe('ac-cache=live')
      advance(7 * DAY)
      await scheduler.housekeep()
      expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).purgedAt).not.toBeNull()
      expect(await content(meeting.id)).toEqual({ segments: 0, participants: 0, chats: 0 })
      expect([...store.objects.keys()]).toEqual([`${prefix}audio-1.ogg`])
      expect(await prisma.recordingFile.findMany({ where: { meetingId: meeting.id } })).toEqual([
        expect.objectContaining({ state: 'ready' })
      ])
      present = [meeting.id]
      expect(await kept().reconcile()).toBe(0)
      expect(asked).toEqual([[meeting.id]])
      advance(120 * DAY)
      await scheduler.housekeep()
      expect(await prisma.meeting.findUnique({ where: { id: meeting.id } })).not.toBeNull()
    })

    it('releases a hold whose notes are gone: the audio of a purged meeting goes, then its row', async () => {
      const { meeting, prefix } = await endedMeeting()
      await kept().keep(meeting.id)
      advance(7 * DAY)
      await scheduler.housekeep()
      expect(await kept().reconcile()).toBe(1)
      expect([...store.objects.keys()].filter((key) => key.startsWith(prefix))).toEqual([])
      expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
        recordingKeptAt: null
      })
      expect(await prisma.recordingFile.findMany({ where: { meetingId: meeting.id } })).toEqual([
        expect.objectContaining({ state: 'deleted' })
      ])
      advance(91 * DAY)
      await scheduler.housekeep()
      expect(await prisma.meeting.findUnique({ where: { id: meeting.id } })).toBeNull()
    })

    it('leaves a fresh hold alone, and lets retention take a released one that was never purged', async () => {
      const { meeting, prefix } = await endedMeeting()
      await kept().keep(meeting.id)
      advance(KEEP_GRACE_MS - 1000)
      expect(await kept().reconcile()).toBe(0)
      expect(asked).toEqual([])
      advance(2000)
      expect(await kept().reconcile()).toBe(1)
      expect(store.objects.has(`${prefix}audio-1.ogg`)).toBe(true)
      advance(7 * DAY)
      await scheduler.housekeep()
      expect([...store.objects.keys()].filter((key) => key.startsWith(prefix))).toEqual([])
    })

    it('refuses to keep without a kept tag', async () => {
      const { meeting } = await endedMeeting()
      const bare = new KeptRecordings({ prisma, store, clock })
      await expect(bare.keep(meeting.id)).rejects.toThrow('no kept tag')
      expect(await bare.reconcile()).toBe(0)
    })
  })

  it('deletes tickets an hour after they expired and audit rows past their retention', async () => {
    const meeting = await join()
    const attempt = await current(meeting.id)
    const account = await prisma.botAccount.findFirstOrThrow()
    const ticket = (expiresAt: number) =>
      prisma.signInTicket.create({
        data: {
          tokenHash: new Uint8Array(Buffer.from(String(Math.random()))),
          attemptId: attempt,
          accountId: account.id,
          podIp: '192.0.2.7',
          createdAt: new Date(expiresAt - 120_000),
          expiresAt: new Date(expiresAt)
        }
      })
    const old = await ticket(t - HOUR - 1)
    const recent = await ticket(t - HOUR + 60_000)
    const audit = (at: number) =>
      prisma.samlAudit.create({ data: { at: new Date(at), outcome: 'signed', sourceIp: '192.0.2.7' } })
    await audit(t - 365 * DAY - 1)
    const kept = await audit(t - 364 * DAY)
    await scheduler.housekeep()
    expect((await prisma.signInTicket.findMany()).map((row) => row.id)).toEqual([recent.id])
    expect(await prisma.signInTicket.findUnique({ where: { id: old.id } })).toBeNull()
    expect((await prisma.samlAudit.findMany()).map((row) => row.id)).toEqual([kept.id])
  })

  it('checks the bucket lifecycle and never throws', async () => {
    const retention = app.retention!
    expect(await retention.checkBucketLifecycle()).toMatchObject({ ok: false, problem: 'missing', want: 8 })
    store.lifecycle =
      '<LifecycleConfiguration><Rule><ID>m</ID><Filter><Prefix>meetings/</Prefix></Filter><Status>Enabled</Status><Expiration><Days>8</Days></Expiration></Rule></LifecycleConfiguration>'
    expect(await retention.checkBucketLifecycle()).toEqual({ ok: true, days: 8 })
    store.lifecycle = new Error('access denied')
    expect(await retention.checkBucketLifecycle()).toMatchObject({ ok: false, level: 'error', problem: 'unreadable' })
  })
})

describe('the meter (§14)', () => {
  it('counts transcription while live, and time in the call over a restart at the end', async () => {
    const meeting = await join()
    const first = await inCall(meeting.id)
    const admittedAt = clock.now()
    await countTranscription(prisma, { ...meeting, admittedAt }, 2, 20_000, clock.now())
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      orgId: 'org-1',
      agentId: AGENT,
      admittedAt,
      endedAt: null,
      audioSeconds: 20,
      transcribeCalls: 2
    })
    advance(300_000)
    await app.meetings.report(first, { state: 'failed', reason: 'browser_crashed' })
    advance(30_000)
    const second = await inCall(meeting.id)
    expect(second).not.toBe(first)
    advance(120_000)
    await app.meetings.report(second, { state: 'ended', reason: 'alone' })
    await countTranscription(prisma, { ...meeting, admittedAt }, 1, 420_000, clock.now())
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      admittedAt,
      endedAt: new Date(t),
      inCallSeconds: 420,
      audioSeconds: 440,
      transcribeCalls: 3
    })
  })

  it('writes no usage row for a meeting never admitted', async () => {
    const meeting = await join()
    await app.meetings.report(await current(meeting.id), { state: 'failed', reason: 'waiting_timeout' })
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({ state: 'failed' })
    expect(await prisma.meetingUsage.count()).toBe(0)
  })

  it('reads usage from the command line, filtered by organization, agent and end time', async () => {
    const row = (meetingId: string, orgId: string, endedAt: string | null, seconds: number) =>
      prisma.meetingUsage.create({
        data: {
          meetingId,
          orgId,
          agentId: AGENT,
          admittedAt: new Date('2026-11-30T10:00:00Z'),
          endedAt: endedAt ? new Date(endedAt) : null,
          inCallSeconds: seconds,
          audioSeconds: seconds,
          transcribeCalls: 1
        }
      })
    await row('00000000-0000-4000-8000-00000000000a', 'org-1', '2026-11-30T11:00:00Z', 100)
    await row('00000000-0000-4000-8000-00000000000b', 'org-1', '2026-12-01T11:00:00Z', 200)
    await row('00000000-0000-4000-8000-00000000000c', 'org-1', null, 50)
    await row('00000000-0000-4000-8000-00000000000d', 'org-2', '2026-12-01T12:00:00Z', 400)
    const lines: string[] = []
    const run = async (...args: string[]) => {
      lines.length = 0
      await buildCli((line) => lines.push(line)).parseAsync(['usage', ...args], { from: 'user' })
      return JSON.parse(lines.join('\n')) as {
        rows: { meetingId: string; endedAt: string | null }[]
        totals: Record<string, number>
      }
    }
    const december = await run('--org', 'org-1', '--since', '2026-12-01')
    expect(december.rows.map((r) => r.meetingId.slice(-1))).toEqual(['b'])
    expect(december.totals).toEqual({
      meetings: 1,
      inCallSeconds: 200,
      audioSeconds: 200,
      transcribeCalls: 1,
      screenSeconds: 0,
      screenBytes: 0
    })
    const withLive = await run('--org', 'org-1', '--live', '--agent', AGENT)
    expect(withLive.rows.map((r) => r.meetingId.slice(-1))).toEqual(['a', 'b', 'c'])
    expect(withLive.totals.inCallSeconds).toBe(350)
    const all = await run('--until', '2026-12-01T11:30:00Z')
    expect(all.rows.map((r) => r.meetingId.slice(-1))).toEqual(['a', 'b'])
    await expect(run('--since', 'yesterday')).rejects.toThrow('expected a date')
  })
})
