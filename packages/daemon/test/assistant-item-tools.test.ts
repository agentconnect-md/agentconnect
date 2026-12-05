// The follow-up tools (assistant-mode.md §5.12): `followUp` in assistant mode only, opening a watch task (§5.18), and `recordCheck` inside a follow-up's check only.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeSlackMessage } from '@agentconnect.md/message'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { Daemon } from '../src/daemon.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import {
  askerIdentity,
  FOLLOW_UP_TOOL,
  FOLLOW_UP_COORDINATOR_REMIND_TOOL,
  FOLLOW_UP_COORDINATOR_TOOL,
  FOLLOW_UP_COORDINATOR_WATCH_TOOL,
  FOLLOW_UP_WATCH_TOOL,
  followUpToolsFor,
  FOLLOW_UP_DO_TOOL,
  LATER_WORK_GUIDANCE,
  laterWorkGuidance,
  PROPOSE_OFFER_TOOL,
  PROPOSE_OFFER_WATCH_TOOL,
  PROPOSE_PLACE_TOOL,
  PROPOSE_PLACE_WATCH_TOOL,
  PROPOSE_TOOL,
  PROPOSE_WATCH_TOOL,
  followUpOfferToolsFor,
  RECORD_CHECK_TOOL,
  RECORD_CHECK_WATCH_TOOL,
  type FollowUpWatchToolPort,
  type WatchOutcomeView
} from '../src/mcp/ops/assistant-items.js'
import type { ObjectToolSchema, ToolDescriptor } from '../src/tool-schema/descriptor.js'
import { subsessionCoordinate } from '../src/session/subsession-coordinate.js'
import { CheckedTasks } from '../src/assistant/checked-tasks.js'
import { watchTarget } from '../src/assistant/follow-up-watches.js'
import { ALL_TOOL_NAMES } from '../src/mcp/tools.js'
import { typedByPerson } from '../src/memory/layers.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import type { LocalStore } from '../src/store/local-store.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { openTestStore } from './store-support.js'

const AGENT = 'agent-a'
const ALICE = 'slack:T0EXAMPLE:U0ALICE'
const NOW = Date.UTC(2026, 9, 9, 0, 0)
const TASK_KEY = 'slack:D0ALICE:subsession:check-1:agent-a:slack:scope-1'

const session = (over: Partial<SessionContext> = {}): SessionContext => ({
  agentId: AGENT,
  platform: 'slack',
  integrationId: 'int-1',
  transportScope: 'slack:scope-1',
  isDm: true,
  channel: 'D0ALICE',
  thread: 'append:1',
  deliveryThread: '1700000000.000100',
  tools: [FOLLOW_UP_TOOL],
  ...over
})
const ALICE_DM = session()
const CHECK = session({ thread: 'subsession:check-1', tools: [RECORD_CHECK_TOOL, PROPOSE_TOOL] })

let store: LocalStore | undefined
afterEach(async () => {
  await store?.close()
  store = undefined
})

/** A real store behind the deps; the asker is whoever the test says started the turn, and a check runs while `checking` holds. */
async function setup(options: { enabled?: boolean; watches?: FollowUpWatchToolPort } = {}) {
  store = await openTestStore()
  const s = store
  let asker: string | undefined = ALICE
  let checking: string | undefined
  const reports: string[] = []
  const tasks = new CheckedTasks({ watchTasks: s.assistantWatchTasks, items: s.assistantItems })
  const deps = {
    assistantItems: {
      ledgerFor: () => tasks,
      mayWatch: () => options.enabled !== false,
      now: () => NOW,
      watches: () => options.watches,
      askerFor: async () => asker,
      take: async (
        ctx: SessionContext,
        input: {
          title: string
          doneWhen: string
          nextCheck?: number
          comeBackAt?: number
          summary?: string
          asker: string
        }
      ) => {
        await s.assistantWatchTasks.open({
          agentId: ctx.agentId,
          title: input.title,
          doneWhen: input.doneWhen,
          ...(input.nextCheck !== undefined ? { nextAt: input.nextCheck } : {}),
          ...(input.comeBackAt !== undefined ? { comeBackAt: input.comeBackAt } : {}),
          ...(input.summary !== undefined ? { background: input.summary } : {}),
          origin: { platform: ctx.platform, channel: ctx.channel, transportScope: ctx.transportScope ?? null },
          owner: { sessionId: 'sid-owner', key: 'slack:D0ALICE:append:1:agent-a:slack:scope-1' },
          taskKey: TASK_KEY,
          asker: input.asker
        })
        return await tasks.get(ctx.agentId, TASK_KEY)
      },
      check: {
        taskFor: async () => checking,
        report: async (_ctx: SessionContext, _taskKey: string, text: string) => {
          if (!checking) return false
          reports.push(text)
          return true
        },
        now: () => NOW
      }
    }
  } as unknown as OpsDeps
  const call = (ctx: SessionContext, name: string, args: Record<string, unknown>) =>
    executeTool(ctx, name, args, deps) as Promise<any>
  return {
    s,
    call,
    reports,
    askAs: (identity: string | undefined) => {
      asker = identity
    },
    check: (taskKey: string | undefined) => {
      checking = taskKey
    }
  }
}

describe('followUp is offered to every agent, and watching only in assistant mode', () => {
  it('offers a coordinator only the modes it may take, and sends what it comes back to do to a task', () => {
    const modes = (tool: ToolDescriptor) =>
      ((tool.inputSchema as ObjectToolSchema).properties.mode as { enum: string[] }).enum
    const [plain] = followUpToolsFor({}, { coordinator: true })
    const [assistant] = followUpToolsFor({ assistantMode: { enabled: true } }, { coordinator: true })
    const [watching] = followUpToolsFor({ assistantMode: { enabled: true } }, { coordinator: true, watch: true })
    expect(plain).toBe(FOLLOW_UP_COORDINATOR_REMIND_TOOL)
    expect(assistant).toBe(FOLLOW_UP_COORDINATOR_TOOL)
    expect(watching).toBe(FOLLOW_UP_COORDINATOR_WATCH_TOOL)
    expect(modes(plain!)).toEqual(['remind'])
    expect(modes(assistant!)).toEqual(['watch', 'remind'])
    expect((watching!.inputSchema as ObjectToolSchema).properties).toHaveProperty('watch')
    for (const tool of [plain!, assistant!, watching!]) {
      // A refused `do` cost the coordinator a step of every such turn, so the mode is not named to it at all.
      expect(tool.description).not.toContain('Mode `do`')
      expect(JSON.stringify(tool.inputSchema)).not.toContain('`do`')
      expect(tool.description).toContain('hand that message to a task, which comes back to do it')
      expect(tool.description).toContain('the daemon posts `text` here exactly as written, with no model turn')
      expect(tool.description.length).toBeLessThanOrEqual(2_048)
      expect(Buffer.byteLength(JSON.stringify(tool.inputSchema))).toBeLessThanOrEqual(5_000)
    }
    // A reminder alone needs its time and its text, and nothing a watched follow-up needs.
    const schema = plain!.inputSchema as ObjectToolSchema
    expect(schema.required).toEqual(['mode', 'at', 'text'])
    expect(Object.keys(schema.properties)).toEqual(['mode', 'text', 'at'])
    // Every other session keeps `do`.
    expect(modes(followUpToolsFor({})[0]!)).toEqual(['do', 'remind'])
  })

  it('says where work for later goes only to a conversation’s own session, which alone may take a come-back', () => {
    // A runtime that loads tools on demand reads no description first, and a wait in its shell is lost with the session.
    const chat = { platform: 'slack', thread: 't1', integrationId: 'i1' }
    for (const tool of [FOLLOW_UP_DO_TOOL, FOLLOW_UP_TOOL, FOLLOW_UP_WATCH_TOOL]) {
      expect(laterWorkGuidance([PROPOSE_TOOL, tool], chat)).toBe(LATER_WORK_GUIDANCE)
      expect(laterWorkGuidance([tool], { platform: 'webchat', thread: 't1' })).toBe(LATER_WORK_GUIDANCE)
    }
    // An assistant-mode agent's hook and background sessions are offered `do` and always refused it, with nobody there to ask.
    for (const at of [
      { ...chat, platform: 'hook' },
      { ...chat, thread: subsessionCoordinate('d1') },
      { platform: 'slack', thread: 't1' }
    ])
      expect(laterWorkGuidance([FOLLOW_UP_TOOL], at)).toBeUndefined()
    for (const tool of [
      FOLLOW_UP_COORDINATOR_REMIND_TOOL,
      FOLLOW_UP_COORDINATOR_TOOL,
      FOLLOW_UP_COORDINATOR_WATCH_TOOL
    ])
      expect(laterWorkGuidance([tool], chat)).toBeUndefined()
    expect(laterWorkGuidance([PROPOSE_TOOL, RECORD_CHECK_TOOL], chat)).toBeUndefined()
    expect(LATER_WORK_GUIDANCE).toContain('Never wait for later work in a shell, a background command or a timer')
    expect(LATER_WORK_GUIDANCE).toContain('`followUp` (once) or, when you have it, `saveSchedule` (repeating)')
    // Naming the tool must not hurry the taking; a watch that waits to be messaged needs no time and is not held up.
    expect(LATER_WORK_GUIDANCE).toContain('When it needs a time and the person gave none, ask first; never pick one')
    expect(LATER_WORK_GUIDANCE.length).toBeLessThanOrEqual(450)
  })

  it('derives the offered set from the agent’s switch and reserves every name, the item tools gone', () => {
    expect(followUpToolsFor({})).toEqual([FOLLOW_UP_DO_TOOL])
    expect(followUpToolsFor({ assistantMode: { enabled: false } })).toEqual([FOLLOW_UP_DO_TOOL])
    expect(followUpToolsFor({ assistantMode: { enabled: true } })).toEqual([FOLLOW_UP_TOOL])
    expect((FOLLOW_UP_DO_TOOL.inputSchema as ObjectToolSchema).properties.mode).toMatchObject({
      enum: ['do', 'remind']
    })
    expect((FOLLOW_UP_TOOL.inputSchema as ObjectToolSchema).properties.mode).toMatchObject({
      enum: ['watch', 'do', 'remind']
    })
    expect(ALL_TOOL_NAMES).toEqual(expect.arrayContaining(['followUp', 'recordCheck', 'propose']))
    for (const gone of ['takeItem', 'listItems', 'updateItem', 'followItem']) expect(ALL_TOOL_NAMES).not.toContain(gone)
  })

  it('refuses mode watch once the agent is not in assistant mode, and points at mode do', async () => {
    const { call } = await setup({ enabled: false })
    await expect(call(ALICE_DM, 'followUp', { mode: 'watch', title: 'x', doneWhen: 'y' })).rejects.toThrow(
      /watching in the background needs assistant mode.*mode "do"/
    )
  })

  it('carries the confirmation and duplicate rules in followUp’s description', () => {
    const text = FOLLOW_UP_TOOL.description
    expect(text).toContain('call this at once and say those back in your reply')
    expect(text).toContain('When one of them is missing or unclear, ask first')
    expect(text).toContain('Call listTasks first')
    expect(text).toContain(
      'offer to change that one (sendMessage action `messageTask` for a watch) instead of taking a second'
    )
    expect(text).toContain('promise a check then, never an action')
    expect(text).toContain('by the `taskId` this returns')
  })

  it('keeps the taskId to its own calls and has people know a follow-up by its title', async () => {
    expect(FOLLOW_UP_TOOL.description).toContain(
      'That id is for those calls alone: never show it to people, who know the follow-up by its title.'
    )
    const { call } = await setup()
    const taken = await call(ALICE_DM, 'followUp', { mode: 'watch', title: 'Watch the deploy', doneWhen: 'It is live' })
    expect(taken.note).toMatch(/ Never show the taskId to people; name the follow-up by its title\.$/)
  })
})

describe('followUp', () => {
  it('takes a follow-up of this conversation for the person asking and hands back its taskId', async () => {
    const { call, s } = await setup()
    const taken = await call(ALICE_DM, 'followUp', {
      mode: 'watch',
      title: 'Ship the release notes',
      doneWhen: 'The notes are posted in the release channel',
      at: '2026-10-09T09:00:00+08:00',
      summary: 'Alice asked for the release notes.'
    })
    expect(taken).toEqual({
      taskId: TASK_KEY,
      followUp: {
        mode: 'watch',
        title: 'Ship the release notes',
        doneWhen: 'The notes are posted in the release channel',
        at: '2026-10-09T01:00:00.000Z',
        summary: 'Alice asked for the release notes.'
      },
      note: expect.stringMatching(/Its first check runs at `at`.* Never show the taskId to people/)
    })
    expect(await s.assistantWatchTasks.get(AGENT, TASK_KEY)).toMatchObject({
      status: 'active',
      asker: ALICE,
      origin: { platform: 'slack', channel: 'D0ALICE', transportScope: 'slack:scope-1' }
    })
  })

  it('needs a person who asked, a done-when and an instant with an offset', async () => {
    const { call, askAs, s } = await setup()
    await expect(call(ALICE_DM, 'followUp', { mode: 'watch', title: 'x' })).rejects.toThrow('doneWhen')
    await expect(
      call(ALICE_DM, 'followUp', { mode: 'watch', title: 'x', doneWhen: 'y', at: '2026-10-09T09:00:00' })
    ).rejects.toThrow('ISO-8601 instant with an offset')
    await expect(call(ALICE_DM, 'followUp', { mode: 'watch', title: 'x'.repeat(301), doneWhen: 'y' })).rejects.toThrow(
      '300'
    )
    askAs(undefined)
    await expect(call(ALICE_DM, 'followUp', { mode: 'watch', title: 'x', doneWhen: 'y' })).rejects.toThrow(
      "needs a person's request"
    )
    expect(await s.assistantWatchTasks.list(AGENT)).toEqual([])
  })

  it('takes one with no next check as waiting until it is messaged', async () => {
    const { call, s } = await setup()
    const taken = await call(ALICE_DM, 'followUp', { mode: 'watch', title: 'Watch the deploy', doneWhen: 'It is live' })
    expect(taken.note).toContain('until you message it with messageTask')
    expect(await s.assistantWatchTasks.get(AGENT, TASK_KEY)).toMatchObject({ status: 'waiting', nextAt: null })
  })

  it('takes one that comes back once at a set time, for an agent outside assistant mode too', async () => {
    const { call, s } = await setup({ enabled: false })
    const at = new Date(NOW + 3_600_000).toISOString()
    const taken = await call(ALICE_DM, 'followUp', {
      mode: 'do',
      title: 'Rerun the backfill',
      doneWhen: 'Rerun once and post the result here',
      at
    })
    expect(taken).toMatchObject({
      taskId: TASK_KEY,
      followUp: { mode: 'do', title: 'Rerun the backfill', at },
      note: expect.stringContaining('woken here once')
    })
    // It has no check schedule: only its time to come back.
    expect(await s.assistantWatchTasks.get(AGENT, TASK_KEY)).toMatchObject({
      status: 'waiting',
      nextAt: null,
      comeBackAt: NOW + 3_600_000
    })
  })

  it('refuses mode do without a time, outside 1 minute to 30 days, with `watch`, and a call with no mode', async () => {
    const { call, s } = await setup()
    const base = { mode: 'do', title: 'x', doneWhen: 'y' }
    const inAn = (ms: number) => new Date(NOW + ms).toISOString()
    await expect(call(ALICE_DM, 'followUp', base)).rejects.toThrow('needs `at`')
    await expect(call(ALICE_DM, 'followUp', { ...base, at: inAn(30_000) })).rejects.toThrow('1 minute to 30 days')
    await expect(call(ALICE_DM, 'followUp', { ...base, at: inAn(31 * 86_400_000) })).rejects.toThrow(
      '1 minute to 30 days'
    )
    await expect(
      call(ALICE_DM, 'followUp', { ...base, at: inAn(3_600_000), watch: 'https://example.test/pull/1' })
    ).rejects.toThrow('goes with mode "watch"')
    await expect(call(ALICE_DM, 'followUp', { title: 'x', doneWhen: 'y' })).rejects.toThrow('mode')
    expect(await s.assistantWatchTasks.list(AGENT)).toEqual([])
  })
})

describe('recordCheck', () => {
  it('records what the check saw, sets the next check or ends the follow-up, and keeps a report', async () => {
    const { call, check, reports, s } = await setup()
    const { taskId } = await call(ALICE_DM, 'followUp', {
      mode: 'watch',
      title: 'Watch the deploy',
      doneWhen: 'It is live'
    })
    const item = (await s.assistantWatchTasks.get(AGENT, taskId))!
    check(item.taskKey)

    const later = new Date(NOW + 60 * 60_000).toISOString()
    expect(await call(CHECK, 'recordCheck', { observation: 'Rollout at 40%', nextCheck: later })).toEqual({
      ok: true,
      followUp: { state: 'waiting', nextCheck: later }
    })
    expect(await s.assistantWatchTasks.get(AGENT, item.taskKey)).toMatchObject({
      status: 'active',
      nextAt: NOW + 60 * 60_000
    })
    expect(await call(CHECK, 'recordCheck', { observation: 'Rollout paused' })).toMatchObject({
      followUp: { state: 'waiting', nextCheck: null }
    })
    expect(await s.assistantWatchTasks.get(AGENT, item.taskKey)).toMatchObject({ status: 'waiting', nextAt: null })
    expect(
      await call(CHECK, 'recordCheck', { observation: 'It is live', done: true, report: 'The deploy is live.' })
    ).toEqual({ ok: true, followUp: { state: 'done', nextCheck: null }, report: 'passed on when this check ends' })
    expect(reports).toEqual(['The deploy is live.'])
    const after = (await s.assistantWatchTasks.get(AGENT, item.taskKey))!
    expect(after.status).toBe('done')
    expect(after.observations.map((o) => [o.text, o.author])).toEqual([
      ['Rollout at 40%', 'check'],
      ['Rollout paused', 'check'],
      ['It is live', 'check']
    ])
    // An ended follow-up still takes what its last check saw, and stays ended.
    expect(await call(CHECK, 'recordCheck', { observation: 'Seen again', nextCheck: later })).toMatchObject({
      followUp: { state: 'ended', nextCheck: null }
    })
    expect((await s.assistantWatchTasks.get(AGENT, item.taskKey))?.status).toBe('done')
  })

  it('refuses outside a check, without an observation, too soon, or both ending and rescheduling', async () => {
    const { call, check, s } = await setup()
    const { taskId } = await call(ALICE_DM, 'followUp', {
      mode: 'watch',
      title: 'Watch the deploy',
      doneWhen: 'It is live'
    })
    const item = (await s.assistantWatchTasks.get(AGENT, taskId))!
    await expect(
      call({ ...ALICE_DM, tools: [RECORD_CHECK_TOOL] }, 'recordCheck', { observation: 'x' })
    ).rejects.toThrow('available only in a follow-up’s check')
    await expect(call(CHECK, 'recordCheck', { observation: 'x' })).rejects.toThrow('this check has ended')
    check(item.taskKey)
    await expect(call(CHECK, 'recordCheck', {})).rejects.toThrow('observation')
    await expect(
      call(CHECK, 'recordCheck', { observation: 'x', nextCheck: new Date(NOW + 60_000).toISOString() })
    ).rejects.toThrow('at least five minutes from now')
    await expect(
      call(CHECK, 'recordCheck', { observation: 'x', done: true, nextCheck: new Date(NOW + 3_600_000).toISOString() })
    ).rejects.toThrow('not both')
    // A name a check was not offered is refused, whatever the runtime sends.
    await expect(call(CHECK, 'followUp', { mode: 'watch', title: 'x', doneWhen: 'y' })).rejects.toThrow(
      'followUp is not available in a follow-up’s read-only check'
    )
    expect((await s.assistantWatchTasks.get(AGENT, item.taskKey))?.observations).toEqual([])
  })
})

describe('askerIdentity', () => {
  const message = (over: Partial<NormalizedMessage>): NormalizedMessage => ({
    msgId: 'slack:C0GENERAL:1',
    traceId: 't',
    source: 'user',
    platform: 'slack',
    channel: 'C0GENERAL',
    sender: { id: 'U0ALICE', isBot: false },
    text: 'hi',
    mentionedBots: [],
    isDm: false,
    ...over
  })

  it('names an IM sender by platform, tenant scope and user, and a webchat author by principal', () => {
    expect(askerIdentity(message({}), 'T0EXAMPLE')).toBe(ALICE)
    expect(askerIdentity(message({ platform: 'telegram', sender: { id: '42', isBot: false } }), 'mint:abc')).toBe(
      'telegram:mint:abc:42'
    )
    expect(askerIdentity(message({ platform: 'webchat', sender: { id: 'u-1', isBot: false } }), undefined)).toBe(
      'user:u-1'
    )
  })

  it('names nobody for a turn no person started, or without a tenant scope', () => {
    expect(askerIdentity(message({ source: 'cron' }), 'T0EXAMPLE')).toBeUndefined()
    expect(askerIdentity(message({ source: 'agent' }), 'T0EXAMPLE')).toBeUndefined()
    expect(askerIdentity(message({ sender: { id: 'B0BOT', isBot: true } }), 'T0EXAMPLE')).toBeUndefined()
    expect(askerIdentity(message({}), undefined)).toBeUndefined()
    expect(askerIdentity(message({ platform: 'webchat', sender: { id: 'a name', isBot: false } }), undefined)).toBe(
      undefined
    )
  })
})

describe('a Slack post an app made with the person’s own token', () => {
  const post = (over: Record<string, string>) =>
    normalizeSlackMessage({ type: 'message', channel: 'D0ALICE', ts: '1760000000.000100', text: 'remind me', ...over })!
  const args = {
    mode: 'watch',
    title: 'Ship the release notes',
    doneWhen: 'The notes are posted',
    at: '2026-10-09T09:00:00Z'
  }

  it('is that person’s turn, so followUp takes it for them', async () => {
    const msg = post({ user: 'U0ALICE', app_id: 'A0EXAMPLE' })
    expect(typedByPerson(msg)).toBe(true)
    const { call, askAs } = await setup()
    askAs(askerIdentity(msg, 'T0EXAMPLE'))
    expect(await call(ALICE_DM, 'followUp', args)).toMatchObject({ taskId: TASK_KEY })
  })

  it('stays a bot’s when posted as a bot identity, so followUp refuses it', async () => {
    const msg = post({ user: 'U0BOTUSER', bot_id: 'B0EXAMPLE', app_id: 'A0EXAMPLE' })
    expect(typedByPerson(msg)).toBe(false)
    const { call, askAs } = await setup()
    askAs(askerIdentity(msg, 'T0EXAMPLE'))
    await expect(call(ALICE_DM, 'followUp', args)).rejects.toThrow(/not started by a person/)
  })
})

describe('a message on a turn that posts nothing to the platform', () => {
  it("is still the person's, as on a task's page or in a coordinator's conversation", () => {
    const msg = normalizeSlackMessage({
      type: 'message',
      channel: 'D0ALICE',
      ts: '1760000000.000100',
      text: 'ok',
      user: 'U0ALICE'
    })!
    const silent: NormalizedMessage = { ...msg, headless: true }
    expect(typedByPerson(silent)).toBe(true)
  })
})

describe('the daemon offers followUp by the agent’s switch', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  it('registers it for an assistant-mode agent only, and hands the follow-ups out by the live switch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ac-assistant-tools-'))
    dirs.push(root)
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        version: 1,
        controlPlane: { enabled: false },
        runtimes: { claude: { command: 'node', args: [] } }
      })
    )
    const on = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const off = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    for (const [id, assistantMode] of [
      [on, { enabled: true }],
      [off, undefined]
    ] as const) {
      const agentDir = join(root, 'agents', id)
      mkdirSync(agentDir, { recursive: true })
      writeFileSync(
        join(agentDir, 'agent.json'),
        JSON.stringify({
          id,
          name: id.slice(-2),
          status: 'active',
          runtime: 'claude',
          workspace: { mode: 'from-scratch', path: join(agentDir, 'ws') },
          integrations: [],
          output: { mode: 'medium' },
          ...(assistantMode ? { assistantMode } : {})
        })
      )
    }
    const idleHost = (agent: { id: string }) =>
      ({
        id: agent.id,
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
        sessions: {
          deps: { toolContextFor(input: unknown): { mcpServers(): { env: { name: string; value: string }[] }[] } }
        }
        mcp: {
          sessions: Map<string, SessionContext>
          deps: OpsDeps
        }
      }
      const registeredTools = (agent: Record<string, unknown>, thread = '1'): string[] => {
        const [server] = seam.sessions.deps
          .toolContextFor({
            agent: { name: 'x', runtime: 'claude', integrations: [], mcpServers: [], ...agent },
            platform: 'slack',
            channel: 'C1',
            thread,
            deliveryThread: '1',
            isDm: false,
            sessionKey: `slack:C1:${thread}:${String(agent.id)}`
          })
          .mcpServers()
        const token = server!.env.find((entry) => entry.name === 'AC_MCP_TOKEN')!.value
        return seam.mcp.sessions.get(token)!.tools.map((tool) => tool.name)
      }
      expect(registeredTools({ id: on, assistantMode: { enabled: true } })).toContain('followUp')
      expect(registeredTools({ id: on, assistantMode: { enabled: true } })).not.toContain('recordCheck')
      expect(registeredTools({ id: off })).toContain('followUp')
      // A follow-up's check records and proposes, and takes no follow-up of its own.
      const inCheck = registeredTools({ id: on, assistantMode: { enabled: true } }, 'subsession:check-1')
      expect(inCheck).toEqual(expect.arrayContaining(['recordCheck', 'propose']))
      expect(inCheck).not.toContain('followUp')

      const items = seam.mcp.deps.assistantItems!
      expect(items.ledgerFor(on)).toBeInstanceOf(CheckedTasks)
      expect(items.ledgerFor(off)).toBeInstanceOf(CheckedTasks)
      expect(items.mayWatch(on)).toBe(true)
      expect(items.mayWatch(off)).toBe(false)
      expect(await items.askerFor(session({ agentId: on }))).toBeUndefined()
    } finally {
      await daemon.stop()
    }
  })
})

describe('a follow-up’s watch (assistant-mode.md §5.14)', () => {
  const PR = 'https://github.com/example-org/example-repo/pull/12'

  /** A watch port that answers `outcome` and records each call. */
  function port(outcome: WatchOutcomeView = { kind: 'watching', target: 'example-org/example-repo#12' }) {
    const calls: string[] = []
    const watches: FollowUpWatchToolPort = {
      check: (url) => void watchTarget(url),
      set: async (_agentId, taskKey, url) => {
        calls.push(`set ${taskKey} ${url}`)
        return outcome
      },
      clear: async (_agentId, taskKey) => {
        calls.push(`clear ${taskKey}`)
        return { kind: 'none' }
      },
      end: async (_agentId, taskKey) => {
        calls.push(`end ${taskKey}`)
      }
    }
    return { watches, calls }
  }

  it('offers `watch` only toward a Control Plane that takes it, within every runtime’s limits', () => {
    const on = { assistantMode: { enabled: true } }
    expect(followUpToolsFor(on, { watch: true })).toEqual([FOLLOW_UP_WATCH_TOOL])
    expect(followUpToolsFor(on, { watch: false })).toEqual([FOLLOW_UP_TOOL])
    for (const [plain, watched] of [
      [FOLLOW_UP_TOOL, FOLLOW_UP_WATCH_TOOL],
      [RECORD_CHECK_TOOL, RECORD_CHECK_WATCH_TOOL],
      [PROPOSE_TOOL, PROPOSE_WATCH_TOOL],
      [PROPOSE_OFFER_TOOL, PROPOSE_OFFER_WATCH_TOOL],
      [PROPOSE_PLACE_TOOL, PROPOSE_PLACE_WATCH_TOOL]
    ] as const) {
      // The tool's own description is untouched; only one property is added.
      expect(watched.description).toBe(plain.description)
      expect(watched.description.length).toBeLessThanOrEqual(2_048)
      expect(Buffer.byteLength(JSON.stringify(watched.inputSchema))).toBeLessThanOrEqual(5_000)
      expect(watched.inputSchema).not.toHaveProperty('oneOf')
    }
    expect(JSON.stringify(FOLLOW_UP_WATCH_TOOL.inputSchema)).toContain('its events then wake a check early')
    expect(JSON.stringify(RECORD_CHECK_WATCH_TOOL.inputSchema)).toContain('or an empty string to stop watching')
    expect(JSON.stringify(PROPOSE_WATCH_TOOL.inputSchema)).toContain('its events then wake a check early')
    expect(JSON.stringify(PROPOSE_OFFER_WATCH_TOOL.inputSchema)).toContain('its events then wake a check early')
  })

  it('offers an ordinary conversation the follow-up form of `propose` only, where it has cards (§5.10)', () => {
    const on = { assistantMode: { enabled: true } }
    const at = { thread: '1700000000.000100' }
    expect(followUpOfferToolsFor(on, at, { cards: true })).toEqual([PROPOSE_OFFER_TOOL])
    expect(followUpOfferToolsFor(on, at, { cards: true, watch: true })).toEqual([PROPOSE_OFFER_WATCH_TOOL])
    expect(followUpOfferToolsFor(on, at, { cards: false })).toEqual([])
    expect(followUpOfferToolsFor({}, at, { cards: true })).toEqual([])
    // A background session (a check, a task, a delegated sub-session) is never offered it.
    expect(followUpOfferToolsFor(on, { thread: 'subsession:task-1' }, { cards: true })).toEqual([])
    const offer = PROPOSE_OFFER_TOOL.inputSchema as { properties: Record<string, unknown>; required: string[] }
    expect(Object.keys(offer.properties).sort()).toEqual(['followUp', 'sentence', 'why'])
    expect(offer.required).toEqual(['sentence', 'why', 'followUp'])
    // The one sentence `followUp` gains points the agent at it, and leaves its arguments as they were.
    expect(FOLLOW_UP_TOOL.description).toContain('propose it instead of asking in prose')
    for (const tool of [PROPOSE_OFFER_TOOL, PROPOSE_PLACE_TOOL, FOLLOW_UP_TOOL])
      expect(tool.description.length).toBeLessThanOrEqual(2_048)
  })

  it('takes the follow-up, then watches what it names, and says a refused watch back', async () => {
    const watching = port()
    const { call, s } = await setup({ watches: watching.watches })
    const taken = await call(ALICE_DM, 'followUp', { mode: 'watch', title: 'PR #12', doneWhen: 'It merged', watch: PR })
    const [item] = await s.assistantWatchTasks.list(AGENT)
    expect(watching.calls).toEqual([`set ${item!.taskKey} ${PR}`])
    expect(taken.watch).toBe('Watching example-org/example-repo#12: its events wake a check early.')

    const refusing = port({ kind: 'refused', reason: 'your code-host access does not cover it' })
    const second = await setup({ watches: refusing.watches })
    const result = await second.call(ALICE_DM, 'followUp', {
      mode: 'watch',
      title: 'PR #13',
      doneWhen: 'It merged',
      watch: PR
    })
    // The person confirmed the follow-up, not the watch: it is taken either way.
    expect(await second.s.assistantWatchTasks.list(AGENT)).toHaveLength(1)
    expect(result.watch).toBe(
      'Not watched: your code-host access does not cover it. It is checked by time only; tell the person why.'
    )
  })

  it('refuses a URL that names no pull request, merge request or issue, and `watch` where none is taken, before taking anything', async () => {
    const { call, s } = await setup({ watches: port().watches })
    await expect(
      call(ALICE_DM, 'followUp', {
        mode: 'watch',
        title: 'Build',
        doneWhen: 'Green',
        watch: 'https://github.com/example-org/example-repo/actions/runs/5'
      })
    ).rejects.toThrow('argument watch must be the URL of one pull request, merge request or issue')
    const none = await setup()
    await expect(
      none.call(ALICE_DM, 'followUp', { mode: 'watch', title: 'PR', doneWhen: 'Merged', watch: PR })
    ).rejects.toThrow('watching is not available here')
    expect(await s.assistantWatchTasks.list(AGENT)).toEqual([])
    expect(await none.s.assistantWatchTasks.list(AGENT)).toEqual([])
  })

  it('moves the watch with a new URL, stops it with an empty one, and ends it with `done`', async () => {
    const watching = port()
    const { call, s, check } = await setup({ watches: watching.watches })
    await call(ALICE_DM, 'followUp', { mode: 'watch', title: 'Issue #7', doneWhen: 'Its fix merged' })
    const [item] = await s.assistantWatchTasks.list(AGENT)
    check(item!.taskKey)
    const moved = await call(CHECK, 'recordCheck', { observation: 'Fixed by #12.', watch: PR })
    expect(moved.watch).toBe('Watching example-org/example-repo#12: its events wake a check early.')
    await call(CHECK, 'recordCheck', { observation: 'Still open.', watch: '' })
    await s.assistantWatchTasks.setWatch(AGENT, item!.taskKey, {
      url: PR,
      target: 'example-org/example-repo#12',
      state: 'watching',
      reason: null
    })
    await call(CHECK, 'recordCheck', { observation: 'Merged.', done: true })
    expect(watching.calls).toEqual([`set ${item!.taskKey} ${PR}`, `clear ${item!.taskKey}`, `end ${item!.taskKey}`])
  })
})
