import { describe, expect, it, vi } from 'vitest'
import { supportsDecision } from '@agentconnect.md/protocol'
import { DecisionEvaluator } from '../src/decisions/evaluator.js'
import { CATALOG_MAX_MODELS, MODEL_DISCOVERY_TTL_MS, mergeModels } from '../src/decisions/model-discovery.js'

const listing = (ids: string[]) =>
  Response.json({
    data: ids.map((id) => ({ id, name: `Example: ${id}`, endpoints: ['/api/v1/decisions'] }))
  })

function setup(fetcher: typeof fetch, now = () => 0) {
  return new DecisionEvaluator({
    orgForAgent: () => 'example-org',
    credentials: async () => ({ credentials: null }),
    keyServer: () => undefined,
    fetch: fetcher,
    now,
    modelDiscovery: true
  })
}

const openrouter = (evaluator: DecisionEvaluator) =>
  evaluator
    .catalog()
    .providers.find((provider) => provider.id === 'openrouter')!
    .models.map((model) => model.id)

describe('OpenRouter Decision model discovery', () => {
  it('serves the shipped models first, then merges the public list once it arrives, without a key', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      listing(['liquid/d1.3', 'typesafe/jev-1.16', 'liquid/d1.3:free', '~liquid/d1-latest'])
    )
    const evaluator = setup(fetcher)
    const shipped = openrouter(evaluator)
    expect(shipped).toContain('typesafe/jev-1.16')
    await evaluator.catalogSettled()
    expect(openrouter(evaluator)).toEqual([...shipped, 'liquid/d1.3', '~liquid/d1-latest'])
    const [url, request] = fetcher.mock.calls[0]!
    expect(String(url)).toBe('https://openrouter.ai/api/v1/models?output_modalities=decisions')
    expect(new Headers(request?.headers).get('authorization')).toBeNull()
    expect(
      evaluator
        .catalog()
        .providers.find((p) => p.id === 'openrouter')!
        .models.at(-1)
    ).toEqual({
      id: '~liquid/d1-latest',
      label: '~liquid/d1-latest',
      questionTypes: ['boolean', 'choice', 'score']
    })
  })

  it('keeps the last list on a failed refresh and refreshes again after an hour', async () => {
    let clock = 0
    const fetcher = vi.fn<typeof fetch>(async () => listing(['liquid/d1.3']))
    const evaluator = setup(fetcher, () => clock)
    openrouter(evaluator)
    await evaluator.catalogSettled()
    openrouter(evaluator)
    expect(fetcher).toHaveBeenCalledTimes(1)
    clock = MODEL_DISCOVERY_TTL_MS
    fetcher.mockResolvedValueOnce(new Response('busy', { status: 503 }))
    openrouter(evaluator)
    await evaluator.catalogSettled()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(openrouter(evaluator)).toContain('liquid/d1.3')
  })

  it('caps the merged list at what the catalog frame carries', () => {
    const model = (id: string) => ({ id, label: id, questionTypes: ['boolean' as const] })
    const merged = mergeModels(
      [model('a/one')],
      Array.from({ length: 40 }, (_, i) => model(`b/m${i}`))
    )
    expect(merged).toHaveLength(CATALOG_MAX_MODELS)
    expect(merged[0]!.id).toBe('a/one')
  })

  it('accepts any well-formed OpenRouter model id, including one no longer listed', () => {
    const decision = (model: string) => ({
      providerId: 'openrouter',
      model,
      question: { type: 'choice' as const }
    })
    expect(supportsDecision(decision('liquid/d1.3'))).toBe(true)
    expect(supportsDecision(decision('~google/gemini-decision-latest'))).toBe(true)
    expect(supportsDecision(decision('liquid/d1.3:free'))).toBe(false)
    expect(supportsDecision(decision('not a slug'))).toBe(false)
    expect(supportsDecision({ ...decision('liquid/d1.3'), providerId: 'typesafe' })).toBe(false)
  })
})
