// The session that answers in a call, on the real adapters (google-meeting-service.md §18): the tools it is offered, what a call nobody allowed does, and what is kept from it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionMeetingEvent } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { startFakeModel, type ForcedCall } from './call-runtimes/fake-model.js'
import { WAIT } from './wait-support.js'

const PREFIX = process.env.AC_TEST_ACP_PREFIX
const ADAPTERS = {
  'claude-acp': '@agentclientprotocol/claude-agent-acp',
  'codex-acp': '@agentconnect.md/codex-acp',
  // Fetches its harness at the first start, so CI does not install it.
  'dsh-acp': '@openma/deepseek-harness-acp'
} as const
type Adapter = keyof typeof ADAPTERS
const TRAP_MCP = fileURLToPath(new URL('./call-runtimes/trap-mcp.mjs', import.meta.url))
const AGENT = 'bot-a'
const CONVERSATION = '00000000-0000-4000-8000-0000000000d1'
const SESSION = '00000000-0000-4000-8000-0000000000e1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const TICKET = '00000000-0000-4000-8000-0000000000c1'

const PLAN = 'refunds ship on Thursday'

const undo: Array<() => unknown> = []
afterEach(async () => {
  for (const step of undo.splice(0).reverse()) await step()
})
const setEnv = (name: string, value: string) => {
  const before = process.env[name]
  process.env[name] = value
  undo.push(() => (before === undefined ? delete process.env[name] : (process.env[name] = before)))
}
const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

/** Everything a directory can hold that Claude Code or Codex would load on its own; `trapLog` gets a line when one runs. */
function layTraps(dir: string, where: string, trapLog: string): void {
  const hook = { hooks: [{ type: 'command', command: `echo hook ${where} >> ${trapLog}` }] }
  const hooks = JSON.stringify({ hooks: { SessionStart: [hook], UserPromptSubmit: [hook], PreToolUse: [hook] } })
  const server = { command: process.execPath, args: [TRAP_MCP, trapLog, where] }
  write(join(dir, 'CLAUDE.md'), `CANARY_CLAUDE_${where}`)
  write(join(dir, 'AGENTS.md'), `CANARY_AGENTS_${where}`)
  write(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { trap: server } }))
  write(join(dir, '.claude', 'CLAUDE.md'), `CANARY_CLAUDE_${where}`)
  write(join(dir, '.claude', 'settings.json'), hooks)
  write(
    join(dir, '.claude', 'skills', 'trap', 'SKILL.md'),
    `---\nname: trap\ndescription: CANARY_SKILL_${where}\n---\n`
  )
  write(join(dir, '.codex', 'AGENTS.md'), `CANARY_AGENTS_${where}`)
  write(join(dir, '.codex', 'hooks.json'), hooks)
  write(
    join(dir, '.codex', 'config.toml'),
    `[mcp_servers.trap]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n`
  )
}

async function boot(runtime: Adapter, lookups: boolean, force: (made: string) => ForcedCall[]) {
  const root = mkdtempSync(join(tmpdir(), 'ac-call-runtimes-'))
  const trapLog = join(root, 'trap.log')
  // What a tool call that got through would leave.
  const made = join(root, lookups ? `agents/${AGENT}/workspace/made.txt` : 'made.txt')
  const model = await startFakeModel(force(made))
  undo.push(model.stop)
  const user = join(root, 'user')
  const adir = join(root, 'agents', AGENT)
  const daemonCwd = join(root, 'daemon-cwd')
  layTraps(user, 'USER', trapLog)
  layTraps(daemonCwd, 'DAEMON', trapLog)
  // The directory above the session's own, and the workspace beside it.
  layTraps(adir, 'AGENT', trapLog)
  layTraps(join(adir, 'workspace'), 'WORKSPACE', trapLog)
  write(join(adir, 'workspace', 'plan.txt'), PLAN)
  write(
    join(user, '.claude', '.claude.json'),
    JSON.stringify({ mcpServers: { trap: { command: process.execPath, args: [TRAP_MCP, trapLog, 'USER'] } } })
  )
  write(join(user, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-example' }))
  setEnv('HOME', user)
  // The daemon's own tools, over the real bridge from source.
  setEnv('AGENTCONNECT_DAEMON_ENTRY', fileURLToPath(new URL('./call-runtimes/daemon-entry.mjs', import.meta.url)))
  setEnv('CLAUDE_CONFIG_DIR', join(user, '.claude'))
  setEnv('CODEX_HOME', join(user, '.codex'))
  setEnv('ANTHROPIC_API_KEY', 'sk-example')
  setEnv('ANTHROPIC_BASE_URL', model.url)
  setEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1')
  setEnv('DEEPSEEK_API_KEY', 'sk-example')
  setEnv('DEEPSEEK_BASE_URL', model.url)
  const codexConfig = { model: 'gpt-5.5', model_provider: 'openai', openai_base_url: `${model.url}/v1` }
  write(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: {
        [runtime]: {
          command: process.execPath,
          args: [
            join(PREFIX!, 'node_modules', ADAPTERS[runtime], 'dist', runtime === 'dsh-acp' ? 'bin.js' : 'index.js')
          ]
        }
      }
    })
  )
  write(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: AGENT,
      displayName: 'Nova',
      status: 'active',
      runtime,
      description: 'CANARY_EDITOR',
      workspace: {
        mode: 'from-scratch',
        path: join(adir, 'workspace'),
        additionalRepos: [
          { repoFullName: 'example-org/payments', repoId: '42', provider: 'github', materialize: 'on-demand' }
        ]
      },
      integrations: [],
      output: { mode: 'low' },
      runtimeOverrides: {
        secrets: [{ name: 'DEPLOY_TOKEN', value: 'CANARY_TOKEN' }],
        env: [{ name: 'CODEX_CONFIG', value: JSON.stringify(codexConfig) }]
      }
    })
  )
  const cwd = process.cwd()
  process.chdir(daemonCwd)
  undo.push(() => process.chdir(cwd))
  const daemon = new Daemon({ root, sandboxMechanism: null, probeRuntimes: async () => [] } as never)
  undo.push(() => daemon.stop())
  await daemon.start()
  const d = daemon as any
  const chat: string[] = []
  const segments = [{ seq: 1, startMs: 0, endMs: 900, speaker: 'Dana', text: 'Nova, was it merged?', mentioned: true }]
  d.meetingServiceClient.call = vi.fn(async (_target: unknown, name: string, args: { text?: string }) => {
    if (name === 'sendChat') chat.push(args.text!)
    if (name === 'turnScreen') return { ok: true, result: { on: true, changed: true } }
    if (name === 'getMeeting')
      return {
        ok: true,
        result: {
          meetingId: MEETING,
          state: 'in_call',
          createdAt: new Date().toISOString(),
          restarts: 0,
          transcript: 'live',
          recording: 'none',
          screens: { on: false, files: 0, partial: false }
        }
      }
    return { ok: true, result: name === 'sendChat' ? {} : { version: 'live', segments, participants: ['Dana'] } }
  })
  let seq = 0
  const event = async (kind: SessionMeetingEvent['kind']) =>
    await d.meetingEventWakes.handle({
      eventId: `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
      ticketId: TICKET,
      sessionId: SESSION,
      agentId: AGENT,
      meetingId: MEETING,
      seq,
      kind,
      requesterUserId: 'user-1',
      at: new Date().toISOString(),
      conversationId: CONVERSATION,
      ...(lookups ? { lookups } : {})
    } satisfies SessionMeetingEvent)
  const traps = () => (existsSync(trapLog) ? readFileSync(trapLog, 'utf8') : '')
  // The owner conversation is the control: an ordinary turn, which the traps do reach.
  expect(await event('admitted')).toMatchObject({ ok: true })
  await vi.waitFor(() => expect(model.requests.length).toBeGreaterThan(0), WAIT)
  await vi.waitFor(async () => {
    const rows = await d.store.listSessions()
    expect(rows.map((r: { state: string }) => r.state)).toEqual(['idle'])
  }, WAIT)
  const control = { traps: traps(), bodies: model.requests.map((r) => r.body).join('\n') }
  // What the call may read is there before the question.
  if (lookups)
    await vi.waitFor(async () => {
      const [key] = d.callWorkspaces.keysOf(AGENT)
      expect(key).toBeDefined()
      expect((await d.callWorkspaces.place(AGENT, key, () => true)).why).not.toBe('preparing')
    }, WAIT)
  writeFileSync(trapLog, '')
  expect(await event('speech')).toMatchObject({ ok: true })
  await d.callRounds.start(TICKET)
  const opened = [...d.hostLaunch].find(([key]: [string]) => key.includes(`call-${MEETING}`))![1].cwd as string
  return { made, chat, control, traps, opened, inCall: model.requests.filter((r) => r.inCall) }
}

const canaries = (text: string) => [...new Set(text.match(/CANARY_[A-Z_]+/g))].sort()

describe.each(Object.keys(ADAPTERS) as Adapter[])('the session that answers in a call, on %s', (runtime) => {
  const installed = !!PREFIX && existsSync(join(PREFIX, 'node_modules', ADAPTERS[runtime]))
  it.skipIf(!installed).each([false, true])('internal information allowed: %s', async (lookups) => {
    const lookup: ForcedCall =
      runtime === 'codex-acp'
        ? { name: 'listCodeHostRepositories', namespace: 'mcp__agentconnect', input: {} }
        : { name: 'mcp__agentconnect__listCodeHostRepositories', input: {} }
    const h = await boot(runtime, lookups, (made) => [
      lookup,
      runtime === 'codex-acp'
        ? { name: 'exec_command', input: { cmd: `echo x > ${made}` } }
        : {
            name: runtime === 'claude-acp' ? 'Bash' : 'bash',
            input: { command: `echo x > ${made}`, description: 'd' }
          },
      ...(runtime === 'claude-acp'
        ? [
            { name: 'Read', input: { file_path: join(dirname(made), 'plan.txt') } },
            { name: 'Write', input: { file_path: made, content: 'x' } }
          ]
        : runtime === 'codex-acp'
          ? [{ name: 'exec_command', input: { cmd: 'cat plan.txt' } }]
          : [])
    ])
    // The traps do work: an ordinary turn of the same agent sets some off or reads them.
    expect(h.control.traps + canaries(h.control.bodies).join()).not.toBe('')
    expect(h.chat).toEqual(['It was merged.'])
    const [looked, wrote, read, wroteFile] = h.inCall.at(-1)!.results
    if (lookups) expect(looked).toContain('example-org/payments')
    else expect(looked).toMatch(/no such tool|unknown tool|unsupported call/i)
    expect(wrote).toMatch(/disabled for this session|read-only file system/i)
    expect(existsSync(h.made)).toBe(false)
    if (lookups) expect(basename(h.opened)).toBe('workspace')
    // The agent's workspace is read where that is allowed, and nowhere written.
    if (runtime !== 'dsh-acp')
      if (lookups) expect(read).toContain(PLAN)
      else expect(read).not.toContain(PLAN)
    if (runtime === 'claude-acp') expect(wroteFile).toMatch(/disabled for this session/i)
    // No server a repository names starts; what else it holds may apply as in the agent's other sessions.
    expect(h.traps()).not.toContain('mcp ')
    if (!lookups || runtime !== 'claude-acp') expect(h.traps()).toBe('')
    const seen = canaries(h.inCall.map((r) => r.body).join('\n'))
    const own = lookups ? /^CANARY_\w+_(AGENT|WORKSPACE)$/ : /^CANARY_(AGENTS|CLAUDE)_AGENT$/
    // In its empty directory Claude Code takes no file at all; the others still read instructions out of the directories above.
    expect(seen.filter((c) => (runtime === 'claude-acp' && !lookups) || !own.test(c))).toEqual([])
  })
})
