// A trigger's anchor shows only the text after the turn's last tool call, never earlier progress.
import { describe, expect, it } from 'vitest'
import { FinalReplyCollector } from '../src/session/final-reply.js'

const chunk = (text: string, extra: Record<string, unknown> = {}) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
  ...extra
})
const tool = { sessionUpdate: 'tool_call', toolCallId: 't1' }
const toolDone = { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' }

function collect(updates: unknown[]): FinalReplyCollector {
  const c = new FinalReplyCollector()
  for (const u of updates) c.onUpdate(u)
  return c
}

describe('FinalReplyCollector.answerAfterWork', () => {
  it('returns nothing when the turn ends on a tool call after phase-less progress', () => {
    const c = collect([chunk('Checking now'), tool, toolDone])
    expect(c.answerAfterWork()).toBeUndefined()
    expect(c.finalText()).toBe('Checking now')
  })

  it('returns the phase-less text after the last tool call', () => {
    expect(collect([chunk('Checking now'), tool, toolDone, chunk('Done: 3 tasks')]).answerAfterWork()).toBe(
      'Done: 3 tasks'
    )
  })

  it('keeps an explicit final answer from before a later tool call', () => {
    const final = chunk('All set', { messageId: 'm1', _meta: { codex: { phase: 'final_answer' } } })
    expect(collect([final, tool]).answerAfterWork()).toBe('All set')
  })
})
