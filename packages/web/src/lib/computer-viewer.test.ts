// @vitest-environment happy-dom
import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ComputerViewerGrantDto } from '@/lib/api'
import { ComputerViewerSession, keyToInput, mediaStats, type ViewerState } from './computer-viewer'

const ID = '00000000-0000-4000-8000-000000000001'
const status = {
  you: 'console:u1',
  mode: 'control',
  inControl: false,
  os: 'linux',
  status: 'online',
  paused: null,
  unavailable: null,
  lease: null,
  webrtc: { unavailable: null, error: null, turn: true }
}

const browserStatus = {
  available: true,
  running: true,
  pages: [{ id: 'page-1', title: 'Example', url: 'https://example.test/' }],
  frontPageId: 'page-1',
  dialog: null
}

function grant(over: Partial<ComputerViewerGrantDto> = {}): ComputerViewerGrantDto {
  return {
    token: 'actk1.view.1',
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    expiresInMs: 120_000,
    mode: 'control',
    relays: ['https://relay-a.example.com', 'https://relay-b.example.com'],
    iceServers: [{ urls: ['turn:turn.example.com:3478'], username: '1:viewer-u1', credential: 'c' }],
    stunUrls: [],
    ...over
  }
}

// A stand-in for the browser's RTCPeerConnection: connects, or fails, as the test says per transport.
class FakeChannel {
  readyState = 'open'
  sent: string[] = []
  // Answers each ping as a live desktop does.
  autoPong = false
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: (() => void) | null = null
  close() {
    this.readyState = 'closed'
    this.onclose?.()
  }
  send(data: string) {
    this.sent.push(data)
    if (data === 'ping') {
      if (this.autoPong) queueMicrotask(() => this.onmessage?.({ data: 'pong' } as MessageEvent))
      return
    }
    const { seq } = JSON.parse(data) as { seq: number }
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ seq, ok: true, result: null }) } as MessageEvent))
  }
}

// The candidate types a peer reports for its selected pair, as `getStats` would.
const routeStats = (local: string, remote: string) =>
  new Map<string, object>([
    ['T', { id: 'T', type: 'transport', selectedCandidatePairId: 'P' }],
    ['P', { id: 'P', type: 'candidate-pair', localCandidateId: 'L', remoteCandidateId: 'R' }],
    ['L', { id: 'L', type: 'local-candidate', candidateType: local }],
    ['R', { id: 'R', type: 'remote-candidate', candidateType: remote }]
  ])

function peers(
  outcome: (config: RTCConfiguration) => 'connected' | 'failed',
  onCreate?: () => void,
  stats?: Map<string, object>
) {
  const created: {
    config: RTCConfiguration
    channel: FakeChannel
    closed: boolean
    added: RTCIceCandidateInit[]
    drop: () => void
  }[] = []
  const createPeer = (config: RTCConfiguration) => {
    onCreate?.()
    const record = {
      config,
      channel: new FakeChannel(),
      closed: false,
      added: [] as RTCIceCandidateInit[],
      drop: () => undefined as void
    }
    created.push(record)
    const pc = {
      connectionState: 'new',
      iceGatheringState: 'complete',
      localDescription: null as RTCSessionDescriptionInit | null,
      onconnectionstatechange: null as (() => void) | null,
      onicecandidate: null as ((event: { candidate: { toJSON: () => RTCIceCandidateInit } | null }) => void) | null,
      ontrack: null,
      ondatachannel: null as ((event: { channel: FakeChannel }) => void) | null,
      async setRemoteDescription() {},
      async createAnswer() {
        return { type: 'answer', sdp: 'v=0 answer' }
      },
      async setLocalDescription(description: RTCSessionDescriptionInit) {
        pc.localDescription = description
        // A trickling browser reports its candidates after the answer is set, then the end of gathering.
        queueMicrotask(() => {
          pc.onicecandidate?.({
            candidate: { toJSON: () => ({ candidate: 'candidate:b 1 udp 1 198.51.100.7 6000 typ srflx', sdpMid: '0' }) }
          })
          pc.onicecandidate?.({ candidate: null })
        })
      },
      async addIceCandidate(candidate: RTCIceCandidateInit) {
        record.added.push(candidate)
      },
      ...(stats ? { getStats: async () => stats } : {}),
      close() {
        record.closed = true
      }
    }
    record.drop = () => {
      pc.connectionState = 'disconnected'
      pc.onconnectionstatechange?.()
    }
    // The connection settles once the answer has been posted, as ICE would.
    setTimeout(() => {
      pc.ondatachannel?.({ channel: record.channel })
      pc.connectionState = outcome(config)
      pc.onconnectionstatechange?.()
    }, 5)
    return pc as unknown as RTCPeerConnection
  }
  return { created, createPeer }
}

function relayFetch(
  opts: { attachedOn?: string; offerFails?: boolean; stun?: boolean; browser?: boolean; rtcUnavailable?: string } = {}
) {
  const calls: { url: string; method: string; body?: unknown; auth: string | null }[] = []
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, method: init.method ?? 'GET', body, auth: new Headers(init.headers).get('authorization') })
    if (opts.attachedOn && !url.startsWith(opts.attachedOn)) {
      return new Response(JSON.stringify({ error: 'computer_not_attached' }), { status: 503 })
    }
    // An agent desktop's API sits under its own prefix (§3.9); the desktop answers it the same way.
    const endpoint = url.split('/view/api/')[1]?.replace(/^d\/[^/]+\//, '')
    if (endpoint === 'status')
      return Response.json({
        ...status,
        webrtc: { ...status.webrtc, stun: opts.stun ?? false, unavailable: opts.rtcUnavailable ?? null }
      })
    if (endpoint === 'rtc/offer') return Response.json({ id: 'rtc-1', sdp: 'v=0 offer', candidates: 1 })
    if (endpoint === 'rtc/answer' || endpoint === 'rtc/candidate') return Response.json({ ok: true })
    if (endpoint === 'rtc/candidates') {
      const desktop = [
        { candidate: 'candidate:h 1 udp 2 10.0.0.9 5000 typ host', sdpMid: '0' },
        { candidate: 'candidate:d 1 udp 1 203.0.113.9 5000 typ srflx', sdpMid: '0' }
      ]
      return Response.json({ candidates: desktop.slice(body.after), done: true })
    }
    if (endpoint === 'control') return Response.json({ ...status, inControl: body.action === 'take' })
    if (opts.browser && endpoint === 'browser')
      return Response.json(init.method === 'POST' ? { ok: true } : browserStatus)
    if (opts.browser && endpoint === 'browser/input') return Response.json({ ok: true })
    if (opts.browser && endpoint === 'browser/frame') return new Response(new Blob(['jpeg'], { type: 'image/jpeg' }))
    if (endpoint === 'frame') return new Response(new Blob(['png']), { headers: { 'content-type': 'image/png' } })
    return new Response('{}', { status: 404 })
  })
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch }
}

const sessions: ComputerViewerSession[] = []
afterEach(() => {
  for (const s of sessions.splice(0)) s.stop()
})

function open(opts: {
  grant?: ComputerViewerGrantDto
  fetch: typeof fetch
  createPeer: (c: RTCConfiguration) => RTCPeerConnection
  desktop?: string
  browser?: { maxWidth: number; maxHeight: number }
  now?: () => number
}) {
  const states: ViewerState[] = []
  const grants = vi.fn(async () => opts.grant ?? grant())
  const session = new ComputerViewerSession({
    computerId: ID,
    ...(opts.desktop ? { desktop: opts.desktop } : {}),
    ...(opts.browser ? { browser: opts.browser } : {}),
    grant: grants,
    onState: (s) => states.push(s),
    video: () => null,
    fetch: opts.fetch,
    createPeer: opts.createPeer,
    ...(opts.now ? { now: opts.now } : {})
  })
  sessions.push(session)
  return { session, states, grants }
}

describe('ComputerViewerSession', () => {
  it('receives Browser frames over WebRTC even when desktop video is unavailable', async () => {
    const { calls, fetchImpl } = relayFetch({ browser: true, rtcUnavailable: 'ffmpeg not installed' })
    const { created, createPeer } = peers(() => 'connected')
    const browser = { maxWidth: 640, maxHeight: 512 }
    const { session } = open({ fetch: fetchImpl, createPeer, browser, desktop: 'agent-1' })
    await session.start()
    expect(calls.find(({ url }) => url.endsWith('/rtc/offer'))).toMatchObject({
      url: expect.stringContaining('/d/agent-1/rtc/offer'),
      body: { transport: 'direct', browser }
    })
    const channel = created[0]!.channel
    const packet = (frame: number, index: number, bytes: number[]) => {
      const data = new ArrayBuffer(12 + bytes.length)
      const header = new DataView(data)
      header.setUint32(0, 0x41434246)
      header.setUint32(4, frame)
      header.setUint16(8, index)
      header.setUint16(10, 2)
      new Uint8Array(data, 12).set(bytes)
      channel.onmessage?.({ data } as MessageEvent)
    }
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:browser-frame')
    vi.stubGlobal('Blob', NodeBlob)
    try {
      packet(1, 0, [255, 216])
      packet(2, 1, [255, 217])
      expect(session.snapshot().frameUrl).toBeNull()
      packet(1, 1, [255, 217])
      const image = createUrl.mock.calls[0]?.[0] as Blob
      expect(image.type).toBe('image/jpeg')
      expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([255, 216, 255, 217])
      expect(session.snapshot().frameUrl).toBe('blob:browser-frame')
      await session.send({ type: 'click', x: 0.5, y: 0.5 })
      expect(JSON.parse(channel.sent[0]!)).toMatchObject({ input: { type: 'click', x: 0.5, y: 0.5 } })
    } finally {
      createUrl.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('uses the Browser routes for fallback frames, input and bar actions', async () => {
    const { calls, fetchImpl } = relayFetch({ browser: true, rtcUnavailable: 'disabled' })
    const { createPeer } = peers(() => 'failed')
    const { session } = open({ fetch: fetchImpl, createPeer, browser: { maxWidth: 640, maxHeight: 512 } })
    await session.start()
    await vi.waitFor(() => expect(session.snapshot().frameUrl).toBeTruthy())
    expect(session.snapshot()).toMatchObject({ path: 'screenshots', browser: browserStatus })
    expect(await session.browserAction({ action: 'navigate', url: 'example.test' })).toBe(true)
    await session.send({ type: 'type', text: '上海' })
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: expect.stringMatching(/\/browser\/frame$/), method: 'GET' }),
        expect.objectContaining({
          url: expect.stringMatching(/\/browser$/),
          method: 'POST',
          body: { action: 'navigate', url: 'example.test' }
        }),
        expect.objectContaining({
          url: expect.stringMatching(/\/browser\/input$/),
          body: { type: 'type', text: '上海' }
        })
      ])
    )
  })

  it('signals through the relay the desktop is attached to and goes live on the direct path', async () => {
    const { calls, fetchImpl } = relayFetch({ attachedOn: 'https://relay-b.example.com' })
    const { created, createPeer } = peers(() => 'connected')
    const { session } = open({ fetch: fetchImpl, createPeer })
    await session.start()
    expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'direct' })
    expect(calls[0]!.url).toBe(`https://relay-a.example.com/cr/computers/${ID}/view/api/status`)
    expect(calls[1]!.url).toBe(`https://relay-b.example.com/cr/computers/${ID}/view/api/status`)
    // Once found, the desktop's relay is used first.
    expect(calls.slice(2).every((c) => c.url.startsWith('https://relay-b.example.com'))).toBe(true)
    expect(calls.find((c) => c.url.endsWith('rtc/offer'))?.body).toEqual({ transport: 'direct' })
    expect(calls.every((c) => c.auth === 'Bearer actk1.view.1')).toBe(true)
    expect(created).toHaveLength(1)
    expect(created[0]!.config.iceServers).toEqual([])
  })

  it("talks to an agent desktop's own viewer API under its prefix (§3.9)", async () => {
    const { calls, fetchImpl } = relayFetch()
    const { createPeer } = peers(() => 'connected')
    const { session } = open({ fetch: fetchImpl, createPeer, desktop: 'd1' })
    await session.start()
    expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'direct' })
    expect(calls[0]!.url).toBe(`https://relay-a.example.com/cr/computers/${ID}/view/api/d/d1/status`)
    expect(calls.every((c) => c.url.includes('/view/api/d/d1/'))).toBe(true)
  })

  it('falls back to TURN with relay-only candidates when the direct path fails', async () => {
    const { calls, fetchImpl } = relayFetch()
    const { created, createPeer } = peers((config) => (config.iceTransportPolicy === 'relay' ? 'connected' : 'failed'))
    const { session } = open({ fetch: fetchImpl, createPeer })
    await session.start()
    expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'turn', notes: ['Direct: ICE failed'] })
    expect(calls.filter((c) => c.url.endsWith('rtc/offer')).map((c) => c.body)).toEqual([
      { transport: 'direct' },
      { transport: 'turn' }
    ])
    expect(created[0]!.closed).toBe(true)
    expect(created[1]!.config).toMatchObject({ iceTransportPolicy: 'relay', iceServers: grant().iceServers })
  })

  it('hole-punches through the relays’ STUN with one full-ICE attempt, trickling candidates both ways', async () => {
    const { calls, fetchImpl } = relayFetch({ stun: true })
    const stunUrls = ['stun:stun-0.example.com:3478']
    const { created, createPeer } = peers(() => 'connected', undefined, routeStats('srflx', 'srflx'))
    const { session } = open({ fetch: fetchImpl, createPeer, grant: grant({ stunUrls }) })
    await session.start()
    expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'p2p', notes: ['Peer to peer: srflx → srflx'] })
    expect(calls.filter((c) => c.url.endsWith('rtc/offer')).map((c) => c.body)).toEqual([{ transport: 'stun' }])
    expect(created[0]!.config).toEqual({ iceServers: [{ urls: stunUrls }] })
    // The answer goes first, then the browser's candidates in order, ending with null.
    await vi.waitFor(() => expect(calls.filter((c) => c.url.endsWith('rtc/candidate'))).toHaveLength(2))
    const signaling = calls.filter((c) => /rtc\/(answer|candidate)$/.test(c.url)).map((c) => c.url.split('/').at(-1))
    expect(signaling).toEqual(['answer', 'candidate', 'candidate'])
    expect(calls.filter((c) => c.url.endsWith('rtc/candidate')).map((c) => c.body)).toEqual([
      { id: 'rtc-1', candidate: { candidate: 'candidate:b 1 udp 1 198.51.100.7 6000 typ srflx', sdpMid: '0' } },
      { id: 'rtc-1', candidate: null }
    ])
    // The offer already carried the desktop's first candidate, so trickling starts after it.
    expect(calls.find((c) => c.url.endsWith('rtc/candidates'))?.body).toEqual({ id: 'rtc-1', after: 1 })
  })

  it('adds the desktop’s late candidates and shows a same-network host pair as direct', async () => {
    const { fetchImpl } = relayFetch({ stun: true })
    const { created, createPeer } = peers(() => 'connected', undefined, routeStats('host', 'host'))
    const { session } = open({
      fetch: fetchImpl,
      createPeer,
      grant: grant({ stunUrls: ['stun:stun-0.example.com:3478'] })
    })
    await session.start()
    expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'direct' })
    await vi.waitFor(() => expect(created[0]!.added).toHaveLength(1))
    expect(created[0]!.added[0]).toMatchObject({ candidate: expect.stringContaining('203.0.113.9') })
  })

  it('falls through to TURN when hole punching fails, as behind a symmetric NAT', async () => {
    const { calls, fetchImpl } = relayFetch({ stun: true })
    const { createPeer } = peers((config) => (config.iceTransportPolicy === 'relay' ? 'connected' : 'failed'))
    const { session } = open({
      fetch: fetchImpl,
      createPeer,
      grant: grant({ stunUrls: ['stun:stun-0.example.com:3478'] })
    })
    await session.start()
    expect(session.snapshot()).toMatchObject({ path: 'turn', notes: ['Peer to peer: ICE failed'] })
    expect(calls.filter((c) => c.url.endsWith('rtc/offer')).map((c) => c.body)).toEqual([
      { transport: 'stun' },
      { transport: 'turn' }
    ])
  })

  it('says which candidates and checks a failed punch had', async () => {
    const { fetchImpl } = relayFetch({ stun: true })
    const stats = new Map<string, object>([
      ['L', { id: 'L', type: 'local-candidate', candidateType: 'srflx', address: '198.51.100.7', port: 6000 }],
      ['R', { id: 'R', type: 'remote-candidate', candidateType: 'srflx', address: '203.0.113.9', port: 4000 }],
      [
        'P',
        {
          id: 'P',
          type: 'candidate-pair',
          localCandidateId: 'L',
          remoteCandidateId: 'R',
          state: 'failed',
          requestsSent: 9,
          responsesReceived: 0,
          requestsReceived: 2
        }
      ]
    ])
    const { createPeer } = peers(
      (config) => (config.iceTransportPolicy === 'relay' ? 'connected' : 'failed'),
      undefined,
      stats
    )
    const { session } = open({
      fetch: fetchImpl,
      createPeer,
      grant: grant({ stunUrls: ['stun:stun-0.example.com:3478'] })
    })
    await session.start()
    expect(session.snapshot().notes).toEqual([
      'Peer to peer: ICE failed\nBrowser: srflx 198.51.100.7:6000\nDesktop: srflx 203.0.113.9:4000\n' +
        'Pairs (sent/answered/received): srflx → srflx 203.0.113.9:4000 failed 9/0/2'
    ])
  })

  it('keeps the ICE-lite direct path when the desktop was issued no STUN', async () => {
    const { calls, fetchImpl } = relayFetch({ stun: false })
    const { createPeer } = peers(() => 'connected')
    const { session } = open({ fetch: fetchImpl, createPeer, grant: grant({ stunUrls: ['stun:stun-0.example.com'] }) })
    await session.start()
    expect(session.snapshot().path).toBe('direct')
    expect(calls.find((c) => c.url.endsWith('rtc/offer'))?.body).toEqual({ transport: 'direct' })
  })

  it('starts at TURN for a desktop without reachable UDP, and still tries direct when no TURN is issued', async () => {
    const { calls, fetchImpl } = relayFetch()
    const { createPeer } = peers((config) => (config.iceTransportPolicy === 'relay' ? 'connected' : 'failed'))
    const { session } = open({ fetch: fetchImpl, createPeer, grant: grant({ directMedia: false }) })
    await session.start()
    expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'turn', notes: [] })
    expect(calls.filter((c) => c.url.endsWith('rtc/offer')).map((c) => c.body)).toEqual([{ transport: 'turn' }])

    const noTurn = relayFetch()
    const { session: fallback } = open({
      fetch: noTurn.fetchImpl,
      createPeer: peers(() => 'failed').createPeer,
      grant: grant({ directMedia: false, iceServers: [] })
    })
    await fallback.start()
    expect(noTurn.calls.filter((c) => c.url.endsWith('rtc/offer')).map((c) => c.body)).toEqual([
      { transport: 'direct' }
    ])
  })

  it('falls back to screenshots over the relay without TURN', async () => {
    const { calls, fetchImpl } = relayFetch()
    const { createPeer } = peers(() => 'failed')
    const { session } = open({ fetch: fetchImpl, createPeer, grant: grant({ iceServers: [] }) })
    await session.start()
    expect(session.snapshot()).toMatchObject({
      path: 'screenshots',
      notes: ['Direct: ICE failed', 'TURN: not configured']
    })
    await vi.waitFor(() => expect(session.snapshot().frameUrl).toBeTruthy())
    expect(calls.some((c) => c.url.endsWith('/frame'))).toBe(true)
    // The screenshot fallback measures itself: frames fetched, their bytes, and how long one took.
    await vi.waitFor(() => expect(session.snapshot().stats?.fps).toBeGreaterThan(0), { timeout: 3000 })
    expect(session.snapshot().stats).toMatchObject({ kbps: expect.any(Number), latencyMs: expect.any(Number) })
  })

  it('takes control, sends input over the DataChannel in order, and renews the token on it', async () => {
    const { calls, fetchImpl } = relayFetch()
    const { created, createPeer } = peers(() => 'connected')
    const { session, grants } = open({ fetch: fetchImpl, createPeer })
    await session.start()
    await session.takeControl()
    expect(calls.find((c) => c.url.endsWith('/control'))?.body).toEqual({ action: 'take' })
    expect(session.snapshot().status?.inControl).toBe(true)
    await session.send({ type: 'click', x: 0.5, y: 0.5 })
    await session.send({ type: 'type', text: 'hi' })
    const sent = created[0]!.channel.sent.filter((d) => d !== 'ping').map((d) => JSON.parse(d) as object)
    expect(sent).toEqual([
      { seq: 1, input: { type: 'click', x: 0.5, y: 0.5 } },
      { seq: 2, input: { type: 'type', text: 'hi' } }
    ])
    grants.mockResolvedValueOnce(grant({ token: 'actk1.view.2' }))
    await (session as unknown as { renew: () => Promise<boolean> }).renew()
    expect(JSON.parse(created[0]!.channel.sent.filter((d) => d !== 'ping').at(-1)!)).toEqual({
      seq: 3,
      type: 'auth',
      token: 'actk1.view.2'
    })
    await session.release()
    expect(calls.at(-1)).toMatchObject({ body: { action: 'release' }, auth: 'Bearer actk1.view.2' })
  })

  it('ends the viewing when the desktop refuses the token and the CP will not renew it', async () => {
    const { fetchImpl } = relayFetch()
    const { created, createPeer } = peers(() => 'connected')
    const { session, grants } = open({ fetch: fetchImpl, createPeer })
    await session.start()
    // Revoked: the desktop dropped its key, so every call is 401, and the CP refuses a new token.
    ;(fetchImpl as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })
    )
    grants.mockRejectedValue(Object.assign(new Error('computer is revoked'), { status: 409 }))
    await expect(session.api('GET', 'status')).resolves.toMatchObject({ status: 401 })
    expect(session.snapshot()).toMatchObject({ phase: 'error', path: null, status: null, error: 'computer is revoked' })
    expect(created[0]!.closed).toBe(true)
    expect(grants).toHaveBeenCalledTimes(2)
  })

  it('asks the CP when no relay holds the desktop, and ends the viewing once it is offline', async () => {
    const { fetchImpl } = relayFetch()
    const { createPeer } = peers(() => 'connected')
    const { session, grants } = open({ fetch: fetchImpl, createPeer })
    await session.start()
    ;(fetchImpl as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      async () => new Response(JSON.stringify({ error: 'computer_not_attached' }), { status: 503 })
    )
    grants.mockRejectedValue(Object.assign(new Error('this computer is offline'), { status: 409 }))
    await expect(session.api('GET', 'status')).rejects.toThrow(/not connected to any relay/)
    expect(session.snapshot()).toMatchObject({ phase: 'error', error: 'this computer is offline' })
  })

  it('runs one recovery ladder when a live peer drops and its direct replacement fails', async () => {
    const { calls, fetchImpl } = relayFetch()
    let attempts = 0
    const { created, createPeer } = peers((config) =>
      config.iceTransportPolicy === 'relay' || attempts++ === 0 ? 'connected' : 'failed'
    )
    const { session } = open({ fetch: fetchImpl, createPeer })
    await session.start()
    expect(session.snapshot().path).toBe('direct')
    created[0]!.drop()
    await vi.waitFor(() => expect(session.snapshot().path).toBe('turn'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(calls.filter((c) => c.url.endsWith('rtc/offer')).map((c) => c.body)).toEqual([
      { transport: 'direct' },
      { transport: 'direct' },
      { transport: 'turn' }
    ])
    expect(created.map((c) => c.closed)).toEqual([true, true, false])
  })

  // agentconnect #4730: a session the desktop closed must not leave the viewer on a frozen picture.
  describe('when the desktop ends a live session', () => {
    afterEach(() => vi.useRealTimers())

    it('walks the ladder again when the desktop says it closed the session', async () => {
      const { fetchImpl } = relayFetch()
      const { created, createPeer } = peers(() => 'connected')
      const { session } = open({ fetch: fetchImpl, createPeer })
      await session.start()
      expect(session.snapshot().path).toBe('direct')
      created[0]!.channel.onmessage?.({ data: '{"type":"closed","reason":"token"}' } as MessageEvent)
      await vi.waitFor(() => expect(created).toHaveLength(2))
      expect(created[0]!.closed).toBe(true)
      await vi.waitFor(() => expect(session.snapshot()).toMatchObject({ phase: 'live', path: 'direct' }))
    })

    it('walks the ladder again when the desktop closes the DataChannel', async () => {
      const { fetchImpl } = relayFetch()
      const { created, createPeer } = peers(() => 'connected')
      const { session } = open({ fetch: fetchImpl, createPeer })
      await session.start()
      created[0]!.channel.close()
      await vi.waitFor(() => expect(created).toHaveLength(2))
      expect(created[0]!.closed).toBe(true)
    })

    it('replaces a live peer whose desktop stopped answering pings, while ICE still says connected', async () => {
      vi.useFakeTimers()
      const { fetchImpl } = relayFetch()
      const { created, createPeer } = peers(() => 'connected')
      const { session } = open({ fetch: fetchImpl, createPeer, now: () => Date.now() })
      const started = session.start()
      await vi.advanceTimersByTimeAsync(100)
      await started
      created[0]!.channel.autoPong = true
      await vi.advanceTimersByTimeAsync(20_000)
      expect(created).toHaveLength(1)
      created[0]!.channel.autoPong = false
      await vi.advanceTimersByTimeAsync(13_000)
      expect(created.length).toBeGreaterThanOrEqual(2)
      expect(created[0]!.closed).toBe(true)
    })

    it('replaces a live video peer whose stream stalled, as an older desktop that still answers pings leaves it', async () => {
      vi.useFakeTimers()
      const { fetchImpl } = relayFetch()
      // The stats never move: no byte has arrived since the first sample.
      const stalled = new Map<string, object>([
        ['V', { id: 'V', type: 'inbound-rtp', kind: 'video', bytesReceived: 5000, framesDecoded: 10 }]
      ])
      const { created, createPeer } = peers(() => 'connected', undefined, stalled)
      const { session } = open({ fetch: fetchImpl, createPeer, now: () => Date.now() })
      const started = session.start()
      await vi.advanceTimersByTimeAsync(100)
      await started
      created[0]!.channel.autoPong = true
      await vi.advanceTimersByTimeAsync(8_000)
      expect(created).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(created.length).toBeGreaterThanOrEqual(2)
      expect(created[0]!.closed).toBe(true)
    })
  })

  it('closes a peer that connects after the viewer was stopped mid-ladder, without pinging', async () => {
    const { fetchImpl } = relayFetch()
    let stop = () => undefined as void
    const { created, createPeer } = peers(
      () => 'connected',
      () => stop()
    )
    const { session } = open({ fetch: fetchImpl, createPeer })
    stop = () => session.stop()
    await session.start()
    expect(created).toHaveLength(1)
    expect(created[0]!.closed).toBe(true)
    expect(created[0]!.channel.readyState).toBe('closed')
    expect(session.snapshot()).toMatchObject({ phase: 'stopped', path: null })
    await new Promise((resolve) => setTimeout(resolve, 2100))
    expect(created[0]!.channel.sent).not.toContain('ping')
  })

  it('creates no peer when stopped while the offer is in flight', async () => {
    const { fetchImpl } = relayFetch()
    const { created, createPeer } = peers(() => 'connected')
    const { session } = open({
      fetch: (async (url: string, init: RequestInit) => {
        if (url.endsWith('rtc/offer')) session.stop()
        return fetchImpl(url, init)
      }) as typeof fetch,
      createPeer
    })
    await session.start()
    expect(created).toHaveLength(0)
    expect(session.snapshot().phase).toBe('stopped')
  })

  it('schedules renewal from the grant lifetime, not from a skewed browser clock', async () => {
    const { fetchImpl } = relayFetch()
    const { createPeer } = peers(() => 'connected')
    // The browser clock runs 10 minutes ahead, so `expiresAt` already looks past.
    const skewed = grant({ expiresAt: new Date(Date.now() - 480_000).toISOString() })
    const { session } = open({ fetch: fetchImpl, createPeer, grant: skewed })
    const timeouts = vi.spyOn(globalThis, 'setTimeout')
    ;(session as unknown as { grant: ComputerViewerGrantDto }).grant = skewed
    ;(session as unknown as { scheduleRenewal: () => void }).scheduleRenewal()
    expect(timeouts).toHaveBeenLastCalledWith(expect.any(Function), 60_000)
    timeouts.mockRestore()
  })

  it('reports an error when the grant is refused', async () => {
    const { fetchImpl } = relayFetch()
    const { createPeer } = peers(() => 'connected')
    const session = new ComputerViewerSession({
      computerId: ID,
      grant: async () => {
        throw new Error('only the computer’s allowed members can watch it')
      },
      onState: () => undefined,
      video: () => null,
      fetch: fetchImpl,
      createPeer
    })
    sessions.push(session)
    await session.start()
    expect(session.snapshot()).toMatchObject({
      phase: 'error',
      error: 'only the computer’s allowed members can watch it'
    })
  })
})

describe('mediaStats', () => {
  const reports = (bytes: number, frames: number, extra: Record<string, unknown> = {}) => [
    { id: 'v', type: 'inbound-rtp', kind: 'video', bytesReceived: bytes, framesDecoded: frames, ...extra },
    { id: 't', type: 'transport', selectedCandidatePairId: 'p' },
    { id: 'p', type: 'candidate-pair', currentRoundTripTime: 0.0414 }
  ]

  it('sets a baseline first, then reports rates over the time since the previous sample', () => {
    const first = mediaStats(reports(1_000, 10), null, 0)
    expect(first.stats).toEqual({ fps: null, kbps: null, latencyMs: 41 })
    const second = mediaStats(reports(301_000, 40), first.sample, 1000)
    expect(second.stats).toEqual({ fps: 30, kbps: 2400, latencyMs: 41 })
  })

  it('prefers the browser’s own frame rate, and waits out counters that restarted with a new stream', () => {
    const first = mediaStats(reports(500_000, 900), null, 0)
    expect(mediaStats(reports(1_000, 2, { framesPerSecond: 24 }), first.sample, 1000).stats).toEqual({
      fps: 24,
      kbps: null,
      latencyMs: 41
    })
    expect(mediaStats([], null, 0).stats).toEqual({ fps: null, kbps: null, latencyMs: null })
  })
})

describe('keyToInput', () => {
  const key = (over: Partial<KeyboardEvent>) =>
    ({ key: '', code: '', ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...over }) as KeyboardEvent
  it('types characters, sends chords, and maps a Mac Cmd to Ctrl on Linux', () => {
    expect(keyToInput(key({ key: 'a', code: 'KeyA' }), 'linux')).toEqual({ type: 'char', text: 'a' })
    expect(keyToInput(key({ key: 'Enter' }), 'linux')).toEqual({ type: 'key', keys: ['return'] })
    expect(keyToInput(key({ key: 'c', code: 'KeyC', metaKey: true }), 'linux')).toEqual({
      type: 'key',
      keys: ['ctrl', 'c']
    })
    expect(keyToInput(key({ key: 'c', code: 'KeyC', metaKey: true }), 'macos')).toEqual({
      type: 'key',
      keys: ['cmd', 'c']
    })
    expect(keyToInput(key({ key: 'Tab', shiftKey: true }), 'linux')).toEqual({ type: 'key', keys: ['shift', 'tab'] })
    expect(keyToInput(key({ key: 'Shift' }), 'linux')).toBeNull()
  })
})
