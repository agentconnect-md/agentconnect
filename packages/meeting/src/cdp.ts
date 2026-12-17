import { StringDecoder } from 'node:string_decoder'

// A minimal DevTools protocol client over Node's global WebSocket or Chrome's debugging pipe: commands, events and flat target sessions.

export class CdpError extends Error {
  override name = 'CdpError'
}

type Listener = (params: Record<string, unknown>, sessionId: string | undefined) => void

const COMMAND_TIMEOUT_MS = 15_000

/** One DevTools message channel: text out, text in, and its end. */
interface Wire {
  send(text: string): void
  close(): void
}

interface WireEvents {
  message(text: string): void
  end(): void
}

/** One browser-level DevTools connection; page commands go to a flat session id. */
export class CdpConnection {
  private readonly pending = new Map<number, { accept: (value: unknown) => void; reject: (error: Error) => void }>()
  private readonly listeners = new Map<string, Set<Listener>>()
  private readonly closeListeners = new Set<() => void>()
  private sequence = 0
  private ended = false

  private readonly wire: Wire

  private constructor(open: (events: WireEvents) => Wire) {
    this.wire = open({ message: (text) => this.receive(text), end: () => this.end() })
  }

  /** Talks over `--remote-debugging-pipe`: Chrome reads commands on its fd 3 and writes replies on its fd 4, each ended by a NUL. */
  static overPipe(toChrome: NodeJS.WritableStream, fromChrome: NodeJS.ReadableStream): CdpConnection {
    return new CdpConnection((events) => {
      let buffered = ''
      // A chunk can end inside a UTF-8 character; the decoder holds its first bytes until the rest arrive.
      const decoder = new StringDecoder('utf8')
      fromChrome.on('data', (chunk: Buffer | string) => {
        buffered += typeof chunk === 'string' ? chunk : decoder.write(chunk)
        let end: number
        while ((end = buffered.indexOf('\0')) >= 0) {
          const text = buffered.slice(0, end)
          buffered = buffered.slice(end + 1)
          events.message(text)
        }
      })
      fromChrome.on('end', () => events.end())
      fromChrome.on('error', () => events.end())
      toChrome.on('error', () => events.end())
      return {
        send: (text) => void toChrome.write(`${text}\0`),
        close: () => {
          toChrome.end()
          events.end()
        }
      }
    })
  }

  /** Opens the browser's DevTools socket, e.g. `ws://127.0.0.1:<port>/devtools/browser/<id>`. */
  static connect(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      const timer = setTimeout(() => {
        socket.close()
        reject(new CdpError('DevTools did not answer in time'))
      }, timeoutMs)
      socket.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve(
            new CdpConnection((events) => {
              socket.addEventListener('message', (message) => {
                if (typeof message.data === 'string') events.message(message.data)
              })
              socket.addEventListener('close', () => events.end())
              socket.addEventListener('error', () => events.end())
              return {
                send: (text) => socket.send(text),
                close: () => {
                  if (socket.readyState < WebSocket.CLOSING) socket.close()
                }
              }
            })
          )
        },
        { once: true }
      )
      socket.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new CdpError('DevTools connection failed'))
        },
        { once: true }
      )
    })
  }

  get closed(): boolean {
    return this.ended
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = COMMAND_TIMEOUT_MS
  ): Promise<T> {
    if (this.ended) throw new CdpError('DevTools connection closed')
    const id = ++this.sequence
    let timer: NodeJS.Timeout | undefined
    try {
      return await new Promise<T>((resolve, reject) => {
        this.pending.set(id, { accept: (value) => resolve(value as T), reject })
        timer = setTimeout(() => reject(new CdpError(`${method} timed out`)), timeoutMs)
        this.wire.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      })
    } finally {
      clearTimeout(timer)
      this.pending.delete(id)
    }
  }

  /** Subscribes to an event; returns the unsubscribe function. */
  on(method: string, listener: Listener): () => void {
    let set = this.listeners.get(method)
    if (!set) this.listeners.set(method, (set = new Set()))
    set.add(listener)
    return () => set.delete(listener)
  }

  onClose(listener: () => void): void {
    if (this.ended) listener()
    else this.closeListeners.add(listener)
  }

  close(): void {
    if (!this.ended) this.wire.close()
    this.end()
  }

  private receive(data: string): void {
    let message: {
      id?: number
      result?: unknown
      error?: { message?: string }
      method?: string
      params?: unknown
      sessionId?: string
    }
    try {
      message = JSON.parse(data)
    } catch {
      return
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id)
      if (message.error) pending?.reject(new CdpError(message.error.message ?? 'DevTools command failed'))
      else pending?.accept(message.result ?? {})
      return
    }
    if (typeof message.method !== 'string') return
    const params = (message.params ?? {}) as Record<string, unknown>
    for (const listener of this.listeners.get(message.method) ?? []) listener(params, message.sessionId)
  }

  private end(): void {
    if (this.ended) return
    this.ended = true
    for (const pending of this.pending.values()) pending.reject(new CdpError('DevTools connection closed'))
    this.pending.clear()
    for (const listener of this.closeListeners) listener()
    this.closeListeners.clear()
  }
}
