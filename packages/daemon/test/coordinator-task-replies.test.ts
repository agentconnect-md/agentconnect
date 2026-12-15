import { describe, expect, it, vi } from 'vitest'
import { CollabCoordinator, type DaemonReport, type CollabHost } from '../src/collab/coordinator.js'
import type { CallMeta, QueueEntry } from '../src/daemon/turn-types.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { sessionKey } from '../src/store/local-store.js'
import { openTestStore } from './store-support.js'
import { Daemon } from '../src/daemon.js'
import { FinalReplyCollector } from '../src/session/final-reply.js'
import { WebchatTransport } from '../src/webchat/transport.js'
import { UserTurnBody, WebchatPost, type TaskReplyFacts } from '@agentconnect.md/protocol'

describe('coordinator task results', () => {
  it('returns an interrupted result for a dropped queued input, without completing a handed-off input', async () => {
    const completeCoordinatorTaskInput = vi.fn(async () => {})
    const host = { completeCoordinatorTaskInput }
    const dropped = (
      Daemon.prototype as unknown as {
        noteDroppedParentReport(key: string, entry: QueueEntry): Promise<void>
      }
    ).noteDroppedParentReport
    const entry = { callMeta: { coordinatorTaskInput: true }, msg: {} } as QueueEntry
    await dropped.call(host, 'task', entry)
    expect(completeCoordinatorTaskInput).toHaveBeenCalledWith(entry, 'task', 'interrupted')
    await dropped.call(host, 'task', { ...entry, inboxHandedOff: true })
    expect(completeCoordinatorTaskInput).toHaveBeenCalledTimes(1)
  })

  it('keeps coordinator inputs queued even when a context refresh already represented their text', async () => {
    const entry = {
      callMeta: { coordinatorTaskInput: true },
      msg: { msgId: 'msg-input', transcriptTs: '10' }
    } as QueueEntry
    const host = {
      serialQueue: new Map([['task', [entry]]]),
      activeGateEntries: new Map(),
      noteAbsorbedContext: vi.fn()
    }
    const methods = Daemon.prototype as unknown as {
      coalesceLateAdmission(key: string, entry: QueueEntry): Promise<boolean>
      steerIntoLiveTurn(key: string, entry: QueueEntry): Promise<boolean>
      coalesceQueuedContext(
        key: string,
        session: string,
        events: ReadonlyMap<string, string | undefined>
      ): Promise<number>
    }
    expect(await methods.coalesceLateAdmission.call(host, 'task', entry)).toBe(false)
    expect(await methods.steerIntoLiveTurn.call(host, 'task', entry)).toBe(false)
    expect(await methods.coalesceQueuedContext.call(host, 'task', 'session', new Map([['10', undefined]]))).toBe(0)
    expect(host.serialQueue.get('task')).toEqual([entry])
  })

  it('posts provenance live and in history once when a coordinator turn is replayed', async () => {
    const store = await openTestStore()
    const agentId = '33333333-3333-4333-8333-333333333333'
    const channel = '22222222-2222-4222-8222-222222222222'
    const thread = '11111111-1111-4111-8111-111111111111'
    const coordinate = 'append:coordinator-1'
    const key = sessionKey('webchat', channel, coordinate, agentId)
    const taskReply = { taskId: 'task-1', title: 'Check build', messageId: 'msg-result', inReplyTo: 'msg-input' }
    const sent: { post: unknown }[] = []
    const reportSessionMetadata = vi.fn(async () => {})
    const host = {
      store,
      relays: { sendWebchatPost: (post: { post: unknown }) => sent.push(post) },
      reportSessionMetadata
    }
    const post = (
      Daemon.prototype as unknown as {
        postWebchatAgentMessage(
          agent: string,
          msg: NormalizedMessage,
          text: string,
          link: undefined,
          reply: TaskReplyFacts
        ): Promise<string>
      }
    ).postWebchatAgentMessage
    try {
      await store.upsertSession({
        key,
        agentId,
        platform: 'webchat',
        channel,
        thread: coordinate,
        state: 'idle',
        acpSessionId: null,
        lastDeliveredTs: null,
        updatedAt: 1
      })
      const msg = {
        platform: 'webchat',
        channel,
        thread,
        sessionThread: coordinate,
        source: 'agent',
        msgId: 'report-1'
      } as NormalizedMessage
      const first = await post.call(host, agentId, msg, 'Build passed', undefined, taskReply)
      expect(await post.call(host, agentId, msg, 'A replay must not post again', undefined, taskReply)).toBe(first)
      expect(sent).toHaveLength(1)
      // The post reaches the Control Plane's reply time with a snapshot of its own (mobile-push.md §2.3).
      expect(reportSessionMetadata.mock.calls).toEqual([[agentId, key]])
      expect(WebchatPost.parse(sent[0]!.post).taskReply).toEqual(taskReply)
      const rows = await store.transcriptSince(
        { transcriptChannel: channel, coordinate, sessionKey: key, agentId },
        null
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]!.text).toBe('Build passed')
      expect(UserTurnBody.parse(JSON.parse(rows[0]!.body!)).taskReply).toEqual(taskReply)
      const peerId = '44444444-4444-4444-8444-444444444444'
      const peer = { host: { store: () => store } } as unknown as WebchatTransport
      await WebchatTransport.prototype.recordWebchatContextPost.call(
        peer,
        peerId,
        channel,
        WebchatPost.parse(sent[0]!.post)
      )
      const copies = await store.transcriptSince(
        {
          transcriptChannel: channel,
          coordinate: `webchat:${channel}`,
          sessionKey: sessionKey('webchat', channel, `webchat:${channel}`, peerId),
          agentId: peerId
        },
        null
      )
      expect(
        copies.some(
          (row) => row.body && UserTurnBody.parse(JSON.parse(row.body)).taskReply?.messageId === taskReply.messageId
        )
      ).toBe(true)
    } finally {
      await store.close()
    }
  })

  it('returns each input to its source and thread, retains failed delivery, and suppresses duplicate completion', async () => {
    const store = await openTestStore()
    const agentId = 'agent-a'
    const key = sessionKey('webchat', 'conversation', 'task-thread', agentId)
    const msg = { platform: 'webchat', channel: 'conversation', thread: 'task-thread' } as NormalizedMessage
    const coordinator = () =>
      new CollabCoordinator({
        store: () => store,
        clock: () => ({ now: () => 10 }),
        draining: () => false,
        servesAgent: () => true
      } as unknown as CollabHost)
    let collab = coordinator()
    let admit = false
    const reports: DaemonReport[] = []
    const deliver = async (report: DaemonReport) => {
      reports.push(report)
      return { admitted: admit }
    }
    vi.spyOn(collab, 'deliverDaemonReport').mockImplementation(deliver)
    const input = async (id: string, source: string, thread: string): Promise<CallMeta> => {
      await store.sessionMessages.noteTaskReplyAdapter(id, agentId, JSON.stringify({ example: { replyId: id } }))
      await store.sessionMessages.recordSent({
        messageId: id,
        senderAgentId: agentId,
        senderKey: source,
        senderSessionId: source,
        recipientAgentId: agentId,
        kind: 'taskInput',
        replyChannel: 'conversation',
        replyThread: thread,
        now: 1
      })
      await store.sessionMessages.recordReceived({
        messageId: id,
        recipientKey: key,
        recipientAgentId: agentId,
        sourceAgentId: agentId,
        sourceSessionId: source,
        kind: 'taskInput',
        replyState: 'open',
        hopCount: 0,
        now: 1
      })
      return {
        coordinatorTaskInput: true,
        needsReply: true,
        messageKind: 'taskInput',
        messageId: id,
        deliveryId: id,
        callFrom: agentId,
        originSessionId: source,
        hopCount: 0
      }
    }
    const complete = (meta: CallMeta, outcome: 'completed' | 'failed' = 'completed', replayed = false) =>
      collab.completeCoordinatorTaskInput({ agentId, key, msg, outcome, replayed }, meta)
    try {
      const first = await input('msg-first', 'coordinator-first', 'root-first')
      const second = await input('msg-second', 'coordinator-second', 'root-second')
      const taskResult = new FinalReplyCollector()
      taskResult.onUpdate({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'progress',
        _meta: { codex: { phase: 'commentary' } },
        content: { type: 'text', text: 'Looking up the source.' }
      })
      taskResult.onUpdate({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'final',
        _meta: { codex: { phase: 'final_answer' } },
        content: { type: 'text', text: 'First result' }
      })
      await collab.maybeInferParentReply(key, agentId, msg, first, {
        reply: { text: 'Looking up the source.First result', taskResult }
      })
      await complete(first)
      expect(await store.sessionMessages.pendingTaskReplies(agentId)).toHaveLength(1)
      expect((await store.sessionMessages.received(second.messageId!))?.replyState).toBe('open')
      expect(reports[0]).toMatchObject({
        replyAdapterExt: { example: { replyId: 'msg-first' } },
        parentSessionId: 'coordinator-first',
        replyThread: 'root-first',
        text: 'First result',
        toOwner: true,
        taskReply: { taskId: key, inReplyTo: 'msg-first' }
      })
      const firstReport = reports[0]!
      // A new coordinator instance has no in-memory output; retry reads the saved result.
      collab = coordinator()
      vi.spyOn(collab, 'deliverDaemonReport').mockImplementation(deliver)
      admit = true
      await collab.resendSubsessionReports([agentId])
      expect(reports[1]).toEqual(firstReport)
      expect(await store.sessionMessages.pendingTaskReplies(agentId)).toEqual([])
      expect((await store.sessionMessages.received(first.messageId!))?.replyState).toBe('replied')
      await complete(first)
      expect(reports).toHaveLength(2)
      await complete(second, 'failed', true)
      expect(reports).toHaveLength(2)
      await complete(second, 'failed')
      expect(reports[2]).toMatchObject({
        replyAdapterExt: { example: { replyId: 'msg-second' } },
        parentSessionId: 'coordinator-second',
        replyThread: 'root-second',
        text: 'The task failed.',
        taskReply: { taskId: key, inReplyTo: 'msg-second' }
      })
      expect(reports[2]!.messageId).not.toBe(firstReport.messageId)
      const progress = await input('msg-progress', 'coordinator-first', 'root-first')
      await store.sessionMessages.noteExplicitTaskReply(progress.messageId!, agentId, 'Starting the check')
      await collab.maybeInferParentReply(key, agentId, msg, progress, { reply: { text: 'Check passed' } })
      await complete(progress)
      expect(reports[3]).toMatchObject({ text: 'Check passed', taskReply: { inReplyTo: 'msg-progress' } })
      const explicit = await input('msg-explicit', 'coordinator-first', 'root-first')
      await store.sessionMessages.noteExplicitTaskReply(explicit.messageId!, agentId, 'Final result')
      await collab.maybeInferParentReply(key, agentId, msg, explicit, { reply: { text: 'Final result' } })
      await complete(explicit)
      expect(reports).toHaveLength(4)
      expect((await store.sessionMessages.received(explicit.messageId!))?.replyState).toBe('replied')
      const noFinal = await input('msg-no-final', 'coordinator-first', 'root-first')
      const progressOnly = new FinalReplyCollector()
      progressOnly.onUpdate({
        sessionUpdate: 'agent_message_chunk',
        _meta: { codex: { phase: 'commentary' } },
        content: { type: 'text', text: 'Checking.' }
      })
      await collab.maybeInferParentReply(key, agentId, msg, noFinal, {
        reply: { text: 'Checking.', taskResult: progressOnly }
      })
      await complete(noFinal)
      expect(reports.at(-1)).toMatchObject({ text: 'The task finished without a result.' })
      expect(await complete({ ...second, coordinatorTaskInput: false })).toBe(false)
    } finally {
      await store.close()
    }
  })

  it('returns nothing for a completed input a task answered in the platform thread it was asked in', async () => {
    const store = await openTestStore()
    const agentId = 'agent-a'
    const key = sessionKey('slack', 'C1', '1.1', agentId)
    const msg = { platform: 'slack', channel: 'C1', thread: '1.1' } as NormalizedMessage
    const collab = new CollabCoordinator({
      store: () => store,
      clock: () => ({ now: () => 10 }),
      draining: () => false,
      servesAgent: () => true
    } as unknown as CollabHost)
    const deliver = vi.spyOn(collab, 'deliverDaemonReport').mockResolvedValue({ admitted: true })
    const input = async (id: string): Promise<CallMeta> => {
      await store.sessionMessages.recordSent({
        messageId: id,
        senderAgentId: agentId,
        senderKey: 'coordinator',
        senderSessionId: 'coordinator',
        recipientAgentId: agentId,
        kind: 'taskInput',
        replyChannel: 'C1',
        replyThread: '1.1',
        now: 1
      })
      await store.sessionMessages.recordReceived({
        messageId: id,
        recipientKey: key,
        recipientAgentId: agentId,
        sourceAgentId: agentId,
        sourceSessionId: 'coordinator',
        kind: 'taskInput',
        replyState: 'open',
        hopCount: 0,
        now: 1
      })
      return {
        coordinatorTaskInput: true,
        needsReply: true,
        messageKind: 'taskInput',
        messageId: id,
        deliveryId: id,
        callFrom: agentId,
        hopCount: 0
      }
    }
    try {
      const answered = await input('msg-answered')
      await collab.maybeInferParentReply(key, agentId, msg, answered, { reply: { text: 'Answered in the thread' } })
      await collab.completeCoordinatorTaskInput({ agentId, key, msg, outcome: 'completed', replayed: false }, answered)
      // The thread already shows the answer, so the coordinator gets nothing to post there again.
      expect(deliver).not.toHaveBeenCalled()
      expect(await store.sessionMessages.pendingTaskReplies(agentId)).toEqual([])
      expect((await store.sessionMessages.received('msg-answered'))?.replyState).toBe('replied')
      // A turn that posted only progress gave no answer there, so the coordinator still learns it ended without one.
      const progressOnly = await input('msg-progress-only')
      const commentary = new FinalReplyCollector()
      commentary.onUpdate({
        sessionUpdate: 'agent_message_chunk',
        _meta: { codex: { phase: 'commentary' } },
        content: { type: 'text', text: 'Checking.' }
      })
      await collab.maybeInferParentReply(key, agentId, msg, progressOnly, {
        reply: { text: 'Checking.', taskResult: commentary }
      })
      await collab.completeCoordinatorTaskInput(
        { agentId, key, msg, outcome: 'completed', replayed: false },
        progressOnly
      )
      expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'The task finished without a result.' }))
      const failed = await input('msg-failed')
      await collab.completeCoordinatorTaskInput({ agentId, key, msg, outcome: 'failed', replayed: false }, failed)
      expect(deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'The task failed.' }))
    } finally {
      await store.close()
    }
  })
})
