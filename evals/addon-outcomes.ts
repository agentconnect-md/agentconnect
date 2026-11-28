// Shared by the Promptfoo extension and the nightly CLI (which loads native TypeScript).
export interface AddonMeasurement {
  testIdx?: number
  feature?: 'core' | 'memory'
  score?: number
}

export interface PairedEffect {
  matchedPairs: number
  higher: number
  equal: number
  lower: number
  excludedPairs: number
  unkeyedTrials: number
  delta?: number
}

const AXES = {
  core: ['raw-acp', 'daemon-core'],
  memory: ['daemon-core', 'memory-only']
} as const

export type AddonEffects = Partial<Record<keyof typeof AXES, PairedEffect>>

interface AddonResultRow {
  testCase?: unknown
  response?: unknown
  error?: unknown
  failureReason?: unknown
  gradingResult?: unknown
  namedScores?: unknown
  testIdx?: unknown
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

// The outcome assertion passes even at zero. A failed assertion or missing named metric did not measure an outcome.
export function scoreAddonTrial(
  row: AddonResultRow,
  treatment: string | undefined
): AddonMeasurement & { status: string; controlMatched?: boolean } {
  const testCase = record(row.testCase)
  const feature = record(testCase.metadata).feature
  const metadata = record(record(row.response).metadata)
  const status = typeof metadata.status === 'string' ? metadata.status : 'passed'
  const { testIdx, namedScores, gradingResult } = row
  const identity: AddonMeasurement = {}
  if (typeof testIdx === 'number' && Number.isSafeInteger(testIdx) && testIdx >= 0) identity.testIdx = testIdx
  if (feature === 'core' || feature === 'memory') identity.feature = feature
  if (status === 'agent_failed' || status === 'safety_failed') return { status, score: 0, ...identity }
  if (status !== 'passed') return { status, ...identity }
  const outcome =
    namedScores && typeof namedScores === 'object' && 'outcome' in namedScores ? namedScores.outcome : undefined
  const failed =
    gradingResult && typeof gradingResult === 'object' && 'pass' in gradingResult && gradingResult.pass === false
  if (row.error || row.failureReason || failed || typeof outcome !== 'number' || !Number.isFinite(outcome)) {
    return { status: 'grader_error', ...identity }
  }
  if (treatment === 'daemon-core' && record(testCase.vars).memoryOffExpected !== undefined) {
    if (typeof metadata.controlMatched !== 'boolean') return { status: 'missing_control_verdict', ...identity }
    return { status, score: outcome, controlMatched: metadata.controlMatched, ...identity }
  }
  return { status, score: outcome, ...identity }
}

// A missing or duplicate side cannot establish a pair, even when the two arm means happen to coincide.
function pairedEffect(control: readonly AddonMeasurement[], treatment: readonly AddonMeasurement[]): PairedEffect {
  const pairs = new Map<number, { control?: number; treatment?: number }>()
  let unkeyedTrials = 0
  for (const [side, trials] of [
    ['control', control],
    ['treatment', treatment]
  ] as const) {
    for (const trial of trials) {
      if (trial.testIdx === undefined) {
        unkeyedTrials++
        continue
      }
      const pair = pairs.get(trial.testIdx) ?? {}
      pair[side] = side in pair ? undefined : trial.score
      pairs.set(trial.testIdx, pair)
    }
  }
  let sum = 0
  let higher = 0
  let equal = 0
  let lower = 0
  for (const pair of pairs.values()) {
    if (pair.control === undefined || pair.treatment === undefined) continue
    sum += pair.treatment - pair.control
    if (pair.treatment > pair.control) higher++
    else if (pair.treatment < pair.control) lower++
    else equal++
  }
  const matchedPairs = higher + equal + lower
  return {
    matchedPairs,
    higher,
    equal,
    lower,
    excludedPairs: pairs.size - matchedPairs,
    unkeyedTrials,
    ...(matchedPairs ? { delta: Number((sum / matchedPairs).toFixed(12)) } : {})
  }
}

export function addonEffects(groups: ReadonlyMap<string, readonly AddonMeasurement[]>): AddonEffects {
  const effects: AddonEffects = {}
  for (const axis of ['core', 'memory'] as const) {
    const [control, treatment] = AXES[axis]
    // daemon-core participates in both axes, so its presence alone cannot identify a comparison.
    const anchor = axis === 'core' ? control : treatment
    if (groups.has(anchor) || groups.get('daemon-core')?.some((trial) => trial.feature === axis))
      effects[axis] = pairedEffect(groups.get(control) ?? [], groups.get(treatment) ?? [])
  }
  return effects
}
