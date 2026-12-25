// Approvals in a running daemon (google-meeting-service.md §8.5, §9.3): from a held tool over the wire's two requests to the tool that then runs.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MEETING_SERVICE_FEATURE, type MeetingApprovalDecision } from '@agentconnect.md/protocol'
import { meetingApprovalDecision, meetingApprovals } from '../src/cp/control/session.js'
import { buildCpClientDeps } from '../src/cp/cp-client-deps.js'
import { Daemon } from '../src/daemon.js'
import { executeTool } from '../src/mcp/ops.js'
import { sessionKey } from '../src/store/local-store.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const AT = { agentId: AGENT, meetingId: MEETING }
const KEY = sessionKey('webchat', 'm1', 'm1', AGENT)

const daemons: Daemon[] = []
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
})

async function boot() {
  const root = mkdtempSync(join(tmpdir(), 'ac-meeting-appr-'))
  const runtimes = { 'claude-acp': { command: 'node', args: ['unused'] } }
  writeFileSync(join(root, 'config.json'), JSON.stringify({ version: 1, controlPlane: { enabled: false }, runtimes }))
  const dir = join(root, 'agents', 'nova')
  mkdirSync(dir, { recursive: true })
  const workspace = { mode: 'from-scratch', path: join(dir, 'workspace') }
  const agent = { id: AGENT, name: 'nova', status: 'active', runtime: 'claude-acp', workspace, integrations: [] }
  writeFileSync(join(dir, 'agent.json'), JSON.stringify(agent))
  const daemon = new Daemon({ root, hostFactory: () => ({ __started: true, start: vi.fn(), stop: vi.fn() }) as never })
  daemons.push(daemon)
  await daemon.start()
  const d = daemon as any
  const cp: Record<string | symbol, unknown> = {
    supportsServerFeature: (feature: string) => feature === MEETING_SERVICE_FEATURE
  }
  d.cpClient = new Proxy(cp, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  // The meeting service, as the daemon's client reads it.
  const call = { state: 'in_call', outsiders: 'some' as string | undefined }
  const chat: string[] = []
  d.meetingServiceClient.call = async (_target: unknown, name: string, args: Record<string, unknown>) => {
    if (name === 'sendChat') return chat.push(String(args.text)) && { ok: true, result: {} }
    const result = {
      meetingId: MEETING,
      state: call.state,
      createdAt: '2026-12-24T10:00:00.000Z',
      restarts: 0,
      transcript: 'live',
      recording: 'recording',
      ...(call.state === 'in_call'
        ? { call: { people: [], sharing: [], speaking: [], ...(call.outsiders ? { outsiders: call.outsiders } : {}) } }
        : {})
    }
    return { ok: true, result }
  }
  await d.store.upsertSession({
    key: KEY,
    agentId: AGENT,
    platform: 'webchat',
    channel: 'm1',
    thread: 'm1',
    acpSessionId: 'acp-1',
    state: 'idle',
    lastDeliveredTs: null,
    updatedAt: 1
  })
  await d.store.meetingService.openSession({ ...AT, sessionKey: KEY, hosted: 'ours', notesArtifactId: 'notes-1' }, 1)

  const deps = buildCpClientDeps(d.cpClientDepsHost(root, 'wss://cp.example.test', () => {}))
  const wired = async (handler: typeof meetingApprovals, payload: unknown) =>
    await new Promise<any>((resolve, reject) => {
      const wire = {
        reply: (_frame: unknown, _type: string, result: unknown) => resolve(result),
        sendError: (_id: string, _code: string, message: string) => reject(new Error(message)),
        log: d.log
      }
      void handler({ id: 'f1', payload } as never, deps as never, wire as never)
    })
  const listed = async () => (await wired(meetingApprovals, AT)).approvals as any[]
  const decide = async (approvalId: string, more: Partial<MeetingApprovalDecision> = {}) =>
    await wired(meetingApprovalDecision, {
      ...AT,
      approvalId,
      decision: 'approve',
      userId: 'user-1',
      agentRule: false,
      ...more
    })
  const tool = { name: 'writeMemory', description: '', inputSchema: { type: 'object', properties: {} } }
  const ctx = { agentId: AGENT, platform: 'webchat', isDm: false, channel: 'm1', thread: 'm1', deliveryThread: 'm1' }
  const write = async (text: string) =>
    (await executeTool(
      { ...ctx, tools: [tool] } as never,
      'writeMemory',
      { path: 'notes.md', content: text },
      {
        ...d.mcp.deps,
        canRun: () => true
      }
    )) as any
  return { d, call, chat, listed, decide, write }
}

describe('a meeting’s approvals in a running daemon', () => {
  it('holds a change while somebody from outside is there, and makes it once a member approved', async () => {
    const { d, chat, listed, decide, write } = await boot()
    const run = vi.spyOn(d.mcp, 'runApproved').mockResolvedValue({ saved: true })
    const held = await write('Launch on 12 January')
    expect(held).toMatchObject({ status: 'awaiting_approval' })
    await vi.waitFor(() =>
      expect(chat).toEqual([expect.stringMatching(/^An action needs approval .*\/notes\/notes-1$/)])
    )
    const [shown] = await listed()
    expect(shown).toMatchObject({ id: held.approvalId, state: 'pending', kind: 'tool', tool: { name: 'writeMemory' } })
    expect(run).not.toHaveBeenCalled()
    expect(await decide(shown.id)).toEqual({ ok: true, state: 'approved' })
    await vi.waitFor(async () => expect((await listed())[0].state).toBe('done'))
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agentId: AGENT, channel: 'm1' }),
      'writeMemory',
      { path: 'notes.md', content: 'Launch on 12 January' },
      expect.any(Function)
    )
    expect(await decide(shown.id)).toMatchObject({ ok: false, code: 'settled', state: 'done' })
  })

  it('counts marks that are not read as somebody from outside, and asks nobody once the call is over', async () => {
    const { call, listed, write } = await boot()
    call.outsiders = undefined
    expect(await write('one')).toMatchObject({ status: 'awaiting_approval' })
    call.outsiders = 'none'
    await write('two').catch(() => undefined)
    call.state = 'ended'
    await write('three').catch(() => undefined)
    expect(await listed()).toHaveLength(1)
  })

  it('knows a person’s turn from the automatic one after the call', async () => {
    const { d, call, listed, write } = await boot()
    call.state = 'ended'
    const turn = (source: 'user' | 'system') => ({
      msg: { source, platform: 'webchat', sender: { id: source === 'user' ? 'user-1' : 'meeting' } }
    })
    d.activeGateEntries.set(KEY, turn('system'))
    await expect(write('one')).rejects.toThrow('the call is over')
    d.activeGateEntries.set(KEY, turn('user'))
    const error = await write('two').then(
      () => '',
      (e: Error) => e.message
    )
    expect(error).not.toContain('the call is over')
    d.activeGateEntries.delete(KEY)
    expect(await listed()).toEqual([])
  })

  it('runs an approved MCP tool only while the agent’s setting does not ask for more than it had', async () => {
    const { d } = await boot()
    d.agents.get(AGENT).mcpServers = ['notes']
    vi.spyOn(d, 'mcpDefsForAgent').mockReturnValue({ notes: { transport: 'http', url: 'https://mcp.example.test' } })
    const ran = vi.spyOn(d.approvedMcp, 'run').mockResolvedValue('written')
    const under = async (list: 'allow' | 'approval' | 'ask' | 'block', reviewed?: true) => {
      const toolDecisions = { allow: [], approval: [], ask: [], block: [], [list]: ['write_note'] }
      vi.spyOn(d, 'restrictedMcpDefs').mockReturnValue(new Map([['notes', { toolDecisions }]]))
      ran.mockClear()
      const tool = { name: 'write_note', server: 'notes', args: {} }
      const said = await d
        .runApprovedTool({ ...AT, sessionKey: KEY, hosted: 'ours' }, { kind: 'tool', tool, reviewed })
        .catch((error: Error) => error.message)
      return ran.mock.calls.length > 0 ? { sent: ran.mock.calls[0]![3] } : said
    }
    expect(await under('allow')).toEqual({ sent: undefined })
    expect(await under('approval', true)).toEqual({ sent: 'runtime-review' })
    expect(await under('approval')).toContain('now asks first')
    expect(await under('ask')).toContain('now asks first')
    expect(await under('ask', true)).toContain('now asks first')
    expect(await under('block')).toContain('is blocked')
  })

  it('drops what waits when the call ends', async () => {
    const { d, listed, write } = await boot()
    await write('one')
    await d.meetingApprovals.drop(AT)
    expect((await listed())[0].state).toBe('dropped')
  })

  it('shows what the runtime asks in the meeting’s session, says so in the chat, and settles it by the agent’s rule', async () => {
    const { d, chat, listed, decide } = await boot()
    const id = '00000000-0000-4000-8000-0000000000c1'
    await d.store.createPermissionRequest({
      id,
      agentId: AGENT,
      sessionId: 'acp-1',
      createdAt: Date.now(),
      requesterId: null,
      requesterName: null,
      command: 'run the tests',
      status: 'pending',
      resolvedAt: null
    })
    await d.announceMeetingRequest(AGENT, 'acp-1', id)
    await d.announceMeetingRequest(AGENT, 'acp-other', id)
    await vi.waitFor(() => expect(chat).toEqual([expect.stringMatching(/^An action needs approval /)]))
    expect((await listed())[0]).toMatchObject({ id, kind: 'runtime', runtime: { command: 'run the tests' } })
    expect(await decide(id)).toMatchObject({ ok: false, code: 'not_allowed' })
    const decided = vi.spyOn(d.permissions, 'decideEditorPermission').mockResolvedValue({ ok: true })
    expect(await decide(id, { agentRule: true, userName: 'Alex' })).toEqual({ ok: true, state: 'approved' })
    expect(decided).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: id, decision: 'allow', decidedBy: 'user:user-1', decidedByName: 'Alex' })
    )
  })
})
