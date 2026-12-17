// The daemon as the meeting service's MCP client (google-meeting-service.md §8.1, §9.2): forwarding to a fake `/mcp`, the token cache and the retries.
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { MeetingRef, type MeetingGrantRequest, type MeetingGrantResult } from '@agentconnect.md/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  MEETING_TOKEN_RENEW_BEFORE_MS,
  meetingMcpUrl,
  meetingTokenKey,
  MeetingServiceClient,
  outcomeOf,
  type MeetingCallTarget
} from '../src/meetings/service-client.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const T0 = Date.parse('2026-12-17T10:00:00Z')

type Answer = { isError?: boolean; structuredContent?: Record<string, unknown>; text?: string }

interface FakeService {
  url: string
  calls: Array<{ tool: string; args: Record<string, unknown>; auth: string | null; path: string }>
  answers: Array<(args: Record<string, unknown>) => Answer>
  status: Array<number>
  /** Every `tools/call` request, answered or not. */
  toolCalls: number
}

const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve))
})

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString()
}

/** A stateless Streamable HTTP `/mcp` with JSON responses, answering the six tools from a queue. */
async function fakeService(): Promise<FakeService> {
  const fake: Omit<FakeService, 'url'> = { calls: [], answers: [], status: [], toolCalls: 0 }
  let auth: string | null = null
  let path = ''
  const server = createServer((req, res) => {
    void (async () => {
      const text = req.method === 'POST' ? await body(req) : undefined
      if (req.method === 'POST' && text?.includes('"tools/call"')) fake.toolCalls += 1
      const forced = req.method === 'POST' && text?.includes('"tools/call"') ? fake.status.shift() : undefined
      if (forced) {
        res.writeHead(forced, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'refused' }))
        return
      }
      auth = req.headers.authorization ?? null
      path = req.url ?? ''
      const mcp = new McpServer({ name: 'fake-meeting-service', version: '1.0.0' })
      for (const tool of ['joinMeeting', 'getMeeting', 'leaveMeeting', 'readTranscript', 'getRecording', 'sendChat'])
        // getMeeting takes the real input schema, so the SDK's own rejection is what a bad call gets.
        mcp.registerTool(
          tool,
          { inputSchema: tool === 'getMeeting' ? MeetingRef : z.object({}).passthrough() },
          async (args: Record<string, unknown>) => {
            fake.calls.push({ tool, args, auth, path })
            const answer = fake.answers.shift()?.(args) ?? { structuredContent: { ok: true } }
            return {
              content: [{ type: 'text' as const, text: answer.text ?? JSON.stringify(answer.structuredContent ?? {}) }],
              ...(answer.structuredContent ? { structuredContent: answer.structuredContent } : {}),
              ...(answer.isError ? { isError: true } : {})
            }
          }
        )
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true
      })
      await mcp.connect(transport)
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value)
      const response = await transport.handleRequest(
        new Request(`http://127.0.0.1${req.url ?? '/'}`, { method: req.method, headers, body: text })
      )
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
      res.end(Buffer.from(await response.arrayBuffer()))
      await mcp.close()
    })().catch((error: unknown) => {
      res.writeHead(500).end(String(error))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return Object.assign(fake, { url: `http://127.0.0.1:${port}/base/` })
}

function grants(service: { url: string }, now: () => number, refusals: MeetingGrantResult[] = []) {
  const asked: MeetingGrantRequest[] = []
  let n = 0
  return {
    asked,
    source: {
      meetingGrant: async (req: MeetingGrantRequest): Promise<MeetingGrantResult> => {
        asked.push(req)
        const refusal = refusals.shift()
        if (refusal) return refusal
        n += 1
        return {
          ok: true,
          token: `amtk1.token-${n}.sig`,
          expiresAt: new Date(now() + 5 * 60_000).toISOString(),
          serviceUrl: service.url
        }
      }
    }
  }
}

const use = (sessionId = 'session-1'): MeetingCallTarget => ({
  agentId: AGENT,
  orgId: 'org-1',
  sessionId,
  scope: 'use'
})

describe('MeetingServiceClient against a fake service', () => {
  it("forwards a call to the service's /mcp with the session's token and returns its structured answer", async () => {
    const service = await fakeService()
    const g = grants(service, () => T0)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    service.answers.push((args) => ({ structuredContent: { meetingId: args.meetingId, state: 'in_call' } }))
    const outcome = await client.call(use(), 'getMeeting', { meetingId: MEETING })
    expect(outcome).toEqual({ ok: true, result: { meetingId: MEETING, state: 'in_call' } })
    expect(service.calls).toEqual([
      { tool: 'getMeeting', args: { meetingId: MEETING }, auth: 'Bearer amtk1.token-1.sig', path: '/base/mcp' }
    ])
    expect(g.asked).toEqual([{ agentId: AGENT, sessionId: 'session-1', scope: 'use' }])
  })

  it('keeps a token per session and scope until shortly before it expires, and a join token per requester and join', async () => {
    const service = await fakeService()
    let now = T0
    const g = grants(service, () => now)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => now })
    await client.call(use(), 'getMeeting', { meetingId: MEETING })
    await client.call(use(), 'readTranscript', { meetingId: MEETING })
    expect(g.asked).toHaveLength(1)
    await client.call(use('session-2'), 'getMeeting', { meetingId: MEETING })
    expect(g.asked).toHaveLength(2)
    const join = (requesterUserId: string): MeetingCallTarget => ({ ...use(), scope: 'join', requesterUserId })
    const url = 'https://meet.google.com/abc-defg-hij'
    // The same join asked again shares its token, and so its routing ticket.
    await client.call(join('user-a'), 'joinMeeting', { url, idempotencyKey: 'join-1' })
    await client.call(join('user-a'), 'joinMeeting', { url, idempotencyKey: 'join-1' })
    // Another join, or another person, gets a token and a routing ticket of its own.
    await client.call(join('user-a'), 'joinMeeting', {
      url: 'https://meet.google.com/xyz-abcd-efg',
      idempotencyKey: 'join-2'
    })
    await client.call(join('user-b'), 'joinMeeting', { url, idempotencyKey: 'join-1' })
    // A join without a key gets one, never sharing a token with another call.
    await client.call(join('user-a'), 'joinMeeting', { url })
    expect(g.asked.slice(2)).toEqual([
      { agentId: AGENT, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-a' },
      { agentId: AGENT, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-a' },
      { agentId: AGENT, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-b' },
      { agentId: AGENT, sessionId: 'session-1', scope: 'join', requesterUserId: 'user-a' }
    ])
    expect(service.calls.at(-1)?.args).toEqual({ url, idempotencyKey: expect.any(String) })
    now = T0 + 5 * 60_000 - MEETING_TOKEN_RENEW_BEFORE_MS
    await client.call(use(), 'getMeeting', { meetingId: MEETING })
    expect(g.asked).toHaveLength(7)
    expect(service.calls.at(-1)?.auth).toBe('Bearer amtk1.token-7.sig')
  })

  it('retries once on unavailable, and reports a second unavailable', async () => {
    const service = await fakeService()
    const g = grants(service, () => T0)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    const unavailable = () => ({ isError: true, structuredContent: { code: 'unavailable', message: 'try later' } })
    service.answers.push(unavailable, () => ({ structuredContent: { state: 'ended' } }))
    expect(await client.call(use(), 'leaveMeeting', { meetingId: MEETING })).toEqual({
      ok: true,
      result: { state: 'ended' }
    })
    service.answers.push(unavailable, unavailable, () => ({ structuredContent: { state: 'ended' } }))
    expect(await client.call(use(), 'leaveMeeting', { meetingId: MEETING })).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'try later',
      grant: false
    })
    expect(service.calls).toHaveLength(4)
  })

  it('never sends a chat message twice after the service or the transport failed', async () => {
    const service = await fakeService()
    const g = grants(service, () => T0)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    service.status.push(502)
    expect(await client.call(use(), 'sendChat', { meetingId: MEETING, text: 'hello' })).toMatchObject({
      ok: false,
      code: 'unavailable'
    })
    expect(service.status).toEqual([])
    // A read after the same failure is asked again.
    service.status.push(502)
    expect((await client.call(use(), 'getMeeting', { meetingId: MEETING })).ok).toBe(true)
    // The service's own `unavailable` may follow a post whose confirmation was lost, so it is not sent again.
    service.answers.push(
      () => ({ isError: true, structuredContent: { code: 'unavailable', message: 'not confirmed' } }),
      () => ({ structuredContent: { sent: true, at: new Date(T0).toISOString() } })
    )
    expect(await client.call(use(), 'sendChat', { meetingId: MEETING, text: 'hello' })).toEqual({
      ok: false,
      code: 'unavailable',
      message: 'not confirmed',
      grant: false
    })
    expect(service.calls.filter((call) => call.tool === 'sendChat')).toHaveLength(1)
  })

  it('retries a chat message once after a refused grant, when nothing reached the service', async () => {
    const service = await fakeService()
    const g = grants(service, () => T0, [{ ok: false, code: 'unavailable', message: 'later' }])
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    service.answers.push(() => ({ structuredContent: { sent: true, at: new Date(T0).toISOString() } }))
    expect((await client.call(use(), 'sendChat', { meetingId: MEETING, text: 'hello' })).ok).toBe(true)
    expect(g.asked).toHaveLength(2)
    expect(service.calls.filter((call) => call.tool === 'sendChat')).toHaveLength(1)
  })

  it("passes the service's tool error through without a retry", async () => {
    const service = await fakeService()
    const g = grants(service, () => T0)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    service.answers.push(() => ({ isError: true, structuredContent: { code: 'rate_limited', message: 'slow down' } }))
    expect(await client.call(use(), 'sendChat', { meetingId: MEETING, text: 'hello' })).toEqual({
      ok: false,
      code: 'rate_limited',
      message: 'slow down',
      grant: false
    })
    expect(service.calls).toHaveLength(1)
  })

  it('asks for a new token once when the service refuses one', async () => {
    const service = await fakeService()
    const g = grants(service, () => T0)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    service.status.push(401)
    service.answers.push(() => ({ structuredContent: { state: 'in_call' } }))
    expect((await client.call(use(), 'getMeeting', { meetingId: MEETING })).ok).toBe(true)
    expect(g.asked).toHaveLength(2)
    expect(service.calls[0]?.auth).toBe('Bearer amtk1.token-2.sig')
  })

  it("reports the Control Plane's refusal as the grant's, retrying only an unavailable one", async () => {
    const service = await fakeService()
    const g = grants(service, () => T0, [
      { ok: false, code: 'unavailable', message: 'later' },
      { ok: false, code: 'not_enabled', message: 'Google Meeting is off for this agent.' }
    ])
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    expect(
      await client.call({ ...use(), scope: 'join', requesterUserId: 'user-a' }, 'joinMeeting', { url: 'x' })
    ).toEqual({ ok: false, code: 'not_enabled', message: 'Google Meeting is off for this agent.', grant: true })
    expect(g.asked).toHaveLength(2)
    expect(service.calls).toEqual([])
    const none = new MeetingServiceClient({ grants: () => undefined })
    expect(await none.call(use(), 'getMeeting', { meetingId: MEETING })).toMatchObject({
      ok: false,
      code: 'unavailable'
    })
  })

  it('reports the SDK refusing the input once, never retried as an outage', async () => {
    const service = await fakeService()
    const g = grants(service, () => T0)
    const client = new MeetingServiceClient({ grants: () => g.source, now: () => T0 })
    expect(await client.call(use(), 'getMeeting', { meetingId: 'not-a-uuid' })).toMatchObject({
      ok: false,
      code: 'invalid_arguments',
      message: expect.stringMatching(/meetingId/),
      grant: false
    })
    expect(service.toolCalls).toBe(1)
  })
})

describe('the client helpers', () => {
  it('builds /mcp under the service URL with or without a trailing slash', () => {
    expect(meetingMcpUrl('https://meetings.example.test').href).toBe('https://meetings.example.test/mcp')
    expect(meetingMcpUrl('https://meetings.example.test/api/').href).toBe('https://meetings.example.test/api/mcp')
  })

  it('never shares a use token with a join token, nor one requester’s or one join’s token with another’s', () => {
    const base = use()
    expect(meetingTokenKey(base)).toBe(meetingTokenKey({ ...base, requesterUserId: 'ignored' }))
    expect(meetingTokenKey({ ...base, scope: 'join', requesterUserId: 'a' })).not.toBe(meetingTokenKey(base))
    expect(meetingTokenKey({ ...base, scope: 'join', requesterUserId: 'a' })).not.toBe(
      meetingTokenKey({ ...base, scope: 'join', requesterUserId: 'b' })
    )
    expect(meetingTokenKey({ ...base, scope: 'join', requesterUserId: 'a', joinKey: 'j1' })).not.toBe(
      meetingTokenKey({ ...base, scope: 'join', requesterUserId: 'a', joinKey: 'j2' })
    )
  })

  it('reads a result from its structured content, else its JSON text, and an error from its code', () => {
    expect(outcomeOf({ structuredContent: { a: 1 } })).toEqual({ ok: true, result: { a: 1 } })
    expect(outcomeOf({ content: [{ type: 'text', text: '{"b":2}' }] })).toEqual({ ok: true, result: { b: 2 } })
    expect(outcomeOf({ isError: true, content: [{ type: 'text', text: 'boom' }] })).toEqual({
      ok: false,
      code: 'invalid_arguments',
      message: 'boom',
      grant: false
    })
  })
})
