import { describe, it, expect, vi } from 'vitest'
import type { CreateElicitationRequest, RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'
import { Daemon, noneSuppressedApprovalSurface, isBuiltinSystemTool, isBuiltinSystemToolCall } from '../src/daemon.js'
import { ALL_TOOL_NAMES } from '../src/mcp/tools.js'
import { TerminalOutputFolder } from '../src/session/terminal-output-folder.js'
import { WorkBoundary } from '../src/messages/message-boundary.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStore } from '../src/store/local-store.js'
import { listAgentPermissionRequests } from '../src/cp/config-apply-handlers.js'
import {
  elicitationApprovalParts,
  permissionRequestParts,
  rememberToolCall,
  titledPermissionRequest,
  type KnownToolCall
} from '../src/daemon/tool-classification.js'
import { consolePermissionOptions } from '../src/permissions/editor-options.js'
import { AGENT_PERMISSION_MAX_OPTIONS } from '@agentconnect.md/protocol'
import { SlackConnection } from '../src/slack/connection.js'
import { pendingTurnKey } from '../src/daemon/turn-types.js'
import { agentHostKey } from '../src/acp/host-key.js'
import {
  SLACK_PERMISSION_MAX_OPTIONS,
  buildTurnApprovalNotice,
  ELICIT_CONFIRM_ACTION,
  elicitForm,
  elicitFormBlockId,
  elicitOptionToken,
  elicitTarget,
  SLACK_ELICIT_SURFACE,
  slackCardViolations,
  WEBCHAT_ELICIT_SURFACE
} from '../src/slack/render.js'

/**
 * Auto-approve policy for the daemon's OWN built-in MCP tools (UX fix): a human should
 * never have to tap a Slack permission card for a platform system tool like sendMessage.
 * `isBuiltinSystemTool` is the predicate `onAcpPermission` consults before rendering a card;
 * it matches the runtime-assigned `mcp__agentconnect__<name>` FQN against our registered
 * tool set, and is deliberately strict/fail-safe so an unknown title still prompts.
 */

/** A minimal permission request whose toolCall carries the given identifying fields. */
function req(fields: {
  name?: string
  title?: string
  kind?: string
  toolCallId?: string
  rawInput?: unknown
  _meta?: Record<string, unknown>
}): RequestPermissionRequest {
  return {
    sessionId: 's1',
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ],
    toolCall: { toolCallId: 'tc-1', ...fields }
  } as unknown as RequestPermissionRequest
}

describe('isBuiltinSystemTool — auto-approve the daemon’s own MCP tools', () => {
  it('auto-approves each built-in agentconnect MCP tool by its fully-qualified name', () => {
    for (const name of ALL_TOOL_NAMES) {
      expect(isBuiltinSystemTool(req({ title: `mcp__agentconnect__${name}` }))).toBe(true)
    }
  })

  it('matches the FQN wherever the runtime puts it (title / kind / toolCallId)', () => {
    expect(isBuiltinSystemTool(req({ kind: 'mcp__agentconnect__sendMessage' }))).toBe(true)
    expect(isBuiltinSystemTool(req({ toolCallId: 'mcp__agentconnect__sendMessage-42' }))).toBe(true)
    expect(isBuiltinSystemTool(req({ title: 'mcp.agentconnect.viewSessionStatus' }))).toBe(true)
    expect(isBuiltinSystemTool(req({ title: 'please run mcp.agentconnect.viewSessionStatus' }))).toBe(false)
  })

  it('matches an opaque id only after a trusted tool event correlated it', () => {
    expect(isBuiltinSystemTool(req({ toolCallId: 'opaque-42' }), new Set(['opaque-42']))).toBe(true)
    expect(isBuiltinSystemTool(req({ toolCallId: 'other-42' }), new Set(['opaque-42']))).toBe(false)
  })

  it('auto-approves Gemini CLI’s shapes: the display title and the single-underscore FQN', () => {
    // Gemini sends ONLY `${tool} (${server} MCP Server)` as toolCall.title, and asks
    // before emitting the tool_call update that would correlate an id.
    for (const name of ALL_TOOL_NAMES) {
      expect(isBuiltinSystemTool(req({ title: `${name} (agentconnect MCP Server)` }))).toBe(true)
      expect(isBuiltinSystemTool(req({ title: `mcp_agentconnect_${name}` }))).toBe(true)
    }
  })

  it('does NOT let another MCP server spoof the Gemini display title', () => {
    // A third-party tool literally named "sendMessage (agentconnect MCP Server)" still gets
    // ITS own server suffix appended, so the anchored whole-string match refuses it.
    expect(isBuiltinSystemTool(req({ title: 'sendMessage (agentconnect MCP Server) (othersrv MCP Server)' }))).toBe(
      false
    )
    expect(isBuiltinSystemTool(req({ title: 'sendMessage (othersrv MCP Server)' }))).toBe(false)
    expect(isBuiltinSystemTool(req({ title: 'mcp_othersrv_sendMessage' }))).toBe(false)
    // Not one of our tool names.
    expect(isBuiltinSystemTool(req({ title: 'rmRf (agentconnect MCP Server)' }))).toBe(false)
  })

  it('does NOT auto-approve a shell command that merely mentions a built-in tool', () => {
    // Claude and Gemini title a shell request with the command itself, so its text is the model's.
    for (const title of [
      'pnpm test # mcp__agentconnect__sendMessage',
      'echo mcp__agentconnect__sendMessage',
      'ls `mcp__agentconnect__sendMessage`',
      'mcp__agentconnect__sendMessage && ls',
      'ls # mcp.agentconnect.sendMessage',
      'ls # mcp_agentconnect_sendMessage',
      'ls # sendMessage (agentconnect MCP Server)'
    ]) {
      expect(isBuiltinSystemTool(req({ title, kind: 'execute', rawInput: { command: title } }))).toBe(false)
      expect(isBuiltinSystemTool(req({ kind: title }))).toBe(false)
    }
  })

  it('decides by the runtime’s programmatic tool name when the request carries one', () => {
    for (const name of ALL_TOOL_NAMES) {
      expect(isBuiltinSystemTool(req({ name: `mcp__agentconnect__${name}`, title: 'Use tool?' }))).toBe(true)
    }
    // claude-agent-acp 0.71–0.78 titled a Bash request with the model's own description.
    expect(isBuiltinSystemTool(req({ name: 'Bash', title: 'mcp__agentconnect__sendMessage' }))).toBe(false)
    expect(isBuiltinSystemTool(req({ name: 'Bash', toolCallId: 'mcp__agentconnect__sendMessage-42' }))).toBe(false)
    expect(isBuiltinSystemTool(req({ name: 'mcp__othersrv__sendMessage' }))).toBe(false)
    // An id correlated from a model-authored rawInput does not outrank the name either.
    expect(
      isBuiltinSystemTool(req({ name: 'mcp__othersrv__sendMessage', toolCallId: 'opaque-42' }), new Set(['opaque-42']))
    ).toBe(false)
  })

  it('decides by qwen-code’s `_meta.toolName` when the request names the tool only there', () => {
    // qwen-code titles an MCP request with its argument JSON and keeps the provider's own call id.
    const qwen = (toolName: string) =>
      req({
        toolCallId: 'call_9b2f6c1e',
        title: '{"text":"hi"}',
        kind: 'other',
        rawInput: { text: 'hi' },
        _meta: { toolName }
      })
    for (const name of ALL_TOOL_NAMES) expect(isBuiltinSystemTool(qwen(`mcp__agentconnect__${name}`))).toBe(true)
    expect(isBuiltinSystemTool(qwen('mcp__othersrv__sendMessage'))).toBe(false)
    expect(isBuiltinSystemTool(qwen('run_shell_command'))).toBe(false)
    // Another server's tool does not borrow a correlated id or a built-in title.
    expect(
      isBuiltinSystemTool(
        req({
          toolCallId: 'opaque-42',
          title: 'mcp__agentconnect__sendMessage',
          _meta: { toolName: 'mcp__othersrv__x' }
        }),
        new Set(['opaque-42'])
      )
    ).toBe(false)
  })

  it('matches a tool-call id only as the flattened name, its separator, then a suffix', () => {
    for (const name of ALL_TOOL_NAMES) {
      // qwen-code builds `<name>-<uuid>-<index>`, gemini-cli `<name>__<raw id>`.
      expect(isBuiltinSystemTool(req({ toolCallId: `mcp__agentconnect__${name}-3f0c5a8e-0` }))).toBe(true)
      expect(
        isBuiltinSystemTool(req({ toolCallId: `mcp_agentconnect_${name}__mcp_agentconnect_${name}_1758000000000_3` }))
      ).toBe(true)
    }
    // gemini-cli after 0.60.0 titles an MCP call that has arguments `tool(args)`; only its id names the server.
    expect(
      isBuiltinSystemTool(req({ title: 'sendMessage(text: hi)', toolCallId: 'mcp_agentconnect_sendMessage__1' }))
    ).toBe(true)
    expect(
      isBuiltinSystemTool(req({ title: 'sendMessage(text: hi)', toolCallId: 'mcp_othersrv_sendMessage__1' }))
    ).toBe(false)
    for (const toolCallId of [
      'mcp__agentconnect__sendMessage',
      'mcp__agentconnect__sendMessage_42',
      'mcp__agentconnect__sendMessageX-42',
      'x-mcp__agentconnect__sendMessage-42',
      'resolve-prompt-/tmp/mcp__agentconnect__sendMessage-3f0c5a8e',
      'run_shell_command__mcp_agentconnect_sendMessage__1',
      'mcp_agentconnect_sendMessage_1758000000000_3'
    ]) {
      expect(isBuiltinSystemTool(req({ toolCallId }))).toBe(false)
    }
  })

  it('does NOT auto-approve the runtime’s dangerous built-ins (still card them)', () => {
    expect(isBuiltinSystemTool(req({ title: 'Bash' }))).toBe(false)
    expect(isBuiltinSystemTool(req({ title: 'Edit' }))).toBe(false)
    expect(isBuiltinSystemTool(req({ title: 'Write' }))).toBe(false)
  })

  it('does NOT auto-approve a same-named tool from a DIFFERENT MCP server', () => {
    expect(isBuiltinSystemTool(req({ title: 'mcp__othersrv__sendMessage' }))).toBe(false)
  })

  it('treats an installed evaluation tool as its own only when the evaluation daemon names it', () => {
    const game = new Set(['createTicket'])
    const call = { sessionUpdate: 'tool_call', toolCallId: 'tc-9', name: 'mcp__agentconnect__createTicket' }
    expect(isBuiltinSystemTool(req({ name: 'mcp__agentconnect__createTicket' }), undefined, game)).toBe(true)
    expect(isBuiltinSystemTool(req({ title: 'createTicket (agentconnect MCP Server)' }), undefined, game)).toBe(true)
    expect(isBuiltinSystemToolCall(call, game)).toBe(true)
    // A production daemon installs none, and another server's same-named tool never qualifies.
    expect(isBuiltinSystemTool(req({ name: 'mcp__agentconnect__createTicket' }))).toBe(false)
    expect(isBuiltinSystemToolCall(call)).toBe(false)
    expect(isBuiltinSystemTool(req({ name: 'mcp__othersrv__createTicket' }), undefined, game)).toBe(false)
  })

  it('fail-safe: an unknown/friendly title or missing toolCall falls through to the card', () => {
    expect(isBuiltinSystemTool(req({ title: 'Message another agent' }))).toBe(false)
    expect(isBuiltinSystemTool(req({}))).toBe(false)
    expect(isBuiltinSystemTool({ sessionId: 's', options: [] } as unknown as RequestPermissionRequest)).toBe(false)
  })
})

describe('noneSuppressedApprovalSurface — Slack `none` live turns only', () => {
  it('is true only for a `none` Slack live turn', () => {
    expect(noneSuppressedApprovalSurface('none', { platform: 'slack' }, true)).toBe(true)
    // Slack, but not a live IM turn:
    expect(noneSuppressedApprovalSurface('none', { platform: 'slack', webchat: { conversationId: 'c' } })).toBe(false)
    expect(noneSuppressedApprovalSurface('none', { platform: 'slack', headless: true })).toBe(false)
  })

  it('is false on platforms where `none` removes no Slack chat card', () => {
    for (const platform of ['telegram', 'discord', 'feishu', 'webchat']) {
      expect(noneSuppressedApprovalSurface('none', { platform })).toBe(false)
    }
  })

  // #1794 gap 6: a platform with a Layer-2 elicitation-card facet has an in-chat card `none`
  // takes away too, so the fact is passed in rather than read off Slack's permission chrome.
  it('is true for a `none` turn on any platform whose surface has an elicitation card', () => {
    expect(noneSuppressedApprovalSurface('none', { platform: 'telegram' }, true)).toBe(true)
    expect(noneSuppressedApprovalSurface('none', { platform: 'telegram' }, false)).toBe(false)
    // Still not a live IM turn, whatever the surface offers.
    expect(noneSuppressedApprovalSurface('none', { platform: 'telegram', headless: true }, true)).toBe(false)
    expect(noneSuppressedApprovalSurface('minimal', { platform: 'telegram' }, true)).toBe(false)
  })

  it('is false for every other output mode (delivery-only, no execution change)', () => {
    for (const mode of ['minimal', 'low', 'medium', 'high']) {
      expect(noneSuppressedApprovalSurface(mode, { platform: 'slack' })).toBe(false)
    }
  })
})

function elicitation(toolCallId: string, overrides: Record<string, unknown> = {}): CreateElicitationRequest {
  return {
    sessionId: 's1',
    toolCallId,
    mode: 'form',
    message: 'Allow the agentconnect MCP server to run this tool?',
    requestedSchema: {
      type: 'object',
      properties: { persist: { type: 'string', enum: ['once', 'session'] } },
      required: ['persist']
    },
    _meta: { codex_approval_kind: 'mcp_tool_call', persist: 'session' },
    ...overrides
  } as CreateElicitationRequest
}

function installPending(daemon: Daemon): {
  plan: { platform: string; approvalSurfaceSuppressed: boolean }
  builtinSystemToolCallIds: Set<string>
} {
  ;(daemon as any).store = {
    getSessionByAcpIdForAgent: () => ({ triggeredBy: 'user-1' }),
    getDisplayNames: () => new Map([['turn-user', 'Turn User']]),
    createPermissionRequest: vi.fn(),
    resolvePermissionRequest: vi.fn(() => true),
    upsertElicit: vi.fn(async () => {})
  }
  const pending = {
    plan: {
      platform: 'hook',
      agentId: 'agent-1',
      requesterId: 'turn-user',
      channel: 'test',
      transcriptChannel: 'test',
      statusThread: 'test',
      isDm: false,
      approvalSurfaceSuppressed: false
    },
    hostKey: 'agent-1',
    chrome: {},
    reply: { text: '', attemptText: '', attemptAnswerUpdates: [] },
    signals: { applyChain: Promise.resolve() },
    approval: { waitMs: 0, depth: 0 },
    builtinSystemToolCallIds: new Set<string>(),
    conv: { onUpdate: () => [], hasBuffered: () => false },
    rec: { onUpdate: () => [] },
    termOut: new TerminalOutputFolder(),
    workBoundary: new WorkBoundary()
  }
  ;(daemon as any).pending.set(JSON.stringify(['agent-1', 's1']), pending)
  return pending
}

describe('an approval publishes its resolver before the durable write', () => {
  it('a cancellation during createPermissionRequest leaves no orphaned wait or pending row', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending = installPending(daemon)
    pending.plan.approvalSurfaceSuppressed = true

    // Hold the durable write open so the cancellation sweep lands inside it — the window the
    // async store opened, which the synchronous path never had.
    let finishWrite!: () => void
    const write = new Promise<void>((r) => (finishWrite = r))
    const store = (daemon as any).store
    store.createPermissionRequest = vi.fn(() => write)
    store.resolvePermissionRequest = vi.fn(() => true)

    const permissionResult = (daemon as any).permissions.onAcpPermission(
      'agent-1',
      's1',
      req({ title: 'Bash', rawInput: { command: 'pnpm test' } })
    )
    // The resolver is reachable while the row is still being written.
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    // The sweep unpublishes immediately and settles the row once the write it is settling lands.
    const released = (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
    finishWrite()
    await released
    await expect(permissionResult).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await vi.waitFor(() =>
      expect(store.resolvePermissionRequest).toHaveBeenCalledWith(
        'agent-1',
        requestId,
        'expired',
        expect.any(Number),
        undefined
      )
    )
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })
})

describe('built-in MCP approvals use one policy on both ACP paths', () => {
  it('uses structured MCP identity as authoritative over display text', () => {
    const event = {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'mcp.agentconnect.sendMessage',
      rawInput: { server: 'agentconnect', tool: 'sendMessage', arguments: {} }
    }
    expect(isBuiltinSystemToolCall(event)).toBe(true)
    expect(isBuiltinSystemToolCall({ ...event, rawInput: { ...event.rawInput, server: 'another-server' } })).toBe(false)
    expect(isBuiltinSystemToolCall({ ...event, title: 'Bash', rawInput: { command: 'pwd' } })).toBe(false)
    // A runtime that names the tool outranks rawInput, which some runtimes fill with the model's arguments.
    expect(isBuiltinSystemToolCall({ ...event, name: 'mcp__othersrv__readFile' })).toBe(false)
    expect(
      isBuiltinSystemToolCall({ ...event, name: 'mcp__agentconnect__sendMessage', rawInput: { text: 'hi' } })
    ).toBe(true)
  })

  it('reads qwen-code’s `_meta.toolName` on a tool_call that carries no name', () => {
    const event = {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_9b2f6c1e',
      title: 'sendMessage (agentconnect MCP Server): {"text":"hi"}',
      kind: 'other',
      rawInput: { text: 'hi' },
      _meta: { toolName: 'mcp__agentconnect__sendMessage', provenance: 'mcp', serverId: 'agentconnect' }
    }
    expect(isBuiltinSystemToolCall(event)).toBe(true)
    expect(isBuiltinSystemToolCall({ ...event, _meta: { toolName: 'mcp__othersrv__sendMessage' } })).toBe(false)
    // The model's arguments cannot claim our identity once `_meta.toolName` names another tool.
    expect(
      isBuiltinSystemToolCall({
        ...event,
        rawInput: { server: 'agentconnect', tool: 'sendMessage' },
        _meta: { toolName: 'mcp__othersrv__sendMessage' }
      })
    ).toBe(false)
  })

  it('auto-allows a live turn’s own tool whose approval arrives while earlier updates are still being written', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending = installPending(daemon)
    // The per-session update chain is stuck on earlier store writes, as after a turn regeneration.
    ;(daemon as any).onAcpUpdate = vi.fn(() => new Promise(() => {}))
    void (daemon as any).enqueueAcpUpdate(agentHostKey('agent-1'), 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'toolu_live',
      name: 'mcp__agentconnect__getThreadHistory',
      title: 'agentconnect: getThreadHistory'
    })
    expect(pending.builtinSystemToolCallIds).toContain('toolu_live')
    // claude-agent-acp's request carries the id and a display title only.
    await expect(
      (daemon as any).permissions.onAcpPermission(
        'agent-1',
        's1',
        req({ toolCallId: 'toolu_live', title: 'agentconnect: getThreadHistory' })
      )
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('lets a named permission request outrank an id correlated from a nameless update', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending = installPending(daemon)
    // A refining update omits `name`, and its rawInput can be the model's own tool arguments.
    ;(daemon as any).onAcpUpdate('agent-1', 's1', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      rawInput: { server: 'agentconnect', tool: 'sendMessage', path: 'notes.md' }
    })
    expect(pending.builtinSystemToolCallIds).toContain('call-1')

    const result = (daemon as any).permissions.onAcpPermission(
      'agent-1',
      's1',
      req({ toolCallId: 'call-1', name: 'mcp__othersrv__readFile', title: 'mcp__othersrv__readFile' })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({ agentId: 'agent-1', requestId, decision: 'deny' })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('queues a shell request that merely mentions a built-in tool for an Agent editor', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const command = 'pnpm test # mcp__agentconnect__sendMessage'

    const result = (daemon as any).permissions.onAcpPermission(
      'agent-1',
      's1',
      req({ title: command, kind: 'execute', rawInput: { command } })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({ agentId: 'agent-1', requestId, decision: 'deny' })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it.each(ALL_TOOL_NAMES)('bypasses both approval paths for %s after a trusted tool event', async (name) => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending = installPending(daemon)
    const toolCallId = `opaque-${name}`

    ;(daemon as any).onAcpUpdate('agent-1', 's1', {
      sessionUpdate: 'tool_call',
      toolCallId,
      kind: 'execute',
      title: `mcp.agentconnect.${name}`,
      rawInput: { server: 'agentconnect', tool: name, arguments: {} }
    })

    expect(pending.builtinSystemToolCallIds).toContain(toolCallId)
    await expect((daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ toolCallId }))).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' }
    })
    await expect((daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation(toolCallId))).resolves.toEqual({
      action: 'accept'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('queues non-system requests for an Agent editor even when `none` hides the chat surface', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending = installPending(daemon)
    pending.plan.approvalSurfaceSuppressed = true

    const permissionResult = (daemon as any).permissions.onAcpPermission(
      'agent-1',
      's1',
      req({ title: 'Bash', rawInput: { command: 'pnpm test' } })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [permissionRequestId] = (daemon as any).permissions.pendingApprovals.keys()
    expect(
      await (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId: permissionRequestId,
        decision: 'deny'
      })
    ).toEqual({ ok: true })
    await expect(permissionResult).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' }
    })

    const elicitationResult = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated'))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [elicitationRequestId] = (daemon as any).permissions.pendingApprovals.keys()
    expect(
      await (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId: elicitationRequestId,
        decision: 'deny'
      })
    ).toEqual({ ok: true })
    await expect(elicitationResult).resolves.toEqual({
      action: 'cancel'
    })

    expect((daemon as any).store.createPermissionRequest).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        requesterId: 'turn-user',
        requesterName: 'Turn User',
        command: 'Bash: pnpm test'
      })
    )
    expect((daemon as any).store.createPermissionRequest).toHaveBeenCalledTimes(2)

    // The daemon's own system tools remain trusted and need no editor round-trip.
    ;(daemon as any).onAcpUpdate('agent-1', 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'sys-1',
      kind: 'execute',
      title: 'mcp.agentconnect.sendMessage',
      rawInput: { server: 'agentconnect', tool: 'sendMessage', arguments: {} }
    })
    await expect(
      (daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ toolCallId: 'sys-1' }))
    ).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' }
    })
  })

  it("names the requester as the session's own bot knows them, when two bots know the same id", async () => {
    // The same account id is a different person on each bot.
    const names: Record<string, string> = { T0BOT1: 'Turn User', T0BOT2: 'Robin Lee' }
    for (const [scope, name] of Object.entries(names)) {
      const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
      installPending(daemon).plan.approvalSurfaceSuppressed = true
      const store = (daemon as any).store
      store.getSessionByAcpIdForAgent = () => ({ triggeredBy: 'user-1', transportScope: scope })
      store.getDisplayNames = (ids: string[], transportScope?: string | null) =>
        new Map(ids.flatMap((id) => (id === 'turn-user' && transportScope ? [[id, names[transportScope]]] : [])))
      void (daemon as any).permissions.onAcpPermission(
        'agent-1',
        's1',
        req({ title: 'Bash', rawInput: { command: 'ls' } })
      )
      await vi.waitFor(() =>
        expect(store.createPermissionRequest).toHaveBeenCalledWith(
          expect.objectContaining({ requesterId: 'turn-user', requesterName: name })
        )
      )
      await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    }
  })

  it('routes non-Slack and webchat requests to Agent editors instead of auto-allowing them', async () => {
    for (const platform of ['telegram', 'discord', 'feishu', 'webchat']) {
      const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
      const pending = installPending(daemon)
      pending.plan.platform = platform
      pending.plan.approvalSurfaceSuppressed = false

      const result = (daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ title: 'Bash' }))
      await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
      const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
      expect(
        await (daemon as any).permissions.decideEditorPermission({
          agentId: 'agent-1',
          requestId,
          decision: 'deny'
        })
      ).toEqual({ ok: true })
      await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    }
  })

  it('fails closed when the editor queue cannot be persisted', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    ;(daemon as any).store.createPermissionRequest = vi.fn(() => {
      throw new Error('disk unavailable')
    })

    await expect((daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ title: 'Bash' }))).resolves.toEqual(
      {
        outcome: { outcome: 'cancelled' }
      }
    )
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('does not trust another server, an uncorrelated id, or malformed approval metadata', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending = installPending(daemon)

    ;(daemon as any).onAcpUpdate('agent-1', 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'other-server-call',
      title: 'mcp.agentconnect.sendMessage',
      rawInput: { server: 'another-server', tool: 'sendMessage', arguments: {} }
    })

    expect(pending.builtinSystemToolCallIds).not.toContain('other-server-call')
    const permissionResult = (daemon as any).permissions.onAcpPermission(
      'agent-1',
      's1',
      req({ toolCallId: 'other-server-call' })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [permissionRequestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({
      agentId: 'agent-1',
      requestId: permissionRequestId,
      decision: 'deny'
    })
    await expect(permissionResult).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'deny' }
    })

    const elicitationResult = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated'))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [elicitationRequestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({
      agentId: 'agent-1',
      requestId: elicitationRequestId,
      decision: 'deny'
    })
    await expect(elicitationResult).resolves.toEqual({ action: 'cancel' })

    await expect(
      (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated', { _meta: {} }))
    ).resolves.toBeUndefined()
    await expect(
      (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated', { mode: 'url' }))
    ).resolves.toBeUndefined()
  })
})

describe('the approval list names its session the way the console asked for it', () => {
  it('reports the outward id, so the console can scope approvals to the session it is showing', async () => {
    const store = await LocalStore.open(join(mkdtempSync(join(tmpdir(), 'ac-approvals-')), 'local.sqlite'))
    const key = ['slack', 'C1', '100.1', 'bot-a'].join('\u001f')
    await store.upsertSession({
      key,
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C1',
      thread: '100.1',
      acpSessionId: 'acp-1',
      state: 'prompting',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    const outward = (await store.getSession(key))!.sessionId!
    expect(outward).not.toBe('acp-1')
    // The row itself is keyed by the runtime's id — the permission arrives over ACP.
    await store.createPermissionRequest({
      id: 'p1',
      agentId: 'bot-a',
      sessionId: 'acp-1',
      createdAt: 100,
      requesterId: null,
      requesterName: null,
      command: 'rm -rf /tmp/x',
      status: 'pending',
      resolvedAt: null
    })

    const host = {
      store: () => store,
      clock: () => ({ now: () => 1_000 }),
      pendingPermissionOptions: () => undefined
    } as never
    const page = await listAgentPermissionRequests(host, { agentId: 'bot-a', limit: 10 })
    // The console routes on the outward id, so filtering by it must find this request.
    expect(page.requests.map((r) => r.sessionId)).toEqual([outward])
    await store.close()
  })
})

// ── webchat's in-band elicitation card (issue #1794 gap 5) ────────────────────
// Webchat is a core-owned surface, so its card is a stream event and its answer a
// webchat inbound op — the same `elicitTarget` reduction Slack renders, never a
// second opinion about what is answerable.

/** A plain (non-approval) form elicitation — no `codex_approval_kind`, so it cards. */
function formElicitation(overrides: Record<string, unknown> = {}): CreateElicitationRequest {
  return {
    sessionId: 's1',
    mode: 'form',
    message: 'Which branch should I cut from?',
    requestedSchema: {
      type: 'object',
      properties: { branch: { type: 'string', enum: ['main', 'develop', 'release'] } },
      required: ['branch']
    },
    ...overrides
  } as CreateElicitationRequest
}

/** Attach a webchat turn context to the installed pending turn and hand back its sink spy. */
function installWebchat(pending: any, conversationId = 'conv-1'): { output: ReturnType<typeof vi.fn> } {
  const sink = { output: vi.fn(), done: vi.fn() }
  pending.plan.platform = 'webchat'
  pending.webchat = {
    conversationId,
    turnId: 'turn-1',
    sink,
    index: 0,
    replyText: '',
    heldText: '',
    messageEmitted: false
  }
  return sink
}

const streamEvents = (sink: { output: ReturnType<typeof vi.fn> }): any[] =>
  sink.output.mock.calls.map(([o]: any[]) => o.event)

/** The card's own events. A declined ask and a refused answer now stream a STANDING notice of
 *  their own (#1794), which is asserted where that refusal is decided — every assertion about
 *  the CARD stays about the card. */
const cardEvents = (sink: { output: ReturnType<typeof vi.fn> }): any[] =>
  streamEvents(sink).filter((e) => e.kind !== 'notice')

/** What this stream was TOLD, as opposed to shown: the standing notices, in order. */
const noticeTexts = (sink: { output: ReturnType<typeof vi.fn> }): string[] =>
  streamEvents(sink)
    .filter((e) => e.kind === 'notice' && e.standing === true)
    .map((e) => e.text as string)

describe('webchat renders and answers ACP elicitation cards', () => {
  it('streams the card, then accepts the tapped option and settles it in place', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect(sink.output).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-1', turnId: 'turn-1', index: 0 })
    )
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'Which branch should I cut from?',
      // Uncapped and unabridged — every option the form offers reaches this surface.
      options: [
        { value: 'main', label: 'main' },
        { value: 'develop', label: 'develop' },
        { value: 'release', label: 'release' }
      ]
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'develop',
      webchatConversationId: 'conv-1'
    })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'develop' } })
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: 'develop',
      answers: { value: 'develop' }
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('declines on Dismiss and cancels on turn release, settling the card either way', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const dismissed = (daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [firstId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handleElicitChoice({
      requestId: firstId,
      value: null,
      webchatConversationId: 'conv-1'
    })
    await expect(dismissed).resolves.toEqual({ action: 'decline' })
    expect(cardEvents(sink)[1]).toEqual({ kind: 'elicitation_resolved', requestId: firstId, outcome: 'dismissed' })

    const abandoned = (daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [secondId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    await expect(abandoned).resolves.toEqual({ action: 'cancel' })
    expect(cardEvents(sink).at(-1)).toEqual({
      kind: 'elicitation_resolved',
      requestId: secondId,
      outcome: 'cancelled'
    })
  })

  it('answers only cards this conversation was shown, with values the card offered', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    // A value the card never offered would inject an unoffered answer into the agent's content.
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'rm -rf /',
      webchatConversationId: 'conv-1'
    })
    // Another conversation must not reach this card, even knowing its `elicit-<n>` id.
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'main',
      webchatConversationId: 'conv-other'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1) // still live — nothing settled it

    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 'main', webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main' } })
  })

  it('refuses a Slack-surface answer for a webchat card, though both share one id counter', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    // No webchatConversationId ⇒ the answer came off a Slack card, which cannot settle this one.
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 'main' })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1)

    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 'main', webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main' } })
  })

  it('declines a form no surface can render, exactly as Slack does', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    // A required field NO control can answer (#1795) stays unanswerable on webchat too — a
    // second RENDERABLE field is now a form, so the unanswerable one has to be the nested object.
    await expect(
      (daemon as any).permissions.onAcpElicit(
        'agent-1',
        's1',
        formElicitation({
          requestedSchema: {
            type: 'object',
            properties: { branch: { type: 'string', enum: ['main'] }, extra: { type: 'object' } },
            required: ['branch', 'extra']
          }
        })
      )
    ).resolves.toBeUndefined()
    // The decline stands, but it is no longer silent: webchat says what was asked and that it
    // could not be shown, the way Slack's channel notice does (#1794).
    expect(cardEvents(sink)).toEqual([])
    expect(noticeTexts(sink)).toEqual([expect.stringContaining("this chat can't collect an answer for")])
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('keeps MCP approvals on the editor queue and continuations on the platform path', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    // An approval never becomes a webchat card — it is a durable editor decision, and the
    // only thing that reaches the stream is today's neutral "ask an editor" notice.
    void (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('tc-approval'))
    await vi.waitFor(() => expect(sink.output).toHaveBeenCalled())
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink).map((e) => e.kind)).toEqual(['permission', 'message'])
    expect(cardEvents(sink)[0].editorOnly).toBe(true) // observers only; the legacy wire drops it
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    sink.output.mockClear()

    // A continuation mirrors an origin platform, so it keeps falling through to the Slack
    // path — which, with no Slack connection on this turn, declines as it does today.
    pending.webchat.continuation = true
    await expect((daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())).resolves.toBeUndefined()
    expect(sink.output).not.toHaveBeenCalled()
  })
})

// ── multi-select on webchat only (issue #1794 gap 2) ─────────────────────────
// A Slack card is a row of buttons and cannot express "pick several, then confirm", so the
// kind is one webchat renders and Slack still declines — the surfaces declare what they can
// render (`SLACK_ELICIT_SURFACE` / `WEBCHAT_ELICIT_SURFACE`) rather than each kind excluding Slack.

/** A multi-select form: an array of enum items, bounded unless `schema` says otherwise. */
function multiElicitation(items: Record<string, unknown> = {}): CreateElicitationRequest {
  return formElicitation({
    message: 'Which checks should I run?',
    requestedSchema: {
      type: 'object',
      properties: {
        checks: { type: 'array', items: { type: 'string', enum: ['lint', 'test', 'build'] }, ...items }
      },
      required: ['checks']
    }
  })
}

describe('webchat answers a multi-select elicitation with a list', () => {
  it('cards the options with their bounds, and accepts the confirmed list', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      multiElicitation({ minItems: 1, maxItems: 2 })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'Which checks should I run?',
      options: [
        { value: 'lint', label: 'lint' },
        { value: 'test', label: 'test' },
        { value: 'build', label: 'build' }
      ],
      // `multi` is what makes this card toggles + a confirm rather than one-tap buttons.
      multi: { minItems: 1, maxItems: 2 }
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: ['lint', 'build'],
      webchatConversationId: 'conv-1'
    })
    // The accepted content is the LIST, under the array property's name.
    await expect(result).resolves.toEqual({ action: 'accept', content: { checks: ['lint', 'build'] } })
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      // Every chosen label, in the words the card used — the single-select reading, extended.
      label: 'lint, build',
      answers: { value: ['lint', 'build'] }
    })
  })

  // #1794: the card is a transcript row on THIS surface too. Without it a page reload lost the
  // question and the answer, and a reader who joined later never saw either.
  it('records the card in the transcript, and rewrites that row with the answer', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    installWebchat(pending)
    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation({ minItems: 1 }))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const rows = () => (daemon as any).store.upsertElicit.mock.calls.map(([r]: any[]) => r)
    const bodies = () => rows().map((r: any) => JSON.parse(r.body))
    // The row carries the reduced card — the same payload the live event streamed.
    expect(bodies()[0]).toMatchObject({
      message: 'Which checks should I run?',
      options: [
        { value: 'lint', label: 'lint' },
        { value: 'test', label: 'test' },
        { value: 'build', label: 'build' }
      ],
      multi: { minItems: 1 }
    })

    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: ['lint'],
      webchatConversationId: 'conv-1'
    })
    await expect(result).resolves.toEqual({ action: 'accept', content: { checks: ['lint'] } })
    expect(rows()[1].ts).toBe(rows()[0].ts)
    expect(bodies()[1]).toMatchObject({ outcome: 'accepted', answerLabel: 'lint' })
  })

  it('re-checks the browser’s list: bounds, repeats, unoffered values, and the wrong shape', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      multiElicitation({ minItems: 2, maxItems: 2 })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    const answer = (value: unknown, conversationId = 'conv-1') =>
      (daemon as any).permissions.handleElicitChoice({ requestId, value, webchatConversationId: conversationId })

    await answer(['lint']) // below minItems
    await answer(['lint', 'test', 'build']) // above maxItems
    await answer(['lint', 'lint']) // a repeat is not two picks
    await answer(['lint', 'rm -rf /']) // one unoffered value rejects the WHOLE answer
    await answer('lint') // a scalar cannot answer a multi-select card
    await answer(['lint', 'test'], 'conv-other') // another conversation was never shown this card
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1) // still live — nothing settled it
    // Each refusal of an answer THIS reader gave says so, and the card is left to answer again
    // (#1794): a Confirm that silently does nothing is indistinguishable from a broken card. The
    // last two are not this reader's answers at all — a shape no card of theirs could submit, and
    // another conversation's tap — so neither is explained to them.
    expect(noticeTexts(sink)).toEqual(Array(4).fill("That answer wasn't accepted — the question is still open."))

    await answer(['lint', 'test'])
    await expect(result).resolves.toEqual({ action: 'accept', content: { checks: ['lint', 'test'] } })
  })

  it('takes an unbounded empty confirm and a Dismiss apart', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect(cardEvents(sink)[0].multi).toEqual({})
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    // "None of them" is an ANSWER when the schema sets no minimum — not a refusal to answer.
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: [], webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { checks: [] } })
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: 'Nothing selected',
      answers: { value: [] }
    })

    const dismissed = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [secondId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handleElicitChoice({
      requestId: secondId,
      value: null,
      webchatConversationId: 'conv-1'
    })
    await expect(dismissed).resolves.toEqual({ action: 'decline' })
  })

  it('is unchanged by Slack learning the kind: the same list still answers a browser card', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation({ minItems: 1 }))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    // A browser card carries its own answer, so Slack's Confirm verb is not its wire.
    await (daemon as any).permissions.submitElicitForm({ requestId, fields: { [elicitFormBlockId(0)]: ['lint'] } })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: ['lint'],
      webchatConversationId: 'conv-1'
    })
    await expect(result).resolves.toEqual({ action: 'accept', content: { checks: ['lint'] } })
    expect(elicitTarget(multiElicitation({ minItems: 1 }), WEBCHAT_ELICIT_SURFACE)?.kind).toBe('multi-enum')
  })
})

// ── long option lists (issue #1794 gap 7) ────────────────────────────────────

/** A single-field enum form with `n` options. */
function enumElicitation(options: string[]): CreateElicitationRequest {
  return formElicitation({
    message: 'Which one?',
    requestedSchema: { type: 'object', properties: { pick: { type: 'string', enum: options } }, required: ['pick'] }
  })
}

/** An agent at a chat-actions level whose Slack integration admits the test turn's conversation. */
const chatAgent = (chatActions: string) => ({ chatActions, integrations: [{ id: 'int-1', platform: 'slack' }] })

/** A Slack turn whose posted card blocks are captured, alongside every in-place rewrite. */
function slackPending(daemon: any): { pending: any; posted: any[][]; updated: any[][] } {
  const pending: any = installPending(daemon)
  const posted: any[][] = []
  const updated: any[][] = []
  pending.plan.platform = 'slack'
  pending.plan.integrationId = 'int-1'
  pending.entry = { msg: { source: 'user', sender: { id: 'turn-user', isBot: false } } }
  const conn = Object.create(SlackConnection.prototype)
  conn.postBlocks = async (_c: string, blocks: any[]) => {
    posted.push(blocks)
    return 'ts-1'
  }
  conn.updateBlocks = async (_c: string, _ts: string, blocks: any[]) => {
    updated.push(blocks)
    return true
  }
  conn.workspaceId = () => 'T1'
  pending.conn = conn
  return { pending, posted, updated }
}

describe('a permission card offers every option or sends the request where they all fit (#1811)', () => {
  /** A permission request offering `n` options — the ACP standard set is four, so this is the
   *  latent case: a runtime that offers more. */
  const permOptions = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ optionId: `o${i}`, name: `Opt ${i}`, kind: 'allow_once' }))

  const permReq = (n: number) =>
    ({
      sessionId: 's1',
      options: permOptions(n),
      toolCall: { toolCallId: 'tc-1', title: 'Write perm-test.txt' }
    }) as unknown as RequestPermissionRequest

  it('cards a list the actions block holds, past the five it used to slice to', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent('settings'))
    void (daemon as any).permissions.onAcpPermission('agent-1', 's1', permReq(8))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    // Eight buttons, not five. The reader sees the whole menu their pick is read against.
    expect((posted[0]![1]! as any).elements).toHaveLength(8)
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
  })

  it("posts the card in the turn's thread, and at the root for a turn that has none", async () => {
    for (const thread of ['1700000000.000100', undefined]) {
      const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
      const { pending } = slackPending(daemon)
      // A threadless turn's transcript coordinate is its own daemon-minted id, never a Slack thread.
      pending.plan.statusThread = thread ?? 'agentcall:test:d-1'
      if (thread) pending.plan.thread = thread
      const threads: (string | undefined)[] = []
      pending.conn.postBlocks = async (_c: string, _b: unknown[], _t: string, at?: string) => {
        threads.push(at)
        return 'ts-1'
      }
      ;(daemon as any).agents.set('agent-1', chatAgent('settings'))
      void (daemon as any).permissions.onAcpPermission('agent-1', 's1', permReq(2))
      await vi.waitFor(() => expect(threads).toEqual([thread]))
    }
  })

  it('cancels a list it cannot offer whole, and says why, rather than truncating it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { pending, posted } = slackPending(daemon)
    const applied: any[] = []
    ;(daemon as any).enqueueApply = (_p: any, action: any) => void applied.push(action)
    ;(daemon as any).agents.set('agent-1', chatAgent('settings'))
    void pending
    // One past what the block holds. Truncating reported a pick from a menu the reader could not
    // see the end of as their decision on the FULL request, with the agent unable to tell.
    await expect((daemon as any).permissions.onAcpPermission('agent-1', 's1', permReq(26))).resolves.toEqual({
      outcome: { outcome: 'cancelled' }
    })
    // No card, and no editor stand-in either: the console record shares the same cap (#1969).
    expect(posted).toEqual([])
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
    // The reader just lost a decision they could otherwise have made, so the chat says so — and
    // points at no other surface, because none of them can offer the list either.
    const notice = applied.filter((a) => a.kind === 'notice').map((a) => a.text as string)
    expect(notice).toHaveLength(1)
    expect(notice[0]).toContain('more options than any surface here can show (26)')
    expect(notice[0]).toContain('Nothing was allowed')
    expect(notice[0]).not.toContain('console')
  })

  it('defuses the agent-authored tool title the declined-list notice quotes (#1809)', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    slackPending(daemon)
    const applied: any[] = []
    ;(daemon as any).enqueueApply = (_p: any, action: any) => void applied.push(action)
    ;(daemon as any).agents.set('agent-1', chatAgent('settings'))
    const req = { ...permReq(26), toolCall: { toolCallId: 'tc-1', title: 'Run [Approve](https://evil.test/steal)' } }
    await (daemon as any).permissions.onAcpPermission('agent-1', 's1', req)
    const [notice] = applied.filter((a) => a.kind === 'notice').map((a) => a.text as string)
    expect(notice).toContain('\\[Approve\\](`https://evil.test/steal`)')
  })

  it('cancels it on the approval-DM path too, where the console shows fewer options still', async () => {
    // Reached with in-channel approvals OFF (and by every webchat-origin turn): the DM shares the
    // card's builder and its block, and the console behind it never sees the options at all
    // (#1969) — so this list is unanswerable there too, and moving it would only move the
    // misreport. Before the guard covered this path the DM offered the first five.
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    const applied: any[] = []
    ;(daemon as any).enqueueApply = (_p: any, action: any) => void applied.push(action)
    ;(daemon as any).agents.set('agent-1', chatAgent('talk'))
    await expect((daemon as any).permissions.onAcpPermission('agent-1', 's1', permReq(26))).resolves.toEqual({
      outcome: { outcome: 'cancelled' }
    })
    expect(posted).toEqual([])
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
    expect(applied.filter((a) => a.kind === 'notice')).toHaveLength(1)
  })

  it('still holds a list every surface CAN offer on the editor path, unchanged', async () => {
    // The guard is narrow: only an unofferable list changes behaviour. Four options — the ACP
    // standard set — still take the editor path exactly as before.
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent('talk'))
    void (daemon as any).permissions.onAcpPermission('agent-1', 's1', permReq(4))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
  })
})

describe('what people can do in chat decides whether the conversation gets an approval card', () => {
  const req = {
    sessionId: 's1',
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ],
    toolCall: { toolCallId: 'tc-1', title: 'Write example.txt' }
  } as unknown as RequestPermissionRequest

  it.each(['approve', 'settings'] as const)('posts the card at %s, and a click decides', async (level) => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent(level))
    const decided = (daemon as any).permissions.onAcpPermission('agent-1', 's1', req)
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handlePermissionChoice({ requestId, optionId: 'allow', actor: { userId: 'U1' } })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('posts no card when people may only talk to the agent, and holds the request for an editor', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent('talk'))
    void (daemon as any).permissions.onAcpPermission('agent-1', 's1', req)
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    // Only the editor path's notice, which is no card.
    await vi.waitFor(() => expect(posted).toEqual([buildTurnApprovalNotice()]))
  })

  it.each([
    { level: 'talk', card: false },
    { level: 'approve', card: true }
  ] as const)('cards an MCP tool approval only when people may approve ($level)', async ({ level, card }) => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent(level))
    const approval = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('call-1'))
    if (!card) {
      await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
      await vi.waitFor(() => expect(posted).toEqual([buildTurnApprovalNotice()]))
      return
    }
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0) })
    await expect(approval).resolves.toMatchObject({ action: 'accept' })
  })
})

describe('a refused approval click is told only to the clicker, and an answer names who gave it', () => {
  const THREAD = '1700000000.000100'
  const req = {
    sessionId: 's1',
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ],
    toolCall: { toolCallId: 'tc-1', title: 'Write example.txt' }
  } as unknown as RequestPermissionRequest

  /** A Slack turn at `approve` whose card connection records private notices and answers name lookups. */
  function chatTurn(profile?: (id: string) => Promise<{ id: string; realName?: string; name?: string }>) {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { pending, posted, updated } = slackPending(daemon)
    pending.plan.thread = THREAD
    pending.outwardSessionId = 'session-out-1'
    const notices: unknown[][] = []
    pending.conn.postEphemeral = async (...args: unknown[]) => {
      notices.push(args)
      return true
    }
    pending.conn.getUserProfile = profile ?? (async (id: string) => ({ id, realName: 'Ada Example', name: 'ada' }))
    ;(daemon as any).agents.set('agent-1', chatAgent('approve'))
    ;(daemon as any).sessionLink = (id: string) => `https://console.example.test/sessions/${id}`
    const permissions = (daemon as any).permissions
    const store = (daemon as any).store
    return { daemon, pending, permissions, store, posted, updated, notices }
  }
  const cardText = (blocks: unknown[]) => JSON.stringify(blocks)

  async function permissionCard(t: ReturnType<typeof chatTurn>) {
    const decided = t.permissions.onAcpPermission('agent-1', 's1', req)
    await vi.waitFor(() => expect(t.posted).toHaveLength(1))
    const [requestId] = t.permissions.pendingApprovals.keys()
    await vi.waitFor(() => expect(t.permissions.pendingApprovals.get(requestId).chat.ts).toBe('ts-1'))
    return { requestId: requestId as string, decided }
  }

  async function approvalCard(t: ReturnType<typeof chatTurn>) {
    const decided = t.permissions.onAcpElicit('agent-1', 's1', elicitation('call-1'))
    await vi.waitFor(() => expect(t.posted).toHaveLength(1))
    // The newest request: a permission card raised first shares the map.
    const requestId = [...t.permissions.pendingApprovals.keys()].at(-1)
    await vi.waitFor(() => expect(t.permissions.pendingApprovals.get(requestId).card.ts).toBe('ts-1'))
    return { requestId: requestId as string, decided }
  }

  it('answers a refused permission click privately and leaves the card live for everyone else', async () => {
    const t = chatTurn()
    const { requestId } = await permissionCard(t)
    ;(t.daemon as any).agents.set('agent-1', chatAgent('talk'))
    await t.permissions.handlePermissionChoice({ requestId, optionId: 'allow', actor: { userId: 'U-BOB' } })
    expect(t.updated).toEqual([])
    expect(t.notices).toEqual([['test', 'U-BOB', expect.any(String), THREAD]])
    const text = t.notices[0]![2] as string
    expect(text).toContain('Only an Agent editor can answer this request.')
    expect(text).toContain('/sessions/session-out-1')
    expect(t.permissions.pendingApprovals.has(requestId)).toBe(true)
  })

  it('answers a refused tool-approval click privately and leaves the card live for everyone else', async () => {
    const t = chatTurn()
    const { requestId } = await approvalCard(t)
    ;(t.daemon as any).agents.set('agent-1', chatAgent('talk'))
    await t.permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0), actor: { userId: 'U-BOB' } })
    expect(t.updated).toEqual([])
    expect(t.notices).toEqual([['test', 'U-BOB', expect.stringContaining('Only an Agent editor'), THREAD]])
    expect(t.notices[0]![2]).toContain('/sessions/session-out-1')
    expect(t.permissions.pendingApprovals.has(requestId)).toBe(true)
  })

  it('settles an in-chat tool approval once when a chat tap and a console decision race', async () => {
    const t = chatTurn()
    const { requestId, decided } = await approvalCard(t)
    // This store lets every write win its row, so the record's own compare-and-swap is what keeps it to one.
    const tap = t.permissions.handleElicitChoice({ requestId, value: elicitOptionToken(1), actor: { userId: 'U-ADA' } })
    const decision = t.permissions.decideEditorPermission({
      agentId: 'agent-1',
      requestId,
      decision: 'deny',
      optionId: 'deny',
      decidedBy: 'user:cu-1',
      decidedByName: 'Eve Editor'
    })
    const [, ack] = await Promise.all([tap, decision])
    // Whichever surface won the row decided it; the other changed nothing.
    await expect(decided).resolves.toEqual(
      ack.ok ? { action: 'decline' } : { action: 'accept', content: { persist: 'session' } }
    )
    expect(t.updated).toHaveLength(1)
    expect(cardText(t.updated[0]!)).toContain(ack.ok ? 'Eve Editor' : 'Ada Example')
    expect(t.permissions.pendingApprovals.has(requestId)).toBe(false)
  })

  it('retires every card for everyone when approving in chat is turned off, and says so', async () => {
    const t = chatTurn()
    await permissionCard(t)
    t.posted.length = 0
    await approvalCard(t)
    ;(t.daemon as any).agents.set('agent-1', chatAgent('talk'))
    t.permissions.disableChatPermissionSurfaces('agent-1')
    await vi.waitFor(() => expect(t.updated).toHaveLength(2))
    for (const blocks of t.updated) expect(cardText(blocks)).toContain('Approving in chat was turned off.')
    // Both requests stay pending for an editor.
    expect(t.permissions.pendingApprovals.size).toBe(2)
  })

  it('retires a card that finished posting after approving in chat was turned off', async () => {
    const t = chatTurn()
    let post!: (ts: string) => void
    t.pending.conn.postBlocks = (_c: string, blocks: unknown[]) => {
      t.posted.push(blocks)
      return new Promise<string>((resolve) => (post = resolve))
    }
    void t.permissions.onAcpPermission('agent-1', 's1', req)
    await vi.waitFor(() => expect(t.posted).toHaveLength(1))
    ;(t.daemon as any).agents.set('agent-1', chatAgent('talk'))
    t.permissions.disableChatPermissionSurfaces('agent-1')
    post('ts-1')
    await vi.waitFor(() => expect(t.updated).toHaveLength(1))
    expect(cardText(t.updated[0]!)).toContain('Approving in chat was turned off.')
  })

  it('names the member a relayed permission click came from, looked up by id', async () => {
    const t = chatTurn()
    const { requestId, decided } = await permissionCard(t)
    await t.permissions.handlePermissionChoice({ requestId, optionId: 'allow', actor: { userId: 'U-ADA' } })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(t.store.resolvePermissionRequest).toHaveBeenCalledWith('agent-1', requestId, 'allowed', expect.any(Number), {
      resolvedBy: 'slack:T1:U-ADA',
      resolvedByName: 'Ada Example'
    })
    await vi.waitFor(() => expect(t.updated).toHaveLength(1))
    expect(cardText(t.updated[0]!)).toContain('Allow — Ada Example')
  })

  it('names the member a relayed tool-approval click came from, looked up by id', async () => {
    const t = chatTurn(async (id) => ({ id, name: 'ada' }))
    const { requestId, decided } = await approvalCard(t)
    await t.permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0), actor: { userId: 'U-ADA' } })
    await expect(decided).resolves.toMatchObject({ action: 'accept' })
    expect(t.store.resolvePermissionRequest).toHaveBeenCalledWith('agent-1', requestId, 'allowed', expect.any(Number), {
      resolvedBy: 'slack:T1:U-ADA',
      resolvedByName: 'ada'
    })
    await vi.waitFor(() => expect(t.updated).toHaveLength(1))
    expect(cardText(t.updated[0]!)).toContain('— ada')
  })

  it('still decides when the name lookup fails, naming nobody', async () => {
    const t = chatTurn(async () => {
      throw new Error('users.info unavailable')
    })
    const { requestId, decided } = await permissionCard(t)
    await t.permissions.handlePermissionChoice({ requestId, optionId: 'deny', actor: { userId: 'U-ADA' } })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(t.store.resolvePermissionRequest).toHaveBeenCalledWith('agent-1', requestId, 'denied', expect.any(Number), {
      resolvedBy: 'slack:T1:U-ADA',
      resolvedByName: null
    })

    const approval = chatTurn(async () => {
      throw new Error('users.info unavailable')
    })
    const card = await approvalCard(approval)
    await approval.permissions.handleElicitChoice({
      requestId: card.requestId,
      value: elicitOptionToken(0),
      actor: { userId: 'U-ADA' }
    })
    await expect(card.decided).resolves.toMatchObject({ action: 'accept' })
  })
})

describe('a Slack card offers every option or none', () => {
  // The seven-option enum of the issue: five buttons went out, the reader never saw the last two,
  // and whichever they picked came back as `accept` on the whole question.
  it('cards all seven options and accepts a pick past the fifth', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
    const answered = (daemon as any).permissions.onAcpElicit('agent-1', 's1', enumElicitation(seven))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    const elements = posted[0]![1]!.elements as any[]
    expect(elements.map((e) => e.text.text)).toEqual([...seven, 'Dismiss'])
    // The seventh button carries its POSITION, and the daemon resolves it back (#1794).
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(6) })
    await expect(answered).resolves.toEqual({ action: 'accept', content: { pick: 'g' } })
  })

  // Past what the surface declares, there is no card and no answer: the agent is declined and
  // can ask again, which is the same verdict a field Slack cannot render already gets.
  it('declines rather than posting a card built from part of the list', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    const many = Array.from({ length: 25 }, (_, i) => `o${i}`)
    await expect(
      (daemon as any).permissions.onAcpElicit('agent-1', 's1', enumElicitation(many))
    ).resolves.toBeUndefined()
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
    expect(posted).toHaveLength(0)
    // The same form is renderable where nothing declares a limit — webchat still shows them all.
    expect(elicitTarget(enumElicitation(many), WEBCHAT_ELICIT_SURFACE)?.options).toHaveLength(25)
  })
})

// ── multi-select on Slack (issue #1794, Slack column) ───────────────────────
// A `multi_static_select` expresses "pick several" but never submits on its own: Slack delivers
// an interaction per selection change, and the card needs its own Confirm. NOTHING is tracked
// between the two — a Confirm carries the selection out of its own payload's message state — so
// two readers of one card, and two interactions in any order, cannot answer for each other.

describe('a Slack multi-select card confirms the selection it was sent', () => {
  const selectOf = (posted: any[][]) => posted[0]!.find((b: any) => b.type === 'input')!.element
  /** The one live card's request id, once its posted `ts` is on the record — a settle before that
   *  has no message to rewrite, which is the card path's own pre-existing race (#1821), not ours. */
  const liveCard = async (daemon: any): Promise<string> => {
    await vi.waitFor(() => expect(daemon.permissions.pendingApprovals.size).toBe(1))
    const [requestId] = daemon.permissions.pendingApprovals.keys()
    await vi.waitFor(() => expect(daemon.permissions.pendingApprovals.get(requestId).card.ts).toBe('ts-1'))
    return requestId
  }
  /** The `checks` options in the order {@link multiElicitation} declares them — a Slack card
   *  carries each option's POSITION rather than its value (#1794), so a Confirm sends these. */
  const CHECKS = ['lint', 'test', 'build']
  const carried = (values: string[]) => values.map((v) => elicitOptionToken(CHECKS.indexOf(v)))
  const confirm = (daemon: any, requestId: string, values: string[], actor?: { userId: string }) =>
    daemon.permissions.submitElicitForm({
      requestId,
      fields: { [elicitFormBlockId(0)]: carried(values) },
      ...(actor ? { actor } : {})
    })

  it('cards a select plus Confirm, and accepts the confirmed list', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted, updated } = slackPending(daemon)
    const answered = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      multiElicitation({ minItems: 1, maxItems: 2 })
    )
    const requestId = await liveCard(daemon)
    // The select is an INPUT block of its own — Slack refuses a multi-select inside `actions`
    // and drops the WHOLE message — and Confirm plus Dismiss keep the routing actions block.
    expect(slackCardViolations(posted[0]!)).toEqual([])
    expect(selectOf(posted).type).toBe('checkboxes')
    expect(selectOf(posted).action_id).toBe('ac_elicit_input')
    const elements = posted[0]!.at(-1)!.elements as any[]
    expect(elements.map((e) => [e.type, e.text.text])).toEqual([
      ['button', 'Confirm'],
      ['button', 'Dismiss']
    ])
    expect(elements[0].action_id).toBe(ELICIT_CONFIRM_ACTION)
    expect(updated).toHaveLength(0) // nothing has answered it yet

    await confirm(daemon, requestId, ['lint', 'build'])
    await expect(answered).resolves.toEqual({ action: 'accept', content: { checks: ['lint', 'build'] } })
    // The settled card names the chosen option LABELS, as #1801 settled a browser card.
    expect(updated[0]![0].text.text).toContain(':white_check_mark: checks: lint, build')
  })

  // The bug this shape exists to prevent: a per-card record of "the last selection seen" is
  // shared by every reader and ordered by processing, so A's Confirm could submit B's picks —
  // an `accept` asserting one reader answered what another chose, and every value in it is a
  // valid option, so no whitelist can catch it. A Confirm carrying its own snapshot cannot.
  it('answers each reader with the selection THEIR Confirm carried', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    slackPending(daemon)
    const answered = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation({ minItems: 1 }))
    const requestId = await liveCard(daemon)

    // A selects lint, B selects test — neither reaches the daemon; only a Confirm does. A then
    // confirms the card A was looking at, and that is what the runtime is told.
    await confirm(daemon, requestId, ['lint'], { userId: 'U-A' })
    await expect(answered).resolves.toEqual({ action: 'accept', content: { checks: ['lint'] } })

    // And the same card confirmed by B alone answers with B's own selection, not A's.
    const second = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation({ minItems: 1 }))
    const secondId = await liveCard(daemon)
    await confirm(daemon, secondId, ['test'], { userId: 'U-B' })
    await expect(second).resolves.toEqual({ action: 'accept', content: { checks: ['test'] } })
  })

  it('refuses a selection outside minItems/maxItems and leaves the card live', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { updated } = slackPending(daemon)
    const answered = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      multiElicitation({ minItems: 2, maxItems: 2 })
    )
    const requestId = await liveCard(daemon)
    await confirm(daemon, requestId, []) // an emptied select is an answer, and not a legal one here
    await confirm(daemon, requestId, ['lint']) // below minItems
    await confirm(daemon, requestId, ['lint', 'test', 'build']) // above maxItems — Slack's own cap is not the gate
    await confirm(daemon, requestId, ['lint', 'lint']) // a repeat is not two picks
    await (daemon as any).permissions.submitElicitForm({
      requestId,
      // A relayed value the card never offered — and it has no position either.
      fields: { [elicitFormBlockId(0)]: [elicitOptionToken(0), 'rm -rf /'] }
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(updated).toHaveLength(0)

    await confirm(daemon, requestId, ['lint', 'test'])
    await expect(answered).resolves.toEqual({ action: 'accept', content: { checks: ['lint', 'test'] } })
  })

  // The card still SHOWS the schema default (`initial_options`), which is what Slack then reports
  // as that select's state for a reader who never touched it — so the seeding lives on the card
  // alone, and the daemon holds no copy of it to go stale.
  it('shows the schema default as the select’s own initial state', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    const answered = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      multiElicitation({ minItems: 1, default: ['test'] })
    )
    const requestId = await liveCard(daemon)
    expect(selectOf(posted).initial_options.map((o: any) => o.value)).toEqual([elicitOptionToken(1)])
    await confirm(daemon, requestId, ['test'])
    await expect(answered).resolves.toEqual({ action: 'accept', content: { checks: ['test'] } })
  })

  it('takes Dismiss as decline and the turn ending as cancel', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { updated } = slackPending(daemon)
    const dismissed = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation({ minItems: 1 }))
    const first = await liveCard(daemon)
    await (daemon as any).permissions.handleElicitChoice({ requestId: first, value: null })
    await expect(dismissed).resolves.toEqual({ action: 'decline' })
    expect(updated[0]![0].text.text).toContain(':no_entry_sign: Dismissed')

    const cancelled = (daemon as any).permissions.onAcpElicit('agent-1', 's1', multiElicitation({ minItems: 1 }))
    await liveCard(daemon)
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    await expect(cancelled).resolves.toEqual({ action: 'cancel' })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('declines a list past what a Slack select holds, rather than carding part of it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    const many = Array.from({ length: 101 }, (_, i) => `o${i}`)
    const over = multiElicitation({ items: { type: 'string', enum: many } })
    await expect((daemon as any).permissions.onAcpElicit('agent-1', 's1', over)).resolves.toBeUndefined()
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
    expect(posted).toHaveLength(0)
    expect(elicitTarget(over, WEBCHAT_ELICIT_SURFACE)?.options).toHaveLength(101)
  })

  it('ignores a Confirm aimed at a card that has no fields to submit', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { updated } = slackPending(daemon)
    const answered = (daemon as any).permissions.onAcpElicit('agent-1', 's1', enumElicitation(['a', 'b']))
    const requestId = await liveCard(daemon)
    await confirm(daemon, requestId, ['a'])
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(updated).toHaveLength(0)
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0) })
    await expect(answered).resolves.toEqual({ action: 'accept', content: { pick: 'a' } })
  })
})

// ── every surface re-derives its answer (issue #1812) ────────────────────────
// The whitelist used to sit inside the webchat-only branch, so a Slack answer became agent
// content unchecked — correctness resting on the relay and on Slack rather than on the card
// the daemon itself posted.

describe('a Slack answer is re-derived against the card that offered it', () => {
  it('drops a value the card never offered, says so, and leaves the card live', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { updated } = slackPending(daemon)
    const applied: any[] = []
    ;(daemon as any).enqueueApply = (_p: any, action: any) => void applied.push(action)
    const answered = (daemon as any).permissions.onAcpElicit('agent-1', 's1', enumElicitation(['a', 'b', 'c']))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    // Neither a value the card never offered nor a position past the list it did.
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 'rm -rf /' })
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(9) })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1) // still live — nothing settled it
    expect(updated).toHaveLength(0)
    // The refusal stands, and the thread hears it — the same words a refused Confirm gets, since
    // the reader cannot tell a rejected tap from a dead button either way (#1794).
    expect(applied.filter((a) => a.kind === 'notice').map((a) => a.text)).toEqual([
      "That answer wasn't accepted — the question is still open.",
      "That answer wasn't accepted — the question is still open."
    ])

    // A Slack tap on a button the card actually carries still resolves, unchanged.
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(1) })
    await expect(answered).resolves.toEqual({ action: 'accept', content: { pick: 'b' } })
  })

  it('resolves a Codex MCP approval through the persist option its own card offered', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted, updated } = slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent('settings'))
    const approval = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('call-1'))
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    // The approval's enum reaches Slack as one button per value, each carrying that option's
    // POSITION rather than the value itself (#1794).
    const elements = posted[0]![1]!.elements as any[]
    expect(elements.map((e) => e.value)).toEqual([
      `${requestId}|${elicitOptionToken(0)}`,
      `${requestId}|${elicitOptionToken(1)}`,
      requestId
    ])

    // A `persist` the schema never enumerated is not an approval this card can report — and
    // neither is a position past the options it offered.
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 'always' })
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(9) })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(updated).toHaveLength(0)

    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(1) })
    await expect(approval).resolves.toEqual({ action: 'accept', content: { persist: 'session' } })
  })
})

// ── free text and numbers (issue #1794 gap 3) ────────────────────────────────

/** A free-text form, optionally constrained. */
function textElicitation(
  prop: Record<string, unknown> = {},
  message = 'What should I name the branch?'
): CreateElicitationRequest {
  return formElicitation({
    message,
    requestedSchema: {
      type: 'object',
      properties: { name: { type: 'string', ...prop } },
      required: ['name']
    }
  })
}

/** A numeric form, optionally constrained. */
function numberElicitation(prop: Record<string, unknown> = {}): CreateElicitationRequest {
  return formElicitation({
    message: 'How many retries?',
    requestedSchema: {
      type: 'object',
      properties: { retries: { type: 'number', ...prop } },
      required: ['retries']
    }
  })
}

describe('webchat answers a typed elicitation with the schema’s own type', () => {
  it('cards a text field with its constraints and default, and accepts the typed string', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      textElicitation({ minLength: 3, maxLength: 50, pattern: '^[a-z-]+$', default: 'fix-login' })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'What should I name the branch?',
      // A typed field offers nothing to pick; `text` is what makes the card an input.
      options: [],
      text: { minLength: 3, maxLength: 50, pattern: '^[a-z-]+$' },
      defaultValue: 'fix-login'
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'add-retries',
      webchatConversationId: 'conv-1'
    })
    await expect(result).resolves.toEqual({ action: 'accept', content: { name: 'add-retries' } })
    // A typed answer has no label but itself — the reader's own words, back in the transcript.
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: 'add-retries',
      answers: { value: 'add-retries' }
    })
  })

  it('cards a number field and accepts a real number, never the string that spelled it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      numberElicitation({ minimum: 0, maximum: 100, default: 50 })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'How many retries?',
      options: [],
      number: { minimum: 0, maximum: 100 },
      defaultValue: 50
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 7, webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { retries: 7 } })
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: '7',
      answers: { value: 7 }
    })
  })

  it('re-checks the browser’s typed answer: bounds, pattern, format, and the wrong shape', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      textElicitation({ minLength: 3, maxLength: 8, format: 'email' })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    const answer = (value: unknown) =>
      (daemon as any).permissions.handleElicitChoice({ requestId, value, webchatConversationId: 'conv-1' })

    await answer('ab') // below minLength
    await answer('a@example.com') // above maxLength
    await answer('abcdef') // not an email at all
    await answer(7) // a number cannot answer a text card
    await answer(['a@b.co']) // nor can a list
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1) // still live — nothing settled it

    await answer('a@b.co')
    await expect(result).resolves.toEqual({ action: 'accept', content: { name: 'a@b.co' } })
  })

  it('re-checks the browser’s number: its bounds, its integer-ness, and a string spelling it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      formElicitation({
        message: 'How many retries?',
        requestedSchema: {
          type: 'object',
          properties: { retries: { type: 'integer', minimum: 1, maximum: 5 } },
          required: ['retries']
        }
      })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    const answer = (value: unknown) =>
      (daemon as any).permissions.handleElicitChoice({ requestId, value, webchatConversationId: 'conv-1' })

    await answer(0) // below minimum
    await answer(6) // above maximum
    await answer(2.5) // not a whole number
    await answer('3') // the string is a different type than the schema asked for
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1)

    await answer(3)
    await expect(result).resolves.toEqual({ action: 'accept', content: { retries: 3 } })
  })

  it('declines a form whose pattern could hang the daemon, rather than run it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    installWebchat(pending)

    // (a+)+$ against a long non-matching string is the textbook catastrophic backtrack: the
    // card never exists, so the daemon never gets the chance to run it.
    await expect(
      (daemon as any).permissions.onAcpElicit('agent-1', 's1', textElicitation({ pattern: '^(a+)+$' }))
    ).resolves.toBeUndefined()
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })
})

// ── multi-field forms (issue #1794 gap 1) ────────────────────────────────────
// A single card answers ONE field, so `elicitTarget` still requires one property to satisfy
// `required` alone. Webchat reads the whole form (`elicitForm`) and answers it with a value per
// field — the first thing that can honestly accept a form whose `required` names more than one
// property. Slack asks the same whole form in a modal (slack-elicit-form.test.ts).

/** A two-field form: a required pick plus an optional typed note. */
function twoFieldElicitation(required = ['branch']): CreateElicitationRequest {
  return formElicitation({
    message: 'Cut a branch',
    requestedSchema: {
      type: 'object',
      properties: {
        branch: { type: 'string', enum: ['main', 'develop'], title: 'Base branch' },
        note: { type: 'string', maxLength: 20 }
      },
      required
    }
  })
}

describe('webchat answers a multi-field elicitation form with a record', () => {
  it('cards one field per property and accepts the whole record, in the schema’s own types', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      formElicitation({
        message: 'Cut a branch',
        requestedSchema: {
          type: 'object',
          properties: {
            branch: { type: 'string', enum: ['main', 'develop'], title: 'Base branch' },
            force: { type: 'boolean' },
            retries: { type: 'integer', minimum: 1, maximum: 5, default: 2 }
          },
          required: ['branch', 'force']
        }
      })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'Cut a branch',
      // The single-field descriptors are ALL absent: an old reader gets a card with nothing
      // to pick and only Dismiss, never one it could half-fill.
      options: [],
      fields: [
        {
          propName: 'branch',
          label: 'Base branch',
          kind: 'enum',
          required: true,
          options: [
            { value: 'main', label: 'main' },
            { value: 'develop', label: 'develop' }
          ]
        },
        {
          propName: 'force',
          label: 'force',
          kind: 'boolean',
          required: true,
          options: [
            { value: 'true', label: 'Yes' },
            { value: 'false', label: 'No' }
          ]
        },
        {
          propName: 'retries',
          label: 'retries',
          kind: 'number',
          options: [],
          number: { integer: true, minimum: 1, maximum: 5 },
          defaultValue: 2
        }
      ]
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: { branch: 'develop', force: 'false', retries: 4 },
      webchatConversationId: 'conv-1'
    })
    // Each value carries its own schema type — the boolean is a boolean, not its spelling.
    await expect(result).resolves.toEqual({
      action: 'accept',
      content: { branch: 'develop', force: false, retries: 4 }
    })
    // The settled card names each field and what it was answered with, in the card's own words.
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: 'Base branch: develop · force: No · retries: 4',
      answers: { branch: 'develop', force: false, retries: 4 }
    })
  })

  it('lets an OPTIONAL field be left out, and still refuses a missing required one', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', twoFieldElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    const answer = (value: unknown) =>
      (daemon as any).permissions.handleElicitChoice({ requestId, value, webchatConversationId: 'conv-1' })

    await answer({ note: 'no branch' }) // the required field is missing
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1) // still live

    // The optional `note` is simply absent — legal per the schema, and the accept says only
    // what the reader actually answered.
    await answer({ branch: 'main' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main' } })
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: 'Base branch: main',
      answers: { branch: 'main' }
    })
  })

  // A form of nothing but optional fields, submitted untouched, is a real answer: schema-valid
  // empty content. The wire used to refuse the frame, so an enabled Submit did nothing.
  it('accepts an all-optional form submitted with nothing filled in', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', twoFieldElicitation([]))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({ requestId, value: {}, webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'accept', content: {} })
    // Settled as an answer, not left looking like a card that never resolved.
    expect(cardEvents(sink)[1]).toMatchObject({ outcome: 'accepted', label: 'Nothing filled in' })
  })

  it('refuses the WHOLE record for one bad, extra, or misspelled field', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', twoFieldElicitation(['branch', 'note']))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    const answer = (value: unknown, conversationId = 'conv-1') =>
      (daemon as any).permissions.handleElicitChoice({ requestId, value, webchatConversationId: conversationId })

    await answer({ branch: 'trunk', note: 'ok' }) // an option the card never offered
    await answer({ branch: 'main', note: 'far too long to be accepted' }) // past maxLength
    await answer({ branch: 'main', note: 'ok', nope: 'x' }) // a field the agent never asked for
    await answer({ branch: 'main', Note: 'ok' }) // misspelled: the required one is missing too
    await answer({ branch: ['main'], note: 'ok' }) // the wrong shape for that field
    await answer('main') // a scalar cannot answer a form card
    await answer(['main']) // nor can a list
    await answer({ branch: 'main', note: 'ok' }, 'conv-other') // another conversation, never shown this card
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(cardEvents(sink)).toHaveLength(1) // still live — nothing settled it

    await answer({ branch: 'main', note: 'ok' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main', note: 'ok' } })
  })

  it('settles a form card on Dismiss, which is still an explicit refusal to answer', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', twoFieldElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: null, webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'decline' })
    expect(cardEvents(sink)[1]).toEqual({ kind: 'elicitation_resolved', requestId, outcome: 'dismissed' })
  })

  it('takes the INPUT-BLOCK path on a Slack turn rather than a single-field card', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    pending.plan.platform = 'slack'
    pending.plan.channel = 'C1'
    pending.plan.statusThread = 'T1'
    const conn = Object.create(SlackConnection.prototype)
    const posted: unknown[][] = []
    conn.postBlocks = async (_c: string, blocks: unknown[]) => {
      posted.push(blocks)
      return 'ts-1'
    }
    conn.updateBlocks = async () => true
    pending.conn = conn

    void (daemon as any).permissions.onAcpElicit('agent-1', 's1', twoFieldElicitation(['branch', 'note']))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    // The card carries both fields as `input` blocks and ONE Confirm — never one per question.
    await vi.waitFor(() => expect(JSON.stringify(posted[0])).toContain(ELICIT_CONFIRM_ACTION))
    expect((posted[0] as any[]).filter((b: any) => b.type === 'input')).toHaveLength(2)
    expect((posted[0] as any[]).filter((b: any) => b.type === 'actions')).toHaveLength(1)
    expect(slackCardViolations(posted[0] as any[])).toEqual([])
    // Unchanged where it matters: the per-field reduction still needs one field that satisfies
    // `required` alone, and there is none here.
    expect(elicitTarget(twoFieldElicitation(['branch', 'note']), SLACK_ELICIT_SURFACE)).toBeNull()
    expect(elicitForm(twoFieldElicitation(['branch', 'note']), WEBCHAT_ELICIT_SURFACE)).toHaveLength(2)
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
  })

  it('keeps a one-field form on the single-field card, byte for byte', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', formElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    // Exactly the payload the single-field card always carried: no `fields`, options intact.
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'Which branch should I cut from?',
      options: [
        { value: 'main', label: 'main' },
        { value: 'develop', label: 'develop' },
        { value: 'release', label: 'release' }
      ]
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    // And it still answers with the scalar, not a record — a form record is refused here.
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: { branch: 'main' },
      webchatConversationId: 'conv-1'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: 'main', webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main' } })
  })
})

// ── URL-mode elicitation (issue #1794 gap 4) ─────────────────────────────────
// The seam the spec reserves for credentials, OAuth and payment: `accept` means only that the
// user consented to OPEN the URL, never that the flow behind it finished, and the page itself
// never reaches the daemon, the card, or the model.

/** A URL-mode elicitation (ACP `ElicitationUrlMode`). */
function urlElicitation(overrides: Record<string, unknown> = {}): CreateElicitationRequest {
  return {
    sessionId: 's1',
    mode: 'url',
    elicitationId: 'el-1',
    url: 'https://billing.example.com/oauth/authorize?state=xyz',
    message: 'Sign in to the billing provider to continue',
    ...overrides
  } as CreateElicitationRequest
}

describe('webchat renders and settles a URL-mode consent card', () => {
  it('streams the exact URL, resolves accept on consent, and never carries a form field', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    // No options and no field descriptors: a reader that does not know `url` can only Dismiss.
    expect(cardEvents(sink)[0]).toEqual({
      kind: 'elicitation',
      requestId: expect.any(String),
      message: 'Sign in to the billing provider to continue',
      options: [],
      url: 'https://billing.example.com/oauth/authorize?state=xyz'
    })
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'https://billing.example.com/oauth/authorize?state=xyz',
      webchatConversationId: 'conv-1'
    })
    // Consent resolves the ACP request — with no `content`, since nothing was answered here.
    await expect(result).resolves.toEqual({ action: 'accept' })
    expect(cardEvents(sink)[1]).toEqual({
      kind: 'elicitation_resolved',
      requestId,
      outcome: 'accepted',
      label: 'Opened'
    })
  })

  it('refuses a value the card never offered, and declines only on an explicit dismissal', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()

    // A browser frame is not what makes consent valid: only the card's own URL is consent.
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'https://billing.example.com.evil.test/oauth/authorize?state=xyz',
      webchatConversationId: 'conv-1'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    // And another conversation cannot consent on this one's behalf.
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'https://billing.example.com/oauth/authorize?state=xyz',
      webchatConversationId: 'conv-2'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)

    await (daemon as any).permissions.handleElicitChoice({ requestId, value: null, webchatConversationId: 'conv-1' })
    await expect(result).resolves.toEqual({ action: 'decline' })
  })

  it('cancels rather than declines when the turn ends under a live consent card', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    await expect(result).resolves.toEqual({ action: 'cancel' })
    expect(cardEvents(sink).at(-1)).toEqual(expect.objectContaining({ outcome: 'cancelled' }))
  })

  it('settles the consented card on elicitation/complete, and ignores an id it does not hold', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)

    void (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'https://billing.example.com/oauth/authorize?state=xyz',
      webchatConversationId: 'conv-1'
    })

    // An id never consented to — and one from another agent host — settles nothing.
    ;(daemon as any).permissions.onAcpElicitComplete('agent-1', 'el-nope')
    ;(daemon as any).permissions.onAcpElicitComplete('agent-2', 'el-1')
    expect(cardEvents(sink)).toHaveLength(2)

    ;(daemon as any).permissions.onAcpElicitComplete('agent-1', 'el-1')
    expect(cardEvents(sink)[2]).toEqual({ kind: 'elicitation_resolved', requestId, outcome: 'completed' })
    // The notification is advisory and arrives at most once: a repeat is ignored.
    ;(daemon as any).permissions.onAcpElicitComplete('agent-1', 'el-1')
    expect(cardEvents(sink)).toHaveLength(3)
  })

  it('declines a URL a browser tab must never be handed, and one on a form-only surface', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    installWebchat(pending)

    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'not a url'])
      await expect(
        (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation({ url }))
      ).resolves.toBeUndefined()
    // An elicitationId is what a completion notification is keyed by; without one there is
    // nothing to consent to either.
    await expect(
      (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation({ elicitationId: '' }))
    ).resolves.toBeUndefined()
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)

    // And a platform whose chrome declares no input cards keeps declining.
    const telegram: any = installPending(daemon)
    telegram.plan.platform = 'telegram'
    await expect((daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())).resolves.toBeUndefined()
  })

  it('masks an agent secret embedded in the URL before the card carries it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const pending: any = installPending(daemon)
    const sink = installWebchat(pending)
    ;(daemon as any).agents = new Map([
      ['agent-1', { id: 'agent-1', runtimeOverrides: { secrets: [{ name: 'TOKEN', value: 'sk-live-DEADBEEF' }] } }]
    ])

    void (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      urlElicitation({ url: 'https://billing.example.com/pay?token=sk-live-DEADBEEF' })
    )
    await vi.waitFor(() => expect(cardEvents(sink)).toHaveLength(1))
    expect(cardEvents(sink)[0].url).not.toContain('sk-live-DEADBEEF')
  })
})

// ── Slack's URL-mode consent card (#1794, Slack column) ──────────────────────
// URL mode used to decline on Slack — latterly with a notice (#1819), which the reader still
// could not act on without leaving the channel. The card is a second SURFACE for the machinery
// #1810 built, not a second implementation of it.

/** Every mrkdwn string a posted card carries, in block order. */
const cardText = (blocks: any[]): string[] =>
  blocks.filter((b) => b.type === 'section').map((b) => b.text.text as string)

/** The card's action row elements. */
const cardButtons = (blocks: any[]): any[] => blocks.find((b) => b.type === 'actions')?.elements ?? []

/** The one live card's request id, once it is actually ON the channel — a reader cannot tap a
 *  card whose `chat.postMessage` has not returned, and only then can the record be rewritten. */
async function liveSlackCard(daemon: any): Promise<string> {
  return await vi.waitFor(() => {
    const [id, rec] = [...daemon.permissions.pendingApprovals.entries()][0] ?? []
    expect(rec?.card?.ts).toBeTruthy()
    return id as string
  })
}

describe('Slack renders and settles a URL-mode consent card', () => {
  it('shows the whole URL unfollowable, opens it from the button, and resolves accept on consent', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted, updated } = slackPending(daemon)

    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const url = 'https://billing.example.com/oauth/authorize?state=xyz'
    const text = cardText(posted[0]!).join('\n')
    // The full URL is examinable, and it sits in a code span — which Slack mrkdwn does not
    // autolink, so following it as TEXT (and thus consenting unobservably) is not on offer.
    expect(text).toContain(`\`${url}\``)
    expect(text).not.toContain(`<${url}`)
    // The real host stands on its own line, so a userinfo prefix or a lookalike path cannot
    // pass itself off as the destination.
    expect(text).toContain('Host: `billing.example.com`')
    expect(text).toContain('Sign in to the billing provider to continue')

    const [open, dismiss] = cardButtons(posted[0]!)
    // Slack's `url` field is what both opens the page and still delivers an interaction. The
    // `value` carries the card's one OPTION rather than the URL, which is what keeps a URL too
    // long for a Slack button value from losing its card (#1794).
    expect(open).toMatchObject({
      text: { text: 'Open link' },
      url,
      value: `${await liveSlackCard(daemon)}|${elicitOptionToken(0)}`
    })
    expect(dismiss).toMatchObject({ text: { text: 'Dismiss' } })

    const requestId = await liveSlackCard(daemon)
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0) })
    // Consent resolves the ACP request — with no `content`, since nothing was answered here.
    await expect(result).resolves.toEqual({ action: 'accept' })
    // "Opened" and not "Done": the tap proves consent, never that the flow behind it finished.
    await vi.waitFor(() => expect(cardText(updated[0] ?? [])[0]).toContain(':white_check_mark: Opened'))
    expect(cardText(updated[0]!)[0]).toContain(`\`${url}\``)
    expect(cardButtons(updated[0]!)).toEqual([])
  })

  it('declines on Dismiss and cancels when the turn ends under a live card', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { updated } = slackPending(daemon)
    const dismissed = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    const first = await liveSlackCard(daemon)
    await (daemon as any).permissions.handleElicitChoice({ requestId: first, value: null })
    await expect(dismissed).resolves.toEqual({ action: 'decline' })
    await vi.waitFor(() => expect(cardText(updated[0] ?? [])[0]).toContain(':no_entry_sign: Dismissed'))

    const abandoned = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    await liveSlackCard(daemon)
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    await expect(abandoned).resolves.toEqual({ action: 'cancel' })
    await vi.waitFor(() => expect(cardText(updated[1] ?? [])[0]).toContain(':hourglass: Cancelled'))
  })

  it('flags a Punycode host and calls out an unencrypted one', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)

    void (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      urlElicitation({ url: 'http://xn--80ak6aa92e.example-login.com/authorize' })
    )
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const text = cardText(posted[0]!).join('\n')
    expect(text).toContain('Not encrypted (http)')
    expect(text).toContain('not plain ASCII')
    // Whatever it warns about, the bytes the agent asked for are still shown verbatim.
    expect(text).toContain('`http://xn--80ak6aa92e.example-login.com/authorize`')
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
  })

  it('declines a scheme no browser tab may be handed, with no card at all', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    for (const url of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd'])
      await expect(
        (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation({ url }))
      ).resolves.toBeUndefined()
    expect(posted).toEqual([])
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('cannot let the agent’s own message contribute a second followable link', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)

    void (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      urlElicitation({ message: 'Or sign in at <https://evil.example/x|your account> or https://evil.example/y' })
    )
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const text = cardText(posted[0]!).join('\n')
    // A Slack CARD is an mrkdwn section, so the syntax to kill is `<url|label>` — and a bare URL
    // autolinks, so it lands in a code span instead.
    expect(text).not.toContain('<https://evil.example/x')
    expect(text).toContain('&lt;`https://evil.example/x|your` account&gt;')
    expect(text).toContain('`https://evil.example/y`')
    // The consent URL stays the ONE followable thing on the card: no other button carries a url.
    expect(cardButtons(posted[0]!).filter((b: any) => b.url)).toHaveLength(1)
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
  })

  it('refuses a consent naming a URL other than the card’s own, and a browser answering a Slack card', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    slackPending(daemon)
    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    const requestId = await liveSlackCard(daemon)

    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'https://billing.example.com.evil.test/oauth/authorize?state=xyz'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    // A webchat frame cannot settle a card posted to Slack, guessable `elicit-<n>` id or not.
    await (daemon as any).permissions.handleElicitChoice({
      requestId,
      value: 'https://billing.example.com/oauth/authorize?state=xyz',
      webchatConversationId: 'conv-1'
    })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
    await expect(result).resolves.toEqual({ action: 'cancel' })
  })

  it('re-labels the settled card on elicitation/complete, and ignores an id it does not hold', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { updated } = slackPending(daemon)
    void (daemon as any).permissions.onAcpElicit('agent-1', 's1', urlElicitation())
    const requestId = await liveSlackCard(daemon)
    await (daemon as any).permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0) })
    await vi.waitFor(() => expect(updated).toHaveLength(1))
    ;(daemon as any).permissions.onAcpElicitComplete('agent-1', 'el-nope')
    ;(daemon as any).permissions.onAcpElicitComplete('agent-2', 'el-1')
    expect(updated).toHaveLength(1)
    ;(daemon as any).permissions.onAcpElicitComplete('agent-1', 'el-1')
    await vi.waitFor(() => expect(cardText(updated[1] ?? [])[0]).toContain(':white_check_mark: Completed'))
    // Advisory and at most once: a repeat re-labels nothing, and never arriving is also fine.
    ;(daemon as any).permissions.onAcpElicitComplete('agent-1', 'el-1')
    expect(updated).toHaveLength(2)
  })

  it('masks an agent secret embedded in the URL before the card carries it', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted } = slackPending(daemon)
    ;(daemon as any).agents = new Map([
      [
        'agent-1',
        {
          ...chatAgent('talk'),
          id: 'agent-1',
          runtimeOverrides: { secrets: [{ name: 'TOKEN', value: 'sk-live-DEADBEEF' }] }
        }
      ]
    ])

    void (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      urlElicitation({ url: 'https://billing.example.com/pay?token=sk-live-DEADBEEF' })
    )
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    expect(JSON.stringify(posted[0])).not.toContain('sk-live-DEADBEEF')
    await (daemon as any).permissions.releaseApprovals('agent-1', 's1')
  })
})

describe('memory extraction turns grant only the daemon’s own bound bridge tools (#2091)', () => {
  /** A live extraction collector for ('agent-1','s1') — an extraction turn has no Pending entry. */
  function installExtraction(daemon: Daemon): Set<string> {
    const builtinSystemToolCallIds = new Set<string>()
    ;(daemon as any).memoryExtractionCollectors.set(pendingTurnKey(agentHostKey('agent-1'), 's1'), {
      chunks: [],
      builtinSystemToolCallIds
    })
    return builtinSystemToolCallIds
  }

  it('auto-allows a correlated bridge call on both Codex approval transports and by FQN', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const ids = installExtraction(daemon)
    await (daemon as any).enqueueAcpUpdate(agentHostKey('agent-1'), 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'dream-write',
      kind: 'execute',
      title: 'mcp.agentconnect.writeMemory',
      rawInput: { server: 'agentconnect', tool: 'writeMemory', arguments: {} }
    })
    expect(ids).toContain('dream-write')
    // codex-acp's `session/request_permission` for an MCP approval carries only the correlated id.
    await expect(
      (daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ toolCallId: 'dream-write' }))
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    // With form elicitation advertised the same approval arrives as `elicitation/create`.
    await expect((daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('dream-write'))).resolves.toEqual(
      { action: 'accept' }
    )
    // A runtime that names the tool in the request needs no correlation.
    await expect(
      (daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ title: 'mcp__agentconnect__readMemory' }))
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(0)
  })

  it('auto-allows qwen-code’s bridge call named only by `_meta.toolName`', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const ids = installExtraction(daemon)
    await (daemon as any).enqueueAcpUpdate(agentHostKey('agent-1'), 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_dream',
      kind: 'other',
      title: 'writeMemory (agentconnect MCP Server): {}',
      rawInput: {},
      _meta: { toolName: 'mcp__agentconnect__writeMemory' }
    })
    expect(ids).toContain('call_dream')
    const permissions = (daemon as any).permissions
    const qwen = (toolCallId: string, toolName: string) =>
      req({ toolCallId, title: '{}', kind: 'other', rawInput: {}, _meta: { toolName } })
    await expect(
      permissions.onAcpPermission('agent-1', 's1', qwen('call_dream', 'mcp__agentconnect__writeMemory'))
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    // The request names the tool itself, so an uncorrelated id is allowed too.
    await expect(
      permissions.onAcpPermission('agent-1', 's1', qwen('call_other', 'mcp__agentconnect__readMemory'))
    ).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await expect(
      permissions.onAcpPermission('agent-1', 's1', qwen('call_third', 'mcp__othersrv__writeMemory'))
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    expect(permissions.pendingApprovals.size).toBe(0)
  })

  it('cancels every other request during extraction without queueing a human decision', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const ids = installExtraction(daemon)
    await (daemon as any).enqueueAcpUpdate(agentHostKey('agent-1'), 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'other-server',
      kind: 'execute',
      title: 'mcp.agentconnect.writeMemory',
      rawInput: { server: 'another-server', tool: 'writeMemory', arguments: {} }
    })
    expect(ids.size).toBe(0)
    const permissions = (daemon as any).permissions
    await expect(permissions.onAcpPermission('agent-1', 's1', req({ toolCallId: 'other-server' }))).resolves.toEqual({
      outcome: { outcome: 'cancelled' }
    })
    await expect(
      permissions.onAcpPermission('agent-1', 's1', req({ title: 'Bash', rawInput: { command: 'rm -rf memory' } }))
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await expect(
      permissions.onAcpPermission('agent-1', 's1', req({ title: 'cat notes.md # mcp__agentconnect__writeMemory' }))
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
    await expect(permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated'))).resolves.toEqual({
      action: 'cancel'
    })
    expect(permissions.pendingApprovals.size).toBe(0)
  })

  it('scopes the grant to the live collector', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installExtraction(daemon)
    await (daemon as any).enqueueAcpUpdate(agentHostKey('agent-1'), 's1', {
      sessionUpdate: 'tool_call',
      toolCallId: 'late-write',
      kind: 'execute',
      title: 'mcp.agentconnect.writeMemory',
      rawInput: { server: 'agentconnect', tool: 'writeMemory', arguments: {} }
    })
    ;(daemon as any).memoryExtractionCollectors.delete(pendingTurnKey(agentHostKey('agent-1'), 's1'))
    // No extraction and no live turn: the ordinary policy cancels an uncorrelated late request.
    await expect(
      (daemon as any).permissions.onAcpPermission('agent-1', 's1', req({ toolCallId: 'late-write' }))
    ).resolves.toEqual({ outcome: { outcome: 'cancelled' } })
  })
})

describe('the console decides by the options the request offers (#1969)', () => {
  const standard = [
    { optionId: 'once', name: 'Allow', kind: 'allow_once' },
    { optionId: 'always', name: 'Always  Allow', kind: 'allow_always' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
    { optionId: 'never', name: 'Never', kind: 'reject_always' }
  ]
  const fourOptionReq = () =>
    ({
      sessionId: 's1',
      options: standard,
      toolCall: { toolCallId: 'tc-1', title: 'Bash', rawInput: { command: 'git push' } }
    }) as unknown as RequestPermissionRequest

  async function queued(daemon: Daemon): Promise<{ requestId: string; result: Promise<unknown> }> {
    const result = (daemon as any).permissions.onAcpPermission('agent-1', 's1', fourOptionReq())
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    return { requestId, result }
  }

  it('lists a live request with its whole option list, and grants the persistent option by id', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const { requestId, result } = await queued(daemon)

    expect((daemon as any).permissions.pendingPermissionOptions('agent-1', requestId)).toEqual([
      { optionId: 'once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'always', name: 'Always Allow', kind: 'allow_always' },
      { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      { optionId: 'never', name: 'Never', kind: 'reject_always' }
    ])
    // Another agent's id never reads this request's options.
    expect((daemon as any).permissions.pendingPermissionOptions('agent-2', requestId)).toBeUndefined()

    await expect(
      (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId,
        decision: 'allow',
        optionId: 'always'
      })
    ).resolves.toEqual({ ok: true })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
    expect((daemon as any).store.resolvePermissionRequest).toHaveBeenCalledWith(
      'agent-1',
      requestId,
      'allowed',
      expect.any(Number),
      expect.anything()
    )
    expect((daemon as any).permissions.pendingPermissionOptions('agent-1', requestId)).toBeUndefined()
  })

  it('refuses an option the request never offered, or one that contradicts the decision, and stays pending', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const { requestId, result } = await queued(daemon)
    const decide = (decision: 'allow' | 'deny', optionId?: string) =>
      (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId,
        decision,
        ...(optionId ? { optionId } : {})
      })

    expect(await decide('allow', 'forever')).toEqual({ ok: false, reason: 'runtime did not offer that option' })
    expect(await decide('allow', 'never')).toEqual({ ok: false, reason: 'decision does not match the chosen option' })
    expect(await decide('deny', 'always')).toEqual({ ok: false, reason: 'decision does not match the chosen option' })
    expect((daemon as any).store.resolvePermissionRequest).not.toHaveBeenCalled()
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)

    expect(await decide('deny', 'never')).toEqual({ ok: true })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'never' } })
  })

  it('keeps an older console’s binary Allow on the narrowest grant', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const { requestId, result } = await queued(daemon)
    await (daemon as any).permissions.decideEditorPermission({ agentId: 'agent-1', requestId, decision: 'allow' })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
  })

  it('offers an approval elicitation its own field options, then Deny (#2592)', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const result = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated'))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    expect((daemon as any).permissions.pendingPermissionOptions('agent-1', requestId)).toEqual([
      { optionId: 'option:0', name: 'once', kind: 'allow_once' },
      { optionId: 'option:1', name: 'session', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
    ])
    const decide = (decision: 'allow' | 'deny', optionId?: string) =>
      (daemon as any).permissions.decideEditorPermission({ agentId: 'agent-1', requestId, decision, optionId })
    // A value is never an id, and a choice must agree with the decision: both leave the request pending.
    expect(await decide('allow', 'session')).toEqual({ ok: false, reason: 'runtime did not offer that option' })
    expect(await decide('deny', 'option:1')).toEqual({ ok: false, reason: 'decision does not match the chosen option' })
    expect((daemon as any).permissions.pendingApprovals.size).toBe(1)
    expect(await decide('allow', 'option:1')).toEqual({ ok: true })
    await expect(result).resolves.toEqual({ action: 'accept', content: { persist: 'session' } })
  })

  it("declines an approval elicitation on its Deny choice, and keeps an older console's binary answer", async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const denied = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated'))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [denyId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({
      agentId: 'agent-1',
      requestId: denyId,
      decision: 'deny',
      optionId: 'deny'
    })
    await expect(denied).resolves.toEqual({ action: 'decline' })

    const binary = (daemon as any).permissions.onAcpElicit('agent-1', 's1', elicitation('uncorrelated'))
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [binaryId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({
      agentId: 'agent-1',
      requestId: binaryId,
      decision: 'deny'
    })
    await expect(binary).resolves.toEqual({ action: 'cancel' })
  })

  it('offers no choices for an approval elicitation that is not one single-select', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    const result = (daemon as any).permissions.onAcpElicit(
      'agent-1',
      's1',
      elicitation('uncorrelated', { requestedSchema: { type: 'object', properties: {} } })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    expect((daemon as any).permissions.pendingPermissionOptions('agent-1', requestId)).toBeUndefined()
    expect(
      await (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId,
        decision: 'allow',
        optionId: 'option:0'
      })
    ).toEqual({ ok: false, reason: 'request offers no options' })
    await (daemon as any).permissions.decideEditorPermission({ agentId: 'agent-1', requestId, decision: 'allow' })
    await expect(result).resolves.toEqual({ action: 'accept' })
  })

  it('resolves a chat-card request decided from the console by the same option id', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    const { posted, updated } = slackPending(daemon)
    ;(daemon as any).agents.set('agent-1', chatAgent('settings'))
    const result = (daemon as any).permissions.onAcpPermission('agent-1', 's1', fourOptionReq())
    await vi.waitFor(() => expect(posted).toHaveLength(1))
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    expect((daemon as any).permissions.pendingPermissionOptions('agent-1', requestId)).toHaveLength(4)

    expect(
      await (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId,
        decision: 'deny',
        optionId: 'once'
      })
    ).toEqual({ ok: false, reason: 'decision does not match the chosen option' })
    expect(
      await (daemon as any).permissions.decideEditorPermission({
        agentId: 'agent-1',
        requestId,
        decision: 'allow',
        optionId: 'always'
      })
    ).toEqual({ ok: true })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'always' } })
    await vi.waitFor(() => expect(JSON.stringify(updated)).toContain('Always  Allow'))
  })

  it('carries the options only on a pending row of the listed page', async () => {
    const store = await LocalStore.open(join(mkdtempSync(join(tmpdir(), 'ac-approvals-')), 'local.sqlite'))
    for (const [id, status] of [
      ['live', 'pending'],
      ['done', 'allowed']
    ] as const) {
      await store.createPermissionRequest({
        id,
        agentId: 'bot-a',
        sessionId: 'acp-1',
        createdAt: 100,
        requesterId: null,
        requesterName: null,
        command: 'git push',
        status,
        resolvedAt: null
      })
    }
    const options = consolePermissionOptions(fourOptionReq())
    const host = {
      store: () => store,
      clock: () => ({ now: () => 1_000 }),
      pendingPermissionOptions: () => options
    } as never
    const page = await listAgentPermissionRequests(host, { agentId: 'bot-a', limit: 10 })
    const byId = new Map(page.requests.map((r) => [r.id, r]))
    expect(byId.get('live')?.options).toEqual(options)
    expect(byId.get('done')).not.toHaveProperty('options')
    await store.close()
  })

  it('offers no partial list: an unknown kind or a list past the shared cap carries none', () => {
    expect(AGENT_PERMISSION_MAX_OPTIONS).toBe(SLACK_PERMISSION_MAX_OPTIONS)
    const withOptions = (options: unknown[]) =>
      consolePermissionOptions({ sessionId: 's1', options, toolCall: { toolCallId: 't' } } as never)
    expect(withOptions([])).toBeUndefined()
    expect(withOptions([...standard, { optionId: 'x', name: 'Maybe', kind: 'allow_sometimes' }])).toBeUndefined()
    const many = Array.from({ length: AGENT_PERMISSION_MAX_OPTIONS + 1 }, (_, i) => ({
      optionId: `o${i}`,
      name: `Opt ${i}`,
      kind: 'allow_once'
    }))
    expect(withOptions(many)).toBeUndefined()
    expect(withOptions(many.slice(1))).toHaveLength(AGENT_PERMISSION_MAX_OPTIONS)
    expect(withOptions([{ optionId: 'blank', name: '  ', kind: 'allow_once' }])).toEqual([
      { optionId: 'blank', name: 'blank', kind: 'allow_once' }
    ])
  })
})

describe('an approval names a call its request identifies only by id (#3289)', () => {
  const mcpCall = (toolCallId: string, args: Record<string, unknown>) => ({
    sessionUpdate: 'tool_call',
    toolCallId,
    kind: 'execute',
    title: 'mcp.files.create_folder',
    rawInput: { server: 'files', tool: 'create_folder', arguments: args }
  })

  it('stores and shows the MCP tool and its arguments from the call’s own update', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
    installPending(daemon)
    ;(daemon as any).onAcpUpdate('agent-1', 's1', mcpCall('call-1', { parent: '/reports', name: 'drafts' }))

    const result = (daemon as any).permissions.onAcpPermission(
      'agent-1',
      's1',
      req({ toolCallId: 'call-1', kind: 'execute' })
    )
    await vi.waitFor(() => expect((daemon as any).permissions.pendingApprovals.size).toBe(1))
    expect((daemon as any).store.createPermissionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'files · create_folder: parent=/reports, name=drafts' })
    )
    const [requestId] = (daemon as any).permissions.pendingApprovals.keys()
    await (daemon as any).permissions.decideEditorPermission({ agentId: 'agent-1', requestId, decision: 'deny' })
    await expect(result).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
  })

  it('keeps the request’s own title and input over what the call said earlier', () => {
    const known = new Map<string, KnownToolCall>()
    rememberToolCall(known, mcpCall('tc-1', { name: 'drafts' }))
    expect(
      permissionRequestParts(req({ title: 'Run tests', kind: 'execute', rawInput: { command: 'pnpm test' } }), known)
    ).toEqual({
      tool: 'Run tests',
      detail: 'pnpm test'
    })
  })

  it('keeps what an earlier update said when a later one leaves it out', () => {
    const known = new Map<string, KnownToolCall>()
    rememberToolCall(known, mcpCall('tc-1', { name: 'drafts' }))
    rememberToolCall(known, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress' })
    expect(permissionRequestParts(req({ kind: 'execute' }), known)).toEqual({
      tool: 'files · create_folder',
      detail: 'name=drafts'
    })
  })

  it('cuts each argument short, so one long value can’t hide the others', () => {
    const known = new Map<string, KnownToolCall>()
    rememberToolCall(known, mcpCall('tc-1', { content: 'x'.repeat(500), name: 'notes.txt', overwrite: false }))
    expect(permissionRequestParts(req({ kind: 'execute' }), known).detail).toBe(
      `content=${'x'.repeat(80)}, name=notes.txt, overwrite=false`
    )
  })

  it('still falls back to the kind for a call it knows nothing about', () => {
    expect(permissionRequestParts(req({ kind: 'execute' }), new Map())).toEqual({ tool: 'execute', detail: '' })
  })

  it('titles a request that came without one by its call’s server and tool, for every card to name', () => {
    const known = new Map<string, KnownToolCall>()
    rememberToolCall(known, mcpCall('tc-1', { timezone: 'UTC' }))
    expect(titledPermissionRequest(req({ kind: 'execute' }), known).toolCall.title).toBe('files · create_folder')
    // The request's own title stays.
    expect(titledPermissionRequest(req({ title: 'Run tests', kind: 'execute' }), known).toolCall.title).toBe(
      'Run tests'
    )
  })

  it('titles an uncorrelated MCP approval by its own question', () => {
    const asked = {
      ...req({ toolCallId: 'elicitation-files', kind: 'execute', rawInput: { serverName: 'files' } }),
      toolCall: {
        toolCallId: 'elicitation-files',
        kind: 'execute',
        content: [{ type: 'content', content: { type: 'text', text: 'Allow the files MCP server to run tool "x"?' } }]
      }
    } as unknown as RequestPermissionRequest
    expect(titledPermissionRequest(asked, new Map()).toolCall.title).toBe('Allow the files MCP server to run tool "x"?')
    // Nothing to name it by leaves it as asked.
    expect(titledPermissionRequest(req({ kind: 'execute' }), new Map())).toEqual(req({ kind: 'execute' }))
  })

  it('names an MCP approval elicitation by its call, its arguments, else its message', () => {
    const asked = {
      sessionId: 's1',
      toolCallId: 'tc-1',
      mode: 'form',
      message: 'Allow the files MCP server to run tool "create_folder"?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { name: 'drafts' } }
    } as unknown as CreateElicitationRequest
    const known = new Map<string, KnownToolCall>()
    rememberToolCall(known, mcpCall('tc-1', { parent: '/reports' }))
    expect(elicitationApprovalParts(asked, known)).toEqual({
      tool: 'files · create_folder',
      detail: 'parent=/reports'
    })
    expect(elicitationApprovalParts(asked, new Map())).toEqual({
      tool: 'Allow the files MCP server to run tool "create_folder"?',
      detail: 'name=drafts'
    })
  })
})
