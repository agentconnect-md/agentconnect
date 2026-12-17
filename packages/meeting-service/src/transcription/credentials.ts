// The credential every transcription call carries (google-meeting-service.md §7.2): the key server's per meeting, or the static key as the bridge.
import { readFileSync } from 'node:fs'
import {
  IssueKeyResponse,
  KEY_SERVER_AUTH_HEADER,
  KEY_SERVER_ISSUE_KEY_PATH,
  KEY_SERVER_REVOKE_KEY_PATH,
  keyGrantViolation,
  type IssueKeyRequest
} from '@agentconnect.md/protocol'
import type { Clock } from '../clock.js'

const REQUEST_TIMEOUT_MS = 10_000
/** A static key file is read again after this long, so a rotated Secret is picked up. */
const STATIC_REREAD_MS = 60_000

/** Who a meeting's calls are billed to: its organization, agent and owner session. */
export interface MeetingPayer {
  meetingId: string
  orgId: string
  agentId: string
  sessionId: string
}

export interface Credentials {
  /** The key for one meeting's calls; issued on first use, renewed when the issuer says. */
  keyFor(payer: MeetingPayer): Promise<string>
  /** The meeting needs no more calls from this process; its key is revoked. */
  release(meetingId: string): Promise<void>
  /** Meetings this process holds a key for, with when each was last used. */
  held(): Map<string, number>
  /** Revokes every key this process holds, at stop. */
  close(): Promise<void>
}

export class CredentialError extends Error {
  override name = 'CredentialError'
}

/** The static key of MEETING_OPENAI_API_KEY_FILE: nothing is attributed or billed (§7.2). */
export function staticCredentials(path: string, readFile = (p: string) => readFileSync(p, 'utf8')): Credentials {
  let cached: { at: number; key: string } | undefined
  return {
    async keyFor() {
      if (!cached || Date.now() - cached.at > STATIC_REREAD_MS) {
        const key = readFile(path).trim()
        if (!key) throw new CredentialError('the static transcription key file is empty')
        cached = { at: Date.now(), key }
      }
      return cached.key
    },
    release: async () => undefined,
    held: () => new Map(),
    close: async () => undefined
  }
}

interface Grant {
  keyId: string
  key: string
  usedAt: number
  refreshAt?: number
  expiresAt?: number
}

export interface KeyServerOptions {
  url: string
  tokenFile: string
  ttlSec: number
  clock: Clock
  fetch?: typeof fetch
  readFile?: (path: string) => string
  log?: (event: string, fields?: Record<string, unknown>) => void
}

/** `IssueKey` per meeting and per process; the key stays in memory and is revoked at ready or stop (§7.2). */
export function keyServerCredentials(opts: KeyServerOptions): Credentials {
  const doFetch = opts.fetch ?? fetch
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const grants = new Map<string, Grant>()
  const pending = new Map<string, Promise<Grant>>()
  const now = (): number => opts.clock.now().getTime()

  const post = async (path: string, body: unknown): Promise<unknown> => {
    // Re-read per request, so a token rotated underneath stays current.
    const token = readFile(opts.tokenFile).trim()
    let res: Response
    try {
      res = await doFetch(new URL(path, opts.url), {
        method: 'POST',
        headers: { 'content-type': 'application/json', [KEY_SERVER_AUTH_HEADER]: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      })
    } catch (error) {
      throw new CredentialError(`key server unreachable: ${error instanceof Error ? error.name : 'error'}`)
    }
    const json: unknown = await res.json().catch(() => undefined)
    if (!res.ok) {
      const code = (json as { error?: { code?: unknown } } | undefined)?.error?.code
      throw new CredentialError(`key server refused: HTTP ${res.status}${typeof code === 'string' ? ` ${code}` : ''}`)
    }
    return json
  }

  const issue = async (payer: MeetingPayer): Promise<Grant> => {
    const request: IssueKeyRequest = {
      orgId: payer.orgId,
      agentId: payer.agentId,
      sessionId: payer.sessionId,
      provider: 'openai',
      ttlSeconds: opts.ttlSec
    }
    // Durations count from the request's send, never later than the issuer's own start.
    const sentAt = now()
    const parsed = IssueKeyResponse.safeParse(await post(KEY_SERVER_ISSUE_KEY_PATH, request))
    if (!parsed.success) throw new CredentialError('key server answered IssueKey in an unknown shape')
    const violation = keyGrantViolation(request, parsed.data)
    if (violation) throw new CredentialError(`key server grant refused: ${violation}`)
    const { keyId, key, expiresInSeconds, refreshInSeconds } = parsed.data
    const expiresAt = expiresInSeconds === undefined ? undefined : sentAt + expiresInSeconds * 1000
    // With no hint, renew at four fifths of the validity.
    const refreshAt =
      refreshInSeconds !== undefined
        ? sentAt + refreshInSeconds * 1000
        : expiresInSeconds !== undefined
          ? sentAt + expiresInSeconds * 800
          : undefined
    return {
      keyId,
      key,
      usedAt: now(),
      ...(refreshAt === undefined ? {} : { refreshAt }),
      ...(expiresAt === undefined ? {} : { expiresAt })
    }
  }

  const revoke = async (grant: Grant): Promise<void> => {
    try {
      await post(KEY_SERVER_REVOKE_KEY_PATH, { keyId: grant.keyId })
    } catch (error) {
      // An unrevoked key still expires by itself.
      opts.log?.('key-revoke-failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  return {
    async keyFor(payer) {
      const held = grants.get(payer.meetingId)
      if (held && (held.refreshAt === undefined || now() < held.refreshAt)) {
        held.usedAt = now()
        return held.key
      }
      let next = pending.get(payer.meetingId)
      if (!next) {
        next = issue(payer).finally(() => pending.delete(payer.meetingId))
        pending.set(payer.meetingId, next)
      }
      try {
        const grant = await next
        const old = grants.get(payer.meetingId)
        if (old !== grant) {
          grants.set(payer.meetingId, grant)
          if (old) void revoke(old)
        }
        return grant.key
      } catch (error) {
        // A renewal that failed keeps the old key while it is still valid.
        if (held && (held.expiresAt === undefined || now() < held.expiresAt)) return held.key
        throw error
      }
    },
    async release(meetingId) {
      const grant = grants.get(meetingId)
      if (!grant) return
      grants.delete(meetingId)
      await revoke(grant)
    },
    held: () => new Map([...grants].map(([id, grant]) => [id, grant.usedAt])),
    async close() {
      const all = [...grants.values()]
      grants.clear()
      await Promise.all(all.map(revoke))
    }
  }
}
