// A Dream with and without the Handbook write side (organization-handbook.md §6.2): the memory pass is today's, and the Handbook pass follows it.
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { DreamInfo, MemoryDreamingPolicy } from '@agentconnect.md/protocol'
import { buildDreamExplorationPrompt, dreamSystemPrompt, type DreamTranscriptSourceRow } from '../src/dream/dreamer.js'
import { DreamRunner, type DreamRunnerDeps, type DreamStorePort } from '../src/dream/runner.js'
import { memoryPassOutcomeBlock, type HandbookPassInput } from '../src/handbook/dream-pass.js'
import { LocalMemoryFs } from '../src/memory/fs.js'
import { sidecarMemoryHistory } from '../src/memory/home.js'
import { ensureMemory, readMemoryFile, writeMemoryFile } from '../src/memory/store.js'
import { messageReference } from '../src/messages/provenance.js'

const REF = messageReference({ platform: 'slack', channel: 'C1', messageId: '100.1' })
const ROWS: DreamTranscriptSourceRow[] = [
  {
    sender: 'U1',
    text: 'We cut production releases on Tuesdays.',
    ref: REF,
    authorClass: 'person',
    audience: 'members'
  },
  { sender: 'a1', text: 'Noted.', authorClass: 'agent' }
]
const NOTE = '- release-train: 1 took effect'
const PROPOSAL = JSON.stringify({ agentSkills: [] })

/** The store a Dream needs, with one mined session. */
class FakeStore implements DreamStorePort {
  dreams = new Map<string, DreamInfo>()
  async insertDream(dream: DreamInfo): Promise<void> {
    this.dreams.set(dream.dreamId, dream)
  }
  async updateDream(dream: DreamInfo): Promise<void> {
    this.dreams.set(dream.dreamId, dream)
  }
  async failOpenDream(dream: DreamInfo): Promise<boolean> {
    this.dreams.set(dream.dreamId, dream)
    return true
  }
  async getDream(_agentId: string, dreamId: string): Promise<DreamInfo | undefined> {
    return this.dreams.get(dreamId)
  }
  async listDreams(): Promise<DreamInfo[]> {
    return [...this.dreams.values()]
  }
  async pendingSkillDreams(): Promise<DreamInfo[]> {
    return []
  }
  async organizationSuggestionDreams(): Promise<DreamInfo[]> {
    return []
  }
  async forgetOrganizationSuggestions(): Promise<void> {}
  async openDreams(): Promise<DreamInfo[]> {
    return []
  }
  async strandedDreams(): Promise<DreamInfo[]> {
    return []
  }
  async getSessionByAcpIdForAgent(): Promise<{ key: string } | undefined> {
    return undefined
  }
  async ensureOutwardSessionId(key: string): Promise<string> {
    return key
  }
  async completedDreams(): Promise<DreamInfo[]> {
    return [...this.dreams.values()].filter((dream) => dream.status === 'completed')
  }
  async retirableDreams(): Promise<DreamInfo[]> {
    return []
  }
  async supersededDreams(): Promise<DreamInfo[]> {
    return []
  }
  async dreamSessionSources() {
    return [{ sessionId: 'sess-1', key: 'k:C1:T1', channel: 'C1', thread: 'T1', updatedAt: Date.now() }]
  }
  async dreamTranscriptText(): Promise<DreamTranscriptSourceRow[]> {
    return ROWS
  }
}

async function readInputs(dir: string): Promise<Record<string, string>> {
  const inputs: Record<string, string> = {}
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    inputs[relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/')] = await readFile(
      join(entry.parentPath, entry.name),
      'utf8'
    )
  }
  return inputs
}

async function setup(
  opts: {
    handbook?: DreamRunnerDeps['handbook']
    policy?: MemoryDreamingPolicy
    output?: string
    /** Leave out the place resolver, so mining is not held to the shared layer. */
    noPlaces?: boolean
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), 'ac-handbook-dream-'))
  const root = new LocalMemoryFs(dir)
  await ensureMemory(root, 'bot')
  await writeMemoryFile(root, 'prefs.md', '- uses tabs\n', undefined, 'tool', sidecarMemoryHistory(root))
  const store = new FakeStore()
  const seen: { systemPrompt: string; prompt: string; inputs: Record<string, string> }[] = []
  const events: string[] = []
  const runner = new DreamRunner({
    agentDirByAgent: () => dir,
    memoryHomePortsFor: () => ({ live: root, staging: root, historyFor: sidecarMemoryHistory }),
    dreamingPolicyFor: () => opts.policy ?? { enabled: true },
    operationPolicy: 'test-only',
    store,
    extract: async (_agentId, systemPrompt, prompt, _signal, context) => {
      await context.materializeInputs()
      seen.push({ systemPrompt, prompt, inputs: await readInputs(context.inputDir) })
      await context.stagedStore.mkdir('memory')
      await context.stagedStore.writeFile(join('memory', 'prefs.md'), '- Uses tabs (2026-12-20).\n', {})
      return { output: opts.output ?? PROPOSAL, memoryTopics: ['prefs.md'] }
    },
    onEvent: (event) => events.push(event.type),
    ...(opts.noPlaces ? {} : { placesFor: () => ({ platforms: [], open: [] }) }),
    ...(opts.handbook ? { handbook: opts.handbook } : {}),
    log: { info() {}, warn() {} }
  })
  const dream = async (): Promise<DreamInfo> => {
    const started = await runner.start('a1', { trigger: 'manual' })
    await vi.waitFor(() => expect(runner.inFlight('a1')).toBe(false), { timeout: 15_000 })
    return store.dreams.get(started.dreamId)!
  }
  return { dir, root, store, runner, seen, events, dream }
}

/** Everything a Dream leaves that is not an id or a time. */
const settled = (dream: DreamInfo) => {
  const {
    dreamId: _id,
    createdAt: _created,
    startedAt: _started,
    endedAt: _ended,
    ...rest
  } = dream as DreamInfo & {
    startedAt?: string
  }
  return rest
}

describe('a Dream with the Handbook write side off', () => {
  it('reads and writes exactly what a Dream does today', async () => {
    const off = await setup()
    const dream = await off.dream()
    expect(dream.status).toBe('completed')
    // These two builders are today's: with the switch off nothing is appended to or taken from what they return.
    expect(off.seen).toHaveLength(1)
    expect(off.seen[0]!.systemPrompt).toBe(dreamSystemPrompt(false))
    expect(off.seen[0]!.prompt).toBe(buildDreamExplorationPrompt({ sessionIds: ['sess-1'], mineSkills: false }))
    // A session file shows no citation: the opted-in rendering is the Handbook pass's alone.
    expect(off.seen[0]!.inputs['sessions/sess-1.md']).toBe(
      'session: sess-1\n\nU1: We cut production releases on Tuesdays.\na1: Noted.'
    )
    expect(Object.keys(off.seen[0]!.inputs).sort()).toEqual(['MEMORY.md', 'prefs.md', 'sessions/sess-1.md'])
  })

  it('is the same Dream, byte for byte, as one whose Handbook side has nothing to tell and no pass to run', async () => {
    const off = await setup()
    const quiet = await setup({
      handbook: { outcomes: async () => undefined, pass: async () => undefined }
    })
    const [a, b] = [await off.dream(), await quiet.dream()]
    expect(quiet.seen).toEqual(off.seen)
    expect(settled(b)).toEqual(settled(a))
    expect(quiet.events).toEqual(off.events)
    for (const name of ['prefs.md', 'MEMORY.md']) {
      const staged = (home: typeof off, dream: DreamInfo) =>
        readFile(join(home.dir, 'memory-dreams', dream.dreamId, 'memory', name), 'utf8')
      expect(await staged(quiet, b)).toBe(await staged(off, a))
    }
    expect(await readMemoryFile(quiet.root, 'prefs.md')).toBe(await readMemoryFile(off.root, 'prefs.md'))
  })
})

describe('a Dream with the Handbook write side on', () => {
  it('gives the memory pass the outcome note and nothing else, and tells it once the Dream completes', async () => {
    const told = vi.fn(async () => {})
    const outcomes = vi.fn(async () => ({ note: NOTE, told }))
    const on = await setup({ handbook: { outcomes, pass: async () => undefined } })
    const dream = await on.dream()
    expect(dream.status).toBe('completed')
    const plain = buildDreamExplorationPrompt({ sessionIds: ['sess-1'], mineSkills: false })
    expect(on.seen[0]!.prompt).toBe(plain + memoryPassOutcomeBlock(NOTE))
    expect(on.seen[0]!.systemPrompt).toBe(dreamSystemPrompt(false))
    // The memory pass still reads no citation, no pool and no topic page.
    expect(Object.keys(on.seen[0]!.inputs).sort()).toEqual(['MEMORY.md', 'prefs.md', 'sessions/sess-1.md'])
    expect(on.seen[0]!.inputs['sessions/sess-1.md']).not.toContain(REF)
    expect(outcomes).toHaveBeenCalledWith('a1')
    expect(told).toHaveBeenCalledTimes(1)
  })

  it('runs no pass where mining was not held to the shared layer', async () => {
    const pass = vi.fn(async () => undefined)
    const on = await setup({ handbook: { outcomes: async () => undefined, pass }, noPlaces: true })
    expect((await on.dream()).status).toBe('completed')
    expect(pass).not.toHaveBeenCalled()
  })

  it('keeps the outcomes untold when the Dream fails, and runs no pass', async () => {
    const told = vi.fn(async () => {})
    const pass = vi.fn(async () => undefined)
    const on = await setup({
      handbook: { outcomes: async () => ({ note: NOTE, told }), pass },
      output: 'not a proposal'
    })
    expect((await on.dream()).status).toBe('failed')
    expect(told).not.toHaveBeenCalled()
    expect(pass).not.toHaveBeenCalled()
  })

  it('completes as ever when the outcomes cannot be read', async () => {
    const pass = vi.fn(async () => undefined)
    const on = await setup({
      handbook: {
        outcomes: async () => {
          throw new Error('socket closed')
        },
        pass
      }
    })
    expect((await on.dream()).status).toBe('completed')
    expect(on.seen[0]!.prompt).toBe(buildDreamExplorationPrompt({ sessionIds: ['sess-1'], mineSkills: false }))
    expect(pass).toHaveBeenCalledTimes(1)
  })

  it('runs the Handbook pass after the memory pass and its adoption, over the sessions the Dream mined', async () => {
    const order: string[] = []
    let input: HandbookPassInput | undefined
    const on = await setup({
      policy: { enabled: true, autoAdopt: true },
      handbook: {
        outcomes: async () => ({ note: NOTE, told: async () => {} }),
        pass: async (given) => {
          input = given
          order.push(`pass:${on.store.dreams.get(given.dream.dreamId)?.status}`)
          return undefined
        }
      }
    })
    const dream = await on.dream()
    expect(dream.status).toBe('adopted')
    expect(order).toEqual(['pass:adopted'])
    expect(input).toMatchObject({
      dream: { dreamId: dream.dreamId, agentId: 'a1', trigger: 'manual' },
      transcripts: [{ sessionId: 'sess-1', rows: ROWS }],
      base: join('memory-dreams', dream.dreamId),
      outcomes: NOTE
    })
    expect(input!.staging.root).toBe(on.dir)
    expect(input!.signal.aborted).toBe(false)
    // The adopted memory is the memory pass's: the Handbook pass wrote none of it.
    expect(await readMemoryFile(on.root, 'prefs.md')).toBe('- Uses tabs (2026-12-20).\n')
  })

  it('leaves the Dream as it settled when the pass throws', async () => {
    const on = await setup({
      handbook: {
        outcomes: async () => undefined,
        pass: async () => {
          throw new Error('runtime lacks a verified read-only/plan mode')
        }
      }
    })
    const dream = await on.dream()
    expect(dream.status).toBe('completed')
    expect(dream.error).toBeUndefined()
  })

  it('counts the pass as the Dream’s work in flight, and a cancel aborts it', async () => {
    let entered!: () => void
    const inPass = new Promise<void>((resolve) => (entered = resolve))
    let signal: AbortSignal | undefined
    const on = await setup({
      handbook: {
        outcomes: async () => undefined,
        pass: (given) =>
          new Promise<undefined>((resolve) => {
            signal = given.signal
            given.signal.addEventListener('abort', () => resolve(undefined), { once: true })
            entered()
          })
      }
    })
    const started = await on.runner.start('a1', { trigger: 'manual' })
    await inPass
    expect(on.store.dreams.get(started.dreamId)?.status).toBe('completed')
    expect(on.runner.inFlight('a1')).toBe(true)
    await on.runner.cancelInFlight('a1')
    expect(signal?.aborted).toBe(true)
    await vi.waitFor(() => expect(on.runner.inFlight('a1')).toBe(false))
    // A completed Dream is not un-completed by stopping its Handbook pass.
    expect(on.store.dreams.get(started.dreamId)?.status).toBe('completed')
  })
})
