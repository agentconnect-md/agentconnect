import { RECORDING_COMMANDS } from '@agentconnect.md/protocol'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp, type MeetingServiceApp } from '../src/app.js'
import { apiConfig, noRunners } from './config.js'
import { memoryObjectStore } from '../src/files/object-store.js'
import type { Meeting } from '../src/generated/prisma/client.js'
import type { PoolCluster } from '../src/scheduler/cluster.js'
import { staticCredentials } from '../src/transcription/credentials.js'
import {
  FINAL_TRIES,
  LIVE_SETTLE_MS,
  MISSING_FILE_GRACE_MS,
  RETRY_AFTER_MS,
  SETTLE_MS
} from '../src/transcription/final.js'
import { LIVE_RETRIES, LiveTranscriber, type LiveTranscriberDeps } from '../src/transcription/live.js'
import { spokenCommand } from '../src/transcription/mention.js'
import type { AudioChunk } from '../src/runner/hub.js'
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

/** The commands listened for in every meeting. */
const AUDIO_WORDS = [
  ...RECORDING_COMMANDS.start_audio,
  ...RECORDING_COMMANDS.stop_audio,
  ...RECORDING_COMMANDS.stop_all
]

const chunk = (meetingId: string, seq: number, startMs: number, speaker?: string, durationMs = 10_000): AudioChunk => ({
  attemptId: crypto.randomUUID(),
  meetingId,
  seq,
  startMs,
  durationMs,
  source: speaker ? 'speaker' : 'mixed',
  ...(speaker ? { speaker: { name: speaker, by: 'meet' as const } } : {}),
  data: Buffer.from(`OggS-chunk-${seq}`)
})

/** The live rows a reader sees, in the order it pages them. */
const shown = async (meetingId: string) =>
  (
    await prisma.transcriptSegment.findMany({
      where: { meetingId, version: 'live', kind: { not: 'missed' } },
      orderBy: { seq: 'asc' }
    })
  ).map((r) => [r.kind, r.startMs, r.endMs, r.speaker, r.text])

describe('the live pass (§7.2)', () => {
  const live = (turn?: LiveTranscriberDeps['turn']) =>
    new LiveTranscriber({
      ...(turn ? { turn } : {}),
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
    await sink.settled()
    await sink.accept(chunk(meeting.id, 1, 10_000))
    await sink.settled()
    // A chunk of a rejoined attempt arrives with its offset already added by the hub.
    await sink.accept(chunk(meeting.id, 0, 95_000))
    await sink.settled()
    expect(openai.calls.map((c) => [c.path, c.authorization, c.model, c.format])).toEqual(
      Array(3).fill(['/v1/audio/transcriptions', 'Bearer sk-test-static', 'gpt-transcribe', 'json'])
    )
    expect(openai.calls[0]!.bytes.toString()).toBe('OggS-chunk-0')
    // Nothing was said in the second, so it leaves no row.
    expect(await shown(meeting.id)).toEqual([
      ['speech', 0, 10_000, null, 'We start with the budget.'],
      ['speech', 95_000, 105_000, null, 'Next item.']
    ])
    expect(await prisma.transcriptSegment.count({ where: { kind: 'missed' } })).toBe(0)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'live'
    })
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      endedAt: null,
      audioSeconds: 30,
      transcribeCalls: 3
    })
  })

  it("names each utterance's speaker, continues that speaker's text and listens for the names", async () => {
    const meeting = await meetingRow()
    await prisma.meetingParticipant.createMany({
      data: ['Ana', 'Bo'].map((name) => ({
        meetingId: meeting.id,
        name,
        firstSeenAt: clock.now(),
        lastSeenAt: clock.now()
      }))
    })
    const texts = ['我们先看 Kubernetes 的 rollout。', 'Sounds good.', '然后是预算。']
    answer = (_call, i) => ({ status: 200, json: { text: texts[i] } })
    const sink = live()
    await sink.accept(chunk(meeting.id, 0, 0, 'Ana', 4_000))
    await sink.settled()
    await sink.accept(chunk(meeting.id, 1, 3_000, 'Bo', 2_000))
    await sink.settled()
    await sink.accept(chunk(meeting.id, 2, 6_000, 'Ana', 3_000))
    await sink.settled()
    expect(openai.calls.map((c) => [c.prompt, c.keywords])).toEqual([
      [null, ['Helper', 'Ana', 'Bo', ...AUDIO_WORDS]],
      [null, ['Helper', 'Ana', 'Bo', ...AUDIO_WORDS]],
      ['我们先看 Kubernetes 的 rollout。', ['Helper', 'Ana', 'Bo', ...AUDIO_WORDS]]
    ])
    expect(await shown(meeting.id)).toEqual([
      ['speech', 0, 4_000, 'Ana', texts[0]],
      ['speech', 3_000, 5_000, 'Bo', texts[1]],
      ['speech', 6_000, 9_000, 'Ana', texts[2]]
    ])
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

  it('marks each segment that says the name, and keeps one speech event waiting for all that is said (§8.5)', async () => {
    const meeting = await meetingRow({ lastEventSeq: 1, agentName: 'Nova Helper', spokenName: 'Nova' })
    const said = ['Nova Helper是谁？', '那个Nova你查一下', 'Innovation first.', 'Nova, is it merged?', 'Nova again']
    answer = (_call, i) => ({ status: 200, json: { text: said[i] } })
    const sink = live()
    const say = async (seq: number) => {
      t += 5_000
      await sink.accept(chunk(meeting.id, seq, seq * 10_000, 'Ana'))
      await sink.settled()
    }
    const events = async () =>
      (await prisma.eventOutbox.findMany({ orderBy: { seq: 'asc' } })).map((e) => [e.seq, e.kind, e.createdAt])
    await say(0)
    await say(1)
    const second = clock.now()
    expect(await events()).toEqual([[2, 'speech', second]])
    // With no name in it too.
    await say(2)
    const third = clock.now()
    expect(await events()).toEqual([[2, 'speech', third]])
    // One already on its way no longer stands for what is said now.
    await prisma.eventOutbox.updateMany({ data: { attempts: 1 } })
    await say(3)
    const fourth = clock.now()
    expect(await events()).toEqual([
      [2, 'speech', third],
      [3, 'speech', fourth]
    ])
    await prisma.eventOutbox.updateMany({ data: { deliveredAt: clock.now() } })
    await say(4)
    expect((await events()).map(([seq]) => seq)).toEqual([2, 3, 4])
    const rows = await prisma.transcriptSegment.findMany({ orderBy: { seq: 'asc' } })
    expect(rows.map((r) => r.mentioned)).toEqual([true, true, false, true, true])
    expect(openai.calls[0]!.keywords).toEqual([
      'Nova Helper',
      'notetaker',
      'note taker',
      '会议纪要员',
      '纪要员',
      ...AUDIO_WORDS
    ])
  })

  describe('spoken commands (§7.6)', () => {
    const WHAT = { 'slot/screen': 'screen', 'slot/audio/switch': 'audio' }
    const calls = async (data: Partial<Meeting>, text: string, more: { startMs?: number; lateMs?: number } = {}) => {
      const meeting = await meetingRow({
        sessionId: crypto.randomUUID(),
        meetingCode: crypto.randomUUID(),
        agentName: 'Nova',
        screenAllowed: true,
        spokenName: 'Nova',
        ...data
      })
      const pod = await prisma.pod.create({ data: { claimName: crypto.randomUUID(), state: 'ready' } })
      const attempt = await prisma.meetingAttempt.create({
        data: {
          meetingId: meeting.id,
          part: 1,
          meetingCode: meeting.meetingCode,
          podId: pod.id,
          slot: 0,
          state: 'in_call',
          createdAt: clock.now(),
          clockOffsetMs: 30_000
        }
      })
      await prisma.meeting.update({ where: { id: meeting.id }, data: { currentAttemptId: attempt.id } })
      answer = () => ({ status: 200, json: { text } })
      const turns: unknown[] = []
      const sink = live(
        async (_pod, _slot, turn) =>
          void turns.push([WHAT[turn.type], turn.on, turn.by, turn.spokenAt, ...('screens' in turn ? ['screens'] : [])])
      )
      const startMs = more.startMs ?? 40_000
      t += startMs + 5000 + (more.lateMs ?? 2000)
      await sink.accept(chunk(meeting.id, 0, startMs, 'Ana', 5000))
      await sink.settled()
      const [row] = await prisma.transcriptSegment.findMany({ where: { meetingId: meeting.id } })
      const events = await prisma.eventOutbox.count({ where: { meetingId: meeting.id } })
      return { turns, mentioned: row!.mentioned, text: row!.text, events }
    }

    it('sends a start as said when its utterance began and a stop when it ended, and marks no question', async () => {
      expect(await calls({}, 'Nova, start video.')).toEqual({
        turns: [['screen', true, 'voice', 10_000]],
        mentioned: false,
        text: 'Nova, start video.',
        events: 0
      })
      expect((await calls({ spokenName: null }, '会议纪要员，停止录像')).turns).toEqual([
        ['screen', false, 'voice', 15_000]
      ])
    })

    it('listens for the commands beside the names, only where screens may be recorded', async () => {
      await calls({}, 'Nova, start video')
      await calls({ screenAllowed: false }, 'Nova, start video')
      const names = ['Nova', 'notetaker', 'note taker', '会议纪要员', '纪要员']
      const { start_audio, stop_audio, stop_all } = RECORDING_COMMANDS
      expect(openai.calls.map((c) => c.keywords)).toEqual([
        [...names, ...Object.values(RECORDING_COMMANDS).flat()],
        [...names, ...start_audio, ...stop_audio, ...stop_all]
      ])
    })

    it('uses the switch for audio in every meeting, and stops both with one frame', async () => {
      const none = { screenAllowed: false, spokenName: null, record: 'none' as const }
      expect((await calls(none, 'Notetaker, start audio')).turns).toEqual([['audio', true, 'voice', 10_000]])
      expect((await calls({}, '纪要员，停止录音')).turns).toEqual([['audio', false, 'voice', 15_000]])
      expect((await calls({}, 'Nova, stop recording.')).turns).toEqual([['audio', false, 'voice', 15_000, 'screens']])
      expect((await calls({}, 'Nova, start audio. Nova, start video.')).turns).toEqual([
        ['audio', true, 'voice', 10_000],
        ['screen', true, 'voice', 10_000]
      ])
    })

    it('still counts any other use of a name in the same words', async () => {
      const said = await calls({}, 'Notetaker, stop video. Nova, is it merged?')
      expect(said).toMatchObject({ turns: [['screen', false, 'voice', 15_000]], mentioned: true, events: 1 })
    })

    it('uses the switch for nothing late, before this browser, after the call, or where screens may not be recorded', async () => {
      expect((await calls({}, 'Nova, start video', { lateMs: 61_000 })).turns).toEqual([])
      expect((await calls({}, 'Nova, start video', { startMs: 20_000 })).turns).toEqual([])
      expect((await calls({ state: 'ended' }, 'Nova, start video')).turns).toEqual([])
      expect(await calls({ screenAllowed: false }, 'Nova, start video')).toMatchObject({ turns: [], mentioned: true })
    })

    it.each([
      ['Nova, start video', { screen: true }],
      ['OK. nova start video!', { screen: true }],
      ['Note-taker: Stop recording.', { audio: false, screen: false, both: true }],
      ['纪要员开始录像', { screen: true }],
      ['Nova，停止录像。谢谢', { screen: false }],
      ['会议纪要员，开始录屏。', { screen: true }],
      ['纪要员停止录屏', { screen: false }],
      ['Nova，关闭录屏', { screen: false }],
      ['Nova，录屏', {}],
      ['会议纪要员, stop video', { screen: false }],
      ['Nova, start video. Nova, stop video.', { screen: false }],
      ["Nova, don't start video", {}],
      ['Nova please start video', {}],
      ['Nova, stop video calls', {}],
      ['Innova, stop video', {}],
      ['start video', {}],
      ['start video, Nova', {}],
      ['Nova', {}],
      ['Nova, 打开录音', { audio: true }],
      ['Nova, stop recording. Nova, start audio.', { audio: true, screen: false }]
    ])('reads %j as %s', (text, turn) => {
      expect(spokenCommand(text, 'Nova', true).turn).toEqual(turn)
    })
  })

  it('retries a failed call, keeps the utterance missed after the last retry, and never holds it twice', async () => {
    const meeting = await meetingRow()
    let failing = LIVE_RETRIES + 1
    answer = () =>
      failing-- > 0 ? { status: 503, json: { error: 'busy' } } : { status: 200, json: { text: 'Back again.' } }
    const sink = live()
    await sink.accept(chunk(meeting.id, 0, 0, 'Ana'))
    await sink.settled()
    await sink.accept(chunk(meeting.id, 1, 10_000))
    await sink.accept(chunk(meeting.id, 1, 10_000))
    await sink.settled()
    expect(openai.calls).toHaveLength(LIVE_RETRIES + 2)
    expect(await shown(meeting.id)).toEqual([['speech', 10_000, 20_000, null, 'Back again.']])
    const missed = await prisma.transcriptSegment.findMany({ where: { kind: 'missed' } })
    expect(missed.map((r) => [r.startMs, r.endMs, r.speaker, r.text])).toEqual([[0, 10_000, 'Ana', null]])
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      transcribeCalls: 1
    })
  })

  it('says why speech is not transcribed while calls are refused, and no longer once one succeeds', async () => {
    const meeting = await meetingRow()
    const issue = async () => (await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).transcriptIssue
    const sink = live()
    const say = async (seq: number, status: number, json: unknown) => {
      answer = () => ({ status, json })
      await sink.accept(chunk(meeting.id, seq, seq * 10_000))
      await sink.settled()
    }
    await say(0, 402, { error: { message: '[ERR:out_of_credits] Add credits to continue.' } })
    expect(await issue()).toBe('out_of_credits')
    await say(1, 500, { error: { message: 'down' } })
    expect(await issue()).toBe('failed')
    await say(2, 200, { text: 'Hello.' })
    expect(await issue()).toBeNull()
    // The transcript is settled, so a late failure changes nothing.
    await prisma.meeting.update({ where: { id: meeting.id }, data: { transcriptState: 'final' } })
    await say(3, 500, { error: { message: 'down' } })
    expect(await issue()).toBeNull()
  })

  it('keeps the place of audio the runner dropped, once', async () => {
    const meeting = await meetingRow()
    const sink = live()
    const { data: _data, ...dropped } = chunk(meeting.id, 4, 40_000, 'Bo', 5_000)
    await sink.missed(dropped)
    await sink.missed(dropped)
    const rows = await prisma.transcriptSegment.findMany({ where: { meetingId: meeting.id } })
    expect(rows.map((r) => [r.kind, r.startMs, r.endMs, r.speaker])).toEqual([['missed', 40_000, 45_000, 'Bo']])
    expect(openai.calls).toHaveLength(0)
  })

  it("keeps where each speaker's name came from, and nothing for unnamed audio", async () => {
    const meeting = await meetingRow()
    answer = () => ({ status: 200, json: { text: 'words' } })
    const sink = live()
    await sink.accept(chunk(meeting.id, 0, 0, 'Ana'))
    await sink.accept({ ...chunk(meeting.id, 1, 10_000), speaker: { name: 'Bo', by: 'captions' } })
    await sink.accept(chunk(meeting.id, 2, 20_000))
    await sink.settled()
    const rows = await prisma.transcriptSegment.findMany({
      where: { meetingId: meeting.id },
      orderBy: { startMs: 'asc' }
    })
    expect(rows.map((r) => [r.kind, r.speaker, r.namedBy])).toEqual([
      ['speech', 'Ana', 'meet'],
      ['speech', 'Bo', 'captions'],
      ['speech', null, null]
    ])
  })
})

describe('the api role', () => {
  it('transcribes live audio with the static key and model the configuration names', async () => {
    const config = apiConfig({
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

describe('the final transcript (§7.2, §12.6)', () => {
  let app: MeetingServiceApp
  let store: ReturnType<typeof memoryObjectStore>
  const cluster: PoolCluster = {
    createClaim: async () => undefined,
    deleteClaim: async () => undefined,
    listClaims: async () => [],
    listPods: async () => []
  }

  const start = async (env: Record<string, string> = {}) => {
    const config = apiConfig({
      MEETING_OPENAI_API_KEY_FILE: keyFile,
      MEETING_OPENAI_BASE_URL: `${openai.url}/v1`,
      ...env
    })
    store = memoryObjectStore()
    app = await buildApp({ config, prisma, clock, review: noRunners, cluster, objectStore: store })
    app.scheduler!.startedLeading()
  }

  afterEach(async () => {
    await app?.shutdown()
  })

  type Row = {
    kind: 'speech' | 'gap' | 'missed' | 'chat'
    startMs: number
    endMs: number
    speaker?: string
    namedBy?: 'meet' | 'captions'
    text?: string
    mentioned?: boolean
    own?: boolean
    messageId?: string
    gapReason?: string
  }

  /** An admitted meeting that ended, with its audio parts stored and its live rows. */
  async function ended(
    parts: { seconds: number; startMs: number; state?: 'ready' | 'partial' | 'uploading' }[],
    rows: Row[] = [
      { kind: 'speech', startMs: 0, endMs: 10_000, text: 'hello' },
      { kind: 'gap', startMs: 1_300_000, endMs: 1_320_000, gapReason: 'browser_restarted' }
    ]
  ) {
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
      data: rows.map((row, i) => ({
        meetingId: meeting.id,
        version: 'live',
        seq: i + 1,
        createdAt: clock.now(),
        ...row
      }))
    })
    await prisma.meetingParticipant.create({
      data: { meetingId: meeting.id, name: 'Ada', firstSeenAt: clock.now(), lastSeenAt: clock.now() }
    })
    t += SETTLE_MS
    return meeting
  }

  const final = async (meetingId: string) =>
    (await prisma.transcriptSegment.findMany({ where: { meetingId, version: 'final' }, orderBy: { seq: 'asc' } })).map(
      (s) => [s.seq, s.kind, s.startMs, s.endMs, s.speaker, s.text ?? s.gapReason]
    )

  it('keeps the chat, the marks of a name and the live numbers, and tags the file of a meeting with notes', async () => {
    await start({ MEETING_S3_KEPT_TAGGING: 'ac-cache=live' })
    const meeting = await ended(
      [{ seconds: 30, startMs: 0 }],
      [
        { kind: 'speech', startMs: 0, endMs: 4_000, speaker: 'Ana', text: 'Nova, is it merged?', mentioned: true },
        { kind: 'missed', startMs: 10_000, endMs: 14_000, speaker: 'Ana' },
        // Posted while Ana spoke, so it covers none of her words.
        { kind: 'chat', startMs: 12_000, endMs: 12_000, speaker: 'Helper', text: 'Yes, Nova says.', own: true },
        { kind: 'chat', startMs: 15_000, endMs: 15_000, speaker: 'Bo', text: 'great', messageId: 'msg/1' }
      ]
    )
    await prisma.meeting.update({
      where: { id: meeting.id },
      data: { spokenName: 'Nova', recordingKeptAt: clock.now() }
    })
    t += LIVE_SETTLE_MS
    answer = () => ({ status: 200, json: { text: 'Thanks Nova' } })
    expect(await app.scheduler!.finalize()).toBe(1)
    const rows = await prisma.transcriptSegment.findMany({ where: { version: 'final' }, orderBy: { seq: 'asc' } })
    expect(rows.map((r) => [r.kind, r.startMs, r.speaker, r.text, r.mentioned, r.own, r.liveSeq])).toEqual([
      ['speech', 0, 'Ana', 'Nova, is it merged?', true, false, 1],
      // Heard only now, so it has no number from the call.
      ['speech', 10_000, 'Ana', 'Thanks Nova', true, false, null],
      ['chat', 12_000, 'Helper', 'Yes, Nova says.', false, true, 3],
      ['chat', 15_000, 'Bo', 'great', false, false, 4]
    ])
    const file = await prisma.recordingFile.findFirstOrThrow({ where: { meetingId: meeting.id, kind: 'transcript' } })
    const stored = (await (await store.get(file.objectKey)).json()) as { segments: unknown[] }
    expect(stored.segments[2]).toEqual({
      startMs: 12_000,
      endMs: 12_000,
      speaker: 'Helper',
      text: 'Yes, Nova says.',
      chat: true,
      own: true
    })
    expect(stored.segments[3]).toEqual({ startMs: 15_000, endMs: 15_000, speaker: 'Bo', text: 'great', chat: true })
    expect(store.tags.get(file.objectKey)).toBe('ac-cache=live')
  })

  it('retries a missed utterance from the recording where nothing overlaps it, puts the rest in time order, and sends ready', async () => {
    await start()
    const meeting = await ended(
      [
        { seconds: 30, startMs: 0 },
        { seconds: 10, startMs: 1_320_000 }
      ],
      [
        { kind: 'speech', startMs: 0, endMs: 10_000, speaker: 'Ada', text: 'hello' },
        { kind: 'speech', startMs: 12_000, endMs: 13_000, speaker: 'Bo', namedBy: 'meet', text: 'yes' },
        { kind: 'missed', startMs: 8_000, endMs: 20_000, speaker: 'Ana', namedBy: 'captions' },
        { kind: 'gap', startMs: 1_300_000, endMs: 1_320_000, gapReason: 'browser_restarted' },
        { kind: 'missed', startMs: 1_321_000, endMs: 1_325_000 }
      ]
    )
    await prisma.meeting.update({ where: { id: meeting.id }, data: { transcriptIssue: 'out_of_credits' } })
    // The live pass may still fill in a recent missed row, so the transcript waits for it.
    expect(await app.scheduler!.finalize()).toBe(0)
    expect(openai.calls).toHaveLength(0)
    t += LIVE_SETTLE_MS
    const texts = ['recovered words', 'tail words', 'late words']
    answer = (_call, i) => ({ status: 200, json: { text: texts[i] } })
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls.map((c) => [c.model, c.prompt, c.keywords])).toEqual([
      ['gpt-transcribe', null, ['Helper', 'Ada', ...AUDIO_WORDS]],
      ['gpt-transcribe', null, ['Helper', 'Ada', ...AUDIO_WORDS]],
      ['gpt-transcribe', null, ['Helper', 'Ada', ...AUDIO_WORDS]]
    ])
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 10_000, 'Ada', 'hello'],
      [2, 'gap', 8_000, 10_000, null, 'transcription_failed'],
      [3, 'speech', 10_000, 12_000, 'Ana', 'recovered words'],
      [4, 'speech', 12_000, 13_000, 'Bo', 'yes'],
      [5, 'gap', 12_000, 13_000, null, 'transcription_failed'],
      [6, 'speech', 13_000, 20_000, 'Ana', 'tail words'],
      [7, 'gap', 1_300_000, 1_320_000, null, 'browser_restarted'],
      [8, 'speech', 1_321_000, 1_325_000, null, 'late words']
    ])
    const named = await prisma.transcriptSegment.findMany({
      where: { meetingId: meeting.id, version: 'final', namedBy: { not: null } },
      orderBy: { seq: 'asc' }
    })
    expect(named.map((s) => [s.seq, s.speaker, s.namedBy])).toEqual([
      [3, 'Ana', 'captions'],
      [4, 'Bo', 'meet'],
      [6, 'Ana', 'captions']
    ])
    const row = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    expect(row).toMatchObject({
      transcriptState: 'final',
      recordingState: 'ready',
      lastEventSeq: 3,
      finalizeAttempts: 1
    })
    expect(await prisma.eventOutbox.findMany()).toEqual([
      expect.objectContaining({ meetingId: meeting.id, seq: 3, kind: 'ready', createdAt: clock.now() })
    ])
    const file = await prisma.recordingFile.findUniqueOrThrow({
      where: { meetingId_kind_part_seq: { meetingId: meeting.id, kind: 'transcript', part: 1, seq: 0 } }
    })
    const json = JSON.parse(store.objects.get(file.objectKey)!.toString('utf8'))
    expect(file).toMatchObject({ objectKey: `org-1/${meeting.id}/transcript.json`, state: 'ready' })
    expect(json).toMatchObject({ meetingId: meeting.id, version: 'final', participants: ['Ada'] })
    expect(json.segments[0]).toEqual({ startMs: 0, endMs: 10_000, speaker: 'Ada', text: 'hello' })
    expect(json.segments[1]).toEqual({ startMs: 8_000, endMs: 10_000, gap: 'transcription_failed' })
    expect(await prisma.meetingUsage.findUniqueOrThrow({ where: { meetingId: meeting.id } })).toMatchObject({
      transcribeCalls: 3,
      audioSeconds: 13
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
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(0)
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 10_000, null, 'hello'],
      [2, 'gap', 1_300_000, 1_320_000, null, 'browser_restarted']
    ])
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'final',
      recordingState: 'partial'
    })
  })

  it('drops the work of a try another replica claimed meanwhile, and lets that one publish', async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 20, startMs: 0 }],
      [{ kind: 'missed', startMs: 0, endMs: 4_000, speaker: 'Ada' }]
    )
    t += LIVE_SETTLE_MS
    answer = async (_call, i) => {
      // A successor takes the next try while the first call is still out.
      if (i === 0) await prisma.meeting.update({ where: { id: meeting.id }, data: { finalizeAttempts: 2 } })
      return { status: 200, json: { text: i === 0 ? 'stale words' : 'winning words' } }
    }
    expect(await app.scheduler!.finalize()).toBe(0)
    expect(await prisma.transcriptSegment.count({ where: { version: 'final' } })).toBe(0)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({ readyAt: null })
    expect(await app.scheduler!.finalize()).toBe(1)
    const rows = await prisma.transcriptSegment.findMany({ where: { version: 'final', kind: 'speech' } })
    expect(rows.map((s) => [s.speaker, s.text])).toEqual([['Ada', 'winning words']])
    const json = JSON.parse(store.objects.get(`org-1/${meeting.id}/transcript.json`)!.toString('utf8'))
    expect(json.segments.map((s: { text?: string }) => s.text)).toContain('winning words')
  })

  it('drops the retry of a row the live pass filled in meanwhile', async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 20, startMs: 0 }],
      [{ kind: 'missed', startMs: 0, endMs: 4_000, speaker: 'Ada' }]
    )
    t += LIVE_SETTLE_MS
    answer = async () => {
      await prisma.transcriptSegment.updateMany({
        where: { meetingId: meeting.id, kind: 'missed' },
        data: { kind: 'speech', text: 'live words' }
      })
      return { status: 200, json: { text: 'retried words' } }
    }
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(await final(meeting.id)).toEqual([[1, 'speech', 0, 4_000, 'Ada', 'live words']])
  })

  it('sends only the whole pages inside a free stretch, so the next speaker never goes with it, and marks the edges', async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 20, startMs: 0 }],
      [
        { kind: 'missed', startMs: 0, endMs: 4_500, speaker: 'Ana' },
        { kind: 'speech', startMs: 4_200, endMs: 6_000, speaker: 'Bo', text: 'my turn' }
      ]
    )
    t += LIVE_SETTLE_MS
    answer = () => ({ status: 200, json: { text: 'first words' } })
    expect(await app.scheduler!.finalize()).toBe(1)
    // The recording's pages are a second each: Ana's stretch to 4.2 s sends 0–4 s.
    expect(openai.calls).toHaveLength(1)
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 4_000, 'Ana', 'first words'],
      [2, 'gap', 4_000, 4_200, null, 'transcription_failed'],
      [3, 'gap', 4_200, 4_500, null, 'transcription_failed'],
      [4, 'speech', 4_200, 6_000, 'Bo', 'my turn']
    ])
  })

  it(`reads a recording that cannot be parsed as gaps on the last try, and still sends ready`, async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 20, startMs: 0 }],
      [
        { kind: 'speech', startMs: 0, endMs: 2_000, text: 'hello' },
        { kind: 'missed', startMs: 3_000, endMs: 6_000, speaker: 'Ada' }
      ]
    )
    await store.put(`org-1/${meeting.id}/audio-1.ogg`, Buffer.from('not a recording at all'), 'audio/ogg')
    t += LIVE_SETTLE_MS
    for (let i = 0; i < FINAL_TRIES - 1; i++) {
      expect(await app.scheduler!.finalize()).toBe(0)
      t += RETRY_AFTER_MS
    }
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(0)
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 2_000, null, 'hello'],
      [2, 'gap', 3_000, 6_000, null, 'transcription_failed']
    ])
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'final',
      lastEventSeq: 3
    })
  })

  it(`marks a missed utterance a gap after ${FINAL_TRIES} failed tries and still sends ready`, async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 20, startMs: 0 }],
      [
        { kind: 'speech', startMs: 0, endMs: 10_000, text: 'hello' },
        { kind: 'missed', startMs: 10_000, endMs: 14_000, speaker: 'Ada' }
      ]
    )
    t += LIVE_SETTLE_MS
    answer = () => ({ status: 500, json: { error: 'down' } })
    for (let i = 0; i < FINAL_TRIES - 1; i++) {
      expect(await app.scheduler!.finalize()).toBe(0)
      // A failed try waits before the next.
      expect(await app.scheduler!.finalize()).toBe(0)
      t += RETRY_AFTER_MS
    }
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(FINAL_TRIES)
    const row = await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    expect(row).toMatchObject({ transcriptState: 'final', finalizeAttempts: FINAL_TRIES, lastEventSeq: 3 })
    expect(row.transcriptIssue).toBe('failed')
    expect(row.readyAt).not.toBeNull()
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 10_000, null, 'hello'],
      [2, 'gap', 10_000, 14_000, null, 'transcription_failed']
    ])
  })

  it('goes ready without waiting for a file when no audio is kept, each missed utterance a gap (§7.5)', async () => {
    await start()
    const meeting = await ended(
      [],
      [
        { kind: 'speech', startMs: 0, endMs: 10_000, text: 'hello' },
        { kind: 'missed', startMs: 10_000, endMs: 14_000, speaker: 'Ada' }
      ]
    )
    const pod = await prisma.pod.create({ data: { claimName: 'c-none', podName: 'p-none', state: 'ready', slots: 1 } })
    await prisma.meetingAttempt.create({
      data: {
        meetingId: meeting.id,
        part: 1,
        meetingCode: meeting.meetingCode,
        podId: pod.id,
        slot: 0,
        state: 'ended',
        inCallAt: clock.now()
      }
    })
    t += LIVE_SETTLE_MS
    // With audio kept, the pass waits for the attempt's file.
    expect(await app.scheduler!.finalize()).toBe(0)
    await prisma.meeting.update({ where: { id: meeting.id }, data: { record: 'none' } })
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(0)
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      recordingState: 'none',
      transcriptState: 'final'
    })
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 10_000, null, 'hello'],
      [2, 'gap', 10_000, 14_000, null, 'transcription_failed']
    ])
  })

  it('tries again only what was said while audio was recorded, and judges the recording by it (§7.5)', async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 30, startMs: 0 }],
      [
        { kind: 'missed', startMs: 2_000, endMs: 6_000, speaker: 'Ana' },
        { kind: 'missed', startMs: 8_000, endMs: 14_000, speaker: 'Ana' }
      ]
    )
    const pod = await prisma.pod.create({ data: { claimName: 'c-off', podName: 'p-off', state: 'ready', slots: 1 } })
    const attempt = (part: number, audioSpans: { startMs: number; endMs?: number }[]) =>
      prisma.meetingAttempt.create({
        data: {
          meetingId: meeting.id,
          part,
          meetingCode: meeting.meetingCode,
          podId: pod.id,
          slot: 0,
          state: 'ended',
          inCallAt: clock.now(),
          audioSpans
        }
      })
    const { id: attemptId } = await attempt(1, [{ startMs: 10_000 }])
    // A second browser that recorded nothing has no file to wait for.
    await attempt(2, [])
    await prisma.recordingFile.updateMany({ where: { meetingId: meeting.id }, data: { attemptId, endMs: 30_000 } })
    answer = () => ({ status: 200, json: { text: 'with sound' } })
    t += LIVE_SETTLE_MS
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(1)
    expect(await final(meeting.id)).toEqual([
      [1, 'gap', 2_000, 6_000, null, 'transcription_failed'],
      [2, 'gap', 8_000, 10_000, null, 'transcription_failed'],
      [3, 'speech', 10_000, 14_000, 'Ana', 'with sound']
    ])
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).recordingState).toBe('ready')
  })

  it('is not ready while a video that began during the last look at the audio is still arriving (§7.6)', async () => {
    await start()
    const meeting = await ended(
      [{ seconds: 20, startMs: 0 }],
      [{ kind: 'missed', startMs: 0, endMs: 10_000, speaker: 'Ana' }]
    )
    const video = { meetingId: meeting.id, kind: 'video' as const, part: 1, seq: 1 }
    answer = async () => {
      await prisma.recordingFile.create({
        data: { ...video, objectKey: 'video-1-1.webm', contentType: 'video/webm', state: 'uploading' }
      })
      return { status: 200, json: { text: 'hello' } }
    }
    t += LIVE_SETTLE_MS
    const row = () => prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })
    await app.scheduler!.finalize()
    expect(await row()).toMatchObject({ transcriptState: 'final', readyAt: null })
    await prisma.recordingFile.updateMany({ where: video, data: { state: 'ready' } })
    t += 60_000
    await app.scheduler!.finalize()
    expect((await row()).readyAt).not.toBeNull()
  })

  it('waits for open uploads and the settle time, and sends nothing for a meeting never admitted', async () => {
    await start({ MEETING_OPENAI_API_KEY_FILE: '' })
    const meeting = await ended(
      [{ seconds: 10, startMs: 0, state: 'uploading' }],
      [
        { kind: 'speech', startMs: 0, endMs: 5_000, text: 'hello' },
        { kind: 'missed', startMs: 5_000, endMs: 9_000 }
      ]
    )
    t += LIVE_SETTLE_MS
    await meetingRow({ meetingCode: 'nob-ody-came', state: 'failed', admittedAt: null, endedAt: clock.now() })
    expect(await app.scheduler!.finalize()).toBe(0)
    await prisma.recordingFile.updateMany({ data: { state: 'partial' } })
    expect(await app.scheduler!.finalize()).toBe(1)
    expect(openai.calls).toHaveLength(0)
    // With no key nothing is retried, and the missed utterance is a gap.
    expect(await final(meeting.id)).toEqual([
      [1, 'speech', 0, 5_000, null, 'hello'],
      [2, 'gap', 5_000, 9_000, null, 'transcription_failed']
    ])
    expect(await prisma.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).toMatchObject({
      transcriptState: 'final',
      recordingState: 'partial'
    })
    expect((await prisma.eventOutbox.findMany()).map((e) => e.kind)).toEqual(['ready'])
    const fresh = await ended([{ seconds: 10, startMs: 0 }])
    t -= 1
    expect(await app.scheduler!.finalize()).toBe(0)
    expect((await prisma.meeting.findUniqueOrThrow({ where: { id: fresh.id } })).readyAt).toBeNull()
  })
})
