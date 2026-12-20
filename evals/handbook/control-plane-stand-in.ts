// A stand-in Control Plane for the Handbook corpus: an empty organization that serves every read, takes every valid write and keeps what it was sent.
import { randomUUID } from 'node:crypto'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  HandbookObserveReq,
  type HandbookObservationItem
} from '../../packages/protocol/src/index.js'

const SERVED: readonly string[] = [HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE, ORGANIZATION_KNOWLEDGE_FEATURE]

export class StandInControlPlane {
  /** Every item sent, in order; `turn` tells a live turn's statement from a Dream's. */
  readonly observed: { turn: boolean; item: HandbookObservationItem }[] = []
  /** How often each knowledge read or write was called. */
  readonly calls: Record<string, number> = {}

  /** The daemon's client port; a method the corpus does not need answers nothing. */
  client(): unknown {
    const answers: Record<string, unknown> = {
      supportsServerFeature: (feature: string) => SERVED.includes(feature),
      ...this.counted('knowledgeSearch', () => ({ items: [] })),
      ...this.counted('knowledgeList', () => ({ items: [] })),
      ...this.counted('orgSkills', () => ({ items: [] })),
      ...this.counted('syncOrganizationSuggestions', () => ({ decisions: [] })),
      ...this.counted('handbookMap', () => ({ withheld: false, text: '', shown: 0, total: 0 })),
      ...this.counted('handbookSearch', () => ({ lines: [] })),
      ...this.counted('handbookTopic', () => ({ status: 'not_found' })),
      ...this.counted('handbookPool', () => ({ learning: true, observations: [] })),
      ...this.counted('handbookOutcomes', () => ({ items: [], cursor: null, more: false })),
      ...this.counted('handbookObserve', (payload) => {
        const req = HandbookObserveReq.parse(payload)
        for (const item of req.items) this.observed.push({ turn: req.turn !== undefined, item })
        return {
          learning: true,
          items: req.items.map((item) => ({
            key: item.key,
            outcome: 'pending',
            reason: 'needs_evidence',
            observationId: randomUUID(),
            counted: 1
          }))
        }
      })
    }
    return new Proxy(answers, {
      get: (target, name) => (typeof name === 'string' && name in target ? target[name] : () => undefined)
    })
  }

  private counted(name: string, answer: (payload: unknown) => unknown): Record<string, unknown> {
    return {
      [name]: async (payload: unknown) => {
        this.calls[name] = (this.calls[name] ?? 0) + 1
        return answer(payload)
      }
    }
  }

  /** The sentences sent as new observations, each with its topic. */
  statements(): string[] {
    return this.observed.flatMap(({ item }) => (item.kind === 'observe' ? [`${item.topic}\n${item.text}`] : []))
  }

  kinds(): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const { item, turn } of this.observed) {
      const kind = turn ? `turn-${item.kind}` : item.kind
      counts[kind] = (counts[kind] ?? 0) + 1
    }
    return counts
  }
}
