// A meeting's files on their way to the service (google-meeting-service.md §7.1, §9.4): one file's bytes as numbered parts, then `complete`.
import type { FileHandle } from 'node:fs/promises'
import { Backoff, systemClock, type Clock } from '@agentconnect.md/connection'

/** A part is cut once this many bytes are held. */
export const PART_BYTES = 1024 * 1024
/** A part is cut at least this often while bytes arrive. */
export const PART_MS = 30_000
const REQUEST_TIMEOUT_MS = 60_000
/** A 403 is retried this long: the service answers one when its TokenReview call fails, which an API outage causes (§9.1). */
export const FORBIDDEN_RETRY_MS = 30 * 60_000

export interface UploadOptions {
  origin: string
  attemptId: string
  token: () => string
  fetch?: typeof fetch
  clock?: Clock
  backoff?: () => Backoff
  partBytes?: number
  partMs?: number
  log?: (event: string, fields?: Record<string, unknown>) => void
}

class Refused extends Error {
  override name = 'Refused'
}

/** Requests about one file of an attempt, each retried until stored; a refusal the service will not change is remembered. */
class FileRequests {
  refused = false
  readonly clock: Clock
  readonly base: string

  constructor(
    private readonly options: UploadOptions,
    kind: string
  ) {
    this.clock = options.clock ?? systemClock
    this.base = `${options.origin}/v1/runner/attempts/${encodeURIComponent(options.attemptId)}/files/${kind}`
  }

  put(n: number, body: Buffer): Promise<boolean> {
    return this.request('PUT', `${this.base}/parts/${n}`, body, 'application/octet-stream')
  }

  complete(body: Record<string, unknown>): Promise<boolean> {
    return this.request('POST', `${this.base}/complete`, JSON.stringify(body), 'application/json')
  }

  // Retries a transient failure until it is stored; resolves false on a refusal that will not change.
  private async request(method: string, url: string, body: Buffer | string, type: string): Promise<boolean> {
    const backoff = this.options.backoff?.() ?? new Backoff({ baseMs: 1000, capMs: 30_000 })
    let forbiddenSince: number | undefined
    for (;;) {
      try {
        const response = await (this.options.fetch ?? fetch)(url, {
          method,
          headers: { authorization: `Bearer ${this.options.token()}`, 'content-type': type },
          body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        })
        await response.arrayBuffer().catch(() => undefined)
        if (response.ok) return true
        const status = response.status
        const final =
          status >= 400 &&
          status < 500 &&
          status !== 408 &&
          status !== 429 &&
          (status !== 403 || this.clock.now() - (forbiddenSince ??= this.clock.now()) >= FORBIDDEN_RETRY_MS)
        throw final ? new Refused(String(status)) : new Error(String(status))
      } catch (error) {
        if (error instanceof Refused) {
          this.refused = true
          this.log('upload-refused', { method, status: error.message })
          return false
        }
        const delay = backoff.next()
        this.log('upload-retry', { method, error: error instanceof Error ? error.message : String(error), delay })
        await new Promise<void>((resolve) => this.clock.setTimeout(resolve, delay))
      }
    }
  }

  private log(event: string, fields: Record<string, unknown>): void {
    try {
      this.options.log?.(event, { attempt: this.options.attemptId, ...fields })
    } catch {
      // Logging never breaks an upload.
    }
  }
}

/** One file's parts, sent in order and each retried until stored; a refusal the service will not change stops the file. */
export class FileUpload {
  private held: Buffer[] = []
  private heldBytes = 0
  private cutAt: number
  private parts = 0
  private queue: Promise<void> = Promise.resolve()
  private finishing: Promise<boolean> | undefined
  /** Whether anything is sent yet. */
  begun = false
  private readonly requests: FileRequests
  private readonly clock: Clock

  constructor(private readonly options: UploadOptions) {
    this.requests = new FileRequests(options, 'audio')
    this.clock = this.requests.clock
    this.cutAt = this.clock.now()
  }

  /** How many parts have been cut so far. */
  get count(): number {
    return this.parts
  }

  /** Resolves once every part cut so far is stored or refused. */
  settled(): Promise<void> {
    return this.queue
  }

  /** Something of the call is recorded: what was held so far is sent, and all that follows (§7.5). */
  begin(): void {
    if (this.begun) return
    this.begun = true
    this.cut()
  }

  /** Appends the file's next bytes; a part is cut by size or time, and none before `begin`. */
  write(data: Buffer): void {
    if (this.finishing || data.length === 0) return
    this.held.push(data)
    this.heldBytes += data.length
    if (!this.begun) return
    if (this.heldBytes >= (this.options.partBytes ?? PART_BYTES)) this.cut()
    else if (this.clock.now() - this.cutAt >= (this.options.partMs ?? PART_MS)) this.cut()
  }

  /** Sends what is held as the last part, then `complete`; resolves true once the service has every part, or where nothing was recorded. */
  finish(): Promise<boolean> {
    this.finishing ??= (async () => {
      if (this.begun) this.cut()
      await this.queue
      if (this.parts === 0) return true
      if (this.requests.refused) return false
      return this.requests.complete({ parts: this.parts })
    })()
    return this.finishing
  }

  private cut(): void {
    this.cutAt = this.clock.now()
    if (this.heldBytes === 0) return
    const body = Buffer.concat(this.held)
    this.held = []
    this.heldBytes = 0
    const n = ++this.parts
    this.queue = this.queue.then(async () => {
      if (this.requests.refused) return
      await this.requests.put(n, body)
    })
  }
}

/** One part of a shared screen: which share of the attempt it is from, whose, and when on the recording's clock. */
export interface VideoPart {
  share: number
  presenter?: string
  startMs: number
  endMs: number
}

/** Sends a finished video file, read from disk part by part and each only after the audio that waits (§7.6); true once the service has it. */
export async function uploadVideo(
  options: UploadOptions & { n: number; file: FileHandle; part: VideoPart; audio: () => Promise<void> }
): Promise<boolean> {
  const requests = new FileRequests(options, `video-${options.n}`)
  const buffer = Buffer.alloc(options.partBytes ?? PART_BYTES)
  let parts = 0
  for (let at = 0; ;) {
    const { bytesRead } = await options.file.read(buffer, 0, buffer.length, at)
    if (bytesRead === 0) break
    at += bytesRead
    await options.audio()
    if (!(await requests.put(++parts, Buffer.from(buffer.subarray(0, bytesRead))))) return false
  }
  return parts > 0 && requests.complete({ parts, ...options.part })
}
