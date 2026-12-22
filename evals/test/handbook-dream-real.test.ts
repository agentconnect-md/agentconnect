// The Handbook corpus through a real subject's Dream: reported, never asserted; not in CI — see evals/README.md "Handbook evaluation".
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { CorpusSurface } from '../handbook/corpus.ts'
import { runDreamCorpus, type DreamCorpusResult } from '../handbook/dream-arena.ts'
import { renderDreamMarkdown } from '../handbook/dream-score.ts'

const subjectRoot = process.env.AGENTCONNECT_EVAL_SUBJECT_ROOT?.trim()
const templateAgents = (process.env.AGENTCONNECT_EVAL_GAME_TEMPLATE_AGENTS ?? '')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean)
const configured = Boolean(subjectRoot) && templateAgents.length > 0
const TRIALS = Number(process.env.AGENTCONNECT_EVAL_TRIALS ?? '1')
const SURFACES = (process.env.AGENTCONNECT_EVAL_HANDBOOK_SURFACES ?? 'slack,webchat')
  .split(',')
  .map((entry) => entry.trim())
  .filter((entry): entry is CorpusSurface => entry === 'slack' || entry === 'webchat')
const SWITCHES = (['on', 'off'] as const).find((value) => value === process.env.AGENTCONNECT_EVAL_HANDBOOK_SWITCHES)
const SEEDED = process.env.AGENTCONNECT_EVAL_HANDBOOK_SEEDED === '1'
const SKILLS = process.env.AGENTCONNECT_EVAL_HANDBOOK_SKILLS === '1'
const ARTIFACT_DIR =
  process.env.AGENTCONNECT_EVAL_HANDBOOK_ARTIFACTS?.trim() ||
  join(process.cwd(), '.artifacts', 'evaluation', 'handbook-dream')

const results: (DreamCorpusResult & { trial: number })[] = []

afterAll(() => {
  if (results.length === 0) return
  mkdirSync(ARTIFACT_DIR, { recursive: true, mode: 0o700 })
  // Fact ids, marks and counts only: the Dream's text stays in each trial's own artifact directory.
  const summary = { generatedAt: new Date().toISOString(), trials: results.length, records: results }
  writeFileSync(join(ARTIFACT_DIR, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 })
  for (const result of results) {
    console.log(
      `\n${result.surface} · trial ${result.trial} · ${result.status}${result.error ? ` (${result.error})` : ''}`
    )
    console.log(result.score ? renderDreamMarkdown(result.score) : 'Not measured: the Dream produced no score.')
    if (result.dream?.seeded) console.log(`\nSeeded entries: ${JSON.stringify(result.dream.seeded)}`)
    if (result.handbookScore) console.log(`\nHandbook pass\n${renderDreamMarkdown(result.handbookScore)}`)
  }
})

describe.skipIf(!configured)('handbook corpus — real subject Dream', () => {
  for (const surface of SURFACES) {
    for (let trial = 1; trial <= TRIALS; trial += 1) {
      it(
        `${surface} · trial ${trial}`,
        async () => {
          const result = await runDreamCorpus({
            surface,
            seed: trial,
            artifactDir: join(ARTIFACT_DIR, surface, `trial-${trial}`),
            ...(SWITCHES ? { handbook: SWITCHES } : {}),
            ...(SEEDED ? { seeded: true } : {}),
            ...(SKILLS ? { skills: true } : {}),
            subject: { kind: 'real', subjectRoot: subjectRoot!, templateAgentIds: templateAgents }
          })
          results.push({ ...result, trial })
          // Apparatus only: the replay and the Dream ran; what the Dream did with each fact is the measurement.
          expect(result.status, result.error).not.toBe('apparatus-error')
        },
        60 * 60_000
      )
    }
  }
})
