// The keys behind meeting-service tokens (google-meeting-service.md §9.1): the shared session token key and the CP's own ticket key.
import { createHmac } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { MEETING_TOKEN_KEY_MIN_BYTES, parseMeetingTokenKeys, type MeetingTokenKey } from '@agentconnect.md/protocol'
import type { Clock } from '../domain/clock.js'

/** How long a read of the token key file stands, so a rotated Secret is picked up without a restart. */
export const MEETING_TOKEN_KEY_REREAD_MS = 60_000

/** A file's trimmed text, read again once `ttlMs` has passed since the last read. */
export function rereadFile(
  path: string,
  clock: Clock,
  ttlMs = MEETING_TOKEN_KEY_REREAD_MS,
  read: (path: string) => Promise<string> = (file) => readFile(file, 'utf8')
): () => Promise<string> {
  let cached: { text: string; until: number } | undefined
  return async () => {
    const now = clock.now()
    if (cached && cached.until > now) return cached.text
    const text = (await read(path)).trim()
    cached = { text, until: now + ttlMs }
    return text
  }
}

export class MeetingServiceKeys {
  /** Only the CP signs or reads routing tickets, so their key never leaves it. */
  readonly routeKey: Buffer
  private readonly keyText: () => Promise<string>

  constructor(opts: {
    tokenKeyFile: string
    signingRoot: string
    clock: Clock
    read?: (path: string) => Promise<string>
  }) {
    // Domain-separated from every other key under the token signing root, as the webchat token key is.
    this.routeKey = createHmac('sha256', opts.signingRoot).update('agentconnect/meeting-route-ticket-key/v1').digest()
    this.keyText = rereadFile(opts.tokenKeyFile, opts.clock, MEETING_TOKEN_KEY_REREAD_MS, opts.read)
  }

  /** The key file's first key, which signs, and its `kid`; re-read at most once a minute, and a file with no key throws. */
  async sessionKey(): Promise<MeetingTokenKey> {
    const [signing] = parseMeetingTokenKeys(await this.keyText())
    if (!signing)
      throw new Error(`the meeting token key file holds no key of at least ${MEETING_TOKEN_KEY_MIN_BYTES} bytes`)
    return signing
  }
}
