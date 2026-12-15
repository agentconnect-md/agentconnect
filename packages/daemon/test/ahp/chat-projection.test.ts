import { describe, expect, it } from 'vitest'
import { ActionType, chatReducer, type ChatAction, type ChatState } from '@microsoft/agent-host-protocol'
import { AhpChatProjection } from '../../src/ahp/chat-projection.js'
import type { MaskedChatEvent } from '../../src/session/chat-events.js'
import { parseFileEditUri } from '../../src/ahp/file-edits.js'

const base = { sessionId: 'session', turnId: 'turn', generation: 0, at: 1000 }
const iso = (at: number) => new Date(at).toISOString()
function fixture(initial?: ChatState) {
  const actions: ChatAction[] = []
  const projection = new AhpChatProjection(
    'session',
    'ahp-chat:/one/main',
    'One',
    1000,
    (action) => actions.push(action),
    initial
  )
  const start = projection.snapshot()
  const emit = (event: Omit<MaskedChatEvent, keyof typeof base> & Record<string, unknown>) =>
    projection.accept({ ...base, ...event } as MaskedChatEvent)
  const converges = () =>
    expect(actions.reduce((state, action) => chatReducer(state, action), start)).toEqual(projection.snapshot())
  return { projection, actions, emit, converges }
}

describe('AHP official chat reducer projection', () => {
  it('retains task reply provenance in live and completed turns', () => {
    const { projection, emit, converges } = fixture()
    const taskReply = { taskId: 'task-1', messageId: 'msg-result', inReplyTo: 'msg-input' }
    emit({ kind: 'started', text: 'Build passed', origin: 'agent', taskReply })
    expect(projection.snapshot().activeTurn?.message._meta).toEqual({ 'agentconnect.md': { taskReply } })
    emit({ kind: 'finished', outcome: 'complete' })
    expect(projection.snapshot().turns[0]?.message._meta).toEqual({ 'agentconnect.md': { taskReply } })
    converges()
  })

  it('preserves interleaved text, reasoning, pending tools and final input/output', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'text', text: 'First' })
    emit({ kind: 'reasoning', text: 'Thinking' })
    emit({ kind: 'text', text: 'Second' })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'pending' })
    expect(projection.snapshot().activeTurn?.responseParts.at(-1)).toMatchObject({ toolCall: { status: 'streaming' } })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'running', input: 'fixture.txt' })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'completed', output: 'fixture output' })
    emit({ kind: 'finished', outcome: 'complete', at: 2000 })
    expect(projection.snapshot().turns[0]?.responseParts).toMatchObject([
      { kind: 'markdown', content: 'First' },
      { kind: 'reasoning', content: 'Thinking' },
      { kind: 'markdown', content: 'Second' },
      {
        kind: 'toolCall',
        toolCall: {
          toolCallId: 'runtime:read',
          toolInput: 'fixture.txt',
          success: true,
          content: [{ type: 'text', text: 'fixture output' }]
        }
      }
    ])
    converges()
  })

  it('records when each reasoning run started and how long it lasted, by the event clock', () => {
    const { projection, actions, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'reasoning', text: 'Plan', at: 1200 })
    emit({ kind: 'reasoning', text: ' more', at: 1500 })
    expect(projection.snapshot().activeTurn?.responseParts).toEqual([
      { kind: 'reasoning', id: 'turn:0:1', content: 'Plan more', startedAt: iso(1200) }
    ])
    emit({ kind: 'text', text: 'Answer', at: 2700 })
    emit({ kind: 'reasoning', text: 'Again', at: 3000 })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'running', at: 3400 })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'completed', at: 3500 })
    emit({ kind: 'reasoning', text: 'Check', at: 4000 })
    emit({ kind: 'boundary', at: 4100 })
    emit({ kind: 'reasoning', text: 'Last', at: 4200 })
    emit({ kind: 'finished', outcome: 'complete', at: 4250 })
    expect(projection.snapshot().turns[0]?.responseParts).toEqual([
      { kind: 'reasoning', id: 'turn:0:1', content: 'Plan more', startedAt: iso(1200), duration: 1500 },
      { kind: 'markdown', id: 'turn:0:2', content: 'Answer' },
      { kind: 'reasoning', id: 'turn:0:3', content: 'Again', startedAt: iso(3000), duration: 400 },
      expect.objectContaining({ kind: 'toolCall' }),
      { kind: 'reasoning', id: 'turn:0:4', content: 'Check', startedAt: iso(4000), duration: 100 },
      { kind: 'reasoning', id: 'turn:0:5', content: 'Last', startedAt: iso(4200), duration: 50 }
    ])
    const first = { turnId: 'turn', partId: 'turn:0:1' }
    expect(
      actions.filter((action) => 'part' in action && 'id' in action.part && action.part.id === 'turn:0:1')
    ).toEqual([
      {
        type: ActionType.ChatResponsePart,
        turnId: 'turn',
        part: { kind: 'reasoning', id: 'turn:0:1', content: '', startedAt: iso(1200) }
      }
    ])
    expect(actions.filter((action) => 'partId' in action && action.partId === 'turn:0:1')).toEqual([
      { type: ActionType.ChatReasoning, ...first, content: 'Plan' },
      { type: ActionType.ChatReasoning, ...first, content: ' more' },
      { type: ActionType.ChatReasoning, ...first, content: '', duration: 1500 }
    ])
    converges()
  })

  it('adds nothing to a turn with no reasoning', () => {
    const { projection, actions, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'text', text: 'Answer', at: 1500 })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'running', at: 1600 })
    emit({ kind: 'tool', id: 'read', title: 'Read', status: 'completed', at: 1700 })
    emit({ kind: 'text', text: 'Done', at: 1800 })
    emit({ kind: 'finished', outcome: 'complete', at: 2000 })
    expect(actions.map((action) => action.type)).toEqual([
      'chat/turnStarted',
      'chat/responsePart',
      'chat/delta',
      'chat/toolCallStart',
      'chat/toolCallReady',
      'chat/toolCallComplete',
      'chat/responsePart',
      'chat/delta',
      'chat/turnComplete'
    ])
    expect(actions[1]).toEqual({
      type: ActionType.ChatResponsePart,
      turnId: 'turn',
      part: { kind: 'markdown', id: 'turn:0:1', content: '' }
    })
    expect(projection.snapshot().turns[0]?.responseParts[0]).toEqual({
      kind: 'markdown',
      id: 'turn:0:1',
      content: 'Answer'
    })
    converges()
  })

  it('records a zero duration when the clock steps back, never a negative one', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'reasoning', text: 'Plan', at: 5000 })
    emit({ kind: 'text', text: 'Answer', at: 4000 })
    expect(projection.snapshot().activeTurn?.responseParts[0]).toMatchObject({ startedAt: iso(5000), duration: 0 })
    converges()
  })

  it('closes an open reasoning run when a client ends the turn', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'reasoning', text: 'Plan', at: 1200 })
    projection.apply({ type: ActionType.ChatTurnCancelled, turnId: 'turn', duration: 5 }, 1900)
    expect(projection.snapshot().turns[0]?.responseParts).toEqual([
      { kind: 'reasoning', id: 'turn:0:1', content: 'Plan', startedAt: iso(1200), duration: 700 }
    ])
    converges()
  })

  it('retitles a call still streaming its parameters, so the live view names the command', () => {
    const { projection, actions, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Run it', origin: 'user' })
    emit({ kind: 'tool', id: 'bash', title: 'Terminal', status: 'pending' })
    emit({ kind: 'tool', id: 'bash', title: 'sleep 10 && echo first', status: 'pending' })
    emit({ kind: 'tool', id: 'bash', title: 'sleep 10 && echo first', status: 'pending' })
    expect(actions.filter((action) => action.type === ActionType.ChatToolCallDelta)).toHaveLength(1)
    expect(projection.snapshot().activeTurn?.responseParts.at(-1)).toMatchObject({
      toolCall: { status: 'streaming', displayName: 'Terminal', invocationMessage: 'sleep 10 && echo first' }
    })
    emit({ kind: 'tool', id: 'bash', title: 'sleep 10 && echo first', status: 'completed', output: 'first' })
    emit({ kind: 'finished', outcome: 'complete', at: 2000 })
    converges()
  })
  it('attaches remembered edits to a successful tool result as file edits', () => {
    const { projection, emit, converges } = fixture()
    const edit = { index: 0, path: '/work/a.ts', created: false, added: 2, removed: 1, beforeBytes: 14, afterBytes: 17 }
    const create = { index: 1, path: '/work/new.md', created: true, added: 1, removed: 0, afterBytes: 6 }
    emit({ kind: 'started', text: 'Edit', origin: 'user' })
    emit({ kind: 'tool', id: 'e1', title: 'Edit', status: 'pending', edits: [edit, create] })
    emit({ kind: 'tool', id: 'e1', title: 'Edit', status: 'running' })
    emit({ kind: 'tool', id: 'e1', title: 'Edit', status: 'completed' })
    emit({ kind: 'tool', id: 'e2', title: 'Edit', status: 'running', edits: [edit] })
    emit({ kind: 'tool', id: 'e2', title: 'Edit', status: 'failed', output: 'no match' })
    emit({ kind: 'tool', id: 'e3', title: 'Edit', status: 'running', edits: [edit] })
    emit({ kind: 'tool', id: 'e3', title: 'Edit', status: 'completed', output: 'replaced', edits: [] })
    emit({ kind: 'finished', outcome: 'complete', at: 2000 })
    const [first, second, third] = projection.snapshot().turns[0]!.responseParts as Array<{ toolCall: any }>
    const [changed, created] = first!.toolCall.content
    expect(changed).toMatchObject({
      type: 'fileEdit',
      before: { uri: 'file:///work/a.ts', content: { sizeHint: 14, contentType: 'text/plain' } },
      after: { uri: 'file:///work/a.ts', content: { sizeHint: 17 } },
      diff: { added: 2, removed: 1 }
    })
    expect(parseFileEditUri(changed.before.content.uri)).toEqual({
      sessionUri: 'ahp-session:/one',
      toolCallId: 'e1',
      index: 0,
      path: '/work/a.ts',
      side: 'before'
    })
    expect(changed.after.content.uri).toMatch(/^session-db:\/\/[0-9a-f]+\/[0-9a-f]+\/0\/[0-9a-f]+\/after\/a\.ts$/)
    expect(created.before).toBeUndefined()
    expect(parseFileEditUri(created.after.content.uri)).toMatchObject({ index: 1, path: '/work/new.md', side: 'after' })
    expect(second!.toolCall).toMatchObject({ success: false, content: [{ type: 'text', text: 'no match' }] })
    expect(third!.toolCall.content).toEqual([{ type: 'text', text: 'replaced' }])
    converges()
  })

  it('keeps the work a regenerated answer already did, and the turn start', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Run it', origin: 'user' })
    emit({ kind: 'reasoning', text: 'Planning' })
    emit({ kind: 'tool', id: 't1', title: 'Terminal', status: 'pending' })
    emit({ kind: 'tool', id: 't1', title: 'echo test', status: 'running', input: 'echo test' })
    emit({ kind: 'tool', id: 't1', title: 'echo test', status: 'completed', output: 'test' })
    emit({ kind: 'tool', id: 't2', title: 'Terminal', status: 'running' })
    emit({ kind: 'text', text: 'discard me' })
    emit({ kind: 'discarded', nextGeneration: 1, at: 5000 })
    emit({ kind: 'text', text: 'retained', generation: 1 })
    emit({ kind: 'finished', outcome: 'complete', generation: 1, at: 6000 })
    const turn = projection.snapshot().turns[0]!
    expect(turn.startedAt).toBe(new Date(1000).toISOString())
    expect(turn.responseParts).toMatchObject([
      { kind: 'reasoning', content: 'Planning' },
      { kind: 'toolCall', toolCall: { toolCallId: 'runtime:t1', status: 'completed', success: true } },
      { kind: 'markdown', content: 'retained' }
    ])
    expect(JSON.stringify(turn.responseParts)).not.toContain('discard me')
    converges()
  })
  it('keeps reasoning timing when an answer is regenerated, closing a run the discard cut short', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Run it', origin: 'user' })
    emit({ kind: 'reasoning', text: 'Planning', at: 1200 })
    emit({ kind: 'tool', id: 't1', title: 'Terminal', status: 'running', at: 1500 })
    emit({ kind: 'tool', id: 't1', title: 'Terminal', status: 'completed', output: 'test', at: 1600 })
    emit({ kind: 'reasoning', text: 'Still thinking', at: 2000 })
    emit({ kind: 'discarded', nextGeneration: 1, at: 2800 })
    const kept = [
      { kind: 'reasoning', id: 'turn:1:3', content: 'Planning', startedAt: iso(1200), duration: 300 },
      expect.objectContaining({ kind: 'toolCall' }),
      { kind: 'reasoning', id: 'turn:1:4', content: 'Still thinking', startedAt: iso(2000), duration: 800 }
    ]
    expect(projection.snapshot().activeTurn?.responseParts).toEqual(kept)
    emit({ kind: 'reasoning', text: 'Fresh', generation: 1, at: 3000 })
    emit({ kind: 'text', text: 'retained', generation: 1, at: 3600 })
    emit({ kind: 'finished', outcome: 'complete', generation: 1, at: 4000 })
    expect(projection.snapshot().turns[0]?.responseParts).toEqual([
      ...kept,
      { kind: 'reasoning', id: 'turn:1:5', content: 'Fresh', startedAt: iso(3000), duration: 600 },
      { kind: 'markdown', id: 'turn:1:6', content: 'retained' }
    ])
    converges()
  })
  it('discards through standard truncation and fences the prior generation', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'text', text: 'discard me' })
    emit({ kind: 'discarded', nextGeneration: 1 })
    emit({ kind: 'text', text: 'late old generation' })
    emit({ kind: 'text', text: 'retained', generation: 1 })
    emit({ kind: 'finished', outcome: 'complete', generation: 1 })
    expect(JSON.stringify(projection.snapshot())).not.toContain('discard me')
    expect(JSON.stringify(projection.snapshot())).not.toContain('late old generation')
    expect(projection.snapshot().turns[0]?.responseParts).toMatchObject([{ content: 'retained' }])
    converges()
  })

  it('settles permission only on the final actual result, with noncolliding runtime IDs', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'tool', id: 'ask', title: 'Read', status: 'running' })
    emit({
      kind: 'permission',
      requestId: 'ask',
      tool: 'Read',
      detail: 'Allow?',
      options: [{ id: 'yes', label: 'Allow', allow: true }]
    })
    expect(projection.snapshot().activeTurn?.responseParts.at(-1)).toMatchObject({
      toolCall: { status: 'pending-confirmation' }
    })
    emit({ kind: 'permission_resolved', requestId: 'ask', outcome: 'allowed', selectedOptionId: 'yes' })
    expect(projection.snapshot().activeTurn?.responseParts.at(-1)).toMatchObject({
      toolCall: { status: 'completed', success: true, pastTenseMessage: 'Permission granted' }
    })
    const snapshot = projection.snapshot()
    emit({ kind: 'permission_resolved', requestId: 'ask', outcome: 'denied' })
    expect(projection.snapshot()).toEqual(snapshot)
    converges()
  })

  it('persists actual typed answers and cancels unanswered cards before terminal echoes', () => {
    const { projection, emit, converges } = fixture()
    emit({ kind: 'started', text: 'Hello', origin: 'user' })
    emit({ kind: 'elicitation', requestId: 'answered', message: 'Choose', options: [{ label: 'One', value: 'one' }] })
    emit({ kind: 'elicitation_resolved', requestId: 'answered', outcome: 'accepted', answers: { value: 'one' } })
    emit({ kind: 'elicitation', requestId: 'unanswered', message: 'Choose', options: [] })
    emit({ kind: 'permission', requestId: 'permission', tool: 'Read', detail: 'Allow?' })
    projection.apply({ type: ActionType.ChatTurnCancelled, turnId: 'turn', duration: 1000 }, 2000)
    expect(projection.snapshot().turns[0]?.responseParts).toMatchObject([
      {
        response: 'accept',
        request: { answers: { value: { state: 'submitted', value: { kind: 'selected', value: 'one' } } } }
      },
      { response: 'cancel' },
      { toolCall: { status: 'cancelled', reason: 'skipped' } }
    ])
    converges()
  })

  it('restores active checkpoint without colliding parts and retains an explicit archive cursor', () => {
    const first = fixture()
    first.emit({ kind: 'started', text: 'Hello', origin: 'user' })
    first.emit({ kind: 'text', text: 'Before' })
    const restored = fixture(first.projection.snapshot())
    restored.emit({ kind: 'text', text: 'After' })
    const parts = restored.projection.snapshot().activeTurn!.responseParts
    expect(parts[0]).toMatchObject({ id: 'turn:0:1' })
    expect(parts[1]).toMatchObject({ id: 'turn:0:2' })
    restored.emit({ kind: 'finished', outcome: 'complete' })
    restored.emit({ kind: 'started', turnId: 'second', text: 'Next', origin: 'user' })
    restored.emit({ kind: 'finished', turnId: 'second', outcome: 'complete' })
    restored.converges()
    restored.projection.retainCompleted(1)
    expect(restored.projection.snapshot().turns.map((turn) => turn.id)).toEqual(['second'])
    expect(restored.projection.snapshot().turnsNextCursor).toBe(
      `archive:${Buffer.from('second').toString('base64url')}`
    )
  })

  it('keeps settled reasoning timing through a restore and leaves an interrupted run without a duration', () => {
    const first = fixture()
    first.emit({ kind: 'started', text: 'Hello', origin: 'user' })
    first.emit({ kind: 'reasoning', text: 'Settled', at: 1200 })
    first.emit({ kind: 'text', text: 'Answer', at: 1500 })
    first.emit({ kind: 'reasoning', text: 'Interrupted', at: 1800 })
    const restored = fixture(JSON.parse(JSON.stringify(first.projection.snapshot())) as ChatState)
    restored.emit({ kind: 'reasoning', text: 'After', at: 5000 })
    restored.emit({ kind: 'finished', outcome: 'complete', at: 5400 })
    expect(restored.projection.snapshot().turns[0]?.responseParts).toEqual([
      { kind: 'reasoning', id: 'turn:0:1', content: 'Settled', startedAt: iso(1200), duration: 300 },
      { kind: 'markdown', id: 'turn:0:2', content: 'Answer' },
      { kind: 'reasoning', id: 'turn:0:3', content: 'Interrupted', startedAt: iso(1800) },
      { kind: 'reasoning', id: 'turn:0:4', content: 'After', startedAt: iso(5000), duration: 400 }
    ])
    restored.converges()
  })
})
