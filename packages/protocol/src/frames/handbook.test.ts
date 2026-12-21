import { describe, expect, it } from 'vitest'
import { AnyFrame } from '../frame.js'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_MAP_MAX_BYTES,
  HandbookMapOk,
  HandbookMapReq,
  HandbookSearchOk,
  HandbookSearchReq,
  HandbookTopicOk,
  HandbookTopicReq
} from './handbook.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const PAGE = '22222222-2222-4222-8222-222222222222'
const FACT = '33333333-3333-4333-8333-333333333333'
const page = {
  id: PAGE,
  slug: 'releases',
  title: 'Releases',
  description: 'How releases go out',
  revision: 3,
  updatedAt: '2026-12-10T08:00:00.000Z',
  content: '# Releases\n'
}
const line = {
  factId: FACT,
  pageId: PAGE,
  kind: 'topic',
  title: 'Releases',
  slug: 'releases',
  section: null,
  text: 'Production releases are cut on Tuesdays',
  source: '#release-train',
  date: '2026-12-10',
  status: 'active'
}

describe('the Handbook read frames', () => {
  it('names the feature both sides advertise', () => {
    expect(HANDBOOK_FEATURE).toBe('handbook-v1')
  })

  it('wants the audience stated on every request, and nothing a daemon could widen a reader with', () => {
    expect(HandbookMapReq.parse({ agentId: AGENT, audience: 'unknown' })).toEqual({
      agentId: AGENT,
      audience: 'unknown'
    })
    expect(HandbookMapReq.safeParse({ agentId: AGENT }).success).toBe(false)
    expect(HandbookMapReq.safeParse({ agentId: AGENT, audience: 'everyone' }).success).toBe(false)
    expect(HandbookMapReq.safeParse({ agentId: AGENT, audience: 'members', entryIds: [PAGE] }).success).toBe(false)
    expect(HandbookTopicReq.safeParse({ agentId: AGENT, slug: 'releases' }).success).toBe(false)
    expect(HandbookTopicReq.safeParse({ agentId: AGENT, audience: 'members', slug: '' }).success).toBe(false)
    expect(HandbookSearchReq.safeParse({ agentId: AGENT, query: 'releases' }).success).toBe(false)
  })

  it('bounds a search: a query with something in it, at most 20 lines, 8 when unsaid', () => {
    expect(HandbookSearchReq.parse({ agentId: AGENT, audience: 'members', query: ' 发布 ' })).toEqual({
      agentId: AGENT,
      audience: 'members',
      query: '发布',
      limit: 8
    })
    expect(HandbookSearchReq.safeParse({ agentId: AGENT, audience: 'members', query: '  ' }).success).toBe(false)
    expect(HandbookSearchReq.safeParse({ agentId: AGENT, audience: 'members', query: 'x', limit: 21 }).success).toBe(
      false
    )
    expect(HandbookSearchOk.parse({ lines: [line] }).lines).toHaveLength(1)
    expect(HandbookSearchOk.safeParse({ lines: Array.from({ length: 21 }, () => line) }).success).toBe(false)
    // A retired fact is never sent to an agent.
    expect(HandbookSearchOk.safeParse({ lines: [{ ...line, status: 'retired' }] }).success).toBe(false)
    expect(HandbookSearchOk.safeParse({ lines: [{ ...line, date: '10 Dec 2026' }] }).success).toBe(false)
  })

  it('carries a page exactly when the read found one', () => {
    expect(HandbookTopicOk.parse({ status: 'ok', page })).toEqual({ status: 'ok', page })
    expect(HandbookTopicOk.parse({ status: 'withheld' })).toEqual({ status: 'withheld' })
    expect(HandbookTopicOk.parse({ status: 'not_found' })).toEqual({ status: 'not_found' })
    expect(HandbookTopicOk.safeParse({ status: 'ok' }).success).toBe(false)
    expect(HandbookTopicOk.safeParse({ status: 'withheld', page }).success).toBe(false)
  })

  it('keeps the map inside its budget', () => {
    const ok = { withheld: false, text: '- releases: How releases go out (2 facts)', shown: 1, total: 1 }
    expect(HandbookMapOk.parse(ok)).toEqual(ok)
    expect(HandbookMapOk.safeParse({ ...ok, text: 'x'.repeat(HANDBOOK_MAP_MAX_BYTES + 1) }).success).toBe(false)
  })

  it('are frames of the connection, request and reply', () => {
    const envelope = { v: 1, id: '44444444-4444-4444-8444-444444444444', ts: '2026-12-10T08:00:00.000Z' }
    const frames = [
      { type: 'handbook/map', payload: { agentId: AGENT, audience: 'members' } },
      { type: 'handbook/map/ok', payload: { withheld: true, text: '', shown: 0, total: 0 } },
      { type: 'handbook/map/ok', payload: { withheld: true, text: '', shown: 0, total: 0, learning: false } },
      { type: 'handbook/topic', payload: { agentId: AGENT, audience: 'outsiders', slug: 'releases' } },
      { type: 'handbook/topic/ok', payload: { status: 'ok', page } },
      { type: 'handbook/search', payload: { agentId: AGENT, audience: 'members', query: 'releases', limit: 5 } },
      { type: 'handbook/search/ok', payload: { lines: [line] } }
    ]
    for (const frame of frames) {
      const parsed = AnyFrame.safeParse({ ...envelope, ...frame })
      expect(parsed.success, frame.type).toBe(true)
    }
    expect(AnyFrame.safeParse({ ...envelope, type: 'handbook/observe', payload: {} }).success).toBe(false)
  })
})
