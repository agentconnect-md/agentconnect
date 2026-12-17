import { z } from 'zod'
import {
  DECISION_PROVIDER_PROFILES,
  PROVIDER_KEY_PROFILES,
  isOpenModelId,
  type DecisionCatalogReply
} from '@agentconnect.md/protocol'

type CatalogModel = DecisionCatalogReply['providers'][number]['models'][number]

/** How long a fetched model list is served before the next catalog read refreshes it. */
export const MODEL_DISCOVERY_TTL_MS = 60 * 60 * 1000
/** How long to wait after a failed fetch before trying again. */
export const MODEL_DISCOVERY_RETRY_MS = 5 * 60 * 1000
/** The catalog frame carries at most this many models per provider. */
export const CATALOG_MAX_MODELS = 32

const ModelList = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      name: z.string().optional(),
      endpoints: z.array(z.string()).optional()
    })
  )
})

// OpenRouter names a model `Author: Model`; the provider is already named beside it.
const label = (name: string | undefined, id: string) => (name?.replace(/^[^:]+:\s*/, '') || id).slice(0, 128)

/** Shipped models first, then the provider's own in its order, deduplicated and capped for the catalog frame. */
export function mergeModels(shipped: readonly CatalogModel[], discovered: readonly CatalogModel[]): CatalogModel[] {
  const seen = new Set(shipped.map((model) => model.id))
  const extra = discovered.filter((model) => !seen.has(model.id) && seen.add(model.id))
  return [...shipped, ...extra].slice(0, CATALOG_MAX_MODELS)
}

/** Reads OpenRouter's public Decision model list, which needs no key; the shipped list stays the floor. */
export class OpenRouterModelDiscovery {
  private models: CatalogModel[] = []
  private nextAt = 0
  private inflight: Promise<void> | undefined

  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly warn?: (message: string) => void
  ) {}

  /** The discovered models, starting a refresh in the background when the list is stale. */
  current(): CatalogModel[] {
    if (this.now() >= this.nextAt && !this.inflight)
      this.inflight = this.refresh().finally(() => (this.inflight = undefined))
    return this.models
  }

  /** Resolves once any refresh in flight has settled; for tests and callers that want a fresh list. */
  async settled(): Promise<void> {
    await this.inflight
  }

  private async refresh(): Promise<void> {
    const root = PROVIDER_KEY_PROFILES.openrouter.defaultEndpoint!.replace(/\/+$/, '')
    try {
      const response = await this.fetcher(`${root}/models?output_modalities=decisions`, {
        signal: AbortSignal.timeout(10_000),
        redirect: 'error'
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const list = ModelList.parse(await response.json())
      this.models = list.data
        .filter((model) => isOpenModelId('openrouter', model.id))
        .filter((model) => !model.endpoints || model.endpoints.includes('/api/v1/decisions'))
        .map((model) => ({
          id: model.id,
          label: label(model.name, model.id),
          questionTypes: ['boolean', 'choice', 'score'] as CatalogModel['questionTypes']
        }))
      this.nextAt = this.now() + MODEL_DISCOVERY_TTL_MS
    } catch (error) {
      this.nextAt = this.now() + MODEL_DISCOVERY_RETRY_MS
      this.warn?.(`OpenRouter Decision model list unavailable: ${error instanceof Error ? error.message : 'error'}`)
    }
  }
}

/** The shipped profile for a provider, by id. */
export function shippedProfile(id: string) {
  return DECISION_PROVIDER_PROFILES.find((profile) => profile.id === id)
}
