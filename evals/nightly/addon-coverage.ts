import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse } from 'yaml'
import type { SuiteRun, Trial } from './summary.ts'

interface AddonCase {
  caseId: string
  treatments: string[]
  repeats: number
}

interface CaseSpec {
  providers?: string[]
  vars: { case: string } & Record<string, unknown>
  options?: { repeat?: number; disableVarExpansion?: boolean }
}

export function loadAddonManifest(configPath: string, repeat: number): AddonCase[] {
  const config = parse(readFileSync(configPath, 'utf8'))
  const tests: CaseSpec[] =
    typeof config.tests === 'string' && config.tests.startsWith('file://')
      ? parse(readFileSync(resolve(dirname(configPath), config.tests.slice('file://'.length)), 'utf8'))
      : config.tests
  const providers: { label: string; config?: { name?: string; treatment?: { name: string } } }[] = config.providers
  const treatmentsByLabel = new Map(
    providers.map(({ label, config }) => [label, config?.treatment?.name ?? config?.name ?? label])
  )
  if (!Array.isArray(tests) || !tests.length) throw new Error('The add-on evaluation config has no cases')
  const caseIds = new Set<string>()
  return tests.map((test) => {
    const { id } = JSON.parse(test.vars.case)
    const selected = test.providers ?? [...treatmentsByLabel.keys()]
    const treatments = selected
      .map((label) => treatmentsByLabel.get(label))
      .filter((name): name is string => Boolean(name))
    if (typeof id !== 'string' || !id || !treatments.length || treatments.length !== selected.length) {
      throw new Error('The add-on evaluation config contains a case without a valid id or provider selection')
    }
    if (caseIds.has(id) || new Set(treatments).size !== treatments.length) {
      throw new Error(`The add-on evaluation case ${id} has an ambiguous case or provider id`)
    }
    caseIds.add(id)
    const variants = test.options?.disableVarExpansion
      ? 1
      : Object.values(test.vars).reduce<number>(
          (count, value) => (Array.isArray(value) && typeof value[0] === 'string' ? count * value.length : count),
          1
        )
    return { caseId: id, treatments, repeats: (test.options?.repeat ?? repeat) * variants }
  })
}

export interface AddonCoverageGap {
  caseId: string
  expectedRepeats: number
  reportedByTreatment: Record<string, number>
  completeRepeats: number
  validRepeats: number
}

export interface AddonCoverage {
  gaps: AddonCoverageGap[]
  unexpectedRows: number
}

// Every repetition needs exactly one reported row per configured arm; invalid outcomes remain outside the score.
export function verifyAddonRun(
  manifest: readonly AddonCase[],
  trials: readonly Trial[],
  exitStatus: number | null
): SuiteRun {
  const gaps: AddonCoverageGap[] = []
  let accounted = 0
  for (const { caseId, treatments, repeats } of manifest) {
    const rows = trials.filter((trial) => trial.caseId === caseId && treatments.includes(trial.treatment ?? ''))
    accounted += rows.length
    const byRepeat = new Map<number, Trial[]>()
    for (const trial of rows) {
      if (trial.testIdx === undefined) continue
      const group = byRepeat.get(trial.testIdx) ?? []
      group.push(trial)
      byRepeat.set(trial.testIdx, group)
    }
    const complete = [...byRepeat.values()].filter(
      (group) =>
        group.length === treatments.length && new Set(group.map((trial) => trial.treatment)).size === treatments.length
    )
    const validRepeats = complete.filter((group) => group.every((trial) => trial.valid)).length
    const completeRepeats = complete.length
    if (completeRepeats !== repeats || rows.length !== repeats * treatments.length || validRepeats === 0) {
      const reported = treatments.map((treatment) => [
        treatment,
        rows.filter((trial) => trial.treatment === treatment).length
      ])
      gaps.push({
        caseId,
        expectedRepeats: repeats,
        reportedByTreatment: Object.fromEntries(reported),
        completeRepeats,
        validRepeats
      })
    }
  }
  // Promptfoo uses 100 for completed evaluations with errors; the per-trial outcomes account for that exit.
  const expectedTestFailure = exitStatus === 100 && trials.some((trial) => !trial.valid || !trial.met)
  return {
    suite: 'addons',
    results: trials.length > 0,
    addonCoverage: { gaps, unexpectedRows: trials.length - accounted },
    ...(exitStatus !== 0 && !expectedTestFailure ? { apparatusFailed: true } : {})
  }
}
