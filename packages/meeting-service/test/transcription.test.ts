import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { loadConfig } from '../src/config/env.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import type { Meeting } from '../src/generated/prisma/client.js'
import type { PoolCluster } from '../src/scheduler/cluster.js'
import { staticCredentials } from '../src/transcription/credentials.js'
import { FINAL_TRIES, MISSING_FILE_GRACE_MS, RETRY_AFTER_MS, SETTLE_MS } from '../src/transcription/final.js'
import { LIVE_RETRIES, LiveTranscriber } from '../src/transcription/live.js'
import { openAiTranscription } from '../src/transcription/openai.js'
import { fakeOpenAi, type FakeServer, type TranscriptionCall } from './fakes.js'
import { oggOpus } from './ogg-fixture.js'
import { prisma } from './setup.db.js'

const AGENT = '0b9f6c4e-8a52-4d0b-9f43-2b7f0e5d8a11'
const dir = mkdtempSync(join(tmpdir(), 'meeting-transcription-'))
const keyFile = join(dir, 'openai-key')
writeFileSync(keyFile, 'sk-test-static\n')

let t: number
const clock = { now: () => new Date(t) }
let openai: FakeServer<TranscriptionCall>
type Answer = { status: number; json: unknown }
let answer: (call: TranscriptionCall, index: number) => Answer | Promise<Answer>

beforeEach(async () => {
  t = Date.parse('2026-12-17T10:00:00Z')
  answer = () => ({ status: 200, json: { text: '' } })
  openai = await fakeOpenAi((call, index) => answer(call, index))
})

afterEach(async () => {
  await openai.close()
})

const meetingRow = (data: Partial<Meeting> = {}) =>
  prisma.meeting.create({
    data: {
      orgId: 'org-1',
      agentId: AGENT,
      sessionId: 'session-1',
      requesterUserId: 'user-1',
      agentName: 'Helper',
      routeTicket: 'amrt1.x.y',
      meetingCode: 'abc-defg-hij',
      state: 'in_call',
      createdAt: clock.now(),
      admittedAt: clock.now(),
      ...data
    }
  })

const chunk = (meetingId: string, seq: number, startMs: number) => ({
  attemptId: crypto.randomUUID(),
  meetingId,
  seq,
  startMs,
  durationMs: 10_000,
  data: Buffer.from(`OggS-chunk-${seq}`)
})

describe('the live pass (§7.2)', () => {
  const live = () =>
    new LiveTranscriber({
      prisma,
      clock,
      credentials: staticCredentials(keyFile),
      client: openAiTranscription({ baseUrl: `${openai.url}/v1` }),
      model: 'gpt-transcribe',
      mentionMinIntervalSec: 60,
      retryDelayMs: () => 1
    })

  it('stores each chunk as a live segment on the meeting clock and counts the calls and audio', async () => {
    const meeting = await meetingRow()
    const texts = ['  We start with the budget. ', '', 'Next item.']
    answer = (_call, i) => ({ status: 200, json: { text: texts[i], usage: { type: 'tokens', total_tokens: 9 } } })
    const sink = live()
    await sink.accept(chunk(meeting.id, 0, 0))
    await sink.accept(chunk(meeting.id, 1, 10_000))
    // A chunk of a rejoined attempt arrives with its offset already added by the hub.
    await sink.accept(chunk(meeting.id, 0, 95_000))
    await sink.settled()
    expect(openai.calls.map((c) => [c.path, c.authorization, c.model, c.format])).toEqual(
      Array(3).fill(['/v1/audio/transcriptions', 'Bearer sk-test-static', 'gpt-transcribe', 'json'])
    )
    expect(openai.calls[0]!.bytes.toString()).toBe('OggS-chunk-0')
    const rows = await prisma.transcriptSegment.findMany({ orderBy: { seq: 'asc' } })
    expect(rows.map((r) => [r.version, r.seq, r.kind, r.startMs, r.endMs, r.speaker, r.text])).toEqual([
      ['live', 1, 'speech', 0, 10_000, null, 'We start with the budget.'],
      ['live', 2, 'speech', 95_000, 105_000, null, 'Next item.']
    ])
    expect(rows[0]!.createdAt).toEqual(clock.now())
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'live'
    })
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      endedAt: null,
      audioSeconds: 30,
      transcribeCalls: 3
    })
  })

  it('sends mentioned at most once a minute, and only while the meeting is live', async () => {
    const meeting = await meetingRow({ lastEventSeq: 1 })
    answer = () => ({ status: 200, json: { text: 'Helper, can you note that?' } })
    const sink = live()
    await sink.accept(chunk(meeting.id, 0, 0))
    await sink.settled()
    t += 30_000
    await sink.accept(chunk(meeting.id, 1, 10_000))
    await sink.settled()
    t += 30_000
    await sink.accept(chunk(meeting.id, 2, 20_000))
    await sink.settled()
    const events = await prisma.eventOutbox.findMany({ orderBy: { seq: 'asc' } })
    expect(events.map((e) => [e.seq, e.kind, e.createdAt.getTime() - Date.parse('2026-12-17T10:00:00Z')])).toEqual([
      [2, 'mentioned', 0],
      [3, 'mentioned', 60_000]
    ])
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      lastEventSeq: 3,
      lastMentionAt: clock.now()
    })
    const ended = await meetingRow({ meetingCode: 'xyz-abcd-efg', state: 'ended', endedAt: clock.now() })
    await sink.accept(chunk(ended.id, 0, 0))
    await sink.settled()
    expect(await prisma.eventOutbox.count({ where: { meetingId: ended.id } })).toBe(0)
    expect(await prisma.transcriptSegment.count({ where: { meetingId: ended.id } })).toBe(1)
  })

  it('retries a failed call, skips the chunk after the last retry, and never stores it twice', async () => {
    const meeting = await meetingRow()
    let failing = LIVE_RETRIES + 1
    answer = () =>
      failing-- > 0 ? { status: 503, json: { error: 'busy' } } : { status: 200, json: { text: 'Back again.' } }
    const sink = live()
    await sink.accept(chunk(meeting.id, 0, 0))
    await sink.accept(chunk(meeting.id, 1, 10_000))
    await sink.accept(chunk(meeting.id, 1, 10_000))
    await sink.settled()
    expect(openai.calls).toHaveLength(LIVE_RETRIES + 3)
    const rows = await prisma.transcriptSegment.findMany()
    expect(rows.map((r) => [r.startMs, r.text])).toEqual([[10_000, 'Back again.']])
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      transcribeCalls: 2
    })
  })
})

describe('the api role', () => {
  it('transcribes live audio with the static key and model the configuration names', async () => {
    const config = loadConfig('api', {
      DATABASE_URL: process.env.DATABASE_URL,
      MEETING_PUBLIC_URL: 'https://meetings.example.test',
      MEETING_TOKEN_KEY_FILE: '/dev/null',
      MEETING_IDP_URL: 'https://meeting-idp.example.test',
      MEETING_SANDBOX_NAMESPACE: 'agents',
      MEETING_S3_ENDPOINT: 'https://s3.example.test',
      MEETING_S3_BUCKET: 'meetings',
      MEETING_S3_CREDENTIALS_FILE: '/dev/null',
      MEETING_DOWNLOAD_KEY_FILE: '/dev/null',
      MEETING_OPENAI_API_KEY_FILE: keyFile,
      MEETING_OPENAI_BASE_URL: `${openai.url}/v1`,
      MEETING_TRANSCRIBE_MODEL: 'gpt-live'
    })
    const app = await buildApp({ config, prisma, clock, review: async () => null, objectStore: memoryObjectStore() })
    try {
      const meeting = await meetingRow()
      answer = () => ({ status: 200, json: { text: 'Hello.' } })
      await app.live!.accept(chunk(meeting.id, 0, 0))
      await app.live!.settled()
      expect(openai.calls.map((c) => [c.authorization, c.model])).toEqual([['Bearer sk-test-static', 'gpt-live']])
      expect(await prisma.transcriptSegment.count({ where: { meetingId: meeting.id, text: 'Hello.' } })).toBe(1)
    } finally {
      await app.shutdown()
    }
  })
})

describe('the final pass (§7.2, §12.6)', () => {
  let app: MeetingServiceApp
  let store: ReturnType<typeof memoryObjectStore>
  const cluster: PoolCluster = {
    createClaim: async () => undefined,
    deleteClaim: async () => undefined,
    listClaims: async () => [],
    listPods: async () => []
  }

  const start = async (env: Record<string, string> = {}) => {
    const config = loadConfig('scheduler', {
      DATABASE_URL: process.env.DATABASE_URL,
      CP_INTERNAL_URL: 'http://control-plane.example.test',
      MEETING_CP_TOKEN_FILE: '/dev/null',
      MEETING_SANDBOX_NAMESPACE: 'agents',
      MEETING_WARM_POOL: 'meeting-pool',
      POD_NAMESPACE: 'control',
      MEETING_S3_ENDPOINT: 'https://s3.example.test',
      MEETING_S3_BUCKET: 'meetings',
      MEETING_S3_CREDENTIALS_FILE: '/dev/null',
      MEETING_OPENAI_API_KEY_FILE: keyFile,
      MEETING_OPENAI_BASE_URL: `${openai.url}/v1`,
      MEETING_DIARIZE_MODEL: 'gpt-diarize',
      ...env
    })
    store = memoryObjectStore()
    app = await buildApp({ config, prisma, clock, cluster, objectStore: store })
    app.scheduler!.startedLeading()
  }

  afterEach(async () => {
    await app?.shutdown()
  })

  /** An admitted meeting that ended, with its audio parts stored and a live transcript. */
  async function ended(parts: { seconds: number; startMs: number; state?: 'ready' | 'partial' | 'uploading' }[]) {
    const meeting = await meetingRow({
      state: 'ended',
      reason: 'alone',
      endedAt: clock.now(),
      lastEventSeq: 2,
      transcriptState: 'live'
    })
    for (const [i, part] of parts.entries()) {
      const objectKey = `org-1/${meeting.id}/audio-${i + 1}.ogg`
      await store.put(objectKey, oggOpus(part.seconds), 'audio/ogg')
      await prisma.recordingFile.create({
        data: {
          meetingId: meeting.id,
          kind: 'audio',
          part: i + 1,
          startMs: part.startMs,
          objectKey,
          contentType: 'audio/ogg',
          state: part.state ?? 'ready'
        }
      })
    }
    await prisma.transcriptSegment.createMany({
      data: [
        { meetingId: meeting.id, version: 'live', seq: 1, kind: 'speech', startMs: 0, endMs: 10_000, text: 'hello' },
        {
          meetingId: meeting.id,
          version: 'live',
          seq: 2,
          kind: 'gap',
          startMs: 1_300_000,
          endMs: 1_320_000,
          gapReason: 'browser_restarted'
        }
      ]
    })
    await prisma.meetingParticipant.create({
      data: { meetingId: meeting.id, name: 'Ada', firstSeenAt: clock.now(), lastSeenAt: clock.now() }
    })
    t += SETTLE_MS
    return meeting
  }

  const diarized = (...segments: [number, number, string, string][]) => ({
    status: 200,
    json: { text: '', segments: segments.map(([start, end, speaker, text]) => ({ start, end, speaker, text })) }
  })

  it('labels speakers across pieces and parts with reference clips, writes transcript.json, and sends ready', async () => {
    await start()
    const meeting = await ended([
      { seconds: 1_300, startMs: 0 },
      { seconds: 30, startMs: 1_320_000 }
    ])
    answer = (_call, i) =>
      [
        diarized([0, 5, 'A', 'Hello everyone.'], [5, 12, 'B', 'Hi, shall we start?']),
        diarized([0, 3, 'Speaker 1', 'Back to the plan.'], [3, 6, 'C', 'Agreed.']),
        diarized([0, 4, 'Speaker 3', 'Sorry, I dropped.'])
      ][i]!
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls.map((c) => [c.model, c.format, c.names, c.references])).toEqual([
      ['gpt-diarize', 'diarized_json', [], 0],
      ['gpt-diarize', 'diarized_json', ['Speaker 2', 'Speaker 1'], 2],
      ['gpt-diarize', 'diarized_json', ['Speaker 3', 'Speaker 1', 'Speaker 2'], 3]
    ])
    const final = await prisma.transcriptSegment.findMany({
      where: { meetingId: meeting.id, version: 'final' },
      orderBy: { seq: 'asc' }
    })
    expect(final.map((s) => [s.seq, s.kind, s.startMs, s.endMs, s.speaker, s.text ?? s.gapReason])).toEqual([
      [1, 'speech', 0, 5_000, 'Speaker 1', 'Hello everyone.'],
      [2, 'speech', 5_000, 12_000, 'Speaker 2', 'Hi, shall we start?'],
      [3, 'speech', 1_200_000, 1_203_000, 'Speaker 1', 'Back to the plan.'],
      [4, 'speech', 1_203_000, 1_206_000, 'Speaker 3', 'Agreed.'],
      [5, 'gap', 1_300_000, 1_320_000, null, 'browser_restarted'],
      [6, 'speech', 1_320_000, 1_324_000, 'Speaker 3', 'Sorry, I dropped.']
    ])
    const row = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    expect(row).toMatchObject({
      transcriptState: 'final',
      recordingState: 'ready',
      readyAt: clock.now(),
      lastEventSeq: 3,
      finalizeAttempts: 1
    })
    expect(await prisma.eventOutbox.findMany()).toEqual([
      expect.objectContaining({ meetingId: meeting.id, seq: 3, kind: 'ready', createdAt: clock.now() })
    ])
    const file = await prisma.recordingFile.findUniqueOrThrow({
      where: { meetingId_kind_part: { meetingId: meeting.id, kind: 'transcript', part: 1 } }
    })
    const json = JSON.parse(store.objects.get(file.objectKey)!.toString('utf8'))
    expect(file).toMatchObject({ objectKey: `org-1/${meeting.id}/transcript.json`, state: 'ready' })
    expect(json).toMatchObject({ meetingId: meeting.id, version: 'final', participants: ['Ada'] })
    expect(json.segments[0]).toEqual({ startMs: 0, endMs: 5_000, speaker: 'Speaker 1', text: 'Hello everyone.' })
    expect(json.segments[4]).toEqual({ startMs: 1_300_000, endMs: 1_320_000, gap: 'browser_restarted' })
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      transcribeCalls: 3,
      audioSeconds: 1_330
    })
    // Ready is sent once.
    t += RETRY_AFTER_MS
    expect(await app.scheduler!.finalize()).toBe(0)
  })

  it('keeps live speech of a part whose recording never arrived, and calls the recording partial', async () => {
    await start()
    const meeting = await ended([{ seconds: 30, startMs: 1_320_000 }])
    const pod = await prisma.pod.create({ data: { claimName: 'claim-1', state: 'ready', createdAt: clock.now() } })
    const account = await prisma.botAccount.create({
      data: { email: 'notetaker@bots.example.test', domain: 'bots.example.test', displayName: 'AgentConnect Notetaker' }
    })
    const attempt = (part: number) =>
      prisma.meetingAttempt.create({
        data: {
          meetingId: meeting.id,
          part,
          meetingCode: meeting.meetingCode,
          podId: pod.id,
          slot: part,
          accountId: account.id,
          state: 'ended',
          inCallAt: clock.now(),
          endedAt: clock.now(),
          clockOffsetMs: part === 1 ? 0 : 1_320_000
        }
      })
    await attempt(1)
    const second = await attempt(2)
    await prisma.recordingFile.updateMany({ where: { meetingId: meeting.id }, data: { attemptId: second.id } })
    // Part 1's file is still awaited within the grace.
    expect(await app.scheduler!.finalize()).toBe(0)
    t += MISSING_FILE_GRACE_MS
    answer = () => diarized([0, 4, 'A', 'Sorry, I dropped.'])
    expect(await app.scheduler!.finalize()).toBe(1)
    const final = await prisma.transcriptSegment.findMany({
      where: { meetingId: meeting.id, version: 'final' },
      orderBy: { seq: 'asc' }
    })
    expect(final.map((s) => [s.kind, s.startMs, s.speaker, s.text ?? s.gapReason])).toEqual([
      ['speech', 0, null, 'hello'],
      ['gap', 1_300_000, null, 'browser_restarted'],
      ['speech', 1_320_000, 'Speaker 1', 'Sorry, I dropped.']
    ])
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'final',
      recordingState: 'partial'
    })
  })

  it('drops the work of a try another replica claimed meanwhile, and lets that one publish', async () => {
    await start()
    const meeting = await ended([{ seconds: 20, startMs: 0 }])
    answer = async (_call, i) => {
      // A successor takes the next try while the first call is still out.
      if (i === 0) await prisma.meeting.update({ where: { id: meeting.id }, data: { finalizeAttempts: 2 } })
      return diarized([0, 4, 'A', i === 0 ? 'stale words' : 'winning words'])
    }
    expect(await app.scheduler!.finalize()).toBe(0)
    expect(await prisma.transcriptSegment.count({ where: { version: 'final' } })).toBe(0)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({ readyAt: null })
    expect(await app.scheduler!.finalize()).toBe(1)
    const final = await prisma.transcriptSegment.findMany({ where: { version: 'final', kind: 'speech' } })
    expect(final.map((s) => s.text)).toEqual(['winning words'])
    const json = JSON.parse(store.objects.get(`org-1/${meeting.id}/transcript.json`)!.toString('utf8'))
    expect(json.segments.map((s: { text?: string }) => s.text)).toContain('winning words')
  })

  it(`keeps the live text after ${FINAL_TRIES} failed tries and still sends ready`, async () => {
    await start()
    const meeting = await ended([{ seconds: 20, startMs: 0 }])
    answer = () => ({ status: 500, json: { error: 'down' } })
    for (let i = 0; i < FINAL_TRIES; i++) {
      await app.scheduler!.finalize()
      // A failed try waits before the next.
      expect(await app.scheduler!.finalize()).toBe(0)
      t += RETRY_AFTER_MS
    }
    // The live text stands only once the live pass has had its time.
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(FINAL_TRIES)
    const row = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    expect(row).toMatchObject({ transcriptState: 'live', finalizeAttempts: FINAL_TRIES, lastEventSeq: 3 })
    expect(row.readyAt).not.toBeNull()
    expect(await prisma.transcriptSegment.count({ where: { version: 'final' } })).toBe(0)
    const json = JSON.parse(store.objects.get(`org-1/${meeting.id}/transcript.json`)!.toString('utf8'))
    expect(json).toMatchObject({ version: 'live', segments: [{ startMs: 0, endMs: 10_000, text: 'hello' }, {}] })
  })

  it('waits for open uploads and the settle time, and sends nothing for a meeting never admitted', async () => {
    await start({ MEETING_OPENAI_API_KEY_FILE: '' })
    const meeting = await ended([{ seconds: 10, startMs: 0, state: 'uploading' }])
    await meetingRow({ meetingCode: 'nob-ody-came', state: 'failed', admittedAt: null, endedAt: clock.now() })
    expect(await app.scheduler!.finalize()).toBe(0)
    await prisma.recordingFile.updateMany({ data: { state: 'partial' } })
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(0)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'live',
      recordingState: 'partial'
    })
    expect((await prisma.eventOutbox.findMany()).map((e) => e.kind)).toEqual(['ready'])
    const fresh = await ended([{ seconds: 10, startMs: 0 }])
    t -= 1
    expect(await app.scheduler!.finalize()).toBe(0)
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: fresh.id } })).readyAt).toBeNull()
  })
})
