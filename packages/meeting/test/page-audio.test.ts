import { createContext, runInContext, Script } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { CHUNK_MS, meetingAudioReply } from '../src/audio.js'
import { joinMeeting } from '../src/join.js'
import {
  PAGE_AUDIO_FUNCTION,
  PAGE_AUDIO_PEERS_MS,
  PAGE_AUDIO_STREAM_MS,
  PageAudioSession,
  PageAudioWatch,
  decibels,
  readAudioTaken,
  type PageAudioChunk
} from '../src/page-audio.js'
import type { MeetPage } from '../src/page.js'
import { box, EPOCH, FakeClock, FakeLauncher, seededRng, type FakePage, type Scenes } from './fakes.js'

interface Track {
  id: string
  kind: 'audio' | 'video'
  readyState: 'live' | 'ended'
  muted?: boolean
  enabled?: boolean
}

// The page as the function sees it: peer connections whose receivers hold tracks, and a recorder per chunk.
function sandbox(
  options: { media?: boolean; meter?: boolean; stopDelayMs?: (n: number) => number; failConnect?: () => boolean } = {}
) {
  let now = EPOCH
  // What the level meter reads at the next call.
  let level = 0
  const peers: { getReceivers(): { track: Track | null }[] }[] = []
  const connected: string[] = []
  const players: { muted: boolean; tracks: string[]; played: boolean }[] = []
  const recorders: { started: number; stopped: boolean; timeslice?: number; emit: (text: string) => void }[] = []
  let state = 'suspended'
  class FakeMediaStream {
    constructor(readonly tracks: Track[]) {}
  }
  class FakeAudioContext {
    get state(): string {
      return state
    }
    resume(): Promise<void> {
      state = 'running'
      return Promise.resolve()
    }
    createMediaStreamDestination() {
      return { stream: { mixed: true } }
    }
    createGain() {
      return { connect: () => undefined }
    }
    createAnalyser() {
      if (options.meter === false) throw new Error('NotSupportedError')
      return {
        fftSize: 2048,
        getFloatTimeDomainData: (samples: Float32Array) => {
          samples.fill(0)
          samples[samples.length - 1] = -level
        }
      }
    }
    createMediaStreamSource(stream: FakeMediaStream) {
      return {
        connect: () => {
          if (options.failConnect?.()) throw new Error('InvalidStateError')
          connected.push(stream.tracks[0]!.id)
        }
      }
    }
  }
  class FakeAudio {
    muted = false
    played = false
    srcObject: FakeMediaStream | null = null
    play(): Promise<void> {
      players.push({ muted: this.muted, tracks: this.srcObject?.tracks.map((t) => t.id) ?? [], played: true })
      return Promise.resolve()
    }
  }
  class FakeMediaRecorder {
    ondataavailable: ((event: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    state = 'inactive'
    private readonly n = recorders.length + 1
    constructor(
      readonly stream: unknown,
      readonly options: { mimeType: string }
    ) {
      recorders.push({
        started: 0,
        stopped: false,
        emit: (text) => this.ondataavailable?.({ data: new Blob([text]) })
      })
    }
    start(timeslice?: number): void {
      this.state = 'recording'
      recorders[this.n - 1]!.started = now
      if (timeslice !== undefined) recorders[this.n - 1]!.timeslice = timeslice
    }
    stop(): void {
      this.state = 'inactive'
      recorders[this.n - 1]!.stopped = true
      const end = () => {
        this.ondataavailable?.({ data: new Blob([`webm-${this.n}`]) })
        this.onstop?.()
      }
      const delay = options.stopDelayMs?.(this.n) ?? 0
      if (delay) setTimeout(end, delay)
      else end()
    }
  }
  const context = createContext({
    ...(options.media === false
      ? {}
      : { AudioContext: FakeAudioContext, MediaRecorder: FakeMediaRecorder, Audio: FakeAudio }),
    MediaStream: FakeMediaStream,
    Blob,
    Promise,
    btoa,
    String,
    Date: { now: () => now }
  })
  const fn = runInContext(`(${PAGE_AUDIO_FUNCTION})`, context) as (
    peers: unknown,
    flush: boolean,
    whole?: boolean
  ) => Promise<unknown>
  // The holder DevTools keeps between calls.
  const holder = {}
  // Calls are seconds apart in a call: the page's pending callbacks settle before each one.
  const call = async (flush = false, withPeers = true, whole?: boolean): Promise<unknown> => {
    await new Promise((resolve) => setImmediate(resolve))
    const args: [unknown, boolean, ...boolean[]] = [withPeers ? peers : null, flush]
    if (whole !== undefined) args.push(whole)
    return JSON.parse(JSON.stringify((await fn.call(holder, ...args)) ?? null))
  }
  return {
    at: (ms: number) => (now = EPOCH + ms),
    level: (value: number) => (level = value),
    connect: (...tracks: (Track | null)[]) => peers.push({ getReceivers: () => tracks.map((track) => ({ track })) }),
    connected,
    players,
    recorders,
    call
  }
}

const audio = (id: string, readyState: Track['readyState'] = 'live'): Track => ({
  id,
  kind: 'audio',
  readyState,
  muted: false,
  enabled: true
})

interface Taken {
  chunks: { startedAt: number; durationMs: number; data: string; peak: number | null }[]
  stream: { data: string }[]
  tracks: number
  muted: number
  state: string
  error: string
}

describe('the in-page audio function (meeting-notetaker.md §4.3)', () => {
  it('parses as a plain function declaration', () => {
    expect(() => new Script(`(${PAGE_AUDIO_FUNCTION})`)).not.toThrow()
  })

  it('answers false in a page without AudioContext or MediaRecorder', async () => {
    expect(await sandbox({ media: false }).call()).toBe(false)
  })

  it("mixes each live remote audio track of the page's peer connections once, never video or an ended track", async () => {
    const page = sandbox()
    page.connect(audio('a'), { id: 'v', kind: 'video', readyState: 'live' }, null, audio('gone', 'ended'))
    const first = (await page.call()) as Taken
    page.connect(audio('a'), audio('b'))
    const second = (await page.call()) as Taken
    const kept = (await page.call(false, false)) as Taken
    expect(page.connected).toEqual(['a', 'b'])
    // Each one also plays in a muted element of its own, without which Chrome hands Web Audio silence.
    expect(page.players).toEqual([
      { muted: true, tracks: ['a'], played: true },
      { muted: true, tracks: ['b'], played: true }
    ])
    expect([first.tracks, second.tracks, kept.tracks]).toEqual([1, 2, 2])
    expect(second.state).toBe('running')
  })

  it('tries a track that failed to connect again at the next lookup, and records nothing until one connects', async () => {
    let fail = true
    const page = sandbox({ failConnect: () => fail })
    page.connect(audio('a'))
    const failed = (await page.call()) as Taken
    expect([failed.tracks, failed.error, page.recorders.length, page.players.length]).toEqual([
      0,
      'InvalidStateError',
      0,
      0
    ])
    fail = false
    const retried = (await page.call()) as Taken
    expect([retried.tracks, page.connected, page.recorders.length, page.players.length]).toEqual([1, ['a'], 1, 1])
  })

  it('starts no recorder before a track, so no chunk is a header without audio', async () => {
    const page = sandbox()
    await page.call()
    page.at(CHUNK_MS * 2)
    expect(((await page.call()) as Taken).chunks).toEqual([])
    expect(page.recorders).toEqual([])
  })

  it('cuts a standalone file per chunk once it is long enough, and a flush ends with the last one', async () => {
    const page = sandbox()
    page.connect(audio('a'))
    expect(((await page.call()) as Taken).chunks).toEqual([])
    page.at(CHUNK_MS - 1)
    expect(((await page.call()) as Taken).chunks).toEqual([])
    page.at(CHUNK_MS)
    await page.call()
    page.at(CHUNK_MS + 2000)
    const cut = (await page.call()) as Taken
    expect(cut.chunks).toEqual([{ startedAt: EPOCH, durationMs: CHUNK_MS, data: btoa('webm-1'), peak: 0 }])
    page.at(CHUNK_MS + 4000)
    const last = (await page.call(true)) as Taken
    expect(last.chunks).toEqual([{ startedAt: EPOCH + CHUNK_MS, durationMs: 4000, data: btoa('webm-2'), peak: 0 }])
    expect(page.recorders.map((r) => r.stopped)).toEqual([true, true])
  })
})

describe('the whole-call recording', () => {
  it('runs one more recorder from the first track that never restarts, and hands its blobs over in order', async () => {
    const page = sandbox()
    expect(((await page.call(false, true, true)) as Taken).stream).toEqual([])
    expect(page.recorders).toEqual([])
    page.connect(audio('a'))
    await page.call(false, true, true)
    expect(page.recorders.map((r) => r.timeslice)).toEqual([undefined, PAGE_AUDIO_STREAM_MS])
    const whole = page.recorders[1]!
    whole.emit('head+1')
    page.at(CHUNK_MS)
    const first = (await page.call(false, true, true)) as Taken
    whole.emit('2')
    whole.emit('3')
    page.at(CHUNK_MS * 2)
    const second = (await page.call(false, true, true)) as Taken
    page.at(CHUNK_MS * 2 + 1000)
    const quiet = (await page.call(false, true, true)) as Taken
    expect([first.stream, second.stream, quiet.stream]).toEqual([
      [{ data: btoa('head+1') }],
      [{ data: btoa('23') }],
      []
    ])
    // The per-chunk recorders still cut every CHUNK_MS beside it; the whole-call one is never stopped or replaced.
    expect(page.recorders.map((r) => r.stopped)).toEqual([true, false, true, false])
    page.at(CHUNK_MS * 2 + 3000)
    const last = (await page.call(true, false, true)) as Taken
    expect(last.stream).toEqual([{ data: btoa('webm-2') }])
    expect(page.recorders.every((r) => r.stopped)).toBe(true)
    expect(last.chunks.map((c) => c.data)).toEqual([btoa('webm-4')])
  })

  it('records no whole call unless asked', async () => {
    const page = sandbox()
    page.connect(audio('a'))
    await page.call()
    page.at(CHUNK_MS)
    await page.call(false, true, false)
    expect(page.recorders.map((r) => r.timeslice)).toEqual([undefined, undefined])
    expect(((await page.call(true)) as Taken).stream).toEqual([])
  })
})

describe('the level meter', () => {
  it('gives each chunk the loudest sample read while it recorded, and counts tracks that went quiet', async () => {
    const page = sandbox()
    const a = audio('a')
    page.connect(a, audio('b'))
    await page.call()
    page.level(0.25)
    page.at(1000)
    await page.call()
    page.level(0.5)
    page.at(2000)
    await page.call()
    page.level(0.125)
    a.muted = true
    page.at(CHUNK_MS)
    const cut = (await page.call()) as Taken
    page.at(CHUNK_MS + 1000)
    const next = (await page.call()) as Taken
    expect([...cut.chunks, ...next.chunks].map((chunk) => chunk.peak)).toEqual([0.5])
    expect([cut.muted, next.muted]).toEqual([1, 1])
    page.at(CHUNK_MS + 2000)
    expect(((await page.call(true)) as Taken).chunks.map((chunk) => chunk.peak)).toEqual([0.125])
  })

  it('records without a level where the page has no analyser', async () => {
    const page = sandbox({ meter: false })
    page.connect(audio('a'))
    await page.call()
    page.at(1000)
    expect(((await page.call(true)) as Taken).chunks.map((chunk) => [chunk.data, chunk.peak])).toEqual([
      [btoa('webm-1'), null]
    ])
  })
})

describe('a leave right after a cut', () => {
  it('waits for the slower earlier chunk, and keeps the chunks in recording order', async () => {
    const page = sandbox({ stopDelayMs: (n) => (n === 1 ? 50 : 0) })
    page.connect(audio('a'))
    await page.call()
    page.at(CHUNK_MS)
    await page.call()
    page.at(CHUNK_MS + 1)
    const last = (await page.call(true)) as Taken
    expect(last.chunks.map((chunk) => [chunk.startedAt, chunk.data])).toEqual([
      [EPOCH, btoa('webm-1')],
      [EPOCH + CHUNK_MS, btoa('webm-2')]
    ])
  })
})

describe('readAudioTaken', () => {
  it('decodes the chunks, and drops any that are not base64 audio', () => {
    const read = readAudioTaken({
      chunks: [
        { startedAt: EPOCH, durationMs: 10_000.4, data: Buffer.from('ok').toString('base64') },
        { startedAt: EPOCH, durationMs: 10_000, data: 'not base64!' },
        { startedAt: 'x', durationMs: 1, data: 'AA==' },
        { startedAt: EPOCH, durationMs: 1, data: '' }
      ],
      tracks: 2,
      state: 'running',
      error: 'e'.repeat(300)
    })
    expect(read?.chunks).toEqual([{ startedAt: EPOCH, durationMs: 10_000, data: Buffer.from('ok') }])
    expect(read?.tracks).toBe(2)
    expect(read?.state).toBe('running')
    expect(read?.error).toHaveLength(200)
  })

  it('keeps a level only when it is a sane number', () => {
    const data = btoa('ok')
    const read = readAudioTaken({
      chunks: [
        { startedAt: EPOCH, durationMs: 1, data, peak: 0.5 },
        { startedAt: EPOCH, durationMs: 1, data, peak: null },
        { startedAt: EPOCH, durationMs: 1, data, peak: -1 },
        { startedAt: EPOCH, durationMs: 1, data, peak: 'loud' }
      ],
      tracks: 1,
      muted: 1
    })
    expect(read?.chunks.map((chunk) => chunk.peak)).toEqual([0.5, undefined, undefined, undefined])
    expect(read?.muted).toBe(1)
  })

  it('decodes the whole-call pieces in order, and drops any that are not base64', () => {
    const read = readAudioTaken({
      chunks: [],
      stream: [{ data: btoa('one') }, { data: 'not base64!' }, { data: '' }, null, { data: btoa('two') }],
      tracks: 1
    })
    expect(read?.stream.map((piece) => piece.toString())).toEqual(['one', 'two'])
    expect(readAudioTaken({ chunks: [], tracks: 1 })?.stream).toEqual([])
  })

  it('reads a missing recorder as null', () => {
    expect(readAudioTaken(null)).toBeNull()
    expect(readAudioTaken({ tracks: 1 })).toBeNull()
  })
})

// A page whose own world answers the join's calls as the test says.
function fakeWorld(answers: (args: readonly unknown[], peers: boolean) => unknown) {
  const calls: { flush: unknown; peers: boolean }[] = []
  const given: unknown[][] = []
  const page = {
    callWithPeers: async (_fn: string, args: readonly unknown[], peers: boolean) => {
      calls.push({ flush: args[0], peers })
      given.push([...args])
      return answers(args, peers)
    }
  } as unknown as MeetPage
  return { page, calls, given }
}

const taken = (data: string, tracks = 1) => ({
  chunks: [{ startedAt: EPOCH, durationMs: 10, data: btoa(data) }],
  tracks,
  state: 'running',
  error: ''
})

describe('PageAudioWatch', () => {
  it('looks the peers up until a track is heard, then every PAGE_AUDIO_PEERS_MS, and flushes as the call ends', async () => {
    let now = EPOCH
    let tracks = 0
    const chunks: string[] = []
    const events: string[] = []
    const { page, calls } = fakeWorld((args) => taken(args[0] ? 'last' : 'x', tracks))
    const watch = new PageAudioWatch(page, {
      deliver: (chunk) => chunks.push(chunk.data.toString()),
      log: (event) => events.push(event),
      now: () => now
    })
    await watch.tick()
    tracks = 2
    now += 1000
    await watch.tick()
    now += 1000
    await watch.tick()
    now += PAGE_AUDIO_PEERS_MS
    await watch.tick()
    await watch.finish()
    expect(calls).toEqual([
      { flush: false, peers: true },
      { flush: false, peers: true },
      { flush: false, peers: false },
      { flush: false, peers: true },
      { flush: true, peers: false }
    ])
    expect(chunks).toEqual(['x', 'x', 'x', 'x', 'last'])
    expect(events.filter((event) => event !== 'page-audio-chunk')).toEqual(['page-audio-on'])
    expect(events.filter((event) => event === 'page-audio-chunk')).toHaveLength(5)
  })

  it('asks for the whole call only when it records it, hands each piece over in order, and logs the total at the end', async () => {
    const pieces: string[] = []
    const logged: [string, Record<string, unknown> | undefined][] = []
    const { page, given } = fakeWorld((args) => ({
      chunks: [],
      stream: [{ data: btoa(args[0] ? 'end' : 'ab') }],
      tracks: 1,
      state: 'running',
      error: ''
    }))
    const watch = new PageAudioWatch(page, {
      deliver: () => undefined,
      record: (data) => pieces.push(data.toString()),
      log: (event, fields) => logged.push([event, fields])
    })
    await watch.tick()
    await watch.tick()
    await watch.finish()
    expect(given).toEqual([
      [false, true],
      [false, true],
      [true, true]
    ])
    expect(pieces).toEqual(['ab', 'ab', 'end'])
    expect(logged.at(-1)).toEqual(['page-audio-recorded', { bytes: 7 }])
  })

  it("logs each chunk's size and level beside the state of the recording", async () => {
    const logged: [string, Record<string, unknown> | undefined][] = []
    const answer = {
      chunks: [{ startedAt: EPOCH, durationMs: 10_000, data: btoa('abcd'), peak: 0.5 }],
      tracks: 4,
      muted: 1,
      state: 'running',
      error: ''
    }
    const { page } = fakeWorld(() => answer)
    const watch = new PageAudioWatch(page, {
      deliver: () => undefined,
      log: (event, fields) => logged.push([event, fields])
    })
    await watch.tick()
    expect(logged).toEqual([
      ['page-audio-on', { tracks: 4, state: 'running' }],
      ['page-audio-chunk', { ms: 10_000, bytes: 4, peakDb: -6, tracks: 4, muted: 1, state: 'running' }]
    ])
  })

  it('logs once that the page cannot record, and stops asking', async () => {
    const events: string[] = []
    const { page, calls } = fakeWorld(() => false)
    const watch = new PageAudioWatch(page, { deliver: () => undefined, log: (event) => events.push(event) })
    await watch.tick()
    await watch.tick()
    await watch.finish()
    expect(events).toEqual(['page-audio-unavailable'])
    expect(calls).toHaveLength(1)
  })

  it('passes over a failed call, and logs each new reason once: no answer, a throw, a page error', async () => {
    const logged: unknown[] = []
    let answer: () => unknown = () => null
    const { page } = fakeWorld(() => answer())
    const watch = new PageAudioWatch(page, {
      deliver: () => undefined,
      log: (event, fields) => logged.push(event === 'page-audio-error' ? fields?.message : event)
    })
    await watch.tick()
    await watch.tick()
    answer = () => {
      throw new Error('the page threw: TypeError: boom')
    }
    await watch.tick()
    await watch.tick()
    answer = () => ({ chunks: [], tracks: 1, state: 'running', error: 'NotSupportedError' })
    await watch.tick()
    await watch.tick()
    expect(logged).toEqual([
      'the page gave no answer',
      'the page threw: TypeError: boom',
      'page-audio-on',
      'NotSupportedError'
    ])
  })
})

describe('decibels', () => {
  it('reads a linear peak as dBFS, with silence at -100', () => {
    expect([decibels(1), decibels(0.5), decibels(0.001), decibels(0), decibels(1e-9)]).toEqual([0, -6, -60, -100, -100])
  })
})

describe('PageAudioSession', () => {
  it('numbers the chunks it holds and answers them as webm, with the captions beside them', () => {
    const session = new PageAudioSession()
    expect(session.env).toEqual({})
    session.addChunk({ startedAt: EPOCH, durationMs: 10_000, data: Buffer.from('one') })
    session.addChunk({ startedAt: EPOCH + 10_000, durationMs: 4000, data: Buffer.from('two') })
    session.addCaptions({
      captions: [{ at: new Date(EPOCH).toISOString(), speaker: 'Ada', text: 'Hello' }],
      settledBefore: new Date(EPOCH + 1000).toISOString()
    })
    const reply = meetingAudioReply('m-1', session.read(0), false)
    expect(reply.chunks.map((chunk) => [chunk.seq, chunk.mime, Buffer.from(chunk.data, 'base64').toString()])).toEqual([
      [1, 'audio/webm', 'one'],
      [2, 'audio/webm', 'two']
    ])
    expect(reply.captions).toEqual([{ at: new Date(EPOCH).toISOString(), speaker: 'Ada', text: 'Hello' }])
    expect(session.read(2).chunks).toEqual([])
  })
})

describe('a join that records in the page', () => {
  it('starts recording before it reports the call, and hands over the last chunk as it leaves', async () => {
    const scenes: Scenes = {
      call: { text: 'Meeting details', controls: [{ label: 'Leave call', text: 'call_end', rect: box() }] }
    }
    const clock = new FakeClock()
    const launcher = new FakeLauncher(clock, () => ({ scenes, start: 'call' }))
    const chunks: PageAudioChunk[] = []
    const order: string[] = []
    const join = joinMeeting({
      code: 'abc-defg-hij',
      displayName: 'Notetaker',
      launcher,
      clock,
      rng: seededRng(5),
      onStatus: (status) => order.push(status.state),
      onAudio: (chunk) => chunks.push(chunk)
    })
    const page = await new Promise<FakePage>((resolve) => {
      const poll = () => (launcher.pages[0] ? resolve(launcher.pages[0]) : setImmediate(poll))
      poll()
    })
    let reads = 0
    page.peerCall = (args) => {
      order.push('audio')
      const flush = args[0] === true
      const data = btoa(flush ? 'last' : `chunk-${++reads}`)
      return {
        chunks: flush || reads % 5 === 0 ? [{ startedAt: clock.now(), durationMs: CHUNK_MS, data }] : [],
        tracks: 1,
        state: 'running',
        error: ''
      }
    }
    while (clock.now() < EPOCH + 30_000) await new Promise((resolve) => setImmediate(resolve))
    expect((await join.leave()).detail).toBe('left the call')
    expect(order.indexOf('audio')).toBeLessThan(order.indexOf('in_call'))
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.at(-1)!.data.toString()).toBe('last')
    expect(page.peerCalls.at(-1)!.args).toEqual([true])
  })

  it('records the whole call beside the chunks when asked, and hands its last piece over as it leaves', async () => {
    const scenes: Scenes = {
      call: { text: 'Meeting details', controls: [{ label: 'Leave call', text: 'call_end', rect: box() }] }
    }
    const clock = new FakeClock()
    const launcher = new FakeLauncher(clock, () => ({ scenes, start: 'call' }))
    const pieces: string[] = []
    const join = joinMeeting({
      code: 'abc-defg-hij',
      displayName: 'Notetaker',
      launcher,
      clock,
      rng: seededRng(5),
      onAudio: () => undefined,
      onRecording: (data) => pieces.push(data.toString())
    })
    const page = await new Promise<FakePage>((resolve) => {
      const poll = () => (launcher.pages[0] ? resolve(launcher.pages[0]) : setImmediate(poll))
      poll()
    })
    let reads = 0
    page.peerCall = (args) => ({
      chunks: [],
      stream: [{ data: btoa(args[0] === true ? 'tail' : `piece-${++reads}`) }],
      tracks: 1,
      state: 'running',
      error: ''
    })
    while (clock.now() < EPOCH + 10_000) await new Promise((resolve) => setImmediate(resolve))
    await join.leave()
    expect(pieces.slice(0, 2)).toEqual(['piece-1', 'piece-2'])
    expect(pieces.at(-1)).toBe('tail')
    expect(page.peerCalls.every((call) => call.args[1] === true)).toBe(true)
  })
})
