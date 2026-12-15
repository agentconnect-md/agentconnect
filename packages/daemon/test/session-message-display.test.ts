// What the console shows of a delivered session message beside what the model reads (send-message-guide.md §9.5).
import { describe, expect, it } from 'vitest'
import { subsessionRoundReport } from '../src/collab/coordinator.js'
import { renderedSessionMessageInput, renderSessionMessage } from '../src/collab/session-message.js'

const view = {
  messageId: 'msg-1',
  kind: 'reply' as const,
  sourceAgentId: 'agent-b',
  sourceLabel: 'reviewer',
  sourceSessionId: 'sid-b',
  inReplyTo: 'msg-0',
  replyRequested: true
}

describe('session message display', () => {
  it('shows the body alone and folds the header facts and reply call, the model reading the same prompt', () => {
    const input = renderedSessionMessageInput(view, 'All 12 items are done.')
    expect(input.text).toBe('All 12 items are done.')
    expect(input.turnBody.prompt).toBe(renderSessionMessage(view, 'All 12 items are done.'))
    expect(input.turnBody.sessionMessage).toEqual({
      messageId: 'msg-1',
      kind: 'reply',
      source: { agentId: 'agent-b', label: 'reviewer', sessionId: 'sid-b' },
      inReplyTo: 'msg-0',
      replyRequested: true,
      notes: [expect.stringContaining('"action":"replyToSession","messageId":"msg-1"')]
    })
  })

  it('folds no notes for a message that owes no reply', () => {
    const input = renderedSessionMessageInput({ ...view, replyRequested: false }, 'FYI')
    expect(input.turnBody.sessionMessage).not.toHaveProperty('notes')
    expect(input.turnBody.sessionMessage).not.toHaveProperty('replyRequested')
  })

  it('keeps coordinator task role and result guidance in the saved prompt and folded notes', () => {
    const input = renderedSessionMessageInput(
      { ...view, kind: 'taskInput', coordinatorTaskInput: true },
      'As coordinator, create a task whose result is A.'
    )
    expect(input.text).toBe('As coordinator, create a task whose result is A.')
    const notes = input.turnBody.sessionMessage!.notes!
    expect(notes).toHaveLength(2)
    expect(notes[0]).toContain('You are the task receiving this request')
    expect(notes[1]).toContain('Your final response is automatically returned')
    for (const note of notes) expect(input.turnBody.prompt).toContain(note)
    // A task answering in the thread the input was asked in is told that thread is public and nothing returns.
    const inThread = renderedSessionMessageInput(
      { ...view, kind: 'taskInput', coordinatorTaskInput: true, answersWhereAsked: true },
      'Answer privately.'
    )
    expect(inThread.turnBody.prompt).toContain('Your final response is posted in this thread')
    expect(inThread.turnBody.prompt).not.toContain('automatically returned')
    const ordinary = renderedSessionMessageInput({ ...view, kind: 'taskInput' }, 'Do the work')
    expect(ordinary.turnBody.prompt).not.toContain('coordinator')
    expect(ordinary.turnBody.prompt).toContain('Send progress, a question, or your result')
  })

  it('shows a finished task’s output alone, its framing and continue call folded', () => {
    const report = subsessionRoundReport('task-key', { outcome: 'completed' }, '40 files, 15,393 lines.', 'Count lines')
    expect(report.text).toContain('Its final output, delivered on its behalf:\n\n40 files, 15,393 lines.\n\n')
    expect(report.shown).toEqual({
      text: '40 files, 15,393 lines.',
      notes: [
        '[task finished] Task "Count lines" finished this round of work. Its final output, delivered on its behalf:',
        expect.stringContaining('"action":"messageTask","taskId":"task-key"')
      ]
    })
  })

  it('shows a stopped task’s status by its title, its key only in the folded continue call', () => {
    const report = subsessionRoundReport('task-key', { outcome: 'failed' }, undefined, 'Organization research')
    expect(report.shown.text).toBe(
      '[task ended] Task "Organization research" stopped before finishing (error). Anything it sent before this is all it reported.'
    )
    expect(report.shown.text).not.toContain('task-key')
    expect(report.shown.notes![0]).toContain('"taskId":"task-key"')
    expect(report.text).toBe(`${report.shown.text} ${report.shown.notes![0]}`)
  })

  it('names a task with no title neutrally, never by its key', () => {
    for (const end of [{ outcome: 'failed' as const }, { outcome: 'completed' as const }]) {
      const report = subsessionRoundReport('task-key', end, undefined, null)
      expect(report.shown.text).toMatch(/^\[task (ended|finished)\] A task /)
      expect(report.shown.text).not.toContain('task-key')
    }
  })
})
