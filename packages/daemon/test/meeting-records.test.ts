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
    title: null,
    attendees: null,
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
    const deleted: string[][] = []
    store.meetings.onDeleted((ids) => deleted.push([...ids]))
    const kept = meeting({ agentId: 'agent-b', sessionKey: 'webchat:conv-2:conv-2:agent-b' })
    const gone = meeting()
    await store.meetings.insert(gone)
    await store.meetings.insert(kept)
    expect(await store.meetings.deleteForAgent('agent-a')).toBe(1)
    expect(await store.meetings.get('agent-b', kept.meetingId)).toBeDefined()
    // Listeners hear which meetings went, so a recording held off the store goes with them.
    expect(deleted).toEqual([[gone.meetingId]])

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
    expect(deleted).toEqual([[gone.meetingId], [started.meetingId]])
    // A delete that took no meeting tells no one.
    expect(await store.meetings.deleteForAgent('agent-z')).toBe(0)
    expect(deleted).toHaveLength(2)
  })

  it('keeps a recording while the meeting is live, its notes are not yet owed, or owed and not given up', async () => {
    store = await openTestStore()
    const since = 10_000
    const live = meeting({ state: 'in_call', joinedAt: 2_000, updatedAt: 3_000 })
    const ending = meeting({ state: 'ended', joinedAt: 2_000, updatedAt: 20_000 })
    const stale = meeting({ state: 'ended', joinedAt: 2_000, updatedAt: 5_000 })
    const never = meeting({ state: 'failed', reason: 'denied', joinedAt: null, updatedAt: 20_000 })
    const owed = meeting({ state: 'ended', joinedAt: 2_000, updatedAt: 20_000 })
    const covered = meeting({ state: 'ended', joinedAt: 2_000, updatedAt: 20_000 })
    const givenUp = meeting({ state: 'ended', joinedAt: 2_000, updatedAt: 20_000 })
    const tooOld = meeting({ state: 'ended', joinedAt: 2_000, updatedAt: 20_000 })
    for (const record of [live, ending, stale, never, owed, covered, givenUp, tooOld])
      await store.meetings.insert(record)
    for (const record of [owed, covered, givenUp]) await store.meetings.transcriptComplete(record, 20_000)
    await store.meetings.transcriptComplete(tooOld, 5_000)
    await store.meetings.notesRan(covered.meetingId, { kind: 'covered', artifactId: null }, 21_000)
    await store.meetings.notesRan(givenUp.meetingId, { kind: 'failed', final: true }, 21_000)
    const kept = async (record: MeetingRecord) => await store!.meetings.keepsRecording(record.meetingId, since)
    expect(
      await Promise.all([live, ending, stale, never, owed, covered, givenUp, tooOld].map((record) => kept(record)))
    ).toEqual([true, true, false, false, true, false, false, false])
    expect(await store.meetings.keepsRecording('00000000-0000-4000-8000-999999999999', since)).toBe(false)
  })

  it('keeps a transcript with its gaps, newest first, and deletes it with the agent or the session', async () => {
    store = await openTestStore()
    const record = meeting({ sessionKey: 'webchat:conv-9:conv-9:agent-a' })
    await store.meetings.insert(record)
    const row = (n: number, text: string | null) => ({
      meetingId: record.meetingId,
      seq: n,
      startedAt: n * 10_000,
      endedAt: n * 10_000 + 10_000,
      speaker: text ? 'Alice' : null,
      text
    })
    for (const r of [row(1, 'one'), row(2, null), row(3, 'three')]) await store.meetings.appendTranscript(r)
    await store.meetings.appendTranscript({ ...row(3, 'again') })
    expect(await store.meetings.transcript(record.meetingId, undefined, 10)).toEqual([
      row(3, 'three'),
      row(2, null),
      row(1, 'one')
    ])
    expect((await store.meetings.transcript(record.meetingId, 3, 1)).map((r) => r.seq)).toEqual([2])
    await store.meetings.transcriptComplete(record, 5_000)
    expect(await store.meetings.deleteForAgent('agent-a')).toBe(1)
    expect(await store.meetings.transcript(record.meetingId, undefined, 10)).toEqual([])
    expect(await store.meetings.notes(record.meetingId)).toBeUndefined()

    const key = 'webchat:conv-4:conv-4:agent-c'
    await store.upsertSession({
      key,
      agentId: 'agent-c',
      platform: 'webchat',
      channel: 'conv-4',
      thread: 'conv-4',
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    const started = meeting({ agentId: 'agent-c', sessionKey: key })
    await store.meetings.insert(started)
    await store.meetings.appendTranscript({ ...row(1, 'one'), meetingId: started.meetingId })
    await store.meetings.transcriptComplete(started, 5_000)
    expect(await store.deleteSession(key)).toBe(true)
    expect(await store.meetings.transcript(started.meetingId, undefined, 10)).toEqual([])
    expect(await store.meetings.notes(started.meetingId)).toBeUndefined()
  })

  it('owes notes once the transcript is complete, retries a failed run, and owes the link once written', async () => {
    store = await openTestStore()
    const record = meeting({ state: 'ended', joinedAt: 2_000, endedAt: 9_000 })
    await store.meetings.insert(record)
    const owed = (now: number) =>
      store!.meetings.notesOwed({ agentIds: ['agent-a'], since: 0, retryBefore: now - 300_000 })
    expect(await owed(10_000)).toEqual([])
    await store.meetings.transcriptComplete(record, 10_000)
    await store.meetings.transcriptComplete(record, 11_000)
    expect((await owed(10_000)).map((r) => [r.meetingId, r.attempts, r.createdAt])).toEqual([
      [record.meetingId, 0, 10_000]
    ])
    expect(await store.meetings.notesOwed({ agentIds: ['agent-b'], since: 0, retryBefore: 0 })).toEqual([])
    await store.meetings.notesRan(record.meetingId, { kind: 'failed' }, 20_000)
    expect(await owed(20_000)).toEqual([])
    expect((await owed(320_000)).map((r) => r.attempts)).toEqual([1])
    await store.meetings.notesRan(record.meetingId, { kind: 'covered', artifactId: 'art-1' }, 330_000)
    expect(await owed(900_000)).toEqual([])
    expect(await store.meetings.notes(record.meetingId)).toMatchObject({ artifactId: 'art-1', coveredAt: 330_000 })
    expect((await store.meetings.linksOwed({ agentIds: ['agent-a'], since: 0 })).map((r) => r.meetingId)).toEqual([
      record.meetingId
    ])
    await store.meetings.notesNotified(record.meetingId, 340_000)
    expect(await store.meetings.linksOwed({ agentIds: ['agent-a'], since: 0 })).toEqual([])

    const refused = meeting({ state: 'failed', joinedAt: 2_000 })
    await store.meetings.insert(refused)
    await store.meetings.transcriptComplete(refused, 10_000)
    await store.meetings.notesRan(refused.meetingId, { kind: 'failed', final: true }, 10_001)
    expect(await owed(10_000_000)).toEqual([])
    const gone = meeting({ state: 'ended', joinedAt: 2_000 })
    await store.meetings.insert(gone)
    await store.meetings.transcriptComplete(gone, 10_000)
    await store.meetings.notesRan(gone.meetingId, { kind: 'covered', artifactId: 'art-2' }, 10_001)
    await store.meetings.notesRan(gone.meetingId, { kind: 'gone' }, 10_002)
    expect(await store.meetings.notes(gone.meetingId)).toMatchObject({ artifactId: null, attempts: 1 })
  })

  it('lists final meetings that reached the call but whose notes were never made owed', async () => {
    store = await openTestStore()
    const cut = meeting({
      state: 'failed',
      reason: 'daemon_stopped',
      joinedAt: 2_000,
      ownerId: 'member-1',
      updatedAt: 50_000
    })
    const never = meeting({ state: 'failed', reason: 'denied', ownerId: 'member-1', updatedAt: 50_000 })
    const live = meeting({ state: 'in_call', joinedAt: 2_000, ownerId: 'member-1', updatedAt: 50_000 })
    const done = meeting({ state: 'ended', joinedAt: 2_000, ownerId: 'member-1', updatedAt: 50_000 })
    const theirs = meeting({ state: 'ended', joinedAt: 2_000, ownerId: 'member-0', updatedAt: 50_000 })
    for (const r of [cut, never, live, done, theirs]) await store.meetings.insert(r)
    await store.meetings.transcriptComplete(done, 60_000)
    expect((await store.meetings.uncompleted({ ownerId: 'member-1', since: 0 })).map((m) => m.meetingId)).toEqual([
      cut.meetingId
    ])
    expect(
      (await store.meetings.uncompleted({ notOwnerId: 'member-1', agentIds: ['agent-a'], since: 0 })).map(
        (m) => m.meetingId
      )
    ).toEqual([theirs.meetingId])
    expect(await store.meetings.uncompleted({ since: 60_000 })).toEqual([])
  })

  it('lists every camelCase column in canonicalColumns', () => {
    const names = new Set([...MEETING_SCHEMA.matchAll(/\b[a-z]+[A-Z][A-Za-z]*\b/g)].map((m) => m[0]))
    const canonical = new Set<string>(canonicalColumns)
    expect([...names].filter((name) => !canonical.has(name))).toEqual([])
    expect([...names]).toEqual(expect.arrayContaining(['meetingId', 'requesterJson', 'notifiedAt', 'ownerId']))
  })
})
