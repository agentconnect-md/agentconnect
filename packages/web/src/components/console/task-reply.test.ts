import { describe, expect, it } from 'vitest'
import { fmtStep, msgStep } from './transcript-steps'

describe('task reply presentation', () => {
  it('keeps identical provenance for a live post and its loaded history row', () => {
    const taskReply = { taskId: 'task-1', title: 'Check build', messageId: 'msg-result', inReplyTo: 'msg-input' }
    const live = fmtStep({ kind: 'done', turnId: 'turn-1', text: 'Build passed', taskReply })
    const saved = msgStep({
      seq: 1,
      ts: '1000000',
      kind: 'text',
      sender: 'agent-a',
      text: 'Build passed',
      body: JSON.stringify({ taskReply })
    })
    expect(live.taskReply).toEqual(taskReply)
    expect(saved.taskReply).toEqual(live.taskReply)
    expect(
      msgStep({ seq: 2, ts: '2000000', kind: 'text', sender: 'agent-a', text: 'An ordinary reply' })
    ).not.toHaveProperty('taskReply')
  })
})
