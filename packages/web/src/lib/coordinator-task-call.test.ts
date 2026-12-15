import { describe, expect, it } from 'vitest'
import { coordinatorTaskCall } from './coordinator-task-call'

const input = { action: 'delegateTask', messageId: 'msg-root-a', title: 'Research', message: 'Background only' }
const body = { toolCallId: 'call-1', status: 'in_progress', rawInput: input }

describe('coordinator task creation evidence', () => {
  it('keeps the visible input identity and discards background instructions', () => {
    expect(coordinatorTaskCall('agentconnect: sendMessage', body)).toEqual({
      messageId: 'root-a',
      title: 'Research',
      phase: 'starting'
    })
    expect(coordinatorTaskCall('mcp__agentconnect__sendMessage', { ...body, rawInput: JSON.stringify(input) })).toEqual(
      coordinatorTaskCall('sendMessage', body)
    )
  })
  it.each(['mcp.agentconnect.sendMessage', 'mcp_agentconnect_sendMessage', 'sendMessage (agentconnect MCP Server)'])(
    'reads the structured MCP arguments for %s',
    (title) => {
      expect(
        coordinatorTaskCall(title, {
          ...body,
          rawInput: { server: 'agentconnect', tool: 'sendMessage', arguments: input }
        })?.phase
      ).toBe('starting')
      expect(
        coordinatorTaskCall(title, { ...body, rawInput: { server: 'other', tool: 'sendMessage', arguments: input } })
      ).toBeUndefined()
    }
  )
  it('uses qualified runtime ids for argument-bearing titles without matching arbitrary mentions', () => {
    expect(
      coordinatorTaskCall('sendMessage(title: Research)', { ...body, toolCallId: 'mcp_agentconnect_sendMessage__42' })
        ?.phase
    ).toBe('starting')
    for (const title of [
      'echo mcp.agentconnect.sendMessage',
      'sendMessage (other MCP Server)',
      'sendMessage (agentconnect MCP Server) (other MCP Server)'
    ])
      expect(coordinatorTaskCall(title, body)).toBeUndefined()
  })
  it.each(['pending', 'streaming', 'pending-confirmation', 'failed', 'cancelled'])(
    'does not infer a start or success from %s',
    (status) => {
      expect(coordinatorTaskCall('sendMessage', { ...body, status })).toBeUndefined()
    }
  )
  it('requires the creation result, not merely a completed tool', () => {
    const done = { ...body, status: 'completed' }
    for (const rawOutput of [
      undefined,
      { ok: false },
      { ok: true },
      { isError: true, content: [{ text: '{"ok":true,"taskId":"t"}' }] }
    ])
      expect(coordinatorTaskCall('sendMessage', { ...done, rawOutput })).toBeUndefined()
    for (const rawOutput of [
      { ok: true, taskId: 't' },
      JSON.stringify({ ok: true, taskId: 't' }),
      { content: [{ type: 'text', text: '{"ok":true,"taskId":"t"}' }] }
    ])
      expect(coordinatorTaskCall('sendMessage', { ...done, rawOutput })?.phase).toBe('created')
  })
  it('does not treat other actions, tools, uncorrelated or truncated input as a creation', () => {
    expect(coordinatorTaskCall('other: sendMessage', body)).toBeUndefined()
    expect(coordinatorTaskCall('sendMessage', { ...body, truncated: true })).toBeUndefined()
    for (const rawInput of [{ ...input, action: 'messageTask' }, { ...input, messageId: 'root-a' }, {}, 'invalid'])
      expect(coordinatorTaskCall('sendMessage', { ...body, rawInput })).toBeUndefined()
  })
})
