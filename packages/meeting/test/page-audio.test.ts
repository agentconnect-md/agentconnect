import { createContext, runInContext, Script } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { CHUNK_MS, meetingAudioReply } from '../src/audio.js'
import { joinMeeting } from '../src/join.js'
import {
  PAGE_AUDIO_SCRIPT,
  PageAudioSession,
  PageAudioWatch,
  pageAudioTake,
  readAudioTaken,
  type PageAudioChunk
} from '../src/page-audio.js'
import type { MeetPage } from '../src/page.js'
import { box, EPOCH, FakeClock, FakeLauncher, seededRng, type FakePage, type Scenes } from './fakes.js'

interface Track {
  id: string
  label: string
  readyState: 'live' | 'ended'
}

// The page's media as the script sees it: elements whose srcObject holds audio tracks, and a recorder per chunk.
function sandbox(options: { media?: boolean; stopDelayMs?: (n: number) => number } = {}) {
  let now = EPOCH
  const elements: { srcObject: unknown }[] = []
  const connected: string[] = []
  const recorders: { started: number; stopped: boolean }[] = []
  let state = 'suspended'
  class FakeMediaStream {
    constructor(readonly tracks: Track[]) {}
    getAudioTracks(): Track[] {
      return this.tracks
    }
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
    createMediaStreamSource(stream: FakeMediaStream) {
      return { connect: () => connected.push(stream.tracks[0]!.id) }
    }
  }
  class FakeMediaRecorder {
    ondataavailable: ((event: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    private readonly n = recorders.length + 1
    constructor(
      readonly stream: unknown,
      readonly options: { mimeType: string }
    ) {
      recorders.push({ started: 0, stopped: false })
    }
    start(): void {
      recorders[this.n - 1]!.started = now
    }
    stop(): void {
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
    ...(options.media === false ? {} : { AudioContext: FakeAudioContext, MediaRecorder: FakeMediaRecorder }),
    MediaStream: FakeMediaStream,
    Blob,
    Promise,
    btoa,
    String,
    document: { querySelectorAll: (selector: string) => (selector === 'audio, video' ? elements : []) },
    Date: { now: () => now }
  })
  // Reads are seconds apart in a call: the page's pending callbacks settle before each one.
  const run = async (source: string): Promise<unknown> => {
    await new Promise((resolve) => setImmediate(resolve))
    return JSON.parse(JSON.stringify((await runInContext(source, context)) ?? null))
  }
  return {
    at: (ms: number) => (now = EPOCH + ms),
    play: (...tracks: Track[]) => elements.push({ srcObject: new FakeMediaStream(tracks) }),
    connected,
    recorders,
    run
  }
}

const track = (id: string, label = id, readyState: Track['readyState'] = 'live'): Track => ({ id, label, readyState })

interface Taken {
  chunks: { startedAt: number; durationMs: number; data: string }[]
  tracks: number
  state: string
  error: string
}

describe('the in-page audio script (meeting-notetaker.md §4.3)', () => {
  it('parses as plain JavaScript, and installs once', async () => {
    expect(() => new Script(PAGE_AUDIO_SCRIPT)).not.toThrow()
    const page = sandbox()
    expect(await page.run(PAGE_AUDIO_SCRIPT)).toBe(true)
    expect(await page.run(PAGE_AUDIO_SCRIPT)).toBe(true)
  })

  it('answers false in a page without AudioContext or MediaRecorder', async () => {
    expect(await sandbox({ media: false }).run(PAGE_AUDIO_SCRIPT)).toBe(false)
  })

  it("mixes every live remote track once, never the fake microphone's or an ended one", async () => {
    const page = sandbox()
    await page.run(PAGE_AUDIO_SCRIPT)
    page.play(track('a'), track('mic', 'Fake Default Audio Input'))
    page.play(track('a'), track('gone', 'gone', 'ended'))
    const first = (await page.run(pageAudioTake(false))) as Taken
    page.play(track('b'))
    const second = (await page.run(pageAudioTake(false))) as Taken
    expect(page.connected).toEqual(['a', 'b'])
    expect([first.tracks, second.tracks]).toEqual([1, 2])
    expect(second.state).toBe('running')
  })

  it('cuts a standalone file per chunk once it is long enough, and a flush ends with the last one', async () => {
    const page = sandbox()
    await page.run(PAGE_AUDIO_SCRIPT)
    page.play(track('a'))
    expect(((await page.run(pageAudioTake(false))) as Taken).chunks).toEqual([])
    page.at(CHUNK_MS - 1)
    expect(((await page.run(pageAudioTake(false))) as Taken).chunks).toEqual([])
    page.at(CHUNK_MS)
    await page.run(pageAudioTake(false))
    page.at(CHUNK_MS + 2000)
    const cut = (await page.run(pageAudioTake(false))) as Taken
    expect(cut.chunks).toEqual([{ startedAt: EPOCH, durationMs: CHUNK_MS, data: btoa('webm-1') }])
    page.at(CHUNK_MS + 4000)
    const last = (await page.run(pageAudioTake(true))) as Taken
    expect(last.chunks).toEqual([{ startedAt: EPOCH + CHUNK_MS, durationMs: 4000, data: btoa('webm-2') }])
    expect(page.recorders.map((r) => r.stopped)).toEqual([true, true])
  })
})

describe('a leave right after a cut', () => {
  it('waits for the slower earlier chunk, and keeps the chunks in recording order', async () => {
    const page = sandbox({ stopDelayMs: (n) => (n === 1 ? 50 : 0) })
    await page.run(PAGE_AUDIO_SCRIPT)
    page.play(track('a'))
    await page.run(pageAudioTake(false))
    page.at(CHUNK_MS)
    await page.run(pageAudioTake(false))
    page.at(CHUNK_MS + 1)
    const last = (await page.run(pageAudioTake(true))) as Taken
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
    expect(read?.error).toHaveLength(200)
  })

  it('reads a missing recorder as null', () => {
    expect(readAudioTaken(null)).toBeNull()
    expect(readAudioTaken({ tracks: 1 })).toBeNull()
  })
})

// A page whose isolated world answers installs and reads as the test says.
function fakeWorld(answers: (expression: string) => unknown): { page: MeetPage; scripts: string[] } {
  const scripts: string[] = []
  const page = {
    evaluateIsolated: async (expression: string) => {
      scripts.push(expression)
      return answers(expression)
    }
  } as unknown as MeetPage
  return { page, scripts }
}

describe('PageAudioWatch', () => {
  it('installs once, hands each chunk over, logs the first tracks, and installs again after a reload', async () => {
    const chunks: PageAudioChunk[] = []
    const events: string[] = []
    let gone = false
    const { page, scripts } = fakeWorld((expression) => {
      if (expression === PAGE_AUDIO_SCRIPT) return true
      if (gone) return null
      const flush = expression.includes('take(true)')
      return {
        chunks: [{ startedAt: EPOCH, durationMs: 10, data: btoa(flush ? 'last' : 'x') }],
        tracks: 1,
        state: 'running',
        error: ''
      }
    })
    const watch = new PageAudioWatch(page, {
      deliver: (chunk) => chunks.push(chunk),
      log: (event) => events.push(event)
    })
    await watch.tick()
    await watch.tick()
    gone = true
    await watch.tick()
    gone = false
    await watch.tick()
    await watch.finish()
    expect(scripts.filter((script) => script === PAGE_AUDIO_SCRIPT)).toHaveLength(2)
    expect(chunks.map((chunk) => chunk.data.toString())).toEqual(['x', 'x', 'x', 'last'])
    expect(events).toEqual(['page-audio-on'])
  })

  it('logs once that the page cannot record, and keeps trying', async () => {
    const events: string[] = []
    const { page, scripts } = fakeWorld(() => false)
    const watch = new PageAudioWatch(page, { deliver: () => undefined, log: (event) => events.push(event) })
    await watch.tick()
    await watch.tick()
    await watch.finish()
    expect(events).toEqual(['page-audio-unavailable'])
    expect(scripts).toEqual([PAGE_AUDIO_SCRIPT, PAGE_AUDIO_SCRIPT])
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
  it('records from the first in-call tick and hands over the last chunk as it leaves', async () => {
    const scenes: Scenes = {
      call: { text: 'Meeting details', controls: [{ label: 'Leave call', text: 'call_end', rect: box() }] }
    }
    const clock = new FakeClock()
    const launcher = new FakeLauncher(clock, () => ({ scenes, start: 'call' }))
    const chunks: PageAudioChunk[] = []
    const join = joinMeeting({
      code: 'abc-defg-hij',
      displayName: 'Notetaker',
      launcher,
      clock,
      rng: seededRng(5),
      onAudio: (chunk) => chunks.push(chunk)
    })
    const page = await new Promise<FakePage>((resolve) => {
      const poll = () => (launcher.pages[0] ? resolve(launcher.pages[0]) : setImmediate(poll))
      poll()
    })
    let reads = 0
    page.isolated = (expression) => {
      if (expression === PAGE_AUDIO_SCRIPT) return true
      const flush = expression.includes('take(true)')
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
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.at(-1)!.data.toString()).toBe('last')
    expect(page.isolatedScripts.at(-1)).toBe(pageAudioTake(true))
  })
})
