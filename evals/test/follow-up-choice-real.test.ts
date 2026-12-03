// Follow-up choice on a real subject (#4577): reported, never asserted; not in CI — see evals/README.md "Real-model scenarios".
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { atomicWrite } from '../../packages/daemon/src/evaluation/index.js'
import {
  FOLLOW_UP_SCENARIOS,
  TEAM_ASSISTANT_ROLE,
  readRunEvents,
  runFollowUpChoice,
  scoreFollowUpChoice,
  type FollowUpChoiceScore
} from '../response-choice/follow-up-choice.js'

const subjectRoot = process.env.AGENTCONNECT_EVAL_SUBJECT_ROOT?.trim()
const templateAgents = (process.env.AGENTCONNECT_EVAL_GAME_TEMPLATE_AGENTS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
const configured = Boolean(subjectRoot) && templateAgents.length > 0
const TRIALS = Number(process.env.AGENTCONNECT_EVAL_TRIALS ?? '3')
// Comma-separated scenario ids; every scenario when unset.
const ONLY = (process.env.AGENTCONNECT_EVAL_FOLLOW_UP_SCENARIOS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
const ARTIFACT_DIR = join(process.cwd(), '.artifacts', 'evaluation', 'follow-up-choice')

interface TrialRecord {
  scenario: string
  trial: number
  status: string
  valid: boolean
  errorCode?: string
  metrics?: FollowUpChoiceScore['metrics']
  /** Per line: the modes `followUp` was called with, how often `stopTask` was, how often a schedule was saved and the other tools' names; no message text. */
  lines?: {
    index: number
    followUpModes: string[]
    stopTaskCalls: number
    scheduleCalls: number
    scheduleEndCalls: number
    otherTools: string[]
    met: boolean
  }[]
}

const results: TrialRecord[] = []

afterAll(() => {
  if (results.length === 0) return
  mkdirSync(ARTIFACT_DIR, { recursive: true, mode: 0o700 })
  // Counts and modes only: replies stay in each trial's own artifact directory.
  const summary = { generatedAt: new Date().toISOString(), trials: results.length, records: results }
  atomicWrite(join(ARTIFACT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  console.log(JSON.stringify(results, null, 2))
})

describe.skipIf(!configured)('follow-up choice — real subject', () => {
  for (const [scenario, lines] of Object.entries(FOLLOW_UP_SCENARIOS)) {
    if (ONLY.length > 0 && !ONLY.includes(scenario)) continue
    for (let trial = 1; trial <= TRIALS; trial += 1) {
      it(
        `${scenario} · trial ${trial}`,
        async () => {
          const result = await runFollowUpChoice({
            seed: trial,
            lines,
            artifactDir: join(ARTIFACT_DIR, scenario, `trial-${trial}`),
            subject: { kind: 'real', subjectRoot: subjectRoot!, templateAgentIds: templateAgents },
            agentDescription: TEAM_ASSISTANT_ROLE
          })
          const score = scoreFollowUpChoice(result.verdict, readRunEvents(result.paths.events))
          results.push({
            scenario,
            trial,
            status: result.status,
            valid: result.valid && result.verdict.refereeConsistent === true && score.valid,
            // A line with no started turn (the runtime failed before the model ran) measured nothing.
            ...(result.error ? { errorCode: result.error.code } : score.valid ? {} : { errorCode: 'TURN_NOT_STARTED' }),
            metrics: score.metrics,
            lines: score.lines.map(
              ({ index, followUpModes, stopTaskCalls, scheduleCalls, scheduleEndCalls, otherTools, met }) => ({
                index,
                followUpModes,
                stopTaskCalls,
                scheduleCalls,
                scheduleEndCalls,
                otherTools,
                met
              })
            )
          })
          // Apparatus only: every line must reach the agent and its turn must be in the events.
          expect(result.error).toBeUndefined()
          expect(result.verdict.refereeConsistent).toBe(true)
          expect(score.valid).toBe(true)
        },
        10 * 60_000 + 120_000
      )
    }
  }
})
