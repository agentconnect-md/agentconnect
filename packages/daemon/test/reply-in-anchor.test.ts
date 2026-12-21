// A schedule or webhook set to show its run in its anchor edits that post to the answer, "nothing to report", or the failure.
import { describe, expect, it, vi } from 'vitest'
import { showOutcomeInAnchor, type RunOutcome, type ThreadPost } from '../src/daemon/reply-in-anchor.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { NO_RESPONSE_SENTINEL } from '../src/session/no-response.js'

const AGENT = 'agent-1'
const CHANNEL = 'D1'
const ANCHOR = '1700000000.000100'
const REPLY = '1700000000.000200'

function fire(over: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    msgId: 'cron:c1:t1',
    source: 'cron',
    channel: CHANNEL,
    transcriptTs: ANCHOR,
    replyInAnchor: true,
    anchorTitle: 'Morning brief',
    ...over
  } as NormalizedMessage
}

function gateway({ edits = true } = {}) {
  return { editPost: vi.fn(async () => edits), deletePost: vi.fn(async () => true) }
}

const log = () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })

const answered = (answer: string, lastThreadPost?: ThreadPost): RunOutcome => ({
  kind: 'answered',
  answer,
  ...(lastThreadPost ? { lastThreadPost } : {})
})

describe('showOutcomeInAnchor', () => {
  it('edits the anchor to the answer, as the agent', async () => {
    const g = gateway()

    await showOutcomeInAnchor(g, fire(), AGENT, answered('  **Today**\n- standup  '), log())

    expect(g.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, '**Today**\n- standup', { agentAuthorId: AGENT })
  })

  it('moves the answer out of the thread once the anchor shows it', async () => {
    const g = gateway()
    const reply = { ts: REPLY, text: 'answer\n' }

    const moved = await showOutcomeInAnchor(g, fire(), AGENT, answered(' answer ', reply), log())

    expect(g.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, 'answer', { agentAuthorId: AGENT })
    expect(g.deletePost).toHaveBeenCalledWith(CHANNEL, REPLY)
    expect(moved).toEqual(reply)
  })

  it('reports no move when the thread copy could not be deleted', async () => {
    const g = gateway()
    g.deletePost.mockResolvedValue(false)

    const moved = await showOutcomeInAnchor(g, fire(), AGENT, answered('answer', { ts: REPLY, text: 'answer' }), log())

    expect(moved).toBeUndefined()
  })

  it('leaves an answer that addresses someone in the thread, and the anchor as it was', async () => {
    const g = gateway()
    const reply = { ts: REPLY, text: '<@U1> answer', addressesAnyone: true }

    await showOutcomeInAnchor(g, fire(), AGENT, answered('<@U1> answer', reply), log())

    expect(g.editPost).not.toHaveBeenCalled()
    expect(g.deletePost).not.toHaveBeenCalled()
  })

  it('carries the moved answer’s reply footer to the anchor', async () => {
    const g = gateway()
    const footer = [{ type: 'context' }]
    const reply = { ts: REPLY, text: 'answer', footer }

    await showOutcomeInAnchor(g, fire(), AGENT, answered('answer', reply), log())

    expect(g.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, 'answer', {
      agentAuthorId: AGENT,
      trailingBlocks: footer
    })
  })

  it('keeps the thread’s answer and warns when the edit fails', async () => {
    const g = gateway({ edits: false })
    const l = log()

    await showOutcomeInAnchor(g, fire(), AGENT, answered('answer', { ts: REPLY, text: 'answer' }), l)

    expect(g.deletePost).not.toHaveBeenCalled()
    expect(l.warn).toHaveBeenCalledWith(expect.stringContaining('could not show'))
  })

  it('leaves an answer the thread split in the thread, and the anchor as it was', async () => {
    const g = gateway()
    const lastPart = { ts: REPLY, text: 'part two' }

    await showOutcomeInAnchor(g, fire(), AGENT, answered('part one part two', lastPart), log())

    expect(g.editPost).not.toHaveBeenCalled()
    expect(g.deletePost).not.toHaveBeenCalled()
  })

  it.each([
    ['empty', '   '],
    ['silent', NO_RESPONSE_SENTINEL],
    ['narrated then silent', `Checked the inbox.\n${NO_RESPONSE_SENTINEL}`]
  ])('says there was nothing to report for an %s answer', async (_, answer) => {
    const g = gateway()

    await showOutcomeInAnchor(g, fire(), AGENT, answered(answer), log())

    expect(g.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, 'Morning brief: nothing to report', {
      agentAuthorId: AGENT
    })
  })

  it('shows the failure', async () => {
    const g = gateway()
    const failed: RunOutcome = { kind: 'failed', notice: '⚠️ Agent failed to respond: timed out' }

    await showOutcomeInAnchor(g, fire(), AGENT, failed, log())

    expect(g.editPost).toHaveBeenCalledWith(CHANNEL, ANCHOR, '⚠️ Agent failed to respond: timed out', {
      agentAuthorId: AGENT
    })
    expect(g.deletePost).not.toHaveBeenCalled()
  })

  it.each([
    ['keeps its reply in the thread', { replyInAnchor: undefined }],
    ['posted no anchor', { transcriptTs: undefined }]
  ])('leaves the channel alone when the fire %s', async (_, over) => {
    const g = gateway()

    await showOutcomeInAnchor(g, fire(over), AGENT, answered('answer'), log())

    expect(g.editPost).not.toHaveBeenCalled()
  })
})
