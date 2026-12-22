import { describe, expect, it } from 'vitest'
import {
  handbookPageReadable,
  pinnedTopicsFit,
  renderTopicMap,
  TOPIC_MAP_BUDGET_BYTES,
  topicMapFoldLine,
  topicMapLine,
  type MapTopic
} from './handbook-map.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const READER = { agentId: AGENT }

function topic(slug: string, over: Partial<MapTopic> = {}): MapTopic {
  return {
    id: `id-${slug}`,
    slug,
    title: slug,
    description: `What the organization knows about ${slug}`,
    factCount: 3,
    changedAt: new Date('2026-12-01T00:00:00Z'),
    readerReads: 0,
    orgReads: 0,
    pinnedAt: null,
    visibility: 'all',
    readers: [],
    ...over
  }
}

const slugs = (map: { topics: MapTopic[]; shown: number }) => map.topics.slice(0, map.shown).map((t) => t.slug)

describe('the topic map', () => {
  it('lists each topic by name, description and fact count, with no fold line when all fit', () => {
    const map = renderTopicMap({
      topics: [
        topic('releases', { description: 'How and when releases go out', factCount: 12 }),
        topic('on-call', { description: null, factCount: 1 })
      ],
      reader: READER,
      audience: 'members'
    })
    expect(map.text).toBe('- on-call (1 fact)\n- releases: How and when releases go out (12 facts)')
    expect(map).toMatchObject({ withheld: false, shown: 2, bytes: Buffer.byteLength(map.text) })
  })

  it("orders by the reader's reads, then the organization's, then the most recent change", () => {
    const map = renderTopicMap({
      topics: [
        topic('old-unread', { changedAt: new Date('2026-10-01T00:00:00Z') }),
        topic('new-unread', { changedAt: new Date('2026-12-18T00:00:00Z') }),
        topic('org-favourite', { orgReads: 90 }),
        topic('org-second', { orgReads: 40 }),
        topic('mine-a-little', { readerReads: 2, orgReads: 2 }),
        topic('mine-a-lot', { readerReads: 9, orgReads: 9 })
      ],
      reader: READER,
      audience: 'members'
    })
    expect(slugs(map)).toEqual([
      'mine-a-lot',
      'mine-a-little',
      'org-favourite',
      'org-second',
      'new-unread',
      'old-unread'
    ])
  })

  it('cuts whole lines where the budget runs out and folds the rest into one closing line', () => {
    const topics = Array.from({ length: 200 }, (_, i) =>
      topic(`topic-${String(i).padStart(3, '0')}`, {
        orgReads: 200 - i,
        description: `团队的约定 ${i} — how the team works`
      })
    )
    const map = renderTopicMap({ topics, reader: READER, audience: 'members' })

    expect(map.bytes).toBeLessThanOrEqual(TOPIC_MAP_BUDGET_BYTES)
    expect(map.bytes).toBe(Buffer.byteLength(map.text))
    expect(map.shown).toBeGreaterThan(0)
    expect(map.shown).toBeLessThan(200)
    const lines = map.text.split('\n')
    expect(lines).toHaveLength(map.shown + 1)
    // Every line before the last is one topic's whole line, in order; none is cut mid-line.
    expect(lines.slice(0, -1)).toEqual(map.topics.slice(0, map.shown).map(topicMapLine))
    expect(lines[lines.length - 1]).toBe(topicMapFoldLine(200 - map.shown))
    expect(lines[lines.length - 1]).toBe(`and ${200 - map.shown} more topics; use \`findKnowledge\``)
    // One more line would not have fitted.
    const next = [...lines.slice(0, -1), topicMapLine(map.topics[map.shown]!), topicMapFoldLine(199 - map.shown)]
    expect(Buffer.byteLength(next.join('\n'))).toBeGreaterThan(TOPIC_MAP_BUDGET_BYTES)
  })

  it('ends at the first line that does not fit instead of skipping to a shorter one', () => {
    const map = renderTopicMap({
      topics: [
        topic('first', { orgReads: 3, description: 'short' }),
        topic('second', { orgReads: 2, description: 'x'.repeat(300) }),
        topic('third', { orgReads: 1, description: 'short' })
      ],
      reader: READER,
      audience: 'members',
      budgetBytes: 120
    })
    expect(slugs(map)).toEqual(['first'])
    expect(map.text).toBe('- first: short (3 facts)\nand 2 more topics; use `findKnowledge`')
    expect(map.topics.map((t) => t.slug)).toEqual(['first', 'second', 'third'])
  })

  it('says one more topic in the singular and gives no text when the reader reads no topic', () => {
    expect(topicMapFoldLine(1)).toBe('and 1 more topic; use `findKnowledge`')
    expect(renderTopicMap({ topics: [], reader: READER, audience: 'members' })).toMatchObject({
      withheld: false,
      text: '',
      shown: 0
    })
  })

  it('differs by reader, so the cut is computed for a named reader only', () => {
    const topics = [topic('a', { orgReads: 5 }), topic('b', { orgReads: 1 })]
    const mine = topics.map((t) => (t.slug === 'b' ? { ...t, readerReads: 4 } : t))
    const budgetBytes = 90
    expect(slugs(renderTopicMap({ topics, reader: READER, audience: 'members', budgetBytes }))).toEqual(['a'])
    expect(slugs(renderTopicMap({ topics: mine, reader: READER, audience: 'members', budgetBytes }))).toEqual(['b'])
  })
})

describe('who the map is rendered for', () => {
  const topics = [
    topic('everyone'),
    topic('chosen-readers', { visibility: 'selected', readers: [AGENT] }),
    topic('other-readers', { visibility: 'selected', readers: [OTHER] })
  ]

  it("applies each page's visibility", () => {
    const map = renderTopicMap({ topics, reader: READER, audience: 'members' })
    expect(map.topics.map((t) => t.slug)).toEqual(['chosen-readers', 'everyone'])
    expect(map.text).not.toContain('other-readers')
  })

  it('gives a reader narrowed to chosen entries only the pages it chose, and the ones that name it', () => {
    const narrowed = { agentId: AGENT, entryIds: ['id-something-else'] }
    expect(renderTopicMap({ topics, reader: narrowed, audience: 'members' }).topics.map((t) => t.slug)).toEqual([
      'chosen-readers'
    ])
    const chose = { agentId: AGENT, entryIds: ['id-everyone'] }
    expect(renderTopicMap({ topics, reader: chose, audience: 'members' }).topics.map((t) => t.slug)).toEqual([
      'chosen-readers',
      'everyone'
    ])
    const none = { agentId: OTHER, entryIds: [] }
    expect(renderTopicMap({ topics: [topic('everyone')], reader: none, audience: 'members' })).toMatchObject({
      text: '',
      topics: []
    })
  })

  it('withholds the map in a conversation with people from outside', () => {
    expect(renderTopicMap({ topics, reader: READER, audience: 'outsiders' })).toEqual({
      withheld: true,
      text: '',
      bytes: 0,
      budgetBytes: TOPIC_MAP_BUDGET_BYTES,
      topics: [],
      shown: 0
    })
  })

  it('withholds the map when the audience is unknown', () => {
    expect(renderTopicMap({ topics, reader: READER, audience: 'unknown' })).toMatchObject({
      withheld: true,
      text: '',
      topics: []
    })
  })
})

describe('who reads a Handbook page', () => {
  const page = (kind: 'organization' | 'channels' | 'people' | 'topic') => ({
    id: `id-${kind}`,
    kind,
    visibility: 'all' as const,
    readers: []
  })

  it('withholds topic pages and People wherever people from outside may be present', () => {
    for (const audience of ['outsiders', 'unknown'] as const) {
      expect(handbookPageReadable(page('topic'), READER, audience)).toBe(false)
      expect(handbookPageReadable(page('people'), READER, audience)).toBe(false)
      expect(handbookPageReadable(page('organization'), READER, audience)).toBe(true)
      expect(handbookPageReadable(page('channels'), READER, audience)).toBe(true)
    }
    expect(handbookPageReadable(page('topic'), READER, 'members')).toBe(true)
    expect(handbookPageReadable(page('people'), READER, 'members')).toBe(true)
  })

  it("applies the page's readers and the agent's own scope to every kind", () => {
    const people = { ...page('people'), visibility: 'selected' as const, readers: [OTHER] }
    expect(handbookPageReadable(people, READER, 'members')).toBe(false)
    expect(handbookPageReadable(people, { agentId: OTHER }, 'members')).toBe(true)
    expect(handbookPageReadable(page('organization'), { agentId: AGENT, entryIds: [] }, 'members')).toBe(false)
  })
})

describe('a pinned topic (§9.2)', () => {
  const pinned = (day: number) => ({ pinnedAt: new Date(Date.UTC(2026, 11, day)) })
  const wide = (slug: string, over: Partial<MapTopic> = {}) => topic(slug, { description: 'x'.repeat(180), ...over })

  it('stands above every topic that is not pinned, whatever is read most, in the order the pins were made', () => {
    const map = renderTopicMap({
      topics: [
        topic('read-a-lot', { readerReads: 50 }),
        topic('pinned-later', pinned(18)),
        topic('pinned-first', { ...pinned(2), readerReads: 0 }),
        topic('unread')
      ],
      reader: READER,
      audience: 'members'
    })
    expect(slugs(map)).toEqual(['pinned-first', 'pinned-later', 'read-a-lot', 'unread'])
  })

  it('keeps its line when the budget cuts the map, and only topics that are not pinned are folded', () => {
    const topics = [
      ...Array.from({ length: 30 }, (_, i) => wide(`popular-${String(i).padStart(2, '0')}`, { readerReads: 100 - i })),
      wide('rarely-needed', pinned(5))
    ]
    const map = renderTopicMap({ topics, reader: READER, audience: 'members' })
    expect(map.shown).toBeLessThan(topics.length)
    expect(map.bytes).toBeLessThanOrEqual(TOPIC_MAP_BUDGET_BYTES)
    expect(slugs(map)[0]).toBe('rarely-needed')
    expect(map.text.split('\n')[0]).toBe(topicMapLine(topics[30]!))
    expect(map.text.endsWith(topicMapFoldLine(topics.length - map.shown))).toBe(true)
  })

  it('is not given to a reader who does not read the page', () => {
    const map = renderTopicMap({
      topics: [topic('secret', { ...pinned(1), visibility: 'selected', readers: [OTHER] }), topic('open')],
      reader: READER,
      audience: 'members'
    })
    expect(slugs(map)).toEqual(['open'])
    expect(map.text).not.toContain('secret')
  })

  it('holds the earliest pins when the pins alone do not fit: whole lines inside the budget, the later pins folded with the rest', () => {
    const topics = [
      ...Array.from({ length: 30 }, (_, i) => wide(`pin-${String(i).padStart(2, '0')}`, pinned(i + 1))),
      topic('most-read', { readerReads: 999 })
    ]
    const map = renderTopicMap({ topics, reader: READER, audience: 'members' })
    expect(map.bytes).toBeLessThanOrEqual(TOPIC_MAP_BUDGET_BYTES)
    expect(map.shown).toBeGreaterThan(0)
    expect(map.shown).toBeLessThan(30)
    expect(slugs(map)).toEqual(topics.slice(0, map.shown).map((t) => t.slug))
    // A topic nobody pinned never takes the place of a pin that did not fit.
    expect(map.text).not.toContain('most-read')
    expect(map.text.endsWith(topicMapFoldLine(topics.length - map.shown))).toBe(true)
    expect(map.topics.slice(map.shown).some((t) => t.pinnedAt !== null)).toBe(true)
    for (const line of map.text.split('\n').slice(0, -1)) expect(line.endsWith('(3 facts)')).toBe(true)
  })

  it('says whether a set of pins fits the budget beside the fold line for every other topic', () => {
    const few = [wide('a', pinned(1)), wide('b', pinned(2)), topic('c')]
    expect(pinnedTopicsFit(few)).toBe(true)
    const many = [...Array.from({ length: 30 }, (_, i) => wide(`pin-${i}`, pinned(i + 1))), topic('rest')]
    expect(pinnedTopicsFit(many)).toBe(false)
    expect(pinnedTopicsFit(many, 64 * 1024)).toBe(true)
    expect(pinnedTopicsFit([])).toBe(true)
  })
})
