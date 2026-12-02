// #3674: a hook delivery naming a thread in its target runs in the session a person's message there already reached.
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HOOK_TARGET_THREAD_NOT_FOUND,
  HOOK_TARGET_THREAD_UNCONFIRMED,
  type HookReport,
  type RdMsgHook
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import type { SlackAppFactory } from '../src/slack/connection.js'
import { isCoordinatorCoordinate } from '../src/session/append-coordinate.js'
import { sessionKey } from '../src/store/local-store.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { WAIT } from './wait-support.js'

const AGENT = 'bot-a'
const INT = 'int-bot-a'
const HOOK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ROOT = '1720000000.000100'
const REPLY = '1720000000.000150'

type Mode = 'createNew' | 'append' | 'auto'

function scaffold(mode: Mode): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-hook-thread-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      features: { autoSessionMode: mode === 'auto' },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', AGENT)
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: AGENT,
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: INT,
          platform: 'slack',
          core: {
            bindRules: [{ match: { kind: 'auto' }, channel: 'C1' }],
            sessionModes: [{ channel: 'C1', mode }]
          },
          config: { botToken: 'xoxb', appToken: 'xapp', botUserId: 'U_FAKE_BOT' }
        }
      ],
      output: { mode: 'low' }
    })
  )
  return root
}

/** The fake Slack app, whose thread read shows `threads` (or fails with `readError`) so the daemon's check has an answer. */
function slackApp(threads: string[], readError?: Error): SlackAppFactory {
  const base = fakeSlackAppFactory()
  return ((...args: Parameters<SlackAppFactory>) => {
    const app = base(...args) as any
    app.client.conversations.replies = async ({ ts }: { ts: string }) => {
      if (readError) throw readError
      // As Slack does, a reply's ts reads back its whole thread, the root first.
      if (ts === REPLY)
        return {
          messages: [
            { ts: ROOT, text: 'root', user: 'U1' },
            { ts: REPLY, text: 'reply', user: 'U1' }
          ]
        }
      return { messages: threads.includes(ts) ? [{ ts, text: 'root', user: 'U1' }] : [] }
    }
    return app
  }) as SlackAppFactory
}

async function boot(mode: Mode, opts: { threads?: string[]; readError?: Error } = {}) {
  let sessions = 0
  let onUpdate: (sid: string, u: unknown) => void = () => {}
  const host = {
    __started: true,
    start: vi.fn(async () => {}),
    newSession: vi.fn(async () => `acp-${++sessions}`),
    modelOptions: vi.fn(() => null),
    hasSession: vi.fn(() => true),
    prompt: vi.fn(async (sid: string) => {
      onUpdate(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done!' } })
      return { stopReason: 'end_turn' }
    }),
    cancel: vi.fn(async () => {}),
    forgetSession: vi.fn(),
    stop: vi.fn(async () => {})
  }
  const root = scaffold(mode)
  const daemon = new Daemon({
    root,
    hostFactory: (_agent, update) => {
      onUpdate = update
      return host as never
    },
    slackAppFactory: slackApp(opts.threads ?? [ROOT], opts.readError)
  })
  await daemon.start()
  const d = daemon as any
  // The fake app never starts, so give its connection the workspace the session's audience binds to.
  vi.spyOn(d.connByIntegration.get(INT), 'workspaceId').mockReturnValue('T_FAKE_TEAM')
  const hookReports: HookReport[] = []
  d.cpClient = {
    organizationScope: () => 'connection' as const,
    stop: vi.fn(async () => {}),
    emitEventSession: () => {},
    emitHookReport: async (r: HookReport) => {
      hookReports.push(r)
      return 'acknowledged' as const
    }
  }
  const person = async (ts: string, thread?: string) =>
    await d.onInboundOutcome(
      {
        msgId: `slack:C1:${ts}`,
        traceId: `t-${ts}`,
        source: 'user',
        platform: 'slack',
        channel: 'C1',
        thread: thread ?? ts,
        ts,
        sender: { id: 'U1', isBot: false },
        text: 'hello',
        mentionedBots: [],
        isDm: false
      },
      [INT]
    )
  const fire = async (targetThread: string, deliveryKey = 'd-1') =>
    (await d.handleRelayMsg(
      {
        source: 'hook',
        agentId: AGENT,
        sessionKey: `${HOOK_ID}:${deliveryKey}`,
        msgId: `${HOOK_ID}:${deliveryKey}`,
        hookId: HOOK_ID,
        deliveryKey,
        firedAt: new Date().toISOString(),
        context: { source: 'webhook', body: '{"event":"price dropped"}', truncated: false },
        target: { platform: 'slack', channel: 'C1', integrationId: INT },
        targetThread
      } satisfies RdMsgHook,
      () => {}
    )) as { accepted: boolean; reason?: string }
  return {
    d,
    host,
    hookReports,
    person,
    fire,
    async close() {
      await daemon.stop()
      rmSync(root, { recursive: true, force: true })
    }
  }
}

describe('a hook delivery naming a thread a person already has a session in (#3674)', () => {
  for (const mode of ['createNew', 'append'] as const) {
    it(`runs its turn in that person's session (${mode})`, async () => {
      const h = await boot(mode)
      try {
        await h.person(ROOT)
        await vi.waitFor(() => expect(h.host.prompt).toHaveBeenCalledTimes(1), WAIT)
        expect((await h.fire(ROOT)).accepted).toBe(true)
        await vi.waitFor(() => expect(h.hookReports.length).toBe(1), WAIT)
        expect(h.hookReports[0]).toMatchObject({ status: 'success', anchor: { channel: 'C1', thread: ROOT } })
        // One runtime session took both turns: the delivery reached the person's session, not a parallel one.
        expect(h.host.newSession).toHaveBeenCalledTimes(1)
        expect(h.host.prompt).toHaveBeenCalledTimes(2)
        expect(h.host.prompt.mock.calls[1]![0]).toBe(h.host.prompt.mock.calls[0]![0])
      } finally {
        await h.close()
      }
    })
  }

  it('is refused, with no session started, when the thread is not in the target channel', async () => {
    const h = await boot('createNew', { threads: [] })
    try {
      expect(await h.fire(ROOT)).toEqual({
        msgId: `${HOOK_ID}:d-1`,
        accepted: false,
        reason: HOOK_TARGET_THREAD_NOT_FOUND
      })
      expect(h.host.newSession).not.toHaveBeenCalled()
      expect(
        await h.d.store.getSession(sessionKey('slack', 'C1', ROOT, AGENT, h.d.transportScopeForIntegrationIds([INT])))
      ).toBeFalsy()
    } finally {
      await h.close()
    }
  })

  it('is refused when it names a reply, which reads back its parent thread but is no thread itself', async () => {
    const h = await boot('createNew')
    try {
      expect((await h.fire(REPLY)).reason).toBe(HOOK_TARGET_THREAD_NOT_FOUND)
      expect(h.host.newSession).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })

  it('is refused for a reason of its own when the platform cannot read the thread now', async () => {
    const h = await boot('createNew', { readError: new Error('ratelimited') })
    try {
      expect((await h.fire(ROOT)).reason).toBe(HOOK_TARGET_THREAD_UNCONFIRMED)
      expect(h.host.newSession).not.toHaveBeenCalled()
    } finally {
      await h.close()
    }
  })
})

describe('in an auto conversation (#3674)', () => {
  it('keys the delivery where a person’s reply in that thread goes: the coordinator, or the task holding the thread', async () => {
    const TASK_THREAD = '1720000000.000500'
    const h = await boot('auto', { threads: [ROOT, TASK_THREAD] })
    try {
      const keyed: NormalizedMessage[] = []
      h.d.dispatch = vi.fn(
        async (
          _agentId: string,
          msg: NormalizedMessage,
          _int?: unknown,
          _webchat?: unknown,
          _callMeta?: unknown,
          opts?: { onAdmission?: (r: { accepted: boolean }) => void }
        ) => {
          keyed.push(msg)
          opts?.onAdmission?.({ accepted: true })
          return null
        }
      )
      // The harness has no real platform audience to bind a session to.
      h.d.bindSessionSource = async () => 'unchanged'
      await h.person('1720000000.000200', ROOT)
      const reply = keyed.at(-1)!
      expect(isCoordinatorCoordinate(reply.sessionThread)).toBe(true)
      await h.fire(ROOT)
      await vi.waitFor(() => expect(keyed.length).toBe(2), WAIT)
      expect(keyed[1]!.source).toBe('hook')
      expect(keyed[1]!.sessionThread).toBe(reply.sessionThread)

      // A task that opened in another thread and later took this one: a reply here reaches the task's session.
      const OPENED = '1720000000.000400'
      const scope = h.d.transportScopeForIntegrationIds([INT])
      const taskKey = sessionKey('slack', 'C1', OPENED, AGENT, scope)
      await h.d.store.assistantSubsessions.open({
        agentId: AGENT,
        childSessionKey: taskKey,
        parentSessionId: 'sid',
        parentSessionKey: sessionKey('slack', 'C1', reply.sessionThread!, AGENT, scope),
        title: 'Task'
      })
      for (const [thread, now] of [
        [OPENED, 1],
        [TASK_THREAD, 2]
      ] as const)
        await h.d.store.assistantSubsessions.attachThread({
          agentId: AGENT,
          childSessionKey: taskKey,
          platform: 'slack',
          channel: 'C1',
          transportScope: scope,
          thread,
          sinceRound: 1,
          now
        })
      await h.fire(TASK_THREAD, 'd-2')
      await vi.waitFor(() => expect(keyed.length).toBe(3), WAIT)
      expect(keyed[2]!.thread).toBe(TASK_THREAD)
      expect(keyed[2]!.sessionThread).toBe(OPENED)
    } finally {
      await h.close()
    }
  })
})
