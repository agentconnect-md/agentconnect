// The recording file's upload (google-meeting-service.md §7.1, §9.4): the next bytes of one file as numbered parts, then `complete`.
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

/** One file's parts, sent in order and each retried until stored; a refusal the service will not change stops the file. */
export class FileUpload {
  private held: Buffer[] = []
  private heldBytes = 0
  private cutAt: number
  private parts = 0
  private queue: Promise<void> = Promise.resolve()
  private refused = false
  private finishing: Promise<boolean> | undefined
  private readonly clock: Clock
  private readonly base: string

  constructor(private readonly options: UploadOptions) {
    this.clock = options.clock ?? systemClock
    this.cutAt = this.clock.now()
    this.base = `${options.origin}/v1/runner/attempts/${encodeURIComponent(options.attemptId)}/files/audio`
  }

  /** How many parts have been cut so far. */
  get count(): number {
    return this.parts
  }

  /** Appends the file's next bytes; a part is cut by size or time. */
  write(data: Buffer): void {
    if (this.finishing || data.length === 0) return
    this.held.push(data)
    this.heldBytes += data.length
    if (this.heldBytes >= (this.options.partBytes ?? PART_BYTES)) this.cut()
    else if (this.clock.now() - this.cutAt >= (this.options.partMs ?? PART_MS)) this.cut()
  }

  /** Sends what is held as the last part, then `complete`; resolves true once the service has every part. */
  finish(): Promise<boolean> {
    this.finishing ??= (async () => {
      this.cut()
      await this.queue
      if (this.parts === 0) return true
      if (this.refused) return false
      return this.request('POST', `${this.base}/complete`, JSON.stringify({ parts: this.parts }), 'application/json')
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
      if (this.refused) return
      await this.request('PUT', `${this.base}/parts/${n}`, body, 'application/octet-stream')
    })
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
