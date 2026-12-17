// A stand-in for meeting-api's runner endpoint with the hub's rules: an ack per stored frame, n = ack + 1 only, 4422 on a gap or a failure.
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, type WebSocket } from 'ws'

export interface Received {
  conn: number
  kind: 'text' | 'binary'
  frame?: Record<string, unknown>
  bytes?: Buffer
}

export class FakeService {
  readonly received: Received[] = []
  readonly stored: Record<string, unknown>[] = []
  readonly headers: IncomingMessage['headers'][] = []
  ack = 0
  // Close each hello with this code instead of answering it, while set.
  refuseHello: number | undefined
  // Close with 4422 instead of storing the frame numbered this, once.
  failAt: number | undefined
  // Store frames but send no acknowledgement.
  quiet = false
  connections = 0
  private readonly http: Server
  private readonly wss: WebSocketServer
  private sockets: WebSocket[] = []
  private waiters: (() => void)[] = []

  private constructor() {
    this.http = createServer()
    this.wss = new WebSocketServer({ server: this.http, path: '/v1/runner/ws' })
    this.wss.on('connection', (ws, req) => this.attach(ws, req))
  }

  static async start(): Promise<FakeService> {
    const service = new FakeService()
    await new Promise<void>((resolve) => service.http.listen(0, '127.0.0.1', resolve))
    return service
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.http.address() as AddressInfo).port}/v1/runner/ws`
  }

  get current(): WebSocket | undefined {
    return this.sockets.at(-1)
  }

  send(frame: Record<string, unknown>): void {
    this.current?.send(JSON.stringify(frame))
  }

  /** Drops every connection as a crashed replica would. */
  drop(code = 1012): void {
    for (const ws of this.sockets) ws.close(code, 'gone')
  }

  async until(check: () => boolean, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms
    while (!check()) {
      if (Date.now() > deadline) throw new Error('condition never held')
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
        setTimeout(resolve, 20)
      })
    }
  }

  frames(type?: string): Record<string, unknown>[] {
    return this.received.filter((r) => r.kind === 'text' && (!type || r.frame!.type === type)).map((r) => r.frame!)
  }

  async close(): Promise<void> {
    for (const ws of this.sockets) ws.terminate()
    this.wss.close()
    await new Promise<void>((resolve) => this.http.close(() => resolve()))
  }

  private attach(ws: WebSocket, req: IncomingMessage): void {
    const conn = ++this.connections
    this.headers.push(req.headers)
    this.sockets.push(ws)
    let audio: Record<string, unknown> | undefined
    let broken = false
    const wake = () => {
      for (const w of this.waiters.splice(0)) w()
    }
    ws.on('message', (data, isBinary) => {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
      if (broken) return
      if (isBinary) {
        this.received.push({ conn, kind: 'binary', bytes })
        const header = audio
        audio = undefined
        if (!header || header.bytes !== bytes.length) return this.replay(ws, () => (broken = true))
        this.numbered(ws, { ...header, data: bytes.toString() }, () => (broken = true))
        wake()
        return
      }
      const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
      this.received.push({ conn, kind: 'text', frame })
      if (audio) return this.replay(ws, () => (broken = true))
      if (frame.type === 'runner/hello') {
        if (this.refuseHello !== undefined) ws.close(this.refuseHello, 'refused')
        else ws.send(JSON.stringify({ type: 'runner/ack', n: this.ack }))
      } else if (frame.type === 'slot/audio') audio = frame
      else if (frame.type !== 'runner/heartbeat') this.numbered(ws, frame, () => (broken = true))
      wake()
    })
    ws.on('close', wake)
  }

  private numbered(ws: WebSocket, frame: Record<string, unknown>, broke: () => void): void {
    const n = frame.n as number
    if (n <= this.ack) {
      ws.send(JSON.stringify({ type: 'runner/ack', n: this.ack }))
      return
    }
    if (n !== this.ack + 1 || this.failAt === n) {
      if (this.failAt === n) this.failAt = undefined
      return this.replay(ws, broke)
    }
    this.ack = n
    this.stored.push(frame)
    if (!this.quiet) ws.send(JSON.stringify({ type: 'runner/ack', n }))
  }

  private replay(ws: WebSocket, broke: () => void): void {
    broke()
    ws.close(4422, 'replay')
  }
}
