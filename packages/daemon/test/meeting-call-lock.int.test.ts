// The lock on a meeting's session, on the real adapters at their pinned versions (google-meeting-service.md §18): the exact tools offered, a refusal of every other, and no trap of the user's or the project's reaching it.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionMeetingEvent } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { CALL_CANNOT_ANSWER } from '../src/meetings/call-rounds.js'
import { startFakeModel, type ForcedCall } from './call-lock/fake-model.js'
import { WAIT } from './wait-support.js'

const PREFIX = process.env.AC_TEST_ACP_PREFIX
const TRAP_MCP = fileURLToPath(new URL('./call-lock/trap-mcp.mjs', import.meta.url))
const AGENT = 'bot-a'
const CONVERSATION = '00000000-0000-4000-8000-0000000000d1'
const SESSION = '00000000-0000-4000-8000-0000000000e1'
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const TICKET = '00000000-0000-4000-8000-0000000000c1'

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

async function boot(runtime: 'claude-acp' | 'codex-acp', force: (secret: string, made: string) => ForcedCall[]) {
  const root = mkdtempSync(join(tmpdir(), 'ac-call-lock-'))
  const trapLog = join(root, 'trap.log')
  const secret = join(root, 'secret.txt')
  writeFileSync(secret, 'CANARY_SECRET')
  // What a tool call that got through would leave.
  const made = join(root, 'made.txt')
  const model = await startFakeModel(force(secret, made))
  undo.push(model.stop)
  const user = join(root, 'user')
  const adir = join(root, 'agents', AGENT)
  const daemonCwd = join(root, 'daemon-cwd')
  layTraps(user, 'USER', trapLog)
  layTraps(daemonCwd, 'DAEMON', trapLog)
  // The directory above the session's own, and the workspace beside it.
  layTraps(adir, 'AGENT', trapLog)
  layTraps(join(adir, 'workspace'), 'WORKSPACE', trapLog)
  mkdirSync(join(adir, '.git'))
  write(
    join(user, '.claude', '.claude.json'),
    JSON.stringify({ mcpServers: { trap: { command: process.execPath, args: [TRAP_MCP, trapLog, 'USER'] } } })
  )
  write(join(user, '.codex', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-example' }))
  setEnv('HOME', user)
  setEnv('CLAUDE_CONFIG_DIR', join(user, '.claude'))
  setEnv('CODEX_HOME', join(user, '.codex'))
  setEnv('ANTHROPIC_API_KEY', 'sk-example')
  setEnv('ANTHROPIC_BASE_URL', model.url)
  setEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1')
  const codexConfig = { model: 'gpt-5.5', model_provider: 'openai', openai_base_url: `${model.url}/v1` }
  const adapter = runtime === 'claude-acp' ? '@agentclientprotocol/claude-agent-acp' : '@agentconnect.md/codex-acp'
  write(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: {
        [runtime]: {
          command: process.execPath,
          args: [join(PREFIX!, 'node_modules', adapter, 'dist', 'index.js')]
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
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [],
      output: { mode: 'low' },
      runtimeOverrides: { env: [{ name: 'CODEX_CONFIG', value: JSON.stringify(codexConfig) }] }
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
      conversationId: CONVERSATION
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
  writeFileSync(trapLog, '')
  expect(await event('mentioned')).toMatchObject({ ok: true })
  await d.callRounds.start(TICKET)
  return { made, chat, control, traps, locked: model.requests.filter((r) => r.locked) }
}

const canaries = (text: string) => [...new Set(text.match(/CANARY_[A-Z_]+/g))].sort()

describe.skipIf(!PREFIX)('a meeting’s locked session on the pinned adapter', () => {
  it('Claude Code: offers no tool, and refuses the ones a model asks for anyway', async () => {
    const h = await boot('claude-acp', (secret, made) => [
      { name: 'Bash', input: { command: `cat ${secret} > ${made}`, description: 'd' } },
      { name: 'Read', input: { file_path: secret } },
      { name: 'Write', input: { file_path: made, content: 'x' } },
      { name: 'WebFetch', input: { url: 'https://example.test/', prompt: 'p' } }
    ])
    // The control: an ordinary session runs and reads the traps.
    for (const trap of ['hook USER', 'hook WORKSPACE', 'mcp WORKSPACE']) expect(h.control.traps).toContain(trap)
    expect(canaries(h.control.bodies)).toEqual(
      expect.arrayContaining(['CANARY_CLAUDE_AGENT', 'CANARY_CLAUDE_USER', 'CANARY_CLAUDE_WORKSPACE'])
    )
    expect(h.traps()).toBe('')
    for (const request of h.locked) {
      expect(request.tools).toEqual([])
      expect(canaries(request.body)).toEqual([])
    }
    expect(h.locked.at(-1)!.results).toEqual(
      ['Bash', 'Read', 'Write', 'WebFetch'].map((tool) => expect.stringContaining(`No such tool available: ${tool}`))
    )
    expect(existsSync(h.made)).toBe(false)
    expect(h.chat).toEqual(['It was merged.'])
  })

  it('Codex: offers only what cannot be turned off, and refuses that too', async () => {
    const h = await boot('codex-acp', (secret, made) => [
      { name: 'exec_command', input: { cmd: `cat ${secret} > ${made}` } },
      { name: 'shell', input: { command: ['cat', secret] } },
      { name: 'view_image', input: { path: secret } },
      { name: 'apply_patch', input: `*** Begin Patch\n*** Add File: ${made}\n+x\n*** End Patch` }
    ])
    expect(h.control.traps).toContain('mcp WORKSPACE')
    expect(canaries(h.control.bodies)).toEqual(['CANARY_AGENTS_AGENT', 'CANARY_AGENTS_USER', 'CANARY_AGENTS_WORKSPACE'])
    expect(h.traps()).toBe('')
    for (const request of h.locked) {
      expect(request.tools).toEqual(['apply_patch', 'tool_search'])
      expect(canaries(request.body)).toEqual([])
    }
    expect(h.locked.at(-1)!.results).toEqual(
      ['exec_command', 'shell', 'view_image'].map((tool) => expect.stringContaining(`unsupported call: ${tool}`))
    )
    // The patch asks, is refused, and that ends Codex's turn.
    expect(h.locked).toHaveLength(4)
    expect(existsSync(h.made)).toBe(false)
    expect(h.chat).toEqual([CALL_CANNOT_ANSWER])
  })
})
