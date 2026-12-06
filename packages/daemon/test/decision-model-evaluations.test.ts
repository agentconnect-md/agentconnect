import { describe, expect, it, vi } from 'vitest'
import { DecisionModelEvaluationReader } from '../src/decisions/model-evaluations.js'
import type { LocalStore } from '../src/store/local-store.js'
import { STORE_RETENTION_RULES, StoreRetentionSweeper } from '../src/store/retention.js'
import { openTestStore } from './store-support.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const DECISION = '33333333-3333-4333-8333-333333333333'
const DAY = 24 * 3_600_000
const AT = 1_800_000_000_000
const sessionId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`
const question = { type: 'boolean' as const, instructions: 'Choose a model?', criteria: { true: 'Yes', false: 'No' } }

describe('model selection evaluation history', () => {
  it('moves the cursor past a page of unreadable summaries', async () => {
    const summary = JSON.stringify({
      at: new Date(AT).toISOString(),
      sessionId: sessionId(1),
      decisionId: DECISION,
      outcome: 'selected',
      reason: null,
      target: { runtime: 'test', model: 'chosen' },
      answer: null,
      requestedModel: null,
      actualModel: null,
      latencyMs: null,
      usage: null
    })
    const rows = [
      { seq: 4, summaryJson: '{}', detailJson: null, bodiesStrippedAt: null },
      { seq: 3, summaryJson: '{}', detailJson: null, bodiesStrippedAt: null },
      { seq: 2, summaryJson: summary, detailJson: null, bodiesStrippedAt: null },
      { seq: 1, summaryJson: summary, detailJson: null, bodiesStrippedAt: null }
    ]
    const store = {
      getSessionByOutwardId: async () => undefined,
      getDisplayNames: async () => new Map(),
      listDecisionModelEvaluations: async (
        _orgId: string,
        _agentId: string,
        before: number | undefined,
        limit: number
      ) => rows.filter((row) => row.seq < (before ?? Number.MAX_SAFE_INTEGER)).slice(0, limit)
    } as unknown as LocalStore
    const reader = new DecisionModelEvaluationReader({ store: () => store, servesAgent: () => true })
    const first = await reader.list('', { agentId: AGENT, limit: 2 })
    expect(first).toEqual({ items: [], nextCursor: 3 })
    const second = await reader.list('', { agentId: AGENT, cursor: first.nextCursor!, limit: 2 })
    expect(second.items.map((item) => item.seq)).toEqual([2, 1])
  })

  it('filters by Decision before paging an agent lane', async () => {
    const store = await openTestStore()
    const reader = new DecisionModelEvaluationReader({ store: () => store, servesAgent: () => true })
    const save = (i: number, decisionId: string) =>
      store.saveDecisionModelEvaluation(
        AGENT,
        sessionId(i),
        {
          at: new Date(AT).toISOString(),
          sessionId: sessionId(i),
          decisionId,
          outcome: 'selected',
          reason: null,
          target: { runtime: 'test', model: 'chosen' },
          answer: null,
          requestedModel: null,
          actualModel: null,
          latencyMs: null,
          usage: null
        },
        { selection: null, question: null, input: null, fullAnswer: null, rawRequest: null, rawResponse: null },
        AT
      )
    await save(1, DECISION)
    await save(2, OTHER)
    await save(3, DECISION)
    // A row reads as its session's title does: the stored title with a known mention named.
    await store.setDisplayName('U0KNOWN1', 'Dana Reyes', AT)
    const titles: Record<string, string> = { [sessionId(3)]: '<@U0KNOWN1> hi' }
    vi.spyOn(store, 'getSessionByOutwardId').mockImplementation(
      async (id: string) => (titles[id] ? { title: titles[id] } : undefined) as never
    )
    const page = await reader.list('', { agentId: AGENT, decisionId: DECISION, limit: 1 })
    expect(page.items.map((item) => item.sessionId)).toEqual([sessionId(3)])
    expect(page.items[0]!.title).toBe('@Dana Reyes hi')
    expect((await reader.get('', { agentId: AGENT, seq: page.items[0]!.seq })).evaluation?.title).toBe('@Dana Reyes hi')
    expect(page.nextCursor).toBe(page.items[0]!.seq)
    expect(
      (await reader.list('', { agentId: AGENT, decisionId: DECISION, cursor: page.nextCursor!, limit: 1 })).items.map(
        (item) => item.sessionId
      )
    ).toEqual([sessionId(1)])
    // A session the daemon no longer holds leaves its row untitled.
    expect((await reader.list('', { agentId: AGENT, decisionId: OTHER, limit: 20 })).items).toMatchObject([
      { sessionId: sessionId(2), title: null }
    ])
    await store.close()
  })

  it("names a title's mention as its own session's bot knows the person, when two bots know the same id", async () => {
    const store = await openTestStore()
    const reader = new DecisionModelEvaluationReader({ store: () => store, servesAgent: () => true })
    for (const i of [1, 2])
      await store.saveDecisionModelEvaluation(
        AGENT,
        sessionId(i),
        {
          at: new Date(AT).toISOString(),
          sessionId: sessionId(i),
          decisionId: DECISION,
          outcome: 'selected',
          reason: null,
          target: { runtime: 'test', model: 'chosen' },
          answer: null,
          requestedModel: null,
          actualModel: null,
          latencyMs: null,
          usage: null
        },
        { selection: null, question: null, input: null, fullAnswer: null, rawRequest: null, rawResponse: null },
        AT
      )
    // The same account id is a different person on each bot.
    await store.setDisplayName('U0SAME01', 'Dana Reyes', AT, 'T0BOT1')
    await store.setDisplayName('U0SAME01', 'Robin Lee', AT, 'T0BOT2')
    const scopes: Record<string, string> = { [sessionId(1)]: 'T0BOT1', [sessionId(2)]: 'T0BOT2' }
    vi.spyOn(store, 'getSessionByOutwardId').mockImplementation(
      async (id: string) => ({ title: '<@U0SAME01> hi', transportScope: scopes[id] }) as never
    )
    const titles = (await reader.list('', { agentId: AGENT, limit: 10 })).items.map((item) => [
      item.sessionId,
      item.title
    ])
    expect(Object.fromEntries(titles)).toEqual({ [sessionId(1)]: '@Dana Reyes hi', [sessionId(2)]: '@Robin Lee hi' })
    await store.close()
  })

  it('keeps a separate per-agent lane, strips bodies after 20 newer choices or 24 hours, and deletes summaries after seven days', async () => {
    const store = await openTestStore()
    const reader = new DecisionModelEvaluationReader({
      store: () => store,
      servesAgent: (orgId, agentId) => orgId === '' && agentId === AGENT
    })
    const save = async (agentId: string, i: number, at = AT) =>
      store.saveDecisionModelEvaluation(
        agentId,
        sessionId(i),
        {
          at: new Date(at).toISOString(),
          sessionId: sessionId(i),
          decisionId: DECISION,
          outcome: 'selected',
          reason: null,
          target: { runtime: 'test', model: 'chosen' },
          answer: { type: 'boolean', value: true, probability: 0.9 },
          requestedModel: 'jev-latest',
          actualModel: 'jev-latest',
          latencyMs: 12,
          usage: { inputTokens: 1, outputTokens: 1 }
        },
        {
          selection: {
            decisionId: DECISION,
            rules: [{ when: { type: 'boolean', values: [true] }, runtime: 'test', model: 'chosen' }]
          },
          question,
          input: { currentMessage: { text: 'Choose' } },
          fullAnswer: { type: 'boolean', value: true, probability: 0.9 },
          chain: [
            {
              stepId: '',
              decisionId: DECISION,
              evaluation: {
                status: 'answered',
                answer: { type: 'boolean', value: true, probability: 0.9 },
                model: 'jev-latest',
                usage: { inputTokens: 1, outputTokens: 1 }
              }
            }
          ],
          rawRequest: null,
          rawResponse: null
        },
        at
      )

    await save(OTHER, 100)
    for (let i = 1; i <= 21; i++) await save(AGENT, i)
    await save(AGENT, 21)
    const oldestSession = await reader.list('', { agentId: AGENT, sessionId: sessionId(1), limit: 1 })
    expect(oldestSession.items.map((row) => row.sessionId)).toEqual([sessionId(1)])
    expect(oldestSession.nextCursor).toBeNull()
    expect((await reader.list('', { agentId: AGENT, sessionId: sessionId(100), limit: 1 })).items).toEqual([])
    expect(
      (await reader.list('', { agentId: AGENT, sessionId: sessionId(1), decisionId: OTHER, limit: 1 })).items
    ).toEqual([])
    const first = await reader.list('', { agentId: AGENT, limit: 20 })
    expect(first.items).toHaveLength(20)
    expect(first.nextCursor).not.toBeNull()
    expect((await reader.list('', { agentId: AGENT, limit: 20, cursor: first.nextCursor! })).items).toHaveLength(1)
    expect(await store.listDecisionVerdicts({ orgId: '', subject: AGENT, integrationId: 'int-a', limit: 20 })).toEqual(
      []
    )
    await expect(reader.list('', { agentId: OTHER, limit: 20 })).rejects.toThrow()
    await expect(reader.list('other-org', { agentId: AGENT, limit: 20 })).rejects.toThrow()
    expect(await store.stripDecisionModelEvaluationBodies(AT + 1)).toBe(1)
    const oldest = (await reader.list('', { agentId: AGENT, limit: 21 })).items.at(-1)!
    expect(oldest.detailsExpired).toBe(true)
    expect((await reader.get('', { agentId: AGENT, seq: oldest.seq })).evaluation).toMatchObject({
      input: null,
      fullAnswer: null
    })
    expect((await reader.get('', { agentId: AGENT, seq: first.items[0]!.seq })).evaluation).toMatchObject({
      input: { currentMessage: { text: 'Choose' } },
      detailsExpired: false
    })
    expect(await store.stripDecisionModelEvaluationBodies(AT + DAY + 1)).toBe(21)
    const sweep = new StoreRetentionSweeper({
      store,
      settings: { scale: 1, deleteOrphans: false },
      rules: STORE_RETENTION_RULES.filter((rule) => rule.id === 'decision-model-evaluation'),
      clock: { now: () => AT + 8 * DAY } as never,
      log: { info: () => undefined, warn: () => undefined }
    })
    await sweep.sweepAgeOnly()
    expect((await reader.list('', { agentId: AGENT, limit: 20 })).items).toHaveLength(0)
    await store.close()
  })
})
