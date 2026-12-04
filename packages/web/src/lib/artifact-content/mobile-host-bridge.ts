// The host page's one input (mobile-artifacts.md §4.2): the channel object native injects into the main frame, never `message` events, an opener, the URL or storage.
import {
  MOBILE_HOST_CHANNEL,
  MOBILE_HOST_VERSION,
  readNativeMessage,
  type HostEvent,
  type HostEventBody,
  type HostOpen,
  type HostRequest,
  type NativeReply
} from './mobile-host-protocol'

/** UTF-16 units of one Android reply read at most; a 200-file manifest is far smaller. */
export const MAX_NATIVE_MESSAGE = 1024 * 1024
/** How long native has to answer a request. */
export const MOBILE_HOST_REPLY_MS = 30_000

/** Android's `addWebMessageListener` object: strings out, native's replies as `message` events on the object itself. */
interface AndroidChannel {
  postMessage(message: string): void
  addEventListener?(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener?(type: 'message', listener: (event: { data: unknown }) => void): void
  onmessage?: ((event: { data: unknown }) => void) | null
}

/** Apple's `WKScriptMessageHandlerWithReply`: objects out, each answered by the returned promise. */
interface AppleChannel {
  postMessage(message: unknown): Promise<unknown>
}

/** The raw bridge: requests resolve with native's decoded answer, events go unanswered. */
export interface MobileHostTransport {
  request(message: HostRequest): Promise<unknown>
  post(message: HostEvent): void
  close(): void
}

type ChannelWindow = Window & { webkit?: { messageHandlers?: Record<string, unknown> } }

/** A plain object native injected, not a DOM element or a frame's window reachable by the same name. */
function injected(value: unknown, win: Window): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  try {
    const Node = (win as Window & { Node?: unknown }).Node
    if (typeof Node === 'function' && value instanceof Node) return false
    if ((value as { window?: unknown }).window === value) return false
  } catch {
    return false
  }
  return typeof (value as { postMessage?: unknown }).postMessage === 'function'
}

/** The page's own top-level document, which no other page opened. */
function standalone(win: Window): boolean {
  try {
    return win.top === win.self && win.opener == null
  } catch {
    return false
  }
}

function androidTransport(channel: AndroidChannel, timeoutMs: number): MobileHostTransport {
  const waiting = new Map<string, (reply: unknown) => void>()
  const listener = (event: { data: unknown }) => {
    if (typeof event?.data !== 'string' || event.data.length > MAX_NATIVE_MESSAGE) return
    let decoded: unknown
    try {
      decoded = JSON.parse(event.data)
    } catch {
      return
    }
    const id = (decoded as { id?: unknown } | null)?.id
    if (typeof id !== 'string') return
    const resolve = waiting.get(id)
    if (!resolve) return
    waiting.delete(id)
    resolve(decoded)
  }
  if (typeof channel.addEventListener === 'function') channel.addEventListener('message', listener)
  else channel.onmessage = listener
  return {
    request: (message) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiting.delete(message.id)
          reject(new Error(`no answer to ${message.t}`))
        }, timeoutMs)
        waiting.set(message.id, (reply) => {
          clearTimeout(timer)
          resolve(reply)
        })
        channel.postMessage(JSON.stringify(message))
      }),
    post: (message) => channel.postMessage(JSON.stringify(message)),
    close: () => {
      if (typeof channel.removeEventListener === 'function') channel.removeEventListener('message', listener)
      else if (channel.onmessage === listener) channel.onmessage = null
      waiting.clear()
    }
  }
}

function appleTransport(channel: AppleChannel, timeoutMs: number): MobileHostTransport {
  return {
    request: (message) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer to ${message.t}`)), timeoutMs)
        Promise.resolve(channel.postMessage(message)).then(
          (reply) => {
            clearTimeout(timer)
            resolve(reply)
          },
          (error: unknown) => {
            clearTimeout(timer)
            reject(error instanceof Error ? error : new Error(String(error)))
          }
        )
      }),
    post: (message) => void Promise.resolve(channel.postMessage(message)).catch(() => undefined),
    close: () => undefined
  }
}

/** Native's channel in this top-level page, or null when none was injected (an ordinary browser, a popup, a frame). */
export function openMobileHostTransport(
  win: Window = window,
  timeoutMs = MOBILE_HOST_REPLY_MS
): MobileHostTransport | null {
  if (!standalone(win)) return null
  const android = (win as unknown as Record<string, unknown>)[MOBILE_HOST_CHANNEL]
  if (injected(android, win)) return androidTransport(android as unknown as AndroidChannel, timeoutMs)
  const apple = (win as ChannelWindow).webkit?.messageHandlers?.[MOBILE_HOST_CHANNEL]
  if (injected(apple, win)) return appleTransport(apple as unknown as AppleChannel, timeoutMs)
  return null
}

/** Native answered in a contract version this page does not speak. */
export class MobileHostVersionError extends Error {
  constructor() {
    super('the app speaks another bridge version')
    this.name = 'MobileHostVersionError'
  }
}

/** Native refused a request, with its code. */
export class MobileHostRefusal extends Error {
  constructor(readonly code: string) {
    super(`the app refused: ${code}`)
    this.name = 'MobileHostRefusal'
  }
}

export interface MobileHostClient {
  /** The revision native opens; rejects on a refusal, a malformed answer or none in time. */
  hello(): Promise<HostOpen>
  /** A signed GET for one manifest path, the body's `fileUrl`. */
  sign(path: string): Promise<{ url: string }>
  /** Tell native something; nothing is sent once the client has stopped. */
  report(event: HostEventBody): void
  close(): void
}

/** The v1 protocol over one transport; an answer in another version stops it for good and calls `onVersion`. */
export function createMobileHostClient(transport: MobileHostTransport, onVersion: () => void): MobileHostClient {
  let next = 0
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    transport.close()
  }

  async function ask(message: HostRequest): Promise<NativeReply> {
    if (stopped) throw new Error('the bridge is closed')
    const read = readNativeMessage(await transport.request(message))
    if (read?.kind === 'version') {
      stop()
      onVersion()
      throw new MobileHostVersionError()
    }
    if (!read || read.reply.id !== message.id) throw new Error(`malformed answer to ${message.t}`)
    if (read.reply.t === 'error') throw new MobileHostRefusal(read.reply.code)
    return read.reply
  }

  return {
    async hello() {
      const reply = await ask({ v: MOBILE_HOST_VERSION, id: `h${++next}`, t: 'hello' })
      if (reply.t !== 'open') throw new Error('malformed answer to hello')
      return reply
    },
    async sign(path) {
      const reply = await ask({ v: MOBILE_HOST_VERSION, id: `s${++next}`, t: 'sign', path })
      if (reply.t !== 'signed') throw new Error('malformed answer to sign')
      return { url: reply.url }
    },
    report(event) {
      if (!stopped) transport.post({ v: MOBILE_HOST_VERSION, ...event })
    },
    close: stop
  }
}
