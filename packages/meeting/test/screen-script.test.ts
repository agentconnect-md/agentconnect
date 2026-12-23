import { Script, createContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import { screenDrain, screenScript, type ScreenCommand } from '../src/screen-script.js'

const DRAIN = '_0123456789abcdef01234567'

class Target {
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  dispatch(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

class Track extends Target {
  constructor(readonly kind: string) {
    super()
  }
}

class Recorder {
  static made: Recorder[] = []
  state = 'inactive'
  onstart?: () => void
  onstop?: () => void
  onerror?: (event: unknown) => void
  ondataavailable?: (event: unknown) => void
  constructor(
    readonly stream: { tracks: unknown[] },
    readonly options: Record<string, unknown>
  ) {
    Recorder.made.push(this)
  }
  start(): void {
    this.state = 'recording'
    this.onstart?.()
  }
  data(bytes: Uint8Array): void {
    this.ondataavailable?.({ data: { size: bytes.length, arrayBuffer: async () => bytes.buffer } })
  }
  stop(): void {
    this.state = 'inactive'
    this.data(new Uint8Array([9]))
    this.onstop?.()
  }
}

interface Drained {
  items: Record<string, unknown>[]
  tracks?: Record<string, unknown>[]
}

function page(origin = 'https://meet.google.com') {
  Recorder.made = []
  class NativePeer extends Target {}
  const clock = { now: 10_000 }
  const window: Record<string, unknown> = {
    location: { origin },
    RTCPeerConnection: NativePeer,
    MediaRecorder: Recorder,
    MediaStream: class {
      constructor(readonly tracks: unknown[]) {}
    },
    btoa: (s: string) => Buffer.from(s, 'latin1').toString('base64'),
    Date: { now: () => clock.now }
  }
  window.window = window
  window.top = window
  const context = createContext(window)
  new Script(screenScript(DRAIN)).runInContext(context)
  const drain = (...commands: ScreenCommand[]): Drained | null => {
    const value = new Script(screenDrain(DRAIN, commands)).runInContext(context) as string | null
    return value === null ? null : (JSON.parse(value) as Drained)
  }
  const add = (
    stats: Record<string, unknown>,
    sources: { source: number; timestamp: number }[] = [],
    kind = 'video'
  ) => {
    const track = new Track(kind)
    pc().dispatch('track', {
      track,
      receiver: {
        getContributingSources: () => sources,
        getStats: async () =>
          new Map([
            ['T', { type: 'transport' }],
            ['I', { type: 'inbound-rtp', kind, ...stats }]
          ])
      }
    })
    return track
  }
  let peer: Target | undefined
  const pc = (): Target => (peer ??= new (window.RTCPeerConnection as new () => Target)())
  return { window, clock, drain, add, NativePeer }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

describe('the page script for shared screens (§7.6)', () => {
  it('does nothing outside Meet', () => {
    const p = page('https://accounts.google.com')
    expect(p.window.RTCPeerConnection).toBe(p.NativePeer)
    expect(p.drain()).toBeNull()
  })

  it('describes the video tracks at most once a second, with only the sources that played since', async () => {
    const p = page()
    const sources = [
      { source: 7, timestamp: 1 },
      { source: 8, timestamp: 1 }
    ]
    p.add({ contentType: 'screenshare', ssrc: 70, frameWidth: 1920, frameHeight: 1080, bytesReceived: 5 }, sources)
    p.add({ ssrc: 71 }, [], 'audio')
    expect(p.drain()).toEqual({ v: 1, items: [] })
    await settle()
    expect(p.drain()!.tracks).toEqual([
      { i: 0, type: 'screenshare', ssrc: 70, sources: [7, 8], w: 1920, h: 1080, bytes: 5 }
    ])
    await settle()
    expect(p.drain()).not.toHaveProperty('tracks')
    p.clock.now += 1000
    sources[1] = { source: 8, timestamp: 2 }
    p.drain()
    await settle()
    expect(p.drain()!.tracks).toMatchObject([{ sources: [8] }])
  })

  it('records two tracks at once as they were sent, and hands over the last bytes before the end', async () => {
    const p = page()
    const tracks = [p.add({ ssrc: 1 }), p.add({ ssrc: 2 })]
    p.drain({ op: 'start', rec: 1, track: 0 }, { op: 'start', rec: 2, track: 1 })
    expect(Recorder.made.map((r) => r.stream.tracks[0])).toEqual(tracks)
    expect(Recorder.made[0]!.options).toEqual({ videoKeyFrameIntervalDuration: 60_000 })
    Recorder.made[1]!.data(new Uint8Array([1, 2, 3]))
    await settle()
    p.drain({ op: 'stop', rec: 1 })
    await settle()
    const items = p.drain()!.items
    expect(items.filter((i) => i.rec === 1).map((i) => [i.k, i.b])).toEqual([
      ['data', 'CQ=='],
      ['stop', undefined]
    ])
    expect(Recorder.made[1]!.state).toBe('recording')
  })

  it('reports a track that is gone, a recorder that fails, and a page that holds too much', async () => {
    const p = page()
    p.add({ ssrc: 1 }).dispatch('ended')
    p.add({ ssrc: 2 })
    p.drain({ op: 'start', rec: 1, track: 0 }, { op: 'start', rec: 2, track: 1 })
    Recorder.made[0]!.onerror?.({ error: 'broken' })
    const huge = new Uint8Array((48 << 20) + 1)
    Recorder.made[0]!.data(huge)
    await vi.waitFor(() => expect(Recorder.made[0]!.state).toBe('inactive'))
    await settle()
    expect(p.drain()!.items.filter((i) => i.k === 'error')).toEqual([
      { k: 'error', rec: 2, e: 'broken' },
      { k: 'error', rec: 2, e: 'the page holds too much' }
    ])
  })
})
