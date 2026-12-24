#!/usr/bin/env node
// An ACP agent that writes down what it was started with and asked, for a meeting's session: argv is [log file, adapter version].
import { appendFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [log, version] = process.argv.slice(2)
const note = (kind, value) => appendFileSync(log, JSON.stringify({ kind, pid: process.pid, ...value }) + '\n')
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const home = process.env.CODEX_HOME ?? process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME, '.claude')
const profile = (id) => ({ value: `permission-profile:agentconnect-protected-${id}`, name: id })
const mode = {
  id: 'mode',
  name: 'Mode',
  category: 'mode',
  type: 'select',
  ...(process.env.CODEX_CONFIG
    ? { currentValue: profile('workspace').value, options: [profile('read-only'), profile('workspace')] }
    : { currentValue: 'default', options: [{ value: 'default', name: 'Default' }] })
}
let hanging
note('start', { env: process.env, state: existsSync(home) ? readdirSync(home) : [] })

const waiting = new Map()
let ids = 1000
const ask = (method, params) =>
  new Promise((resolve) => {
    waiting.set(++ids, resolve)
    send({ jsonrpc: '2.0', id: ids, method, params })
  })

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return
  const { id, method, params, result, error } = JSON.parse(line)
  if (method === undefined) return waiting.get(id)?.(result ?? error)
  if (method === 'initialize')
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        agentInfo: { name: 'call-agent', version }
      }
    })
  if (method === 'session/new' || method === 'session/load') {
    note('session', { method, params, files: readdirSync(params.cwd) })
    return send({
      jsonrpc: '2.0',
      id,
      result: { sessionId: params.sessionId ?? `s-${process.pid}`, configOptions: [mode] }
    })
  }
  if (method === 'session/set_config_option') {
    mode.currentValue = params.value
    note('mode', { mode: mode.currentValue })
    return send({ jsonrpc: '2.0', id, result: { configOptions: [mode] } })
  }
  if (method === 'session/cancel') {
    if (hanging !== undefined) send({ jsonrpc: '2.0', id: hanging, result: { stopReason: 'cancelled' } })
    hanging = undefined
    return
  }
  if (method === 'session/prompt') {
    const all = params.prompt.map((block) => block.text ?? '').join('\n')
    note('prompt', { text: all })
    // What was said, without the standing instructions the first prompt may hold.
    const text = all
      .slice(Math.max(0, all.lastIndexOf('\n<transcript-')))
      .split('\n')
      .filter((said) => !said.includes('"earlier":true'))
      .join('\n')
    if (text.includes('take forever')) return (hanging = id)
    if (text.includes('fail please'))
      return send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'the model is overloaded' } })
    if (text.includes('write a file')) {
      const outcome = await ask('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 't1', title: 'apply_patch', kind: 'edit' },
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' }
        ]
      })
      note('permission', { outcome })
      if (text.includes('and stop')) return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
    }
    // As Claude Code does: the model that ran, whatever the session's own selector says.
    if (process.env.CALL_AGENT_MODEL)
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 10,
            size: 200000,
            _meta: { '_claude/model': process.env.CALL_AGENT_MODEL }
          }
        }
      })
    // As Claude Code does: a title made from what was said.
    if (text.includes('<transcript-'))
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'session_info_update', title: 'Refund change' }
        }
      })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: text.includes('with each other') ? 'AC_NO_RESPONSE' : 'It was merged.' }
        }
      }
    })
    return send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, result: null })
})
