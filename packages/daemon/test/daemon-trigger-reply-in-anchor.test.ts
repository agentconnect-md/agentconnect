// A schedule or webhook set to show its reply in its anchor edits that post to the turn's final answer.
import { describe, expect, it, vi } from 'vitest'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { NO_RESPONSE_SENTINEL } from '../src/session/no-response.js'

const AGENT = 'agent-1'
const INT = 'int-1'
const CHANNEL = 'D1'
const ANCHOR = '1700000000.000100'

function world(edit: (...args: unknown[]) => Promise<boolean> = async () => true) {
  const daemon: any = new Daemon({ sandboxMechanism: null })
  daemon.agents.set(AGENT, { id: AGENT, name: 'Butler', integrations: [{ id: INT, platform: 'googlechat' }] })
  const conn = { editPost: vi.fn(edit), deletePost: vi.fn(async () => true) }
  daemon.gcConnByIntegration.set(INT, conn)
  const warn = vi.spyOn(daemon.log, 'warn').mockImplementation(() => {})
  return { daemon, conn, warn }
}

function entry(over: Partial<NormalizedMessage> = {}, folded = 0) {
  const msg = {
    msgId: 'cron:c1:t1',
    traceId: 't1',
    source: 'cron',
    platform: 'googlechat',
    channel: CHANNEL,
    thread: ANCHOR,
    transcriptTs: ANCHOR,
    sender: { id: 'cron:c1', isBot: false },
    text: 'brief',
    mentionedBots: [],
    isDm: true,
    replyInAnchor: true,
    ...over
  } as NormalizedMessage
  return {
    agentId: AGENT,
    msg,
    integrationId: INT,
    ...(folded ? { foldedMessages: Array.from({ length: folded }, () => ({ msg })) } : {})
  }
}

describe('a trigger whose reply shows in its anchor', () => {
  it('edits the anchor to the final answer, as the agent', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry(), '  **Today**\n- standup  ', false)
    expect(w.conn.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, '**Today**\n- standup', { agentAuthorId: AGENT })
  })

  it('leaves the anchor alone when the schedule keeps its reply in the thread', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry({ replyInAnchor: undefined }), 'answer', false)
    expect(w.conn.editPost).not.toHaveBeenCalled()
  })

  it('leaves the anchor alone for an empty, silent or suppressed answer', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry(), '   ', false)
    await w.daemon.showReplyInAnchor(entry(), NO_RESPONSE_SENTINEL, false)
    await w.daemon.showReplyInAnchor(entry(), 'answer', true)
    expect(w.conn.editPost).not.toHaveBeenCalled()
  })

  it('leaves the anchor alone once a person’s message joined the turn', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry({}, 1), 'answer', false)
    expect(w.conn.editPost).not.toHaveBeenCalled()
  })

  it('edits a webhook fire’s anchor the same way', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry({ source: 'hook', msgId: 'h1:d1' }), 'handled', false)
    expect(w.conn.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, 'handled', { agentAuthorId: AGENT })
  })

  it('leaves the channel alone when no anchor was posted', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry({ transcriptTs: undefined }), 'answer', false)
    expect(w.conn.editPost).not.toHaveBeenCalled()
  })

  it('removes the thread’s copy of the answer once the anchor shows it', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry(), ' answer ', false, { ts: '1700000000.000200', text: 'answer\n' })
    expect(w.conn.deletePost).toHaveBeenCalledWith(CHANNEL, '1700000000.000200')
  })

  it('keeps the thread’s copy when the anchor edit fails', async () => {
    const w = world(async () => false)
    await w.daemon.showReplyInAnchor(entry(), 'answer', false, { ts: '1700000000.000200', text: 'answer' })
    expect(w.conn.deletePost).not.toHaveBeenCalled()
  })

  it('leaves an answer the thread split over several messages in the thread, and the anchor as it was', async () => {
    const w = world()
    await w.daemon.showReplyInAnchor(entry(), 'part one part two', false, { ts: '1700000000.000200', text: 'part two' })
    expect(w.conn.editPost).not.toHaveBeenCalled()
    expect(w.conn.deletePost).not.toHaveBeenCalled()
  })

  it('warns when the platform refuses the edit', async () => {
    const w = world(async () => false)
    await w.daemon.showReplyInAnchor(entry(), 'answer', false)
    expect(w.warn).toHaveBeenCalledWith(expect.stringContaining('could not show the reply'))
  })
})
