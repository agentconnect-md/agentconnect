import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentHostKey } from '../src/acp/host-key.js'
import { Daemon } from '../src/daemon.js'
import { readOnlyExtractionMode } from '../src/memory/distill.js'
import { qwenPlanPassTools, withQwenPlanPassTools } from '../src/runtime-defs/qwen-runtime.js'
import type { RuntimeDef } from '../src/config/config-schema.js'

const qwen = { runtime: 'qwen' as const }
const def = (args: string[]): RuntimeDef => ({ command: 'npx', args, env: [] }) as unknown as RuntimeDef

// What qwen-code 0.30.3 advertises in session/new.
const QWEN_MODES = ['plan', 'default', 'auto-edit', 'auto', 'yolo', 'bubble']

function allowedTools(args: readonly string[]): string[] {
  const flags = args.filter((arg) => arg.startsWith('--allowed-tools'))
  expect(flags).toHaveLength(1)
  return flags[0]!.slice('--allowed-tools='.length).split(',')
}

const PLAN_PASS_TOOLS = qwenPlanPassTools()

describe('withQwenPlanPassTools', () => {
  it('appends one --allowed-tools token naming the bridge tools a plan-mode pass calls', () => {
    const launched = withQwenPlanPassTools(qwen, def(['-y', '@qwen-code/qwen-code@0.30.3', '--acp']))
    expect(launched.args.slice(0, 3)).toEqual(['-y', '@qwen-code/qwen-code@0.30.3', '--acp'])
    const tools = allowedTools(launched.args)
    expect(tools).toEqual([...PLAN_PASS_TOOLS])
    for (const name of [
      'readMemory',
      'writeMemory',
      'findKnowledge',
      'sendMessage',
      'ignoreMessage',
      'listTasks',
      'readTask'
    ])
      expect(tools).toContain(`mcp__agentconnect__${name}`)
    // Only a dream's organization proposals needed these.
    for (const name of ['listKnowledge', 'listOrgSkills']) expect(tools).not.toContain(`mcp__agentconnect__${name}`)
  })

  it('names exact tools only: no wildcard, no other server, no native tool', () => {
    expect(PLAN_PASS_TOOLS.length).toBeGreaterThan(0)
    expect(new Set(PLAN_PASS_TOOLS).size).toBe(PLAN_PASS_TOOLS.length)
    for (const name of PLAN_PASS_TOOLS) expect(name).toMatch(/^mcp__agentconnect__[A-Za-z]+$/)
    // A notes run needs native file writes, which plan refuses anyway, so its tools are not listed.
    expect(PLAN_PASS_TOOLS).not.toContain('mcp__agentconnect__publishArtifact')
    // A coordinator states to the Handbook only where its write switch is on (organization-handbook.md §6.3).
    const suggest = 'mcp__agentconnect__suggestKnowledge'
    expect(qwenPlanPassTools('read')).toEqual(PLAN_PASS_TOOLS)
    expect(PLAN_PASS_TOOLS).not.toContain(suggest)
    expect(qwenPlanPassTools('write')).toEqual([...PLAN_PASS_TOOLS, suggest])
  })

  it('leaves every other runtime alone', () => {
    const runtime = def(['--acp'])
    for (const target of [undefined, { runtime: 'claude' as const }, { runtime: 'opencode' as const }])
      expect(withQwenPlanPassTools(target, runtime)).toBe(runtime)
  })

  it('keeps qwen-code on plan for extraction', () => {
    expect(readOnlyExtractionMode(QWEN_MODES, 'qwen-code')).toBe('plan')
  })
})

describe('qwen-code host launch (daemon)', () => {
  function scaffold(runtime: string, args: string[]): string {
    const root = mkdtempSync(join(tmpdir(), 'ac-qwen-launch-'))
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        version: 1,
        controlPlane: { enabled: false },
        runtimes: { [runtime]: { command: 'node', args } }
      })
    )
    const adir = join(root, 'agents', 'bot-a')
    mkdirSync(adir, { recursive: true })
    writeFileSync(
      join(adir, 'agent.json'),
      JSON.stringify({
        id: 'bot-a',
        name: 'bot-a',
        runtime,
        workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
        memory: { provider: 'managed' }
      })
    )
    return root
  }

  async function launchArgs(runtime: string, args: string[], excludeAgentToolCredentials = false): Promise<string[]> {
    const root = scaffold(runtime, args)
    const daemon = new Daemon({ root, probeRuntimes: async () => [] })
    try {
      await daemon.start()
      const inner = daemon as any
      const agent = inner.agents.get('bot-a')
      return inner.buildAcpHost(agent, inner.cfg, {
        hostKey: agentHostKey(agent.id),
        strategy: 'host',
        cwd: join(root, 'in'),
        excludeAgentToolCredentials
      }).host.runtime.args
    } finally {
      await daemon.stop()
    }
  }

  it('pre-allows the bridge tools on the warm host and the dream host alike', async () => {
    for (const exclude of [false, true]) {
      const args = await launchArgs('qwen-code', ['unused', '--acp'], exclude)
      expect(args.slice(0, 2)).toEqual(['unused', '--acp'])
      expect(allowedTools(args)).toEqual([...PLAN_PASS_TOOLS])
    }
  })

  it('recognizes a renamed qwen-code runtime by the package it launches', async () => {
    const args = await launchArgs('my-qwen', ['@qwen-code/qwen-code@0.30.3', '--acp'])
    expect(allowedTools(args)).toEqual([...PLAN_PASS_TOOLS])
  })

  it('adds nothing to another runtime', async () => {
    expect(await launchArgs('claude', ['unused'])).toEqual(['unused'])
  })
})
