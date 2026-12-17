import { describe, expect, it, vi } from 'vitest'
import {
  API_GATE_EVALUATIONS_V1_FEATURE,
  COORDINATOR_FILTER_EVALUATIONS_V1_FEATURE,
  DECISION_EVALUATION_RAW_V1_FEATURE,
  DECISION_EVALUATION_STEPS_V1_FEATURE,
  DECISION_EVALUATIONS_V1_FEATURE,
  DECISION_MODEL_EVALUATIONS_V1_FEATURE,
  DECISION_PREVIEW_V1_FEATURE,
  DECISION_ROUTING_EVALUATIONS_V1_FEATURE,
  DECISION_UNAVAILABLE_DETAIL_V1_FEATURE
} from '@agentconnect.md/protocol'
import { ControlSender } from './outbound.js'

const AGENT = '11111111-1111-4111-8111-111111111111'
const BOT = '22222222-2222-4222-8222-222222222222'

function senderWith(features: string[]) {
  const request = vi.fn(async () => ({ evaluation: null }))
  const registry = { get: () => ({ state: 'READY', sessionEpoch: 1, capabilities: { features }, conn: { request } }) }
  return { sender: new ControlSender(registry as never, {} as never), request }
}

describe('ControlSender evaluation details', () => {
  it('asks for raw provider JSON only from a daemon that advertises decision-evaluation-raw-v1', async () => {
    const lane = { agentId: AGENT, integrationId: 'int-a', channel: 'C1', seq: 3 }
    const base = [DECISION_EVALUATIONS_V1_FEATURE, DECISION_ROUTING_EVALUATIONS_V1_FEATURE]
    const old = senderWith(base)
    await old.sender.decisionEvaluation('d-1', 'org-1', lane)
    await old.sender.decisionRoutingEvaluation('d-1', 'org-1', { ...lane, botId: BOT })
    expect(old.request.mock.calls.map((call: unknown[]) => call[1])).toEqual([lane, { ...lane, botId: BOT }])
    const next = senderWith([...base, DECISION_EVALUATION_RAW_V1_FEATURE])
    await next.sender.decisionEvaluation('d-1', 'org-1', lane)
    await next.sender.decisionRoutingEvaluation('d-1', 'org-1', { ...lane, botId: BOT })
    expect(next.request.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      { ...lane, includeRaw: true },
      { ...lane, botId: BOT, includeRaw: true }
    ])
  })

  it('asks for chain steps only from a daemon that advertises decision-evaluation-steps-v1', async () => {
    const lane = { agentId: AGENT, integrationId: 'int-a', channel: 'C1', seq: 3 }
    const model = { agentId: AGENT, seq: 3 }
    const api = { agentId: AGENT, protocol: 'openai' as const, seq: 3 }
    const base = [
      DECISION_EVALUATIONS_V1_FEATURE,
      DECISION_ROUTING_EVALUATIONS_V1_FEATURE,
      DECISION_MODEL_EVALUATIONS_V1_FEATURE,
      API_GATE_EVALUATIONS_V1_FEATURE
    ]
    const read = async (sender: ControlSender) => {
      await sender.decisionEvaluation('d-1', 'org-1', lane)
      await sender.decisionRoutingEvaluation('d-1', 'org-1', { ...lane, botId: BOT })
      await sender.decisionModelEvaluation('d-1', 'org-1', model)
      await sender.decisionApiGateEvaluation('d-1', 'org-1', api)
    }
    const old = senderWith(base)
    await read(old.sender)
    expect(old.request.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      lane,
      { ...lane, botId: BOT },
      model,
      api
    ])
    const next = senderWith([...base, DECISION_EVALUATION_STEPS_V1_FEATURE])
    await read(next.sender)
    expect(next.request.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      { ...lane, includeSteps: true },
      { ...lane, botId: BOT, includeSteps: true },
      { ...model, includeSteps: true },
      { ...api, includeSteps: true }
    ])
  })

  it('asks for unavailable detail only from a daemon that advertises decision-unavailable-detail-v1', async () => {
    const lane = { agentId: AGENT, integrationId: 'int-a', channel: 'C1' }
    const preview = { agentId: AGENT, evaluationId: AGENT, decision: {}, state: {} } as never
    const base = [
      DECISION_PREVIEW_V1_FEATURE,
      DECISION_EVALUATIONS_V1_FEATURE,
      DECISION_ROUTING_EVALUATIONS_V1_FEATURE,
      DECISION_MODEL_EVALUATIONS_V1_FEATURE,
      API_GATE_EVALUATIONS_V1_FEATURE,
      COORDINATOR_FILTER_EVALUATIONS_V1_FEATURE
    ]
    const read = async (sender: ControlSender) => {
      const settled = await Promise.allSettled([
        sender.decisionPreview('d-1', 'org-1', preview),
        sender.decisionEvaluations('d-1', 'org-1', { ...lane, limit: 20 }),
        sender.decisionEvaluation('d-1', 'org-1', { ...lane, seq: 3 }),
        sender.decisionRoutingEvaluations('d-1', 'org-1', {
          agentId: AGENT,
          integrationId: 'int-a',
          botId: BOT,
          channels: ['C1']
        }),
        sender.decisionRoutingEvaluation('d-1', 'org-1', { ...lane, botId: BOT, seq: 3 }),
        sender.decisionModelEvaluations('d-1', 'org-1', { agentId: AGENT }),
        sender.decisionModelEvaluation('d-1', 'org-1', { agentId: AGENT, seq: 3 }),
        sender.decisionApiGateEvaluations('d-1', 'org-1', { agentId: AGENT, protocol: 'openai' }),
        sender.decisionApiGateEvaluation('d-1', 'org-1', { agentId: AGENT, protocol: 'openai', seq: 3 }),
        sender.coordinatorFilterEvaluations('d-1', 'org-1', { agentId: AGENT }),
        sender.coordinatorFilterEvaluation('d-1', 'org-1', { agentId: AGENT, seq: 3 })
      ])
      return settled.length
    }
    // The stub reply fits only a detail read; what each request carried is what this pins.
    const flags = (request: ReturnType<typeof senderWith>['request']) =>
      request.mock.calls.map((call: unknown[]) => (call[1] as { unavailableDetail?: true }).unavailableDetail)
    const old = senderWith(base)
    const sent = await read(old.sender)
    expect(flags(old.request)).toEqual(Array.from({ length: sent }, () => undefined))
    const next = senderWith([...base, DECISION_UNAVAILABLE_DETAIL_V1_FEATURE])
    await read(next.sender)
    expect(flags(next.request)).toEqual(Array.from({ length: sent }, () => true))
  })
})
