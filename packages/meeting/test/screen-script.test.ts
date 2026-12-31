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
          new Map<string, Record<string, unknown>>([
            ['T', { type: 'transport' }],
            ['C', { type: 'codec', mimeType: stats.mimeType }],
            ['I', { type: 'inbound-rtp', kind, codecId: 'C', ...stats }]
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
    p.add(
      {
        ...{ contentType: 'screenshare', ssrc: 70, mimeType: 'video/VP9' },
        ...{ frameWidth: 1920, frameHeight: 1080, bytesReceived: 5 }
      },
      sources
    )
    p.add({ ssrc: 71 }, [], 'audio')
    expect(p.drain()).toEqual({ v: 1, items: [] })
    await settle()
    expect(p.drain()!.tracks).toEqual([
      { i: 0, type: 'screenshare', ssrc: 70, sources: [7, 8], w: 1920, h: 1080, bytes: 5, codec: 'video/VP9' }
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

  it('encodes only H.264 and H.265 again, which WebM cannot hold, and looks again after a changed encoding', async () => {
    const p = page()
    const stats: Record<string, unknown>[] = ['AV1', 'VP9', 'VP8', 'H264', 'H265'].map((name, i) => ({
      ssrc: i + 1,
      mimeType: `video/${name}`
    }))
    for (const each of stats) p.add(each)
    p.drain()
    await settle()
    p.drain(...stats.map((_, i): ScreenCommand => ({ op: 'start', rec: i, track: i })))
    const again = 'video/webm;codecs=vp9'
    expect(Recorder.made.map((r) => r.options.mimeType)).toEqual([undefined, undefined, undefined, again, again])

    stats[1]!.mimeType = 'video/H264'
    Recorder.made[1]!.onerror?.({ error: 'Video codec changed from vp9 to h264' })
    p.drain()
    await settle()
    p.drain({ op: 'start', rec: 9, track: 1 })
    expect(Recorder.made.at(-1)!.options.mimeType).toBe(again)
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

interface Codec {
  mimeType: string
}

const codecs = (...names: string[]): Codec[] => names.map((name) => ({ mimeType: `video/${name}` }))
const ALL = codecs('VP8', 'rtx', 'VP9', 'H264', 'AV1', 'red', 'ulpfec')
const NO_AV1 = codecs('VP8', 'rtx', 'VP9', 'H264', 'red', 'ulpfec')
const line = (mid: string, ...names: string[]): string =>
  [`m=video 9 UDP/TLS/RTP/SAVPF 96`, `a=mid:${mid}`, ...names.map((n, i) => `a=rtpmap:${96 + i} ${n}/90000`)].join(
    '\r\n'
  )

function negotiation(all: Codec[] | null = ALL) {
  class Line {
    prefs: Codec[] | undefined
    mid: string | null = null
    receiver: { track: { kind: string } }
    sender: { track: unknown }
    constructor(
      readonly direction: string,
      kind = 'video',
      sending = false
    ) {
      this.receiver = { track: { kind } }
      this.sender = { track: sending ? {} : null }
    }
    setCodecPreferences(list: Codec[]): void {
      if (this.direction === 'stopped') throw new Error('stopped')
      this.prefs = list
    }
  }
  const calls: unknown[][] = []
  class Peer extends Target {
    signalingState = 'stable'
    remoteDescription: { sdp: string } | null = null
    lines: Line[] = []
    getTransceivers = (): Line[] => this.lines
    async createOffer(...args: unknown[]): Promise<string> {
      calls.push(['createOffer', ...args])
      return 'offer'
    }
    async createAnswer(...args: unknown[]): Promise<string> {
      calls.push(['createAnswer', ...args])
      return 'answer'
    }
    async setLocalDescription(...args: unknown[]): Promise<void> {
      calls.push(['setLocalDescription', ...args])
    }
  }
  const window: Record<string, unknown> = {
    location: { origin: 'https://meet.google.com' },
    RTCPeerConnection: Peer,
    RTCRtpTransceiver: Line,
    RTCRtpReceiver: {
      getCapabilities: (kind: string) => all && { codecs: kind === 'video' ? all : [{ mimeType: 'audio/opus' }] }
    }
  }
  window.window = window
  window.top = window
  new Script(screenScript(DRAIN)).runInContext(createContext(window))
  const pc = new (window.RTCPeerConnection as typeof Peer)()
  return { pc, Line, calls, Receiver: window.RTCRtpReceiver as { getCapabilities(kind: string): unknown } }
}

describe('refusing AV1 (§7.6)', () => {
  it('leaves only AV1 out of what the page reads, and only for video', () => {
    const { Receiver } = negotiation()
    expect(Receiver.getCapabilities('video')).toEqual({ codecs: NO_AV1 })
    expect(Receiver.getCapabilities('audio')).toEqual({ codecs: [{ mimeType: 'audio/opus' }] })
    expect(negotiation(null).Receiver.getCapabilities('video')).toBeNull()
  })

  it('leaves it out of each line that only receives a picture, before an offer or an answer is made', async () => {
    for (const make of ['createOffer', 'createAnswer', 'setLocalDescription'] as const) {
      const { pc, Line, calls } = negotiation()
      const lines = [
        new Line('recvonly'),
        new Line('sendrecv'),
        new Line('sendrecv', 'video', true),
        new Line('sendonly'),
        new Line('recvonly', 'audio')
      ]
      pc.lines = [new Line('stopped'), ...lines]
      await pc[make]()
      expect(lines.map((l) => l.prefs)).toEqual([NO_AV1, NO_AV1, undefined, undefined, undefined])
      expect(calls).toEqual([[make]])
    }
  })

  it('keeps the order the page chose, without AV1', async () => {
    const { pc, Line } = negotiation()
    const receiving = new Line('recvonly')
    const sending = new Line('sendonly')
    const single = new Line('recvonly')
    pc.lines = [receiving, sending, single]
    receiving.setCodecPreferences(codecs('AV1', 'VP9', 'rtx'))
    sending.setCodecPreferences(codecs('AV1', 'VP9'))
    single.setCodecPreferences(codecs('AV1', 'rtx'))
    await pc.createOffer()
    expect(receiving.prefs).toEqual(codecs('VP9', 'rtx'))
    expect(sending.prefs).toEqual(codecs('AV1', 'VP9'))
    expect(single.prefs).toEqual(codecs('AV1', 'rtx'))
    receiving.setCodecPreferences([])
    await pc.createOffer()
    expect(receiving.prefs).toEqual(NO_AV1)
  })

  it('takes AV1 where Meet offers nothing else, so that no picture is lost', async () => {
    const { pc, Line } = negotiation()
    const lines = ['0', '1'].map((mid) => Object.assign(new Line('recvonly'), { mid }))
    pc.lines = lines
    pc.signalingState = 'have-remote-offer'
    pc.remoteDescription = { sdp: ['v=0', line('0', 'AV1', 'rtx'), line('1', 'AV1', 'VP9')].join('\r\n') }
    await pc.createAnswer()
    expect(lines.map((l) => l.prefs)).toEqual([[], NO_AV1])

    // The same where the page chose an order, which holds again for the next offer.
    const chosen = codecs('AV1', 'VP9', 'rtx')
    for (const each of lines) each.setCodecPreferences(chosen)
    await pc.createAnswer()
    expect(lines.map((l) => l.prefs)).toEqual([chosen, codecs('VP9', 'rtx')])
    pc.remoteDescription = { sdp: ['v=0', line('0', 'AV1', 'VP9')].join('\r\n') }
    await pc.createAnswer()
    expect(lines[0]!.prefs).toEqual(codecs('VP9', 'rtx'))
  })

  it('passes a finished description on untouched, and never fails a call of Meet', async () => {
    const { pc, Line, calls } = negotiation()
    const receiving = new Line('recvonly')
    pc.lines = [receiving]
    const description = { type: 'offer', sdp: 'v=0' }
    await pc.setLocalDescription(description)
    expect(calls).toEqual([['setLocalDescription', description]])
    expect(receiving.prefs).toBeUndefined()
    pc.getTransceivers = () => {
      throw new Error('gone')
    }
    await expect(pc.createOffer({ iceRestart: true })).resolves.toBe('offer')
    expect(calls.at(-1)).toEqual(['createOffer', { iceRestart: true }])
  })
})
