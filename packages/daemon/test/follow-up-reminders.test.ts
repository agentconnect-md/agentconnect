// A reminder as followUp's `remind` mode, listed by listTasks and cancelled by stopTask (assistant-mode.md §5.12).
import { afterEach, describe, expect, it } from 'vitest'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { FOLLOW_UP_DO_TOOL, FOLLOW_UP_TOOL } from '../src/mcp/ops/assistant-items.js'
import type { ShareTargetResult } from '../src/mcp/ops/share-file.js'
import type { LocalStore } from '../src/store/local-store.js'
import type { ObjectToolSchema, ToolDescriptor } from '../src/tool-schema/descriptor.js'
import { openTestStore } from './store-support.js'

const T0 = Date.parse('2026-10-08T00:00:00Z')
const HOUR = 3_600_000
const named = (name: string) => ({ name }) as ToolDescriptor

const session = (over: Partial<SessionContext> = {}): SessionContext => ({
  agentId: 'agent-a',
  platform: 'slack',
  integrationId: 'int-1',
  transportScope: 'T0EXAMPLE',
  isDm: false,
  channel: 'C0GENERAL',
  thread: '1700000000.000100',
  deliveryThread: '1700000000.000100',
  tools: [FOLLOW_UP_DO_TOOL, named('listTasks'), named('stopTask'), named('listReminders')],
  ...over
})

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

/** The tool deps over a real reminder ledger, with no task of any other kind in this session. */
async function tools() {
  store = await openTestStore()
  const s = store
  const deps = {
    assistantReminders: { ledger: s.assistantReminders, requesterFor: async () => 'U0ALICE', now: () => T0 },
    shareTarget: (ctx: SessionContext): ShareTargetResult => ({
      ok: true,
      platform: ctx.platform,
      ...(ctx.integrationId ? { integrationId: ctx.integrationId } : {}),
      channel: ctx.channel,
      thread: ctx.deliveryThread
    }),
    assistantSubsessions: {
      listForOwner: async () => ({ rows: [], total: 0 }),
      sessionIdOf: async () => 'sid-here',
      find: async () => undefined
    }
  } as unknown as OpsDeps
  const call = (ctx: SessionContext, name: string, args: Record<string, unknown>) =>
    executeTool(ctx, name, args, deps) as Promise<any>
  return { s, call }
}

const inAn = (ms: number): string => new Date(T0 + ms).toISOString()

describe('followUp mode remind', () => {
  it('is a mode of the tool for every agent, with its text, and needs no title or done-when', () => {
    const modes = (tool: ToolDescriptor) =>
      ((tool.inputSchema as ObjectToolSchema).properties.mode as { enum: string[] }).enum
    expect(modes(FOLLOW_UP_DO_TOOL)).toEqual(['do', 'remind'])
    expect(modes(FOLLOW_UP_TOOL)).toEqual(['watch', 'do', 'remind'])
    for (const tool of [FOLLOW_UP_DO_TOOL, FOLLOW_UP_TOOL]) {
      expect(tool.description).toContain('the daemon posts `text` here exactly as written, with no model turn')
      expect(tool.description).toContain('It needs no confirmation')
      expect((tool.inputSchema as ObjectToolSchema).properties).toHaveProperty('text')
      expect((tool.inputSchema as ObjectToolSchema).required).not.toContain('title')
      expect(tool.description.length).toBeLessThanOrEqual(2_048)
      expect(Buffer.byteLength(JSON.stringify(tool.inputSchema))).toBeLessThanOrEqual(5_000)
    }
  })

  it('sets a reminder in the reminder ledger: the text as written, at its time, for this conversation', async () => {
    const { call, s } = await tools()
    const ctx = session()
    const set = await call(ctx, 'followUp', { mode: 'remind', at: inAn(HOUR), text: 'Send the weekly report.' })
    expect(set).toMatchObject({
      taskId: expect.any(String),
      followUp: { mode: 'remind', at: inAn(HOUR), text: 'Send the weekly report.' },
      note: expect.stringContaining('you are not woken for it')
    })
    const [reminder] = await s.assistantReminders.listOpen('agent-a', {
      platform: 'slack',
      channel: 'C0GENERAL',
      transportScope: 'T0EXAMPLE'
    })
    expect(reminder).toMatchObject({
      id: set.taskId,
      message: 'Send the weekly report.',
      dueAt: T0 + HOUR,
      status: 'pending',
      targetThread: '1700000000.000100'
    })
    // The old tool reads the same reminder, so both entries stay one ledger.
    expect((await call(ctx, 'listReminders', {})).reminders).toMatchObject([{ id: set.taskId }])
  })

  it('holds a reminder to the reminder’s own rules: a time, a text, the future, and a conversation of its own', async () => {
    const { call } = await tools()
    const ctx = session()
    await expect(call(ctx, 'followUp', { mode: 'remind', text: 'x' })).rejects.toThrow('at')
    await expect(call(ctx, 'followUp', { mode: 'remind', at: inAn(HOUR) })).rejects.toThrow('text')
    await expect(call(ctx, 'followUp', { mode: 'remind', at: inAn(-HOUR), text: 'x' })).rejects.toThrow(
      'must be in the future'
    )
    await expect(call(ctx, 'followUp', { mode: 'remind', at: inAn(400 * 24 * HOUR), text: 'x' })).rejects.toThrow(
      '366 days'
    )
    await expect(
      call(session({ thread: 'subsession:d-1' }), 'followUp', { mode: 'remind', at: inAn(HOUR), text: 'x' })
    ).rejects.toThrow('background session')
  })
})

describe('listTasks and stopTask over reminders', () => {
  it('lists this conversation’s pending reminders after its tasks, and none of another conversation', async () => {
    const { call } = await tools()
    const here = session()
    expect(await call(here, 'listTasks', {})).toEqual({ tasks: [], note: 'This session has no tasks.' })
    const later = await call(here, 'followUp', { mode: 'remind', at: inAn(2 * HOUR), text: 'Second.\nMore.' })
    const sooner = await call(here, 'followUp', { mode: 'remind', at: inAn(HOUR), text: 'First.' })
    const listed = await call(here, 'listTasks', {})
    expect(listed.tasks).toEqual([
      {
        taskId: sooner.taskId,
        kind: 'reminder',
        title: 'First.',
        state: 'waiting',
        running: false,
        at: inAn(HOUR),
        text: 'First.'
      },
      {
        taskId: later.taskId,
        kind: 'reminder',
        title: 'Second.',
        state: 'waiting',
        running: false,
        at: inAn(2 * HOUR),
        text: 'Second.\nMore.'
      }
    ])
    expect(listed.note).toContain('stopTask cancels it by its taskId')
    const elsewhere = session({ channel: 'C0OTHER' })
    expect((await call(elsewhere, 'listTasks', {})).tasks).toEqual([])
  })

  it('cancels a reminder by its taskId, here only, and leaves any other id to the task tools', async () => {
    const { call } = await tools()
    const here = session()
    const set = await call(here, 'followUp', { mode: 'remind', at: inAn(HOUR), text: 'Send the weekly report.' })
    // Another conversation does not see it as a reminder, so the id is an unknown task there.
    const elsewhere = await call(session({ channel: 'C0OTHER' }), 'stopTask', { taskId: set.taskId })
    expect(elsewhere).toMatchObject({ result: 'refused' })
    expect((await call(here, 'listTasks', {})).tasks).toHaveLength(1)

    expect(await call(here, 'stopTask', { taskId: set.taskId })).toEqual({
      result: 'stopped',
      taskId: set.taskId,
      note: 'The reminder is cancelled. Nothing will be posted for it.'
    })
    expect((await call(here, 'listTasks', {})).tasks).toEqual([])
    expect(await call(here, 'stopTask', { taskId: 'no-such-task' })).toMatchObject({ result: 'refused' })
  })
})
