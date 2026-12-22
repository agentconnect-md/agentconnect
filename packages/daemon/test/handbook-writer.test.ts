// The daemon's Handbook writes (organization-handbook.md §8): a batch held across an outage, per-item results, the pool, and outcomes by a persisted cursor.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  HandbookObservationItem,
  HandbookObserveOk,
  HandbookObserveReq,
  HandbookOutcomesOk,
  HandbookPoolOk
} from '@agentconnect.md/protocol'
import { HANDBOOK_LEARNING_RECHECK_MS, HandbookLearning } from '../src/handbook/learning.js'
import { HandbookWriter, describeResults, renderOutcomeNote, type HandbookWirePort } from '../src/handbook/writer.js'
import { messageReference } from '../src/messages/provenance.js'
import {
  HANDBOOK_LEDGER_SCHEMA,
  HANDBOOK_OUTBOX_MAX_AGE_MS,
  HANDBOOK_OUTBOX_MAX_BATCHES
} from '../src/store/handbook-ledger.js'
import type { LocalStore } from '../src/store/local-store.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { openTestStore } from './store-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const OTHER = '00000000-0000-4000-8000-0000000000a2'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const REF = messageReference({ platform: 'slack', channel: 'C1', messageId: '100.1' })

const observe = (key: string, text = 'Production releases are cut on Tuesdays'): HandbookObservationItem => ({
  kind: 'observe',
  key,
  text,
  topic: 'release-train',
  source: '#release-train',
  evidence: [{ sessionId: 'ses-1', messageRef: REF, class: 'witness' }]
})

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

async function setup() {
  store = await openTestStore()
  let now = Date.UTC(2026, 11, 20)
  let next = 0
  const wire = {
    available: vi.fn(() => true),
    observe: vi.fn(async (req: HandbookObserveReq): Promise<HandbookObserveOk> => ({
      learning: true,
      items: req.items.map((item, i) => ({ key: item.key, outcome: 'pending', observationId: id(100 + i), counted: 1 }))
    })),
    pool: vi.fn(async (_req: Parameters<HandbookWirePort['pool']>[0]): Promise<HandbookPoolOk> => ({
      learning: true,
      observations: []
    })),
    outcomes: vi.fn(async (_req: Parameters<HandbookWirePort['outcomes']>[0]): Promise<HandbookOutcomesOk> => ({
      items: [],
      cursor: null,
      more: false
    }))
  } satisfies HandbookWirePort
  const log = { info: vi.fn(), warn: vi.fn() }
  const writer = new HandbookWriter({
    wire,
    ledger: store.handbook,
    learning: new HandbookLearning({ ask: async () => undefined, now: () => now }),
    now: () => now,
    newId: () => `batch-${(next += 1)}`,
    log
  })
  return { writer, wire, log, ledger: store.handbook, advance: (ms: number) => (now += ms), at: () => now }
}

const outage = () => Object.assign(new Error('socket closed'), { code: 'INTERNAL' })
const refusal = () => Object.assign(new Error('agent is not placed here'), { code: 'SCOPE_DENIED' })

describe('a Dream batch', () => {
  it('is sent with no turn and released once the Control Plane answers', async () => {
    const { writer, wire, ledger, at } = await setup()
    const outcome = await writer.submit(AGENT, [observe('o1'), observe('o2', 'Freezes start on Thursdays')])
    expect(wire.observe).toHaveBeenCalledWith({
      agentId: AGENT,
      items: [observe('o1'), observe('o2', 'Freezes start on Thursdays')]
    })
    expect(outcome).toMatchObject({ sent: true, learning: true })
    expect(await ledger.held([AGENT], at())).toEqual([])
  })

  it('sends nothing for an empty batch', async () => {
    const { writer, wire } = await setup()
    expect(await writer.submit(AGENT, [])).toEqual({ sent: true, learning: true, results: [] })
    expect(wire.observe).not.toHaveBeenCalled()
  })

  it('is held across an outage and sent by the next flush, oldest first', async () => {
    const { writer, wire, ledger, at, advance } = await setup()
    wire.observe.mockRejectedValueOnce(outage())
    expect(await writer.submit(AGENT, [observe('o1')])).toEqual({ sent: false, held: true, reason: 'INTERNAL' })
    advance(1000)
    wire.available.mockReturnValueOnce(false)
    expect(await writer.submit(AGENT, [observe('o1', 'Freezes start on Thursdays')])).toMatchObject({ held: true })
    expect((await ledger.held([AGENT], at())).map((batch) => batch.batchId)).toEqual(['batch-1', 'batch-2'])

    wire.observe.mockClear()
    await writer.flush([AGENT])
    expect(wire.observe.mock.calls.map(([req]) => req.items[0]?.kind === 'observe' && req.items[0].text)).toEqual([
      'Production releases are cut on Tuesdays',
      'Freezes start on Thursdays'
    ])
    expect(await ledger.held([AGENT], at())).toEqual([])
  })

  it('stays held, and blocks the batches behind it, while the outage lasts', async () => {
    const { writer, wire, ledger, at } = await setup()
    wire.available.mockReturnValue(false)
    await writer.submit(AGENT, [observe('o1')])
    await writer.submit(AGENT, [observe('o1', 'Freezes start on Thursdays')])
    wire.available.mockReturnValue(true)
    wire.observe.mockRejectedValue(outage())
    await writer.flush([AGENT])
    expect(wire.observe).toHaveBeenCalledTimes(1)
    expect(await ledger.held([AGENT], at())).toHaveLength(2)
  })

  it('is dropped, not retried, when the Control Plane refuses the frame itself', async () => {
    const { writer, wire, ledger, at, log } = await setup()
    wire.observe.mockRejectedValueOnce(refusal())
    expect(await writer.submit(AGENT, [observe('o1')])).toEqual({ sent: false, held: false, reason: 'SCOPE_DENIED' })
    expect(await ledger.held([AGENT], at())).toEqual([])
    expect(log.warn.mock.calls.flat().join(' ')).not.toContain('Tuesdays')
  })

  it('is released when learning is off, and the log says nothing was taken', async () => {
    const { writer, wire, ledger, at, log } = await setup()
    wire.observe.mockResolvedValueOnce({
      learning: false,
      items: [{ key: 'o1', outcome: 'refused', reason: 'learning_off', counted: 0 }]
    })
    expect(await writer.submit(AGENT, [observe('o1')])).toMatchObject({ sent: true, learning: false })
    expect(await ledger.held([AGENT], at())).toEqual([])
    expect(await ledger.untold(AGENT)).toEqual([])
    expect(log.info.mock.calls.flat().join(' ')).toContain('learning off')
  })

  it('is forgotten after a week and capped per agent', async () => {
    const { writer, wire, ledger, at, advance } = await setup()
    wire.available.mockReturnValue(false)
    for (let i = 0; i < HANDBOOK_OUTBOX_MAX_BATCHES + 2; i += 1) {
      await writer.submit(AGENT, [observe('o1', `Statement ${i}`)])
      advance(1)
    }
    await writer.submit(OTHER, [observe('o1')])
    const held = await ledger.held([AGENT], at())
    expect(held).toHaveLength(HANDBOOK_OUTBOX_MAX_BATCHES)
    expect(held[0]?.items[0]).toMatchObject({ text: 'Statement 2' })
    expect(await ledger.held([OTHER], at())).toHaveLength(1)
    advance(HANDBOOK_OUTBOX_MAX_AGE_MS + 1)
    expect(await ledger.held([AGENT, OTHER], at())).toEqual([])
  })

  it('records each new observation’s status from its own result, and nothing for a refused or a confirming item', async () => {
    const { writer, wire, ledger } = await setup()
    wire.observe.mockResolvedValueOnce({
      learning: true,
      items: [
        { key: 'o1', outcome: 'effective', observationId: id(1), factId: id(9), counted: 1 },
        { key: 'o2', outcome: 'refused', reason: 'topic_not_readable', counted: 0 },
        { key: 'o3', outcome: 'recorded', observationId: id(3), counted: 1 }
      ]
    })
    await writer.submit(AGENT, [
      observe('o1'),
      observe('o2', 'Freezes start on Thursdays'),
      { kind: 'confirm', key: 'o3', observationId: id(3), evidence: observe('x').evidence }
    ])
    expect(await ledger.untold(AGENT)).toEqual([
      { observationId: id(1), topic: 'release-train', status: 'effective', factId: id(9) }
    ])
  })
})

describe('a turn’s statement', () => {
  it('is sent with its turn, never held, and fails as the wire fails', async () => {
    const { writer, wire, ledger, at } = await setup()
    const turn = { sessionId: 'ses-1', starter: 'person' as const, place: 'members' as const, messageRef: REF }
    const item = { ...observe('s1'), evidence: [] }
    wire.observe.mockResolvedValueOnce({
      learning: true,
      items: [{ key: 's1', outcome: 'effective', observationId: id(1), factId: id(2), counted: 1 }]
    })
    expect(await writer.state(AGENT, turn, item)).toEqual({
      learning: true,
      result: { key: 's1', outcome: 'effective', observationId: id(1), factId: id(2), counted: 1 }
    })
    expect(wire.observe).toHaveBeenCalledWith({ agentId: AGENT, turn, items: [item] })
    wire.observe.mockRejectedValueOnce(outage())
    await expect(writer.state(AGENT, turn, item)).rejects.toThrow('socket closed')
    expect(await ledger.held([AGENT], at())).toEqual([])
  })
})

describe('while the organization has learning off', () => {
  const off: HandbookObserveOk = {
    learning: false,
    items: [{ key: 's1', outcome: 'refused', reason: 'learning_off', counted: 0 }]
  }
  const turn = { sessionId: 'ses-1', starter: 'person', place: 'members', messageRef: REF } as const
  const statement = { ...observe('s1'), evidence: [] }

  it('a turn’s statement is not sent again until the recheck window passes', async () => {
    const { writer, wire, advance } = await setup()
    wire.observe.mockResolvedValueOnce(off)
    expect(await writer.state(AGENT, turn, statement)).toMatchObject({ learning: false })
    expect(await writer.state(AGENT, turn, statement)).toEqual({ learning: false, result: undefined })
    expect(wire.observe).toHaveBeenCalledTimes(1)
    // Another agent's organization is its own question.
    expect(await writer.state(OTHER, turn, statement)).toMatchObject({ learning: true })
    advance(HANDBOOK_LEARNING_RECHECK_MS + 1)
    expect(await writer.state(AGENT, turn, statement)).toMatchObject({ learning: true })
    expect(wire.observe).toHaveBeenCalledTimes(3)
  })

  it('a later reply that says learning is on lifts the stop at once', async () => {
    const { writer, wire } = await setup()
    wire.observe.mockResolvedValueOnce(off)
    await writer.state(AGENT, turn, statement)
    expect(await writer.pool(AGENT)).toEqual([])
    expect(await writer.state(AGENT, turn, statement)).toMatchObject({ learning: true })
    // And a pool that says off stops a statement as an observe reply does.
    wire.pool.mockResolvedValueOnce({ learning: false, observations: [] })
    expect(await writer.pool(AGENT)).toBeUndefined()
    wire.observe.mockClear()
    expect(await writer.state(AGENT, turn, statement)).toEqual({ learning: false, result: undefined })
    expect(wire.observe).not.toHaveBeenCalled()
  })
})

describe('the pool', () => {
  it('is asked for whole, and is no pool while learning is off or the Control Plane cannot say', async () => {
    const { writer, wire } = await setup()
    expect(await writer.pool(AGENT)).toEqual([])
    expect(wire.pool).toHaveBeenCalledWith({ agentId: AGENT, limit: 100 })
    wire.pool.mockResolvedValueOnce({ learning: false, observations: [] })
    expect(await writer.pool(AGENT)).toBeUndefined()
    wire.pool.mockRejectedValueOnce(outage())
    expect(await writer.pool(AGENT)).toBeUndefined()
    wire.available.mockReturnValueOnce(false)
    expect(await writer.pool(AGENT)).toBeUndefined()
  })
})

describe('outcomes', () => {
  const page = (items: HandbookOutcomesOk['items'], cursor: string | null, more = false) => ({ items, cursor, more })

  it('are read from the cursor the daemon holds, page after page, and the cursor survives', async () => {
    const { writer, wire, ledger } = await setup()
    wire.outcomes
      .mockResolvedValueOnce(
        page([{ observationId: id(1), factId: null, topic: 'release-train', status: 'pending' }], 'c1', true)
      )
      .mockResolvedValueOnce(
        page([{ observationId: id(1), factId: id(9), topic: 'release-train', status: 'effective' }], 'c2')
      )
    await writer.pullOutcomes(AGENT)
    expect(wire.outcomes.mock.calls.map(([req]) => req)).toEqual([
      { agentId: AGENT, limit: 200 },
      { agentId: AGENT, cursor: 'c1', limit: 200 }
    ])
    expect(await ledger.cursor(AGENT)).toBe('c2')
    expect(await ledger.untold(AGENT)).toEqual([
      { observationId: id(1), topic: 'release-train', status: 'effective', factId: id(9) }
    ])

    wire.outcomes.mockClear()
    wire.outcomes.mockResolvedValueOnce(page([], 'c2'))
    await writer.pullOutcomes(AGENT)
    expect(wire.outcomes).toHaveBeenCalledWith({ agentId: AGENT, cursor: 'c2', limit: 200 })
    expect(await ledger.cursor(OTHER)).toBeUndefined()
  })

  it('keep the cursor when a read fails, and stop on a page that moves it nowhere', async () => {
    const { writer, wire, ledger, log } = await setup()
    wire.outcomes.mockResolvedValueOnce(page([], 'c1', true)).mockRejectedValueOnce(outage())
    await writer.pullOutcomes(AGENT)
    expect(await ledger.cursor(AGENT)).toBe('c1')
    expect(log.warn).toHaveBeenCalledTimes(1)
    wire.outcomes.mockClear()
    wire.outcomes.mockResolvedValue(page([], 'c1', true))
    await writer.pullOutcomes(AGENT)
    expect(wire.outcomes).toHaveBeenCalledTimes(1)
  })

  it('are told to one completed memory pass, and again only when the status changes', async () => {
    const { writer, wire, ledger } = await setup()
    const row = (status: 'pending' | 'effective' | 'retired') => ({
      observationId: id(1),
      factId: status === 'pending' ? null : id(9),
      topic: 'release-train',
      status
    })
    wire.outcomes.mockResolvedValueOnce(page([row('effective')], 'c1'))
    await writer.pullOutcomes(AGENT)
    const told = await ledger.untold(AGENT)
    await ledger.markTold(AGENT, told)
    expect(await ledger.untold(AGENT)).toEqual([])

    // The same status again changes nothing; a new one is told again.
    wire.outcomes.mockResolvedValueOnce(page([row('effective')], 'c2'))
    await writer.pullOutcomes(AGENT)
    expect(await ledger.untold(AGENT)).toEqual([])
    wire.outcomes.mockResolvedValueOnce(page([row('retired')], 'c3'))
    await writer.pullOutcomes(AGENT)
    expect((await ledger.untold(AGENT)).map((outcome) => outcome.status)).toEqual(['retired'])

    // A status that changed after it was read stays untold.
    const read = await ledger.untold(AGENT)
    wire.outcomes.mockResolvedValueOnce(page([row('effective')], 'c4'))
    await writer.pullOutcomes(AGENT)
    await ledger.markTold(AGENT, read)
    expect((await ledger.untold(AGENT)).map((outcome) => outcome.status)).toEqual(['effective'])
  })

  it('leave nothing behind for an agent that is gone', async () => {
    const { writer, wire, ledger, at } = await setup()
    wire.outcomes.mockResolvedValueOnce(
      page([{ observationId: id(1), factId: null, topic: 'release-train', status: 'pending' }], 'c1')
    )
    await writer.pullOutcomes(AGENT)
    wire.available.mockReturnValue(false)
    await writer.submit(AGENT, [observe('o1')])
    await ledger.deleteForAgent(AGENT)
    expect(await ledger.untold(AGENT)).toEqual([])
    expect(await ledger.cursor(AGENT)).toBeUndefined()
    expect(await ledger.held([AGENT], at())).toEqual([])
  })
})

describe('the ledger’s schema', () => {
  it('lists every camelCase column in canonicalColumns', () => {
    const names = new Set([...HANDBOOK_LEDGER_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...names].filter((name) => !canonical.has(name))).toEqual([])
  })
})

describe('what a model and a log are given', () => {
  it('the outcome note is topics and statuses by count, never a sentence or an id', () => {
    const note = renderOutcomeNote([
      { observationId: id(1), topic: 'release-train', status: 'effective', factId: id(9) },
      { observationId: id(2), topic: 'release-train', status: 'effective', factId: id(8) },
      { observationId: id(3), topic: 'release-train', status: 'expired', factId: null },
      { observationId: id(4), topic: 'on-call', status: 'retired', factId: id(7) },
      { observationId: id(5), topic: 'on-call', status: 'pending', factId: null },
      { observationId: id(6), topic: 'on-call', status: 'disputed', factId: id(6) },
      { observationId: id(7), topic: 'two\nlines', status: 'pending', factId: null }
    ])
    expect(note).toBe(
      [
        '- release-train: 2 took effect, 1 expired',
        '- on-call: 1 disputed, 1 refuted, 1 held',
        '- (unnamed): 1 held'
      ].join('\n')
    )
    expect(renderOutcomeNote([])).toBeUndefined()
  })

  it('a result line counts outcomes and reasons', () => {
    expect(
      describeResults([
        { key: 'o1', outcome: 'effective', counted: 1 },
        { key: 'o2', outcome: 'pending', reason: 'needs_evidence', counted: 1 },
        { key: 'o3', outcome: 'pending', reason: 'needs_evidence', counted: 1 },
        { key: 'o4', outcome: 'refused', reason: 'no_witness', counted: 0 }
      ])
    ).toBe('effective 1, pending (needs_evidence) 2, refused (no_witness) 1')
  })
})
