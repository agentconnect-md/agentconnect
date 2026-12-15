// The meeting record (meeting-notetaker.md §5): deduplication by code, final states that stay final, and its deletion.
import { afterEach, describe, expect, it } from 'vitest'
import type { LocalStore } from '../src/store/local-store.js'
import { MEETING_SCHEMA, type MeetingRecord } from '../src/store/meetings.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { openTestStore } from './store-support.js'

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

let seq = 0
function meeting(overrides: Partial<MeetingRecord> = {}): MeetingRecord {
  seq += 1
  return {
    meetingId: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    agentId: 'agent-a',
    orgId: 'org-1',
    code: 'abc-defg-hij',
    requester: { kind: 'console', userId: 'user-1' },
    requesterName: 'Alice',
    sessionKey: 'webchat:conv-1:conv-1:agent-a',
    sessionId: 'session-1',
    location: { kind: 'computer', computerId: '11111111-1111-4111-8111-111111111111' },
    displayName: 'Notetaker',
    instructions: null,
    state: 'joining',
    reason: null,
    detail: null,
    attempts: 0,
    knockedAt: null,
    joinedAt: null,
    endedAt: null,
    notifiedAt: null,
    ownerId: null,
    createdAt: 1_000 + seq,
    updatedAt: 1_000 + seq,
    ...overrides
  }
}

describe('meeting records', () => {
  it('round-trips a record and finds the live one by code', async () => {
    store = await openTestStore()
    const first = meeting({ instructions: 'focus on the release plan' })
    await store.meetings.insert(first)
    expect(await store.meetings.get('agent-a', first.meetingId)).toEqual(first)
    expect(await store.meetings.get('agent-b', first.meetingId)).toBeUndefined()
    expect((await store.meetings.liveByCode('agent-a', 'abc-defg-hij'))?.meetingId).toBe(first.meetingId)
    expect(await store.meetings.liveByCode('agent-b', 'abc-defg-hij')).toBeUndefined()
    expect(await store.meetings.liveByCode('agent-a', 'xyz-abcd-efg')).toBeUndefined()
  })

  it('applies progress only while live, so a late status never reopens a final meeting', async () => {
    store = await openTestStore()
    const record = meeting()
    await store.meetings.insert(record)
    expect(
      await store.meetings.progress(record.meetingId, { state: 'waiting', attempts: 1, knockedAt: 5_000 }, 5_001)
    ).toBe(true)
    expect(
      await store.meetings.progress(record.meetingId, { state: 'ended', endedAt: 9_000, reason: null }, 9_001)
    ).toBe(true)
    expect(await store.meetings.progress(record.meetingId, { state: 'in_call', joinedAt: 9_500 }, 9_501)).toBe(false)
    const read = await store.meetings.get('agent-a', record.meetingId)
    expect(read).toMatchObject({ state: 'ended', attempts: 1, knockedAt: 5_000, endedAt: 9_000, joinedAt: null })
    expect(await store.meetings.liveByCode('agent-a', record.code)).toBeUndefined()
  })

  it('lists live meetings by holder and agent, and owed notices', async () => {
    store = await openTestStore()
    const mine = meeting({ ownerId: 'member-1' })
    const theirs = meeting({ ownerId: 'member-0', code: 'aaa-bbbb-ccc' })
    const otherAgent = meeting({ ownerId: 'member-0', agentId: 'agent-b' })
    const failed = meeting({ ownerId: 'member-1', state: 'failed', reason: 'denied', updatedAt: 50_000 })
    for (const record of [mine, theirs, otherAgent, failed]) await store.meetings.insert(record)
    expect((await store.meetings.live({ ownerId: 'member-1' })).map((m) => m.meetingId)).toEqual([mine.meetingId])
    expect(
      (await store.meetings.live({ notOwnerId: 'member-1', agentIds: ['agent-a'] })).map((m) => m.meetingId)
    ).toEqual([theirs.meetingId])
    expect(await store.meetings.live({ agentIds: [] })).toEqual([])
    expect((await store.meetings.live()).length).toBe(3)
    expect((await store.meetings.unnotified({ ownerId: 'member-1', since: 0 })).map((m) => m.meetingId)).toEqual([
      failed.meetingId
    ])
    expect(await store.meetings.unnotified({ since: 60_000 })).toEqual([])
    await store.meetings.notified(failed.meetingId, 70_000)
    expect(await store.meetings.unnotified({ since: 0 })).toEqual([])
  })

  it('is deleted with its agent and with the session that started it', async () => {
    store = await openTestStore()
    const kept = meeting({ agentId: 'agent-b', sessionKey: 'webchat:conv-2:conv-2:agent-b' })
    await store.meetings.insert(meeting())
    await store.meetings.insert(kept)
    expect(await store.meetings.deleteForAgent('agent-a')).toBe(1)
    expect(await store.meetings.get('agent-b', kept.meetingId)).toBeDefined()

    const key = 'webchat:conv-3:conv-3:agent-c'
    await store.upsertSession({
      key,
      agentId: 'agent-c',
      platform: 'webchat',
      channel: 'conv-3',
      thread: 'conv-3',
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    const started = meeting({ agentId: 'agent-c', sessionKey: key })
    await store.meetings.insert(started)
    expect(await store.deleteSession(key)).toBe(true)
    expect(await store.meetings.get('agent-c', started.meetingId)).toBeUndefined()
  })

  it('lists every camelCase column in canonicalColumns', () => {
    const names = new Set([...MEETING_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...names].filter((name) => !canonical.has(name))).toEqual([])
    expect([...names]).toEqual(expect.arrayContaining(['meetingId', 'requesterJson', 'notifiedAt', 'ownerId']))
  })
})
