// The daemon as the meeting service's MCP client (google-meeting-service.md §8.1, §9.1, §9.2): a granted token per session and scope, one call per tool.
import { randomUUID } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  MeetingToolError,
  type MeetingGrantRefusal,
  type MeetingGrantRequest,
  type MeetingGrantResult,
  type MeetingTokenScope,
  type MeetingToolErrorCode,
  type MeetingToolName
} from '@agentconnect.md/protocol'

/** The Control Plane's grant, asked over `meeting/grant`. */
export interface MeetingGrantSource {
  meetingGrant(req: MeetingGrantRequest, orgId?: string): Promise<MeetingGrantResult>
}

/** Who a call is made for: one session of one agent, and for a join the person it acts for. */
export interface MeetingCallTarget {
  agentId: string
  orgId?: string | undefined
  sessionId: string
  scope: MeetingTokenScope
  requesterUserId?: string | undefined
  /** `join` only: the join's idempotency key, since each join's token carries a routing ticket of its own. */
  joinKey?: string | undefined
}

/** A refusal the daemon reports: the CP's grant refusal, the service's tool error, or its SDK's schema rejection. */
export type MeetingCallErrorCode = MeetingToolErrorCode | MeetingGrantRefusal | 'invalid_arguments'

export type MeetingCallOutcome =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; code: MeetingCallErrorCode; message: string; grant: boolean }

/** Renew a token this long before it expires, so a call never leaves with one about to lapse. */
export const MEETING_TOKEN_RENEW_BEFORE_MS = 30_000
/** Tools a second send could repeat in the call: retried only when the service answered `unavailable` itself. */
const REPLAY_UNSAFE: ReadonlySet<MeetingToolName> = new Set<MeetingToolName>(['sendChat'])
/** The longest one tool call waits for the service. */
export const MEETING_CALL_TIMEOUT_MS = 60_000

interface HeldToken {
  token: string
  expiresAt: number
  serviceUrl: string
}

type Granted = { ok: true; held: HeldToken } | { ok: false; code: MeetingGrantRefusal; message: string }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The cache key of a token: a join token names its requester and its join, so it never serves another person or meeting. */
export function meetingTokenKey(target: MeetingCallTarget): string {
  const join = target.scope === 'join' ? [target.requesterUserId ?? '', target.joinKey ?? ''] : []
  return [target.agentId, target.sessionId, target.scope, ...join]
    .map((part) => part.replace(/\u0000/g, ''))
    .join('\u0000')
}

/** The `/mcp` endpoint under the service's public URL. */
export function meetingMcpUrl(serviceUrl: string): URL {
  return new URL(`${serviceUrl.replace(/\/+$/, '')}/mcp`)
}

export interface MeetingServiceClientOptions {
  grants: () => MeetingGrantSource | undefined
  fetch?: typeof fetch
  now?: () => number
  timeoutMs?: number
}

class Unauthorized extends Error {}

/** Holds each session's tokens and forwards tool calls, retrying once on `unavailable` and renewing once on a refused token. */
export class MeetingServiceClient {
  private readonly tokens = new Map<string, HeldToken>()
  private readonly granting = new Map<string, Promise<Granted>>()
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number

  constructor(private readonly options: MeetingServiceClientOptions) {
    this.fetchImpl = options.fetch ?? fetch
    this.now = options.now ?? Date.now
  }

  /** Call one tool of the service for this target; never throws for a refusal, only answers it. */
  async call(
    target: MeetingCallTarget,
    name: MeetingToolName,
    args: Record<string, unknown>
  ): Promise<MeetingCallOutcome> {
    // A join with no key of its own gets one, so its token and routing ticket are never another join's.
    if (target.scope === 'join') {
      const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey : randomUUID()
      target = { ...target, joinKey: key }
      args = { ...args, idempotencyKey: key }
    }
    const first = await this.attempt(target, name, args)
    if (first.outcome.ok || first.outcome.code !== 'unavailable') return first.outcome
    // A chat message that may have reached the service is not sent again, so the call never reads it twice.
    if (first.mayHaveSent && REPLAY_UNSAFE.has(name)) return first.outcome
    return (await this.attempt(target, name, args)).outcome
  }

  private async attempt(
    target: MeetingCallTarget,
    name: MeetingToolName,
    args: Record<string, unknown>
  ): Promise<{ outcome: MeetingCallOutcome; mayHaveSent: boolean }> {
    for (let renewed = false; ; renewed = true) {
      const granted = await this.token(target, renewed)
      if (!granted.ok)
        return {
          outcome: { ok: false, code: granted.code, message: granted.message, grant: true },
          mayHaveSent: false
        }
      try {
        return { outcome: await this.send(granted.held, name, args), mayHaveSent: false }
      } catch (error) {
        if (error instanceof Unauthorized) {
          this.tokens.delete(meetingTokenKey(target))
          if (!renewed) continue
          const message = 'The meeting service did not accept the token.'
          return { outcome: { ok: false, code: 'unavailable', message, grant: false }, mayHaveSent: false }
        }
        const message = `The meeting service could not be reached: ${messageOf(error)}`
        return { outcome: { ok: false, code: 'unavailable', message, grant: false }, mayHaveSent: true }
      }
    }
  }

  /** The held token while it has time left, else a new grant; concurrent asks share one. */
  async token(target: MeetingCallTarget, force = false): Promise<Granted> {
    const key = meetingTokenKey(target)
    const held = this.tokens.get(key)
    if (!force && held && held.expiresAt - this.now() > MEETING_TOKEN_RENEW_BEFORE_MS) return { ok: true, held }
    const inflight = this.granting.get(key)
    if (inflight) return await inflight
    const asking = this.grant(target, key).finally(() => this.granting.delete(key))
    this.granting.set(key, asking)
    return await asking
  }

  private async grant(target: MeetingCallTarget, key: string): Promise<Granted> {
    const source = this.options.grants()
    if (!source) return { ok: false, code: 'unavailable', message: 'Meetings cannot be reached right now.' }
    const { orgId, ...rest } = target
    const req: MeetingGrantRequest = {
      agentId: rest.agentId,
      sessionId: rest.sessionId,
      scope: rest.scope,
      ...(rest.scope === 'join' && rest.requesterUserId !== undefined ? { requesterUserId: rest.requesterUserId } : {})
    }
    let result: MeetingGrantResult
    try {
      result = await source.meetingGrant(req, orgId)
    } catch (error) {
      return { ok: false, code: 'unavailable', message: `Meetings cannot be reached right now: ${messageOf(error)}` }
    }
    if (!result.ok) {
      this.tokens.delete(key)
      return { ok: false, code: result.code, message: result.message }
    }
    const held = { token: result.token, expiresAt: Date.parse(result.expiresAt), serviceUrl: result.serviceUrl }
    this.forgetExpired()
    this.tokens.set(key, held)
    return { ok: true, held }
  }

  private forgetExpired(): void {
    const now = this.now()
    for (const [key, held] of this.tokens) if (held.expiresAt <= now) this.tokens.delete(key)
  }

  private async send(
    held: HeldToken,
    name: MeetingToolName,
    args: Record<string, unknown>
  ): Promise<MeetingCallOutcome> {
    let refused = false
    const authorized: typeof fetch = async (input, init) => {
      // JSON responses only: answer the client's standalone-stream GET here instead of holding a request open.
      if ((init?.method ?? 'GET').toUpperCase() === 'GET')
        return new Response(null, { status: 405, headers: { allow: 'POST, DELETE' } })
      const headers = new Headers(init?.headers)
      headers.set('authorization', `Bearer ${held.token}`)
      // The token goes to the service's own URL only, never along a redirect.
      const res = await this.fetchImpl(input, { ...init, headers, redirect: 'manual' })
      if (res.status === 401) refused = true
      return res
    }
    const transport = new StreamableHTTPClientTransport(meetingMcpUrl(held.serviceUrl), {
      fetch: authorized,
      reconnectionOptions: {
        initialReconnectionDelay: 100,
        maxReconnectionDelay: 1_000,
        reconnectionDelayGrowFactor: 2,
        maxRetries: 0
      }
    })
    const client = new Client({ name: 'agentconnect-daemon-meetings', version: '1.0.0' }, { capabilities: {} })
    const timeout = this.options.timeoutMs ?? MEETING_CALL_TIMEOUT_MS
    try {
      await client.connect(transport)
      const result = await client.callTool({ name, arguments: args }, { timeout, maxTotalTimeout: timeout })
      return outcomeOf(result as ToolResult)
    } catch (error) {
      if (refused) throw new Unauthorized('unauthorized')
      throw error
    } finally {
      await client.close().catch(() => undefined)
    }
  }
}

interface ToolResult {
  isError?: boolean
  structuredContent?: unknown
  content?: Array<{ type: string; text?: string }>
}

function textOf(result: ToolResult): string {
  return (result.content ?? [])
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

/** A tool result as the daemon reports it: the structured answer, or the service's error code and message. */
export function outcomeOf(result: ToolResult): MeetingCallOutcome {
  if (result.isError === true) {
    const error = MeetingToolError.safeParse(result.structuredContent)
    if (error.success) return { ok: false, code: error.data.code, message: error.data.message, grant: false }
    // An error with no code is the SDK refusing the input: never retried, and never reported as an outage.
    const message = textOf(result) || 'The meeting service refused the arguments.'
    return { ok: false, code: 'invalid_arguments', message, grant: false }
  }
  const structured = result.structuredContent
  if (structured !== null && typeof structured === 'object' && !Array.isArray(structured))
    return { ok: true, result: structured as Record<string, unknown> }
  try {
    const parsed = JSON.parse(textOf(result)) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
      return { ok: true, result: parsed as Record<string, unknown> }
  } catch {
    // Not JSON: reported as the service's own text below.
  }
  return { ok: true, result: { text: textOf(result) } }
}
