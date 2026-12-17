// A provider's rejection message can echo the input, so it expires with an evaluation's bodies while the reason stays.
import { describe, expect, it } from 'vitest'
import type { AgentApiGateProjection, DecisionEvaluation } from '@agentconnect.md/protocol'
import {
  CoordinatorFilterEvaluationReader,
  coordinatorFilterEvaluationRecord
} from '../src/auto-session/coordinator-filter-evaluations.js'
import { DecisionApiGateEvaluationReader, apiGateEvaluationRecord } from '../src/decisions/api-gate-evaluations.js'
import { unavailableDetailBody } from '../src/decisions/evaluations.js'
import { DecisionModelEvaluationReader } from '../src/decisions/model-evaluations.js'
import { DECISION_BODY_RETENTION_MS } from '../src/store/local-store.js'
import { openTestStore } from './store-support.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const DECISION = '33333333-3333-4333-8333-333333333333'
const SESSION = '00000000-0000-4000-8000-000000000001'
const AT = 1_800_000_000_000
const LATER = AT + DECISION_BODY_RETENTION_MS + 1
const MESSAGE = 'The model `example-model` does not exist'
const rejected: DecisionEvaluation = { status: 'unavailable', reason: 'unknown_model', detail: MESSAGE }
const deps = (store: Awaited<ReturnType<typeof openTestStore>>) => ({ store: () => store, servesAgent: () => true })

describe('unavailable detail expiry', () => {
  it('drops a model selection evaluation message with its bodies', async () => {
    const store = await openTestStore()
    await store.saveDecisionModelEvaluation(
      AGENT,
      SESSION,
      {
        at: new Date(AT).toISOString(),
        sessionId: SESSION,
        decisionId: DECISION,
        outcome: 'fallback',
        reason: 'unknown_model',
        target: { runtime: 'test', model: 'default' },
        answer: null,
        requestedModel: 'example-model',
        actualModel: null,
        latencyMs: 12,
        usage: null
      },
      {
        selection: null,
        question: null,
        input: null,
        fullAnswer: null,
        rawRequest: null,
        rawResponse: null,
        ...unavailableDetailBody(rejected)
      },
      AT
    )
    const reader = new DecisionModelEvaluationReader(deps(store))
    const [row] = (await reader.list('', { agentId: AGENT, limit: 5 })).items
    expect(row).toMatchObject({ reason: 'unknown_model', detail: MESSAGE, detailsExpired: false })
    expect((await reader.get('', { agentId: AGENT, seq: row!.seq })).evaluation).toMatchObject({ detail: MESSAGE })
    expect(await store.stripDecisionModelEvaluationBodies(LATER)).toBe(1)
    const [expired] = (await reader.list('', { agentId: AGENT, limit: 5 })).items
    expect(expired).toMatchObject({ reason: 'unknown_model', detailsExpired: true })
    expect(expired).not.toHaveProperty('detail')
    const { evaluation } = await reader.get('', { agentId: AGENT, seq: row!.seq })
    expect(evaluation).toMatchObject({ reason: 'unknown_model', detailsExpired: true })
    expect(evaluation).not.toHaveProperty('detail')
    expect(JSON.stringify(await store.getDecisionModelEvaluation('', AGENT, row!.seq))).not.toContain(MESSAGE)
    await store.close()
  })

  it('drops an API gate evaluation message with its bodies', async () => {
    const store = await openTestStore()
    const projection: AgentApiGateProjection = {
      gate: { type: 'gate', decisionId: DECISION, when: { type: 'boolean', values: [true] } },
      definitions: [
        {
          id: DECISION,
          name: 'On topic',
          providerId: 'example-provider',
          model: 'example-model',
          question: { type: 'boolean', instructions: 'On topic?', criteria: { true: 'yes', false: 'no' } }
        }
      ]
    }
    const record = apiGateEvaluationRecord({
      projection,
      verdict: { admit: true, reason: 'unavailable', detail: 'unknown_model' },
      evidence: {
        root: projection.definitions[0]!,
        evaluation: rejected,
        chain: [],
        rawRequest: null,
        rawResponse: null,
        stepRaw: [],
        latencyMs: 12
      },
      messageId: 'turn-1',
      sender: 'Example caller',
      text: 'How do I install the daemon?',
      at: AT
    })!
    expect(record.summary).not.toHaveProperty('detail')
    await store.saveDecisionApiGateEvaluation(AGENT, 'openai', 'turn-1', record.summary, record.detail, AT)
    const reader = new DecisionApiGateEvaluationReader(deps(store))
    const lane = { agentId: AGENT, protocol: 'openai' as const }
    const [row] = (await reader.list('', { ...lane, limit: 5 })).items
    expect(row).toMatchObject({ reason: 'unknown_model', detail: MESSAGE, detailsExpired: false })
    expect((await reader.get('', { ...lane, seq: row!.seq })).evaluation).toMatchObject({ detail: MESSAGE })
    expect(await store.stripDecisionApiGateEvaluationBodies(LATER)).toBe(1)
    const [expired] = (await reader.list('', { ...lane, limit: 5 })).items
    expect(expired).toMatchObject({ reason: 'unknown_model', detailsExpired: true })
    expect(expired).not.toHaveProperty('detail')
    const { evaluation } = await reader.get('', { ...lane, seq: row!.seq })
    expect(evaluation).toMatchObject({ reason: 'unknown_model', detailsExpired: true })
    expect(evaluation).not.toHaveProperty('detail')
    expect(JSON.stringify(await store.getDecisionApiGateEvaluation('', AGENT, 'openai', row!.seq))).not.toContain(
      MESSAGE
    )
    await store.close()
  })

  it('drops a coordinator filter evaluation message with its bodies', async () => {
    const store = await openTestStore()
    const record = coordinatorFilterEvaluationRecord({
      filter: { providerId: 'example-provider', model: 'example-model' },
      messageId: 'slack:C1:1.1',
      text: 'message 1',
      sender: 'U1',
      state: undefined,
      evaluation: rejected,
      admits: true,
      latencyMs: 40,
      at: AT
    })
    expect(record.summary).not.toHaveProperty('detail')
    await store.saveCoordinatorFilterEvaluation(AGENT, 'slack:C1:1.1', record.summary, record.detail, AT)
    const reader = new CoordinatorFilterEvaluationReader(deps(store))
    const [row] = (await reader.list('', { agentId: AGENT, limit: 5 })).items
    expect(row).toMatchObject({ reason: 'unknown_model', detail: MESSAGE, detailsExpired: false })
    expect((await reader.get('', { agentId: AGENT, seq: row!.seq })).evaluation).toMatchObject({ detail: MESSAGE })
    expect(await store.stripCoordinatorFilterEvaluationBodies(LATER)).toBe(1)
    const [expired] = (await reader.list('', { agentId: AGENT, limit: 5 })).items
    expect(expired).toMatchObject({ reason: 'unknown_model', detailsExpired: true })
    expect(expired).not.toHaveProperty('detail')
    const { evaluation } = await reader.get('', { agentId: AGENT, seq: row!.seq })
    expect(evaluation).toMatchObject({ reason: 'unknown_model', detailsExpired: true })
    expect(evaluation).not.toHaveProperty('detail')
    expect(JSON.stringify(await store.getCoordinatorFilterEvaluation('', AGENT, row!.seq))).not.toContain(MESSAGE)
    await store.close()
  })
})
