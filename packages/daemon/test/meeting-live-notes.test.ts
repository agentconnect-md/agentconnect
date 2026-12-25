// A meeting's notes while it runs (google-meeting-service.md §8.5): the page from the start, and each text the agent saves at once.
import { describe, expect, it } from 'vitest'
import { LiveNotes, NOTES_TITLE } from '../src/meetings/live-notes.js'
import type { MeetingSession } from '../src/store/meeting-service.js'

const SESSION: MeetingSession = { agentId: 'agent-1', meetingId: 'meeting-1', sessionKey: 'key-1', hosted: 'ours' }
const NAMED: MeetingSession = { ...SESSION, notesArtifactId: 'notes-1' }

const text = (markdown: string, title = 'Launch') => ({ markdown: Buffer.from(markdown), title })

function harness() {
  const h = {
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
    await notes.save(NAMED, text('# Refunds\n'))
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
    await notes.save(NAMED, text('one', '发布计划'))
    await notes.save(NAMED, text('two', 'Billing 发布计划'))
    h.title = 'Refunds weekly'
    await notes.save(NAMED, text('three'))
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
    await notes.save(NAMED, text('one'))
    h.title = 'Refunds weekly'
    await notes.save(NAMED, text('two'))
    h.title = undefined
    await notes.save(NAMED, text('three'))
    expect(h.published).toEqual(['undefined|one', 'Refunds weekly|two', 'Refunds weekly|three'])
  })
})

describe('a text of the agent’s', () => {
  it('can be read once the save returns, however soon after the last one', async () => {
    const { h, notes } = harness()
    await notes.save(NAMED, text('one'))
    await notes.save(NAMED, text('two'))
    expect(h.published).toEqual(['Launch|one', 'Launch|two'])
  })

  it('is published after one that is on its way', async () => {
    const { h, notes } = harness()
    let stored!: () => void
    h.storing = new Promise((resolve) => (stored = resolve))
    const first = notes.save(NAMED, text('one'))
    await new Promise((resolve) => setImmediate(resolve))
    const second = notes.save(NAMED, text('two'))
    stored()
    await Promise.all([first, second])
    expect(h.published).toEqual(['Launch|one', 'Launch|two'])
  })

  it('is told to the agent when it could not be published, and is tried again', async () => {
    const { h, notes } = harness()
    h.down = true
    await expect(notes.save(NAMED, text('one'))).rejects.toThrow('storage is down')
    await notes.flush(NAMED)
    expect(h.warned).toHaveLength(1)
    h.down = false
    await notes.ensure(NAMED)
    await notes.ensure(NAMED)
    expect(h.published).toEqual(['Launch|one'])
  })

  it('is dropped once the meeting is over', async () => {
    const { h, notes } = harness()
    h.down = true
    await expect(notes.save(NAMED, text('one'))).rejects.toThrow()
    h.down = false
    notes.forget(NAMED)
    await notes.flush(NAMED)
    expect(h.published).toEqual([])
  })
})
