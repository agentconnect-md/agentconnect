import { describe, expect, it } from 'vitest'
import { UserTurnBody } from './user-turn-body.js'
import { WebchatPost } from './frames/webchat.js'

describe('task reply provenance', () => {
  it('survives the live transport and saved history schemas with the same identifiers', () => {
    const taskReply = {
      taskId: 'webchat:conversation:thread:agent',
      sessionId: 'ses-task',
      title: 'Check build',
      messageId: 'msg-result',
      inReplyTo: 'msg-input'
    }
    const post = WebchatPost.parse({
      postId: '11111111-1111-4111-8111-111111111111',
      conversationId: '22222222-2222-4222-8222-222222222222',
      author: { kind: 'agent', agentId: '33333333-3333-4333-8333-333333333333' },
      text: 'Build passed',
      at: 1000,
      taskReply
    })
    expect(post.taskReply).toEqual(taskReply)
    expect(UserTurnBody.parse(JSON.parse(JSON.stringify({ taskReply: post.taskReply }))).taskReply).toEqual(taskReply)
    expect(UserTurnBody.parse({ threadPost: true })).not.toHaveProperty('taskReply')
  })
})
