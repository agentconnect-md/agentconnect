// The agent's own cron tools (agent-cron-tools-v1): what each call sends the CP, and where they are offered.
import type { AgentCronReq, AgentCronResult } from '@agentconnect.md/protocol'
import { describe, expect, it } from 'vitest'
import { executeTool, type OpsDeps } from '../src/mcp/ops.js'
import { agentCronToolsFor } from '../src/mcp/ops/agent-crons.js'
import type { SessionContext } from '../src/mcp/ops/context.js'
import { checkCoordinate, gettingToKnowCoordinate } from '../src/session/subsession-coordinate.js'

const AGENT = '3c4d5e6f-7081-4293-a4b5-c6d7e8f90a1b'
const INTEGRATION = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const CRON = '7f3a1c56-8a2b-4c3d-9e4f-0a1b2c3d4e5f'

const slack = {
  agentId: AGENT,
  platform: 'slack',
  integrationId: INTEGRATION,
  channel: 'C1',
  thread: '1.1',
  isDm: false,
  tools: []
} as unknown as SessionContext
const webchat = { ...slack, platform: 'webchat', integrationId: undefined } as unknown as SessionContext

function harness(result: AgentCronResult = { status: 'ok' }) {
  const sent: AgentCronReq[] = []
  const deps = {
    gatewayFor: () => undefined,
    agentCrons: {
      offered: (ctx: SessionContext) => ctx.thread !== 'off',
      call: async (_ctx: SessionContext, req: AgentCronReq) => {
        sent.push(req)
        return result
      }
    }
  } as unknown as OpsDeps
  return { sent, deps }
}

describe('the agent cron tools', () => {
  it('are offered toward a CP that serves them, never in a check or a getting-to-know task', () => {
    const all = { list: true, change: true }
    expect(agentCronToolsFor(all, { thread: '1.1' }).map((t) => t.name)).toEqual([
      'listSchedules',
      'saveSchedule',
      'deleteSchedule'
    ])
    expect(agentCronToolsFor({ list: false, change: true }, { thread: '1.1' })).toEqual([])
    expect(agentCronToolsFor(all, { thread: checkCoordinate('d-1') })).toEqual([])
    expect(agentCronToolsFor(all, { thread: gettingToKnowCoordinate('d-2') })).toEqual([])
  })

  it('offers only listSchedules where people may not change settings from chat, and says where they change them', () => {
    const tools = agentCronToolsFor({ list: true, change: false }, { thread: '1.1' })
    expect(tools.map((t) => t.name)).toEqual(['listSchedules'])
    expect(tools[0]!.description).toContain('change them in the console under Schedules')
  })

  it('keeps each description compact', () => {
    for (const tool of agentCronToolsFor({ list: true, change: true }, { thread: '1.1' }))
      expect(tool.description.length).toBeLessThanOrEqual(900)
  })

  it('creates a recurring task that posts into this conversation by default', async () => {
    const { sent, deps } = harness()
    await executeTool(
      slack,
      'saveSchedule',
      { schedule: '0 9 * * MON-FRI', timezone: 'Asia/Shanghai', prompt: 'post the standup digest', name: 'standup' },
      deps
    )
    expect(sent).toEqual([
      {
        op: 'save',
        agentId: AGENT,
        cron: {
          name: 'standup',
          schedule: '0 9 * * MON-FRI',
          timezone: 'Asia/Shanghai',
          trigger: 'post the standup digest',
          target: { integrationId: INTEGRATION, channel: 'C1' }
        }
      }
    ])
  })

  it('sends a schedule’s end as an instant, and refuses one with no offset before the CP is asked', async () => {
    const { sent, deps } = harness()
    const base = { schedule: '*/10 * * * *', timezone: 'Asia/Shanghai', prompt: 'check the deploy' }
    await executeTool(slack, 'saveSchedule', { ...base, until: '2026-11-12T18:00+08:00' }, deps)
    expect(sent[0]).toMatchObject({ op: 'save', cron: { until: '2026-11-12T10:00:00.000Z' } })
    await executeTool(slack, 'saveSchedule', base, deps)
    expect('until' in (sent[1] as { cron: object }).cron).toBe(false)
    for (const until of ['2026-11-12T18:00:00', 'in an hour', '2026-13-40T18:00:00Z'])
      await expect(executeTool(slack, 'saveSchedule', { ...base, until }, deps)).rejects.toThrow(
        /argument until must be an ISO-8601 instant with an offset/
      )
    expect(sent).toHaveLength(2)
  })

  it('creates a task headless where there is no chat integration', async () => {
    const { sent, deps } = harness()
    await executeTool(
      webchat,
      'saveSchedule',
      { schedule: '0 9 * * *', timezone: 'Asia/Shanghai', prompt: 'check the deploy' },
      deps
    )
    expect(sent[0]).toMatchObject({ op: 'save', cron: { schedule: '0 9 * * *', target: null } })
    await expect(
      executeTool(
        webchat,
        'saveSchedule',
        { schedule: '0 9 * * *', timezone: 'UTC', prompt: 'x', postHere: true },
        deps
      )
    ).rejects.toThrow(/no chat integration/)
  })

  it('keeps an edited task where it posts unless told otherwise', async () => {
    const { sent, deps } = harness()
    await executeTool(
      slack,
      'saveSchedule',
      { cronId: CRON, schedule: '0 10 * * *', timezone: 'UTC', prompt: 'p' },
      deps
    )
    await executeTool(
      slack,
      'saveSchedule',
      { cronId: CRON, schedule: '0 10 * * *', timezone: 'UTC', prompt: 'p', postHere: false },
      deps
    )
    expect('target' in (sent[0] as { cron: object }).cron).toBe(false)
    expect(sent[1]).toMatchObject({ cron: { cronId: CRON, target: null } })
  })

  it('saves only a schedule that repeats: none, or a date-time, is refused before the CP is asked', async () => {
    const { sent, deps } = harness()
    await expect(executeTool(slack, 'saveSchedule', { timezone: 'UTC', prompt: 'p' }, deps)).rejects.toThrow(
      /missing required string argument: schedule/
    )
    await expect(
      executeTool(slack, 'saveSchedule', { runAt: '2026-11-12T09:00:00+08:00', timezone: 'UTC', prompt: 'p' }, deps)
    ).rejects.toThrow(/missing required string argument: schedule/)
    for (const schedule of ['2026-11-12T09:00:00', '2026-11-12T09:00:00+08:00'])
      await expect(
        executeTool(slack, 'saveSchedule', { schedule, timezone: 'UTC', prompt: 'p' }, deps)
      ).rejects.toThrow(/not a date-time/)
    expect(sent).toEqual([])
    const save = agentCronToolsFor({ list: true, change: true }, { thread: '1.1' }).find(
      (tool) => tool.name === 'saveSchedule'
    )!
    const schema = save.inputSchema as { properties: object; required: string[] }
    expect(schema.properties).not.toHaveProperty('runAt')
    expect(schema.required).toContain('schedule')
  })

  it("surfaces the CP's refusal and refuses a session that is not offered them", async () => {
    const { deps } = harness({ status: 'refused', message: 'no cron with that id is bound to you' })
    await expect(executeTool(slack, 'deleteSchedule', { cronId: CRON }, deps)).rejects.toThrow(/not bound|bound to you/)
    await expect(executeTool({ ...slack, thread: 'off' } as SessionContext, 'listSchedules', {}, deps)).rejects.toThrow(
      /not available/
    )
  })

  it('lists and deletes by the agent of the session', async () => {
    const { sent, deps } = harness({ status: 'ok', crons: [] })
    expect(await executeTool(slack, 'listSchedules', {}, deps)).toBeDefined()
    await executeTool(slack, 'deleteSchedule', { cronId: CRON }, deps)
    expect(sent).toEqual([
      { op: 'list', agentId: AGENT },
      { op: 'delete', agentId: AGENT, cronId: CRON }
    ])
  })
})
