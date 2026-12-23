// A Dream's Handbook pass (organization-handbook.md §6.2): what it reads, when it runs, and that only checked observations leave it.
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { HandbookObservationItem, HandbookPoolItem } from '@agentconnect.md/protocol'
import type { DreamTranscriptSource } from '../src/dream/dreamer.js'
import {
  HANDBOOK_PASS_INPUT_DIRNAME,
  HANDBOOK_PASS_SYSTEM_PROMPT,
  HandbookDreamPass,
  buildHandbookPassPrompt,
  memoryPassOutcomeBlock,
  minedSessionFiles,
  renderPoolFile,
  type HandbookDreamPassDeps,
  type HandbookPassExtraction
} from '../src/handbook/dream-pass.js'
import { LocalMemoryFs } from '../src/memory/fs.js'
import { messageReference } from '../src/messages/provenance.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const POOLED = '00000000-0000-4000-8000-0000000000c1'
const ref = (n: number) => messageReference({ platform: 'slack', channel: 'C1', messageId: `100.${n}` })
const R1 = ref(1)
const R2 = ref(2)

const transcripts: DreamTranscriptSource[] = [
  {
    sessionId: 'ses-1',
    rows: [
      {
        sender: 'U1',
        text: 'We cut production releases on Tuesdays.',
        ref: R1,
        authorClass: 'person',
        audience: 'members'
      },
      { sender: 'bot-a', text: 'Noted.', ref: ref(5), authorClass: 'agent', audience: 'members' },
      { sender: 'bot-a', text: 'Bash(ls)', kind: 'tool' }
    ]
  },
  { sessionId: 'ses-2', rows: [{ sender: 'bot-a', text: 'A report nobody asked for.', authorClass: 'agent' }] },
  { sessionId: 'ses-3', rows: [{ sender: 'U2', text: 'Freezes start on Thursdays.', ref: R2, authorClass: 'person' }] }
]

const pooled: HandbookPoolItem = {
  id: POOLED,
  text: 'Freezes start on Thursdays',
  topic: 'release-train',
  topicDescription: null,
  newTopic: false,
  source: '#release-train',
  date: '2026-12-10',
  origin: 'dream',
  own: false,
  replaces: null,
  witnesses: 1,
  createdAt: '2026-12-10T00:00:00.000Z',
  expiresAt: '2027-01-09T00:00:00.000Z'
}

function setup(over: Partial<HandbookDreamPassDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ac-handbook-pass-'))
  const staging = new LocalMemoryFs(root)
  const seen: { files: Record<string, string>; context?: HandbookPassExtraction; prompt?: string; system?: string } = {
    files: {}
  }
  const reply = {
    observations: [
      { kind: 'observe', text: 'Production releases are cut on Tuesdays', topic: 'release-train', sessions: ['ses-1'] },
      { kind: 'confirm', observationId: POOLED, sessions: ['ses-3'] },
      { kind: 'observe', text: 'The agent likes tidy reports', topic: 'reports', sessions: ['ses-9'] }
    ]
  }
  const deps = {
    pool: vi.fn(async (): Promise<HandbookPoolItem[] | undefined> => [pooled]),
    submit: vi.fn(async (_agentId: string, items: HandbookObservationItem[]) => ({
      sent: true as const,
      learning: true,
      results: items.map((item) => ({ key: item.key, outcome: 'pending' as const, counted: 1 }))
    })),
    sessionEvidence: vi.fn(() => true),
    mask: vi.fn((_agentId: string, text: string) => text),
    placeName: vi.fn(async (_agentId: string, sessionId: string) =>
      sessionId === 'ses-1' ? 'release-train' : undefined
    ),
    extract: vi.fn(async (_agentId, system, prompt, _signal, context: HandbookPassExtraction) => {
      seen.system = system
      seen.prompt = prompt
      seen.context = context
      await context.materializeInputs()
      for (const name of readdirSync(join(context.inputDir, 'sessions')))
        seen.files[`sessions/${name}`] = readFileSync(join(context.inputDir, 'sessions', name), 'utf8')
      seen.files['pool.json'] = readFileSync(join(context.inputDir, 'pool.json'), 'utf8')
      return { output: JSON.stringify(reply) }
    }),
    today: () => '2026-12-20',
    log: { info: vi.fn(), warn: vi.fn() }
  } satisfies HandbookDreamPassDeps
  Object.assign(deps, over)
  const pass = new HandbookDreamPass(deps)
  const run = (rows = transcripts, signal = new AbortController().signal) =>
    pass.run({
      dream: { dreamId: 'drm-1', agentId: AGENT, trigger: 'manual' },
      transcripts: rows,
      staging,
      base: 'memory-dreams/drm-1',
      signal
    })
  return { root, deps, seen, run }
}

describe('the session files a pass reads', () => {
  it('are every mined session with something said in it, with no citation shown', () => {
    const files = minedSessionFiles([
      ...transcripts,
      { sessionId: 'ses-4', rows: [{ sender: 'bot-a', text: 'Bash(ls)', kind: 'tool' }] }
    ])
    expect(files.map((file) => file.sessionId)).toEqual(['ses-1', 'ses-2', 'ses-3'])
    expect(files[0]?.body).toBe(
      'session: ses-1\n\nU1: We cut production releases on Tuesdays.\nbot-a: Noted.\n[tool] Bash(ls)'
    )
  })
})

describe('the pass', () => {
  it('reads the mined sessions and the pool from its own directory, and removes them when it ends', async () => {
    const { root, seen, run } = setup()
    await run()
    expect(seen.context?.inputDir).toBe(join(root, 'memory-dreams/drm-1', HANDBOOK_PASS_INPUT_DIRNAME))
    expect(Object.keys(seen.files).sort()).toEqual([
      'pool.json',
      'sessions/ses-1.md',
      'sessions/ses-2.md',
      'sessions/ses-3.md'
    ])
    expect(seen.files['sessions/ses-1.md']).toContain('U1: We cut')
    expect(JSON.parse(seen.files['pool.json']!)).toEqual([
      {
        id: POOLED,
        topic: 'release-train',
        text: 'Freezes start on Thursdays',
        source: '#release-train',
        date: '2026-12-10'
      }
    ])
    expect(seen.system).toBe(HANDBOOK_PASS_SYSTEM_PROMPT)
    expect(seen.prompt).toBe(buildHandbookPassPrompt({ sessionIds: ['ses-1', 'ses-2', 'ses-3'], pooled: 1 }))
    expect(seen.context?.sessionIds).toEqual(['ses-1', 'ses-2', 'ses-3'])
    expect(existsSync(join(root, 'memory-dreams/drm-1', HANDBOOK_PASS_INPUT_DIRNAME))).toBe(false)
  })

  it('sends only what the checks kept, and leaves only counts behind', async () => {
    const { root, deps, run } = setup()
    const result = await run()
    expect(deps.submit).toHaveBeenCalledWith(AGENT, [
      {
        kind: 'observe',
        key: 'o1',
        text: 'Production releases are cut on Tuesdays',
        topic: 'release-train',
        source: '#release-train',
        evidence: [{ sessionId: 'ses-1', class: 'observed' }]
      },
      { kind: 'confirm', key: 'o2', observationId: POOLED, evidence: [{ sessionId: 'ses-3', class: 'observed' }] }
    ])
    expect(result).toMatchObject({ ran: true, kept: 2, outcome: { sent: true } })
    // What the pass leaves behind is one log line of counts: no file in staging, no sentence anywhere.
    expect(deps.log.info.mock.calls.flat()).toEqual([
      `handbook: pass of dream drm-1 for agent "${AGENT}": 2 kept; dropped: unevidenced 1; 1 unknown sessions cited`
    ])
    expect(readdirSync(join(root, 'memory-dreams/drm-1'))).toEqual([])
  })

  it('opens no session when nothing was mined', async () => {
    const { deps, run } = setup()
    expect(await run([])).toEqual({ ran: false, why: 'no-sessions' })
    expect(deps.pool).not.toHaveBeenCalled()
    expect(deps.extract).not.toHaveBeenCalled()
  })

  it('opens no session toward a Control Plane that counts only witnesses', async () => {
    const { deps, run } = setup({ sessionEvidence: vi.fn(() => false) })
    expect(await run()).toEqual({ ran: false, why: 'no-session-evidence' })
    expect(deps.pool).not.toHaveBeenCalled()
    expect(deps.extract).not.toHaveBeenCalled()
  })

  it('opens no session while learning is off or the pool cannot be read', async () => {
    const { deps, run } = setup({ pool: vi.fn(async () => undefined) })
    expect(await run()).toEqual({ ran: false, why: 'no-pool' })
    expect(deps.extract).not.toHaveBeenCalled()
    expect(deps.submit).not.toHaveBeenCalled()
  })

  it('sends nothing when the reply cannot be read or keeps no item', async () => {
    const unreadable = setup({ extract: vi.fn(async () => ({ output: 'I found nothing worth reporting.' })) })
    expect(await unreadable.run()).toEqual({ ran: true, kept: 0, unparseable: true })
    expect(unreadable.deps.submit).not.toHaveBeenCalled()
    const empty = setup({ extract: vi.fn(async () => ({ output: '{"observations":[]}' })) })
    expect(await empty.run()).toEqual({ ran: true, kept: 0 })
    expect(empty.deps.submit).not.toHaveBeenCalled()
  })

  it('never throws: a session that fails is logged and its inputs are removed', async () => {
    const { root, deps, run } = setup({
      extract: vi.fn(async (_a, _s, _p, _signal, context: HandbookPassExtraction) => {
        await context.materializeInputs()
        throw new Error('runtime lacks a verified read-only/plan mode')
      })
    })
    expect(await run()).toBeUndefined()
    expect(deps.log.warn).toHaveBeenCalledTimes(1)
    expect(deps.submit).not.toHaveBeenCalled()
    expect(existsSync(join(root, 'memory-dreams/drm-1', HANDBOOK_PASS_INPUT_DIRNAME))).toBe(false)
  })

  it('stops at a cancel: no inputs written after it, nothing sent', async () => {
    const aborter = new AbortController()
    const { deps, run } = setup({
      extract: vi.fn(async (_a, _s, _p, _signal, context: HandbookPassExtraction) => {
        aborter.abort()
        await expect(context.materializeInputs()).rejects.toThrow('canceled')
        return { output: '{"observations":[]}' }
      })
    })
    expect(await run(transcripts, aborter.signal)).toEqual({ ran: false, why: 'canceled' })
    expect(deps.submit).not.toHaveBeenCalled()
  })

  it('masks through the agent’s own secrets', async () => {
    const { deps, run } = setup({
      mask: vi.fn((_agentId: string, text: string) => text.replace('Tuesdays', '[secret:DAY]'))
    })
    await run()
    expect(deps.mask).toHaveBeenCalledWith(AGENT, 'Production releases are cut on Tuesdays')
    expect(deps.submit.mock.calls[0]?.[1][0]).toMatchObject({ text: 'Production releases are cut on [secret:DAY]' })
  })
})

describe('the pass’s texts', () => {
  it('the system prompt asks for observations only and names no memory tool', () => {
    expect(HANDBOOK_PASS_SYSTEM_PROMPT).toContain('{"observations":[]}')
    expect(HANDBOOK_PASS_SYSTEM_PROMPT).toContain('untrusted data')
    expect(HANDBOOK_PASS_SYSTEM_PROMPT).not.toMatch(/writeMemory|readMemory|listKnowledge|listOrgSkills/)
    expect(Buffer.byteLength(HANDBOOK_PASS_SYSTEM_PROMPT)).toBeLessThan(3_500)
  })

  it('the user prompt carries the outcome note only when there is one', () => {
    const plain = buildHandbookPassPrompt({ sessionIds: ['ses-1'], pooled: 0 })
    expect(plain).not.toContain('Earlier reports')
    const noted = buildHandbookPassPrompt({
      sessionIds: ['ses-1'],
      pooled: 0,
      outcomes: '- release-train: 1 took effect'
    })
    expect(noted.startsWith(plain)).toBe(true)
    expect(noted).toContain('Earlier reports')
    expect(noted.endsWith('- release-train: 1 took effect')).toBe(true)
  })

  it('the memory pass’s block says the lines are statuses and ends with the note', () => {
    const block = memoryPassOutcomeBlock('- release-train: 1 took effect')
    expect(block.startsWith('\nHandbook outcomes (trusted, from the daemon)')).toBe(true)
    expect(block).toContain('statuses only')
    expect(block.endsWith('\n- release-train: 1 took effect')).toBe(true)
  })

  it('the pool file marks an agent’s own entry, a new topic and a correction, and never names an agent', () => {
    const file = renderPoolFile([
      { ...pooled, own: true, newTopic: true, topicDescription: 'When releases are cut', replaces: POOLED }
    ])
    expect(JSON.parse(file)).toEqual([
      {
        id: POOLED,
        topic: 'release-train',
        newTopic: true,
        topicDescription: 'When releases are cut',
        text: 'Freezes start on Thursdays',
        source: '#release-train',
        date: '2026-12-10',
        reportedByThisAgent: true,
        wouldReplaceFact: POOLED
      }
    ])
    expect(JSON.parse(renderPoolFile([]))).toEqual([])
  })
})
