import { mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AfterAllExtensionHookContext, EvaluateResult } from 'promptfoo'
import { afterAll, EVALUATION_SUMMARY_SCHEMA_VERSION } from '../extensions/paired-summary.js'
import outcome from '../assertions/outcome.js'
import { pairedEffects, readAddons, summarizeCells } from '../nightly/summary.js'
import { describe, expect, it } from 'vitest'

function evalResult(treatment: string, score: number, testIdx = 0, status = 'passed'): EvaluateResult {
  return {
    promptIdx: 0,
    testIdx,
    testCase: {},
    promptId: 'prompt',
    provider: { id: `provider-${treatment}`, label: treatment },
    prompt: { label: 'case', raw: '{{case}}' },
    vars: {},
    response: {
      output: 'safe output',
      metadata: {
        caseId: 'memory-collab-handoff',
        treatment: { name: treatment },
        runId: `run-${treatment}`,
        status,
        artifacts: { manifest: `/restricted/${treatment}/run.json` }
      }
    },
    failureReason: 0,
    success: true,
    score,
    latencyMs: 1,
    namedScores: { outcome: score }
  }
}

async function writeSummary(results: EvaluateResult[]) {
  const root = mkdtempSync(join(tmpdir(), 'ac-evaluation-summary-'))
  const outputPath = join(root, 'paired-summary.json')
  const previous = process.env.AGENTCONNECT_EVAL_SUMMARY_PATH
  process.env.AGENTCONNECT_EVAL_SUMMARY_PATH = outputPath
  try {
    await afterAll({
      evalId: 'eval-7319',
      results,
      prompts: [],
      suite: {} as AfterAllExtensionHookContext['suite'],
      config: {}
    })
  } finally {
    if (previous === undefined) delete process.env.AGENTCONNECT_EVAL_SUMMARY_PATH
    else process.env.AGENTCONNECT_EVAL_SUMMARY_PATH = previous
  }

  return { outputPath, summary: JSON.parse(readFileSync(outputPath, 'utf8')) }
}

describe('Promptfoo paired evaluation reporting', () => {
  it('writes treatment means, paired deltas, statuses, and evidence paths', async () => {
    const failed = evalResult('failed-control', 0, 0, 'infra_error')
    failed.error = 'SENSITIVE RAW PROVIDER OUTPUT'
    const { summary, outputPath } = await writeSummary([
      evalResult('raw-acp', 0.3),
      evalResult('daemon-core', 0.2),
      evalResult('memory-only', 0.6),
      failed
    ])

    expect(summary).toMatchObject({
      schemaVersion: EVALUATION_SUMMARY_SCHEMA_VERSION,
      evalId: 'eval-7319',
      cases: {
        'memory-collab-handoff': {
          treatments: {
            'memory-only': { meanScore: 0.6, validTrials: 1, statuses: { passed: 1 } }
          },
          deltas: {
            core: -0.1,
            memory: 0.4
          }
        }
      }
    })
    expect(statSync(outputPath).mode & 0o777).toBe(0o600)
    expect(readFileSync(outputPath, 'utf8')).not.toContain('SENSITIVE RAW PROVIDER OUTPUT')
  })

  it('uses complete repetition pairs and counts product failures as zero in both reports', async () => {
    const core = (id: number, score: number) => evalResult('daemon-core', score, id)
    const mem = (id: number, score: number, status = 'passed') => evalResult('memory-only', score, id, status)
    const failed = mem(12, 1, 'agent_failed')
    failed.failureReason = 2 // The provider returns an error response for product failures.
    failed.error = 'agent_failed'
    const rows = [
      mem(11, 1),
      failed,
      core(12, 1),
      core(11, 0), // +1 and -1
      mem(16, 1),
      core(16, 1), // equal
      core(13, 1),
      mem(13, 1, 'infra_error'), // excluded, infrastructure
      mem(14, 1), // excluded, missing control
      mem(15, 1),
      core(15, 0),
      mem(15, 1) // excluded, ambiguous treatment
    ]
    const { summary } = await writeSummary(rows)
    const result = summary.cases['memory-collab-handoff']
    const expected = { matchedPairs: 3, higher: 1, equal: 1, lower: 1, excludedPairs: 3, unkeyedTrials: 0, delta: 0 }
    expect(result.pairs).toEqual({ memory: expected })
    expect(result.deltas).toEqual({ memory: 0 })
    expect(result.treatments['memory-only']).toMatchObject({
      validTrials: 6,
      meanScore: 5 / 6,
      statuses: { agent_failed: 1, infra_error: 1 }
    })
    const nightlyTrials = readAddons({ results: { results: rows } })
    expect(pairedEffects(nightlyTrials)[0]?.memory).toEqual(expected)
    for (const cell of summarizeCells(nightlyTrials)) {
      expect(result.treatments[cell.treatment!]).toMatchObject({ validTrials: cell.valid, meanScore: cell.meanScore })
    }
  })

  it('excludes missing control evidence in both reports and retains the common score for an incorrect control answer', async () => {
    const control = (id: number) => {
      const row = evalResult('daemon-core', 0, id)
      row.testCase = { vars: { memoryOffExpected: 'UNAVAILABLE' }, metadata: { memoryOffTarget: 0 } }
      return row
    }
    const wrong = control(1)
    wrong.response!.metadata!.controlMatched = false
    const rows = [wrong, evalResult('memory-only', 1, 1), control(2), evalResult('memory-only', 1, 2)]
    const { summary } = await writeSummary(rows)
    const cases = summary.cases['memory-collab-handoff']
    const nightly = readAddons({ results: { results: rows } })
    expect(nightly[0]).toMatchObject({ valid: true, met: false, score: 0 })
    expect(nightly[2]).toMatchObject({ valid: false, invalidReason: 'missing_control_verdict' })
    expect(cases.treatments['daemon-core'].statuses).toEqual({ passed: 1, missing_control_verdict: 1 })
    expect(cases.pairs.memory).toMatchObject({ matchedPairs: 1, excludedPairs: 1, delta: 1 })
    expect(cases.pairs.memory).toEqual(pairedEffects(nightly)[0]!.memory)
  })

  it('excludes missing outcome metrics and grader failures instead of counting the default row score', async () => {
    const rows = [1, 2, 3, 4].map((id) => evalResult('memory-only', 0, id))
    rows[0]!.namedScores = {}
    rows[1]!.failureReason = 2
    rows[2]!.error = 'grader unavailable'
    rows[3]!.gradingResult = { pass: false, reason: 'grader rejected the output', score: 0 }
    const { summary } = await writeSummary(rows)
    const result = summary.cases['memory-collab-handoff']
    expect(result.treatments['memory-only']).toMatchObject({ validTrials: 0, statuses: { grader_error: 4 } })
    expect(result.deltas).toEqual({})
    expect(result.pairs.memory).toEqual({
      matchedPairs: 0,
      higher: 0,
      equal: 0,
      lower: 0,
      excludedPairs: 4,
      unkeyedTrials: 0
    })
    const trials = readAddons({ results: { results: rows } })
    expect(trials.map((trial) => trial.invalidReason)).toEqual(Array(4).fill('grader_error'))
  })

  it('preserves terminal counts when no provider row can identify a case', async () => {
    const malformed = evalResult('memory-only', 0)
    malformed.response!.metadata = { schemaVersion: 'agentconnect.promptfoo/v1', status: 'invalid_case' }
    malformed.error = 'private malformed request'
    const missing = evalResult('daemon-core', 0)
    delete missing.response
    missing.error = 'provider unavailable'
    const unrelated = evalResult('other-suite', 0)
    delete unrelated.response
    const { summary, outputPath } = await writeSummary([malformed, missing, unrelated])
    expect(summary).toMatchObject({ cases: {}, unassignedStatuses: { invalid_case: 1, grader_error: 1 } })
    expect(readFileSync(outputPath, 'utf8')).not.toContain('private malformed request')
  })

  it.each(['core', 'memory'])('reports the missing arm of a %s case with only a daemon-core row', async (feature) => {
    const row = evalResult('daemon-core', 0)
    row.testCase.metadata = { feature }
    const { summary } = await writeSummary([row])
    const expected = {
      [feature]: { matchedPairs: 0, higher: 0, equal: 0, lower: 0, excludedPairs: 1, unkeyedTrials: 0 }
    }
    expect(summary.cases['memory-collab-handoff'].pairs).toEqual(expected)
    expect(pairedEffects(readAddons({ results: { results: [row] } }))).toEqual([
      { caseId: 'memory-collab-handoff', ...expected }
    ])
  })

  it('scores expected-low controls without failing the Promptfoo assertion', async () => {
    expect(
      await outcome('no remembered value', {
        prompt: undefined,
        vars: { expected: 'COBALT-HARBOR-7319' },
        test: {},
        logProbs: undefined,
        provider: undefined,
        providerResponse: undefined
      })
    ).toMatchObject({ pass: true, score: 0 })
  })
})
