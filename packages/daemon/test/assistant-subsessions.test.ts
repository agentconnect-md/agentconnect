// The assistant-mode sub-session index (assistant-mode.md §5.6): one contract suite, run on SQLite by default and on PostgreSQL by store-postgres.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { shortTaskIds } from '../src/assistant/task-ids.js'
import { Daemon } from '../src/daemon.js'
import { subsessionCoordinate } from '../src/session/subsession-coordinate.js'
import { ASSISTANT_SUBSESSION_SCHEMA, LOOK_BACK_COLUMN_TYPES } from '../src/store/assistant-subsessions.js'
import { LocalStore, SCHEMA_VERSION, sessionKey } from '../src/store/local-store.js'
import { PostgresAsyncDatabase } from '../src/store/postgres-async-database.js'
import { canonicalColumns } from '../src/store/postgres-dialect.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { openTestStore, tempStorePath, usingPostgresStore } from './store-support.js'

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

async function open(): Promise<LocalStore> {
  store = await openTestStore()
  return store
}

/** A fresh agent id per case: the pool store is shared by every suite of a worker. */
const agent = (): string => `agent-${randomUUID()}`

const childKey = (agentId: string, id: string): string =>
  sessionKey('slack', 'C0GENERAL', subsessionCoordinate(id), agentId, 'T0EXAMPLE')

const row = (agentId: string, id: string, parentSessionId = 'sid-parent-1') => ({
  agentId,
  childSessionKey: childKey(agentId, id),
  parentSessionId,
  parentSessionKey: sessionKey('slack', 'C0GENERAL', 'append:1', agentId, 'T0EXAMPLE'),
  now: 1_000
})

/** A follow-up, a watch task (assistant-mode.md §5.18), indexed under the rows' owner. */
const openWatch = (s: LocalStore, agentId: string, id: string, now: number) =>
  s.assistantWatchTasks.open({
    taskKey: childKey(agentId, id),
    agentId,
    title: `Follow-up ${id}`,
    origin: { platform: 'slack', channel: 'C0GENERAL', transportScope: 'T0EXAMPLE' },
    owner: { sessionId: 'sid-parent-1', key: row(agentId, id).parentSessionKey },
    now
  })

describe('the assistant sub-session index', () => {
  it('records a delegation once, partitioned by agent', async () => {
    const s = await open()
    const a = agent()
    expect(await s.assistantSubsessions.open(row(a, '1'))).toBe(true)
    expect(await s.assistantSubsessions.open({ ...row(a, '1', 'sid-other'), now: 2_000 })).toBe(false)
    expect(await s.assistantSubsessions.get(a, childKey(a, '1'))).toEqual({
      agentId: a,
      childSessionKey: childKey(a, '1'),
      parentSessionId: 'sid-parent-1',
      parentSessionKey: sessionKey('slack', 'C0GENERAL', 'append:1', a, 'T0EXAMPLE'),
      state: 'open',
      createdAt: 1_000,
      changedAt: 1_000
    })
    expect(await s.assistantSubsessions.get(agent(), childKey(a, '1'))).toBeUndefined()
  })

  it('drops only the removed agent’s rows', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    await s.assistantSubsessions.open(row(a, '1'))
    await s.assistantSubsessions.open(row(a, '2'))
    await s.assistantSubsessions.open(row(b, '1'))
    expect(await s.assistantSubsessions.deleteForAgent(a)).toBe(2)
    expect(await s.assistantSubsessions.get(a, childKey(a, '1'))).toBeUndefined()
    expect(await s.assistantSubsessions.get(b, childKey(b, '1'))).toBeDefined()
  })

  it('drops a child’s row when its session is purged, and keeps its siblings', async () => {
    const s = await open()
    const a = agent()
    await s.assistantSubsessions.open(row(a, '1'))
    await s.assistantSubsessions.open(row(a, '2'))
    for (const id of ['1', '2']) {
      await s.upsertSession({
        key: childKey(a, id),
        agentId: a,
        platform: 'slack',
        channel: 'C0GENERAL',
        thread: subsessionCoordinate(id),
        transportScope: 'T0EXAMPLE',
        acpSessionId: `acp-${id}`,
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: 1_000
      })
    }
    expect(await s.deleteSession(childKey(a, '1'))).toBe(true)
    expect(await s.assistantSubsessions.get(a, childKey(a, '1'))).toBeUndefined()
    expect(await s.assistantSubsessions.get(a, childKey(a, '2'))).toBeDefined()
  })

  it('settles an open row once, to done or failed', async () => {
    const s = await open()
    const a = agent()
    await s.assistantSubsessions.open(row(a, '1'))
    await s.assistantSubsessions.open(row(a, '2'))
    expect(await s.assistantSubsessions.finish(a, childKey(a, '1'), 'done')).toBe(true)
    expect(await s.assistantSubsessions.finish(a, childKey(a, '1'), 'failed')).toBe(false)
    expect(await s.assistantSubsessions.finish(a, childKey(a, '2'), 'failed')).toBe(true)
    expect(await s.assistantSubsessions.finish(a, childKey(a, '3'), 'done')).toBe(false)
    expect((await s.assistantSubsessions.get(a, childKey(a, '1')))?.state).toBe('done')
    expect((await s.assistantSubsessions.get(a, childKey(a, '2')))?.state).toBe('failed')
  })

  it('opens below the limit only, counting the agent’s own open rows', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    const cap = { limit: 2, startedSince: 0 }
    expect(await s.assistantSubsessions.openWithinLimit(row(a, '1'), cap)).toBe(true)
    expect(await s.assistantSubsessions.openWithinLimit(row(a, '2'), cap)).toBe(true)
    expect(await s.assistantSubsessions.openWithinLimit(row(a, '3'), cap)).toBe(false)
    expect(await s.assistantSubsessions.get(a, childKey(a, '3'))).toBeUndefined()
    // Another agent's sub-sessions are its own.
    expect(await s.assistantSubsessions.openWithinLimit(row(b, '1'), cap)).toBe(true)
    // A settled row frees its place.
    await s.assistantSubsessions.finish(a, childKey(a, '1'), 'failed')
    expect(await s.assistantSubsessions.openWithinLimit(row(a, '3'), cap)).toBe(true)
    expect(await s.assistantSubsessions.get(a, childKey(a, '3'))).toMatchObject({ state: 'open', createdAt: 1_000 })
  })

  it('stops counting an open row whose session never appeared, once it is past the start grace', async () => {
    const s = await open()
    const a = agent()
    await s.assistantSubsessions.open(row(a, 'lost'))
    await s.assistantSubsessions.open(row(a, 'running'))
    await s.upsertSession({
      key: childKey(a, 'running'),
      agentId: a,
      platform: 'slack',
      channel: 'C0GENERAL',
      thread: subsessionCoordinate('running'),
      transportScope: 'T0EXAMPLE',
      acpSessionId: 'acp-running',
      state: 'prompting',
      lastDeliveredTs: null,
      updatedAt: 1_000
    })
    // Both rows were opened at 1_000: within the grace both count, past it only the one with a session does.
    const next = { ...row(a, 'next'), now: 2_000 }
    expect(await s.assistantSubsessions.openWithinLimit(next, { limit: 2, startedSince: 1_000 })).toBe(false)
    expect(await s.assistantSubsessions.openWithinLimit(next, { limit: 2, startedSince: 1_001 })).toBe(true)
    // The new row, still within its grace, counts beside the running one.
    expect(await s.assistantSubsessions.openWithinLimit(row(a, 'after'), { limit: 2, startedSince: 1_001 })).toBe(false)
  })

  it('lists the agent’s open rows first, then the newest, within the limit', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    await s.assistantSubsessions.open({ ...row(a, 'old-open'), now: 1_000 })
    await s.assistantSubsessions.open({ ...row(a, 'done'), now: 3_000 })
    await s.assistantSubsessions.open({ ...row(a, 'new-open'), now: 2_000 })
    await s.assistantSubsessions.open({ ...row(a, 'failed'), now: 4_000 })
    await s.assistantSubsessions.open(row(b, 'other'))
    await s.assistantSubsessions.finish(a, childKey(a, 'done'), 'done')
    await s.assistantSubsessions.finish(a, childKey(a, 'failed'), 'failed')
    const listed = await s.assistantSubsessions.list(a, 10)
    expect(listed.map((r) => [r.childSessionKey, r.state])).toEqual([
      [childKey(a, 'new-open'), 'open'],
      [childKey(a, 'old-open'), 'open'],
      [childKey(a, 'failed'), 'failed'],
      [childKey(a, 'done'), 'done']
    ])
    expect((await s.assistantSubsessions.list(a, 2)).map((r) => r.state)).toEqual(['open', 'open'])
  })

  it('lists one conversation’s rows newest first and pages from a row, ties broken by key', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    await s.assistantSubsessions.open({ ...row(a, '1'), now: 1_000 })
    await s.assistantSubsessions.open({ ...row(a, '3'), now: 2_000 })
    await s.assistantSubsessions.open({ ...row(a, '2'), now: 2_000 })
    await s.assistantSubsessions.open({ ...row(a, '4'), now: 3_000 })
    await s.assistantSubsessions.open({ ...row(a, 'elsewhere', 'sid-parent-2'), now: 4_000 })
    await s.assistantSubsessions.open({ ...row(b, '9'), now: 5_000 })
    await s.assistantSubsessions.finish(a, childKey(a, '4'), 'done')
    const keys = (rows: { childSessionKey: string }[]) => rows.map((r) => r.childSessionKey)

    const all = await s.assistantSubsessions.listForParent(a, 'sid-parent-1', { limit: 10 })
    expect(keys(all)).toEqual([childKey(a, '4'), childKey(a, '2'), childKey(a, '3'), childKey(a, '1')])
    const first = await s.assistantSubsessions.listForParent(a, 'sid-parent-1', { limit: 2 })
    expect(keys(first)).toEqual([childKey(a, '4'), childKey(a, '2')])
    const last = first.at(-1)!
    const next = await s.assistantSubsessions.listForParent(a, 'sid-parent-1', {
      limit: 2,
      after: { createdAt: last.createdAt, childSessionKey: last.childSessionKey }
    })
    expect(keys(next)).toEqual([childKey(a, '3'), childKey(a, '1')])
    expect(await s.assistantSubsessions.listForParent(b, 'sid-parent-1', { limit: 10 })).toEqual([
      expect.objectContaining({ childSessionKey: childKey(b, '9') })
    ])
    expect(await s.assistantSubsessions.listForParent(a, 'sid-unknown', { limit: 10 })).toEqual([])
  })

  it('lists every row reporting to one owning session by id and key, running first, with the total', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    const index = s.assistantSubsessions
    const owner = { sessionId: 'sid-parent-1', key: row(a, 'x').parentSessionKey }
    await index.open({ ...row(a, 'done'), now: 1_000 })
    await index.open({ ...row(a, 'task-approved'), now: 2_000 })
    await openWatch(s, a, 'check-1', 3_000)
    await index.open({ ...row(a, 'running'), now: 500 })
    await index.finish(a, childKey(a, 'done'), 'done')
    await index.finish(a, childKey(a, 'check-1'), 'failed')
    // Another owner by id, the same id on another key (a session recreated elsewhere), and another agent.
    await index.open({ ...row(a, 'elsewhere', 'sid-parent-2'), now: 4_000 })
    await index.open({ ...row(a, 'other-key'), parentSessionKey: 'slack:C0GENERAL:append:2:x', now: 4_000 })
    await index.open({ ...row(b, 'theirs'), now: 4_000 })
    const keys = (rows: { childSessionKey: string }[]) => rows.map((r) => r.childSessionKey)

    const all = await index.listForOwner(a, owner, 10)
    expect(all.total).toBe(4)
    expect(keys(all.rows)).toEqual([
      childKey(a, 'task-approved'),
      childKey(a, 'running'),
      childKey(a, 'check-1'),
      childKey(a, 'done')
    ])
    expect(all.rows.find((r) => r.childSessionKey === childKey(a, 'check-1'))).toMatchObject({ mode: 'watch' })
    // A session that does not own its place's follow-ups lists none of them.
    const without = await index.listForOwner(a, owner, 10, { followUps: false })
    expect([keys(without.rows), without.total]).toEqual([
      [childKey(a, 'task-approved'), childKey(a, 'running'), childKey(a, 'done')],
      3
    ])
    const capped = await index.listForOwner(a, owner, 1)
    expect([keys(capped.rows), capped.total]).toEqual([[childKey(a, 'task-approved')], 4])
    // Past the running ones, a task whose session changed last comes first, however long ago it opened.
    await s.upsertSession({
      key: childKey(a, 'done'),
      agentId: a,
      platform: 'slack',
      channel: 'C0GENERAL',
      thread: subsessionCoordinate('done'),
      transportScope: 'T0EXAMPLE',
      acpSessionId: 'acp-done',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 9_000
    })
    expect(keys((await index.listForOwner(a, owner, 10)).rows).slice(2)).toEqual([
      childKey(a, 'done'),
      childKey(a, 'check-1')
    ])
    expect(await index.listForOwner(a, { ...owner, sessionId: 'sid-unknown' }, 10)).toEqual({ rows: [], total: 0 })
    expect(await index.listForOwner(b, owner, 10)).toEqual({ rows: [], total: 0 })
  })

  it('leaves out what a delegation opened for a session that delegates no task (auto-session-mode.md §5.1)', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const owner = { sessionId: 'sid-parent-1', key: row(a, 'x').parentSessionKey }
    await index.open({ ...row(a, 'delegated'), now: 1_000 })
    await index.open({ ...row(a, 'research-1'), now: 2_000 })
    await index.open({ ...row(a, 'task-approved'), now: 3_000 })
    await openWatch(s, a, 'check-1', 4_000)
    const keys = (rows: { childSessionKey: string }[]) => rows.map((r) => r.childSessionKey).sort()
    const own = await index.listForOwner(a, owner, 10, { delegatedTasks: false })
    expect([keys(own.rows), own.total]).toEqual([
      [childKey(a, 'check-1'), childKey(a, 'research-1'), childKey(a, 'task-approved')].sort(),
      3
    ])
    const delegations = await index.listForOwner(a, owner, 10, { followUps: false, delegatedTasks: false })
    expect([keys(delegations.rows), delegations.total]).toEqual([
      [childKey(a, 'research-1'), childKey(a, 'task-approved')].sort(),
      2
    ])
    expect((await index.listForOwner(a, owner, 10)).total).toBe(4)
  })
})

describe('the failure report a sub-session index row holds (assistant-mode.md §5.7)', () => {
  it('holds a claimed report in `reporting`, counts its refused attempts, and settles it once', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    const index = s.assistantSubsessions
    await index.open(row(a, '1'))
    await index.open(row(a, '2'))
    expect(await index.claimReport(a, childKey(a, '1'), '{"text":"ended"}')).toBe(true)
    expect(await index.claimReport(a, childKey(a, '1'), '{"text":"again"}')).toBe(false)
    // Out of `open`, nothing else settles it: neither its own report nor a second claim.
    expect(await index.finish(a, childKey(a, '1'), 'done')).toBe(false)
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ state: 'reporting', endReport: '{"text":"ended"}' })
    expect(await index.get(a, childKey(a, '1'))).not.toHaveProperty('reportAttempts')

    expect(await index.countReportAttempt(a, childKey(a, '1'))).toBe(1)
    expect(await index.countReportAttempt(a, childKey(a, '1'))).toBe(2)
    expect(await index.countReportAttempt(a, childKey(a, '2'))).toBeUndefined()
    expect((await index.listReporting(a)).map((r) => [r.childSessionKey, r.reportAttempts])).toEqual([
      [childKey(a, '1'), 2]
    ])
    expect(await index.listReporting(b)).toEqual([])
    // A row whose turn has ended is no longer running, so it frees its place under the cap.
    expect(await index.openWithinLimit(row(a, '3'), { limit: 2, startedSince: 0 })).toBe(true)

    expect(await index.settleReport(a, childKey(a, '1'))).toBe(true)
    expect(await index.settleReport(a, childKey(a, '1'))).toBe(false)
    expect(await index.settleReport(a, childKey(a, '2'))).toBe(false)
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ state: 'failed', reportAttempts: 2 })
    expect(await index.listReporting(a)).toEqual([])
    expect(await index.countReportAttempt(a, childKey(a, '1'))).toBeUndefined()
  })

  it('lists the open delegations with no delivery left in the inbox, oldest first', async () => {
    const s = await open()
    const [a, b] = [agent(), agent()]
    const index = s.assistantSubsessions
    await index.open({ ...row(a, '1'), now: 2_000 })
    for (const id of ['2', '3', '4']) await index.open(row(a, id))
    await openWatch(s, a, 'check-5', 1_000)
    await index.checking(a, childKey(a, 'check-5'))
    await index.open(row(b, '6'))
    await index.finish(a, childKey(a, '3'), 'done')
    const kept = `inbox-${a}`
    await s.appendInbox({ id: kept, sessionKey: childKey(a, '4'), agentId: a, msg: '{}', enqueuedAt: '1' })

    const listed = async () => (await index.listOpenWithoutInbox(a)).map((r) => r.childSessionKey)
    expect(await listed()).toEqual([childKey(a, '2'), childKey(a, '1')])
    await s.removeInbox(kept)
    expect(await listed()).toEqual([childKey(a, '2'), childKey(a, '4'), childKey(a, '1')])
  })
})

describe('work rounds and parent inputs (send-message-guide.md §8.4, §8.6)', () => {
  it('reopens a settled row as its next round only below the limit, and only from the round it names', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const cap = { limit: 1, startedSince: 0 }
    await index.open(row(a, '1'))
    await index.open(row(a, '2'))
    expect(await index.finish(a, childKey(a, '1'), 'done')).toBe(true)
    // Row 2 still runs, so round 2 of row 1 waits for a slot.
    expect(await index.reopenWithinLimit(a, childKey(a, '1'), 1, cap)).toBe('limit')
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ state: 'done' })
    expect(await index.reopenWithinLimit(a, childKey(a, '2'), 1, cap)).toBe('changed')
    await index.finish(a, childKey(a, '2'), 'failed')
    expect(await index.reopenWithinLimit(a, childKey(a, '1'), 2, cap)).toBe('changed')
    expect(await index.reopenWithinLimit(a, childKey(a, '1'), 1, cap)).toBe('opened')
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ state: 'open', round: 2 })
    expect(await index.reopenWithinLimit(a, childKey(a, '2'), 1, cap)).toBe('limit')
    // A guard on the round: an older round's settlement or report claim changes nothing.
    expect(await index.finish(a, childKey(a, '1'), 'failed', 1)).toBe(false)
    expect(await index.claimReport(a, childKey(a, '1'), '{"text":"old"}', 1)).toBe(false)
    expect(await index.claimReport(a, childKey(a, '1'), '{"text":"new","round":2}', 2)).toBe(true)
    expect(await index.settleReport(a, childKey(a, '1'), 'done')).toBe(true)
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ state: 'done', round: 2 })
  })

  it('claims one submission once and keeps its receipt, dropped with the agent', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    expect(await index.claimInput(a, 'sub-1', childKey(a, '1'), 1_000)).toBe(true)
    expect(await index.claimInput(a, 'sub-1', childKey(a, '1'), 1_001)).toBe(false)
    expect(await index.getInput(a, 'sub-1')).toEqual({
      agentId: a,
      submissionId: 'sub-1',
      childSessionKey: childKey(a, '1'),
      round: 0
    })
    await index.settleInput(a, 'sub-1', 2, '{"delivered":true}')
    expect(await index.getInput(a, 'sub-1')).toMatchObject({ round: 2, receipt: '{"delivered":true}' })
    await index.deleteForAgent(a)
    expect(await index.getInput(a, 'sub-1')).toBeUndefined()
  })
})

describe('the thread a task’s round reports in (assistant-mode.md §5.7)', () => {
  it('keeps the asking turn’s thread from the open, replaces it per round, and clears it', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await index.openWithinLimit({ ...row(a, '1'), replyThread: '200.1' }, { limit: 3, startedSince: 0 })
    await index.open(row(a, '2'))
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ replyThread: '200.1' })
    expect(await index.get(a, childKey(a, '2'))).not.toHaveProperty('replyThread')
    await index.setReplyThread(a, childKey(a, '1'), '300.1')
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ replyThread: '300.1' })
    await index.setReplyThread(a, childKey(a, '1'), null)
    expect(await index.get(a, childKey(a, '1'))).not.toHaveProperty('replyThread')
  })
})

describe('the task model: title, summary and attached threads (auto-session-mode.md §6)', () => {
  const thread = (a: string, id: string, ts: string, sinceRound = 1) => ({
    agentId: a,
    childSessionKey: childKey(a, id),
    platform: 'slack',
    channel: 'C0GENERAL',
    transportScope: 'T0EXAMPLE',
    thread: ts,
    sinceRound,
    now: 2_000
  })

  it('keeps the title a task opened with, and its summary with the turns since', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await index.openWithinLimit({ ...row(a, '1'), title: 'Fix the flaky test' }, { limit: 3, startedSince: 0 })
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ title: 'Fix the flaky test' })
    expect(await index.get(a, childKey(a, '1'))).not.toHaveProperty('summary')
    expect(await index.countTurn(a, childKey(a, '1'))).toBe(1)
    expect(await index.countTurn(a, childKey(a, '1'))).toBe(2)
    expect(
      await index.setSummary(a, childKey(a, '1'), { summary: 'Scope: the e2e test. Status: in progress.', now: 3_000 })
    ).toBe(true)
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({
      title: 'Fix the flaky test',
      summary: 'Scope: the e2e test. Status: in progress.',
      summaryUpdatedAt: 3_000
    })
    expect(await index.get(a, childKey(a, '1'))).not.toHaveProperty('turnsSinceSummary')
    // The title changes only together with the summary.
    await index.setSummary(a, childKey(a, '1'), { summary: 'Done.', title: 'Flaky test fixed', now: 4_000 })
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ title: 'Flaky test fixed', summary: 'Done.' })
    await expect(index.setSummary(a, childKey(a, '1'), { summary: 'x'.repeat(501), now: 5_000 })).rejects.toThrow(
      /at most 500/
    )
    // The summary replaces the opening message's start, which is kept beside it.
    expect(await index.get(a, childKey(a, '1'))).not.toHaveProperty('background')
    expect(await index.setSummary(a, childKey(a, 'missing'), { summary: 'x', now: 5_000 })).toBe(false)
    expect(await index.countTurn(a, childKey(a, 'missing'))).toBeUndefined()
  })

  it('keeps the start of the message a task opened with, cut to a summary’s length', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await index.open({ ...row(a, '1'), background: '  write the release notes\n' })
    await index.openWithinLimit({ ...row(a, '2'), background: 'é'.repeat(600) }, { limit: 3, startedSince: 0 })
    await index.open({ ...row(a, '3'), background: '   ' })
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ background: 'write the release notes' })
    const cut = (await index.get(a, childKey(a, '2')))!.background!
    expect([...cut]).toHaveLength(500)
    expect(cut.endsWith('é…')).toBe(true)
    expect(await index.get(a, childKey(a, '3'))).not.toHaveProperty('background')
  })

  it('attaches a thread to one task only, finds the task by its thread, and releases them', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await index.open(row(a, '1'))
    await index.open(row(a, '2'))
    expect(await index.attachThread({ ...thread(a, '1', '100.1'), reportThread: '200.1' })).toBe(true)
    expect(await index.attachThread({ ...thread(a, '1', '100.2'), now: 3_000 })).toBe(true)
    // A thread already attached stays with its task, and an unknown task takes none.
    expect(await index.attachThread(thread(a, '2', '100.1'))).toBe(false)
    expect(await index.attachThread(thread(a, 'missing', '100.3'))).toBe(false)
    expect((await index.threadsOf(a, childKey(a, '1'))).map((t) => t.thread)).toEqual(['100.1', '100.2'])
    expect(await index.threadsOf(a, childKey(a, '1'))).toContainEqual({
      agentId: a,
      childSessionKey: childKey(a, '1'),
      platform: 'slack',
      channel: 'C0GENERAL',
      transportScope: 'T0EXAMPLE',
      thread: '100.1',
      reportThread: '200.1',
      sinceRound: 1,
      attachedAt: 2_000
    })
    const at = { platform: 'slack', channel: 'C0GENERAL', transportScope: 'T0EXAMPLE', thread: '100.2' }
    expect(await index.taskOfThread(a, at)).toBe(childKey(a, '1'))
    expect(await index.taskOfThread(a, { ...at, transportScope: null })).toBeUndefined()
    expect(await index.taskOfThread(agent(), at)).toBeUndefined()
    expect(await index.detachThreads(a, childKey(a, '1'))).toBe(2)
    expect(await index.taskOfThread(a, at)).toBeUndefined()
    // A released thread can be attached again.
    expect(await index.attachThread(thread(a, '2', '100.1'))).toBe(true)
  })

  it('keeps a threaded task out of the cap and its reports, from the round its first thread names', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const cap = { limit: 1, startedSince: 0 }
    expect(await index.openWithinLimit(row(a, '1'), cap)).toBe(true)
    expect(await index.openWithinLimit(row(a, '2'), cap)).toBe(false)
    expect(await index.reportsRound(a, childKey(a, '1'), 1)).toBe(true)
    // The round running when the thread attaches still reports once; later rounds do not.
    expect(await index.attachThread(thread(a, '1', '100.1', 2))).toBe(true)
    expect(await index.reportsRound(a, childKey(a, '1'), 1)).toBe(true)
    expect(await index.reportsRound(a, childKey(a, '1'), 2)).toBe(false)
    expect(await index.openWithinLimit(row(a, '2'), cap)).toBe(true)
    // A threaded task's next round opens whatever runs; a background one's still waits for a slot.
    await index.finish(a, childKey(a, '1'), 'done')
    expect(await index.reopenWithinLimit(a, childKey(a, '1'), 1, cap)).toBe('opened')
    expect(await index.open(row(a, '3'))).toBe(true)
    await index.finish(a, childKey(a, '3'), 'done')
    expect(await index.reopenWithinLimit(a, childKey(a, '3'), 1, cap)).toBe('limit')
  })

  it('knows a session still has a background task of its own running or reporting', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const parentKey = childKey(a, 'parent')
    const nested = (id: string) => ({ ...row(a, id), parentSessionKey: parentKey })
    expect(await index.hasRunningChildren(a, parentKey)).toBe(false)
    await index.open(nested('1'))
    expect(await index.hasRunningChildren(a, parentKey)).toBe(true)
    expect(await index.hasRunningChildren(agent(), parentKey)).toBe(false)
    await index.claimReport(a, childKey(a, '1'), '{"text":"ended"}')
    expect(await index.hasRunningChildren(a, parentKey)).toBe(true)
    await index.settleReport(a, childKey(a, '1'), 'done')
    expect(await index.hasRunningChildren(a, parentKey)).toBe(false)
    // A threaded child reports to its threads, never to this session.
    await index.open(nested('2'))
    await index.attachThread(thread(a, '2', '100.1'))
    expect(await index.hasRunningChildren(a, parentKey)).toBe(false)
  })

  it('runs a threaded task again on its next turn, in its next round, and leaves a background one to its parent', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await index.open(row(a, '1'))
    await index.open(row(a, '2'))
    await index.attachThread(thread(a, '1', '100.1'))
    // Already running.
    expect(await index.resumeThreaded(a, childKey(a, '1'))).toBe(false)
    await index.finish(a, childKey(a, '1'), 'done')
    await index.finish(a, childKey(a, '2'), 'done')
    expect(await index.resumeThreaded(a, childKey(a, '1'))).toBe(true)
    expect(await index.get(a, childKey(a, '1'))).toMatchObject({ state: 'open', round: 2 })
    expect(await index.resumeThreaded(a, childKey(a, '2'))).toBe(false)
    expect(await index.get(a, childKey(a, '2'))).toMatchObject({ state: 'done' })
    expect(await index.resumeThreaded(a, childKey(a, 'missing'))).toBe(false)
  })

  it('hands one parent’s threaded tasks to another and leaves its background ones (auto-session-mode.md §8)', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    for (const id of ['threaded', 'background']) await index.open(row(a, id))
    await index.attachThread(thread(a, 'threaded', '100.1'))
    const successor = { sessionId: 'sid-parent-2', key: sessionKey('slack', 'C0GENERAL', 'append:2', a, 'T0EXAMPLE') }
    expect(await index.adoptThreaded(a, row(a, 'threaded').parentSessionKey, successor)).toEqual([
      row(a, 'threaded').childSessionKey
    ])
    expect(await index.get(a, childKey(a, 'threaded'))).toMatchObject({
      parentSessionId: successor.sessionId,
      parentSessionKey: successor.key
    })
    expect(await index.get(a, childKey(a, 'background'))).toMatchObject({ parentSessionId: 'sid-parent-1' })
    expect(await index.adoptThreaded(agent(), successor.key, successor)).toEqual([])
  })

  it('closes the settled threaded tasks idle past a time, whose threads become unowned (auto-session-mode.md §6.5)', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const ids = ['idle', 'unstarted', 'active', 'running', 'background']
    for (const id of ids) await index.open({ ...row(a, id), now: 1_000 })
    for (const [n, id] of ['idle', 'unstarted', 'active', 'running'].entries())
      await index.attachThread(thread(a, id, `100.${n}`))
    for (const id of ['idle', 'unstarted', 'active', 'background']) await index.finish(a, childKey(a, id), 'done')
    for (const [id, updatedAt] of [
      ['idle', 2_000],
      ['active', 9_000]
    ] as const)
      await s.upsertSession({
        key: childKey(a, id),
        agentId: a,
        platform: 'slack',
        channel: 'C0GENERAL',
        thread: subsessionCoordinate(id),
        transportScope: 'T0EXAMPLE',
        acpSessionId: `acp-${id}`,
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt
      })
    expect((await index.closeIdleThreaded(a, 5_000, 6_000)).sort()).toEqual(
      [childKey(a, 'idle'), childKey(a, 'unstarted')].sort()
    )
    // Closed reads as gone everywhere but readTask's record, which is kept for a window (assistant-mode.md §5.18 ④).
    expect(await index.get(a, childKey(a, 'idle'))).toBeUndefined()
    expect(await index.record(a, childKey(a, 'idle'))).toMatchObject({ state: 'done', closedAt: 6_000 })
    expect((await index.listPlaced(a)).map((one) => one.childSessionKey)).not.toContain(childKey(a, 'idle'))
    const at = { platform: 'slack', channel: 'C0GENERAL', transportScope: 'T0EXAMPLE', thread: '100.0' }
    expect(await index.taskOfThread(a, at)).toBeUndefined()
    for (const id of ['active', 'running', 'background']) expect(await index.get(a, childKey(a, id))).toBeDefined()
    expect(await index.taskOfThread(a, { ...at, thread: '100.2' })).toBe(childKey(a, 'active'))
    expect(await index.closeIdleThreaded(a, 5_000)).toEqual([])
  })

  it('adopts a conversation’s recent unowned thread sessions and releases them again (auto-session-mode.md §3.5)', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const conversation = { platform: 'slack', channel: 'C0GENERAL', transportScope: 'T0EXAMPLE' }
    const onThread = (ts: string, channel = 'C0GENERAL') => sessionKey('slack', channel, ts, a, 'T0EXAMPLE')
    const seed = async (thread: string, over: Partial<Parameters<LocalStore['upsertSession']>[0]> = {}) =>
      await s.upsertSession({
        key: onThread(thread, over.channel),
        agentId: a,
        platform: 'slack',
        channel: 'C0GENERAL',
        thread,
        transportScope: 'T0EXAMPLE',
        acpSessionId: `acp-${thread}`,
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: 9_000,
        ...over
      })
    await seed('100.1')
    await s.setSessionTitle(onThread('100.1'), 'Fix the flaky test')
    await seed('100.2', { state: 'prompting' })
    await seed('100.3', { updatedAt: 1_000 })
    await seed('100.4', { originSessionId: 'sid-caller' })
    await seed(subsessionCoordinate('bg'))
    await seed('append:5')
    await seed('100.6', { channel: 'C0OTHER' })
    // A thread another task already holds is not adopted with its session.
    await seed('100.7')
    await index.open({ ...row(a, 'holder'), now: 1_000 })
    await index.attachThread(thread(a, 'holder', '100.7'))

    const found = await index.unownedThreadSessions(a, conversation, 5_000)
    expect(found).toEqual([
      { key: onThread('100.1'), thread: '100.1', title: 'Fix the flaky test', running: false },
      { key: onThread('100.2'), thread: '100.2', running: true }
    ])
    const parent = { parentSessionId: 'sid-coordinator', parentSessionKey: 'coordinator-key' }
    for (const session of found)
      expect(
        await index.adoptThreadSession({
          agentId: a,
          childSessionKey: session.key,
          ...parent,
          title: session.title ?? 'Conversation',
          ...conversation,
          thread: session.thread,
          running: session.running,
          now: 9_500
        })
      ).toBe(true)
    expect(await index.get(a, onThread('100.1'))).toMatchObject({ title: 'Fix the flaky test', state: 'done' })
    expect(await index.get(a, onThread('100.2'))).toMatchObject({ title: 'Conversation', state: 'open' })
    expect(await index.taskOfThread(a, { ...conversation, thread: '100.1' })).toBe(onThread('100.1'))
    expect(await index.unownedThreadSessions(a, conversation, 5_000)).toEqual([])
    // A thread held by another task refuses the adoption, which leaves no row behind.
    expect(
      await index.adoptThreadSession({
        agentId: a,
        childSessionKey: onThread('100.7'),
        ...parent,
        ...conversation,
        thread: '100.7',
        running: false,
        now: 9_500
      })
    ).toBe(false)
    expect(await index.get(a, onThread('100.7'))).toBeUndefined()

    expect(await index.threadedConversations(a)).toEqual([conversation])
    const tasks = await index.threadedTasksIn(a, conversation)
    expect(tasks.map((task) => task.childSessionKey).sort()).toEqual(
      [onThread('100.1'), onThread('100.2'), childKey(a, 'holder')].sort()
    )
    expect(tasks.find((task) => task.childSessionKey === onThread('100.1'))?.parentSessionKey).toBe('coordinator-key')
    for (const task of tasks) expect(await index.closeTask(a, task.childSessionKey, 9_800)).toBe(true)
    expect(await index.closeTask(a, onThread('100.1'))).toBe(false)
    expect(await index.get(a, onThread('100.1'))).toBeUndefined()
    expect(await index.record(a, onThread('100.1'))).toMatchObject({ closedAt: 9_800, title: 'Fix the flaky test' })
    expect(await index.threadsOf(a, onThread('100.1'))).toEqual([])
    expect(await index.threadedConversations(a)).toEqual([])
    // A closed task's session is unowned again, and adopting it again replaces the closed record under the same id.
    expect((await index.unownedThreadSessions(a, conversation, 5_000)).map((one) => one.key)).toEqual([
      onThread('100.1'),
      onThread('100.2'),
      onThread('100.7')
    ])
    expect(
      await index.adoptThreadSession({
        agentId: a,
        childSessionKey: onThread('100.1'),
        ...parent,
        ...conversation,
        thread: '100.1',
        running: false,
        now: 9_900
      })
    ).toBe(true)
    expect(await index.record(a, onThread('100.1'))).not.toHaveProperty('closedAt')
  })

  it('lists and retires a conversation’s coordinator only while it is still the one in force', async () => {
    const s = await open()
    const a = agent()
    const coordinator = await s.resolveAppendCoordinate(a, 'C0GENERAL', 'T0EXAMPLE', 1_000, 'coordinator')
    await s.resolveAppendCoordinate(a, 'C0APPEND', 'T0EXAMPLE', 1_000)
    expect(await s.coordinatorReservations(a)).toEqual([
      { channel: 'C0GENERAL', transportScope: 'T0EXAMPLE', coordinate: coordinator }
    ])
    expect(await s.retireCoordinator(a, 'C0GENERAL', 'T0EXAMPLE', 'append:coordinator-1')).toBe(false)
    expect(await s.retireCoordinator(a, 'C0GENERAL', 'T0EXAMPLE', coordinator)).toBe(true)
    expect(await s.coordinatorReservations(a)).toEqual([])
    expect(await s.currentAppendCoordinate(a, 'C0GENERAL', 'T0EXAMPLE')).toBeUndefined()
    // A later switch back mints a coordinator of its own.
    expect(await s.resolveAppendCoordinate(a, 'C0GENERAL', 'T0EXAMPLE', 2_000, 'coordinator')).not.toBe(coordinator)
  })

  it('drops a task’s threads with its agent and with its purged session', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await index.open(row(a, '1'))
    await index.attachThread(thread(a, '1', '100.1'))
    await s.upsertSession({
      key: childKey(a, '1'),
      agentId: a,
      platform: 'slack',
      channel: 'C0GENERAL',
      thread: subsessionCoordinate('1'),
      transportScope: 'T0EXAMPLE',
      acpSessionId: 'acp-1',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1_000
    })
    expect(await s.deleteSession(childKey(a, '1'))).toBe(true)
    expect(await index.threadsOf(a, childKey(a, '1'))).toEqual([])
    // A threaded task on its own platform thread leaves the index with its purged session too (auto-session-mode.md §6.5).
    const onThread = sessionKey('slack', 'C0GENERAL', '100.5', a, 'T0EXAMPLE')
    await index.open({ ...row(a, 'x'), childSessionKey: onThread })
    await index.attachThread({ ...thread(a, 'x', '100.5'), childSessionKey: onThread })
    await s.upsertSession({
      key: onThread,
      agentId: a,
      platform: 'slack',
      channel: 'C0GENERAL',
      thread: '100.5',
      transportScope: 'T0EXAMPLE',
      acpSessionId: 'acp-5',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1_000
    })
    expect(await s.deleteSession(onThread)).toBe(true)
    expect(await index.get(a, onThread)).toBeUndefined()
    expect(
      await index.taskOfThread(a, {
        platform: 'slack',
        channel: 'C0GENERAL',
        transportScope: 'T0EXAMPLE',
        thread: '100.5'
      })
    ).toBeUndefined()
    await index.open(row(a, '2'))
    await index.attachThread(thread(a, '2', '100.2'))
    await index.deleteForAgent(a)
    expect(await index.threadsOf(a, childKey(a, '2'))).toEqual([])
  })
})

describe('retained closed tasks (assistant-mode.md §5.18 ④)', () => {
  it('keeps a closed work task out of every live read, its threads and inputs gone, and lets its key open again', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const key = childKey(a, 'done')
    const openedFor = { place: 'slack:C0GENERAL', messageId: 'msg-1700000000.000100' }
    await index.open({ ...row(a, 'done'), title: 'Retry webhooks', openedFor })
    await index.attachThread({
      agentId: a,
      childSessionKey: key,
      platform: 'slack',
      channel: 'C0GENERAL',
      transportScope: 'T0EXAMPLE',
      thread: '100.1',
      sinceRound: 1,
      now: 1_000
    })
    expect(await index.claimInput(a, 'submission-1', key, 1_000)).toBe(true)
    await index.setSummary(a, key, { summary: 'Done: PR #12 merged.', now: 1_500 })
    expect(await index.closeTask(a, key, 2_000)).toBe(true)
    expect(await index.closeTask(a, key, 3_000)).toBe(false)

    expect(await index.record(a, key)).toMatchObject({
      closedAt: 2_000,
      title: 'Retry webhooks',
      summary: 'Done: PR #12 merged.',
      openedFor
    })
    expect(await index.taskOpenedFor(a, openedFor)).toBe(key)
    expect(await index.get(a, key)).toBeUndefined()
    expect(await index.list(a, 10)).toEqual([])
    expect(await index.listPlaced(a)).toEqual([])
    const parent = { sessionId: 'sid-parent-1', key: row(a, 'done').parentSessionKey }
    expect(await index.listForOwner(a, parent, 10)).toEqual({ rows: [], total: 0 })
    expect(await index.threadsOf(a, key)).toEqual([])
    expect(await index.getInput(a, 'submission-1')).toBeUndefined()
    // Nothing reaches a closed task: no summary, no turn count, no round, no thread.
    expect(await index.setSummary(a, key, { summary: 'later', now: 4_000 })).toBe(false)
    expect(await index.countTurn(a, key)).toBeUndefined()
    expect(await index.resumeThreaded(a, key, 4_000)).toBe(false)
    expect(
      await index.attachThread({
        agentId: a,
        childSessionKey: key,
        platform: 'slack',
        channel: 'C0GENERAL',
        thread: '100.2',
        sinceRound: 1,
        now: 4_000
      })
    ).toBe(false)
    expect(
      await index.recordOpened(a, key, {
        kind: 'pull request',
        label: 'o/r#1',
        url: 'https://github.com/o/r/pull/1',
        now: 4_000
      })
    ).toBe(false)

    // A new task on the same key takes its id; the closed record goes.
    expect(await index.open({ ...row(a, 'done'), title: 'Again', now: 5_000 })).toBe(true)
    expect(await index.get(a, key)).toMatchObject({ title: 'Again', state: 'open' })
    expect(await index.record(a, key)).not.toHaveProperty('closedAt')
  })

  it('closes a work task when its session is purged, drops a getting-to-know row, and keeps a follow-up', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const seed = async (id: string) =>
      await s.upsertSession({
        key: childKey(a, id),
        agentId: a,
        platform: 'slack',
        channel: 'C0GENERAL',
        thread: subsessionCoordinate(id),
        transportScope: 'T0EXAMPLE',
        acpSessionId: `acp-${id}`,
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: 1_000
      })
    await index.open({ ...row(a, 'work'), title: 'Sort the backlog' })
    await index.openGettingToKnow({
      ...row(a, 'check-look-1'),
      place: { platform: 'slack', channel: 'C0GENERAL', transportScope: 'T0EXAMPLE' }
    })
    await openWatch(s, a, 'check-1', 1_000)
    // A getting-to-know task's row says what it is (assistant-mode.md §5.18 ⑤); a follow-up's does not.
    expect(await index.get(a, childKey(a, 'check-look-1'))).toMatchObject({ mode: 'watch', gettingToKnow: true })
    expect(await index.get(a, childKey(a, 'check-1'))).not.toHaveProperty('gettingToKnow')
    for (const id of ['work', 'check-look-1', 'check-1']) {
      await seed(id)
      await s.deleteSession(childKey(a, id), { reason: 'retention', at: 2_000 })
    }
    expect(await index.get(a, childKey(a, 'work'))).toBeUndefined()
    expect(await index.record(a, childKey(a, 'work'))).toMatchObject({
      title: 'Sort the backlog',
      closedAt: expect.any(Number)
    })
    expect(await index.record(a, childKey(a, 'check-look-1'))).toBeUndefined()
    expect(await index.get(a, childKey(a, 'check-1'))).toMatchObject({ mode: 'watch', watchStatus: 'waiting' })
  })

  it('closes a follow-up when it ends, which its live reads still show as ended', async () => {
    const s = await open()
    const a = agent()
    await openWatch(s, a, 'check-1', 1_000)
    await s.assistantWatchTasks.schedule(a, childKey(a, 'check-1'), { status: 'active', nextAt: 9_000 }, 1_500)
    expect(await s.assistantSubsessions.record(a, childKey(a, 'check-1'))).not.toHaveProperty('closedAt')
    expect(
      await s.assistantWatchTasks.schedule(a, childKey(a, 'check-1'), { status: 'dropped', nextAt: null }, 2_000)
    ).toBe(true)
    expect(await s.assistantSubsessions.get(a, childKey(a, 'check-1'))).toMatchObject({
      watchStatus: 'dropped',
      closedAt: 2_000
    })
    expect(await s.assistantWatchTasks.get(a, childKey(a, 'check-1'))).toMatchObject({ status: 'dropped' })
  })

  it('resolves a taskId from its key or a unique prefix, and finds none for an ambiguous one', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    for (const id of ['d-1', 'd-12', 'd-2']) await index.open(row(a, id))
    await index.closeTask(a, childKey(a, 'd-2'), 2_000)
    expect(await index.resolve(a, childKey(a, 'd-1'))).toBe(childKey(a, 'd-1'))
    expect(await index.resolve(a, childKey(a, 'd-12').slice(0, -10))).toBe(childKey(a, 'd-12'))
    // A closed task within its window resolves too, for readTask.
    expect(await index.resolve(a, 'slack:C0GENERAL:subsession:d-2')).toBe(childKey(a, 'd-2'))
    expect(await index.resolve(a, 'slack:C0GENERAL:subsession:d-1')).toBeUndefined()
    expect(await index.resolve(a, 'slack:C0GENERAL:subsession:d-')).toBeUndefined()
    expect(await index.resolve(a, 'slack:C0OTHER')).toBeUndefined()
    expect(await index.resolve(agent(), childKey(a, 'd-1'))).toBeUndefined()
    const short = shortTaskIds(await index.taskKeys(a), a)
    expect(short.get(childKey(a, 'd-12'))).toBe('slack:C0GENERAL:subsession:d-12')
    expect(short.get(childKey(a, 'd-2'))).toBe('slack:C0GENERAL:subsession:d-2')
    // `…:d-1` is also the start of `…:d-12`, so its short id would name both: it shows its whole key.
    expect(short.get(childKey(a, 'd-1'))).toBe(childKey(a, 'd-1'))
    for (const [key, shown] of short) expect(await index.resolve(a, shown)).toBe(key)
  })

  it('records what an open work task opened, once each, at most twenty', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const key = childKey(a, 'd-1')
    const pull = (n: number) => ({
      kind: 'pull request' as const,
      label: `example-org/example-repo#${n}`,
      url: `https://github.com/example-org/example-repo/pull/${n}`,
      now: n
    })
    expect(await index.recordOpened(a, key, pull(1))).toBe(false)
    await index.open(row(a, 'd-1'))
    expect(await index.recordOpened(a, key, pull(1))).toBe(true)
    expect(await index.recordOpened(a, key, pull(1))).toBe(false)
    for (let n = 2; n <= 25; n++) await index.recordOpened(a, key, pull(n))
    const opened = await index.opened(a, key)
    expect(opened).toHaveLength(20)
    expect(opened[0]).toEqual({
      kind: 'pull request',
      label: 'example-org/example-repo#1',
      url: pull(1).url,
      openedAt: 1
    })
    await openWatch(s, a, 'check-1', 1_000)
    expect(await index.recordOpened(a, childKey(a, 'check-1'), pull(30))).toBe(false)
  })
})

describe.skipIf(usingPostgresStore())('the v74 → v75 retained tasks on SQLite', () => {
  it('adds when a task closed, what it was opened for and what it opened; an ended follow-up counts as closed', async () => {
    const path = tempStorePath('ac-assistant-v74-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec(`DROP TABLE assistant_task_opened;
      ALTER TABLE assistant_subsession DROP COLUMN closedAt;
      ALTER TABLE assistant_subsession DROP COLUMN openedForPlace;
      ALTER TABLE assistant_subsession DROP COLUMN openedForMessage;
      PRAGMA user_version = 74`)
    for (const [sql, params] of V74_ROWS(a)) old.prepare(sql).run(...(params as never[]))
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      await expectV75(upgraded, a)
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })
})

describe.skipIf(!usingPostgresStore())('the v74 → v75 retained tasks on PostgreSQL', () => {
  it('adds when a task closed, what it was opened for and what it opened; an ended follow-up counts as closed', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      await (await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })).close()

      await admin.query(`SET search_path TO ${schema}`)
      await admin.query('DROP TABLE assistant_task_opened')
      await admin.query(
        'ALTER TABLE assistant_subsession DROP COLUMN closedAt, DROP COLUMN openedForPlace, DROP COLUMN openedForMessage'
      )
      for (const [sql, params] of V74_ROWS(a)) await admin.query(numbered(sql), params)
      await admin.query('UPDATE _local_store_schema_version SET version = 74 WHERE singleton = true')

      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        await expectV75(upgraded, a)
      } finally {
        await upgraded.close()
      }
      const version = await admin.query('SELECT version FROM _local_store_schema_version')
      expect(Number(version.rows[0].version)).toBe(SCHEMA_VERSION)
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })
})

/** `?` placeholders as PostgreSQL's numbered ones. */
const numbered = (sql: string): string => {
  let n = 0
  return sql.replace(/\?/g, () => `$${++n}`)
}

/** What a v74 daemon left: a work task, an ended and an open follow-up, and a getting-to-know task's unscheduled watch row. */
const V74_ROWS = (a: string): Array<[string, unknown[]]> => [
  [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt)
     VALUES (?, ?, 'sid-parent-1', 'parent', 'done', 1000, 'work', 1000)`,
    [a, childKey(a, 'work')]
  ],
  ...(['done', 'active'] as const).map((status, n): [string, unknown[]] => [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode,
       changedAt, watchStatus, originPlatform, originChannel, originTransportScope, title, updatedAt)
     VALUES (?, ?, 'sid-parent-1', 'parent', 'done', 1000, 'watch', 1000, ?, 'slack', 'C0GENERAL', 'T0EXAMPLE', 'Watch', ?)`,
    [a, childKey(a, `check-${n}`), status, 7_000 + n]
  ]),
  [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode,
       changedAt, originPlatform, originChannel, originTransportScope)
     VALUES (?, ?, 'sid-parent-1', 'parent', 'done', 1000, 'watch', 1000, 'slack', 'C0GENERAL', 'T0EXAMPLE')`,
    [a, childKey(a, 'check-look-1')]
  ]
]

async function expectV75(s: LocalStore, a: string): Promise<void> {
  const index = s.assistantSubsessions
  expect(await index.record(a, childKey(a, 'work'))).not.toHaveProperty('closedAt')
  expect(await index.record(a, childKey(a, 'check-0'))).toMatchObject({ watchStatus: 'done', closedAt: 7_000 })
  expect(await index.record(a, childKey(a, 'check-1'))).not.toHaveProperty('closedAt')
  expect(await index.record(a, childKey(a, 'check-1'))).not.toHaveProperty('gettingToKnow')
  expect(await index.record(a, childKey(a, 'check-look-1'))).toMatchObject({ gettingToKnow: true })
  expect(await index.record(a, childKey(a, 'check-look-1'))).not.toHaveProperty('closedAt')
  expect(
    await index.recordOpened(a, childKey(a, 'work'), {
      kind: 'merge request',
      label: 'group/project!3',
      url: 'https://gitlab.example.test/group/project/-/merge_requests/3',
      now: 8_000
    })
  ).toBe(true)
  expect(await index.opened(a, childKey(a, 'work'))).toHaveLength(1)
  const openedFor = { place: 'slack:C0GENERAL', messageId: 'msg-1700000000.000100' }
  await index.open({ ...row(a, 'new'), openedFor })
  expect(await index.taskOpenedFor(a, openedFor)).toBe(childKey(a, 'new'))
  expect(await index.closeTask(a, childKey(a, 'work'), 9_000)).toBe(true)
  expect(await index.record(a, childKey(a, 'work'))).toMatchObject({ closedAt: 9_000 })
}

describe.skipIf(usingPostgresStore())('the v70 → v72 task model on SQLite', () => {
  it('adds the columns and the thread table, titling each task from its session', async () => {
    const path = tempStorePath('ac-assistant-v70-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec(`DROP TABLE assistant_subsession_thread;
      ALTER TABLE assistant_subsession DROP COLUMN title;
      ALTER TABLE assistant_subsession DROP COLUMN summary;
      ALTER TABLE assistant_subsession DROP COLUMN summaryUpdatedAt;
      ALTER TABLE assistant_subsession DROP COLUMN turnsSinceSummary;
      ALTER TABLE assistant_subsession DROP COLUMN background;
      PRAGMA user_version = 70`)
    const insert = old.prepare(
      `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt)
       VALUES (?, ?, 'sid-parent-1', 'parent', 'done', 1000)`
    )
    insert.run(a, childKey(a, 'titled'))
    insert.run(a, childKey(a, 'untitled'))
    old
      .prepare(
        "INSERT INTO sessions (key, agentId, platform, channel, thread, title) VALUES (?, ?, 'slack', 'C0GENERAL', ?, ?)"
      )
      .run(childKey(a, 'titled'), a, subsessionCoordinate('titled'), 'fix the flaky test and open a PR')
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      const index = upgraded.assistantSubsessions
      expect(await index.get(a, childKey(a, 'titled'))).toMatchObject({ title: 'fix the flaky test and open a PR' })
      expect(await index.get(a, childKey(a, 'untitled'))).not.toHaveProperty('title')
      expect(await index.attachThread({ ...threadAt(a, 'titled'), now: 2_000 })).toBe(true)
      expect(await index.setSummary(a, childKey(a, 'untitled'), { summary: 'Done.', now: 2_000 })).toBe(true)
      await index.open({ ...row(a, 'new'), background: 'sort the backlog' })
      expect(await index.get(a, childKey(a, 'new'))).toMatchObject({ background: 'sort the backlog' })
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })

  const threadAt = (a: string, id: string) => ({
    agentId: a,
    childSessionKey: childKey(a, id),
    platform: 'slack',
    channel: 'C0GENERAL',
    thread: '100.1',
    sinceRound: 1
  })
})

describe.skipIf(!usingPostgresStore())('the v70 → v72 task model on PostgreSQL', () => {
  it('adds the columns and the thread table, titling each task from its session', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      await (await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })).close()

      await admin.query(`SET search_path TO ${schema}`)
      await admin.query('DROP TABLE assistant_subsession_thread')
      await admin.query(
        'ALTER TABLE assistant_subsession DROP COLUMN title, DROP COLUMN summary, DROP COLUMN summaryUpdatedAt, DROP COLUMN turnsSinceSummary, DROP COLUMN background'
      )
      await admin.query(
        `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt)
         VALUES ($1, $2, 'sid-parent-1', 'parent', 'done', 1000)`,
        [a, childKey(a, '1')]
      )
      await admin.query(
        "INSERT INTO sessions (key, agentId, platform, channel, thread, title) VALUES ($1, $2, 'slack', 'C0GENERAL', $3, $4)",
        [childKey(a, '1'), a, subsessionCoordinate('1'), 'fix the flaky test and open a PR']
      )
      await admin.query('UPDATE _local_store_schema_version SET version = 70 WHERE singleton = true')

      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        const index = upgraded.assistantSubsessions
        expect(await index.get(a, childKey(a, '1'))).toMatchObject({ title: 'fix the flaky test and open a PR' })
        expect(
          await index.attachThread({
            agentId: a,
            childSessionKey: childKey(a, '1'),
            platform: 'slack',
            channel: 'C0GENERAL',
            thread: '100.1',
            sinceRound: 2,
            now: 2_000
          })
        ).toBe(true)
        expect(await index.reportsRound(a, childKey(a, '1'), 2)).toBe(false)
        await index.open({
          agentId: a,
          childSessionKey: childKey(a, '2'),
          parentSessionId: 'sid-parent-1',
          parentSessionKey: 'parent',
          background: 'sort the backlog'
        })
        expect(await index.get(a, childKey(a, '2'))).toMatchObject({ background: 'sort the backlog' })
      } finally {
        await upgraded.close()
      }
      const version = await admin.query('SELECT version FROM _local_store_schema_version')
      expect(Number(version.rows[0].version)).toBe(SCHEMA_VERSION)
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })
})

describe.skipIf(usingPostgresStore())('the v59 → v60 reply thread column on SQLite', () => {
  it('adds the column to a v59 index, its rows with no thread', async () => {
    const path = tempStorePath('ac-assistant-v59-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec('ALTER TABLE assistant_subsession DROP COLUMN replyThread; PRAGMA user_version = 59')
    old
      .prepare(
        `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt)
         VALUES (?, ?, 'sid-parent-1', 'parent', 'done', 1000)`
      )
      .run(a, childKey(a, '1'))
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).not.toHaveProperty('replyThread')
      await upgraded.assistantSubsessions.setReplyThread(a, childKey(a, '1'), '200.1')
      expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).toMatchObject({ replyThread: '200.1' })
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })
})

describe.skipIf(usingPostgresStore())('the v50 → v51 round column on SQLite', () => {
  it('adds the column to a v50 index, its rows in their first round', async () => {
    const path = tempStorePath('ac-assistant-v50-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec('ALTER TABLE assistant_subsession DROP COLUMN round; PRAGMA user_version = 50')
    old
      .prepare(
        `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt)
         VALUES (?, ?, 'sid-parent-1', 'parent', 'done', 1000)`
      )
      .run(a, childKey(a, '1'))
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).not.toHaveProperty('round')
      expect(
        await upgraded.assistantSubsessions.reopenWithinLimit(a, childKey(a, '1'), 1, { limit: 3, startedSince: 0 })
      ).toBe('opened')
      expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).toMatchObject({ state: 'open', round: 2 })
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })
})

describe.skipIf(usingPostgresStore())('the v43 → v44 failure report columns on SQLite', () => {
  it('adds the columns to a v43 index and keeps its rows', async () => {
    const path = tempStorePath('ac-assistant-v43-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec(
      'ALTER TABLE assistant_subsession DROP COLUMN endReport; ALTER TABLE assistant_subsession DROP COLUMN reportAttempts; PRAGMA user_version = 43'
    )
    old
      .prepare(
        `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt)
         VALUES (?, ?, 'sid-parent-1', 'parent', 'open', 1000)`
      )
      .run(a, childKey(a, '1'))
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).toEqual({
        agentId: a,
        childSessionKey: childKey(a, '1'),
        parentSessionId: 'sid-parent-1',
        parentSessionKey: 'parent',
        state: 'open',
        createdAt: 1_000,
        changedAt: 1_000,
        lookBack: { reminders: 0, sentBack: 0, left: 6, lookedAt: expect.any(Number) }
      })
      expect(await upgraded.assistantSubsessions.claimReport(a, childKey(a, '1'), '{"text":"ended"}')).toBe(true)
      expect(await upgraded.assistantSubsessions.countReportAttempt(a, childKey(a, '1'))).toBe(1)
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })
})

describe.skipIf(!usingPostgresStore())('the v43 → v44 failure report columns on PostgreSQL', () => {
  it('adds the columns to a v43 index and keeps its rows', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      await (await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })).close()

      await admin.query(`SET search_path TO ${schema}`)
      await admin.query('ALTER TABLE assistant_subsession DROP COLUMN endReport, DROP COLUMN reportAttempts')
      await admin.query(
        `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt)
         VALUES ($1, $2, 'sid-parent-1', 'parent', 'open', 1000)`,
        [a, childKey(a, '1')]
      )
      await admin.query('UPDATE _local_store_schema_version SET version = 43 WHERE singleton = true')

      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).toEqual({
          agentId: a,
          childSessionKey: childKey(a, '1'),
          parentSessionId: 'sid-parent-1',
          parentSessionKey: 'parent',
          state: 'open',
          createdAt: 1_000,
          changedAt: 1_000,
          lookBack: { reminders: 0, sentBack: 0, left: 6, lookedAt: expect.any(Number) }
        })
        expect(await upgraded.assistantSubsessions.claimReport(a, childKey(a, '1'), '{"text":"ended"}')).toBe(true)
        expect(await upgraded.assistantSubsessions.countReportAttempt(a, childKey(a, '1'))).toBe(1)
        expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).toMatchObject({
          state: 'reporting',
          endReport: '{"text":"ended"}',
          reportAttempts: 1
        })
      } finally {
        await upgraded.close()
      }
      const version = await admin.query('SELECT version FROM _local_store_schema_version')
      expect(Number(version.rows[0].version)).toBe(SCHEMA_VERSION)
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })
})

describe.skipIf(usingPostgresStore())('the v37 → v38 sub-session index on SQLite', () => {
  it('adds the table to a v37 store and stamps the current version', async () => {
    const path = tempStorePath('ac-assistant-v37-')
    await (await LocalStore.open(path)).close()
    const old = new DatabaseSync(path)
    old.exec('DROP TABLE assistant_subsession; PRAGMA user_version = 37')
    old.close()

    const upgraded = await LocalStore.open(path)
    const a = agent()
    try {
      expect(await upgraded.assistantSubsessions.open(row(a, '1'))).toBe(true)
      expect((await upgraded.assistantSubsessions.get(a, childKey(a, '1')))?.state).toBe('open')
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name LIKE 'assistant_subsession%'")
      .all() as { name: string }[]
    expect(tables.map((t) => t.name).sort()).toEqual([
      'assistant_subsession',
      'assistant_subsession_by_parent',
      'assistant_subsession_input',
      'assistant_subsession_input_by_child',
      'assistant_subsession_thread',
      'assistant_subsession_thread_by_child'
    ])
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })
})

describe.skipIf(!usingPostgresStore())('the v37 → v38 sub-session index on PostgreSQL', () => {
  it('adds the table to a v37 store and keeps the other assistant tables', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      const first = await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })
      const item = await first.assistantItems.create({
        agentId: a,
        title: 'Kept across the upgrade',
        origin: { platform: 'slack', channel: 'C0GENERAL', transportScope: null },
        taskKey: 'slack:C0GENERAL:subsession:check-look-1:kept',
        gettingToKnow: 'joined'
      })
      await first.close()

      await admin.query(`SET search_path TO ${schema}`)
      await admin.query('DROP TABLE assistant_subsession')
      await admin.query('UPDATE _local_store_schema_version SET version = 37 WHERE singleton = true')

      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        expect((await upgraded.assistantItems.get(a, item.id))?.title).toBe('Kept across the upgrade')
        expect(await upgraded.assistantSubsessions.open(row(a, '1'))).toBe(true)
        expect(await upgraded.assistantSubsessions.get(a, childKey(a, '1'))).toMatchObject({
          parentSessionId: 'sid-parent-1',
          state: 'open',
          createdAt: 1_000
        })
      } finally {
        await upgraded.close()
      }
      const version = await admin.query('SELECT version FROM _local_store_schema_version')
      expect(Number(version.rows[0].version)).toBe(SCHEMA_VERSION)
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })

  it('shows one member’s delegation to another member of the pool', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const members: LocalStore[] = []
    const a = agent()
    try {
      for (let i = 0; i < 2; i++) {
        const database = await PostgresAsyncDatabase.open({ version: 1, databaseUrl, maxConnections: 4 })
        members.push(
          await LocalStore.open({ database, shared: true, ownerId: randomUUID(), orgForAgent: () => 'org-a' })
        )
        await database.finishSchemaInitialization()
      }
      const [first, second] = members as [LocalStore, LocalStore]
      expect(await first.assistantSubsessions.open(row(a, '1'))).toBe(true)
      expect(await second.assistantSubsessions.open(row(a, '1'))).toBe(false)
      expect((await second.assistantSubsessions.get(a, childKey(a, '1')))?.parentSessionId).toBe('sid-parent-1')
    } finally {
      for (const member of members) await member.close()
    }
  })
})

describe.skipIf(usingPostgresStore())('assistant sub-sessions on agent removal', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  it('drops the agent’s index rows when the control plane removes the agent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-asub-'))
    dirs.push(root)
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        version: 1,
        controlPlane: { enabled: false },
        runtimes: { claude: { command: 'node', args: [] } }
      })
    )
    const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const agentDir = join(root, 'agents', agentId)
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(
      join(agentDir, 'agent.json'),
      JSON.stringify({
        id: agentId,
        name: 'bot-a',
        status: 'active',
        runtime: 'claude',
        workspace: { mode: 'from-scratch', path: join(agentDir, 'ws') },
        integrations: [],
        output: { mode: 'medium' },
        assistantMode: { enabled: true }
      })
    )
    const idleHost = (a: { id: string }) =>
      ({
        id: a.id,
        start: vi.fn().mockResolvedValue(undefined),
        newSession: vi.fn(),
        prompt: vi.fn(),
        cancel: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined)
      }) as never
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root, hostFactory: idleHost })
    await daemon.start()
    try {
      const seam = daemon as unknown as {
        store: LocalStore
        cpConfigApply(): { applyAgentRemove(id: string): Promise<void> }
      }
      const other = agent()
      await seam.store.assistantSubsessions.open(row(agentId, '1'))
      await seam.store.assistantSubsessions.open(row(other, '1'))
      await seam.cpConfigApply().applyAgentRemove(agentId)
      expect(await seam.store.assistantSubsessions.get(agentId, childKey(agentId, '1'))).toBeUndefined()
      expect(await seam.store.assistantSubsessions.get(other, childKey(other, '1'))).toBeDefined()
    } finally {
      await daemon.stop()
    }
  })
})

// assistant-mode.md §5.20: what looking back at a task keeps on its row.
const COORDINATOR_THREAD = 'append:coordinator-1'
const coordinatorOf = (a: string): string => sessionKey('slack', 'C0GENERAL', COORDINATOR_THREAD, a, 'T0EXAMPLE')
const threadKey = (a: string, thread: string): string => sessionKey('slack', 'C0GENERAL', thread, a, 'T0EXAMPLE')
const ALICE = { kind: 'member' as const, platform: 'slack', integrationId: 'int-1', userId: 'U0ALICE' }

/** A coordinator's settled threaded task in C0GENERAL, holding its own thread. */
async function threadedTask(s: LocalStore, a: string, thread: string, now: number): Promise<string> {
  const key = threadKey(a, thread)
  await s.assistantSubsessions.open({
    agentId: a,
    childSessionKey: key,
    parentSessionId: 'sid-co',
    parentSessionKey: coordinatorOf(a),
    title: `Task ${thread}`,
    openedFor: { place: 'slack:C0GENERAL', messageId: `msg-${thread}` },
    now
  })
  await s.assistantSubsessions.attachThread({
    agentId: a,
    childSessionKey: key,
    platform: 'slack',
    channel: 'C0GENERAL',
    transportScope: 'T0EXAMPLE',
    thread,
    sinceRound: 1,
    now
  })
  await s.assistantSubsessions.finish(a, key, 'done', undefined, now)
  return key
}

describe('looking back at a task', () => {
  it('lists settled threaded work tasks quiet long enough, with their place, never one that runs or is research', async () => {
    const s = await open()
    const a = agent()
    await s.upsertSession({
      key: coordinatorOf(a),
      agentId: a,
      platform: 'slack',
      channel: 'C0GENERAL',
      thread: COORDINATOR_THREAD,
      transportScope: 'T0EXAMPLE',
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    const quiet = await threadedTask(s, a, '100.1', 1_000)
    const recent = await threadedTask(s, a, '100.2', 9_000)
    const running = await threadedTask(s, a, '100.3', 1_000)
    await s.assistantSubsessions.resumeThreaded(a, running, 1_000)
    // A background task holds no thread, so its rounds report and it is never listed.
    await s.assistantSubsessions.open({ ...row(a, 'bg'), parentSessionKey: coordinatorOf(a), now: 1_000 })
    await s.assistantSubsessions.finish(a, childKey(a, 'bg'), 'done', undefined, 1_000)
    const listed = await s.assistantSubsessions.lookBackCandidates(a, 5_000)
    expect(listed.map((t) => t.childSessionKey)).toEqual([quiet])
    expect(listed[0]).toMatchObject({
      title: 'Task 100.1',
      owner: { platform: 'slack', channel: 'C0GENERAL', transportScope: 'T0EXAMPLE' }
    })
    expect(listed[0]).not.toHaveProperty('lookBack')
    expect(recent).toBeDefined()
  })

  it('never lists a task whose summary says it is done, until a round starts', async () => {
    const s = await open()
    const a = agent()
    await s.upsertSession({
      key: coordinatorOf(a),
      agentId: a,
      platform: 'slack',
      channel: 'C0GENERAL',
      thread: COORDINATOR_THREAD,
      transportScope: 'T0EXAMPLE',
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    const index = s.assistantSubsessions
    const done = await threadedTask(s, a, '150.1', 1_000)
    const waiting = await threadedTask(s, a, '150.2', 1_000)
    const unsaid = await threadedTask(s, a, '150.3', 1_000)
    await index.setSummary(a, done, { summary: 'Done. The report is posted.', status: 'done', now: 1_000 })
    await index.setSummary(a, waiting, { summary: 'Waiting on Alice.', status: 'waiting', now: 1_000 })
    await index.setSummary(a, unsaid, { summary: 'Done.', now: 1_000 })
    expect((await index.get(a, done))?.taskStatus).toBe('done')
    expect((await index.lookBackCandidates(a, 5_000)).map((t) => t.childSessionKey).sort()).toEqual(
      [waiting, unsaid].sort()
    )
    // A new round clears the status it gave, so the task is looked at again unless it says done once more.
    await index.resumeThreaded(a, done, 2_000)
    await index.finish(a, done, 'done', undefined, 2_000)
    expect(await index.get(a, done)).not.toHaveProperty('taskStatus')
    expect((await index.lookBackCandidates(a, 5_000)).map((t) => t.childSessionKey)).toContain(done)
  })

  it('records a look, its outcomes, a person’s message that starts them over, and a stop', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    const key = await threadedTask(s, a, '200.1', 1_000)
    expect(await index.markLooked(a, key, { now: 20_000, left: 1 })).toBe(true)
    expect(await index.noteLookBackOutcome(a, key, 'reminded', 21_000)).toBe(true)
    expect(await index.markLooked(a, key, { now: 30_000, left: 1 })).toBe(true)
    expect(await index.noteLookBackOutcome(a, key, 'sent back', 31_000)).toBe(true)
    expect(await index.markLooked(a, key, { now: 40_000, left: 1 })).toBe(true)
    expect(await index.markStopped(a, key, 41_000)).toBe(true)
    expect((await index.get(a, key))?.lookBack).toEqual({
      lookedAt: 40_000,
      reminders: 1,
      remindedAt: 21_000,
      sentBack: 1,
      left: 1,
      stoppedAt: 41_000
    })
    expect(await index.lastLooks(a)).toEqual(new Map([[coordinatorOf(a), 40_000]]))
    // The message it was opened for names its opener once; a later person does not replace it.
    expect(await index.notePerson(a, key, { asker: ALICE, name: 'Alice', opener: true, now: 50_000 })).toBe(true)
    const bob = { ...ALICE, userId: 'U0BOB' }
    expect(await index.notePerson(a, key, { asker: bob, opener: true, now: 60_000 })).toBe(true)
    expect((await index.get(a, key))?.lookBack).toEqual({
      lookedAt: 40_000,
      reminders: 0,
      sentBack: 0,
      left: 0,
      personAt: 60_000,
      person: { asker: bob },
      opener: ALICE
    })
  })

  it('keeps nothing for a watch task or a closed one', async () => {
    const s = await open()
    const a = agent()
    const index = s.assistantSubsessions
    await openWatch(s, a, 'check-1', 1_000)
    expect(await index.markStopped(a, childKey(a, 'check-1'), 2_000)).toBe(false)
    const key = await threadedTask(s, a, '300.1', 1_000)
    await index.closeTask(a, key, 2_000)
    expect(await index.notePerson(a, key, { asker: ALICE, now: 3_000 })).toBe(false)
    expect(await index.markLooked(a, key, { now: 3_000, left: 1 })).toBe(false)
  })

  it('lists every look-back column in the schema and in canonicalColumns', () => {
    const canonical = new Set<string>(canonicalColumns)
    for (const [column] of LOOK_BACK_COLUMN_TYPES) {
      expect(ASSISTANT_SUBSESSION_SCHEMA).toContain(column)
      expect(canonical.has(column)).toBe(true)
    }
  })
})

/** What the current store reads back of a row a v81 daemon wrote, and what it can then keep. */
async function expectV82(s: LocalStore, a: string): Promise<void> {
  const key = threadKey(a, '400.1')
  expect(await s.assistantSubsessions.get(a, key)).toMatchObject({ title: 'Kept', state: 'done' })
  // v83 starts a task that already existed as one six looks left, so no look lists it until it runs a round.
  expect((await s.assistantSubsessions.get(a, key))?.lookBack).toMatchObject({ left: 6, lookedAt: expect.any(Number) })
  expect(await s.assistantSubsessions.notePerson(a, key, { asker: ALICE, opener: true, now: 5_000 })).toBe(true)
  expect((await s.assistantSubsessions.get(a, key))?.lookBack).toMatchObject({
    personAt: 5_000,
    opener: ALICE,
    left: 0
  })
}

/** Rows a v82 daemon wrote: an open task no look listed, one a look listed, a closed one and a follow-up. */
const V82_ROWS = (a: string): [string, unknown[]][] => [
  [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt, title)
     VALUES (?, ?, 'sid-co', ?, 'done', 1000, 'work', 1000, 'Never listed')`,
    [a, threadKey(a, '500.1'), coordinatorOf(a)]
  ],
  [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt, title, lookedAt, lookLeft)
     VALUES (?, ?, 'sid-co', ?, 'done', 1000, 'work', 1000, 'Listed', 2000, 2)`,
    [a, threadKey(a, '500.2'), coordinatorOf(a)]
  ],
  [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt, title, closedAt)
     VALUES (?, ?, 'sid-co', ?, 'done', 1000, 'work', 1000, 'Closed', 1500)`,
    [a, threadKey(a, '500.3'), coordinatorOf(a)]
  ],
  [
    `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt, title)
     VALUES (?, ?, 'sid-co', ?, 'done', 1000, 'watch', 1000, 'Follow-up')`,
    [a, childKey(a, 'check-9'), coordinatorOf(a)]
  ]
]

/** What v83 leaves of {@link V82_ROWS}: only the open task no look had listed is marked, and it is not a candidate until it runs a round. */
async function expectV83(s: LocalStore, a: string, upgradedAfter: number): Promise<void> {
  const index = s.assistantSubsessions
  const marked = (await index.get(a, threadKey(a, '500.1')))?.lookBack
  expect(marked).toMatchObject({ left: 6, reminders: 0, sentBack: 0 })
  expect(marked!.lookedAt).toBeGreaterThanOrEqual(upgradedAfter)
  expect((await index.get(a, threadKey(a, '500.2')))?.lookBack).toMatchObject({ lookedAt: 2000, left: 2 })
  expect(await index.get(a, childKey(a, 'check-9'))).not.toHaveProperty('lookBack')
  // The closed task is read no more; each backend's test reads its row directly.
  expect(await index.get(a, threadKey(a, '500.3'))).toBeUndefined()
}

const V81_ROW = (a: string): [string, unknown[]] => [
  `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt, title)
   VALUES (?, ?, 'sid-co', ?, 'done', 1000, 'work', 1000, 'Kept')`,
  [a, threadKey(a, '400.1'), coordinatorOf(a)]
]

describe.skipIf(usingPostgresStore())('the v81 → v82 look-back columns on SQLite', () => {
  it('adds the columns to a v81 store and keeps its rows', async () => {
    const path = tempStorePath('ac-assistant-v81-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec(
      `${LOOK_BACK_COLUMN_TYPES.map(([column]) => `ALTER TABLE assistant_subsession DROP COLUMN ${column};`).join('\n')}
      PRAGMA user_version = 81`
    )
    const [sql, params] = V81_ROW(a)
    old.prepare(sql).run(...(params as never[]))
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      await expectV82(upgraded, a)
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    db.close()
  })
})

describe.skipIf(!usingPostgresStore())('the v81 → v82 look-back columns on PostgreSQL', () => {
  it('adds the columns to a v81 store and keeps its rows', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      await (await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })).close()

      await admin.query(`SET search_path TO ${schema}`)
      await admin.query(
        `ALTER TABLE assistant_subsession ${LOOK_BACK_COLUMN_TYPES.map(([column]) => `DROP COLUMN ${column}`).join(', ')}`
      )
      const [sql, params] = V81_ROW(a)
      await admin.query(numbered(sql), params)
      await admin.query('UPDATE _local_store_schema_version SET version = 81 WHERE singleton = true')

      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        await expectV82(upgraded, a)
      } finally {
        await upgraded.close()
      }
      const version = await admin.query('SELECT version FROM _local_store_schema_version')
      expect(Number(version.rows[0].version)).toBe(SCHEMA_VERSION)
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })
})

/** A follow-up a v85 daemon wrote, owned by the session its row names. */
const V85_WATCH_ROW = (a: string): [string, unknown[]] => [
  `INSERT INTO assistant_subsession (agentId, childSessionKey, parentSessionId, parentSessionKey, state, createdAt, mode, changedAt, title, watchStatus, originPlatform, originChannel, originTransportScope)
   VALUES (?, ?, 'sid-thread', ?, 'done', 1000, 'watch', 1000, 'Follow-up', 'waiting', 'slack', 'C1', '')`,
  [a, childKey(a, 'check-8'), threadKey(a, '600.1')]
]

describe.skipIf(usingPostgresStore())('the v85 → v86 follow-up takers on SQLite', () => {
  it('records each existing follow-up’s owner as the session that took it', async () => {
    const path = tempStorePath('ac-assistant-v85-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    old.exec(
      'ALTER TABLE assistant_subsession DROP COLUMN takerSessionKey; ALTER TABLE assistant_subsession DROP COLUMN takerSessionId; PRAGMA user_version = 85'
    )
    const [sql, params] = V85_WATCH_ROW(a)
    old.prepare(sql).run(...(params as never[]))
    old.close()

    const upgraded = await LocalStore.open(path)
    try {
      expect(await upgraded.assistantWatchTasks.get(a, childKey(a, 'check-8'))).toMatchObject({
        taker: { sessionId: 'sid-thread', key: threadKey(a, '600.1') }
      })
    } finally {
      await upgraded.close()
    }
  })
})

describe.skipIf(!usingPostgresStore())('the v85 → v86 follow-up takers on PostgreSQL', () => {
  it('records each existing follow-up’s owner as the session that took it', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      await (await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })).close()

      await admin.query(`SET search_path TO ${schema}`)
      await admin.query('ALTER TABLE assistant_subsession DROP COLUMN takersessionkey, DROP COLUMN takersessionid')
      const [sql, params] = V85_WATCH_ROW(a)
      await admin.query(numbered(sql), params)
      await admin.query('UPDATE _local_store_schema_version SET version = 85 WHERE singleton = true')

      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        expect(await upgraded.assistantWatchTasks.get(a, childKey(a, 'check-8'))).toMatchObject({
          taker: { sessionId: 'sid-thread', key: threadKey(a, '600.1') }
        })
      } finally {
        await upgraded.close()
      }
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })
})

describe.skipIf(usingPostgresStore())('the v82 → v83 look-back start on SQLite', () => {
  it('starts only the open tasks no look had listed as left six looks in a row', async () => {
    const path = tempStorePath('ac-assistant-v82-')
    await (await LocalStore.open(path)).close()
    const a = agent()
    const old = new DatabaseSync(path)
    for (const [sql, params] of V82_ROWS(a)) old.prepare(sql).run(...(params as never[]))
    old.exec('PRAGMA user_version = 82')
    old.close()

    const before = Date.now()
    const upgraded = await LocalStore.open(path)
    try {
      await expectV83(upgraded, a, before)
    } finally {
      await upgraded.close()
    }
    const db = new DatabaseSync(path)
    expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
    expect(
      db
        .prepare('SELECT lookedAt, lookLeft FROM assistant_subsession WHERE childSessionKey = ?')
        .get(threadKey(a, '500.3'))
    ).toEqual({ lookedAt: null, lookLeft: 0 })
    db.close()
  })
})

describe.skipIf(!usingPostgresStore())('the v82 → v83 look-back start on PostgreSQL', () => {
  it('starts only the open tasks no look had listed as left six looks in a row', async () => {
    const databaseUrl = process.env.DATA_PLANE_TEST_DATABASE_URL!
    const schema = `mig_${randomUUID().replace(/-/g, '')}`
    const config = { version: 1 as const, databaseUrl, maxConnections: 2 }
    const orgForAgent = (): string => 'org-a'
    const admin = new pg.Client({ connectionString: databaseUrl })
    await admin.connect()
    const a = agent()
    try {
      const fresh = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await fresh.finishSchemaInitialization()
      await (await LocalStore.open({ database: fresh, shared: true, ownerId: 'm1', orgForAgent })).close()

      await admin.query(`SET search_path TO ${schema}`)
      for (const [sql, params] of V82_ROWS(a)) await admin.query(numbered(sql), params)
      await admin.query('UPDATE _local_store_schema_version SET version = 82 WHERE singleton = true')

      const before = Date.now()
      const database = await PostgresAsyncDatabase.open(config, () => undefined, schema)
      await database.finishSchemaInitialization()
      const upgraded = await LocalStore.open({ database, shared: true, ownerId: 'm2', orgForAgent })
      try {
        await expectV83(upgraded, a, before)
      } finally {
        await upgraded.close()
      }
      const closed = await admin.query(
        'SELECT lookedat, lookleft FROM assistant_subsession WHERE childsessionkey = $1',
        [threadKey(a, '500.3')]
      )
      expect(closed.rows[0]).toMatchObject({ lookedat: null })
      expect(Number(closed.rows[0].lookleft)).toBe(0)
      const version = await admin.query('SELECT version FROM _local_store_schema_version')
      expect(Number(version.rows[0].version)).toBe(SCHEMA_VERSION)
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined)
      await admin.end()
    }
  })
})
