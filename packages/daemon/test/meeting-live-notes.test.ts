// A meeting's notes while it runs (google-meeting-service.md §8.5): the page from the start, one revision a minute, and the last text at once.
import { describe, expect, it } from 'vitest'
import { LiveNotes, NOTES_REVISION_MS, NOTES_TITLE } from '../src/meetings/live-notes.js'
import type { MeetingSession } from '../src/store/meeting-service.js'

const SESSION: MeetingSession = { agentId: 'agent-1', meetingId: 'meeting-1', sessionKey: 'key-1', hosted: 'ours' }
const NAMED: MeetingSession = { ...SESSION, notesArtifactId: 'notes-1' }

const text = (markdown: string, title = 'Launch') => ({ markdown: Buffer.from(markdown), title })

function harness() {
  const h = {
    now: 1_000,
    timers: [] as { fn: () => void; ms: number; cleared?: true }[],
    published: [] as string[],
    kept: 0,
    announced: [] as string[],
    warned: [] as string[],
    title: null as string | null | undefined,
    refuse: undefined as string | undefined,
    down: false,
    named: false,
    storing: undefined as Promise<void> | undefined
  }
  const notes = new LiveNotes({
    now: () => h.now,
    setTimeout: (fn, ms) => {
      const timer = { fn, ms }
      h.timers.push(timer)
      return timer
    },
    clearTimeout: (timer) => void ((timer as { cleared?: true }).cleared = true),
    keep: async () => {
      if (h.refuse) throw new Error(h.refuse)
      h.kept++
      return { kept: true }
    },
    title: async () => h.title,
    publish: async (_session, title, markdown) => {
      await h.storing
      if (h.down) throw new Error('storage is down')
      h.published.push(`${title}|${markdown.toString()}`)
      return 'notes-1'
    },
    name: async () => {
      const first = !h.named
      h.named = true
      return first
    },
    announce: async (_session, artifactId) => void h.announced.push(artifactId),
    log: { warn: (message) => void h.warned.push(message) }
  })
  return { h, notes }
}

describe('the notes page', () => {
  it('is there from the start under Meet’s name, and is announced once', async () => {
    const { h, notes } = harness()
    h.title = ' Refunds weekly '
    await Promise.all([notes.ensure(SESSION), notes.ensure(SESSION)])
    expect(h.published).toEqual(['Refunds weekly|# Refunds weekly\n'])
    await notes.save(NAMED, text('# Refunds\n'), false)
    expect(h.announced).toEqual(['notes-1'])
    expect(h.kept).toBe(1)
  })

  it('has a plain title where Meet shows none', async () => {
    const { h, notes } = harness()
    await notes.ensure(SESSION)
    expect(h.published).toEqual([`${NOTES_TITLE}|# ${NOTES_TITLE}\n`])
  })

  it('is tried again when it could not be made, and files nothing for a session that does not own the meeting', async () => {
    const { h, notes } = harness()
    h.refuse = 'forbidden'
    await notes.ensure(SESSION)
    expect([h.published, h.warned.length]).toEqual([[], 1])
    h.refuse = undefined
    await notes.ensure(SESSION)
    expect(h.published).toHaveLength(1)
  })
})

describe('the title', () => {
  it('is the agent’s newest where Meet shows no name, and Meet’s where it has one', async () => {
    const { h, notes } = harness()
    await notes.ensure(SESSION)
    await notes.save(NAMED, text('one', '发布计划'), false)
    await notes.save(NAMED, text('two', 'Billing 发布计划'), false)
    h.title = 'Refunds weekly'
    await notes.save(NAMED, text('three'), false)
    expect(h.published.map((entry) => entry.split('|')[0])).toEqual([
      NOTES_TITLE,
      '发布计划',
      'Billing 发布计划',
      'Refunds weekly'
    ])
  })

  it('never gives way to the agent’s while Meet’s name cannot be read', async () => {
    const { h, notes } = harness()
    h.title = undefined
    await notes.save(NAMED, text('one'), false)
    h.title = 'Refunds weekly'
    await notes.save(NAMED, text('two'), false)
    h.title = undefined
    await notes.save(NAMED, text('three'), false)
    expect(h.published).toEqual(['undefined|one', 'Refunds weekly|two', 'Refunds weekly|three'])
  })
})

describe('a text of the agent’s', () => {
  it('is published at most once a minute while the call runs, the newest one then', async () => {
    const { h, notes } = harness()
    await notes.save(NAMED, text('one'), true)
    h.now += 20_000
    await notes.save(NAMED, text('two'), true)
    await notes.save(NAMED, text('three'), true)
    expect(h.published).toEqual(['Launch|one'])
    expect(h.timers.map((timer) => timer.ms)).toEqual([NOTES_REVISION_MS - 20_000])
    h.now += 40_000
    h.timers[0]!.fn()
    await notes.flush(NAMED)
    expect(h.published).toEqual(['Launch|one', 'Launch|three'])
  })

  it('waits its minute also when a revision was on its way as it was saved', async () => {
    const { h, notes } = harness()
    await notes.save(NAMED, text('one'), true)
    await notes.save(NAMED, text('two'), true)
    h.now += NOTES_REVISION_MS
    let stored!: () => void
    h.storing = new Promise((resolve) => (stored = resolve))
    h.timers[0]!.fn()
    await new Promise((resolve) => setImmediate(resolve))
    const saved = notes.save(NAMED, text('three'), true)
    stored()
    await saved
    expect(h.published).toEqual(['Launch|one', 'Launch|two'])
    expect(h.timers.at(-1)!.ms).toBe(NOTES_REVISION_MS)
    await notes.flush(NAMED)
    expect(h.published.at(-1)).toBe('Launch|three')
  })

  it('is published at once after the call, in place of the one that waited', async () => {
    const { h, notes } = harness()
    await notes.save(NAMED, text('one'), true)
    await notes.save(NAMED, text('two'), true)
    await notes.save(NAMED, text('last'), false)
    expect(h.published.at(-1)).toBe('Launch|last')
    expect(h.published).toHaveLength(2)
    expect(h.timers[0]!.cleared).toBe(true)
  })

  it('waits for the next call when it could not be published, and is told to the agent when it is saved', async () => {
    const { h, notes } = harness()
    await notes.save(NAMED, text('one'), true)
    await notes.save(NAMED, text('two'), true)
    h.down = true
    h.timers[0]!.fn()
    await notes.flush(NAMED)
    expect(h.warned.length).toBeGreaterThan(0)
    await expect(notes.save(NAMED, text('three'), false)).rejects.toThrow('storage is down')
    h.down = false
    h.now += NOTES_REVISION_MS
    await notes.ensure(NAMED)
    expect(h.published.at(-1)).toBe('Launch|three')
  })

  it('is dropped once the meeting is over', async () => {
    const { h, notes } = harness()
    await notes.save(NAMED, text('one'), true)
    await notes.save(NAMED, text('two'), true)
    notes.forget(NAMED)
    expect(h.timers[0]!.cleared).toBe(true)
    await notes.flush(NAMED)
    expect(h.published).toHaveLength(1)
  })
})
