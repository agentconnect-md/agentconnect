import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createMobileHostClient,
  MAX_NATIVE_MESSAGE,
  MobileHostRefusal,
  MobileHostVersionError,
  openMobileHostTransport,
  type MobileHostTransport
} from './mobile-host-bridge'

const ID = '0b6d1d55-5f43-4c8e-9a51-2f0a8f5b1c3d'
const OPEN = {
  t: 'open',
  artifactId: ID,
  title: 'Report',
  revision: {
    number: 1,
    manifest: { entry: 'a.md', files: [{ path: 'a.md', bytes: 1, mediaType: 'text/markdown', sha256: 'a'.repeat(64) }] }
  },
  formFactor: 'desktop',
  lang: 'en',
  theme: 'light'
}

class FakeNode {}

/** A window-like object: top level, not opened, with whatever channel objects a test injects. */
function fakeWindow(extra: Record<string, unknown> = {}): Window {
  const win: Record<string, unknown> = { opener: null, Node: FakeNode, ...extra }
  win.top = win
  win.self = win
  return win as unknown as Window
}

/** Android's injected object: strings out, replies dispatched to its listeners. */
function androidChannel() {
  const listeners = new Set<(event: { data: unknown }) => void>()
  return {
    sent: [] as string[],
    postMessage(message: string) {
      this.sent.push(message)
    },
    addEventListener: (_type: string, listener: (event: { data: unknown }) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: { data: unknown }) => void) => listeners.delete(listener),
    reply: (data: unknown) => listeners.forEach((listener) => listener({ data })),
    listeners
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('openMobileHostTransport', () => {
  it('finds nothing in an ordinary browser', () => {
    expect(openMobileHostTransport(fakeWindow())).toBeNull()
    expect(openMobileHostTransport(fakeWindow({ webkit: { messageHandlers: {} } }))).toBeNull()
  })

  it('refuses a framed page and one another page opened', () => {
    const framed = fakeWindow({ acArtifactHost: androidChannel() })
    ;(framed as unknown as Record<string, unknown>).top = {}
    expect(openMobileHostTransport(framed)).toBeNull()
    const opened = fakeWindow({ acArtifactHost: androidChannel(), opener: {} })
    expect(openMobileHostTransport(opened)).toBeNull()
  })

  it('refuses an element or a frame window reachable by the channel name', () => {
    const element = Object.assign(new FakeNode(), { postMessage: () => undefined })
    expect(openMobileHostTransport(fakeWindow({ acArtifactHost: element }))).toBeNull()
    const frame: Record<string, unknown> = { postMessage: () => undefined }
    frame.window = frame
    expect(openMobileHostTransport(fakeWindow({ acArtifactHost: frame }))).toBeNull()
    expect(openMobileHostTransport(fakeWindow({ acArtifactHost: { postMessage: 'x' } }))).toBeNull()
  })

  it('speaks JSON strings to Android and matches replies by id', async () => {
    const channel = androidChannel()
    const transport = openMobileHostTransport(fakeWindow({ acArtifactHost: channel }))!
    const answer = transport.request({ v: 1, id: 'h1', t: 'hello' })
    expect(channel.sent).toEqual(['{"v":1,"id":"h1","t":"hello"}'])
    channel.reply('not json')
    channel.reply({ v: 1, id: 'h1' })
    channel.reply(JSON.stringify({ v: 1, id: 'other' }))
    channel.reply(`{"v":1,"id":"h1","pad":"${'x'.repeat(MAX_NATIVE_MESSAGE)}"}`)
    channel.reply(JSON.stringify({ v: 1, id: 'h1', t: 'open' }))
    await expect(answer).resolves.toEqual({ v: 1, id: 'h1', t: 'open' })
    transport.post({ v: 1, t: 'rendered' })
    expect(channel.sent.at(-1)).toBe('{"v":1,"t":"rendered"}')
    transport.close()
    expect(channel.listeners.size).toBe(0)
  })

  it('falls back to onmessage on Android, and gives up on a request nobody answers', async () => {
    const channel: { postMessage: (m: string) => void; onmessage?: unknown } = { postMessage: vi.fn() }
    const transport = openMobileHostTransport(fakeWindow({ acArtifactHost: channel }), 1000)!
    expect(typeof channel.onmessage).toBe('function')
    const answer = transport.request({ v: 1, id: 's1', t: 'sign', path: 'a.md' })
    vi.advanceTimersByTime(1000)
    await expect(answer).rejects.toThrow('no answer to sign')
    transport.close()
    expect(channel.onmessage).toBeNull()
  })

  it('passes objects to Apple and takes the promise as the reply', async () => {
    const postMessage = vi.fn(async (message: { id?: string }) => (message.id ? { v: 1, id: message.id } : null))
    const transport = openMobileHostTransport(
      fakeWindow({ webkit: { messageHandlers: { acArtifactHost: { postMessage } } } })
    )!
    await expect(transport.request({ v: 1, id: 'h1', t: 'hello' })).resolves.toEqual({ v: 1, id: 'h1' })
    expect(postMessage).toHaveBeenCalledWith({ v: 1, id: 'h1', t: 'hello' })
    transport.post({ v: 1, t: 'path', path: '/b.html' })
    expect(postMessage).toHaveBeenLastCalledWith({ v: 1, t: 'path', path: '/b.html' })
  })
})

describe('createMobileHostClient', () => {
  function scripted(answer: (message: { id: string; t: string }) => unknown) {
    const posted: unknown[] = []
    const transport: MobileHostTransport = {
      request: async (message) => answer(message),
      post: (message) => void posted.push(message),
      close: vi.fn()
    }
    return { transport, posted }
  }

  it('opens the revision native names and signs paths through it', async () => {
    const { transport } = scripted((m) =>
      m.t === 'hello'
        ? { v: 1, id: m.id, ...OPEN }
        : { v: 1, id: m.id, t: 'signed', url: 'https://store.example.test/a' }
    )
    const client = createMobileHostClient(transport, vi.fn())
    await expect(client.hello()).resolves.toMatchObject({
      t: 'open',
      artifactId: ID,
      formFactor: 'desktop',
      path: null
    })
    await expect(client.sign('a.md')).resolves.toEqual({ url: 'https://store.example.test/a' })
  })

  it('turns a refusal into an error with its code, and rejects a reply to another request', async () => {
    const refusing = createMobileHostClient(
      scripted((m) => ({ v: 1, id: m.id, t: 'error', code: 'NOT_IN_MANIFEST' })).transport,
      vi.fn()
    )
    await expect(refusing.sign('x')).rejects.toBeInstanceOf(MobileHostRefusal)
    const crossed = createMobileHostClient(scripted(() => ({ v: 1, id: 'nope', ...OPEN })).transport, vi.fn())
    await expect(crossed.hello()).rejects.toThrow('malformed')
    const wrongKind = createMobileHostClient(
      scripted((m) => ({ v: 1, id: m.id, t: 'signed', url: 'https://store.example.test/a' })).transport,
      vi.fn()
    )
    await expect(wrongKind.hello()).rejects.toThrow('malformed')
  })

  it('stops for good on another contract version and sends nothing more', async () => {
    const { transport, posted } = scripted((m) => ({ v: 2, id: m.id, t: 'open' }))
    const onVersion = vi.fn()
    const client = createMobileHostClient(transport, onVersion)
    await expect(client.hello()).rejects.toBeInstanceOf(MobileHostVersionError)
    expect(onVersion).toHaveBeenCalledTimes(1)
    expect(transport.close).toHaveBeenCalled()
    client.report({ t: 'rendered' })
    await expect(client.sign('a.md')).rejects.toThrow('closed')
    expect(posted).toEqual([])
  })

  it('stamps every event with the version', () => {
    const { transport, posted } = scripted(() => null)
    const client = createMobileHostClient(transport, vi.fn())
    client.report({ t: 'viewer', state: 'ready' })
    client.report({ t: 'fallback', reason: 'no-service-worker' })
    expect(posted).toEqual([
      { v: 1, t: 'viewer', state: 'ready' },
      { v: 1, t: 'fallback', reason: 'no-service-worker' }
    ])
  })
})
