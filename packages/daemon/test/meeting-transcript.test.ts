// A meeting's transcription (meeting-notetaker.md §4.3): the OpenAI request, speakers from captions, retries, gaps and a refused key.
import { describe, expect, it, vi } from 'vitest'
import type { MeetingAudio, ProviderCredential } from '@agentconnect.md/protocol'
import { MeetingTranscriber, SPEAKER_WAIT_MS, speakerOf, type TranscriberDeps } from '../src/meetings/transcript.js'
import {
  MEETING_TRANSCRIPTION_MODEL,
  TranscriptionError,
  meetingTranscriptionModel,
  transcribeChunk
} from '../src/meetings/transcription.js'
import type { MeetingTranscriptRow } from '../src/store/meetings.js'

const MEETING = '22222222-2222-4222-8222-222222222222'
const KEY: ProviderCredential = { apiKey: 'sk-test', endpoint: null, headers: { 'x-team': 'one' } }
const T0 = Date.parse('2026-12-15T10:00:00.000Z')
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString()

describe('one chunk to OpenAI', () => {
  it('posts the Ogg chunk as multipart with the model, json and the glossary, under the key and its headers', async () => {
    const seen: Request[] = []
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(url, init))
      return Response.json({ text: '  hello world  ' })
    })
    const text = await transcribeChunk({
      credentials: KEY,
      model: 'gpt-transcribe',
      audio: Buffer.from('OggS-bytes'),
      prompt: 'Names: Ada.',
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(text).toBe('hello world')
    const request = seen[0]!
    expect(request.url).toBe('https://api.openai.com/v1/audio/transcriptions')
    expect(request.method).toBe('POST')
    expect(request.headers.get('authorization')).toBe('Bearer sk-test')
    expect(request.headers.get('x-team')).toBe('one')
    const form = await request.formData()
    const file = form.get('file') as File
    expect(file.type).toBe('audio/ogg')
    expect(file.name).toBe('chunk.ogg')
    expect(Buffer.from(await file.arrayBuffer()).toString()).toBe('OggS-bytes')
    expect(form.get('model')).toBe('gpt-transcribe')
    expect(form.get('response_format')).toBe('json')
    expect(form.get('prompt')).toBe('Names: Ada.')
  })

  it("posts a daemon's in-page chunk as webm", async () => {
    const seen: Request[] = []
    const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(url, init))
      return Response.json({ text: 'hi' })
    }
    await transcribeChunk({
      credentials: KEY,
      model: 'gpt-transcribe',
      audio: Buffer.from('webm-bytes'),
      mime: 'audio/webm',
      fetcher: fetcher as unknown as typeof fetch
    })
    const file = (await seen[0]!.formData()).get('file') as File
    expect([file.type, file.name]).toEqual(['audio/webm', 'chunk.webm'])
  })

  it("uses the connection's own endpoint", async () => {
    const urls: string[] = []
    const fetcher = async (url: string | URL | Request) => {
      urls.push(String(url))
      return Response.json({ text: '' })
    }
    await transcribeChunk({
      credentials: { ...KEY, endpoint: 'https://gateway.example.test/openai/v1/' },
      model: 'm',
      audio: Buffer.from('x'),
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(urls).toEqual(['https://gateway.example.test/openai/v1/audio/transcriptions'])
  })

  it('reads 401, 403 and 404 as refused, a bad chunk as the chunk, and the rest as transient', async () => {
    const kind = async (status: number) =>
      await transcribeChunk({
        credentials: KEY,
        model: 'm',
        audio: Buffer.from('x'),
        fetcher: (async () => new Response('no', { status })) as unknown as typeof fetch
      }).catch((error: unknown) => (error as TranscriptionError).kind)
    expect(await kind(401)).toBe('refused')
    expect(await kind(403)).toBe('refused')
    expect(await kind(404)).toBe('refused')
    expect(await kind(400)).toBe('chunk')
    expect(await kind(413)).toBe('chunk')
    expect(await kind(429)).toBe('transient')
    expect(await kind(503)).toBe('transient')
    const offline = await transcribeChunk({
      credentials: KEY,
      model: 'm',
      audio: Buffer.from('x'),
      fetcher: (async () => Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch
    }).catch((error: unknown) => error)
    expect(offline).toBeInstanceOf(TranscriptionError)
    expect((offline as TranscriptionError).kind).toBe('transient')
  })

  it('takes the model from MEETING_TRANSCRIPTION_MODEL when set', () => {
    expect(meetingTranscriptionModel({})).toBe(MEETING_TRANSCRIPTION_MODEL)
    expect(meetingTranscriptionModel({ MEETING_TRANSCRIPTION_MODEL: ' gpt-transcribe-mini ' })).toBe(
      'gpt-transcribe-mini'
    )
  })
})

describe('naming the speaker', () => {
  it('picks the caption speaker whose blocks overlap the chunk most', () => {
    const captions = [
      { at: T0, speaker: 'Alice', chars: 300 },
      { at: T0 + 6_000, speaker: 'Bob', chars: 200 },
      { at: T0 + 30_000, speaker: 'Alice', chars: 10 }
    ]
    // Alice 0–6 s (cut by Bob's block), Bob 6–20 s (200 chars ≈ 14 s).
    expect(speakerOf(captions, T0, T0 + 10_000)).toBe('Alice')
    expect(speakerOf(captions, T0 + 10_000, T0 + 20_000)).toBe('Bob')
    expect(speakerOf(captions, T0 + 21_000, T0 + 29_000)).toBeNull()
    expect(speakerOf([], T0, T0 + 10_000)).toBeNull()
  })
})

function chunk(seq: number, startSeconds: number, data = `chunk-${seq}`) {
  return {
    seq,
    startedAt: at(startSeconds),
    durationMs: 10_000,
    mime: 'audio/ogg' as const,
    data: Buffer.from(data).toString('base64')
  }
}

function reply(parts: Partial<MeetingAudio>): MeetingAudio {
  return { meetingId: MEETING, chunks: [], captions: [], final: false, ...parts }
}

function transcriber(overrides: Partial<TranscriberDeps> = {}) {
  const rows: MeetingTranscriptRow[] = []
  const fatal: string[] = []
  const clock = { now: T0 + 120_000 }
  const deps: TranscriberDeps = {
    meetingId: MEETING,
    append: async (row) => {
      rows.push(row)
    },
    credentials: async () => KEY,
    transcribe: async (_credentials, audio) => `said ${audio.data.toString()}`,
    joinedAt: () => T0,
    fatal: (detail) => fatal.push(detail),
    now: () => clock.now,
    sleep: async () => undefined,
    log: { info: () => undefined, warn: () => undefined },
    ...overrides
  }
  return { t: new MeetingTranscriber(deps), rows, fatal, clock }
}

const bySeq = (rows: MeetingTranscriptRow[]) => [...rows].sort((a, b) => a.seq - b.seq)

describe('a meeting transcript', () => {
  it('transcribes chunks in order, records a skipped seq as a gap, and names speakers once captions cover them', async () => {
    const { t, rows } = transcriber()
    t.receive(
      reply({
        chunks: [chunk(1, 30), chunk(2, 40), chunk(4, 60)],
        captions: [{ at: at(31), speaker: 'Alice', text: 'a'.repeat(200) }],
        captionsAfter: at(55)
      })
    )
    expect(t.lastSeq).toBe(4)
    await vi.waitFor(() => expect(rows.length).toBe(3))
    // Chunk 4 (60–70 s) waits: the captions are only known up to 55 s.
    expect(bySeq(rows)).toEqual([
      {
        meetingId: MEETING,
        seq: 1,
        startedAt: T0 + 30_000,
        endedAt: T0 + 40_000,
        speaker: 'Alice',
        text: 'said chunk-1'
      },
      {
        meetingId: MEETING,
        seq: 2,
        startedAt: T0 + 40_000,
        endedAt: T0 + 50_000,
        speaker: 'Alice',
        text: 'said chunk-2'
      },
      { meetingId: MEETING, seq: 3, startedAt: T0 + 50_000, endedAt: T0 + 60_000, speaker: null, text: null }
    ])
    t.receive(reply({ captions: [{ at: at(61), speaker: 'Bob', text: 'b'.repeat(100) }], captionsAfter: at(80) }))
    await vi.waitFor(() => expect(rows.length).toBe(4))
    expect(rows[3]).toMatchObject({ seq: 4, speaker: 'Bob', text: 'said chunk-4' })
  })

  it('hands each chunk over with the type the desktop sent', async () => {
    const types: string[] = []
    const { t, rows } = transcriber({
      transcribe: async (_c, audio) => {
        types.push(audio.mime)
        return `said ${audio.data.toString()}`
      }
    })
    t.receive(reply({ chunks: [chunk(1, 30), { ...chunk(2, 40), mime: 'audio/webm' }] }))
    await vi.waitFor(() => expect(rows.length).toBe(2))
    expect(types).toEqual(['audio/ogg', 'audio/webm'])
  })

  it('does not wait for names where captions are not observed, and starts a gap at the join', async () => {
    const { t, rows } = transcriber()
    t.receive(reply({ chunks: [chunk(2, 30)] }))
    await vi.waitFor(() => expect(rows.length).toBe(2))
    expect(bySeq(rows)).toEqual([
      { meetingId: MEETING, seq: 1, startedAt: T0, endedAt: T0 + 30_000, speaker: null, text: null },
      { meetingId: MEETING, seq: 2, startedAt: T0 + 30_000, endedAt: T0 + 40_000, speaker: null, text: 'said chunk-2' }
    ])
  })

  it('stores a waiting chunk without a name once it has waited long enough, or when finished', async () => {
    const { t, rows, clock } = transcriber()
    t.receive(reply({ chunks: [chunk(1, 30)], captionsAfter: at(10) }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(rows).toEqual([])
    clock.now += SPEAKER_WAIT_MS
    t.receive(reply({ chunks: [chunk(2, 40)], captionsAfter: at(10) }))
    await vi.waitFor(() => expect(rows.map((r) => r.seq)).toContain(1))
    await t.finish({ discard: false })
    expect(bySeq(rows).map((r) => [r.seq, r.speaker, r.text])).toEqual([
      [1, null, 'said chunk-1'],
      [2, null, 'said chunk-2']
    ])
  })

  it('skips silence, retries a transient failure and makes a chunk it gives up a gap', async () => {
    const sleeps: number[] = []
    let calls = 0
    const { t, rows } = transcriber({
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      transcribe: async (_c, audio) => {
        calls += 1
        const text = audio.data.toString()
        if (text === 'silence') return ''
        if (text === 'flaky' && calls < 4) throw new TranscriptionError('transient', 'busy')
        if (text === 'broken') throw new TranscriptionError('transient', 'down')
        return `said ${text}`
      }
    })
    t.receive(reply({ chunks: [chunk(1, 30, 'silence'), chunk(2, 40, 'flaky')] }))
    await t.finish({ discard: false })
    expect(bySeq(rows).map((r) => [r.seq, r.text])).toEqual([[2, 'said flaky']])
    expect(sleeps).toEqual([2_000, 5_000])
    t.receive(reply({ chunks: [chunk(3, 50, 'broken')] }))
    await t.finish({ discard: false })
    expect(bySeq(rows).map((r) => [r.seq, r.text])).toEqual([
      [2, 'said flaky'],
      [3, null]
    ])
  })

  it('logs each transcribed chunk by its length only, silence included', async () => {
    const lines: string[] = []
    const { t } = transcriber({
      log: { info: (line) => lines.push(line), warn: () => undefined },
      transcribe: async (_c, audio) => (audio.data.toString() === 'silence' ? '' : 'hello there')
    })
    t.receive(reply({ chunks: [chunk(1, 30, 'silence'), chunk(2, 40, 'words')] }))
    await t.finish({ discard: false })
    expect(lines).toEqual([
      `meetings: ${MEETING} chunk 1 transcribed: 0 chars`,
      `meetings: ${MEETING} chunk 2 transcribed: 11 chars`
    ])
  })

  it('makes a refused chunk a gap without retrying it', async () => {
    const transcribe = vi.fn(async () => Promise.reject(new TranscriptionError('chunk', 'bad audio')))
    const { t, rows, fatal } = transcriber({ transcribe })
    t.receive(reply({ chunks: [chunk(1, 30)] }))
    await t.finish({ discard: false })
    expect(transcribe).toHaveBeenCalledTimes(1)
    expect(rows.map((r) => [r.seq, r.text])).toEqual([[1, null]])
    expect(fatal).toEqual([])
  })

  it('reads the key afresh once on a refusal, then stops and reports it', async () => {
    const fresh: boolean[] = []
    const { t, rows, fatal } = transcriber({
      credentials: async (isFresh) => {
        fresh.push(isFresh)
        return KEY
      },
      transcribe: async () => Promise.reject(new TranscriptionError('refused', 'The OpenAI endpoint answered 401.'))
    })
    t.receive(reply({ chunks: [chunk(1, 30), chunk(2, 40)] }))
    await t.finish({ discard: false })
    expect(fresh).toEqual([false, true])
    expect(fatal).toEqual(['The OpenAI endpoint answered 401.'])
    expect(rows).toEqual([])
  })

  it('stops when no key is configured', async () => {
    const { t, fatal } = transcriber({ credentials: async () => null })
    t.receive(reply({ chunks: [chunk(1, 30)] }))
    await t.finish({ discard: false })
    expect(fatal[0]).toMatch(/no OpenAI key/)
  })

  it('drops what is queued when finished with discard, and writes nothing once abandoned', async () => {
    let release: (() => void) | undefined
    const { t, rows } = transcriber({
      transcribe: async (_c, audio, signal) =>
        await new Promise<string>((resolve, reject) => {
          release = () => resolve(`said ${audio.data.toString()}`)
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
    })
    t.receive(reply({ chunks: [chunk(1, 30), chunk(2, 40)] }))
    await vi.waitFor(() => expect(release).toBeDefined())
    await t.finish({ discard: true })
    expect(rows).toEqual([])
    const second = transcriber()
    second.t.receive(reply({ chunks: [chunk(1, 30)], captionsAfter: at(0) }))
    second.t.abandon()
    await second.t.finish({ discard: false })
    expect(second.rows).toEqual([])
  })
})
