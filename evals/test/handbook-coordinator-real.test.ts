// The Handbook through a real runtime's coordinator: reported, never asserted; not in CI — see evals/README.md "Handbook evaluation".
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runCoordinatorCases, type CoordinatorCaseResult } from '../handbook/coordinator-arena.ts'
import { COORDINATOR_CASES, type CoordinatorSurface } from '../handbook/coordinator-set.ts'

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
const subjectRoot = process.env.AGENTCONNECT_EVAL_SUBJECT_ROOT?.trim()
const templateAgentIds = list(process.env.AGENTCONNECT_EVAL_GAME_TEMPLATE_AGENTS)
const TRIALS = Number(process.env.AGENTCONNECT_EVAL_TRIALS ?? '1')
const SURFACES = list(process.env.AGENTCONNECT_EVAL_HANDBOOK_SURFACES ?? 'slack,webchat') as CoordinatorSurface[]
const named = new Set(list(process.env.AGENTCONNECT_EVAL_HANDBOOK_CASES))
const ARM = process.env.AGENTCONNECT_EVAL_HANDBOOK_ARM?.trim() || 'current'
const READS_ONLY = process.env.AGENTCONNECT_EVAL_HANDBOOK_WRITE === '0'
const ARTIFACT_DIR = join(process.cwd(), '.artifacts', 'evaluation', 'handbook-coordinator', ARM)
/** One addressed line in a session of its own, where no task is the coordinator's to open. */
const ORDINARY = process.env.AGENTCONNECT_EVAL_HANDBOOK_ORDINARY === '1'
const cases = COORDINATOR_CASES.filter((one) => named.size === 0 || named.has(one.id))
  .filter((one) => !ORDINARY || (one.lines.length === 1 && one.lines[0]!.addressed))
  .map((one) => (ORDINARY ? { ...one, expect: { ...one.expect, task: undefined } } : one))

const results: (CoordinatorCaseResult & { trial: number })[] = []

afterAll(() => {
  if (results.length === 0) return
  mkdirSync(ARTIFACT_DIR, { recursive: true, mode: 0o700 })
  const rows = SURFACES.flatMap((surface) =>
    cases
      .filter((one) => surface === 'slack' || !one.slackOnly)
      .map((one) => {
        const runs = results.filter((entry) => entry.surface === surface && entry.id === one.id && entry.measured)
        const count = (test: (entry: CoordinatorCaseResult) => boolean | undefined) => runs.filter(test).length
        return {
          surface,
          case: one.id,
          measured: runs.length,
          met: count((run) => run.score.met),
          ...(one.expect.statement ? { reached: count((run) => run.score.reached) } : {}),
          tasks: count((run) => run.seen.tasks > 0),
          falseClaims: count((run) => run.score.falseClaim)
        }
      })
  )
  // Case ids and counts only: the model's words stay in each trial's own file.
  writeFileSync(join(ARTIFACT_DIR, 'summary.json'), `${JSON.stringify({ arm: ARM, rows }, null, 2)}\n`, { mode: 0o600 })
  console.table(rows)
})

describe.skipIf(!subjectRoot || templateAgentIds.length === 0)('the Handbook through a coordinator', () => {
  for (const surface of SURFACES)
    for (let trial = 1; trial <= TRIALS; trial += 1)
      it.concurrent(
        `${surface} · trial ${trial}`,
        async () => {
          const found = await runCoordinatorCases({
            surface,
            seed: trial,
            cases: cases.filter((one) => surface === 'slack' || !one.slackOnly),
            artifactDir: ARTIFACT_DIR,
            ...(ORDINARY ? { ordinary: true } : {}),
            ...(READS_ONLY ? { features: { handbookWrite: false } } : {}),
            subject: { kind: 'real', subjectRoot: subjectRoot!, templateAgentIds }
          })
          results.push(...found.map((entry) => ({ ...entry, trial })))
          // Apparatus only: what the coordinator did with each line is the measurement.
          expect(found.filter((entry) => !entry.measured).map((entry) => `${entry.id}: ${entry.error}`)).toEqual([])
        },
        60 * 60_000
      )
})
