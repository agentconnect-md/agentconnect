// Every agent's reminders (assistant-mode.md §5.9): followUp's `remind` mode takes a follow-up row whose text the daemon posts at its time with no model turn; listTasks lists it and stopTask cancels it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AssistantReminders,
  REMINDER_CLAIM_STALE_MS,
  REMINDER_PENDING_MAX,
  type AssistantRemindersHost
} from '../src/assistant/reminders.js'
import { Daemon } from '../src/daemon.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { AGENT_CRON_TOOLS } from '../src/mcp/ops/agent-crons.js'
import { FOLLOW_UP_DO_TOOL, FOLLOW_UP_TOOL, followUpToolsFor } from '../src/mcp/ops/assistant-items.js'
import type { ShareTargetResult } from '../src/mcp/ops/share-file.js'
import { ALL_TOOL_NAMES } from '../src/mcp/tools.js'
import {
  AssistantWatchTasks,
  type AssistantWatchTaskDatabase,
  type WatchTaskOpen,
  type WatchTaskOverview
} from '../src/store/assistant-watch-tasks.js'
import { SCHEMA_VERSION, sessionKey, transcriptChannelKey, type LocalStore } from '../src/store/local-store.js'
import type { ObjectToolSchema, ToolDescriptor } from '../src/tool-schema/descriptor.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { openTestStore, usingPostgresStore } from './store-support.js'

const AGENT = 'agent-a'
const INT = 'int-1'
const SCOPE = 'T0EXAMPLE'
const T0 = Date.parse('2026-10-10T08:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const named = (name: string) => ({ name }) as ToolDescriptor

const session = (over: Partial<SessionContext> = {}): SessionContext => ({
  agentId: AGENT,
  platform: 'slack',
  integrationId: INT,
  transportScope: SCOPE,
  isDm: true,
  channel: 'D0ALICE',
  thread: 'append:1',
  deliveryThread: '1700000000.000100',
  tools: [FOLLOW_UP_TOOL, named('listTasks'), named('stopTask')],
  ...over
})
const ALICE_DM = session()
const GENERAL = session({ channel: 'C0GENERAL', isDm: false, thread: 'append:2', deliveryThread: '1700000000.000200' })

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

const at = (ms: number): string => new Date(ms).toISOString()
/** `followUp`'s arguments for a reminder. */
const reminder = (ms: number, text: string) => ({ mode: 'remind', at: at(ms), text })

describe('a reminder is a mode of followUp, for every agent', () => {
  it('offers the mode to every agent, in or out of assistant mode, and keeps no tool of its own', () => {
    const modes = (tool: ToolDescriptor) =>
      ((tool.inputSchema as ObjectToolSchema).properties.mode as { enum: string[] }).enum
    expect(modes(FOLLOW_UP_DO_TOOL)).toEqual(['do', 'remind'])
    expect(modes(FOLLOW_UP_TOOL)).toEqual(['watch', 'do', 'remind'])
    for (const agent of [{}, { assistantMode: { enabled: false } }])
      expect(followUpToolsFor(agent)).toEqual([FOLLOW_UP_DO_TOOL])
    expect(followUpToolsFor({ assistantMode: { enabled: true } })).toEqual([FOLLOW_UP_TOOL])
    for (const name of ['remind', 'listReminders', 'cancelReminder']) expect(ALL_TOOL_NAMES).not.toContain(name)
  })

  it('tells the model the text is posted as written, by the daemon, with no turn, and needs no title or confirmation', () => {
    for (const tool of [FOLLOW_UP_DO_TOOL, FOLLOW_UP_TOOL]) {
      expect(tool.description).toContain('the daemon posts `text` here exactly as written, with no model turn')
      expect(tool.description).toContain('It needs no confirmation')
      const schema = tool.inputSchema as ObjectToolSchema
      expect(schema.properties).toHaveProperty('text')
      expect(schema.required).not.toContain('title')
      expect((schema.properties.title as { description: string }).description).toContain(
        'Required unless the mode is `remind`'
      )
      expect(tool.description.length).toBeLessThanOrEqual(2_048)
      expect(Buffer.byteLength(JSON.stringify(schema))).toBeLessThanOrEqual(5_000)
    }
  })

  it('points a scheduled task’s one-time work and fixed text at the modes', () => {
    const saveSchedule = AGENT_CRON_TOOLS.find((tool) => tool.name === 'saveSchedule')!
    expect(saveSchedule.description).toContain(
      'for one thing at a set time use followUp when you have it, mode `do` to come back and do it, mode `remind` for fixed text'
    )
  })
})

/** The tool over a recorded take: what `followUp` asks the daemon to keep, with the turn posting where the session's replies land. */
function tools() {
  let now = T0
  const share = vi.fn((ctx: SessionContext): ShareTargetResult => ({
    ok: true,
    platform: ctx.platform,
    ...(ctx.integrationId ? { integrationId: ctx.integrationId } : {}),
    channel: ctx.channel,
    thread: ctx.deliveryThread
  }))
  const take = vi.fn(async (_ctx: SessionContext, input: { comeBackAt?: number }) => ({
    taskKey: 'task-1',
    comeBackAt: input.comeBackAt ?? null
  }))
  const deps = {
    assistantItems: {
      ledgerFor: () => undefined,
      mayWatch: () => true,
      now: () => now,
      askerFor: async () => 'slack:T0EXAMPLE:U0ALICE',
      take
    },
    shareTarget: share
  } as unknown as OpsDeps
  const call = (ctx: SessionContext, name: string, args: Record<string, unknown>) =>
    executeTool(ctx, name, args, deps) as Promise<any>
  return { call, share, take, advance: (ms: number) => (now += ms) }
}

describe('followUp mode remind', () => {
  it('takes a follow-up that carries the text, its time and the thread its replies land in', async () => {
    const { call, take } = tools()
    const result = await call(ALICE_DM, 'followUp', {
      mode: 'remind',
      at: '2026-10-10T17:30:00+08:00',
      text: 'Send the report.\nWith the numbers.',
      // A title or a done-when given with it is ignored.
      title: 'Report',
      doneWhen: 'Sent'
    })
    expect(take).toHaveBeenCalledWith(ALICE_DM, {
      title: 'Send the report.',
      comeBackAt: T0 + 90 * MINUTE,
      remindText: 'Send the report.\nWith the numbers.',
      replyThread: '1700000000.000100',
      asker: 'slack:T0EXAMPLE:U0ALICE'
    })
    expect(result).toEqual({
      taskId: 'task-1',
      followUp: { mode: 'remind', at: '2026-10-10T09:30:00.000Z', text: 'Send the report.\nWith the numbers.' },
      note: expect.stringContaining('you are not woken for it')
    })
  })

  it('names the conversation’s root where the turn replies outside a thread, and cuts a long first line to a title', async () => {
    const { call, take } = tools()
    const text = 'x'.repeat(200)
    await call(session({ deliveryThread: undefined }), 'followUp', reminder(T0 + HOUR, text))
    expect(take.mock.calls[0]![1]).toMatchObject({ title: `${'x'.repeat(79)}…`, remindText: text, replyThread: null })
  })

  it('is taken in a webchat conversation, which the daemon posts into itself', async () => {
    const { call, take } = tools()
    const { integrationId: _none, ...webchat } = session({
      platform: 'webchat',
      channel: 'w-1',
      thread: 'webchat:w-1',
      deliveryThread: undefined
    })
    await expect(call(webchat, 'followUp', reminder(T0 + HOUR, 'Stand-up in five.'))).resolves.toHaveProperty('taskId')
    expect(take.mock.calls[0]![1]).toMatchObject({ remindText: 'Stand-up in five.', replyThread: null })
  })

  it('refuses a missing, past or present time, more than 366 days ahead, an instant without an offset, and missing, empty or overlong text', async () => {
    const { call, take } = tools()
    const set = (args: Record<string, unknown>) => call(ALICE_DM, 'followUp', { mode: 'remind', ...args })
    await expect(set({ text: 'x' })).rejects.toThrow('argument at must be')
    await expect(set(reminder(T0 - MINUTE, 'x'))).rejects.toThrow('in the future')
    await expect(set(reminder(T0, 'x'))).rejects.toThrow('in the future')
    await expect(set(reminder(T0 + 366 * DAY + 1_000, 'x'))).rejects.toThrow('at most 366 days')
    await expect(set({ at: '2026-10-10T17:30:00', text: 'x' })).rejects.toThrow('ISO-8601 instant with an offset')
    await expect(set({ at: at(T0 + HOUR) })).rejects.toThrow('missing required string argument: text')
    await expect(set(reminder(T0 + HOUR, ''))).rejects.toThrow('text')
    await expect(set(reminder(T0 + HOUR, '   '))).rejects.toThrow('must not be empty')
    await expect(set(reminder(T0 + HOUR, 'x'.repeat(40_001)))).rejects.toThrow('at most 40000 characters')
    expect(take).not.toHaveBeenCalled()
    // The far edge itself is allowed.
    await expect(set(reminder(T0 + 366 * DAY, 'x'))).resolves.toHaveProperty('taskId')
  })

  it('is refused in a sub-session, a follow-up’s check, a conversation with no bot of its own and a turn that posts nothing', async () => {
    const { call, share, take } = tools()
    const args = reminder(T0 + HOUR, 'x')
    await expect(call(session({ thread: 'subsession:d-1' }), 'followUp', args)).rejects.toThrow(
      'background session with no conversation of its own'
    )
    await expect(
      call(session({ thread: 'subsession:check-d-2', tools: [named('recordCheck')] }), 'followUp', args)
    ).rejects.toThrow('followUp is not available in a follow-up’s read-only check')
    const { integrationId: _none, ...botless } = session()
    await expect(call(botless, 'followUp', args)).rejects.toThrow(
      'no connection the daemon can post a reminder through'
    )
    share.mockReturnValueOnce({ ok: false, reason: 'headless' })
    await expect(call(GENERAL, 'followUp', args)).rejects.toThrow('posts nothing visible')
    share.mockReturnValueOnce({ ok: false, reason: 'no-conversation' })
    await expect(call(GENERAL, 'followUp', args)).rejects.toThrow('no conversation of its own')
    // A turn that would post into another conversation is never taken for this one.
    share.mockReturnValueOnce({ ok: true, platform: 'slack', integrationId: INT, channel: 'C0OTHER' })
    await expect(call(GENERAL, 'followUp', args)).rejects.toThrow(
      'no connection the daemon can post a reminder through'
    )
    expect(take).not.toHaveBeenCalled()
  })
})

const DM_PLACE = { platform: 'slack', channel: 'D0ALICE', transportScope: SCOPE }
let minted = 0
/** A reminder row of the agent, due an hour from T0 in Alice's DM unless the test says otherwise. */
const row = (over: Partial<WatchTaskOpen> = {}): WatchTaskOpen => {
  const agentId = over.agentId ?? AGENT
  const owner = { sessionId: 'sid-dm', key: sessionKey('slack', 'D0ALICE', 'append:1', agentId, SCOPE) }
  return {
    taskKey: sessionKey('slack', 'D0ALICE', `subsession:check-r${(minted += 1)}`, agentId, SCOPE),
    agentId,
    title: 'Send the report.',
    origin: DM_PLACE,
    owner,
    taker: owner,
    replyThread: '1700000000.000100',
    comeBackAt: T0 + HOUR,
    remindText: 'Send the report.',
    now: T0,
    ...over
  }
}

describe('a reminder is a follow-up row that wakes nobody', () => {
  it('counts toward the agent’s pending reminders and toward no come-back', async () => {
    store = await openTestStore()
    const tasks = store.assistantWatchTasks
    const set = await tasks.open(row())
    expect(set).toMatchObject({ status: 'waiting', comeBackAt: T0 + HOUR, remindText: 'Send the report.' })
    expect(await tasks.pendingReminders(AGENT)).toBe(1)
    // It is not a come-back: it is never delivered into a session, holds none open, and counts toward no come-back limit.
    expect(await tasks.dueComeBacks([AGENT], T0 + DAY, 10)).toEqual([])
    expect(await tasks.pendingComeBacks(AGENT, set.owner.key)).toEqual({ agent: 0, taker: 0 })
    expect(await tasks.pendingComeBacksOf(AGENT, DM_PLACE)).toEqual([])
    expect(await tasks.holdsComeBack(AGENT, set.owner.key)).toBe(false)
    // The standing list of follow-ups names none.
    expect(await tasks.list(AGENT)).toEqual([])
    expect(await tasks.schedule(AGENT, set.taskKey, { status: 'dropped', nextAt: null }, T0)).toBe(true)
    expect(await tasks.pendingReminders(AGENT)).toBe(0)
  })

  it('needs its time, and is not ended by a stop while its text is being posted', async () => {
    store = await openTestStore()
    const tasks = store.assistantWatchTasks
    const { comeBackAt: _at, ...untimed } = row()
    await expect(tasks.open(untimed)).rejects.toThrow('a reminder needs the time it is posted at')
    const set = await tasks.open(row())
    expect(await tasks.claimReminder(AGENT, set.taskKey, T0 + HOUR)).toBe(1)
    // One sweep holds it: a second claim and a stop both find nothing to take.
    expect(await tasks.claimReminder(AGENT, set.taskKey, T0 + HOUR)).toBeUndefined()
    expect(await tasks.schedule(AGENT, set.taskKey, { status: 'dropped', nextAt: null }, T0 + HOUR)).toBe(false)
    await tasks.releaseReminder(AGENT, set.taskKey)
    expect(await tasks.claimReminder(AGENT, set.taskKey, T0 + HOUR)).toBe(2)
    expect(await tasks.settleReminder(AGENT, set.taskKey, 'done', T0 + HOUR)).toBe(true)
    expect(await tasks.settleReminder(AGENT, set.taskKey, 'dropped', T0 + HOUR)).toBe(false)
    expect((await tasks.get(AGENT, set.taskKey))?.status).toBe('done')
  })
})

/** The delivery service over real follow-up rows, with the platform and the place faked. */
async function delivery(options: { enabled?: boolean } = {}) {
  store = await openTestStore()
  const s = store
  let now = T0
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
  const host = {
    now: () => now,
    log,
    agents: () => [{ id: AGENT }],
    mayDeliver: vi.fn((_agentId: string) => true),
    draining: () => false,
    reminders: s.assistantWatchTasks,
    unpostable: vi.fn(async () =>
      options.enabled === false ? 'the agent is no longer enabled in that conversation' : undefined
    ),
    post: vi.fn(async (_reminder: WatchTaskOverview): Promise<string | undefined> => 'ts-posted')
  } satisfies AssistantRemindersHost
  return {
    store: s,
    host,
    log,
    reminders: new AssistantReminders(host),
    another: () => new AssistantReminders(host),
    set: async (over: Partial<WatchTaskOpen> = {}) => await s.assistantWatchTasks.open(row(over)),
    get: async (taskKey: string) => (await s.assistantWatchTasks.get(AGENT, taskKey))!,
    at: (ms: number) => (now = ms)
  }
}

describe('delivery', () => {
  it('posts a due reminder once, not before its time, however often the sweep runs', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR - 1)
    await h.reminders.sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    h.at(T0 + HOUR + 30_000)
    await h.reminders.sweep()
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect(h.host.post.mock.calls[0]![0]).toMatchObject({ taskKey: r.taskKey, remindText: 'Send the report.' })
    expect(await h.get(r.taskKey)).toMatchObject({ status: 'done', summary: 'Posted on schedule.' })
  })

  it('posts once when two daemons sweep at the same time', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    h.host.post.mockImplementationOnce(async () => {
      await gate
      return 'ts-posted'
    })
    const first = h.reminders.sweep()
    const second = h.another().sweep()
    await second
    release()
    await first
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect((await h.get(r.taskKey)).status).toBe('done')
  })

  it('is left to the daemon holding the agent’s duty', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.mayDeliver.mockReturnValue(false)
    await h.reminders.sweep()
    expect(h.host.mayDeliver).toHaveBeenCalledWith(AGENT)
    expect(h.host.post).not.toHaveBeenCalled()
    expect((await h.get(r.taskKey)).status).toBe('waiting')
    h.host.mayDeliver.mockReturnValue(true)
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect((await h.get(r.taskKey)).status).toBe('done')
  })

  it('retries a platform error on later sweeps, then drops it after three attempts with a warning', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.post.mockRejectedValue(new Error('ratelimited'))
    await h.reminders.sweep()
    await h.reminders.sweep()
    expect((await h.get(r.taskKey)).status).toBe('waiting')
    expect(h.log.warn).not.toHaveBeenCalled()
    await h.reminders.sweep()
    expect(await h.get(r.taskKey)).toMatchObject({
      status: 'dropped',
      summary: expect.stringContaining('3 attempts failed; the last: ratelimited')
    })
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.taskKey}`))
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(3)
  })

  it('drops a send-queue timeout without a retry, since the abandoned post may still land', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.post.mockRejectedValue(Object.assign(new Error('send timed out'), { sendQueueTimeout: true }))
    await h.reminders.sweep()
    expect(await h.get(r.taskKey)).toMatchObject({
      status: 'dropped',
      summary: expect.stringContaining('may still have landed')
    })
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
  })

  it('drops a post that returns no message id rather than counting it posted, and does not retry it', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.post.mockResolvedValue(undefined)
    await h.reminders.sweep()
    expect(await h.get(r.taskKey)).toMatchObject({
      status: 'dropped',
      summary: expect.stringContaining('no message id')
    })
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.taskKey}`))
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
  })

  it('posts nothing while paused; after the pause, a reminder under 24 hours late posts and an older one is dropped', async () => {
    const h = await delivery()
    const old = await h.set({ comeBackAt: T0 + HOUR })
    const recent = await h.set({ comeBackAt: T0 + 10 * HOUR })
    const paused = { on: true }
    h.host.mayDeliver.mockImplementation(() => !paused.on)
    h.at(T0 + 26 * HOUR)
    await h.reminders.sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    expect((await h.get(old.taskKey)).status).toBe('waiting')
    paused.on = false
    await h.reminders.sweep()
    expect(await h.get(old.taskKey)).toMatchObject({
      status: 'dropped',
      summary: expect.stringContaining('more than 24 hours late')
    })
    expect((await h.get(recent.taskKey)).status).toBe('done')
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect(h.host.post.mock.calls[0]![0]).toMatchObject({ taskKey: recent.taskKey })
  })

  it('drops it without posting where the agent is no longer enabled', async () => {
    const h = await delivery({ enabled: false })
    const r = await h.set()
    h.at(T0 + HOUR)
    await h.reminders.sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    expect(await h.get(r.taskKey)).toMatchObject({
      status: 'dropped',
      summary: expect.stringContaining('no longer enabled')
    })
    expect(h.log.warn).toHaveBeenCalledTimes(1)
  })

  it('never posts a reminder whose post a restart or handover cut short', async () => {
    const h = await delivery()
    const r = await h.set()
    // A daemon claimed it and was gone before it settled.
    expect(await h.store.assistantWatchTasks.claimReminder(AGENT, r.taskKey, T0 + HOUR)).toBe(1)
    h.at(T0 + HOUR + REMINDER_CLAIM_STALE_MS - 1)
    await h.another().sweep()
    expect((await h.get(r.taskKey)).status).toBe('waiting')
    h.at(T0 + HOUR + REMINDER_CLAIM_STALE_MS + 1)
    await h.another().sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    expect((await h.get(r.taskKey)).status).toBe('dropped')
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.taskKey}: a post was cut short`))
  })
})

/** The delivery service for these agents over real rows whose every statement is counted. */
async function counted(agentIds: string[]) {
  store = await openTestStore()
  const db = (store as unknown as { db: AssistantWatchTaskDatabase }).db
  const statements: string[] = []
  const rows = new AssistantWatchTasks({
    query: (sql, params) => {
      statements.push(sql)
      return db.query(sql, params)
    },
    transaction: (fn) => db.transaction(fn)
  })
  let now = T0
  const host = {
    now: () => now,
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    agents: () => agentIds.map((id) => ({ id })),
    mayDeliver: vi.fn((_agentId: string) => true),
    draining: () => false,
    reminders: rows,
    unpostable: vi.fn(async () => undefined),
    post: vi.fn(async (_reminder: WatchTaskOverview): Promise<string | undefined> => 'ts-posted')
  } satisfies AssistantRemindersHost
  return { rows, statements, host, reminders: new AssistantReminders(host), at: (ms: number) => (now = ms) }
}

describe('one probe per sweep', () => {
  it('asks the store once for many agents with nothing due, and nothing per agent', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `agent-idle-${i}`)
    const h = await counted(ids)
    await h.rows.open(row({ agentId: ids[0]!, comeBackAt: T0 + DAY }))
    h.statements.length = 0
    h.at(T0 + HOUR)
    await h.reminders.sweep()
    expect(h.statements).toHaveLength(1)
    expect(h.host.post).not.toHaveBeenCalled()
    // With no agent to deliver for, the sweep asks nothing at all.
    h.host.mayDeliver.mockReturnValue(false)
    h.statements.length = 0
    await h.reminders.sweep()
    expect(h.statements).toEqual([])
  })

  it('bounds each probe, so a thousand agents take three statements', async () => {
    const h = await counted(Array.from({ length: 1000 }, (_, i) => `agent-idle-${i}`))
    await h.reminders.sweep()
    expect(h.statements).toHaveLength(3)
  })

  it('sweeps an agent with a due, a long-overdue or a cut-short reminder, and not one with only future ones', async () => {
    const [due, overdue, stale, future] = ['agent-due', 'agent-overdue', 'agent-stale', 'agent-future']
    const h = await counted([due, overdue, stale, future])
    const posted = await h.rows.open(row({ agentId: due, comeBackAt: T0 + HOUR }))
    const expired = await h.rows.open(row({ agentId: overdue, comeBackAt: T0 - 2 * DAY }))
    const cut = await h.rows.open(row({ agentId: stale, comeBackAt: T0 + 3 * DAY }))
    await h.rows.claimReminder(stale, cut.taskKey, T0)
    await h.rows.open(row({ agentId: future, comeBackAt: T0 + 3 * DAY }))
    h.at(T0 + HOUR)
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect(h.host.post.mock.calls[0]![0]).toMatchObject({ taskKey: posted.taskKey })
    expect((await h.rows.get(overdue, expired.taskKey))?.status).toBe('dropped')
    expect((await h.rows.get(stale, cut.taskKey))?.status).toBe('dropped')
    expect(await h.rows.pendingReminders(future)).toBe(1)
  })
})

// The move from the table that held reminders (store v88): a pending one becomes a follow-up row of the session that set it.
describe.skipIf(usingPostgresStore())('migration', () => {
  it('moves each pending reminder into the task store and drops the old table', async () => {
    // Left to the run's temporary directory: the store still holds its file open here, which Windows will not remove.
    const dir = mkdtempSync(join(tmpdir(), 'ac-remind-migrate-'))
    const path = join(dir, 'store.db')
    const fresh = await openTestStore(path)
    await fresh.close()
    const taker = sessionKey('slack', 'D0ALICE', 'append:1', AGENT, SCOPE)
    const old = new DatabaseSync(path)
    old.exec(`
      ALTER TABLE assistant_subsession DROP COLUMN remindText;
      ALTER TABLE assistant_subsession DROP COLUMN postAttempts;
      ALTER TABLE assistant_subsession DROP COLUMN postClaimedAt;
      CREATE TABLE assistant_reminder (id TEXT PRIMARY KEY, agentId TEXT, platform TEXT, integrationId TEXT, channel TEXT,
        transportScope TEXT, thread TEXT, targetThread TEXT, targetDm INTEGER, message TEXT, dueAt INTEGER, status TEXT,
        createdAt INTEGER, updatedAt INTEGER);
      INSERT INTO assistant_reminder VALUES ('r-1', '${AGENT}', 'slack', '${INT}', 'D0ALICE', '${SCOPE}', 'append:1',
        '1700000000.000100', 1, 'Send the report.' || char(10) || 'With the numbers.', ${T0 + HOUR}, 'pending', ${T0}, ${T0});
      INSERT INTO assistant_reminder VALUES ('r-2', '${AGENT}', 'slack', '${INT}', 'D0ALICE', '${SCOPE}', 'append:1',
        NULL, 1, 'Already posted.', ${T0 - HOUR}, 'delivered', ${T0}, ${T0});
      INSERT INTO assistant_reminder VALUES ('r-3', '${AGENT}', 'slack', '${INT}', 'C0GENERAL', '${SCOPE}', '1700000000.000300',
        '1700000000.000300', 0, 'Deploy window opens.', ${T0 + 2 * HOUR}, 'pending', ${T0}, ${T0});
      INSERT INTO session_outward_ids (key, agentId, sessionId, mintedAt) VALUES ('${taker}', '${AGENT}', 'sid-dm', ${T0});
      PRAGMA user_version = 87`)
    old.close()
    store = await openTestStore(path)
    const db = new DatabaseSync(path)
    try {
      expect((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'assistant_reminder'").get()).toBeUndefined()
    } finally {
      db.close()
    }
    const taskKey = sessionKey('slack', 'D0ALICE', 'subsession:check-r-1', AGENT, SCOPE)
    expect(await store.assistantWatchTasks.pendingReminders(AGENT)).toBe(2)
    expect(await store.assistantWatchTasks.get(AGENT, taskKey)).toMatchObject({
      title: 'Send the report.',
      remindText: 'Send the report.\nWith the numbers.',
      comeBackAt: T0 + HOUR,
      status: 'waiting',
      origin: DM_PLACE,
      replyThread: '1700000000.000100',
      owner: { sessionId: 'sid-dm', key: taker },
      taker: { sessionId: 'sid-dm', key: taker },
      shared: false
    })
    // One whose setting session is gone is not left ownerless: an id is minted for that session, and its conversation still lists it.
    const gone = sessionKey('slack', 'C0GENERAL', '1700000000.000300', AGENT, SCOPE)
    const orphan = await store.assistantWatchTasks.get(
      AGENT,
      sessionKey('slack', 'C0GENERAL', 'subsession:check-r-3', AGENT, SCOPE)
    )
    expect(orphan).toMatchObject({ remindText: 'Deploy window opens.', status: 'waiting', owner: { key: gone } })
    expect(orphan!.owner.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(orphan!.taker).toEqual(orphan!.owner)
    const listed = await store.assistantSubsessions.openRemindersOf(
      AGENT,
      { platform: 'slack', channel: 'C0GENERAL', transportScope: SCOPE },
      10
    )
    expect(listed.map((row) => row.childSessionKey)).toEqual([orphan!.taskKey])
  })
})

// The daemon's own wiring: the tool through the bridge deps, the sweep, the draft path's post, and the duty gate.
const BOT = 'bot-a'
const BOT_INT = 'int-bot-a'

function scaffold(assistantMode: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-remind-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', BOT)
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: BOT,
      name: BOT,
      displayName: 'Butler',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: BOT_INT,
          platform: 'slack',
          core: {
            gated: true,
            bindRules: [{ match: { kind: 'mention' }, channel: 'C1' }],
            sessionModes: [{ channel: 'C1', mode: 'append' }],
            externalChannels: []
          },
          config: { botToken: 'xoxb', appToken: 'xapp' }
        }
      ],
      output: { mode: 'medium' },
      assistantMode: { enabled: assistantMode }
    })
  )
  return root
}

async function bootDaemon(options: { assistantMode?: boolean } = {}) {
  const root = scaffold(options.assistantMode ?? true)
  // Wall time with an offset the test moves forward; timers stay real.
  const clock = {
    offset: 0,
    now(): number {
      return Date.now() + this.offset
    },
    setTimeout: (fn: () => void, ms: number) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>)
  }
  const daemon = new Daemon({
    root,
    clock,
    slackAppFactory: fakeSlackAppFactory(),
    hostFactory: () =>
      ({
        __started: true,
        start: async () => {},
        stop: async () => {},
        cancel: async () => {},
        newSession: async () => 'acp-1',
        prompt: async () => ({ stopReason: 'end_turn' })
      }) as never
  })
  await daemon.start()
  const d = daemon as any
  const conn = {
    workspaceId: () => 'T_FAKE_TEAM',
    workspaceUrl: 'https://example.slack.test',
    postMessage: vi.fn(async () => '1700000000.000900'),
    postBlocks: vi.fn(async () => 'card-1'),
    updateBlocks: vi.fn(async () => true),
    openDirectMessage: vi.fn(async (user: string) => `D_${user}`),
    isFullMember: vi.fn(async () => true),
    getChannelInfo: vi.fn(async (id: string) => ({ id, name: 'general', isPrivate: false }))
  }
  d.connByIntegration.set(BOT_INT, conn)
  const scope: string = d.transportScopeForIntegrationIds([BOT_INT])
  const coordinate: string = await d.store.resolveAppendCoordinate(BOT, 'C1', scope, 1)
  const ctx: SessionContext = {
    agentId: BOT,
    platform: 'slack',
    integrationId: BOT_INT,
    transportScope: scope,
    isDm: false,
    channel: 'C1',
    thread: coordinate,
    deliveryThread: '1700000000.000100',
    // The follow-up tool the daemon offers this agent, in assistant mode or not, with the two that list and end what it takes.
    tools: [...followUpToolsFor(d.agents.get(BOT)), named('listTasks'), named('stopTask')]
  }
  // The conversation's own session, which owns what is taken in it.
  await d.store.upsertSession({
    key: sessionKey('slack', 'C1', coordinate, BOT, scope),
    agentId: BOT,
    platform: 'slack',
    channel: 'C1',
    thread: coordinate,
    transportScope: scope,
    acpSessionId: 'acp-here',
    sessionId: 'sid-here',
    state: 'idle',
    lastDeliveredTs: null,
    updatedAt: Date.now()
  })
  // The live turn's own post target, as the turn engine records it for shareFile.
  d.activeTurnShare.set(sessionKey('slack', 'C1', coordinate, BOT, scope), {
    platform: 'slack',
    integrationId: BOT_INT,
    channel: 'C1',
    thread: '1700000000.000100',
    headless: false,
    synthetic: false
  })
  const deps = { ...d.mcp.deps, canRun: () => true }
  const pending = async (): Promise<number> => await d.store.assistantWatchTasks.pendingReminders(BOT)
  return {
    d,
    conn,
    ctx,
    deps,
    pending,
    later: (ms: number) => (clock.offset += ms),
    remind: async (dueAt: number): Promise<{ id: string }> => {
      const set = (await executeTool(ctx, 'followUp', reminder(dueAt, 'Release notes are due.'), deps)) as {
        taskId: string
      }
      return { id: set.taskId }
    },
    get: async (id: string): Promise<WatchTaskOverview> => await d.store.assistantWatchTasks.get(BOT, id),
    async close() {
      await daemon.stop()
      rmSync(root, { recursive: true, force: true })
    }
  }
}

describe('the daemon delivers reminders', () => {
  it('posts the text as the agent, in the thread of the conversation it was set in, with no turn', async () => {
    const h = await bootDaemon()
    try {
      const { id } = await h.remind(Date.now() + MINUTE)
      expect(await h.pending()).toBe(1)
      h.later(2 * MINUTE)
      const dispatch = vi.spyOn(h.d, 'dispatch')
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect(h.conn.postMessage).toHaveBeenCalledWith(
        'C1',
        'Release notes are due.',
        '1700000000.000100',
        expect.objectContaining({ username: 'Butler', agentAuthorId: BOT })
      )
      expect(dispatch).not.toHaveBeenCalled()
      expect(await h.get(id)).toMatchObject({ status: 'done', summary: 'Posted on schedule.' })
      // Recorded in the thread like any message the agent sends, so a reply to it reaches the conversation.
      const rows = await h.d.store.threadTranscript(
        transcriptChannelKey('C1', h.ctx.transportScope),
        '1700000000.000100'
      )
      expect(rows).toEqual([
        expect.objectContaining({ sender: BOT, text: 'Release notes are due.', ts: '1700000000.000900' })
      ])
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
    } finally {
      await h.close()
    }
  })

  it('leaves the reminder pending on a daemon without the agent’s duty, and while the agent is paused', async () => {
    const h = await bootDaemon()
    try {
      const { id } = await h.remind(Date.now() + MINUTE)
      h.later(2 * MINUTE)
      h.d.servesAgent = () => false
      await h.d.reminders.sweep()
      h.d.servesAgent = () => true
      h.d.agents.get(BOT).pause = true
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      expect((await h.get(id)).status).toBe('waiting')
      h.d.agents.get(BOT).pause = false
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
    } finally {
      await h.close()
    }
  })

  it('offers an agent outside assistant mode the mode, and posts its reminder at its time, never while paused', async () => {
    const h = await bootDaemon({ assistantMode: false })
    try {
      expect(h.ctx.tools).toContain(FOLLOW_UP_DO_TOOL)
      await expect(
        executeTool({ ...h.ctx, thread: 'subsession:d-1' }, 'followUp', reminder(Date.now() + MINUTE, 'x'), h.deps)
      ).rejects.toThrow('background session')
      const { id } = await h.remind(Date.now() + 2 * MINUTE)
      expect((await h.get(id)).status).toBe('waiting')
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      h.later(3 * MINUTE)
      h.d.agents.get(BOT).pause = true
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      expect((await h.get(id)).status).toBe('waiting')
      h.d.agents.get(BOT).pause = false
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect(h.conn.postMessage).toHaveBeenCalledWith(
        'C1',
        'Release notes are due.',
        '1700000000.000100',
        expect.objectContaining({ agentAuthorId: BOT })
      )
      expect(await h.get(id)).toMatchObject({ status: 'done' })
    } finally {
      await h.close()
    }
  })

  it('keeps a reminder set in assistant mode, and posts it, after the mode is switched off', async () => {
    const h = await bootDaemon()
    try {
      const { id } = await h.remind(Date.now() + MINUTE)
      h.d.agents.get(BOT).assistantMode = { enabled: false }
      expect((await h.get(id)).status).toBe('waiting')
      h.later(2 * MINUTE)
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect(await h.get(id)).toMatchObject({ status: 'done' })
    } finally {
      await h.close()
    }
  })

  // #2979, B4: a conversation shared with another organization takes the agent's posts like any other.
  it.each([true, false])(
    'sets and posts a reminder in a conversation shared with another organization, drafting nothing (assistant mode: %s)',
    async (assistantMode) => {
      const h = await bootDaemon({ assistantMode })
      try {
        h.d.agents.get(BOT).integrations[0].core.externalChannels.push('C1')
        const { id } = await h.remind(Date.now() + MINUTE)
        expect(await h.pending()).toBe(1)
        h.later(2 * MINUTE)
        await h.d.reminders.sweep()
        expect(h.conn.postMessage).toHaveBeenCalledWith(
          'C1',
          'Release notes are due.',
          '1700000000.000100',
          expect.objectContaining({ agentAuthorId: BOT })
        )
        expect(await h.get(id)).toMatchObject({ status: 'done' })
        expect(h.conn.postBlocks).not.toHaveBeenCalled()
      } finally {
        await h.close()
      }
    }
  )

  it('posts the text where a guest joined after it was set, drafting nothing', async () => {
    const h = await bootDaemon()
    try {
      const { id } = await h.remind(Date.now() + MINUTE)
      h.d.placeTrust.detected([BOT_INT], 'C1', 'guestMember')
      h.later(2 * MINUTE)
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect(await h.get(id)).toMatchObject({ status: 'done' })
      expect(h.conn.postBlocks).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it('lists a reminder with its time and text, and cancels it with stopTask, so nothing is posted', async () => {
    const h = await bootDaemon({ assistantMode: false })
    try {
      const due = Date.now() + HOUR
      const { id } = await h.remind(due)
      const listed = (await executeTool(h.ctx, 'listTasks', {}, h.deps)) as { tasks: Record<string, unknown>[] }
      expect(listed.tasks).toMatchObject([
        {
          kind: 'reminder',
          title: 'Release notes are due.',
          state: 'waiting',
          running: false,
          postsAt: at(due),
          text: 'Release notes are due.'
        }
      ])
      const taskId = listed.tasks[0]!.taskId
      // It is its conversation's: a session on another thread there lists it and may cancel it, a background session neither.
      const elsewhere = { ...h.ctx, thread: '1700000000.000777' }
      expect(((await executeTool(elsewhere, 'listTasks', {}, h.deps)) as typeof listed).tasks).toMatchObject([
        { kind: 'reminder', text: 'Release notes are due.' }
      ])
      expect(
        await executeTool({ ...h.ctx, thread: 'subsession:d-1' }, 'stopTask', { taskId: id }, h.deps)
      ).toMatchObject({ result: 'refused' })
      const other = await h.remind(due + HOUR)
      expect(await executeTool(elsewhere, 'stopTask', { taskId: other.id }, h.deps)).toMatchObject({
        result: 'stopped'
      })
      expect(await executeTool(h.ctx, 'stopTask', { taskId }, h.deps)).toEqual({
        result: 'stopped',
        taskId: id,
        note: 'The reminder is cancelled. Nothing will be posted for it.'
      })
      expect(await executeTool(h.ctx, 'stopTask', { taskId }, h.deps)).toMatchObject({ result: 'not_running' })
      h.later(2 * HOUR)
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      expect((await h.get(id)).status).toBe('dropped')
      expect(await h.pending()).toBe(0)
    } finally {
      await h.close()
    }
  })

  it('stays listed and cancellable in its conversation after the session that set it is deleted and made again', async () => {
    const h = await bootDaemon({ assistantMode: false })
    try {
      const key = sessionKey('slack', 'C1', h.ctx.thread, BOT, h.ctx.transportScope)
      const kept = await h.remind(Date.now() + HOUR)
      const cancelled = await h.remind(Date.now() + 2 * HOUR)
      expect(await h.d.store.deleteSession(key)).toBe(true)
      const ids = async (): Promise<unknown[]> =>
        ((await executeTool(h.ctx, 'listTasks', {}, h.deps)) as { tasks: { taskId: string }[] }).tasks
      // With no session at all on its key, and then with a new one under a new id, both are still listed there.
      expect(await ids()).toHaveLength(2)
      await h.d.store.upsertSession({
        key,
        agentId: BOT,
        platform: 'slack',
        channel: 'C1',
        thread: h.ctx.thread,
        transportScope: h.ctx.transportScope,
        acpSessionId: 'acp-again',
        sessionId: 'sid-again',
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: Date.now()
      })
      expect(await ids()).toHaveLength(2)
      expect(await executeTool(h.ctx, 'stopTask', { taskId: cancelled.id }, h.deps)).toMatchObject({
        result: 'stopped'
      })
      expect(await ids()).toHaveLength(1)
      // The one left still posts at its time.
      h.later(90 * MINUTE)
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect((await h.get(kept.id)).status).toBe('done')
      expect((await h.get(cancelled.id)).status).toBe('dropped')
    } finally {
      await h.close()
    }
  })

  it('refuses beyond the agent’s pending limit, and where the daemon has no connection to post through', async () => {
    const h = await bootDaemon()
    try {
      h.d.connByIntegration.delete(BOT_INT)
      await expect(h.remind(Date.now() + HOUR)).rejects.toThrow(
        'a reminder cannot be posted in this kind of conversation yet'
      )
      h.d.connByIntegration.set(BOT_INT, h.conn)
      const owner = { sessionId: 'sid-here', key: sessionKey('slack', 'C1', h.ctx.thread, BOT, h.ctx.transportScope) }
      for (let i = 0; i < REMINDER_PENDING_MAX; i++)
        await h.d.store.assistantWatchTasks.open({
          taskKey: sessionKey('slack', 'C1', `subsession:check-cap-${i}`, BOT, h.ctx.transportScope),
          agentId: BOT,
          title: 'x',
          origin: { platform: 'slack', channel: 'C1', transportScope: h.ctx.transportScope ?? null },
          owner,
          taker: owner,
          comeBackAt: Date.now() + DAY,
          remindText: 'x'
        })
      await expect(h.remind(Date.now() + HOUR)).rejects.toThrow(
        `already holds ${REMINDER_PENDING_MAX} pending reminders`
      )
      expect(await h.pending()).toBe(REMINDER_PENDING_MAX)
      // Each of them can still be found and ended: the listing reads every open follow-up past its ordinary limit.
      const listed = (await executeTool(h.ctx, 'listTasks', {}, h.deps)) as { tasks: unknown[]; more?: number }
      expect(listed.tasks).toHaveLength(REMINDER_PENDING_MAX)
      expect(listed.more).toBeUndefined()
      const open = await h.d.store.assistantSubsessions.listForOwner(BOT, owner, 250, { openFollowUpsOnly: true })
      expect(open.rows).toHaveLength(REMINDER_PENDING_MAX)
    } finally {
      await h.close()
    }
  })

  it('sets a reminder in a webchat conversation and posts it there with no turn and no platform connection', async () => {
    const h = await bootDaemon()
    const relays = h.d.relays
    try {
      const conversationId = '00000000-0000-4000-8000-0000000000c1'
      const thread = `webchat:${conversationId}`
      const key = sessionKey('webchat', conversationId, thread, BOT)
      await h.d.store.upsertSession({
        key,
        agentId: BOT,
        platform: 'webchat',
        channel: conversationId,
        thread,
        acpSessionId: 'acp-web',
        sessionId: 'sid-web',
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: Date.now()
      })
      h.d.activeTurnShare.set(key, { platform: 'webchat', channel: conversationId, headless: false, synthetic: false })
      const sendWebchatPost = vi.fn()
      h.d.relays = { sendWebchatPost }
      const ctx = {
        agentId: BOT,
        platform: 'webchat',
        isDm: false,
        channel: conversationId,
        thread,
        tools: h.ctx.tools
      }
      const set = (await executeTool(
        ctx as SessionContext,
        'followUp',
        reminder(Date.now() + MINUTE, 'Stand-up in five.'),
        h.deps
      )) as { taskId: string }
      expect(await h.get(set.taskId)).toMatchObject({
        status: 'waiting',
        origin: { platform: 'webchat', channel: conversationId },
        remindText: 'Stand-up in five.'
      })
      h.later(2 * MINUTE)
      await h.d.reminders.sweep()
      await h.d.reminders.sweep()
      expect(sendWebchatPost).toHaveBeenCalledTimes(1)
      expect(sendWebchatPost.mock.calls[0]![0]).toMatchObject({
        conversationId,
        agentId: BOT,
        post: { conversationId, author: { kind: 'agent', agentId: BOT }, text: 'Stand-up in five.' },
        initiator: 'agent'
      })
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      expect(await h.get(set.taskId)).toMatchObject({ status: 'done', summary: 'Posted on schedule.' })
      // Once the conversation has no session left, a post would be a row nobody can open: it is dropped, not posted.
      const later = (await executeTool(
        ctx as SessionContext,
        'followUp',
        reminder(Date.now() + 5 * MINUTE, 'Second call.'),
        h.deps
      )) as { taskId: string }
      expect(await h.d.store.deleteSession(key)).toBe(true)
      h.later(10 * MINUTE)
      await h.d.reminders.sweep()
      expect(sendWebchatPost).toHaveBeenCalledTimes(1)
      expect(await h.get(later.taskId)).toMatchObject({
        status: 'dropped',
        summary: expect.stringContaining('no session left to show it in')
      })
    } finally {
      h.d.relays = relays
      await h.close()
    }
  })

  it('takes a webchat reminder only as far ahead as its conversation is kept once it goes quiet', async () => {
    const h = await bootDaemon()
    try {
      const conversationId = '00000000-0000-4000-8000-0000000000c3'
      const thread = `webchat:${conversationId}`
      const key = sessionKey('webchat', conversationId, thread, BOT)
      await h.d.store.upsertSession({
        key,
        agentId: BOT,
        platform: 'webchat',
        channel: conversationId,
        thread,
        acpSessionId: 'acp-web',
        sessionId: 'sid-web',
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: Date.now()
      })
      h.d.activeTurnShare.set(key, { platform: 'webchat', channel: conversationId, headless: false, synthetic: false })
      const ctx = {
        agentId: BOT,
        platform: 'webchat',
        isDm: false,
        channel: conversationId,
        thread,
        tools: h.ctx.tools
      }
      const set = (days: number) =>
        executeTool(
          ctx as SessionContext,
          'followUp',
          reminder(Date.now() + days * DAY, 'Renew the certificate.'),
          h.deps
        )
      // The daemon's own window, 90 days by default: a day inside it is the furthest a reminder may be.
      expect(h.d.cfg.sessions.retention).toBe('90d')
      await expect(set(120)).rejects.toThrow('can be at most 89 days ahead')
      await expect(set(88)).resolves.toHaveProperty('taskId')
      // A chat platform's conversation is not kept in this store, so the same time is taken there.
      await expect(h.remind(Date.now() + 120 * DAY)).resolves.toHaveProperty('id')
      // A daemon that never purges takes any time up to the reminder's own horizon.
      h.d.cfg.sessions.retention = 'never'
      await expect(set(120)).resolves.toHaveProperty('taskId')
      await expect(set(400)).rejects.toThrow('at most 366 days')
      // Where the install reclaims by organization, the organization's window decides: 30 days, then unlimited.
      h.d.cfg.sessions.retention = '90d'
      h.d.orgForAgent = () => 'org-1'
      h.d.historyRetentionPoolMember = () => true
      vi.spyOn(h.d.orgHistoryRetention, 'reclaiming').mockReturnValue(true)
      const verdict = vi.spyOn(h.d.orgHistoryRetention, 'verdict')
      verdict.mockReturnValue({ kind: 'policy', windowMs: 30 * DAY, revision: 1 })
      await expect(set(40)).rejects.toThrow('can be at most 29 days ahead')
      await expect(set(20)).resolves.toHaveProperty('taskId')
      verdict.mockReturnValue({ kind: 'policy', windowMs: null, revision: 2 })
      await expect(set(120)).resolves.toHaveProperty('taskId')
      // An organization whose window is not known yet is held to the daemon's own.
      verdict.mockReturnValue({ kind: 'paused', reason: 'unsynced' })
      await expect(set(120)).rejects.toThrow('can be at most 89 days ahead')
    } finally {
      await h.close()
    }
  })
})
