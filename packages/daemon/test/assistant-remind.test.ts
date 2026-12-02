// Every agent's reminders (assistant-mode.md §5.9): followUp's `remind` mode sets one, listTasks lists it and stopTask cancels it, and the daemon posts its text at its time with no model turn.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AssistantReminders, type AssistantRemindersHost } from '../src/assistant/reminders.js'
import { Daemon } from '../src/daemon.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { AGENT_CRON_TOOLS } from '../src/mcp/ops/agent-crons.js'
import { FOLLOW_UP_DO_TOOL, FOLLOW_UP_TOOL, followUpToolsFor } from '../src/mcp/ops/assistant-items.js'
import type { ShareTargetResult } from '../src/mcp/ops/share-file.js'
import { ALL_TOOL_NAMES } from '../src/mcp/tools.js'
import type { AssistantPlace } from '../src/store/assistant-items.js'
import {
  ASSISTANT_REMINDER_CLAIM_STALE_MS,
  ASSISTANT_REMINDER_PENDING_MAX,
  AssistantReminderLedger,
  type AssistantReminder,
  type AssistantReminderCreate,
  type AssistantReminderDatabase
} from '../src/store/assistant-reminders.js'
import { sessionKey, transcriptChannelKey, type LocalStore } from '../src/store/local-store.js'
import type { ObjectToolSchema, ToolDescriptor } from '../src/tool-schema/descriptor.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { openTestStore } from './store-support.js'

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
const placeOf = (ctx: SessionContext): AssistantPlace => ({
  platform: ctx.platform,
  channel: ctx.channel,
  transportScope: ctx.transportScope ?? null
})

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

/** The tool deps over a real ledger, with no task of any other kind: the live turn posts where the session's replies land, unless the test says otherwise. */
async function tools(options: { deps?: Partial<OpsDeps> } = {}) {
  store = await openTestStore()
  const s = store
  let now = T0
  const share = vi.fn((ctx: SessionContext): ShareTargetResult => ({
    ok: true,
    platform: ctx.platform,
    ...(ctx.integrationId ? { integrationId: ctx.integrationId } : {}),
    channel: ctx.channel,
    thread: ctx.deliveryThread
  }))
  const deps = {
    assistantReminders: {
      ledger: s.assistantReminders,
      requesterFor: async () => 'U0ALICE',
      now: () => now
    },
    shareTarget: share,
    assistantSubsessions: {
      listForOwner: async () => ({ rows: [], total: 0 }),
      sessionIdOf: async () => 'sid-here',
      find: async () => undefined
    },
    ...options.deps
  } as unknown as OpsDeps
  const call = (ctx: SessionContext, name: string, args: Record<string, unknown>) =>
    executeTool(ctx, name, args, deps) as Promise<any>
  return { store: s, call, share, deps, advance: (ms: number) => (now += ms) }
}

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
      expect((tool.inputSchema as ObjectToolSchema).properties).toHaveProperty('text')
      expect((tool.inputSchema as ObjectToolSchema).required).not.toContain('title')
      expect(tool.description.length).toBeLessThanOrEqual(2_048)
      expect(Buffer.byteLength(JSON.stringify(tool.inputSchema))).toBeLessThanOrEqual(5_000)
    }
  })

  it('points a scheduled task’s fixed text at the mode', () => {
    const saveSchedule = AGENT_CRON_TOOLS.find((tool) => tool.name === 'saveSchedule')!
    expect(saveSchedule.description).toContain(
      'For fixed text at a set time with no work, use followUp with mode `remind`'
    )
  })
})

describe('followUp mode remind', () => {
  it('records the reminder in this conversation, in the thread its replies land in', async () => {
    const { call, store: s } = await tools()
    const result = await call(ALICE_DM, 'followUp', {
      mode: 'remind',
      at: '2026-10-10T17:30:00+08:00',
      text: 'Send the report.'
    })
    expect(result).toEqual({
      taskId: expect.any(String),
      followUp: { mode: 'remind', at: '2026-10-10T09:30:00.000Z', text: 'Send the report.' },
      note: expect.stringContaining('you are not woken for it')
    })
    expect(await s.assistantReminders.get(AGENT, result.taskId)).toMatchObject({
      place: placeOf(ALICE_DM),
      integrationId: INT,
      thread: 'append:1',
      targetThread: '1700000000.000100',
      targetDm: true,
      message: 'Send the report.',
      dueAt: T0 + 90 * MINUTE,
      status: 'pending',
      requesterId: 'U0ALICE'
    })
  })

  it('refuses a missing, past or present time, more than 366 days ahead, an instant without an offset, and missing, empty or overlong text', async () => {
    const { call, store: s } = await tools()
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
    expect(await s.assistantReminders.listOpen(AGENT, placeOf(ALICE_DM))).toEqual([])
    // The far edge itself is allowed, and a title or done-when given with it is ignored.
    await expect(set({ ...reminder(T0 + 366 * DAY, 'x'), title: 'Report', doneWhen: 'Sent' })).resolves.toHaveProperty(
      'taskId'
    )
  })

  it('refuses beyond the agent’s pending cap, counted across its conversations', async () => {
    const { call, store: s } = await tools()
    for (let i = 0; i < ASSISTANT_REMINDER_PENDING_MAX; i++)
      expect(await s.assistantReminders.create(row({ place: placeOf(GENERAL), dueAt: T0 + HOUR + i }))).toBeDefined()
    await expect(call(ALICE_DM, 'followUp', reminder(T0 + HOUR, 'one more'))).rejects.toThrow(
      `already holds ${ASSISTANT_REMINDER_PENDING_MAX} pending reminders`
    )
    expect(await s.assistantReminders.listOpen(AGENT, placeOf(ALICE_DM))).toEqual([])
  })

  it('is refused in a sub-session, a follow-up’s check, webchat and a turn that posts nothing', async () => {
    const { call, store: s, share } = await tools()
    const args = reminder(T0 + HOUR, 'x')
    await expect(call(session({ thread: 'subsession:d-1' }), 'followUp', args)).rejects.toThrow(
      'background session with no conversation of its own'
    )
    await expect(
      call(session({ thread: 'subsession:check-d-2', tools: [named('recordCheck')] }), 'followUp', args)
    ).rejects.toThrow('followUp is not available in a follow-up’s read-only check')
    const { integrationId: _none, ...webchat } = session({ platform: 'webchat', channel: 'w-1', thread: 'webchat:w-1' })
    await expect(call(webchat, 'followUp', args)).rejects.toThrow('webchat is not supported yet')
    share.mockReturnValueOnce({ ok: false, reason: 'headless' })
    await expect(call(GENERAL, 'followUp', args)).rejects.toThrow('posts nothing visible')
    share.mockReturnValueOnce({ ok: false, reason: 'no-conversation' })
    await expect(call(GENERAL, 'followUp', args)).rejects.toThrow('no conversation of its own')
    // A turn that would post into another conversation is never taken for this one.
    share.mockReturnValueOnce({ ok: true, platform: 'slack', integrationId: INT, channel: 'C0OTHER' })
    await expect(call(GENERAL, 'followUp', args)).rejects.toThrow('this conversation has none')
    for (const ctx of [ALICE_DM, GENERAL]) expect(await s.assistantReminders.listOpen(AGENT, placeOf(ctx))).toEqual([])
  })

  it('is refused where the daemon has no connection to post through, instead of being dropped at its time', async () => {
    const { call, store: s, deps } = await tools()
    const port = (deps as unknown as { assistantReminders: { posts?: (integrationId: string) => boolean } })
      .assistantReminders
    port.posts = (integrationId) => integrationId !== INT
    await expect(call(GENERAL, 'followUp', reminder(T0 + HOUR, 'x'))).rejects.toThrow(
      'a reminder cannot be posted in this kind of conversation yet'
    )
    expect(await s.assistantReminders.listOpen(AGENT, placeOf(GENERAL))).toEqual([])
    port.posts = () => true
    await expect(call(GENERAL, 'followUp', reminder(T0 + HOUR, 'x'))).resolves.toHaveProperty('taskId')
  })
})

/** A ledger row of the agent, due an hour from T0 in Alice's DM unless the test says otherwise. */
const row = (over: Partial<AssistantReminderCreate> = {}): AssistantReminderCreate => ({
  id: randomUUID(),
  agentId: AGENT,
  place: placeOf(ALICE_DM),
  integrationId: INT,
  thread: 'append:1',
  targetThread: '1700000000.000100',
  targetDm: true,
  message: 'Send the report.',
  dueAt: T0 + HOUR,
  requesterId: 'U0ALICE',
  now: T0,
  ...over
})

describe('listTasks and stopTask keep a reminder in its conversation', () => {
  it('lists this conversation’s pending reminders only, soonest first, and cancels only those', async () => {
    const { call, store: s } = await tools()
    expect(await call(ALICE_DM, 'listTasks', {})).toEqual({ tasks: [], note: 'This session has no tasks.' })
    const mine = (await call(ALICE_DM, 'followUp', reminder(T0 + 2 * HOUR, 'Stand-up notes.\nBring the numbers.')))
      .taskId
    const sooner = (await call(ALICE_DM, 'followUp', reminder(T0 + HOUR, 'Send the report.'))).taskId
    const theirs = (await call(GENERAL, 'followUp', reminder(T0 + HOUR, 'Deploy window opens.'))).taskId
    const listed = await call(ALICE_DM, 'listTasks', {})
    const shown = { kind: 'reminder', state: 'waiting', running: false }
    expect(listed.tasks).toEqual([
      { taskId: sooner, ...shown, title: 'Send the report.', at: at(T0 + HOUR), text: 'Send the report.' },
      {
        taskId: mine,
        ...shown,
        title: 'Stand-up notes.',
        at: at(T0 + 2 * HOUR),
        text: 'Stand-up notes.\nBring the numbers.'
      }
    ])
    expect(listed.note).toContain('stopTask cancels it by its taskId')
    const ids = async (ctx: SessionContext): Promise<string[]> =>
      (await call(ctx, 'listTasks', {})).tasks.map((task: { taskId: string }) => task.taskId)
    expect(await ids(GENERAL)).toEqual([theirs])
    // Another conversation's reminder is an unknown task here and stays pending.
    expect(await call(ALICE_DM, 'stopTask', { taskId: theirs })).toMatchObject({ result: 'refused' })
    expect((await s.assistantReminders.get(AGENT, theirs))?.status).toBe('pending')
    expect(await call(ALICE_DM, 'stopTask', { taskId: mine })).toEqual({
      result: 'stopped',
      taskId: mine,
      note: 'The reminder is cancelled. Nothing will be posted for it.'
    })
    expect((await s.assistantReminders.get(AGENT, mine))?.status).toBe('cancelled')
    expect(await ids(ALICE_DM)).toEqual([sooner])
    // One being posted is no longer listed and can no longer be cancelled; once posted it is no task here.
    await s.assistantReminders.claim(AGENT, sooner, T0 + HOUR)
    expect(await ids(ALICE_DM)).toEqual([])
    expect(await call(ALICE_DM, 'stopTask', { taskId: sooner })).toEqual({
      result: 'refused',
      reason: 'The reminder is being posted right now and can no longer be cancelled. Nothing was stopped.'
    })
    await s.assistantReminders.settle(AGENT, sooner, { status: 'delivered', messageId: 'ts-1' }, T0 + HOUR)
    expect(await call(ALICE_DM, 'stopTask', { taskId: sooner })).toMatchObject({ result: 'refused' })
    expect(await call(ALICE_DM, 'stopTask', { taskId: 'no-such-task' })).toMatchObject({ result: 'refused' })
  })

  it('cuts a long first line to a title, and keeps the whole text', async () => {
    const { call } = await tools()
    const text = 'x'.repeat(200)
    await call(ALICE_DM, 'followUp', reminder(T0 + HOUR, text))
    const [listed] = (await call(ALICE_DM, 'listTasks', {})).tasks
    expect(listed).toMatchObject({ title: `${'x'.repeat(79)}…`, text })
  })

  it('leaves a background session no reminder to cancel', async () => {
    const { call, store: s } = await tools()
    const id = (await call(GENERAL, 'followUp', reminder(T0 + HOUR, 'Deploy window opens.'))).taskId
    const background = session({ channel: 'C0GENERAL', isDm: false, thread: 'subsession:d-1' })
    expect(await call(background, 'stopTask', { taskId: id })).toMatchObject({ result: 'refused' })
    expect((await s.assistantReminders.get(AGENT, id))?.status).toBe('pending')
  })
})

/** The delivery service over a real ledger, with the platform and the place faked. */
async function delivery(options: { enabled?: boolean } = {}) {
  store = await openTestStore()
  const s = store
  let now = T0
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
  const agentsOn = new Map<string, boolean>([[AGENT, true]])
  const host = {
    now: () => now,
    log,
    agents: () => [...agentsOn].map(([id, on]) => ({ id, assistantMode: { enabled: on } })),
    mayDeliver: vi.fn((_agentId: string) => true),
    draining: () => false,
    reminders: s.assistantReminders,
    placeEnabled: vi.fn(() => options.enabled !== false),
    post: vi.fn(async (_reminder: AssistantReminder): Promise<string | undefined> => 'ts-posted')
  } satisfies AssistantRemindersHost
  return {
    store: s,
    host,
    log,
    agentsOn,
    reminders: new AssistantReminders(host),
    another: () => new AssistantReminders(host),
    set: async (over: Partial<AssistantReminderCreate> = {}) => (await s.assistantReminders.create(row(over)))!,
    get: async (id: string) => (await s.assistantReminders.get(AGENT, id))!,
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
    expect(h.host.post.mock.calls[0]![0]).toMatchObject({ id: r.id, message: 'Send the report.' })
    expect(await h.get(r.id)).toMatchObject({ status: 'delivered', attempts: 1, messageId: 'ts-posted' })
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
    expect((await h.get(r.id)).status).toBe('delivered')
  })

  it('is left to the daemon holding the agent’s duty, in assistant mode or not', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.mayDeliver.mockReturnValue(false)
    await h.reminders.sweep()
    expect(h.host.mayDeliver).toHaveBeenCalledWith(AGENT)
    expect(h.host.post).not.toHaveBeenCalled()
    expect((await h.get(r.id)).status).toBe('pending')
    // Switched out of assistant mode, the agent's reminder still posts.
    h.host.mayDeliver.mockReturnValue(true)
    h.agentsOn.set(AGENT, false)
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect((await h.get(r.id)).status).toBe('delivered')
  })

  it('retries a platform error on later sweeps, then fails it after three attempts with a warning', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.post.mockRejectedValue(new Error('ratelimited'))
    await h.reminders.sweep()
    expect(await h.get(r.id)).toMatchObject({ status: 'pending', attempts: 1, failure: 'ratelimited' })
    await h.reminders.sweep()
    expect(await h.get(r.id)).toMatchObject({ status: 'pending', attempts: 2 })
    expect(h.log.warn).not.toHaveBeenCalled()
    await h.reminders.sweep()
    expect(await h.get(r.id)).toMatchObject({
      status: 'failed',
      attempts: 3,
      failure: expect.stringContaining('ratelimited')
    })
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.id}`))
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(3)
  })

  it('fails a send-queue timeout without a retry, since the abandoned post may still land', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.post.mockRejectedValue(Object.assign(new Error('send timed out'), { sendQueueTimeout: true }))
    await h.reminders.sweep()
    expect(await h.get(r.id)).toMatchObject({
      status: 'failed',
      attempts: 1,
      failure: expect.stringContaining('may still have landed')
    })
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.id}`))
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
  })

  it('fails a post that returns no message id rather than counting it delivered, and does not retry it', async () => {
    const h = await delivery()
    const r = await h.set()
    h.at(T0 + HOUR)
    h.host.post.mockResolvedValue(undefined)
    await h.reminders.sweep()
    expect(await h.get(r.id)).toMatchObject({
      status: 'failed',
      messageId: null,
      failure: expect.stringContaining('no message id')
    })
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.id}`))
    await h.reminders.sweep()
    expect(h.host.post).toHaveBeenCalledTimes(1)
  })

  it('delivers nothing while paused; after the pause, a reminder under 24 hours late posts and an older one expires', async () => {
    const h = await delivery()
    const old = await h.set({ dueAt: T0 + HOUR })
    const recent = await h.set({ dueAt: T0 + 10 * HOUR })
    const paused = { on: true }
    h.host.mayDeliver.mockImplementation(() => !paused.on)
    h.at(T0 + 26 * HOUR)
    await h.reminders.sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    expect((await h.get(old.id)).status).toBe('pending')
    paused.on = false
    await h.reminders.sweep()
    expect((await h.get(old.id)).status).toBe('expired')
    expect(await h.get(recent.id)).toMatchObject({ status: 'delivered' })
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect(h.host.post.mock.calls[0]![0]).toMatchObject({ id: recent.id })
  })

  it('fails without posting where the agent is no longer enabled', async () => {
    const h = await delivery({ enabled: false })
    const r = await h.set()
    h.at(T0 + HOUR)
    await h.reminders.sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    expect(await h.get(r.id)).toMatchObject({ status: 'failed', failure: expect.stringContaining('no longer enabled') })
    expect(h.log.warn).toHaveBeenCalledTimes(1)
  })

  it('never posts a reminder whose delivery a restart or handover cut short', async () => {
    const h = await delivery()
    const r = await h.set()
    // A daemon claimed it and was gone before it settled.
    expect(await h.store.assistantReminders.claim(AGENT, r.id, T0 + HOUR)).toBe(1)
    h.at(T0 + HOUR + ASSISTANT_REMINDER_CLAIM_STALE_MS - 1)
    await h.another().sweep()
    expect((await h.get(r.id)).status).toBe('delivering')
    h.at(T0 + HOUR + ASSISTANT_REMINDER_CLAIM_STALE_MS + 1)
    await h.another().sweep()
    expect(h.host.post).not.toHaveBeenCalled()
    expect((await h.get(r.id)).status).toBe('failed')
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining(`reminder ${r.id}: a delivery was cut short`))
  })
})

/** The delivery service for these agents over a real ledger whose every statement is counted. */
async function counted(agentIds: string[]) {
  store = await openTestStore()
  const db = (store as unknown as { db: AssistantReminderDatabase }).db
  const statements: string[] = []
  const ledger = new AssistantReminderLedger({
    query: (sql, params) => {
      statements.push(sql)
      return db.query(sql, params)
    }
  })
  let now = T0
  const host = {
    now: () => now,
    log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    agents: () => agentIds.map((id) => ({ id })),
    mayDeliver: vi.fn((_agentId: string) => true),
    draining: () => false,
    reminders: ledger,
    placeEnabled: vi.fn(() => true),
    post: vi.fn(async (_reminder: AssistantReminder): Promise<string | undefined> => 'ts-posted')
  } satisfies AssistantRemindersHost
  return { ledger, statements, host, reminders: new AssistantReminders(host), at: (ms: number) => (now = ms) }
}

describe('one probe per sweep', () => {
  it('asks the store once for many agents with nothing due, and nothing per agent', async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `agent-idle-${i}`)
    const h = await counted(ids)
    await h.ledger.create(row({ agentId: ids[0]!, dueAt: T0 + DAY }))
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
    const at = T0 + 26 * HOUR
    const posted = (await h.ledger.create(row({ agentId: due, dueAt: at - MINUTE })))!
    const expired = (await h.ledger.create(row({ agentId: overdue, dueAt: T0 + HOUR })))!
    const cut = (await h.ledger.create(row({ agentId: stale, dueAt: T0 + HOUR })))!
    expect(await h.ledger.claim(stale, cut.id, T0 + 2 * HOUR)).toBe(1)
    await h.ledger.create(row({ agentId: future, dueAt: at + HOUR }))
    const swept = vi.spyOn(h.ledger, 'expireOverdue')
    h.at(at)
    await h.reminders.sweep()
    expect(swept.mock.calls.map(([agentId]) => agentId).sort()).toEqual([due, overdue, stale].sort())
    expect(h.host.post).toHaveBeenCalledTimes(1)
    expect(h.host.post.mock.calls[0]![0]).toMatchObject({ id: posted.id })
    expect((await h.ledger.get(overdue, expired.id))?.status).toBe('expired')
    expect((await h.ledger.get(stale, cut.id))?.status).toBe('failed')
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
    // The follow-up tool the daemon offers this agent, in assistant mode or not.
    tools: followUpToolsFor(d.agents.get(BOT))
  }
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
  const pending = async (): Promise<AssistantReminder[]> =>
    await d.store.assistantReminders.listOpen(BOT, { platform: 'slack', channel: 'C1', transportScope: scope })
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
    get: async (id: string): Promise<AssistantReminder> => await d.store.assistantReminders.get(BOT, id),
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
      expect(await h.pending()).toHaveLength(1)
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
      expect(await h.get(id)).toMatchObject({ status: 'delivered', messageId: '1700000000.000900' })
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
      expect((await h.get(id)).status).toBe('pending')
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
      expect(h.ctx.tools).toEqual([FOLLOW_UP_DO_TOOL])
      await expect(
        executeTool({ ...h.ctx, thread: 'subsession:d-1' }, 'followUp', reminder(Date.now() + MINUTE, 'x'), h.deps)
      ).rejects.toThrow('background session')
      const { id } = await h.remind(Date.now() + 2 * MINUTE)
      expect(await h.pending()).toMatchObject([{ id }])
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      h.later(3 * MINUTE)
      h.d.agents.get(BOT).pause = true
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).not.toHaveBeenCalled()
      expect((await h.get(id)).status).toBe('pending')
      h.d.agents.get(BOT).pause = false
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect(h.conn.postMessage).toHaveBeenCalledWith(
        'C1',
        'Release notes are due.',
        '1700000000.000100',
        expect.objectContaining({ agentAuthorId: BOT })
      )
      expect(await h.get(id)).toMatchObject({ status: 'delivered' })
    } finally {
      await h.close()
    }
  })

  it('keeps a reminder set in assistant mode, and posts it, after the mode is switched off', async () => {
    const h = await bootDaemon()
    try {
      const { id } = await h.remind(Date.now() + MINUTE)
      h.d.agents.get(BOT).assistantMode = { enabled: false }
      expect(await h.pending()).toMatchObject([{ id }])
      h.later(2 * MINUTE)
      await h.d.reminders.sweep()
      expect(h.conn.postMessage).toHaveBeenCalledTimes(1)
      expect(await h.get(id)).toMatchObject({ status: 'delivered' })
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
        expect(await h.pending()).toHaveLength(1)
        h.later(2 * MINUTE)
        await h.d.reminders.sweep()
        expect(h.conn.postMessage).toHaveBeenCalledWith(
          'C1',
          'Release notes are due.',
          '1700000000.000100',
          expect.objectContaining({ agentAuthorId: BOT })
        )
        expect(await h.get(id)).toMatchObject({ status: 'delivered', draftId: null })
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
      expect(await h.get(id)).toMatchObject({ status: 'delivered', draftId: null })
      expect(h.conn.postBlocks).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })
})
