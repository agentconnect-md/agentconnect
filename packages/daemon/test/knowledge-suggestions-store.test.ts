// The daemon's staging for knowledge an agent suggests in a turn (organization-knowledge.md §16.1), on either store backend.
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { OrganizationSuggestionInfo } from '@agentconnect.md/protocol'
import type { LocalStore } from '../src/store/local-store.js'
import { openTestStore } from './store-support.js'

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

const content = (i: number) => `# Entry ${i}\nBody.`

function info(i: number): OrganizationSuggestionInfo {
  return {
    candidateId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    kind: 'knowledge',
    operation: 'create',
    title: `Entry ${i}`,
    digest: `sha256:${createHash('sha256').update(content(i)).digest('hex')}`,
    contentBytes: Buffer.byteLength(content(i)),
    state: 'proposed',
    sessionIds: ['session-1'],
    createdAt: new Date(Date.UTC(2026, 11, 2, 0, 0, i)).toISOString()
  }
}

describe('staged knowledge suggestions', () => {
  it('stages up to the cap per agent, serves the verified body, and forgets a decided one', async () => {
    store = await openTestStore()
    const staging = store.knowledgeSuggestions
    for (let i = 0; i < 3; i += 1)
      expect(await staging.stage('agent-a', 'session-1', info(i), { kind: 'knowledge', content: content(i) }, 3)).toBe(
        true
      )
    expect(await staging.stage('agent-a', 'session-1', info(3), { kind: 'knowledge', content: content(3) }, 3)).toBe(
      false
    )
    // Another agent's count is its own.
    expect(await staging.stage('agent-b', 'session-2', info(3), { kind: 'knowledge', content: content(3) }, 3)).toBe(
      true
    )

    const inventory = await staging.inventory(['agent-a', 'agent-b'])
    expect(inventory.map((item) => [item.sourceAgentId, item.title])).toEqual([
      ['agent-a', 'Entry 0'],
      ['agent-a', 'Entry 1'],
      ['agent-a', 'Entry 2'],
      ['agent-b', 'Entry 3']
    ])
    expect(inventory[0]).toMatchObject({ source: 'agent', dreamId: 'session-1', sessionIds: ['session-1'] })
    expect((await staging.inventory(['agent-b'])).map((item) => item.title)).toEqual(['Entry 3'])
    expect(await staging.inventory([])).toEqual([])

    const read = { sourceAgentId: 'agent-a', dreamId: 'session-1', candidateId: info(1).candidateId }
    const chunk = await staging.read({ ...read, kind: 'knowledge', offset: 0, limit: 8 })
    expect(chunk).toMatchObject({ exists: true, digest: info(1).digest, offset: 0, nextOffset: 8, truncated: true })
    // The session is part of its identity: another session's id finds nothing.
    expect(await staging.read({ ...read, dreamId: 'session-x', kind: 'knowledge', offset: 0, limit: 8 })).toMatchObject(
      { exists: false }
    )

    await staging.settle('agent-a', 'session-1', info(1).candidateId)
    expect(await staging.read({ ...read, kind: 'knowledge', offset: 0, limit: 8 })).toMatchObject({ exists: false })
    expect(await staging.stage('agent-a', 'session-1', info(4), { kind: 'knowledge', content: content(4) }, 3)).toBe(
      true
    )
    expect(await staging.deleteForAgent('agent-a')).toBe(3)
    expect((await staging.inventory(['agent-a', 'agent-b'])).map((item) => item.sourceAgentId)).toEqual(['agent-b'])
  })

  it('serves nothing for a body that no longer matches its digest', async () => {
    store = await openTestStore()
    await store.knowledgeSuggestions.stage('agent-a', 'session-1', info(0), { kind: 'knowledge', content: 'other' }, 3)
    expect(
      await store.knowledgeSuggestions.read({
        sourceAgentId: 'agent-a',
        dreamId: 'session-1',
        candidateId: info(0).candidateId,
        kind: 'knowledge',
        offset: 0,
        limit: 1024
      })
    ).toMatchObject({ exists: false })
  })
})
