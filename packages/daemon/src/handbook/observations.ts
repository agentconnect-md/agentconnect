// What may leave the daemon for the Handbook (organization-handbook.md §6.2): each item checked for shape, size, secrets and the mined sessions it cites.
import {
  HANDBOOK_EVIDENCE_MAX_PER_ITEM,
  HANDBOOK_FACT_SOURCE_MAX_BYTES,
  HANDBOOK_NEW_TOPIC_NAME,
  HANDBOOK_NEW_TOPIC_NAME_MAX,
  HANDBOOK_OBSERVATION_MAX_BYTES,
  HANDBOOK_OBSERVE_MAX_ITEMS,
  HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES,
  HandbookFactSource,
  HandbookObservationItem,
  type HandbookEvidenceRef
} from '@agentconnect.md/protocol'

/** Why an item never left the daemon; each is counted, none is repaired. */
export type ObservationDrop =
  'malformed' | 'oversize' | 'unevidenced' | 'unknown-target' | 'no-source' | 'duplicate' | 'overflow'

export const OBSERVATION_DROPS: readonly ObservationDrop[] = [
  'malformed',
  'oversize',
  'unevidenced',
  'unknown-target',
  'no-source',
  'duplicate',
  'overflow'
]

/** What the checks made of one pass's output: the items that may be sent, and the count of everything else. */
export interface CheckedObservations {
  items: HandbookObservationItem[]
  dropped: Record<ObservationDrop, number>
  /** Items whose text a secret was masked out of before they were kept. */
  masked: number
  /** Cited sessions this pass was not shown. */
  unknownSessions: number
}

export interface ObservationCheckContext {
  /** The mined sessions (outward ids) this pass was shown; a session outside it was never offered. */
  sessions: ReadonlySet<string>
  /** The pool entries this pass was served; a `confirm` may name no other observation. */
  poolIds: ReadonlySet<string>
  /** Mask secrets out of a text that is about to leave the daemon. */
  mask(text: string): string
  /** The source a fact line shows for a session's place, when the daemon knows its name. */
  sourceOf(sessionId: string): Promise<string | undefined>
  /** Today as `YYYY-MM-DD`; a later date on an item is left out. */
  today: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const oneLine = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(text) ? text : undefined
}

/** The JSON object in a model's reply: the whole text, a fenced block, or the outermost braces. */
export function parseObservationReply(text: string): unknown {
  const candidates = [
    text,
    text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1],
    text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const value: unknown = JSON.parse(candidate)
      if (recordOf(value)) return value
    } catch {
      // Not this reading.
    }
  }
  return undefined
}

/** A source as a fact line shows a place: its name behind `#`, or nothing when the name cannot stand as a source. */
export function placeSource(name: string | undefined): string | undefined {
  const label = name?.trim().replace(/^#+/, '')
  if (!label) return undefined
  const source = HandbookFactSource.safeParse(`#${label}`)
  return source.success ? source.data : undefined
}

/** Check a Handbook pass's output; a mined session the pass was shown is the only evidence, observed with no message named (§6.4). */
export async function checkObservations(reply: unknown, ctx: ObservationCheckContext): Promise<CheckedObservations> {
  const dropped = Object.fromEntries(OBSERVATION_DROPS.map((drop) => [drop, 0])) as Record<ObservationDrop, number>
  const result: CheckedObservations = { items: [], dropped, masked: 0, unknownSessions: 0 }
  const listed = recordOf(reply)?.observations
  if (!Array.isArray(listed)) return result
  const evidenceOf = (value: unknown): HandbookEvidenceRef[] => {
    const cited = Array.isArray(value)
      ? [...new Set(value.filter((id): id is string => typeof id === 'string').map((id) => id.trim()))]
      : []
    const evidence: HandbookEvidenceRef[] = []
    for (const sessionId of cited) {
      if (!ctx.sessions.has(sessionId)) {
        result.unknownSessions += 1
        continue
      }
      if (evidence.length < HANDBOOK_EVIDENCE_MAX_PER_ITEM) evidence.push({ sessionId, class: 'observed' })
    }
    return evidence
  }
  /** A sentence as it may leave: one line, masked, inside its limit. */
  const sentence = (value: unknown, maxBytes: number): { text: string } | ObservationDrop => {
    const raw = oneLine(value)
    if (!raw) return 'malformed'
    const text = ctx.mask(raw).trim()
    if (text !== raw) result.masked += 1
    return bytes(text) <= maxBytes ? { text } : 'oversize'
  }
  /** A fact's source: the first cited session's place when the daemon can name it, else the item's own when it has the shape of one. */
  const sourceFor = async (evidence: HandbookEvidenceRef[], own: unknown): Promise<string | undefined> => {
    const place = await ctx.sourceOf(evidence[0]!.sessionId).catch(() => undefined)
    if (place) return place
    const stated = oneLine(own)
    if (!stated) return undefined
    const source = HandbookFactSource.safeParse(ctx.mask(stated).trim())
    return source.success && bytes(source.data) <= HANDBOOK_FACT_SOURCE_MAX_BYTES ? source.data : undefined
  }
  const dateOf = (value: unknown): string | undefined =>
    typeof value === 'string' && DATE_RE.test(value) && value <= ctx.today ? value : undefined
  const seen = new Set<string>()
  const drop = (why: ObservationDrop): void => {
    dropped[why] += 1
  }

  for (const entry of listed) {
    if (result.items.length >= HANDBOOK_OBSERVE_MAX_ITEMS) {
      drop('overflow')
      continue
    }
    const row = recordOf(entry)
    const key = `o${result.items.length + 1}`
    let item: HandbookObservationItem | undefined
    let identity: string | undefined
    if (row?.kind === 'observe') {
      const text = sentence(row.text, HANDBOOK_OBSERVATION_MAX_BYTES)
      const topic = oneLine(row.topic)
      // A topic's name is its page's address, so one that holds a secret is refused rather than changed.
      if (typeof text === 'string' || !topic || bytes(topic) > 128 || ctx.mask(topic) !== topic) {
        drop(typeof text === 'string' ? text : 'malformed')
        continue
      }
      let topicDescription: string | undefined
      if (row.topicDescription !== undefined && row.topicDescription !== null) {
        // A description proposes a new page, whose name has the one shape a new page may take.
        const described = sentence(row.topicDescription, HANDBOOK_TOPIC_DESCRIPTION_MAX_BYTES)
        if (
          typeof described === 'string' ||
          topic.length > HANDBOOK_NEW_TOPIC_NAME_MAX ||
          !HANDBOOK_NEW_TOPIC_NAME.test(topic)
        ) {
          drop(described === 'oversize' ? 'oversize' : 'malformed')
          continue
        }
        topicDescription = described.text
      }
      const evidence = evidenceOf(row.sessions)
      if (evidence.length === 0) {
        drop('unevidenced')
        continue
      }
      const source = await sourceFor(evidence, row.source)
      if (!source) {
        drop('no-source')
        continue
      }
      const date = dateOf(row.date)
      const replaces = typeof row.replaces === 'string' && UUID_RE.test(row.replaces) ? row.replaces : undefined
      identity = `observe\u001f${topic}\u001f${text.text.toLowerCase()}`
      item = {
        kind: 'observe',
        key,
        text: text.text,
        topic,
        ...(topicDescription ? { topicDescription } : {}),
        source,
        ...(date ? { date } : {}),
        evidence,
        ...(replaces ? { replaces } : {})
      }
    } else if (row?.kind === 'confirm') {
      const observationId = typeof row.observationId === 'string' ? row.observationId : undefined
      const factId = typeof row.factId === 'string' ? row.factId : undefined
      const target = observationId ?? factId
      if (!target || !UUID_RE.test(target) || (observationId !== undefined && factId !== undefined)) {
        drop('malformed')
        continue
      }
      if (observationId && !ctx.poolIds.has(observationId)) {
        drop('unknown-target')
        continue
      }
      const evidence = evidenceOf(row.sessions)
      if (evidence.length === 0) {
        drop('unevidenced')
        continue
      }
      identity = `confirm\u001f${target.toLowerCase()}`
      item = { kind: 'confirm', key, ...(observationId ? { observationId } : { factId: factId! }), evidence }
    } else if (row?.kind === 'contradict') {
      if (typeof row.factId !== 'string' || !UUID_RE.test(row.factId)) {
        drop('malformed')
        continue
      }
      const evidence = evidenceOf(row.sessions)
      if (evidence.length === 0) {
        drop('unevidenced')
        continue
      }
      // A correction that cannot stand is left out; the evidence against the fact still counts.
      const stated = recordOf(row.correction)
      const text = stated ? sentence(stated.text, HANDBOOK_OBSERVATION_MAX_BYTES) : undefined
      const source = text && typeof text !== 'string' ? await sourceFor(evidence, stated?.source) : undefined
      const date = dateOf(stated?.date)
      identity = `contradict\u001f${row.factId.toLowerCase()}`
      item = {
        kind: 'contradict',
        key,
        factId: row.factId,
        evidence,
        ...(text && typeof text !== 'string' && source
          ? { correction: { text: text.text, source, ...(date ? { date } : {}) } }
          : {})
      }
    }
    if (!item || !identity) {
      drop('malformed')
      continue
    }
    if (seen.has(identity)) {
      drop('duplicate')
      continue
    }
    // The wire schema is the last word: an item it would refuse is not sent.
    const checked = HandbookObservationItem.safeParse(item)
    if (!checked.success) {
      drop('malformed')
      continue
    }
    seen.add(identity)
    result.items.push(checked.data)
  }
  return result
}

/** One line for the log: counts only, never a sentence. */
export function describeChecked(checked: CheckedObservations): string {
  const drops = OBSERVATION_DROPS.filter((drop) => checked.dropped[drop] > 0).map(
    (drop) => `${drop} ${checked.dropped[drop]}`
  )
  return [
    `${checked.items.length} kept`,
    ...(checked.masked ? [`${checked.masked} masked`] : []),
    ...(drops.length ? [`dropped: ${drops.join(', ')}`] : []),
    ...(checked.unknownSessions ? [`${checked.unknownSessions} unknown sessions cited`] : [])
  ].join('; ')
}
