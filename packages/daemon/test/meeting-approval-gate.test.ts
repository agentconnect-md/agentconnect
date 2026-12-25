// What waits for a member in a meeting's session (google-meeting-service.md §8.5): who is in the call, our tools, and MCP servers'.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { McpServerDef } from '../src/config/config-schema.js'
import { judgeMcpGrantPost, type GrantCallGate } from '../src/credential-proxy/mcp-grant-route.js'
import {
  MeetingToolGate,
  needsApproval,
  toolRule,
  type CallNow,
  type MeetingGatePort
} from '../src/meetings/approval-gate.js'
import { ApprovedMcp } from '../src/meetings/approved-mcp.js'
import {
  MEETING_ASKER_TOOLS,
  MEETING_SESSION_TOOLS,
  SAVE_MEETING_NOTES_TOOL,
  SERVICE_JOIN_MEETING_TOOL
} from '../src/meetings/service-tools.js'
import {
  ARTIFACT_DELETE_TOOLS,
  ARTIFACT_FOLDER_TOOLS,
  ARTIFACT_SHARE_TOOLS,
  ARTIFACT_TOOLS
} from '../src/mcp/ops/artifacts.js'
import { AGENT_CRON_TOOLS } from '../src/mcp/ops/agent-crons.js'
import { CAPABILITY_REQUEST_TOOLS } from '../src/mcp/ops/capability-requests.js'
import { executeTool, TOOL_ARG_SCHEMAS, type OpsDeps } from '../src/mcp/ops.js'
import type { SessionContext } from '../src/mcp/ops/context.js'
import { LINEAR_TOOLS } from '../src/platforms/linear/agent-tools.js'
import { SEND_EMAIL_TOOL } from '../src/platforms/email/agent-tools.js'
import { toolsForIntegrations } from '../src/mcp/tools.js'
import { obj, type ToolDescriptor } from '../src/tool-schema/descriptor.js'
import type { MeetingSession } from '../src/store/meeting-service.js'

const SESSION: MeetingSession = { agentId: 'agent-1', meetingId: 'm1', sessionKey: 'key', hosted: 'ours' }
const visited: CallNow = { over: false, outsiders: 'some' }

function gateWith(over: Partial<MeetingGatePort> = {}) {
  const port = {
    sessionAt: vi.fn(async () => SESSION as MeetingSession | undefined),
    sessionKeyOf: () => 'key',
    callNow: vi.fn(async (): Promise<CallNow> => visited),
    now: () => 0,
    personStarted: () => false,
    ask: vi.fn(async () => 'approval-1' as string | undefined),
    hosted: async () => undefined,
    ...over
  }
  return { gate: new MeetingToolGate(port), port }
}

const tool = (name: string): ToolDescriptor => ({ name, description: '', inputSchema: obj({}) })
const ctx = (...names: string[]): SessionContext => ({
  agentId: 'agent-1',
  platform: 'webchat',
  isDm: false,
  channel: 'c1',
  thread: 'c1',
  deliveryThread: 'c1',
  tools: names.map(tool),
  integrations: [{ id: 'int-1', platform: 'slack' }]
})

describe('whether approval is needed', () => {
  it.each([
    ['ours', 'none', false],
    ['ours', 'some', true],
    ['ours', 'unknown', true],
    ['other', 'none', true],
    ['other', 'some', true],
    ['unknown', 'none', true],
    ['unknown', 'unknown', true]
  ] as const)('hosted %s with outsiders %s: %s', (hosted, outsiders, needed) => {
    expect(needsApproval(hosted, outsiders)).toBe(needed)
  })
})

describe('our tools', () => {
  it('need approval unless they are on the list of tools that only read', () => {
    const names = new Set([
      ...TOOL_ARG_SCHEMAS.keys(),
      ...toolsForIntegrations(
        ['slack', 'telegram', 'discord'].map((platform) => ({ id: platform, platform }) as never)
      ).map((t) => t.name),
      ...[SERVICE_JOIN_MEETING_TOOL, SAVE_MEETING_NOTES_TOOL, ...MEETING_ASKER_TOOLS, ...MEETING_SESSION_TOOLS].map(
        (t) => t.name
      ),
      ...[ARTIFACT_TOOLS, ARTIFACT_SHARE_TOOLS, ARTIFACT_DELETE_TOOLS, ARTIFACT_FOLDER_TOOLS].flat().map((t) => t.name),
      ...[AGENT_CRON_TOOLS, CAPABILITY_REQUEST_TOOLS, LINEAR_TOOLS, SEND_EMAIL_TOOL].flat().map((t) => t.name)
    ])
    const of = (rule: string) => [...names].filter((name) => toolRule(name) === rule).sort()
    // A new tool shows up in the second list until somebody has decided that it only reads.
    expect({ person: of('person'), approval: of('approval') }).toMatchInlineSnapshot(`
      {
        "approval": [
          "addBookmark",
          "addListItem",
          "addReaction",
          "azureDevOpsComment",
          "azureDevOpsPullRequest",
          "createCanvas",
          "createConversation",
          "createIssue",
          "createIssueComment",
          "createMemoryEntry",
          "deleteMemoryEntry",
          "deleteMessage",
          "evaluateDecision",
          "followUp",
          "getToKnow",
          "giteaComment",
          "giteaIssue",
          "giteaPullRequest",
          "githubComment",
          "githubIssue",
          "githubPullRequest",
          "gitlabComment",
          "gitlabIssue",
          "gitlabMergeRequest",
          "gitlabPipeline",
          "propose",
          "recordCheck",
          "removeBookmark",
          "replyGithubReviewThreads",
          "scheduleMessage",
          "sendChat",
          "sendMessage",
          "shareFile",
          "startCodeReview",
          "stopTask",
          "submitCodeReview",
          "submitGithubReview",
          "suggestKnowledge",
          "updateCanvas",
          "updateInitiative",
          "updateIssue",
          "updateListItem",
          "updateMemoryEntry",
          "updateTask",
          "writeMemory",
        ],
        "person": [
          "createArtifactFolder",
          "deleteArtifact",
          "deleteSchedule",
          "joinMeeting",
          "leaveMeeting",
          "publishArtifact",
          "requestCapability",
          "saveSchedule",
          "sendEmail",
          "shareArtifact",
          "unshareArtifact",
          "withdrawCapabilityRequest",
        ],
      }
    `)
    expect(of('free')).toEqual(expect.arrayContaining(['getChannelHistory', 'readMemory', 'readTranscript', 'recall']))
    expect(toolRule('a_tool_of_tomorrow')).toBe('approval')
  })

  it('are held with their arguments, and nothing runs', async () => {
    const { gate, port } = gateWith()
    const rehearse = vi.fn(async () => undefined)
    const args = { type: 'project', text: 'Launch on 12 January' }
    expect(await gate.ours(ctx('createMemoryEntry'), 'createMemoryEntry', args, rehearse)).toMatchObject({
      status: 'awaiting_approval',
      approvalId: 'approval-1'
    })
    expect(rehearse).toHaveBeenCalledOnce()
    expect(port.ask).toHaveBeenCalledExactlyOnceWith(SESSION, {
      kind: 'tool',
      tool: { name: 'createMemoryEntry', args }
    })
  })

  it('run when they only read, belong to the meeting, nobody from outside is there, or it is no meeting’s session', async () => {
    const { gate, port } = gateWith()
    const run = async (g: MeetingToolGate, name: string) => await g.ours(ctx(name), name, {}, async () => undefined)
    for (const name of ['readMemory', 'getMeetingState', 'saveMeetingNotes', 'recordVideo', 'recordAudio'])
      expect(await run(gate, name)).toBeUndefined()
    // Who is in the call is not even asked for those.
    expect(port.callNow).not.toHaveBeenCalled()
    const members = gateWith({ callNow: async () => ({ over: false, outsiders: 'none' }) })
    expect(await run(members.gate, 'createMemoryEntry')).toBeUndefined()
    const elsewhere = gateWith({ sessionAt: async () => undefined })
    expect(await run(elsewhere.gate, 'createMemoryEntry')).toBeUndefined()
    for (const { port } of [members, elsewhere]) expect(port.ask).not.toHaveBeenCalled()
  })

  it('are refused before anybody is asked when they need a person, are not offered, are too long, or have no page', async () => {
    const { gate, port } = gateWith()
    const pass = async () => undefined
    await expect(gate.ours(ctx('publishArtifact'), 'publishArtifact', {}, pass)).rejects.toThrow('acts for the person')
    await expect(gate.ours(ctx(), 'createMemoryEntry', {}, pass)).rejects.toThrow('not available in this session')
    const long = { text: 'x'.repeat(20_001) }
    await expect(gate.ours(ctx('writeMemory'), 'writeMemory', long, pass)).rejects.toThrow('over 20,000 characters')
    const wrong = async () => Promise.reject(new Error('missing text'))
    await expect(gate.ours(ctx('writeMemory'), 'writeMemory', {}, wrong)).rejects.toThrow('missing text')
    expect(port.ask).not.toHaveBeenCalled()
    const noPage = gateWith({ ask: async () => undefined })
    await expect(noPage.gate.ours(ctx('writeMemory'), 'writeMemory', {}, pass)).rejects.toThrow('no notes page')
  })
})

describe('once the call is over', () => {
  const ENDED = 1_000_000
  const at = { agentId: 'agent-1', sessionKey: 'key' }
  const note = { name: 'note', server: 'notes', args: {} }
  /** What a change of ours and one of an MCP server come to, when the last read during the call was `before`. */
  async function after(
    before: { outsiders: 'none' | 'some'; readAt: number } | undefined,
    { hosted = 'ours', person = false }: { hosted?: MeetingSession['hosted']; person?: boolean } = {}
  ) {
    const clock = { now: before?.readAt ?? 0 }
    const callNow = vi.fn(async (): Promise<CallNow> => visited)
    const { gate, port } = gateWith({
      callNow,
      sessionAt: async () => ({ ...SESSION, hosted }),
      now: () => clock.now,
      personStarted: () => person
    })
    if (before) {
      callNow.mockResolvedValueOnce({ over: false, outsiders: before.outsiders })
      await gate.answerNeedsApproval({ ...SESSION, hosted })
    }
    callNow.mockResolvedValue({ over: true, endedAt: ENDED })
    const run = async (name: string) =>
      await gate
        .ours(ctx(name), name, {}, async () => undefined)
        .then(
          (held) => held ?? 'runs',
          (error: Error) => error.message
        )
    const mcp = await gate.mcp(at, note, false, async () => false)
    const outcome = { ours: await run('writeMemory'), mcp: mcp ?? 'runs' }
    expect(await run('saveMeetingNotes')).toBe('runs')
    expect(await run('readMemory')).toBe('runs')
    expect(await gate.mcp(at, note, false, async () => true)).toBeUndefined()
    expect(await gate.answerNeedsApproval({ ...SESSION, hosted })).toBe(false)
    expect(port.ask).not.toHaveBeenCalled()
    return outcome
  }
  const refused = {
    ours: expect.stringContaining('the call is over'),
    mcp: { refused: expect.stringContaining('the call is over') }
  }
  const free = { ours: 'runs', mcp: 'runs' }

  it('refuses the last turn’s changes when approval was needed at the end, or that is not known', async () => {
    expect(await after({ outsiders: 'some', readAt: ENDED - 1_000 })).toEqual(refused)
    expect(await after({ outsiders: 'none', readAt: ENDED - 1_000 }, { hosted: 'other' })).toEqual(refused)
    // Who came in after the last read is not known, nor is anything after a restart.
    expect(await after({ outsiders: 'none', readAt: ENDED - 60_001 })).toEqual(refused)
    expect(await after(undefined)).toEqual(refused)
  })

  it('lets them through when no approval was needed at the end, or a person started the turn', async () => {
    expect(await after({ outsiders: 'none', readAt: ENDED - 1_000 })).toEqual(free)
    expect(await after(undefined, { hosted: 'other', person: true })).toEqual(free)
  })
})

describe('a call on its way through the tool host', () => {
  const run = async (name: string, args: Record<string, unknown>, deps: Partial<OpsDeps> = {}) => {
    const { gate, port } = gateWith()
    const gateway = { addReaction: vi.fn(), postMessage: vi.fn() }
    const all = {
      meetingGate: (c: SessionContext, n: string, a: Record<string, unknown>, r: () => Promise<void>) =>
        gate.ours(c, n, a, r),
      gatewayFor: () => gateway,
      readAskers: async () => ({ people: [], nobody: true }),
      ...deps
    } as unknown as OpsDeps
    const outcome = await executeTool(
      { ...ctx(name), platform: 'slack', integrationId: 'int-1', channel: 'C0000000001' },
      name,
      args,
      all
    ).catch((error: Error) => error.message)
    return { outcome, port, gateway }
  }

  it('says what is wrong with the arguments before anybody is asked', async () => {
    const { outcome, port } = await run('writeMemory', { nothing: true })
    expect(outcome).toMatch(/writeMemory/)
    expect(port.ask).not.toHaveBeenCalled()
  })

  it('refuses a write that nobody stands behind before anybody is asked, and writes nothing', async () => {
    const { outcome, port, gateway } = await run('addReaction', {
      platform: 'slack',
      channel: 'C0123456789',
      messageTs: '1700000000.000100',
      emoji: 'eyes'
    })
    expect(outcome).toMatch(/^addReaction: nothing was posted|started by nobody|no person/)
    expect(port.ask).not.toHaveBeenCalled()
    expect(gateway.addReaction).not.toHaveBeenCalled()
  })

  it('holds a write that is allowed where it goes, and writes nothing yet', async () => {
    const { outcome, port, gateway } = await run('addReaction', {
      platform: 'slack',
      channel: 'C0000000001',
      messageTs: '1700000000.000100',
      emoji: 'eyes'
    })
    expect(outcome).toMatchObject({ status: 'awaiting_approval' })
    expect(port.ask).toHaveBeenCalledOnce()
    expect(gateway.addReaction).not.toHaveBeenCalled()
  })
})

describe('an MCP call through the proxy', () => {
  const call = (name: string, id = 1) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: { a: 1 } }
  })
  const held: GrantCallGate = async ({ name }) =>
    name === 'read_note' ? undefined : { text: '{"status":"awaiting_approval"}', isError: false }

  it('is answered here when it waits, and goes on when it only reads', async () => {
    const judge = async (message: unknown) =>
      await judgeMcpGrantPost(JSON.stringify(message), undefined, async () => undefined, held)
    expect(await judge(call('read_note'))).toMatchObject({ kind: 'forward' })
    expect(await judge(call('write_note'))).toEqual({
      kind: 'respond',
      status: 200,
      json: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"status":"awaiting_approval"}' }] } },
      refused: ['write_note']
    })
    // A batch is never asked about: its calls have to come one by one.
    expect(await judge([call('read_note'), call('write_note', 2)])).toMatchObject({
      kind: 'respond',
      refused: ['read_note', 'write_note']
    })
    expect(await judge({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toMatchObject({ kind: 'forward' })
  })

  it('is asked about after the agent’s own table, with who approved it there', async () => {
    const table = { allow: [], approval: ['write_note'], ask: [], block: ['delete_all'] }
    const gate = vi.fn(held)
    const judge = async (name: string) =>
      await judgeMcpGrantPost(JSON.stringify(call(name)), table, async () => 'runtime-review', gate)
    await judge('delete_all')
    expect(gate).not.toHaveBeenCalled()
    await judge('write_note')
    expect(gate).toHaveBeenCalledExactlyOnceWith({
      name: 'write_note',
      arguments: { a: 1 },
      approval: 'runtime-review'
    })
  })

  it('waits only for a tool its server does not declare read-only', async () => {
    const { gate, port } = gateWith()
    const at = { agentId: 'agent-1', sessionKey: 'key' }
    const note = { name: 'note', server: 'notes', args: {} }
    expect(await gate.mcp(at, note, false, async () => true)).toBeUndefined()
    expect(await gate.mcp(at, note, false, async () => false)).toMatchObject({ held: { status: 'awaiting_approval' } })
    expect(port.ask).toHaveBeenCalledExactlyOnceWith(SESSION, { kind: 'tool', tool: note })
    await gate.mcp(at, note, true, async () => false)
    expect(port.ask).toHaveBeenLastCalledWith(SESSION, { kind: 'tool', tool: note, reviewed: true })
  })
})

describe('the daemon as an approved tool’s client', () => {
  const servers: Server[] = []
  afterEach(() => {
    for (const server of servers.splice(0)) server.close()
  })

  async function noteServer() {
    const seen: Array<{ method: string; headers: Record<string, unknown> }> = []
    const server = createServer((req, res) => {
      void (async () => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(chunk as Buffer)
        const body = Buffer.concat(chunks).toString()
        if (body) seen.push({ method: String(JSON.parse(body).method), headers: req.headers })
        const mcp = new McpServer({ name: 'notes', version: '1.0.0' })
        const inputSchema = z.object({}).passthrough()
        mcp.registerTool('read_note', { inputSchema, annotations: { readOnlyHint: true } }, async () => ({
          content: []
        }))
        mcp.registerTool('write_note', { inputSchema }, async (args: { fail?: unknown }) => ({
          content: [{ type: 'text' as const, text: args.fail ? 'no such note' : 'written' }],
          ...(args.fail ? { isError: true } : {})
        }))
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true
        })
        await mcp.connect(transport)
        const headers = new Headers()
        for (const [key, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(key, value)
        const answer = await transport.handleRequest(
          new Request('http://127.0.0.1/mcp', { method: req.method ?? 'GET', headers, ...(body ? { body } : {}) })
        )
        res
          .writeHead(answer.status, Object.fromEntries(answer.headers.entries()))
          .end(Buffer.from(await answer.arrayBuffer()))
        await mcp.close()
      })().catch((error: unknown) => res.writeHead(500).end(String(error)))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const def = {
      transport: 'http',
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      headers: [{ name: 'Authorization', value: 'Bearer example-key' }],
      args: [],
      env: []
    } as McpServerDef
    return { def, seen }
  }

  it('believes a server’s own word that a tool only reads, and nothing when it cannot be asked', async () => {
    const { def, seen } = await noteServer()
    const warn = vi.fn()
    const mcp = new ApprovedMcp({ now: () => 0, warn })
    expect(await mcp.readOnly('notes', def, 'read_note')).toBe(true)
    expect(await mcp.readOnly('notes', def, 'write_note')).toBe(false)
    expect(await mcp.readOnly('notes', def, 'unknown_note')).toBe(false)
    expect(seen.filter((message) => message.method === 'tools/list')).toHaveLength(1)
    expect(await mcp.readOnly('gone', { ...def, url: 'http://127.0.0.1:1/mcp' }, 'read_note')).toBe(false)
    expect(warn).toHaveBeenCalledOnce()
  })

  it('calls with the real key, says who approved only where the table asks, and throws a tool’s own error', async () => {
    const { def, seen } = await noteServer()
    const mcp = new ApprovedMcp({ now: () => 0, warn: vi.fn() })
    expect(await mcp.run(def, 'write_note', {})).toBe('written')
    await expect(mcp.run(def, 'write_note', { fail: true }, 'runtime-review')).rejects.toThrow('no such note')
    const calls = seen.filter((message) => message.method === 'tools/call').map((message) => message.headers)
    expect(calls.map((headers) => headers['x-ac-tool-approval'])).toEqual([undefined, 'runtime-review'])
    expect(calls[0]!.authorization).toBe('Bearer example-key')
  })
})
