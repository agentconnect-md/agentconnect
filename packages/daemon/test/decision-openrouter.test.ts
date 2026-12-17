import { describe, expect, it, vi } from 'vitest'
import type { DecisionQuestion } from '@agentconnect.md/protocol'
import { KeyServerClient } from '../src/key-server/client.js'
import { DecisionEvaluator, type DecisionEvaluationInput } from '../src/decisions/evaluator.js'

const input: DecisionEvaluationInput = {
  agentId: 'example-agent',
  evaluationId: 'example-evaluation',
  decision: {
    providerId: 'openrouter',
    model: 'typesafe/jev-1.16',
    question: { type: 'boolean', instructions: 'Reply?', criteria: { true: 'Actionable', false: 'Noise' } }
  },
  state: { currentMessage: { text: 'Help me' } }
}
const response = (model: string, decision: unknown) =>
  Response.json({ model, answers: { decision }, usage: { input_tokens: 42, output_tokens: 1 } })
function setup(endpoint: string | null = null, managed = false) {
  const credentials = vi.fn(async () => ({
    credentials: { apiKey: 'example-openrouter-key', endpoint, headers: { 'x-title': 'example-app' } }
  }))
  const fetcher = vi.fn<typeof fetch>(async () => response('typesafe/jev-1.16', { type: 'noul', noul: 0.8 }))
  const issuerFetch = vi.fn<typeof fetch>(async () => Response.json({}))
  const issuer = new KeyServerClient('https://issuer.example.test', { fetch: issuerFetch })
  const evaluator = new DecisionEvaluator({
    orgForAgent: () => 'example-org',
    credentials,
    fetch: fetcher,
    keyServer: () => (managed ? issuer : undefined),
    cloudEndpoints: managed
      ? { typesafe: 'https://cloud.example.test/typesafe', openai: 'https://cloud.example.test/openai/v1' }
      : undefined
  })
  return { evaluator, credentials, fetcher, issuerFetch }
}
const questions: Record<'choice' | 'score', DecisionQuestion> = {
  choice: { type: 'choice', instructions: 'Route', criteria: { a: 'Billing', b: 'Support', c: 'Sales' } },
  score: { type: 'score', instructions: 'Severity', criteria: ['Minor', 'Major', 'Critical'] }
}

describe('OpenRouter Decisions provider', () => {
  it('posts the TypeSafe body to the decisions route under the API base with the organization key', async () => {
    const { evaluator, credentials, fetcher } = setup()
    const onRawRequest = vi.fn(),
      onRawResponse = vi.fn()
    expect(await evaluator.evaluate({ ...input, onRawRequest, onRawResponse })).toEqual({
      status: 'answered',
      model: 'typesafe/jev-1.16',
      answer: { type: 'boolean', value: true, probability: 0.8 },
      usage: { inputTokens: 42, outputTokens: 1 }
    })
    expect(credentials.mock.calls[0]).toEqual([
      { agentId: input.agentId, provider: 'openrouter' },
      expect.any(AbortSignal)
    ])
    const [url, request] = fetcher.mock.calls[0]!
    expect(String(url)).toBe('https://openrouter.ai/api/v1/decisions')
    expect(request!.method).toBe('POST')
    expect(request!.redirect).toBe('error')
    expect(new Headers(request!.headers).get('authorization')).toBe('Bearer example-openrouter-key')
    expect(new Headers(request!.headers).get('x-title')).toBe('example-app')
    expect(JSON.parse(request!.body as string)).toEqual({
      model: 'typesafe/jev-1.16',
      state: input.state,
      questions: {
        decision: { type: 'noul', instructions: 'Reply?', criteria: { true: 'Actionable', false: 'Noise' } }
      }
    })
    expect(onRawRequest).toHaveBeenCalledWith(request!.body)
    expect(onRawResponse).toHaveBeenCalledOnce()
  })

  it('appends the route to a custom endpoint and never uses a managed gateway or its grants', async () => {
    const { evaluator, fetcher, issuerFetch, credentials } = setup('https://gateway.example.test/openrouter/v1/', true)
    expect(evaluator.catalog().providers.find(({ id }) => id === 'openrouter')!.cloudAvailable).toBe(false)
    expect(await evaluator.evaluate(input)).toMatchObject({ status: 'answered' })
    expect(String(fetcher.mock.calls[0]![0])).toBe('https://gateway.example.test/openrouter/v1/decisions')
    expect(credentials).toHaveBeenCalledOnce()
    expect(issuerFetch).not.toHaveBeenCalled()
  })

  it.each(['typesafe/jev-1.16', 'typesafe/jev-1.14', 'google/gemini-decision-2', 'google/gemini-decision-1'])(
    'answers Boolean, Choice and Score through %s with one confidence formula',
    async (model) => {
      const { evaluator, fetcher } = setup()
      const decision = { ...input.decision, model }
      fetcher.mockResolvedValueOnce(response(model, { type: 'noul', noul: 0.5 }))
      expect(await evaluator.evaluate({ ...input, decision })).toMatchObject({
        model,
        answer: { type: 'boolean', value: true, probability: 0.5 }
      })
      // The vendor's own confidence (here the top probability) is ignored in favour of the shared formula.
      const choice = { type: 'choice', choice: 'a', probabilities: { a: 0.94, b: 0.04, c: 0.02 }, confidence: 0.94 }
      fetcher.mockResolvedValueOnce(response(model, choice))
      expect(
        await evaluator.evaluate({ ...input, decision: { ...decision, question: questions.choice } })
      ).toMatchObject({
        answer: { type: 'choice', value: 'a', probabilities: { a: 0.94, b: 0.04, c: 0.02 }, confidence: 0.91 }
      })
      const score = { type: 'score', score: 1.48, probabilities: { '0': 0, '1': 0.52, '2': 0.48 }, confidence: 0.52 }
      fetcher.mockResolvedValueOnce(response(model, score))
      expect(
        await evaluator.evaluate({ ...input, decision: { ...decision, question: questions.score } })
      ).toMatchObject({
        answer: { type: 'score', value: 1.48, probabilities: [0, 0.52, 0.48], confidence: 0.28 }
      })
      expect(JSON.parse(fetcher.mock.lastCall![1]!.body as string)).toMatchObject({
        model,
        questions: { decision: questions.score }
      })
    }
  )

  it('treats missing or incomplete probabilities as an invalid response rather than trusting confidence', async () => {
    const { evaluator, fetcher } = setup()
    const invalid = { status: 'unavailable', reason: 'invalid_response' }
    const choice = { ...input, decision: { ...input.decision, question: questions.choice } }
    const score = { ...input, decision: { ...input.decision, question: questions.score } }
    fetcher.mockResolvedValueOnce(response('example', { type: 'choice', choice: 'a', confidence: 0.94 }))
    expect(await evaluator.evaluate(choice)).toEqual(invalid)
    fetcher.mockResolvedValueOnce(
      response('example', { type: 'choice', choice: 'a', probabilities: { a: 0.94, b: 0.06 }, confidence: 0.94 })
    )
    expect(await evaluator.evaluate(choice)).toEqual(invalid)
    fetcher.mockResolvedValueOnce(response('example', { type: 'score', score: 1, confidence: 0.9 }))
    expect(await evaluator.evaluate(score)).toEqual(invalid)
    fetcher.mockResolvedValueOnce(
      response('example', { type: 'score', score: 1, probabilities: { '0': 0.5, '1': 0.5 }, confidence: 0.9 })
    )
    expect(await evaluator.evaluate(score)).toEqual(invalid)
  })

  it('maps provider statuses and rejects models outside the catalog without a request', async () => {
    const { evaluator, fetcher, credentials } = setup()
    fetcher.mockResolvedValueOnce(new Response('{}', { status: 401 }))
    expect(await evaluator.evaluate(input)).toEqual({ status: 'unavailable', reason: 'credentials' })
    fetcher.mockResolvedValueOnce(new Response('{}', { status: 429 }))
    expect(await evaluator.evaluate(input)).toEqual({ status: 'unavailable', reason: 'capacity' })
    fetcher.mockClear()
    credentials.mockClear()
    for (const decision of [
      { ...input.decision, model: 'jev-latest' },
      { ...input.decision, providerId: 'cloudflare' }
    ])
      expect(await evaluator.evaluate({ ...input, decision })).toEqual({
        status: 'unavailable',
        reason: 'unsupported_input'
      })
    expect(fetcher).not.toHaveBeenCalled()
    expect(credentials).not.toHaveBeenCalled()
  })
})
