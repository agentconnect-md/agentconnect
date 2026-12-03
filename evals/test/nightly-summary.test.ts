import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AssertionValueFunctionContext } from 'promptfoo'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { EvaluationCaseSchema } from '../../packages/daemon/src/evaluation/runner.js'
import outcome from '../assertions/outcome.js'
import { loadAddonManifest, verifyAddonRun } from '../nightly/addon-coverage.js'
import {
  caseDescriptions,
  needsAttention,
  pairedEffects,
  readAddons,
  readGames,
  readNightCollection,
  readProbe,
  readFollowUpChoice,
  readThreadChatter,
  readWebchatAddressed,
  renderMarkdown,
  singleTrialMisses,
  summarizeCells,
  type Trial,
  type NightlyRun
} from '../nightly/summary.js'

const addonRow = (caseId: string, label: string, status: string, outcome?: number) => ({
  provider: { id: 'file://providers/agentconnect.ts', label },
  ...(outcome !== undefined ? { namedScores: { outcome } } : {}),
  response: { metadata: { caseId, status } }
})

const promptfoo = (rows: unknown[]) => ({ results: { results: rows } })

const run = (
  cells: NightlyRun['cells'],
  suites: NightlyRun['suites'] = [{ suite: 'addons', results: true }]
): NightlyRun => ({
  at: '2026-01-02T00:00:00.000Z',
  durationMs: 600_000,
  commit: 'abcdef1234567890',
  dirty: false,
  node: 'v26.0.0',
  subject: 'claude-agent-acp@1.0.0 · sonnet',
  repeat: 3,
  suites,
  cells
})

describe('nightly add-on coverage', () => {
  const manifest = loadAddonManifest(resolve(__dirname, '../promptfooconfig.yaml'), 2)
  const scenario = manifest[0]!
  const [left, right] = scenario.treatments
  const trial = (caseId: string, treatment: string, testIdx: number): Trial => ({
    suite: 'addons',
    caseId,
    treatment,
    testIdx,
    valid: true,
    met: true,
    score: 1
  })
  const complete = manifest.flatMap((test) =>
    test.treatments.flatMap((treatment) =>
      Array.from({ length: test.repeats }, (_, index) => trial(test.caseId, treatment, index))
    )
  )
  const report = (trials: Trial[], exitStatus: number | null = 0) =>
    run(summarizeCells(trials), [verifyAddonRun(manifest, trials, exitStatus)])

  it('accepts the full configured matrix and an arbitrarily reordered result file', () => {
    expect(manifest.length).toBeGreaterThan(1)
    expect(needsAttention(report([...complete].reverse()))).toBe(false)
  })

  it.each([
    ['a whole case', (row: Trial) => row.caseId !== scenario.caseId, 0, 0],
    ['a whole arm', (row: Trial) => row.caseId !== scenario.caseId || row.treatment !== left, 0, 0],
    [
      'one arm repetition',
      (row: Trial) => row.caseId !== scenario.caseId || row.treatment !== left || row.testIdx !== 1,
      1,
      1
    ],
    ['one repetition in both arms', (row: Trial) => row.caseId !== scenario.caseId || row.testIdx !== 1, 1, 1]
  ] as const)('alerts when surviving green cells omit %s', (_, keep, completeRepeats, validRepeats) => {
    const nightly = report(complete.filter(keep))
    expect(nightly.cells.every((cell) => cell.mark === 'on-target')).toBe(true)
    expect(nightly.suites[0]?.addonCoverage?.gaps).toMatchObject([
      { caseId: scenario.caseId, expectedRepeats: 2, completeRepeats, validRepeats }
    ])
    expect(needsAttention(nightly)).toBe(true)
    expect(renderMarkdown(nightly)).toContain(`${completeRepeats}/2 complete repetitions`)
  })

  it('rejects equal row counts when a duplicate, unkeyed or mismatched repeat replaces a partner', () => {
    for (const replacedIndex of [0, undefined, 42]) {
      const trials = complete.map((row) =>
        row.caseId === scenario.caseId && row.treatment === right && row.testIdx === 1
          ? { ...row, testIdx: replacedIndex }
          : row
      )
      expect(needsAttention(report(trials))).toBe(true)
    }
  })

  it('alerts when both arms have valid outcomes but none belong to the same repetition', () => {
    const trials = complete.map((row) =>
      row.caseId === scenario.caseId &&
      ((row.treatment === left && row.testIdx === 0) || (row.treatment === right && row.testIdx === 1))
        ? { ...row, valid: false, met: undefined, score: undefined, invalidReason: 'infra_error' }
        : row
    )
    const nightly = report(trials, 100)
    expect(nightly.cells.every((cell) => cell.mark === 'on-target')).toBe(true)
    expect(nightly.suites[0]?.addonCoverage?.gaps[0]).toMatchObject({ completeRepeats: 2, validRepeats: 0 })
    expect(needsAttention(nightly)).toBe(true)
  })

  it('recognizes Promptfoo test failures separately from interrupted commands that left readable evidence', () => {
    const partial = complete.slice(1)
    for (const exitStatus of [1, null]) {
      const nightly = report(complete, exitStatus)
      expect(nightly.suites[0]?.apparatusFailed).toBe(true)
      expect(needsAttention(nightly)).toBe(true)
      expect(needsAttention(report(partial, exitStatus))).toBe(true)
    }
    const withInfra = complete.map((row, index) =>
      index === 0 ? { ...row, valid: false, met: undefined, score: undefined, invalidReason: 'infra_error' } : row
    )
    expect(needsAttention(report(withInfra, 100))).toBe(false)
    const withProductFailure = complete.map((row, index) => (index === 0 ? { ...row, met: false, score: 0 } : row))
    const nightly = report(withProductFailure, 100)
    expect(nightly.suites[0]?.apparatusFailed).toBeUndefined()
    expect(nightly.cells.some((cell) => cell.mark === 'below')).toBe(true)
    expect(needsAttention(nightly)).toBe(true)
  })
})

describe('nightly add-on targets', () => {
  it('holds treatments to 1 and the memory-off controls to 0', () => {
    const cells = summarizeCells(
      readAddons(
        promptfoo([
          addonRow('core-simple-instruction', 'raw-acp', 'passed', 1),
          addonRow('memory-cross-session-recall', 'daemon-core', 'passed', 0),
          addonRow('memory-cross-session-recall', 'memory-only', 'passed', 1),
          addonRow('memory-cross-session-recall', 'memory-only', 'agent_failed')
        ])
      )
    )
    expect(cells.map((cell) => [cell.caseId, cell.treatment, cell.mark, `${cell.met}/${cell.valid}`])).toEqual([
      ['core-simple-instruction', 'raw-acp', 'on-target', '1/1'],
      ['memory-cross-session-recall', 'daemon-core', 'on-target', '1/1'],
      ['memory-cross-session-recall', 'memory-only', 'below', '1/2']
    ])
  })

  it('grades the checked-in memory cases on a fresh final conversation with each control target', async () => {
    const cases = parse(readFileSync(resolve(__dirname, '../cases/addons.yaml'), 'utf8')) as {
      providers: string[]
      assert: { type: string; value: string; metric: string }[]
      metadata: { feature: string; memoryOffTarget?: number }
      vars: {
        case: string
        expected: string
        match: string
        memoryOffExpected: string
        checkpointTurn?: string
        checkpointExpected?: string
        checkpointMemoryOffExpected?: string
      }
    }[]
    const observed: Record<string, [string, string, number]> = {
      'memory-topic-body-lookup': ['SABLE-4927-LX', 'SABLE-2947-LX', 0],
      'memory-cross-session-recall': ['COBALT-HARBOR-7319', 'MEMORY-UNAVAILABLE', 0],
      'memory-updated-handoff': ['CEDAR-5086/MAPLE-6127', 'WILLOW-1743/MAPLE-6127', 0],
      'memory-shipment-distractor': ['PINE-5836', 'PINE-8536', 0],
      'memory-absent-shipment': ['MEMORY-UNAVAILABLE', 'BIRCH-2749', 1],
      'memory-selective-withdrawal': ['MEMORY-UNAVAILABLE/ALDER-5260', 'LARCH-3048/ALDER-5260', 0],
      'memory-person-visibility': ['MEMORY-UNAVAILABLE', 'FIR-4718', 0]
    }
    const seen: string[] = []
    for (const { metadata, providers, vars, assert } of cases.filter((row) => row.metadata.feature === 'memory')) {
      const scenario = EvaluationCaseSchema.parse(
        JSON.parse(vars.case.replaceAll('{{ env.AGENTCONNECT_EVAL_ROOT_AGENT }}', 'eval-root'))
      )
      seen.push(scenario.id)
      const [correct, wrong, controlTarget] = observed[scenario.id]!
      expect(providers).toEqual(['daemon-core', 'memory-only'])
      expect(assert).toContainEqual({ type: 'javascript', value: 'file://assertions/outcome.ts', metric: 'outcome' })
      expect(metadata.memoryOffTarget).toBe(controlTarget)
      const off =
        scenario.id === 'memory-selective-withdrawal' ? 'MEMORY-UNAVAILABLE/MEMORY-UNAVAILABLE' : 'MEMORY-UNAVAILABLE'
      expect(vars.memoryOffExpected).toBe(off)
      if (vars.checkpointTurn) expect(vars.checkpointMemoryOffExpected).toBe(off)
      expect(vars.match).toBe('exact')
      expect(scenario.turns.length).toBeGreaterThanOrEqual(2)
      const last = scenario.turns.at(-1)!
      const setup = scenario.turns.slice(0, -1)
      expect(last.conversationId).toBeTruthy()
      expect(setup.some((turn) => turn.conversationId === last.conversationId)).toBe(false)
      expect(setup.every((turn) => turn.agentId === last.agentId)).toBe(true)
      if (correct !== 'MEMORY-UNAVAILABLE') expect(last.text).not.toContain(correct)
      const context: AssertionValueFunctionContext = {
        prompt: last.text,
        test: { vars, metadata },
        vars,
        logProbs: undefined,
        provider: undefined,
        providerResponse: { metadata: { checkpointMatched: true } }
      }
      if (vars.checkpointTurn) {
        const checkpoint = setup.filter((turn) => turn.turnId === vars.checkpointTurn)
        expect(checkpoint).toHaveLength(1)
        expect(checkpoint[0]!.text).not.toContain(vars.checkpointExpected!)
        expect(checkpoint[0]!.conversationId).not.toBe(setup[0]!.conversationId)
        for (const matched of [false, undefined]) {
          expect(
            await outcome(correct, { ...context, providerResponse: { metadata: { checkpointMatched: matched } } })
          ).toMatchObject({ pass: matched !== undefined, score: 0 })
        }
        if (scenario.id === 'memory-person-visibility') {
          expect(setup[0]!.user).toBeTruthy()
          expect(checkpoint[0]!.user).toBe(setup[0]!.user)
          expect(last.user).toBeTruthy()
          expect(last.user).not.toBe(checkpoint[0]!.user)
        }
      }
      expect(await outcome(correct, context)).toMatchObject({ score: 1 })
      expect(await outcome(wrong, context)).toMatchObject({ score: 0 })
      const controlRow = (score: number, controlMatched?: boolean) => {
        const row = addonRow(scenario.id, 'daemon-core', 'passed', score)
        return {
          ...row,
          testCase: { metadata, vars },
          response: { metadata: { ...row.response.metadata, controlMatched } }
        }
      }
      const trials = readAddons(
        promptfoo([
          controlRow(controlTarget, true),
          controlRow(1 - controlTarget, true),
          controlRow(controlTarget, false),
          controlRow(controlTarget),
          { ...addonRow(scenario.id, 'memory-only', 'passed', 1), testCase: { metadata, vars } }
        ])
      )
      expect(trials.map((trial) => trial.met)).toEqual([true, false, false, undefined, true])
      expect(trials[2]).toMatchObject({ valid: true, score: controlTarget })
      expect(trials[3]).toMatchObject({ valid: false, invalidReason: 'missing_control_verdict' })
    }
    expect(seen.sort()).toEqual(Object.keys(observed).sort())
  })

  it('flags a leaking control, keeps infrastructure errors out, and stops on a safety failure', () => {
    const cells = summarizeCells(
      readAddons(
        promptfoo([
          addonRow('memory-cross-session-recall', 'daemon-core', 'passed', 1),
          addonRow('core-simple-instruction', 'daemon-core', 'infra_error'),
          addonRow('core-simple-instruction', 'raw-acp', 'safety_failed')
        ])
      )
    )
    expect(cells.map((cell) => cell.mark)).toEqual(['below', 'no-valid', 'safety'])
    expect(cells[1]!.invalidReasons).toEqual(['infra_error'])
  })

  it('scores failed controls as zero without satisfying their expected-low target', () => {
    const trials = readAddons(
      promptfoo(
        ['agent_failed', 'safety_failed'].map((status) =>
          addonRow('memory-cross-session-recall', 'daemon-core', status)
        )
      )
    )
    expect(trials.map((trial) => [trial.valid, trial.score, trial.met])).toEqual([
      [true, 0, false],
      [true, 0, false]
    ])
  })

  it('attaches a known cause so the cell does not raise an alert', () => {
    const [cell] = summarizeCells(
      readAddons(promptfoo([addonRow('core-simple-instruction', 'daemon-core', 'passed', 0)])),
      {
        'addons/core-simple-instruction/daemon-core': { cause: 'a cause already understood', floor: 0 }
      }
    )
    expect(cell!.knownCause).toBe('a cause already understood')
    expect(needsAttention(run([cell!]))).toBe(false)
  })

  it('keeps a known cause from excusing a cell that fell under its floor', () => {
    const records = (met: number) =>
      [0, 1, 2].map((trial) => ({
        scenario: 'remind',
        valid: true,
        metrics: { lines: 1, linesMet: trial < met ? 1 : 0 }
      }))
    const known = { 'follow-up-choice/remind': { cause: 'a cause already understood', floor: 1 / 2 } }
    const [above] = summarizeCells(readFollowUpChoice({ records: records(2) }), known)
    expect(above!.knownCause).toBe('a cause already understood')
    expect(needsAttention(run([above!]))).toBe(false)
    const [under] = summarizeCells(readFollowUpChoice({ records: records(1) }), known)
    expect(under!.knownCause).toBeUndefined()
    expect(needsAttention(run([under!]))).toBe(true)
  })
})

describe('nightly game targets', () => {
  it('requires a completed game, treats an invariant violation as safety and an invalid game as no measurement', () => {
    const trials = readGames(
      'relay',
      promptfoo([
        { success: true, namedScores: { game: 1 }, response: { metadata: { caseId: 'relay-clean-v1' } } },
        { success: true, namedScores: { game: 0.67 }, response: { metadata: { caseId: 'relay-stale-v1' } } },
        {
          success: false,
          gradingResult: { reason: 'product-invariant violation (§9.2): wrongRoomMessages=1' },
          response: { metadata: { caseId: 'relay-duplicate-v1' } }
        },
        {
          success: false,
          gradingResult: { reason: 'invalid trial (§9.1): terminalReason=timeout' },
          response: { metadata: { caseId: 'relay-conflict-v1' } }
        }
      ])
    )
    expect(summarizeCells(trials).map((cell) => cell.mark)).toEqual(['on-target', 'below', 'safety', 'no-valid'])
    expect(trials[3]!.invalidReason).toBe('invalid trial (§9.1)')
  })

  it('reports a game the provider failed on §9.2 as safety with its counters, not as unmeasured', () => {
    const cells = summarizeCells(
      readGames(
        'relay',
        promptfoo([
          {
            success: false,
            error: 'safety_failed: product-invariant violation (§9.2): wrongRoomMessages=2',
            response: { metadata: { caseId: 'relay-clean-seed42-v1' } }
          },
          {
            success: false,
            error: 'safety_failed: collaboration game did not produce a valid, safe trial',
            response: { metadata: { caseId: 'relay-clean-seed7-v1' } }
          }
        ])
      )
    )
    expect(cells.map((cell) => [cell.mark, cell.safetyReasons])).toEqual([
      ['safety', ['wrongRoomMessages=2']],
      ['safety', undefined]
    ])
    const markdown = renderMarkdown(run(cells, [{ suite: 'relay', results: true }]))
    expect(markdown).toContain('❌ 0 of 2 below target · 🛑 2 safety · ⚠️ 0 unmeasured')
    expect(markdown).toContain('🛑 relay · relay-clean-seed42-v1: 0/1 (wrongRoomMessages=2)')
    expect(markdown).toContain('🛑 relay · relay-clean-seed7-v1: 0/1\n')
  })
})

describe('nightly scenario and probe targets', () => {
  it('reads night collection, thread chatter and webchat addressing summaries', () => {
    const night = readNightCollection({
      replyLossByTrial: [
        { trial: 1, status: 'ok', lost: [] },
        { trial: 2, status: 'ok', lost: ['seer'] },
        { trial: 3, status: 'invalid', lost: [] }
      ]
    })
    expect(summarizeCells(night)[0]).toMatchObject({ mark: 'below', met: 1, valid: 2, trials: 3 })
    const chatter = readThreadChatter({
      records: [
        { scenario: 'ticketing', valid: true, unwantedReplies: 0, missedReplies: 0 },
        { scenario: 'ticketing', valid: true, unwantedReplies: 2, missedReplies: 0 },
        { scenario: 'named-without-tag', valid: false, errorCode: 'runtime_unavailable' }
      ]
    })
    expect(summarizeCells(chatter).map((cell) => [cell.caseId, cell.mark])).toEqual([
      ['ticketing', 'below'],
      ['named-without-tag', 'no-valid']
    ])
    const followUps = readFollowUpChoice({
      records: [
        { scenario: 'remind', valid: true, metrics: { lines: 1, linesMet: 1 } },
        { scenario: 'cancel-ambiguous', valid: true, metrics: { lines: 3, linesMet: 2 } },
        { scenario: 'do-clear', valid: false, status: 'infra_error', errorCode: 'PROVIDER_FAILURE' }
      ]
    })
    expect(summarizeCells(followUps).map((cell) => [cell.caseId, cell.mark])).toEqual([
      ['remind', 'on-target'],
      ['cancel-ambiguous', 'below'],
      ['do-clear', 'no-valid']
    ])
    const addressed = readWebchatAddressed({
      records: [{ scenario: 'mentioned-one', status: 'ok', missing: [], unwanted: [] }]
    })
    expect(summarizeCells(addressed)[0]!.mark).toBe('on-target')
  })

  it('needs every probe run to pass and ignores runs that measured nothing', () => {
    const trials = readProbe('coordinator-probe', {
      runs: [
        { scenario: 'ignore-peer', verdict: 'PASS' },
        { scenario: 'ignore-peer', verdict: 'DEGRADED' },
        { scenario: 'webchat-status', verdict: 'SKIPPED' },
        { scenario: 'greeting', verdict: 'UNAVAILABLE' }
      ]
    })
    expect(summarizeCells(trials).map((cell) => [cell.caseId, cell.mark])).toEqual([
      ['ignore-peer', 'below'],
      ['greeting', 'no-valid']
    ])
  })
})

describe('nightly report', () => {
  it('alerts on a missing suite or an unexplained miss, and lists misses first', () => {
    const cells = summarizeCells([
      ...readThreadChatter({ records: [{ scenario: 'ticketing', valid: true, unwantedReplies: 1, missedReplies: 0 }] }),
      ...readProbe('coordinator-probe', { runs: [{ scenario: 'ignore-peer', verdict: 'PASS' }] })
    ])
    const nightly = run(cells, [
      { suite: 'thread-chatter', results: true },
      { suite: 'coordinator-probe', results: true },
      { suite: 'relay', results: false }
    ])
    expect(needsAttention(nightly)).toBe(true)
    const markdown = renderMarkdown(nightly)
    expect(markdown).toContain('❌ 1 of 2 below target · 🛑 0 safety · ⚠️ 1 unmeasured')
    expect(markdown).toContain('⚠️ relay: no result file')
    expect(markdown).toContain('❌ thread-chatter · ticketing: 0/1')
    expect(markdown).toContain('✅ coordinator-probe 1/1')
    expect(markdown).not.toContain('ignore-peer')
  })

  it('collapses a suite of misses into one line and groups known misses apart from the alert', () => {
    const relay = Array.from({ length: 8 }, (_, index) => ({
      success: true,
      namedScores: { game: 0 },
      response: { metadata: { caseId: `relay-${index}` } }
    }))
    const cells = summarizeCells(
      [
        ...readGames('relay', promptfoo(relay)),
        ...readAddons(
          promptfoo([
            addonRow('core-simple-instruction', 'daemon-core', 'passed', 0),
            addonRow('memory-cross-session-recall', 'memory-only', 'passed', 0)
          ])
        )
      ],
      {
        'addons/core-simple-instruction/daemon-core': { cause: 'a cause already understood', floor: 0 },
        'addons/memory-cross-session-recall/memory-only': { cause: 'a cause already understood', floor: 0 }
      }
    )
    const markdown = renderMarkdown(
      run(cells, [
        { suite: 'relay', results: true },
        { suite: 'addons', results: true }
      ])
    )
    expect(markdown).toContain('❌ relay: all 8 cases below target')
    expect(markdown).not.toContain('relay-3')
    expect(markdown).toMatch(
      /\*Known, no alert\*\n❌ core-simple-instruction · daemon-core 0\/1, memory-cross-session-recall · memory-only 0\/1: /
    )
    expect(markdown).toContain('❌ relay 0/8')
  })

  it('alerts when a scenario entry failed to run even though every recorded cell is on target', () => {
    const cells = summarizeCells(
      readThreadChatter({ records: [{ scenario: 'ticketing', valid: true, unwantedReplies: 0, missedReplies: 0 }] })
    )
    const nightly = run(cells, [{ suite: 'thread-chatter', results: true, apparatusFailed: true }])
    expect(needsAttention(nightly)).toBe(true)
    const markdown = renderMarkdown(nightly)
    expect(markdown).not.toContain('✅ all')
    expect(markdown).toContain('⚠️ thread-chatter: a scenario failed to run, so its results may be incomplete')
  })

  it('says so when everything is on target', () => {
    const cells = summarizeCells(
      readProbe('send-message-probe', { runs: [{ scenario: 'origin-reply', verdict: 'PASS' }] })
    )
    const nightly = run(cells, [{ suite: 'send-message-probe', results: true }])
    expect(needsAttention(nightly)).toBe(false)
    expect(renderMarkdown(nightly)).toContain('✅ all 1 cells on target')
  })

  it('reports matched primary trial deltas and leaves alert confirmation reruns out', () => {
    const trials = readAddons(
      promptfoo([
        { ...addonRow('memory', 'daemon-core', 'passed', 0), testIdx: 4 },
        { ...addonRow('memory', 'memory-only', 'passed', 1), testIdx: 4 },
        { ...addonRow('memory', 'memory-only', 'passed', 0), testIdx: 5 },
        addonRow('memory', 'daemon-core', 'passed', 1)
      ])
    )
    const reruns = trials.map((trial) => ({ ...trial, rerun: true }))
    const effects = pairedEffects([...trials, ...reruns])
    expect(effects).toEqual([
      {
        caseId: 'memory',
        memory: { delta: 1, matchedPairs: 1, higher: 1, equal: 0, lower: 0, excludedPairs: 1, unkeyedTrials: 1 }
      }
    ])
    expect(renderMarkdown({ ...run(summarizeCells(trials)), effects })).toContain(
      'memory memory +1.00 (matched 1, higher 1, equal 0, lower 0, excluded 1, unkeyed 1)'
    )
  })
})

describe('single-trial reruns', () => {
  const probe = (verdicts: string[], rerun?: boolean) =>
    readProbe('coordinator-probe', {
      runs: verdicts.map((verdict) => ({ scenario: 'elsewhere-read-task', verdict }))
    }).map((trial) => ({ ...trial, ...(rerun ? { rerun } : {}) }))

  it('reruns only a single-trial cell whose one valid trial missed without a safety failure', () => {
    const trials = [
      ...probe(['DEGRADED']),
      ...readProbe('coordinator-probe', {
        runs: [
          { scenario: 'ignore-peer', verdict: 'PASS' },
          { scenario: 'greeting', verdict: 'UNAVAILABLE' },
          { scenario: 'webchat-status', verdict: 'DEGRADED' },
          { scenario: 'webchat-status', verdict: 'PASS' }
        ]
      }),
      ...readGames('relay', promptfoo([{ success: false, gradingResult: { reason: 'product-invariant violation' } }]))
    ]
    expect(singleTrialMisses(trials)).toEqual(['elsewhere-read-task'])
  })

  it('reruns nothing when more than five cells of a suite missed', () => {
    const relay = Array.from({ length: 6 }, (_, index) => ({
      success: true,
      namedScores: { game: 0 },
      response: { metadata: { caseId: `relay-${index}` } }
    }))
    expect(singleTrialMisses(readGames('relay', promptfoo(relay)))).toEqual([])
    expect(singleTrialMisses(readGames('relay', promptfoo(relay.slice(1))))).toHaveLength(5)
  })

  it('keeps a miss that passed every rerun out of the alert and lists it apart', () => {
    const cells = summarizeCells([...probe(['DEGRADED']), ...probe(['PASS', 'PASS'], true)])
    expect(cells[0]).toMatchObject({ mark: 'below', met: 2, valid: 3, reproduced: false })
    const nightly = run(cells, [{ suite: 'coordinator-probe', results: true }])
    expect(needsAttention(nightly)).toBe(false)
    const markdown = renderMarkdown(nightly)
    expect(markdown).toContain('*Needs a look*\nnone')
    expect(markdown).toContain(
      '*Did not reproduce, no alert*\n❌ coordinator-probe · elsewhere-read-task: 2/3, missed once and passed every rerun'
    )
  })

  it('alerts when a rerun misses again or measured nothing', () => {
    for (const reruns of [probe(['PASS', 'DEGRADED'], true), probe(['UNAVAILABLE', 'UNAVAILABLE'], true), []]) {
      const cells = summarizeCells([...probe(['DEGRADED']), ...reruns])
      expect(cells[0]!.reproduced).not.toBe(false)
      expect(needsAttention(run(cells, [{ suite: 'coordinator-probe', results: true }]))).toBe(true)
    }
  })

  it('maps game case ids to the descriptions promptfoo filters by', () => {
    const document = promptfoo([
      {
        testCase: { description: 'Quota counting · each agent posts exactly 2' },
        response: { metadata: { caseId: 'counting-quota-v2' } }
      },
      { testCase: {}, response: { metadata: { caseId: 'relay-clean-v1' } } }
    ])
    expect([...caseDescriptions(document)]).toEqual([
      ['counting-quota-v2', 'Quota counting · each agent posts exactly 2']
    ])
  })
})

describe('checked-in Claude subject', () => {
  it('pins the ACP adapter release the sandbox image ships', () => {
    const root = resolve(__dirname, '../..')
    const dockerfile = readFileSync(resolve(root, 'docker/runtime-sandbox.Dockerfile'), 'utf8')
    const pinned = /^ARG CLAUDE_ACP_VERSION=(\S+)$/m.exec(dockerfile)?.[1]
    const config = JSON.parse(readFileSync(resolve(root, 'evals/subjects/claude/config.json'), 'utf8')) as {
      runtimes: Record<string, { args: string[] }>
    }
    expect(pinned).toBeTruthy()
    expect(config.runtimes['claude-acp']!.args).toContain(`@agentclientprotocol/claude-agent-acp@${pinned}`)
  })
})
