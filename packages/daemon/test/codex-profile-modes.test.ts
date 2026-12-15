import { describe, expect, it, vi } from 'vitest'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  McpServer,
  RequestPermissionRequest,
  SessionConfigOption,
  SessionUpdate
} from '@agentclientprotocol/sdk/unstable'
import { AcpHost } from '../src/acp/acp-host.js'
import { CODEX_PROFILE_MODES, applyCodexPermissionProfile } from '../src/acp/codex-permission-profiles.js'
import { CodexProfileModes } from '../src/acp/codex-profile-modes.js'
import type { Logger } from '../src/log.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeAgent = join(here, 'fixtures', 'fake-acp-agent.mjs')

const FULL_ACCESS = CODEX_PROFILE_MODES['agent-full-access']!
const WORKSPACE = CODEX_PROFILE_MODES.agent!
const BUILT_IN = ['read-only', 'workspace-write', 'agent', 'agent-full-access']

const server = (name: string): McpServer => ({ name, command: '/usr/bin/true', args: [], env: [] })

const mcpCall = (toolCallId: string, server: string): SessionUpdate => ({
  sessionUpdate: 'tool_call',
  toolCallId,
  title: `${server}: run`,
  kind: 'execute',
  status: 'pending',
  rawInput: { server, tool: 'run', arguments: {} }
})

const options = [
  { optionId: 'approved', name: 'Allow', kind: 'allow_once' as const },
  { optionId: 'approved-for-session', name: 'Allow for this session', kind: 'allow_always' as const },
  { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' as const }
]

const mcpApproval = (toolCallId: string, rawInput?: unknown): RequestPermissionRequest => ({
  sessionId: 's1',
  toolCall: { toolCallId, ...(rawInput === undefined ? {} : { rawInput }) },
  options,
  _meta: { is_mcp_tool_approval: true }
})

const escalation: RequestPermissionRequest = {
  sessionId: 's1',
  toolCall: { toolCallId: 'exec-1', kind: 'execute' },
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
  ]
}

const skillInstall = {
  sessionId: 's1',
  mode: 'form' as const,
  message: 'Codex needs your input to continue.',
  requestedSchema: {
    type: 'object' as const,
    properties: { skill_mcp_dependency_install: { type: 'string' as const } }
  }
}

function modes(log?: Logger) {
  return new CodexProfileModes({ modes: CODEX_PROFILE_MODES, ...(log ? { log } : {}) })
}

// A session/new or session/load response `_meta` naming the servers the adapter skipped.
const reported = (...skippedMcpServers: string[]) => ({ codex: { skippedMcpServers } })

describe('CodexProfileModes', () => {
  it('shows the offered profile modes under the Codex mode ids they stand in for, and nothing else', () => {
    const select: SessionConfigOption = {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: FULL_ACCESS,
      options: [
        {
          group: 'sandbox-modes',
          name: 'Sandbox Modes',
          options: BUILT_IN.map((value) => ({ value, name: `built-in ${value}` }))
        },
        {
          group: 'permission-profiles',
          name: 'Permission Profiles',
          options: [WORKSPACE, FULL_ACCESS].map((value) => ({ value, name: value, description: 'profile' }))
        }
      ]
    }
    const model: SessionConfigOption = {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: 'm',
      options: [{ value: 'm', name: 'm' }]
    }

    const [shown, untouched] = modes().publicOptions([select, model])!
    expect(untouched).toBe(model)
    expect(shown).toMatchObject({
      currentValue: 'agent-full-access',
      options: [
        { value: 'agent', name: 'built-in agent', description: 'profile' },
        { value: 'agent-full-access', name: 'built-in agent-full-access', description: 'profile' }
      ]
    })
  })

  it('never reports a built-in mode as the daemon mode of the same name', () => {
    const codex = modes()
    const [shown] = codex.publicOptions([
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'agent-full-access',
        options: [{ value: 'agent-full-access', name: 'Full access' }]
      }
    ])!
    expect(shown).toMatchObject({ currentValue: 'outside-profiles:agent-full-access', options: [] })
    expect(codex.protects((shown as { currentValue: string }).currentValue)).toBe(false)
    expect(codex.publicUpdate({ sessionUpdate: 'current_mode_update', currentModeId: FULL_ACCESS })).toEqual({
      sessionUpdate: 'current_mode_update',
      currentModeId: 'agent-full-access'
    })
    expect(codex.runtimeMode('read-only')).toBe(CODEX_PROFILE_MODES['read-only'])
  })

  it('answers nothing outside a Full access prompt', () => {
    const codex = modes()
    codex.opened('s1', [server('agentconnect')], reported())
    codex.observe('s1', mcpCall('call-1', 'agentconnect'))
    expect(codex.permission('s1', mcpApproval('call-1'), 'agent-full-access')).toBeUndefined()
    const end = codex.beginPrompt('s1', 'agent')
    expect(codex.permission('s1', mcpApproval('call-1'), 'agent')).toBeUndefined()
    expect(codex.elicitation('s1', skillInstall)).toBeUndefined()
    end()
  })

  it('allows a declared server once and refuses every other request in a Full access prompt', () => {
    const codex = modes()
    codex.opened('s1', [server('agentconnect'), server('github'), server('my docs')], reported('github'))
    for (const [id, name] of [
      ['call-1', 'agentconnect'],
      ['call-2', 'github'],
      ['call-3', 'personal']
    ] as const)
      codex.observe('s1', mcpCall(id, name))
    codex.beginPrompt('s1', 'agent-full-access')

    const answer = (params: RequestPermissionRequest) => codex.permission('s1', params, 'agent-full-access')
    expect(answer(mcpApproval('call-1'))).toEqual({ outcome: { outcome: 'selected', optionId: 'approved' } })
    // A server the adapter skipped runs from a Codex config that declares the name, not as the daemon sent it.
    expect(answer(mcpApproval('call-2'))).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    expect(answer(mcpApproval('call-3'))).toEqual({ outcome: { outcome: 'selected', optionId: 'cancel' } })
    // A standalone approval names its server itself, under the name Codex keys it by.
    expect(answer(mcpApproval('standalone', { serverName: 'my_docs' }))).toEqual({
      outcome: { outcome: 'selected', optionId: 'approved' }
    })
    expect(answer(escalation)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(answer({ ...escalation, options: [] })).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(codex.elicitation('s1', skillInstall)).toEqual({ action: 'decline' })
    expect(codex.elicitation('s1', { ...skillInstall, requestedSchema: { type: 'object', properties: {} } })).toBe(
      undefined
    )
  })

  it('revokes the answers as soon as the mode changes, and does not grant them to a prompt switched into Full access', () => {
    const codex = modes()
    codex.opened('s1', [server('agentconnect')], reported())
    codex.observe('s1', mcpCall('call-1', 'agentconnect'))
    const end = codex.beginPrompt('s1', 'agent-full-access')
    codex.modeChanged('s1')
    expect(codex.permission('s1', mcpApproval('call-1'), 'agent-full-access')).toEqual({
      outcome: { outcome: 'selected', optionId: 'cancel' }
    })
    end()
    codex.beginPrompt('s1', 'agent')
    codex.modeChanged('s1')
    expect(codex.permission('s1', mcpApproval('call-1'), 'agent-full-access')).toBeUndefined()
  })

  // Codex may keep a thread loaded and ignore a later open's servers, so a name stays approvable only if every open declared it.
  it('approves on a reopened session only the servers every open declared', () => {
    const codex = modes()
    codex.opened('s1', [server('agentconnect'), server('linear')], reported())
    codex.forget('s1')
    codex.opened('s1', [server('agentconnect'), server('github')], reported())
    for (const [id, name] of [
      ['call-1', 'agentconnect'],
      ['call-2', 'linear'],
      ['call-3', 'github']
    ] as const)
      codex.observe('s1', mcpCall(id, name))
    codex.beginPrompt('s1', 'agent-full-access')
    const optionOf = (id: string) =>
      (codex.permission('s1', mcpApproval(id), 'agent-full-access')!.outcome as { optionId?: string }).optionId
    expect(['call-1', 'call-2', 'call-3'].map(optionOf)).toEqual(['approved', 'cancel', 'cancel'])
  })

  it.each([
    ['no report', undefined],
    ['a malformed report', { codex: { skippedMcpServers: 'github' } }]
  ])('approves no server for an adapter that sends %s of skipped servers', (_, meta) => {
    const warn = vi.fn()
    const codex = modes({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() })
    codex.opened('s1', [server('agentconnect')], meta)
    codex.opened('s2', [server('agentconnect')], meta)
    codex.observe('s1', mcpCall('call-1', 'agentconnect'))
    codex.beginPrompt('s1', 'agent-full-access')
    expect(codex.permission('s1', mcpApproval('call-1'), 'agent-full-access')).toEqual({
      outcome: { outcome: 'selected', optionId: 'cancel' }
    })
    expect(warn).toHaveBeenCalledOnce()
  })

  it('expects no report from a session opened without MCP servers', () => {
    const warn = vi.fn()
    modes({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() }).opened('s1', [], undefined)
    expect(warn).not.toHaveBeenCalled()
  })
})

function profileEnv(permissionModes: string[], extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    AC_PERMISSION_MODES: permissionModes.join(','),
    CODEX_CONFIG: JSON.stringify({ mcp_servers: { github: { command: '/usr/bin/true' } } }),
    ...extra
  }
  applyCodexPermissionProfile(env, { protectedRoots: ['/credentials'] })
  return env
}

// What the adapter offers, starting in the workspace profile as the launch's INITIAL_AGENT_MODE asks.
const ADAPTER_MODES = [
  WORKSPACE,
  ...BUILT_IN,
  CODEX_PROFILE_MODES['read-only']!,
  CODEX_PROFILE_MODES['workspace-write']!,
  FULL_ACCESS
]

describe('AcpHost with the daemon Codex profiles (against a fake ACP agent)', () => {
  it('shows and selects the profile modes under the Codex mode ids', async () => {
    const host = new AcpHost(
      { command: process.execPath, args: [fakeAgent], env: [] },
      { onUpdate: () => {}, env: profileEnv(ADAPTER_MODES), configPrefs: { permissionMode: 'read-only' } }
    )
    await host.start()
    try {
      const sessionId = await host.newSession('/repo')
      expect(host.permissionModeOptions(sessionId)).toEqual({
        current: 'read-only',
        modes: ['read-only', 'workspace-write', 'agent', 'agent-full-access']
      })
      // The adapter also offers a built-in `agent-full-access`; only the profile mode reads back as it.
      expect(await host.setSessionPermissionMode(sessionId, 'agent-full-access')).toBe(true)
      expect(host.sessionPermissionMode(sessionId)).toBe('agent-full-access')
    } finally {
      await host.stop()
    }
  })

  it('refuses a session from an adapter that offers none of the profiles', async () => {
    const host = new AcpHost(
      { command: process.execPath, args: [fakeAgent], env: [] },
      { onUpdate: () => {}, env: profileEnv(BUILT_IN) }
    )
    await host.start()
    try {
      await expect(host.newSession('/repo')).rejects.toThrow('offers no AgentConnect permission profile')
    } finally {
      await host.stop()
    }
  })

  it.each(['process', 'runtime'])(
    'keeps a legacy mode mapping in the %s env from hiding the profiles',
    async (from) => {
      const legacy = { name: 'CODEX_ACP_PERMISSION_PROFILE_CONFIG', value: '{"configOverrides":["x=1"]}' }
      if (from === 'process') vi.stubEnv(legacy.name, legacy.value)
      const host = new AcpHost(
        { command: process.execPath, args: [fakeAgent], env: from === 'runtime' ? [legacy] : [] },
        { onUpdate: () => {}, env: profileEnv(ADAPTER_MODES) }
      )
      try {
        await host.start()
        const sessionId = await host.newSession('/repo')
        expect(host.sessionPermissionMode(sessionId)).toBe('agent')
      } finally {
        await host.stop()
        vi.unstubAllEnvs()
      }
    }
  )

  it('refuses a session the adapter starts in a built-in mode', async () => {
    const host = new AcpHost(
      { command: process.execPath, args: [fakeAgent], env: [] },
      { onUpdate: () => {}, env: profileEnv(['agent', WORKSPACE, FULL_ACCESS]) }
    )
    await host.start()
    try {
      await expect(host.newSession('/repo')).rejects.toThrow('outside the AgentConnect permission profiles')
    } finally {
      await host.stop()
    }
  })

  const approve = { outcome: { outcome: 'selected', optionId: 'approved' } }
  const cancel = { outcome: { outcome: 'selected', optionId: 'cancel' } }
  const deny = { outcome: { outcome: 'selected', optionId: 'deny' } }
  const decline = { action: 'decline' }
  it.each([
    { name: 'a Full access', mode: 'agent-full-access', answers: [approve, cancel, deny, decline], asked: 0 },
    {
      name: 'a Full access (config filtering off)',
      mode: 'agent-full-access',
      env: { DISABLE_MCP_CONFIG_FILTERING: 'true' },
      answers: [approve, cancel, deny, decline],
      asked: 0
    },
    {
      name: 'a Full access (older adapter)',
      mode: 'agent-full-access',
      skipped: null,
      answers: [cancel, cancel, deny, decline],
      asked: 0
    },
    {
      name: 'an agent',
      mode: 'agent',
      answers: [approve, approve, { outcome: { outcome: 'selected', optionId: 'allow' } }, decline],
      asked: 3
    }
  ] as {
    name: string
    mode: string
    env?: Record<string, string>
    skipped?: null
    answers: unknown[]
    asked: number
  }[])('answers $name prompt the way the mode asks', async ({ mode, env, skipped, answers, asked }) => {
    const resolver = vi.fn(async (_sessionId: string, params: RequestPermissionRequest) => ({
      outcome: { outcome: 'selected' as const, optionId: params.options[0]!.optionId }
    }))
    const chunks: string[] = []
    const host = new AcpHost(
      { command: process.execPath, args: [fakeAgent], env: [] },
      {
        onUpdate: (_sessionId, update) => {
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
            chunks.push(update.content.text)
        },
        onPermission: resolver,
        configPrefs: { permissionMode: mode },
        env: profileEnv(ADAPTER_MODES, {
          ...env,
          // The launch's CODEX_CONFIG declares `github`, so the adapter skips the session's server of that name.
          ...(skipped === null ? {} : { AC_SKIPPED_MCP_SERVERS: JSON.stringify(['github']) }),
          AC_PROMPT_UPDATES: JSON.stringify([mcpCall('call-1', 'agentconnect'), mcpCall('call-2', 'github')]),
          AC_PROMPT_REQUESTS: JSON.stringify([
            { method: 'session/request_permission', params: { ...mcpApproval('call-1'), sessionId: undefined } },
            { method: 'session/request_permission', params: { ...mcpApproval('call-2'), sessionId: undefined } },
            { method: 'session/request_permission', params: { ...escalation, sessionId: undefined } },
            { method: 'elicitation/create', params: { ...skillInstall, sessionId: undefined } }
          ])
        })
      }
    )
    await host.start()
    try {
      const sessionId = await host.newSession('/repo', [server('agentconnect'), server('github')])
      await host.prompt(sessionId, [{ type: 'text', text: 'go' }])
      expect(chunks.map((chunk) => JSON.parse(chunk.replace(/^answer:/, '')))).toEqual(answers)
      expect(resolver).toHaveBeenCalledTimes(asked)
    } finally {
      await host.stop()
    }
  })
})
