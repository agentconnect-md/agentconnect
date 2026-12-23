import { Script, createContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { drainExpression, speakerScript } from '../src/speaker-script.js'

const DRAIN = '_0123456789abcdef01234567'
const SYNC_URL = 'https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections'

class Target {
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>()
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }
  dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }
}

// One 10 ms frame at 48 kHz, every sample at `value`.
const frame = (value: number, closed: { n: number }) => ({
  numberOfFrames: 480,
  numberOfChannels: 1,
  sampleRate: 48_000,
  copyTo: (dest: Float32Array) => dest.fill(value),
  close: () => void closed.n++
})

function page(origin = 'https://meet.google.com') {
  class NativePeer extends Target {
    static generateCertificate = () => 'cert'
  }
  class Receiver {
    constructor(readonly sources: () => { source: number; audioLevel: number; timestamp: number }[]) {}
    getContributingSources() {
      return this.sources()
    }
    async getStats() {
      return new Map([
        ['T', { type: 'transport' }],
        ['I', { type: 'inbound-rtp', timestamp: 7, totalSamplesReceived: 480, concealedSamples: 48 }]
      ])
    }
  }
  ;(Receiver.prototype as unknown as Record<string, unknown>).createEncodedStreams = () => undefined
  const fetched: string[] = []
  const window: Record<string, unknown> = {
    location: { origin },
    RTCPeerConnection: NativePeer,
    RTCRtpReceiver: Receiver,
    MediaStreamTrackProcessor: class {
      readable: { getReader: () => { read: () => Promise<{ value?: unknown; done: boolean }> } }
      constructor({ track }: { track: { frames: unknown[] } }) {
        this.readable = {
          getReader: () => ({
            read: async () => (track.frames.length ? { value: track.frames.shift(), done: false } : { done: true })
          })
        }
      }
    },
    fetch: async (url: string) => {
      fetched.push(url)
      return { ok: true, url, clone: () => ({ text: async () => 'c3luYw==' }) }
    },
    btoa: (s: string) => Buffer.from(s, 'latin1').toString('base64'),
    Date,
    Object,
    JSON,
    Math,
    Float32Array,
    Int16Array,
    Uint8Array,
    ArrayBuffer,
    String,
    Promise
  }
  window.window = window
  window.top = window
  const context = createContext(window)
  new Script(speakerScript(DRAIN)).runInContext(context)
  const drain = (): { tracks: number; items: Record<string, unknown>[] } | null => {
    const value = new Script(drainExpression(DRAIN)).runInContext(context) as string | null
    return value === null ? null : JSON.parse(value)
  }
  return { window, context, drain, NativePeer, Receiver, fetched }
}

const settle = async () => {
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('the speaker page script (§7.2)', () => {
  it('does nothing outside Meet', () => {
    const p = page('https://accounts.google.com')
    expect(p.window.RTCPeerConnection).toBe(p.NativePeer)
    expect(p.drain()).toBeNull()
    expect('createEncodedStreams' in p.Receiver.prototype).toBe(true)
  })

  it("hides encoded streams, keeps RTCPeerConnection's prototype and statics, and keeps its drain out of the window's keys", () => {
    const p = page()
    expect('createEncodedStreams' in p.Receiver.prototype).toBe(false)
    const Peer = p.window.RTCPeerConnection as new () => object
    expect(Peer).not.toBe(p.NativePeer)
    expect(new Peer()).toBeInstanceOf(p.NativePeer)
    expect((Peer as unknown as { generateCertificate: () => string }).generateCertificate()).toBe('cert')
    expect(Object.keys(p.window)).not.toContain(DRAIN)
    expect(p.drain()).toEqual({ v: 1, tracks: 0, items: [] })
  })

  it('labels sound with the loudest source played with it, else its receiver, and queues it in runs', async () => {
    const p = page()
    const Peer = p.window.RTCPeerConnection as new () => Target
    const pc = new Peer()
    const closed = { n: 0 }
    const now = Date.now()
    const named = new p.Receiver(() => [
      { source: 1234, audioLevel: 0.3, timestamp: Date.now() },
      // Louder, but last played five seconds ago.
      { source: 99, audioLevel: 0.9, timestamp: now - 5000 }
    ])
    const unnamed = new p.Receiver(() => [])
    pc.dispatch('track', {
      track: { kind: 'audio', frames: Array.from({ length: 30 }, () => frame(0.5, closed)) },
      receiver: named
    })
    pc.dispatch('track', {
      track: { kind: 'audio', frames: [...Array.from({ length: 5 }, () => frame(0, closed)), frame(0.2, closed)] },
      receiver: unnamed
    })
    pc.dispatch('track', { track: { kind: 'video', frames: [] }, receiver: unnamed })
    await settle()
    const items = p.drain()!.items
    // The two tracks are read side by side, so their runs interleave.
    expect(items.map((i) => [i.k, i.s, Buffer.from(i.p as string, 'base64').length / 32])).toEqual(
      expect.arrayContaining([
        ['a', 'c1234', 250],
        ['a', 'c1234', 50],
        ['a', 'r1', 10]
      ])
    )
    expect(items).toHaveLength(3)
    const first = Buffer.from(items.find((i) => i.s === 'c1234')!.p as string, 'base64')
    expect(first.readInt16LE(0)).toBe(Math.round(0.5 * 32767))
    expect(closed.n).toBe(36)
  })

  it('names every source at the top level, and goes on with a run through a quiet frame', async () => {
    const p = page()
    const Peer = p.window.RTCPeerConnection as new () => Target
    const pc = new Peer()
    const closed = { n: 0 }
    // Per frame: the levels of Meet's own mix, 42, and the speaker's source, always equal.
    const levels = [0.1, 0.1, 0.0001, 0.1]
    let at = 0
    const receiver = new p.Receiver(() => {
      const audioLevel = levels[at++]!
      return [42, 832].map((source) => ({ source, audioLevel, timestamp: Date.now() }))
    })
    pc.dispatch('track', { track: { kind: 'audio', frames: levels.map(() => frame(0.5, closed)) }, receiver })
    await settle()
    expect(p.drain()!.items.map((i) => [i.s, Buffer.from(i.p as string, 'base64').length / 32])).toEqual([
      ['c42,c832', 40]
    ])
  })

  it("answers a later drain with the live audio receivers' counters, once", async () => {
    const p = page()
    const pc = new (p.window.RTCPeerConnection as new () => Target)()
    const on = (kind: string, readyState: string) =>
      pc.dispatch('track', { track: { kind, readyState, frames: [] }, receiver: new p.Receiver(() => []) })
    on('audio', 'ended')
    on('audio', 'live')
    on('video', 'live')
    expect(p.drain()).not.toHaveProperty('stats')
    await settle()
    expect(p.drain()).toMatchObject({
      stats: [{ i: 1, at: 7, received: 480, concealed: 48, removed: 0, inserted: 0 }]
    })
    expect(p.drain()).not.toHaveProperty('stats')
  })

  it("queues the collections channel's messages and Meet's participant list answers", async () => {
    const p = page()
    const Peer = p.window.RTCPeerConnection as new () => Target
    const pc = new Peer()
    const channel = new Target()
    pc.dispatch('datachannel', { channel: Object.assign(channel, { label: 'collections' }) })
    const other = new Target()
    pc.dispatch('datachannel', { channel: Object.assign(other, { label: 'chat' }) })
    channel.dispatch('message', { data: new Uint8Array([1, 2, 3]).buffer })
    other.dispatch('message', { data: new Uint8Array([9]).buffer })
    const fetch = p.window.fetch as (url: string) => Promise<unknown>
    await fetch(SYNC_URL)
    await fetch('https://meet.google.com/other')
    await settle()
    expect(p.fetched).toEqual([SYNC_URL, 'https://meet.google.com/other'])
    expect(p.drain()!.items).toEqual([
      { k: 'c', b: 'AQID' },
      { k: 's', t: 'c3luYw==' }
    ])
  })
})
