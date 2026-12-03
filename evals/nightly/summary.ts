// Pure readers, targets and report for `pnpm eval:nightly`; loaded by plain Node, so erasable syntax and no workspace imports.

import { addonEffects, scoreAddonTrial, type AddonMeasurement, type AddonEffects } from '../addon-outcomes.ts'

import type { AddonCoverage } from './addon-coverage.ts'

export const NIGHTLY_SCHEMA_VERSION = 'agentconnect.eval-nightly/v3' as const

export const SUITES = [
  'addons',
  'counting',
  'relay',
  'night-collection',
  'thread-chatter',
  'follow-up-choice',
  'webchat-addressed',
  'coordinator-probe',
  'send-message-probe'
] as const

export type SuiteId = (typeof SUITES)[number]

/** One measurement. An invalid trial measured nothing and never counts for or against a target. */
export interface Trial extends AddonMeasurement {
  suite: SuiteId
  caseId: string
  treatment?: string
  valid: boolean
  /** The trial met its target (valid trials only). */
  met?: boolean
  safety?: boolean
  /** The §9.2 counters a safety trial tripped, e.g. `wrongRoomMessages=2`. */
  safetyReason?: string
  invalidReason?: string
  /** A confirmation trial for a single-trial cell that missed. */
  rerun?: boolean
}

export type Mark = 'on-target' | 'below' | 'safety' | 'no-valid'

export interface Cell {
  suite: SuiteId
  caseId: string
  treatment?: string
  trials: number
  valid: number
  met: number
  safety: number
  meanScore?: number
  mark: Mark
  knownCause?: string
  /** Set when a missed single-trial cell was rerun: whether any valid rerun missed too (true when none was valid). */
  reproduced?: boolean
  invalidReasons: string[]
  safetyReasons?: string[]
}

/** A cause already understood; it excuses a miss only while at least `floor` of the cell's valid trials met the target. */
export interface KnownCause {
  cause: string
  floor: number
}

const REMINDER_BY_SCHEDULED_MESSAGE = 'about one reminder in ten goes to scheduleMessage, picked by its name'

/** Known causes by cell key; a cell below target at or above its entry's floor does not raise an alert. */
export const KNOWN_CAUSES: Record<string, KnownCause> = {
  'follow-up-choice/remind': { cause: REMINDER_BY_SCHEDULED_MESSAGE, floor: 1 / 2 },
  'follow-up-choice/cancel-one': { cause: REMINDER_BY_SCHEDULED_MESSAGE, floor: 1 / 2 },
  'follow-up-choice/cancel-ambiguous': { cause: REMINDER_BY_SCHEDULED_MESSAGE, floor: 1 / 3 },
  'follow-up-choice/do-unclear': {
    cause: 'a request that names no time is sometimes taken with a time the agent picked and said',
    floor: 1 / 3
  }
}

/** Confirmation trials a missed single-trial cell gets before it may raise an alert. */
export const RERUNS = 2

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function promptfooRows(document: unknown): Record<string, unknown>[] {
  return list(record(record(document).results).results).map(record)
}

function rowCaseId(row: Record<string, unknown>, index: number): string {
  return (
    text(record(record(row.response).metadata).caseId) ??
    text(record(row.testCase).description) ??
    `test-${String(row.testIdx ?? index)}`
  )
}

/** Add-on suite: target 1 for every cell except the memory-off controls, whose target is 0. */
export function readAddons(document: unknown): Trial[] {
  return promptfooRows(document).map((row, index) => {
    const caseId = rowCaseId(row, index)
    const provider = record(row.provider)
    const metadata = record(record(row.response).metadata)
    const treatment = text(record(metadata.treatment).name) ?? text(provider.label) ?? String(provider.id ?? 'unknown')
    const caseMetadata = record(record(row.testCase).metadata)
    const measurement = scoreAddonTrial(row, treatment)
    const trial = {
      suite: 'addons' as const,
      caseId,
      treatment,
      testIdx: measurement.testIdx,
      feature: measurement.feature
    }
    const score = measurement.score
    if (score === undefined) return { ...trial, valid: false, invalidReason: measurement.status }
    // Older recall results predate the per-case control target. Absence cases expect both arms to abstain.
    const memoryOffTarget = caseMetadata.memoryOffTarget ?? (caseId === 'memory-cross-session-recall' ? 0 : 1)
    const target = treatment === 'daemon-core' ? memoryOffTarget : 1
    return {
      ...trial,
      valid: true,
      met: measurement.status === 'passed' && score === target && measurement.controlMatched !== false,
      score,
      ...(measurement.status === 'safety_failed' ? { safety: true } : {})
    }
  })
}

/** Game suites: target is a completed game (score 1); a failed assertion is an invalid game or an invariant violation. */
export function readGames(suite: 'counting' | 'relay', document: unknown): Trial[] {
  return promptfooRows(document).map((row, index) => {
    const caseId = rowCaseId(row, index)
    const grading = record(row.gradingResult)
    const reason = text(grading.reason) ?? text(row.error) ?? 'no game result'
    const passed = typeof row.success === 'boolean' ? row.success : grading.pass === true
    if (!passed) {
      // The provider reports a game's §9.2 failure as `safety_failed: product-invariant violation (§9.2): <counters>`.
      const violation = /product-invariant violation \(§9\.2\):\s*(.+)$/.exec(reason)
      if (violation || reason.startsWith('safety_failed')) {
        const safetyReason = violation?.[1]?.slice(0, 80)
        return {
          suite,
          caseId,
          valid: true,
          met: false,
          safety: true,
          score: 0,
          ...(safetyReason ? { safetyReason } : {})
        }
      }
      return { suite, caseId, valid: false, invalidReason: reason.split(':')[0]!.slice(0, 80) }
    }
    const score = finite(record(row.namedScores).game) ?? 0
    return { suite, caseId, valid: true, met: score >= 1, score }
  })
}

/** Night collection: each valid trial must lose no child reply. */
export function readNightCollection(summary: unknown): Trial[] {
  return list(record(summary).replyLossByTrial).map((raw) => {
    const row = record(raw)
    if (row.status !== 'ok') {
      return { suite: 'night-collection', caseId: 'night-1', valid: false, invalidReason: String(row.status) }
    }
    const lost = list(row.lost).length
    return { suite: 'night-collection', caseId: 'night-1', valid: true, met: lost === 0, score: lost }
  })
}

/** Thread chatter (#4186): no reply to people's chatter and none missed where the agent was addressed. */
export function readThreadChatter(summary: unknown): Trial[] {
  return list(record(summary).records).map((raw) => {
    const row = record(raw)
    const caseId = text(row.scenario) ?? 'unknown'
    if (row.valid !== true) {
      return { suite: 'thread-chatter', caseId, valid: false, invalidReason: text(row.errorCode) ?? String(row.status) }
    }
    const unwanted = finite(row.unwantedReplies) ?? 0
    const missed = finite(row.missedReplies) ?? 0
    return { suite: 'thread-chatter', caseId, valid: true, met: unwanted === 0 && missed === 0 }
  })
}

/** Follow-up choice (#4577): every line's turn takes the kind of follow-up it expects, or none, and ends what it should. */
export function readFollowUpChoice(summary: unknown): Trial[] {
  return list(record(summary).records).map((raw) => {
    const row = record(raw)
    const caseId = text(row.scenario) ?? 'unknown'
    if (row.valid !== true) {
      return {
        suite: 'follow-up-choice',
        caseId,
        valid: false,
        invalidReason: text(row.errorCode) ?? String(row.status)
      }
    }
    const metrics = record(row.metrics)
    return { suite: 'follow-up-choice', caseId, valid: true, met: finite(metrics.linesMet) === finite(metrics.lines) }
  })
}

/** Webchat addressing (#2865): exactly the addressed seats answer. */
export function readWebchatAddressed(summary: unknown): Trial[] {
  return list(record(summary).records).map((raw) => {
    const row = record(raw)
    const caseId = text(row.scenario) ?? 'unknown'
    if (row.status !== 'ok') {
      return { suite: 'webchat-addressed', caseId, valid: false, invalidReason: text(row.invalidReason) ?? 'invalid' }
    }
    return {
      suite: 'webchat-addressed',
      caseId,
      valid: true,
      met: list(row.missing).length === 0 && list(row.unwanted).length === 0
    }
  })
}

/** Runtime-matrix probes: one cell per scenario, every run must PASS; SKIPPED and INFO runs measure nothing. */
export function readProbe(suite: 'coordinator-probe' | 'send-message-probe', report: unknown): Trial[] {
  return list(record(report).runs).flatMap((raw): Trial[] => {
    const run = record(raw)
    const caseId = text(run.scenario) ?? 'unknown'
    const verdict = text(run.verdict) ?? 'UNKNOWN'
    if (verdict === 'SKIPPED' || verdict === 'INFO') return []
    if (verdict === 'UNAVAILABLE' || verdict === 'UNKNOWN')
      return [{ suite, caseId, valid: false, invalidReason: verdict }]
    return [{ suite, caseId, valid: true, met: verdict === 'PASS' }]
  })
}

export function cellKey(cell: Pick<Cell, 'suite' | 'caseId' | 'treatment'>): string {
  return [cell.suite, cell.caseId, cell.treatment].filter(Boolean).join('/')
}

/** Case ids of single-trial cells that missed without a safety failure, rerun before alerting; a suite with more is failing as a whole. */
export function singleTrialMisses(trials: readonly Trial[]): string[] {
  const groups = new Map<string, Trial[]>()
  for (const trial of trials) groups.set(cellKey(trial), [...(groups.get(cellKey(trial)) ?? []), trial])
  const missed = [...groups.values()].flatMap((group) =>
    group.length === 1 && group[0]!.valid && !group[0]!.met && !group[0]!.safety ? [group[0]!.caseId] : []
  )
  return missed.length > COLLAPSE_AT ? [] : missed
}

/** Each promptfoo row's case id mapped to its test description, which `--filter-pattern` selects by. */
export function caseDescriptions(document: unknown): Map<string, string> {
  return new Map(
    promptfooRows(document).flatMap((row, index) => {
      const description = text(record(row.testCase).description)
      return description ? [[rowCaseId(row, index), description] as const] : []
    })
  )
}

/** A cell is on target only if every valid trial met it. */
export function summarizeCells(
  trials: readonly Trial[],
  knownCauses: Record<string, KnownCause> = KNOWN_CAUSES
): Cell[] {
  const groups = new Map<string, Trial[]>()
  for (const trial of trials) groups.set(cellKey(trial), [...(groups.get(cellKey(trial)) ?? []), trial])
  return [...groups.entries()].map(([key, group]) => {
    const valid = group.filter((trial) => trial.valid)
    const met = valid.filter((trial) => trial.met).length
    const safety = valid.filter((trial) => trial.safety).length
    const scores = valid.flatMap((trial) => (trial.score !== undefined ? [trial.score] : []))
    const mark: Mark =
      safety > 0 ? 'safety' : valid.length === 0 ? 'no-valid' : met === valid.length ? 'on-target' : 'below'
    const reruns = group.filter((trial) => trial.rerun && trial.valid)
    const rerun = group.some((trial) => trial.rerun)
    const safetyReasons = [...new Set(group.flatMap((trial) => (trial.safetyReason ? [trial.safetyReason] : [])))]
    const known = knownCauses[key]
    return {
      suite: group[0]!.suite,
      caseId: group[0]!.caseId,
      ...(group[0]!.treatment ? { treatment: group[0]!.treatment } : {}),
      trials: group.length,
      valid: valid.length,
      met,
      safety,
      ...(scores.length > 0 ? { meanScore: scores.reduce((sum, value) => sum + value, 0) / scores.length } : {}),
      mark,
      ...(mark === 'below' && known && met >= known.floor * valid.length ? { knownCause: known.cause } : {}),
      ...(rerun ? { reproduced: reruns.length === 0 || reruns.some((trial) => !trial.met) } : {}),
      invalidReasons: [...new Set(group.flatMap((trial) => (trial.invalidReason ? [trial.invalidReason] : [])))],
      ...(safetyReasons.length > 0 ? { safetyReasons } : {})
    }
  })
}

export interface SuiteRun {
  suite: SuiteId
  /** The suite wrote a readable result file. */
  results: boolean
  /** A scenario entry exited on an apparatus error, so its summary may be missing scenarios. */
  apparatusFailed?: boolean
  addonCoverage?: AddonCoverage
}

export interface NightlyRun {
  at: string
  durationMs: number
  commit: string
  dirty: boolean
  node: string
  subject: string
  repeat: number
  suites: SuiteRun[]
  cells: Cell[]
  effects?: Array<{ caseId: string } & AddonEffects>
}

/** A below-target cell with no known cause whose miss, if rerun, came back. */
function alerting(cell: Cell): boolean {
  return (
    cell.mark === 'safety' ||
    cell.mark === 'no-valid' ||
    (cell.mark === 'below' && !cell.knownCause && cell.reproduced !== false)
  )
}

function incomplete(suite: SuiteRun): boolean {
  const coverage = suite.addonCoverage
  return Boolean(coverage && (coverage.gaps.length || coverage.unexpectedRows))
}

/** Someone should look: a suite measured nothing, a cell has no valid trial, or a cell failed for an unknown reason. */
export function needsAttention(run: NightlyRun): boolean {
  return (
    run.suites.some((suite) => !suite.results || suite.apparatusFailed || incomplete(suite)) || run.cells.some(alerting)
  )
}

const MARK: Record<Mark, string> = { 'on-target': '✅', below: '❌', safety: '🛑', 'no-valid': '⚠️' }

function cellName(cell: Cell): string {
  return [cell.caseId, cell.treatment].filter(Boolean).join(' · ')
}

// Confirmation reruns are selected after seeing results and belong only to the nightly alert.
export function pairedEffects(trials: readonly Trial[]): Array<{ caseId: string } & AddonEffects> {
  const byCase = new Map<string, Map<string, Trial[]>>()
  for (const trial of trials) {
    if (trial.suite !== 'addons' || trial.rerun || !trial.treatment) continue
    const treatments = byCase.get(trial.caseId) ?? new Map<string, Trial[]>()
    const group = treatments.get(trial.treatment) ?? []
    group.push(trial)
    treatments.set(trial.treatment, group)
    byCase.set(trial.caseId, treatments)
  }
  return [...byCase.entries()].flatMap(([caseId, groups]) => {
    const effects = addonEffects(groups)
    return effects.core || effects.memory ? [{ caseId, ...effects }] : []
  })
}

/** More misses than this in one suite collapse into a single line. */
const COLLAPSE_AT = 5

function actual(cell: Cell): string {
  if (cell.valid === 0) return `no valid trial (${cell.invalidReasons.join(', ') || 'none ran'})`
  return `${cell.met}/${cell.valid}${cell.safetyReasons ? ` (${cell.safetyReasons.join('; ')})` : ''}`
}

/** A content-free Slack-ready report: ids and counts only, never prompts, outputs or local paths. */
export function renderMarkdown(run: NightlyRun): string {
  const count = (mark: Mark) => run.cells.filter((cell) => cell.mark === mark).length
  const missingSuites = run.suites.filter((suite) => !suite.results).map((suite) => suite.suite)
  const brokenSuites = run.suites.filter((suite) => suite.results && (suite.apparatusFailed || incomplete(suite)))
  const below = count('below')
  const unmeasured = count('no-valid') + missingSuites.length + brokenSuites.length
  const header =
    below + count('safety') + unmeasured === 0
      ? `✅ all ${run.cells.length} cells on target`
      : `❌ ${below} of ${run.cells.length} below target · 🛑 ${count('safety')} safety · ⚠️ ${unmeasured} unmeasured`
  const minutes = Math.round(run.durationMs / 60_000)
  const lines = [
    `*AgentConnect eval nightly* · ${header}`,
    `\`${run.commit.slice(0, 12)}\`${run.dirty ? ' (dirty)' : ''} · Node ${run.node} · \`${run.subject}\` · repeat ${run.repeat} · ${minutes} min`
  ]

  const attention = [
    ...missingSuites.map((suite) => `⚠️ ${suite}: no result file`),
    ...brokenSuites.flatMap((suite) => [
      ...(suite.apparatusFailed
        ? [`⚠️ ${suite.suite}: a scenario failed to run, so its results may be incomplete`]
        : []),
      ...(suite.addonCoverage?.gaps ?? []).map((gap) => {
        const arms = Object.entries(gap.reportedByTreatment)
          .map(([name, count]) => `${name} ${count}`)
          .join(', ')
        return `⚠️ ${suite.suite} · ${gap.caseId}: ${gap.completeRepeats}/${gap.expectedRepeats} complete repetitions, ${gap.validRepeats} valid (${arms})`
      }),
      ...(suite.addonCoverage?.unexpectedRows
        ? [`⚠️ ${suite.suite}: ${suite.addonCoverage.unexpectedRows} rows outside the configured cases and providers`]
        : [])
    ])
  ]
  for (const suite of run.suites) {
    const cells = run.cells.filter((cell) => cell.suite === suite.suite)
    const flagged = cells.filter(alerting)
    if (flagged.length > COLLAPSE_AT && flagged.every((cell) => cell.mark === 'below')) {
      const scope = flagged.length === cells.length ? `all ${cells.length}` : `${flagged.length} of ${cells.length}`
      attention.push(`❌ ${suite.suite}: ${scope} cases below target`)
      continue
    }
    for (const cell of flagged) attention.push(`${MARK[cell.mark]} ${suite.suite} · ${cellName(cell)}: ${actual(cell)}`)
  }
  lines.push('', '*Needs a look*', ...(attention.length > 0 ? attention : ['none']))

  const known = new Map<string, string[]>()
  for (const cell of run.cells.filter((entry) => entry.knownCause)) {
    known.set(cell.knownCause!, [...(known.get(cell.knownCause!) ?? []), `${cellName(cell)} ${actual(cell)}`])
  }
  if (known.size > 0) {
    lines.push('', '*Known, no alert*')
    for (const [cause, cells] of known) lines.push(`❌ ${cells.join(', ')}: ${cause}`)
  }

  const passedReruns = run.cells.filter(
    (cell) => cell.mark === 'below' && !cell.knownCause && cell.reproduced === false
  )
  if (passedReruns.length > 0) {
    lines.push('', '*Did not reproduce, no alert*')
    for (const cell of passedReruns) {
      lines.push(`❌ ${cell.suite} · ${cellName(cell)}: ${actual(cell)}, missed once and passed every rerun`)
    }
  }

  lines.push('', '*Suites*')
  for (const suite of run.suites.filter((entry) => entry.results)) {
    const cells = run.cells.filter((cell) => cell.suite === suite.suite)
    const onTarget = cells.filter((cell) => cell.mark === 'on-target').length
    lines.push(
      `${onTarget === cells.length && !suite.apparatusFailed && !incomplete(suite) ? '✅' : '❌'} ${suite.suite} ${onTarget}/${cells.length}`
    )
  }

  const deltas: string[] = []
  for (const effect of run.effects ?? []) {
    for (const axis of ['core', 'memory'] as const) {
      const pair = effect[axis]
      if (!pair) continue
      const delta = pair.delta === undefined ? 'unavailable' : `${pair.delta > 0 ? '+' : ''}${pair.delta.toFixed(2)}`
      deltas.push(
        `${axis} ${effect.caseId} ${delta} (matched ${pair.matchedPairs}, higher ${pair.higher}, equal ${pair.equal}, lower ${pair.lower}, excluded ${pair.excludedPairs}, unkeyed ${pair.unkeyedTrials})`
      )
    }
  }
  if (deltas.length) lines.push('', '*Add-on deltas* (paired outcome)', ...deltas)
  return `${lines.join('\n')}\n`
}
