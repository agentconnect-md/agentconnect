import { describe, expect, it } from 'vitest'
import { coordinatorTaskLiveSteps, coordinatorTaskResults } from './coordinator-task-results'
import { fmtStep } from './transcript-steps'
import type { Turn } from './session-turns'
import type { SessionThreadSummaryDto } from '@/lib/api'
import { speaker } from '@/lib/data'

const threads = new Map<string, SessionThreadSummaryDto>(
  ['a', 'b'].map((id) => [
    id,
    {
      rootId: id,
      replies: 1,
      participants: [],
      readable: true,
      task: { sessionId: `task-${id}`, title: `Task ${id}`, state: 'open' }
    }
  ])
)
const input = (id: string, target?: string): Turn => ({
  kind: 'user',
  key: id,
  messageId: id,
  text: `Request ${id}`,
  sp: speaker('@you'),
  self: true,
  agent: null,
  sourceLabel: '',
  time: '',
  isCron: false,
  cronId: null,
  ...(target ? { handedTo: target } : {}),
  body: {
    sessionMessage: {
      messageId: `input-${id}`,
      kind: 'taskInput',
      source: { agentId: 'agent', sessionId: 'coordinator' },
      replyRequested: true
    }
  }
})
const reply = (id: string, request: string, task = 'a'): Turn => ({
  kind: 'bot',
  key: id,
  agentId: 'agent',
  agentName: 'Agent',
  model: '',
  time: '',
  steps: [
    fmtStep({
      kind: 'done',
      turnId: id,
      text: `Published ${id}`,
      taskReply: {
        taskId: `key-${task}`,
        sessionId: `task-${task}`,
        title: `Task ${task}`,
        messageId: id,
        inReplyTo: `input-${request}`
      }
    })
  ]
})
const project = (turns: Turn[]) => coordinatorTaskResults(turns, 'agent', threads)

describe('coordinator task result cards', () => {
  it('does not promote a live result for a task outside the current coordinator', () => {
    const known = {
      kind: 'done' as const,
      turnId: 'one',
      text: 'Known',
      taskReply: { taskId: 'a', sessionId: 'task-a', messageId: 'known', inReplyTo: 'input-a' }
    }
    const unknown = {
      ...known,
      turnId: 'two',
      text: 'Unknown',
      taskReply: { ...known.taskReply, sessionId: 'another-session' }
    }
    const ordinary = { kind: 'done' as const, turnId: 'three', text: 'Ordinary' }
    // An answer given in a call names its questions' session, which no thread or step here opened.
    const call = {
      ...unknown,
      turnId: 'four',
      taskReply: { ...unknown.taskReply, taskId: 'subsession:call-meeting-1' }
    }
    expect(coordinatorTaskLiveSteps([known, unknown, ordinary, call], threads, new Map())).toEqual([
      known,
      ordinary,
      call
    ])
  })
  it('shows a confirmed forwarding action immediately and never fills the creation with a later request', () => {
    const pending = project([input('a'), input('c', 'a')])
    expect(pending.forwarded.get('c')).toBe('a')
    const later = project([input('a'), input('c', 'a'), reply('later', 'c')])
    expect(later.turns.map((turn) => turn.key)).toEqual(['a', 'c', 'later'])
  })
  it('keeps first and subsequent results in delivery order for independent tasks', () => {
    const result = project([
      input('a'),
      input('b'),
      input('c', 'a'),
      reply('c-result', 'c'),
      reply('b-result', 'b', 'b'),
      reply('a-result', 'a')
    ])
    expect(result.turns.map((turn) => turn.key)).toEqual(['a', 'b', 'c', 'c-result', 'b-result', 'a-result'])
    expect(result.turns[2]).toMatchObject({ kind: 'user', self: true, text: 'Request c' })
  })
  it('places live results before newer saved inputs without reordering ordinary turns', () => {
    const at = (turn: Turn, time: number): Turn => {
      if (turn.kind === 'user') turn.timeMs = time
      else turn.steps[0]!.timeMs = time
      return turn
    }
    const saved = [at(input('a'), 1), at(input('b'), 2), at(input('c', 'a'), 5)]
    const live = [at(reply('b-result', 'b', 'b'), 4), at(reply('a-result', 'a'), 3)]
    expect(project([...saved, ...live]).turns.map((turn) => turn.key)).toEqual(['a', 'b', 'a-result', 'b-result', 'c'])
  })
  it('deduplicates live/history overlap by result identity and rejects internal reports', () => {
    const internal = reply('report', 'a')
    if (internal.kind === 'bot')
      internal.steps[0]!.sessionMessage = {
        messageId: 'report',
        kind: 'report',
        source: { agentId: 'agent', sessionId: 'task-a' }
      }
    const result = project([
      input('a'),
      internal,
      reply('published', 'a'),
      reply('published', 'a'),
      reply('follow-up', 'a'),
      reply('follow-up', 'a')
    ])
    expect(result.turns.map((turn) => turn.key)).toEqual(['a', 'published', 'follow-up'])
  })
  it('does not infer a task handoff for ordinary thread replies or join another task by request alone', () => {
    const ordinary = input('c', 'ordinary-thread')
    if (ordinary.kind === 'user') delete ordinary.body
    const result = project([input('a'), ordinary, reply('wrong-task', 'a', 'b')])
    expect(result.forwarded.size).toBe(0)
    expect(result.turns.at(-1)?.key).toBe('wrong-task')
  })
})
