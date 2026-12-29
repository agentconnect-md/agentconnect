// @vitest-environment happy-dom
//
// A dictated clip over the webchat socket (webchat-voice-input.md §6.3): the answer rides a turn id no stream cursor holds, and a call that gets none still ends.
import { VoiceInput, type VoiceRecorder } from '@/lib/use-voice-input'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VOICE_CALL_TIMEOUT_MS, type VoiceOutcome } from '@/lib/webchat-voice'

vi.mock('@/lib/data-context', () => ({
  useConsoleData: () => ({
    agents: [],
    daemons: [],
    allSessions: [],
    getAgent: () => undefined,
    refreshSessions: vi.fn()
  })
}))
vi.mock('@/lib/org-context', () => ({ useOrgs: () => ({ activeOrg: { id: 'org1', slug: 'acme' } }) }))
vi.mock('@/lib/api', () => ({
  ApiError: class ApiError extends Error {},
  fetchSessionMessages: vi.fn(async () => ({ messages: [] })),
  mintWebchatConversation: vi.fn(async () => ({ conversationId: 'c1' })),
  webchatSocketUrl: () => 'wss://relay.test/ws',
  webchatWsUrl: vi.fn(async () => 'wss://relay.test/ws'),
  webchatSessionWsUrl: vi.fn(async () => 'wss://relay.test/session')
}))

const { PlaygroundProvider, usePlayground } = await import('./PlaygroundProvider')

class VoiceSocket {
  static CONNECTING = 0
  static OPEN = 1
  static instances: VoiceSocket[] = []
  readyState = 0
  send = vi.fn()
  close = vi.fn()
  addEventListener = vi.fn()
  removeEventListener = vi.fn()
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: () => void
  onerror?: () => void
  constructor() {
    VoiceSocket.instances.push(this)
  }
}

let pg: ReturnType<typeof usePlayground>
function Probe() {
  pg = usePlayground()
  return null
}

let host: HTMLDivElement
let root: Root
const CLIP = { mimeType: 'audio/webm' as const, data: 'AAAA' }

beforeEach(() => {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
  VoiceSocket.instances = []
  Reflect.set(globalThis, 'WebSocket', VoiceSocket)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  act(() =>
    root.render(
      <PlaygroundProvider>
        <Probe />
      </PlaygroundProvider>
    )
  )
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.clearAllMocks()
})

/** A conversation whose socket is ready and whose one turn has ended, so no lane's cursor is open. */
async function openConversation(): Promise<VoiceSocket> {
  await act(async () => {
    pg.pgSend('s1', 'agent-1', 'hello', 'c1')
  })
  const socket = VoiceSocket.instances[0]!
  await act(async () => {
    socket.readyState = 1
    socket.onopen?.()
    socket.onmessage?.({ data: JSON.stringify({ type: 'ready', features: ['webchat-voice-v1'] }) })
  })
  const turn = JSON.parse(String(socket.send.mock.calls.at(-1)?.[0])) as { turnId: string }
  await act(async () => {
    socket.onmessage?.({ data: JSON.stringify({ type: 'done', done: { turnId: turn.turnId, agentId: 'agent-1' } }) })
  })
  return socket
}

async function dictate(): Promise<{ settled: () => VoiceOutcome | undefined; callId: string; socket: VoiceSocket }> {
  const socket = await openConversation()
  let outcome: VoiceOutcome | undefined
  await act(async () => {
    void pg.pgTranscribe('s1', CLIP).then((result) => {
      outcome = result
    })
  })
  const frame = socket.send.mock.calls
    .map((call) => JSON.parse(String(call[0])) as { type?: string; callId?: string; audio?: unknown })
    .find((sent) => sent.type === 'transcribe')
  expect(frame?.audio).toEqual(CLIP)
  return { settled: () => outcome, callId: frame!.callId!, socket }
}

const answer = (socket: VoiceSocket, callId: string, outcome: unknown) =>
  act(async () => {
    socket.onmessage?.({
      data: JSON.stringify({
        type: 'output',
        output: { turnId: callId, index: 0, event: { kind: 'transcribe_result', callId, outcome } }
      })
    })
  })

describe('pgTranscribe on the webchat socket', () => {
  it('resolves from the answer that arrives with no stream cursor, and leaves no transcript row', async () => {
    const call = await dictate()
    expect(call.callId).toMatch(/^[0-9a-f-]{36}$/)
    const before = pg.getLiveSteps('s1').length
    await answer(call.socket, call.callId, { ok: true, text: 'ship it on Friday' })
    expect(call.settled()).toEqual({ ok: true, text: 'ship it on Friday' })
    expect(pg.getLiveSteps('s1')).toHaveLength(before)
    expect(pg.isPgBusy('s1')).toBe(false)
  })

  it('reads a reason this console does not know as failed', async () => {
    const call = await dictate()
    await answer(call.socket, call.callId, { ok: false, reason: 'a-later-reason' })
    expect(call.settled()).toEqual({ ok: false, reason: 'failed' })
  })

  it('passes a known reason through', async () => {
    const call = await dictate()
    await answer(call.socket, call.callId, { ok: false, reason: 'limited' })
    expect(call.settled()).toEqual({ ok: false, reason: 'limited' })
  })

  it('drops an answer for a call this browser did not make', async () => {
    const call = await dictate()
    await answer(call.socket, '00000000-0000-4000-8000-000000000000', { ok: true, text: 'someone else' })
    expect(call.settled()).toBeUndefined()
    await answer(call.socket, call.callId, { ok: true, text: 'mine' })
    expect(call.settled()).toEqual({ ok: true, text: 'mine' })
  })

  it('resolves as failed when the socket closes under the call', async () => {
    const call = await dictate()
    await act(async () => {
      call.socket.onclose?.()
    })
    expect(call.settled()).toEqual({ ok: false, reason: 'failed' })
    // The answer that comes after is for nobody.
    await answer(call.socket, call.callId, { ok: true, text: 'late' })
    expect(call.settled()).toEqual({ ok: false, reason: 'failed' })
  })

  it('resolves as failed at the backstop when no answer comes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const call = await dictate()
    await act(async () => {
      vi.advanceTimersByTime(VOICE_CALL_TIMEOUT_MS - 1)
    })
    expect(call.settled()).toBeUndefined()
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    expect(call.settled()).toEqual({ ok: false, reason: 'failed' })
  })

  it('opens no socket: a conversation that is not connected answers failed at once', async () => {
    let outcome: VoiceOutcome | undefined
    await act(async () => {
      outcome = await pg.pgTranscribe('never-opened', CLIP)
    })
    expect(outcome).toEqual({ ok: false, reason: 'failed' })
    expect(VoiceSocket.instances).toHaveLength(0)
  })
})

describe('voice during socket replacement', () => {
  async function reconnect() {
    const old = await openConversation()
    await act(async () => {
      old.readyState = 3
      old.onclose?.()
    })
    await act(async () => {
      pg.pgAttach('s1', 'agent-1', 'c1', null)
    })
    const current = VoiceSocket.instances.at(-1)!
    expect(current).not.toBe(old)
    return current
  }
  const ready = (socket: VoiceSocket) =>
    act(async () => {
      socket.readyState = 1
      socket.onopen?.()
      socket.onmessage?.({ data: JSON.stringify({ type: 'ready', features: ['webchat-voice-v1'] }) })
    })
  const clips = (socket: VoiceSocket) =>
    socket.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as { type: string; callId: string })
      .filter((frame) => frame.type === 'transcribe')

  it('withdraws the voice capability on idle disconnect', async () => {
    const s = await openConversation()
    expect(pg.isPgBusy('s1')).toBe(false)
    expect(pg.getPgRelayFeatures('s1')).toContain('webchat-voice-v1')
    await act(async () => {
      s.readyState = 3
      s.onclose?.()
    })
    expect(pg.getPgRelayFeatures('s1') ?? []).not.toContain('webchat-voice-v1')
  })

  it('does not fail a new call on a delayed close from the previous socket', async () => {
    const old = await openConversation()
    old.readyState = 2
    await act(async () => {
      pg.pgAttach('s1', 'agent-1', 'c1', null)
    })
    const current = VoiceSocket.instances.at(-1)!
    expect(current).not.toBe(old)
    await ready(current)
    const result = pg.pgTranscribe('s1', CLIP)
    await act(async () => {})
    expect(clips(current)).toHaveLength(1)
    await act(async () => {
      old.onclose?.()
    })
    await answer(current, clips(current)[0]!.callId, { ok: true, text: 'fresh' })
    expect(await result).toEqual({ ok: true, text: 'fresh' })
  })

  it('keeps a clip already on the wire waiting for its answer when its audio is discarded', async () => {
    const s = await openConversation()
    const given = new AbortController()
    const result = pg.pgTranscribe('s1', CLIP, given.signal)
    await act(async () => {})
    expect(clips(s)).toHaveLength(1)
    let settled = false
    void result.then(() => (settled = true))
    given.abort()
    await act(async () => {})
    // The relay and the daemon are still busy with it, so the next clip must not start yet.
    expect(settled).toBe(false)
    await answer(s, clips(s)[0]!.callId, { ok: true, text: 'late' })
    expect(await result).toEqual({ ok: true, text: 'late' })
  })

  it('never sends a timed-out clip after reconnect', async () => {
    const current = await reconnect()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = pg.pgTranscribe('s1', CLIP)
    vi.advanceTimersByTime(VOICE_CALL_TIMEOUT_MS)
    expect(await result).toEqual({ ok: false, reason: 'failed' })
    expect(clips(current)).toHaveLength(0)
    await ready(current)
    expect(clips(current)).toHaveLength(0)
  })

  it('discards audio cancelled before the replacement socket is ready', async () => {
    const current = await reconnect()
    const recorder: VoiceRecorder = {
      mimeType: 'audio/webm',
      ondataavailable: null,
      onstop: null,
      start() {},
      stop() {
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) })
        this.onstop?.()
      }
    }
    const voice = new VoiceInput({
      flight: { current: Promise.resolve() },
      getStream: async () => ({ getTracks: () => [] }),
      recorder: () => recorder,
      meter: () => ({
        attach() {},
        level() {
          return 1
        },
        close() {}
      }),
      hidden: () => false,
      onHidden: () => () => {},
      noticeSeen: () => true,
      markNoticeSeen() {}
    })
    const transcribe = vi.fn((clip: Parameters<typeof pg.pgTranscribe>[1], signal: AbortSignal) =>
      pg.pgTranscribe('s1', clip, signal)
    )
    voice.bind({ transcribe, insert: vi.fn() })
    voice.start()
    await new Promise((resolve) => setTimeout(resolve, 80))
    voice.stop()
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1))
    expect(clips(current)).toHaveLength(0)
    voice.cancel()
    await ready(current)
    expect(clips(current)).toHaveLength(0)
  })
})
