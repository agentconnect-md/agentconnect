// The daemon edits a fire's anchor through its integration, only while the turn is the fire's alone.
import { describe, expect, it, vi } from 'vitest'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'

const AGENT = 'agent-1'
const INT = 'int-1'
const ANCHOR = '1700000000.000100'
const REPLY = '1700000000.000200'

function world() {
  const daemon: any = new Daemon({ sandboxMechanism: null })
  daemon.agents.set(AGENT, { id: AGENT, name: 'Butler', integrations: [{ id: INT, platform: 'googlechat' }] })
  const conn = { editPost: vi.fn(async () => true), deletePost: vi.fn(async () => true) }
  daemon.gcConnByIntegration.set(INT, conn)
  return { daemon, conn }
}

function entry({ folded = 0 } = {}) {
  const msg = { channel: 'D1', transcriptTs: ANCHOR, replyInAnchor: true } as NormalizedMessage
  return { agentId: AGENT, msg, integrationId: INT, foldedMessages: Array.from({ length: folded }, () => ({ msg })) }
}

describe('Daemon.showRunInAnchor', () => {
  it('edits the anchor through the fire’s integration', async () => {
    const w = world()

    await w.daemon.showRunInAnchor(entry(), { kind: 'answered', answer: 'done' })

    expect(w.conn.editPost).toHaveBeenCalledWith('D1', ANCHOR, 'done', { agentAuthorId: AGENT })
  })

  it('leaves the anchor alone once a person’s message joined the turn', async () => {
    const w = world()

    await w.daemon.showRunInAnchor(entry({ folded: 1 }), { kind: 'answered', answer: 'done' })

    expect(w.conn.editPost).not.toHaveBeenCalled()
  })
})

describe('Daemon.lastThreadPost', () => {
  const footer = { blocks: [{ type: 'context' }], key: 'k1' }

  it('hands over the footer the last message carries', () => {
    const w = world()
    const post = { ts: REPLY, text: 'done' }
    const p = { attribution: footer, reply: { lastReply: { ...post, footerKey: 'k1' } } }

    const last = w.daemon.lastThreadPost(p, post)

    expect(last).toEqual({ ...post, footer: footer.blocks })
  })

  it('hands over no footer when an earlier message carries it', () => {
    const w = world()
    const post = { ts: REPLY, text: 'done' }
    const p = { attribution: footer, reply: { lastReply: { ts: '1700000000.000150', text: 'x', footerKey: 'k1' } } }

    const last = w.daemon.lastThreadPost(p, post)

    expect(last).toEqual(post)
  })

  it('marks a response that addresses anyone', () => {
    const w = world()
    const post = { ts: REPLY, text: 'done' }
    const p = { reply: { closedRouting: { mentionedAgentIds: ['a2'], addressedAnyone: true } } }

    const last = w.daemon.lastThreadPost(p, post)

    expect(last).toEqual({ ...post, addressesAnyone: true })
  })
})

describe('Daemon.trackMovedAnswer', () => {
  it('makes the anchor the footer holder, without the thread message’s routing', () => {
    const w = world()
    const p: any = {
      reply: {
        lastReply: { ts: REPLY, text: 'done', footerKey: 'k1' },
        lastResponse: { ts: REPLY, text: 'done' },
        finalStamped: true,
        closedRouting: { mentionedAgentIds: [], addressedAnyone: false }
      }
    }

    w.daemon.trackMovedAnswer(p, ANCHOR, { ts: REPLY, text: 'done', footer: [{ type: 'context' }] })

    expect(p.reply).toEqual({
      lastReply: { ts: ANCHOR, text: 'done', footerKey: 'k1' },
      lastResponse: { ts: ANCHOR, text: 'done' }
    })
  })
})
