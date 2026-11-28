import { resolve } from 'node:path'
import type { AfterAllExtensionHookContext, EvaluateResult } from 'promptfoo'
import { atomicWrite } from '../../packages/daemon/src/evaluation/index.js'
import { addonEffects, scoreAddonTrial, type AddonMeasurement } from '../addon-outcomes.js'

export const EVALUATION_SUMMARY_SCHEMA_VERSION = 'agentconnect.eval-summary/v2' as const

interface TrialEvidence extends AddonMeasurement {
  provider: string
  treatment: string
  status: string
  runId?: string
  artifacts?: Record<string, string>
}

interface TreatmentSummary {
  meanScore?: number
  validTrials: number
  statuses: Record<string, number>
  trials: TrialEvidence[]
}

function treatmentOf(result: EvaluateResult): string | undefined {
  const treatment = result.response?.metadata?.treatment
  return treatment && typeof treatment === 'object' && typeof treatment.name === 'string' ? treatment.name : undefined
}

function caseOf(result: EvaluateResult): string | undefined {
  return typeof result.response?.metadata?.caseId === 'string' ? result.response.metadata.caseId : undefined
}

function mean(values: number[]): number | undefined {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined
}

// Write content-free trial evidence and paired effects beside the restricted run artifacts.
export async function afterAll(context: AfterAllExtensionHookContext): Promise<void> {
  const grouped = new Map<string, Map<string, TrialEvidence[]>>()
  const unassignedStatuses = new Map<string, number>()
  for (const result of context.results) {
    const caseId = caseOf(result)
    const treatment = treatmentOf(result)
    const measurement = scoreAddonTrial(result.response?.metadata?.status, result, result.testCase?.metadata?.feature)
    if (!caseId || !treatment) {
      const metadata = result.response?.metadata
      const provider = result.provider.label ?? result.provider.id
      if (
        metadata?.schemaVersion === 'agentconnect.promptfoo/v1' ||
        ['raw-acp', 'daemon-core', 'memory-only'].includes(provider ?? '')
      ) {
        unassignedStatuses.set(measurement.status, (unassignedStatuses.get(measurement.status) ?? 0) + 1)
      }
      continue
    }
    const artifacts = result.response?.metadata?.artifacts
    const evidence: TrialEvidence = {
      provider: result.provider.label ?? result.provider.id ?? 'unknown',
      treatment,
      ...measurement,
      ...(typeof result.response?.metadata?.runId === 'string' ? { runId: result.response.metadata.runId } : {}),
      ...(artifacts && typeof artifacts === 'object' ? { artifacts: artifacts as Record<string, string> } : {})
    }
    const byTreatment = grouped.get(caseId) ?? new Map<string, TrialEvidence[]>()
    const trials = byTreatment.get(treatment) ?? []
    trials.push(evidence)
    byTreatment.set(treatment, trials)
    grouped.set(caseId, byTreatment)
  }
  if (grouped.size === 0 && unassignedStatuses.size === 0) return

  const cases = Object.fromEntries(
    [...grouped.entries()].map(([caseId, treatmentTrials]) => {
      const treatments = Object.fromEntries(
        [...treatmentTrials.entries()].map(([treatment, trials]) => {
          const validScores = trials.flatMap((trial) => (trial.score === undefined ? [] : [trial.score]))
          const statuses: Record<string, number> = {}
          for (const trial of trials) statuses[trial.status] = (statuses[trial.status] ?? 0) + 1
          const summary: TreatmentSummary = {
            ...(mean(validScores) !== undefined ? { meanScore: mean(validScores) } : {}),
            validTrials: validScores.length,
            statuses,
            trials
          }
          return [treatment, summary]
        })
      )
      const pairs = addonEffects(treatmentTrials)
      return [
        caseId,
        {
          treatments,
          pairs,
          deltas: Object.fromEntries(
            Object.entries(pairs).flatMap(([axis, effect]) =>
              effect.delta === undefined ? [] : [[axis, effect.delta]]
            )
          )
        }
      ]
    })
  )
  const defaultPath = resolve(
    process.env.AGENTCONNECT_EVAL_ARTIFACT_ROOT?.trim() || '.artifacts/evaluation',
    'promptfoo',
    context.evalId,
    'paired-summary.json'
  )
  const outputPath = resolve(process.env.AGENTCONNECT_EVAL_SUMMARY_PATH?.trim() || defaultPath)
  atomicWrite(
    outputPath,
    `${JSON.stringify(
      {
        schemaVersion: EVALUATION_SUMMARY_SCHEMA_VERSION,
        evalId: context.evalId,
        generatedAt: new Date().toISOString(),
        unassignedStatuses: Object.fromEntries(unassignedStatuses),
        cases
      },
      null,
      2
    )}\n`
  )
  console.log(`AgentConnect paired summary: ${outputPath}`)
}
