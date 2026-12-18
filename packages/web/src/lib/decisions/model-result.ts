// Pure projections of a Jev answer into the Model result distribution (decisions.md §9.5).

import type { DecisionAnswer, DecisionCondition, DecisionQuestion } from '@agentconnect.md/protocol/decision'

export interface DistributionRow {
  key: string
  label: string
  /** The option's criterion text from the frozen question, when the snapshot kept it. */
  description: string | null
  probability: number
  /** The option Jev answered with; a continuous score has none. */
  chosen: boolean
  /** The option that made the consumer act: a matched choice key, or the side of a matched Boolean answer. */
  triggers: boolean
  /** Every frozen threshold for this choice option (a gate has one; routing rules may add several), drawn as ticks. */
  thresholds: number[]
  /** A score level inside the frozen condition's interval. */
  inRange: boolean
}

/** One bar per option, in the question's criteria order, marking what Jev chose and what triggered. */
export function distributionRows(input: {
  question: DecisionQuestion | null
  answer: DecisionAnswer
  condition?: DecisionCondition | null
  /** Choice thresholds per option from frozen routing rules, used instead of a gate condition. */
  ruleThresholds?: ReadonlyMap<string, readonly number[]>
  matchedKeys: readonly string[]
  /** Whether the answer made the consumer act (a gate trigger or a matched routing rule). */
  matched: boolean
  words: { yes: string; no: string }
}): DistributionRow[] {
  const { question, answer, condition, ruleThresholds, matchedKeys, matched, words } = input
  if (answer.type === 'boolean') {
    const criteria = question?.type === 'boolean' ? question.criteria : null
    return [true, false].map((value) => ({
      key: String(value),
      label: value ? words.yes : words.no,
      description: criteria ? criteria[value ? 'true' : 'false'] : null,
      probability: value ? answer.probability : 1 - answer.probability,
      chosen: answer.value === value,
      triggers: matched && answer.value === value,
      thresholds: [],
      inRange: false
    }))
  }
  if (answer.type === 'choice') {
    const criteria = question?.type === 'choice' ? question.criteria : {}
    const keys = [...new Set([...Object.keys(criteria), ...Object.keys(answer.probabilities)])]
    const gate = condition?.type === 'choice' ? condition.thresholds : {}
    const thresholdsOf = (key: string): number[] => {
      if (ruleThresholds) return [...new Set(ruleThresholds.get(key) ?? [])].sort((a, b) => a - b)
      return gate[key] === undefined ? [] : [gate[key]]
    }
    return keys.map((key) => ({
      key,
      label: key,
      description: criteria[key] ?? null,
      probability: answer.probabilities[key] ?? 0,
      chosen: answer.value === key,
      triggers: matchedKeys.includes(key),
      thresholds: thresholdsOf(key),
      inRange: false
    }))
  }
  // A score is continuous, so no level is the answer or the trigger; the summary line carries the value itself.
  const criteria = question?.type === 'score' ? question.criteria : []
  const last = answer.probabilities.length - 1
  return answer.probabilities.map((probability, level) => ({
    key: String(level),
    label: String(level),
    description: criteria[level] ?? null,
    probability,
    chosen: false,
    triggers: false,
    thresholds: [],
    inRange:
      condition?.type === 'score' &&
      level >= condition.min &&
      (level < condition.max || (level === condition.max && condition.max === last))
  }))
}

/** The model line: the requested id, and the id that actually ran when an alias resolved elsewhere. */
export function modelLine(requested: string, actual: string | null | undefined): string {
  return actual && actual !== requested ? `${requested} → ${actual}` : requested
}

/** Seqs of evaluations (newest first) answered by another version than the previous one for the same Decision and model. */
export function modelChanges(
  records: ReadonlyArray<{ seq: number; decisionId: string; requestedModel: string; actualModel: string | null }>
): Set<number> {
  const changed = new Set<number>()
  const older = new Map<string, string>()
  for (const record of [...records].reverse()) {
    if (!record.actualModel) continue
    const key = `${record.decisionId}\u0000${record.requestedModel}`
    const previous = older.get(key)
    if (previous !== undefined && previous !== record.actualModel) changed.add(record.seq)
    older.set(key, record.actualModel)
  }
  return changed
}

/** Raw provider JSON indented for reading; a body that does not parse is shown as it arrived. */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}
