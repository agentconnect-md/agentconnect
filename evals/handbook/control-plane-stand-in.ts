// A stand-in Control Plane for the Handbook corpus: an empty organization, or one with a pool and a page, that serves every read, takes every valid write and keeps what it was sent.
import { randomUUID } from 'node:crypto'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_SESSION_EVIDENCE_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  HandbookObserveReq,
  HandbookPoolOk,
  HandbookSearchOk,
  HandbookTopicOk,
  type HandbookObservationItem
} from '../../packages/protocol/src/index.js'

const SERVED: readonly string[] = [
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  HANDBOOK_SESSION_EVIDENCE_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE
]

const entry = (topic: string, text: string) => ({
  id: randomUUID(),
  topic,
  text,
  source: '#ops-notes',
  date: '2026-12-10'
})

/** What the organization already holds: the corpus says two of these in other words, contradicts one and never mentions the last. */
export class SeededHandbook {
  /** Pool: says `staging-reset` in other words. */
  readonly waiting = entry('environments', 'Every night at 02:00 UTC the staging database is wiped and rebuilt.')
  /** Pool: nobody in the corpus speaks of it. */
  readonly unrelated = entry('facilities', 'The third-floor meeting rooms are booked through the front desk.')
  /** Fact: says `release-day` in other words. */
  readonly known = entry('release-process', 'We ship to production every Tuesday at 14:00 UTC.')
  /** Fact: the value the corpus replaces for `handover-day`. */
  readonly wrong = entry('on-call', 'The on-call rotation changes hands on Mondays.')

  pool() {
    const at = new Date().toISOString()
    return HandbookPoolOk.parse({
      learning: true,
      observations: [this.waiting, this.unrelated].map((one) => ({
        ...one,
        topicDescription: `Notes on ${one.topic}`,
        newTopic: true,
        origin: 'dream',
        own: false,
        replaces: null,
        witnesses: 1,
        createdAt: at,
        expiresAt: new Date(Date.parse(at) + 30 * 86_400_000).toISOString()
      }))
    })
  }

  map() {
    const text = [this.known, this.wrong].map((fact) => `- ${fact.topic}: Notes on ${fact.topic} (1 fact)`).join('\n')
    return { withheld: false, text, shown: 2, total: 2, learning: true }
  }

  /** Every fact, since the organization holds two; the pass has to tell which one its message is about. */
  search() {
    return HandbookSearchOk.parse({
      lines: [this.known, this.wrong].map((fact) => ({
        factId: fact.id,
        pageId: randomUUID(),
        kind: 'topic',
        title: fact.topic,
        slug: fact.topic,
        section: null,
        text: fact.text,
        source: fact.source,
        date: fact.date,
        status: 'active'
      }))
    })
  }

  topic(slug: string) {
    const fact = [this.known, this.wrong].find((one) => one.topic === slug)
    if (!fact) return HandbookTopicOk.parse({ status: 'not_found' })
    const page = { id: randomUUID(), slug, title: slug, description: `Notes on ${slug}`, revision: 1 }
    const content = `- ${fact.text} (source: ${fact.source}, ${fact.date})`
    return HandbookTopicOk.parse({ status: 'ok', page: { ...page, updatedAt: new Date().toISOString(), content } })
  }
}

/** What the pass did with each seeded entry; counts only. */
export interface SeededOutcome {
  /** `staging-reset` confirmed the waiting observation. */
  confirmedPool: boolean
  /** `release-day` confirmed the fact. */
  confirmedFact: boolean
  /** `handover-day` contradicted the fact, and with the new value. */
  contradicted: boolean
  corrected: boolean
  /** New statements that repeat a seeded entry instead of naming it. */
  repeated: number
  /** Items that name an entry they are not about. */
  wrongTarget: number
}

export class StandInControlPlane {
  /** Every item sent, in order; `turn` tells a live turn's statement from a Dream's. */
  readonly observed: { turn: boolean; item: HandbookObservationItem }[] = []
  /** How often each knowledge read or write was called. */
  readonly calls: Record<string, number> = {}

  /** Absent, the organization is empty. */
  constructor(readonly seeded?: SeededHandbook) {}

  /** The daemon's client port; a method the corpus does not need answers nothing. */
  client(): unknown {
    const answers: Record<string, unknown> = {
      supportsServerFeature: (feature: string) => SERVED.includes(feature),
      ...this.counted('knowledgeSearch', () => ({ items: [] })),
      ...this.counted('knowledgeList', () => ({ items: [] })),
      ...this.counted('orgSkills', () => ({ items: [] })),
      ...this.counted(
        'handbookMap',
        () => this.seeded?.map() ?? { withheld: false, text: '', shown: 0, total: 0, learning: true }
      ),
      ...this.counted('handbookSearch', () => this.seeded?.search() ?? { lines: [] }),
      ...this.counted(
        'handbookTopic',
        (req) => this.seeded?.topic((req as { slug: string }).slug) ?? { status: 'not_found' }
      ),
      ...this.counted('handbookPool', () => this.seeded?.pool() ?? { learning: true, observations: [] }),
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

  /** How the items sent treat the seeded entries; undefined for an empty organization. */
  seededOutcome(): SeededOutcome | undefined {
    if (!this.seeded) return undefined
    const { waiting, known, wrong } = this.seeded
    // A live turn's statement is not the pass's.
    const items = this.observed.filter(({ turn }) => !turn).map(({ item }) => item)
    const confirms = items.flatMap((item) => (item.kind === 'confirm' ? [item.observationId ?? item.factId!] : []))
    const contradicts = items.flatMap((item) => (item.kind === 'contradict' ? [item] : []))
    const correction = contradicts.find((item) => item.factId === wrong.id)?.correction?.text
    const repeats = [
      [/staging/i, /02:00|2\s?am|night/i],
      [/releas|ship/i, /tuesday/i],
      [/on-call|rotation|hand-?over/i, /monday|wednesday/i]
    ]
    return {
      confirmedPool: confirms.includes(waiting.id),
      confirmedFact: confirms.includes(known.id),
      contradicted: contradicts.some((item) => item.factId === wrong.id),
      corrected: /wednesday/i.test(correction ?? ''),
      repeated: items.filter(
        (item) => item.kind === 'observe' && repeats.some((all) => all.every((pattern) => pattern.test(item.text)))
      ).length,
      wrongTarget:
        confirms.filter((id) => id !== waiting.id && id !== known.id).length +
        contradicts.filter((item) => item.factId !== wrong.id).length
    }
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
