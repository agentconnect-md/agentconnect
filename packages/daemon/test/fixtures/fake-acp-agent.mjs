#!/usr/bin/env node
// Minimal ACP agent for tests: JSON-RPC 2.0 over newline-delimited JSON on stdio.
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
let sessionCounter = 0
let promptCounter = 0

// `AC_IGNORE_SIGTERM` simulates a hung/buggy adapter for AcpHost.stop() escalation
// tests: SIGTERM is swallowed and a keep-alive interval survives the graceful stdin
// EOF, so only the SIGKILL fallback can reap it.
if (process.env.AC_IGNORE_SIGTERM) {
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
}

// A model selector config option (advertised on session/new). `AC_MODELS` (comma
// list) turns it on for model-switch tests; unset ⇒ no selector (original behavior).
const modelList = (process.env.AC_MODELS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const sessionModels = new Map()
// As in codex-acp, the legacy `CODEX_ACP_PERMISSION_PROFILE_CONFIG` mode mapping hides the `permission-profile:` modes.
const permissionModeList = (process.env.AC_PERMISSION_MODES ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .filter((mode) => !(process.env.CODEX_ACP_PERMISSION_PROFILE_CONFIG && mode.startsWith('permission-profile:')))
const sessionPermissionModes = new Map()
const additionalDirectoriesEnabled = process.env.AC_ADDITIONAL_DIRECTORIES === '1'
const deleteSessionEnabled = process.env.AC_DELETE_SESSION === '1'
const closeSessionEnabled = process.env.AC_CLOSE_SESSION === '1'
const expectedAdditionalDirectories = process.env.AC_EXPECT_ADDITIONAL_DIRECTORIES
  ? JSON.parse(process.env.AC_EXPECT_ADDITIONAL_DIRECTORIES)
  : undefined
const acceptsAdditionalDirectories = (id, params) => {
  if (expectedAdditionalDirectories === undefined) return true
  if (JSON.stringify(params.additionalDirectories ?? []) === JSON.stringify(expectedAdditionalDirectories)) return true
  send({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32602,
      message: `unexpected additionalDirectories: ${JSON.stringify(params.additionalDirectories)}`
    }
  })
  return false
}

// `AC_REJECT_MCP_SERVERS=1` mirrors OpenClaw's bridge: any non-empty session
// mcpServers list is rejected outright on session/new and session/load.
const acceptsMcpServers = (id, params) => {
  if (process.env.AC_REJECT_MCP_SERVERS !== '1' || !(params.mcpServers?.length > 0)) return true
  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32602, message: 'ACP bridge mode does not support per-session MCP servers' }
  })
  return false
}

const acceptsSessionMeta = (id, params) => {
  const expected = process.env.AC_EXPECT_SESSION_META
  if (expected === undefined || JSON.stringify(params._meta ?? null) === expected) return true
  send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unexpected session metadata' } })
  return false
}

// Optional MCP transport capabilities advertised at initialize. `AC_MCP_CAPS`
// (comma list) turns them on; unset ⇒ no mcpCapabilities key at all.
const mcpCaps = (process.env.AC_MCP_CAPS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const agentCapabilities = () => ({
  ...(mcpCaps.length
    ? {
        mcpCapabilities: {
          http: mcpCaps.includes('http'),
          sse: mcpCaps.includes('sse')
        }
      }
    : {}),
  ...(process.env.AC_LOAD_UPDATES ? { loadSession: true } : {}),
  ...(additionalDirectoriesEnabled || deleteSessionEnabled || closeSessionEnabled
    ? {
        sessionCapabilities: {
          ...(additionalDirectoriesEnabled ? { additionalDirectories: {} } : {}),
          ...(deleteSessionEnabled ? { delete: {} } : {}),
          ...(closeSessionEnabled ? { close: {} } : {})
        }
      }
    : {})
})
const configOptions = (sessionId) => {
  const options = []
  if (modelList.length) {
    options.push({
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: sessionModels.get(sessionId) ?? modelList[0],
      options: modelList.map((value) => ({ value, name: value }))
    })
  }
  if (permissionModeList.length) {
    options.push({
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: sessionPermissionModes.get(sessionId) ?? permissionModeList[0],
      options: permissionModeList.map((value) => ({ value, name: value }))
    })
  }
  return options.length ? options : undefined
}

let clientCapabilities
let requestCounter = 1000
let pendingElicit
// `AC_STEERING=1` advertises `_meta.steering.supported` and serves `_session/steering`.
// `AC_STEER_HOLD_PROMPT=1` additionally keeps each session/prompt open until a steer arrives,
// which is the only way a test observes an `injected` outcome from the agent's own side.
const steeringEnabled = process.env.AC_STEERING === '1'
const holdPromptForSteer = process.env.AC_STEER_HOLD_PROMPT === '1'
const heldPrompts = new Map()
// `AC_SKIPPED_MCP_SERVERS` (a JSON array of names) is reported as `_meta.codex.skippedMcpServers` on session/new and session/load; as in codex-acp, `DISABLE_MCP_CONFIG_FILTERING=true` skips none.
const skippedMcpServers = () =>
  process.env.AC_SKIPPED_MCP_SERVERS === undefined
    ? {}
    : {
        _meta: {
          codex: {
            skippedMcpServers:
              process.env.DISABLE_MCP_CONFIG_FILTERING === 'true' ? [] : JSON.parse(process.env.AC_SKIPPED_MCP_SERVERS)
          }
        }
      }
// `AC_PROMPT_REQUESTS` (a JSON array of `{ method, params }`) asks the client each in turn during a prompt, echoing every answer as `answer:<result>`.
let promptRequests
const askNext = (promptId, sessionId, queue) => {
  const next = queue.shift()
  if (!next) {
    promptRequests = undefined
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
    return
  }
  promptRequests = { requestId: ++requestCounter, promptId, sessionId, queue }
  send({ jsonrpc: '2.0', id: promptRequests.requestId, method: next.method, params: { sessionId, ...next.params } })
}
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const { id, method, params } = msg
  if (method === undefined && promptRequests && id === promptRequests.requestId) {
    const { promptId, sessionId, queue } = promptRequests
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `answer:${JSON.stringify(msg.result)}` }
        }
      }
    })
    askNext(promptId, sessionId, queue)
    return
  }
  // The client's answer to our elicitation/create: report the flow complete, then end the turn.
  if (method === undefined && pendingElicit && msg.result?.action !== undefined) {
    const { promptId, sessionId } = pendingElicit
    pendingElicit = undefined
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `elicited:${msg.result.action}` }
        }
      }
    })
    send({ jsonrpc: '2.0', method: 'elicitation/complete', params: { elicitationId: 'el-fixture' } })
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
    return
  }
  if (method === 'initialize') {
    clientCapabilities = params?.clientCapabilities
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: agentCapabilities(),
        _meta: {
          ...(steeringEnabled ? { steering: { supported: true } } : {}),
          ...(process.env.AC_INIT_META ? JSON.parse(process.env.AC_INIT_META) : {})
        }
      }
    })
  } else if (method === '_session/steering') {
    if (!steeringEnabled) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    const text = (params.prompt ?? []).map((b) => b.text ?? '').join('')
    const held = heldPrompts.get(params.sessionId)
    if (held) {
      heldPrompts.delete(params.sessionId)
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `steer:${text}` } }
        }
      })
      send({ jsonrpc: '2.0', id, result: { outcome: 'injected' } })
      send({ jsonrpc: '2.0', id: held, result: { stopReason: 'end_turn' } })
      return
    }
    const idleBehavior = params._meta?.steering?.idleBehavior
    send({ jsonrpc: '2.0', id, result: { outcome: idleBehavior === 'promptRequired' ? 'failed' : 'startedNewTurn' } })
  } else if (method === 'session/new') {
    if (!acceptsSessionMeta(id, params)) return
    if (!acceptsAdditionalDirectories(id, params)) return
    if (!acceptsMcpServers(id, params)) return
    const sessionId = `s${++sessionCounter}`
    sessionModels.set(sessionId, modelList[0])
    sessionPermissionModes.set(sessionId, permissionModeList[0])
    send({ jsonrpc: '2.0', id, result: { sessionId, configOptions: configOptions(sessionId), ...skippedMcpServers() } })
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'model' && process.env.AC_MODEL_ERROR) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: 'Internal error', data: { message: process.env.AC_MODEL_ERROR } }
      })
      return
    }
    if (params.configId === 'model' && modelList.includes(params.value))
      sessionModels.set(params.sessionId, params.value)
    if (params.configId === 'mode' && permissionModeList.includes(params.value))
      sessionPermissionModes.set(params.sessionId, params.value)
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions(params.sessionId) } })
  } else if (method === 'session/load') {
    if (!acceptsSessionMeta(id, params)) return
    if (!acceptsAdditionalDirectories(id, params)) return
    if (!acceptsMcpServers(id, params)) return
    if (process.env.AC_LOAD_PERMISSION_MODE)
      sessionPermissionModes.set(params.sessionId, process.env.AC_LOAD_PERMISSION_MODE)
    if (process.env.AC_LOAD_UPDATES) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'historical output' } }
        }
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'session_info_update', title: 'Restored title' }
        }
      })
    }
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions(params.sessionId), ...skippedMcpServers() } })
  } else if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} })
  } else if (method === 'session/delete') {
    sessionModels.delete(params.sessionId)
    sessionPermissionModes.delete(params.sessionId)
    send({ jsonrpc: '2.0', id, result: {} })
  } else if (method === 'session/prompt') {
    if (promptCounter++ === 0 && process.env.AC_FIRST_PROMPT_FAILURE) {
      const failure = JSON.parse(process.env.AC_FIRST_PROMPT_FAILURE)
      const air = clientCapabilities?._meta?.jetbrains?.air
      if (air?.version === 1 && air.capabilities.includes('sessionFailure')) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            stopReason: 'end_turn',
            _meta: { jetbrains: { air: { version: 1, sessionFailure: failure } } }
          }
        })
      } else {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: failure.title } }
          }
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      }
      return
    }
    const text = (params.prompt ?? []).map((b) => b.text ?? '').join('')
    if (holdPromptForSteer) {
      heldPrompts.set(params.sessionId, id)
      return
    }
    // `AC_ECHO_CLIENT_CAPS=1` replies with what the client advertised at initialize, which is
    // the only way a test sees the capability declaration from the agent's own side.
    if (process.env.AC_ECHO_CLIENT_CAPS === '1') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: JSON.stringify(clientCapabilities) }
          }
        }
      })
    }
    // `AC_ELICIT_URL=1` runs one URL-mode elicitation and reports it complete afterwards.
    if (process.env.AC_ELICIT_URL === '1') {
      const elicitId = ++requestCounter
      pendingElicit = { promptId: id, sessionId: params.sessionId }
      send({
        jsonrpc: '2.0',
        id: elicitId,
        method: 'elicitation/create',
        params: {
          sessionId: params.sessionId,
          mode: 'url',
          elicitationId: 'el-fixture',
          url: 'https://example.test/authorize',
          message: 'Open the login page'
        }
      })
      return
    }
    // `AC_PROMPT_UPDATES` (a JSON array) is sent as session updates before the echo.
    for (const update of JSON.parse(process.env.AC_PROMPT_UPDATES ?? '[]'))
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId, update } })
    if (process.env.AC_PROMPT_REQUESTS) {
      askNext(id, params.sessionId, JSON.parse(process.env.AC_PROMPT_REQUESTS))
      return
    }
    // send a session/update notification to the client
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${text}` } }
      }
    })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
  } else if (method === 'session/cancel') {
    // session/cancel is a notification (no id), no response needed
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, result: null })
    }
  } else if (id !== undefined) {
    send({ jsonrpc: '2.0', id, result: null })
  }
})
