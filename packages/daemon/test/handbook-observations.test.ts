// What the daemon lets leave for the Handbook (organization-handbook.md §6.2): limits, masking and the witness check on every cited message.
import { describe, expect, it, vi } from 'vitest'
import {
  HANDBOOK_EVIDENCE_MAX_PER_ITEM,
  HANDBOOK_OBSERVATION_MAX_BYTES,
  HANDBOOK_OBSERVE_MAX_ITEMS,
  HandbookObserveReq
} from '@agentconnect.md/protocol'
import {
  checkObservations,
  describeChecked,
  parseObservationReply,
  placeSource,
  type ObservationCheckContext
} from '../src/handbook/observations.js'
import { messageReference } from '../src/messages/provenance.js'
import type { WitnessVerdict } from '../src/messages/witness-verifier.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const FACT = '00000000-0000-4000-8000-0000000000f1'
const POOLED = '00000000-0000-4000-8000-0000000000c1'
const ref = (n: number) => messageReference({ platform: 'slack', channel: 'C1', messageId: `100.${n}` })
const WITNESS = ref(1)
const SECOND = ref(2)
const PRIVATE = ref(3)
const AGENT_POST = ref(4)
const UNSHOWN = ref(99)

const verdicts: Record<string, Partial<WitnessVerdict>> = {
  [WITNESS]: { witness: true, supports: 'witness', authorClass: 'person', audience: 'members' },
  [SECOND]: { witness: true, supports: 'witness', authorClass: 'person', audience: 'members' },
  [PRIVATE]: { witness: false, supports: 'private-share', authorClass: 'person', audience: 'unconfirmed' },
  [AGENT_POST]: { witness: false, refusal: 'author', authorClass: 'agent' }
}

function context(over: Partial<ObservationCheckContext> = {}) {
  const verify = vi.fn(async (citation: { sessionId: string; ref: string }): Promise<WitnessVerdict> => {
    const held = verdicts[citation.ref]
    if (!held) return { witness: false, refusal: 'unknown-message', authorClass: 'unknown' }
    return { authorClass: 'unknown', witness: false, ...held, sessionId: citation.sessionId, reference: citation.ref }
  })
  const ctx: ObservationCheckContext = {
    agentId: AGENT,
    citations: new Map([
      [WITNESS, ['ses-1']],
      [SECOND, ['ses-2']],
      [PRIVATE, ['ses-3']],
      [AGENT_POST, ['ses-1']]
    ]),
    poolIds: new Set([POOLED]),
    verify,
    mask: (text) => text.replace(/sk-[A-Za-z0-9]{16,}/g, '[credential:redacted]'),
    sourceOf: async (sessionId) => (sessionId === 'ses-1' ? '#release-train' : undefined),
    today: '2026-12-20',
    ...over
  }
  return { ctx, verify }
}

const observe = (over: Record<string, unknown> = {}) => ({
  kind: 'observe',
  text: 'Production releases are cut on Tuesdays',
  topic: 'release-train',
  evidence: [WITNESS],
  ...over
})

describe('a Handbook pass reply', () => {
  it('is read from bare JSON, a fenced block, or prose around one object', () => {
    const reply = { observations: [] }
    expect(parseObservationReply(JSON.stringify(reply))).toEqual(reply)
    expect(parseObservationReply('```json\n{"observations":[]}\n```')).toEqual(reply)
    expect(parseObservationReply('Here it is: {"observations":[]} Done.')).toEqual(reply)
    expect(parseObservationReply('nothing to report')).toBeUndefined()
  })

  it('keeps nothing when it carries no list', async () => {
    const { ctx, verify } = context()
    expect((await checkObservations({ observations: 'none' }, ctx)).items).toEqual([])
    expect((await checkObservations(undefined, ctx)).items).toEqual([])
    expect(verify).not.toHaveBeenCalled()
  })
})

describe('an observe item', () => {
  it('is kept with the witness the daemon proved and the source of that witness’s place', async () => {
    const { ctx } = context()
    const checked = await checkObservations({ observations: [observe({ source: 'made up', date: '2026-12-10' })] }, ctx)
    expect(checked.items).toEqual([
      {
        kind: 'observe',
        key: 'o1',
        text: 'Production releases are cut on Tuesdays',
        topic: 'release-train',
        source: '#release-train',
        date: '2026-12-10',
        evidence: [{ sessionId: 'ses-1', messageRef: WITNESS, class: 'witness' }]
      }
    ])
    expect(HandbookObserveReq.safeParse({ agentId: AGENT, items: checked.items }).success).toBe(true)
  })

  it('falls back to its own source only where the place has no name, and is dropped without either', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      {
        observations: [
          observe({ evidence: [SECOND], source: 'docs/releases.md' }),
          observe({ text: 'Freezes start on Thursdays', evidence: [SECOND] }),
          observe({ text: 'Hotfixes skip the freeze', evidence: [SECOND], source: 'a (bad) source' })
        ]
      },
      ctx
    )
    expect(checked.items.map((item) => (item.kind === 'observe' ? item.source : ''))).toEqual(['docs/releases.md'])
    expect(checked.dropped['no-source']).toBe(2)
  })

  it('is dropped and counted, never sent, when every cited message is refused', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      { observations: [observe({ evidence: [AGENT_POST, PRIVATE, UNSHOWN, 'not-a-reference'] })] },
      ctx
    )
    expect(checked.items).toEqual([])
    expect(checked.dropped.unevidenced).toBe(1)
    expect(checked.refusedEvidence).toEqual({ author: 1, 'private-share': 1, 'not-shown': 1 })
  })

  it('never asks about a reference no mined session showed', async () => {
    const { ctx, verify } = context()
    await checkObservations({ observations: [observe({ evidence: [UNSHOWN] })] }, ctx)
    expect(verify).not.toHaveBeenCalled()
  })

  it('counts a check that throws as a refusal', async () => {
    const { ctx } = context({
      verify: async () => {
        throw new Error('store closed')
      }
    })
    const checked = await checkObservations({ observations: [observe()] }, ctx)
    expect(checked.items).toEqual([])
    expect(checked.refusedEvidence).toEqual({ unverified: 1 })
  })

  it('keeps the witnesses among mixed evidence, at most the wire’s limit', async () => {
    const many = Array.from({ length: HANDBOOK_EVIDENCE_MAX_PER_ITEM + 3 }, (_, i) => ref(200 + i))
    const { ctx } = context({
      citations: new Map([[AGENT_POST, ['ses-1']], ...many.map((r): [string, string[]] => [r, ['ses-1']])]),
      verify: async (citation) => ({
        witness: citation.ref !== AGENT_POST,
        ...(citation.ref === AGENT_POST ? { refusal: 'author' as const } : { supports: 'witness' as const }),
        authorClass: 'person',
        sessionId: citation.sessionId,
        reference: citation.ref
      })
    })
    const [item] = (await checkObservations({ observations: [observe({ evidence: [AGENT_POST, ...many] })] }, ctx))
      .items
    expect(item?.evidence).toHaveLength(HANDBOOK_EVIDENCE_MAX_PER_ITEM)
    expect(item?.evidence.every((piece) => piece.class === 'witness' && piece.messageRef !== AGENT_POST)).toBe(true)
  })

  it('is dropped past the byte limit, counted in bytes and not characters', async () => {
    const { ctx } = context()
    const fits = 'é'.repeat(HANDBOOK_OBSERVATION_MAX_BYTES / 2)
    const checked = await checkObservations(
      { observations: [observe({ text: fits }), observe({ text: `${fits}x` }), observe({ text: 'two\nlines' })] },
      ctx
    )
    expect(checked.items).toHaveLength(1)
    expect(checked.dropped.oversize).toBe(1)
    expect(checked.dropped.malformed).toBe(1)
  })

  it('is dropped when its topic’s name holds a secret, which no page can be named by', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      { observations: [observe({ topic: `deploy-${'sk-'}${'a1'.repeat(10)}` }), observe()] },
      ctx
    )
    expect(checked.items.map((item) => ('topic' in item ? item.topic : undefined))).toEqual(['release-train'])
    expect(checked.dropped).toMatchObject({ malformed: 1 })
  })

  it('has secrets masked out of every text that leaves', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      {
        observations: [
          observe({
            text: 'The deploy key is sk-abcdefghijklmnop1234',
            topic: 'deploys',
            topicDescription: 'How deploys run, key sk-abcdefghijklmnop1234'
          })
        ]
      },
      ctx
    )
    expect(JSON.stringify(checked.items)).not.toContain('sk-abcdefghijklmnop1234')
    expect(checked.items[0]).toMatchObject({
      text: 'The deploy key is [credential:redacted]',
      topicDescription: 'How deploys run, key [credential:redacted]'
    })
    expect(checked.masked).toBe(2)
  })

  it('proposes a new topic only under a name a new page may take', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      {
        observations: [
          observe({ topic: 'on-call', topicDescription: 'Who is on call and how to reach them' }),
          observe({ text: 'Pages go to the primary first', topic: 'On call!', topicDescription: 'Who is on call' }),
          observe({ text: 'An existing page keeps its name', topic: 'On call!' }),
          observe({ text: 'A long description', topic: 'paging', topicDescription: 'd'.repeat(201) })
        ]
      },
      ctx
    )
    expect(checked.items.map((item) => (item.kind === 'observe' ? item.topic : ''))).toEqual(['on-call', 'On call!'])
    expect(checked.dropped).toMatchObject({ malformed: 1, oversize: 1 })
  })

  it('leaves out a date after today and a `replaces` that is no id', async () => {
    const { ctx } = context()
    const [item] = (
      await checkObservations({ observations: [observe({ date: '2027-01-01', replaces: 'the Tuesday line' })] }, ctx)
    ).items
    expect(item).not.toHaveProperty('date')
    expect(item).not.toHaveProperty('replaces')
  })
})

describe('a batch', () => {
  it('holds at most the wire’s item limit and drops a repeat', async () => {
    const { ctx } = context()
    const observations = [
      observe(),
      observe({ text: 'production releases are cut on tuesdays' }),
      ...Array.from({ length: HANDBOOK_OBSERVE_MAX_ITEMS + 2 }, (_, i) => observe({ text: `Statement number ${i}` }))
    ]
    const checked = await checkObservations({ observations }, ctx)
    expect(checked.items).toHaveLength(HANDBOOK_OBSERVE_MAX_ITEMS)
    expect(new Set(checked.items.map((item) => item.key)).size).toBe(HANDBOOK_OBSERVE_MAX_ITEMS)
    expect(checked.dropped).toMatchObject({ duplicate: 1, overflow: 3 })
    expect(HandbookObserveReq.safeParse({ agentId: AGENT, items: checked.items }).success).toBe(true)
  })

  it('checks one message once however many items cite it', async () => {
    const { ctx, verify } = context()
    await checkObservations({ observations: [observe(), observe({ text: 'Freezes start on Thursdays' })] }, ctx)
    expect(verify).toHaveBeenCalledTimes(1)
  })

  it('drops what is no item at all', async () => {
    const { ctx } = context()
    const checked = await checkObservations({ observations: ['text', { kind: 'publish' }, null, observe()] }, ctx)
    expect(checked.items).toHaveLength(1)
    expect(checked.dropped.malformed).toBe(3)
  })
})

describe('confirm and contradict', () => {
  it('confirm names a pool entry this pass was served, or a fact, and needs a witness', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      {
        observations: [
          { kind: 'confirm', observationId: POOLED, evidence: [WITNESS] },
          { kind: 'confirm', factId: FACT, evidence: [SECOND] },
          { kind: 'confirm', observationId: FACT, evidence: [WITNESS] },
          { kind: 'confirm', observationId: POOLED, factId: FACT, evidence: [WITNESS] },
          { kind: 'confirm', factId: '00000000-0000-4000-8000-0000000000f2', evidence: [PRIVATE] }
        ]
      },
      ctx
    )
    expect(checked.items).toEqual([
      {
        kind: 'confirm',
        key: 'o1',
        observationId: POOLED,
        evidence: [expect.objectContaining({ messageRef: WITNESS })]
      },
      { kind: 'confirm', key: 'o2', factId: FACT, evidence: [expect.objectContaining({ messageRef: SECOND })] }
    ])
    expect(checked.dropped).toMatchObject({ 'unknown-target': 1, malformed: 1, unevidenced: 1 })
  })

  it('contradict keeps its evidence when its correction cannot stand', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      {
        observations: [
          {
            kind: 'contradict',
            factId: FACT,
            evidence: [WITNESS],
            correction: { text: 'Releases are cut on Wednesdays' }
          },
          {
            kind: 'contradict',
            factId: '00000000-0000-4000-8000-0000000000f2',
            evidence: [WITNESS],
            correction: { text: 'x'.repeat(HANDBOOK_OBSERVATION_MAX_BYTES + 1) }
          },
          { kind: 'contradict', factId: 'the Tuesday line', evidence: [WITNESS] }
        ]
      },
      ctx
    )
    expect(checked.items).toEqual([
      {
        kind: 'contradict',
        key: 'o1',
        factId: FACT,
        evidence: [expect.objectContaining({ messageRef: WITNESS })],
        correction: { text: 'Releases are cut on Wednesdays', source: '#release-train' }
      },
      {
        kind: 'contradict',
        key: 'o2',
        factId: '00000000-0000-4000-8000-0000000000f2',
        evidence: [expect.objectContaining({ messageRef: WITNESS })]
      }
    ])
    expect(checked.dropped.malformed).toBe(1)
  })
})

describe('what a log says of a check', () => {
  it('is counts and reasons, never a sentence', async () => {
    const { ctx } = context()
    const checked = await checkObservations(
      { observations: [observe(), observe({ text: 'Agents said so', evidence: [AGENT_POST] })] },
      ctx
    )
    expect(describeChecked(checked)).toBe('1 kept; dropped: unevidenced 1; evidence refused: author 1')
  })
})

describe('a place as a source', () => {
  it('stands behind one `#`, and not at all when it has no source’s shape', () => {
    expect(placeSource('release-train')).toBe('#release-train')
    expect(placeSource('#release-train')).toBe('#release-train')
    expect(placeSource('  ')).toBeUndefined()
    expect(placeSource(undefined)).toBeUndefined()
    expect(placeSource('ops (private)')).toBeUndefined()
  })
})
