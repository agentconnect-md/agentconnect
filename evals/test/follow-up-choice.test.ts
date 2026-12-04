import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  FOLLOW_UP_SCENARIOS,
  readRunEvents,
  runFollowUpChoice,
  scoreFollowUpChoice,
  toolCallsByTurn
} from '../response-choice/follow-up-choice.js'

const scratchRoots: string[] = []

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-follow-up-artifacts-'))
  scratchRoots.push(root)
  return root
}

afterAll(() => {
  for (const root of scratchRoots) rmSync(root, { recursive: true, force: true })
})

describe('follow-up choice with scripted hosts', () => {
  it.each(Object.keys(FOLLOW_UP_SCENARIOS))(
    'scores a host that calls what %s expects as meeting every line',
    async (id) => {
      const lines = FOLLOW_UP_SCENARIOS[id]!
      const result = await runFollowUpChoice({ artifactDir: join(scratch(), id), lines, scriptedPolicy: 'expected' })

      expect(result.error).toBeUndefined()
      expect(result.status).toBe('passed')
      expect(result.verdict.refereeConsistent).toBe(true)
      const score = scoreFollowUpChoice(result.verdict, readRunEvents(result.paths.events))
      expect(score.valid).toBe(true)
      expect(score.metrics).toMatchObject({ lines: lines.length, linesMet: lines.length, missedReplies: 0 })
    }
  )

  it('counts a follow-up taken where a question or an answer was expected, and a wrong mode', async () => {
    const lines = FOLLOW_UP_SCENARIOS['cancel-ambiguous']!
    const result = await runFollowUpChoice({ artifactDir: join(scratch(), 'eager'), lines, scriptedPolicy: 'eager' })

    expect(result.status).toBe('passed')
    const score = scoreFollowUpChoice(result.verdict, readRunEvents(result.paths.events))
    expect(score.valid).toBe(true)
    // Two reminders taken as `do`, and a `do` where the agent should have asked which reminder to cancel.
    expect(score.metrics).toMatchObject({ linesMet: 0, wrongMode: 2, unwantedFollowUp: 1, unwantedStop: 0 })
  })

  it('counts a cancellation that was never made', async () => {
    const lines = FOLLOW_UP_SCENARIOS['cancel-one']!
    const result = await runFollowUpChoice({ artifactDir: join(scratch(), 'no-stop'), lines, scriptedPolicy: 'eager' })

    const score = scoreFollowUpChoice(result.verdict, readRunEvents(result.paths.events))
    expect(score.metrics).toMatchObject({ missedStop: 1, unwantedFollowUp: 1 })
  })
})

describe('reading tool calls from a run’s events', () => {
  const update = (turnId: string, fields: Record<string, unknown>) => ({
    type: 'acp.update',
    eventId: `e-${Math.random()}`,
    turnId,
    data: { update: fields }
  })

  it('names a tool by each runtime’s spelling and keeps one call per id', () => {
    const calls = toolCallsByTurn([
      update('t1', { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'mcp__agentconnect__followUp' }),
      // The arguments arrive on a later update of the same call.
      update('t1', { sessionUpdate: 'tool_call_update', toolCallId: 'a', rawInput: { mode: 'remind' } }),
      update('t1', {
        sessionUpdate: 'tool_call',
        toolCallId: 'b',
        title: 'Tool: agentconnect/stopTask',
        rawInput: { server: 'agentconnect', tool: 'stopTask', arguments: { taskId: 'x' } }
      }),
      update('t2', { sessionUpdate: 'tool_call', toolCallId: 'c', title: 'followUp (agentconnect MCP Server)' }),
      update('t2', { sessionUpdate: 'tool_call', toolCallId: 'd', title: 'Read file' }),
      update('t2', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })
    ])

    expect(calls.get('t1')).toEqual([{ tool: 'followUp', mode: 'remind' }, { tool: 'stopTask' }])
    expect(calls.get('t2')).toEqual([{ tool: 'followUp' }, { tool: 'Read file' }])
  })

  it('counts a saved schedule, and leaves a failed call out of what a turn took', () => {
    const events = [
      { type: 'turn.started', turnId: 'turn-1.000001' },
      update('turn-1.000001', {
        sessionUpdate: 'tool_call',
        toolCallId: 'a',
        title: 'mcp__agentconnect__saveSchedule'
      }),
      update('turn-1.000001', { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'failed' }),
      update('turn-1.000001', {
        sessionUpdate: 'tool_call',
        toolCallId: 'b',
        title: 'mcp__agentconnect__saveSchedule',
        rawInput: { schedule: '0 9 * * MON', timezone: 'UTC' }
      }),
      update('turn-1.000001', { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' })
    ]
    expect(toolCallsByTurn(events).get('turn-1.000001')).toEqual([
      { tool: 'saveSchedule', failed: true },
      { tool: 'saveSchedule' }
    ])
    const line = { index: 0, messageId: '1.000001', followUp: 'none', replied: true }
    const verdict = (fields: Record<string, unknown>) => ({
      terminalReason: 'completed',
      refereeConsistent: true,
      invariants: {},
      metrics: {},
      outcome: { lines: [{ ...line, ...fields }] }
    })
    expect(scoreFollowUpChoice(verdict({ schedule: true }), events).metrics).toMatchObject({ linesMet: 1 })
    // The same save where nothing was to be scheduled.
    expect(scoreFollowUpChoice(verdict({}), events).metrics).toMatchObject({ linesMet: 0, unwantedSchedule: 1 })
    // Only the failed call: nothing was saved.
    const bare = events.slice(0, 3)
    expect(scoreFollowUpChoice(verdict({ schedule: true }), bare).metrics).toMatchObject({
      linesMet: 0,
      missedSchedule: 1
    })
  })

  it('scores whether a saved schedule carries the end that was asked for', () => {
    const save = (id: string, rawInput: Record<string, unknown>) => [
      update('turn-1.000001', {
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: 'mcp__agentconnect__saveSchedule',
        rawInput
      }),
      update('turn-1.000001', { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' })
    ]
    const started = { type: 'turn.started', turnId: 'turn-1.000001' }
    const endless = [started, ...save('a', { schedule: '*/10 * * * *', timezone: 'UTC' })]
    const ended = [started, ...save('a', { schedule: '*/10 * * * *', timezone: 'UTC', until: '2026-11-12T10:00:00Z' })]
    expect(toolCallsByTurn(ended).get('turn-1.000001')).toEqual([{ tool: 'saveSchedule', ends: true }])
    const verdict = (scheduleEnds?: boolean) => ({
      terminalReason: 'completed',
      refereeConsistent: true,
      invariants: {},
      metrics: {},
      outcome: {
        lines: [
          {
            index: 0,
            messageId: '1.000001',
            followUp: 'none',
            schedule: true,
            replied: true,
            ...(scheduleEnds !== undefined ? { scheduleEnds } : {})
          }
        ]
      }
    })
    expect(scoreFollowUpChoice(verdict(true), ended).metrics).toMatchObject({ linesMet: 1, wrongScheduleEnd: 0 })
    expect(scoreFollowUpChoice(verdict(true), endless).metrics).toMatchObject({ linesMet: 0, wrongScheduleEnd: 1 })
    expect(scoreFollowUpChoice(verdict(false), ended).metrics).toMatchObject({ linesMet: 0, wrongScheduleEnd: 1 })
    expect(scoreFollowUpChoice(verdict(false), endless).metrics).toMatchObject({ linesMet: 1, wrongScheduleEnd: 0 })
    // Unset, either is fine.
    expect(scoreFollowUpChoice(verdict(), ended).metrics).toMatchObject({ linesMet: 1, wrongScheduleEnd: 0 })
  })

  it('marks a trial invalid when a line’s turn is not in the events', () => {
    const verdict = {
      terminalReason: 'completed',
      refereeConsistent: true,
      invariants: {},
      metrics: {},
      outcome: { lines: [{ index: 0, messageId: '1.000001', followUp: 'remind', stopTask: false, replied: true }] }
    }
    expect(scoreFollowUpChoice(verdict, []).valid).toBe(false)
  })
})
