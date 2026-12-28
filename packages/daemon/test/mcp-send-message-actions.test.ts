// sendMessage's required action, checked before any effect, and the getToolGuide examples it points to (send-message-guide.md §3–§5).
import { describe, expect, it, vi } from 'vitest'
import { executeTool, type MessageAgentReq, type OpsDeps } from '../src/mcp/ops.js'
import type { SessionContext } from '../src/mcp/ops/context.js'
import { isPlatformPost } from '../src/mcp/ops/place-gate.js'
import { SEND_MESSAGE_ACTIONS, validateSendMessageAction } from '../src/mcp/ops/send-message-actions.js'
import { sendMessageGuide, type GuideExample } from '../src/mcp/ops/tool-guide.js'
import { toolsForIntegrations } from '../src/mcp/tools.js'
import { subsessionCoordinate, type TaskReach } from '../src/session/subsession-coordinate.js'
import type { Integration } from '../src/agents/agent-schema.js'

const slack = { id: 'int-1', platform: 'slack' }
const ctx: SessionContext = {
  agentId: 'agent-self',
  platform: 'slack',
  integrationId: 'int-1',
  isDm: false,
  channel: 'C_HERE',
  thread: '100.1',
  deliveryThread: '100.1',
  tools: toolsForIntegrations([slack as Integration]),
  integrations: [slack]
}

/** Deps whose every use is recorded and refused: a rejected call must touch none of them. */
function effectBoundary(reach?: TaskReach): { deps: OpsDeps; touched: string[] } {
  const touched: string[] = []
  const deps = new Proxy({} as OpsDeps, {
    get: (_target, key) => {
      if (key === 'taskReach' && reach !== undefined) return async () => reach
      // The caller's own reach over tasks words a refusal; it reaches no target.
      if (
        key === 'canRun' ||
        key === 'meetingGate' ||
        key === 'evaluationTool' ||
        key === 'appTool' ||
        key === 'computerTool' ||
        key === 'log' ||
        key === 'then' ||
        key === 'taskReach' ||
        key === 'resolveAgentRef' ||
        // Masking rewrites the call's own text before it is checked; it reaches nothing.
        key === 'maskSecrets'
      )
        return undefined
      touched.push(String(key))
      return () => {
        throw new Error(`effect reached: ${String(key)}`)
      }
    }
  })
  return { deps, touched }
}

async function rejection(args: Record<string, unknown>, at: SessionContext = ctx, reach?: TaskReach): Promise<string> {
  const { deps, touched } = effectBoundary(reach)
  const error = (await executeTool(at, 'sendMessage', args, deps).then(
    () => undefined,
    (err: Error) => err
  )) as Error | undefined
  expect(error, JSON.stringify(args)).toBeInstanceOf(Error)
  expect(touched, JSON.stringify(args)).toEqual([])
  return error!.message
}

/** A daemon-less wake path: records each agent call and refuses every platform lookup. */
function wakeDeps() {
  const calls: MessageAgentReq[] = []
  const gatewayFor = vi.fn(() => {
    throw new Error('no platform lookup expected')
  })
  const deps = {
    gatewayFor,
    messageAgent: async (req: MessageAgentReq) => {
      calls.push(req)
      return { delivered: true, targetSession: 'slack:C_HERE:subsession:1:agent-self', subsession: true as const }
    },
    replyToSession: vi.fn(),
    recordOutbound: vi.fn(),
    now: () => 0
  } as unknown as OpsDeps
  return { deps, calls, gatewayFor }
}

describe('sendMessage requires an explicit action', () => {
  it('rejects a call without action before any lookup, with the guide pointer', async () => {
    for (const legacy of [
      { toAgent: 'peer-1', message: 'm' },
      { toAgent: 'agent-self', message: 'm' },
      { toAgent: 'peer-1', channel: '#general', message: 'm' },
      { sessionId: 'sess-1', message: 'm' },
      { toUser: 'U1', message: 'm' },
      { channel: '#general', message: 'm' },
      { action: null, channel: 'C1', message: 'm' }
    ]) {
      const text = await rejection(legacy)
      expect(text).toMatch(/^sendMessage: invalid arguments — missing required argument `action`\. Nothing was sent/)
      expect(text).toContain('Call getToolGuide {"tool":"sendMessage"} to get the arguments and examples')
      expect(text).toContain('callAgent, delegateTask, messageTask, replyToSession, and postMessage')
    }
  })

  it('rejects an unknown or mistyped action and points to the overview', async () => {
    for (const action of ['wakeAgent', 'CallAgent', 3, true, {}]) {
      const text = await rejection({ action, toAgent: 'peer-1', message: 'm' })
      expect(text).toContain(
        '`action` must be one of callAgent, delegateTask, messageTask, replyToSession, postMessage'
      )
      expect(text).toContain('getToolGuide {"tool":"sendMessage"}')
      // Argument names only: a supplied value never enters the error.
      expect(text).not.toContain('wakeAgent')
    }
  })

  it('names the conflicting and missing fields of a recognized action and points to its guide', async () => {
    expect(await rejection({ action: 'replyToSession', toAgent: 'peer-1', message: 'm' })).toContain(
      'action `replyToSession` requires `messageId` and does not accept `toAgent`. Nothing was sent. Reply with the id ' +
        'of the message you are answering, shown with that message. Call getToolGuide ' +
        '{"tool":"sendMessage","action":"replyToSession"} for the required arguments, then retry with a valid action and target.'
    )
    expect(await rejection({ action: 'postMessage', toAgent: 'peer-1', message: 'm' })).toContain(
      'action `postMessage` requires `toUser` or `channel` and does not accept `toAgent`'
    )
    expect(await rejection({ action: 'postMessage', channel: 'C1', sessionId: 's', message: 'm' })).toContain(
      'does not accept `sessionId`'
    )
    expect(await rejection({ action: 'callAgent', channel: 'C1', message: 'm' })).toContain(
      'action `callAgent` requires `toAgent`'
    )
    for (const extra of ['thread', 'attachment', 'needsReply']) {
      expect(await rejection({ action: 'callAgent', toAgent: 'peer-1', [extra]: 'x', message: 'm' })).toContain(
        `does not accept \`${extra}\``
      )
    }
    expect(await rejection({ action: 'callAgent', toAgent: 'peer-1' })).toContain(
      'missing required string argument: message'
    )
  })

  it('takes an existing peer session only as a nonempty id, without channel, and never one of your own', async () => {
    for (const sessionId of ['', '  ', null, 3]) {
      expect(await rejection({ action: 'callAgent', toAgent: 'peer-1', sessionId, message: 'm' })).toContain(
        'takes `sessionId` only as the nonempty id of an existing session of the agent in `toAgent`'
      )
    }
    expect(
      await rejection({ action: 'callAgent', toAgent: 'peer-1', sessionId: 's-1', channel: 'C1', message: 'm' })
    ).toContain('takes `channel` or `sessionId`, not both')
    const own = await rejection({ action: 'callAgent', toAgent: 'agent-self', sessionId: 's-1', message: 'm' })
    expect(own).toContain('never one of yours')
    expect(own).toContain('getToolGuide {"tool":"sendMessage","action":"messageTask"}')
  })

  it('takes `platform` and `integrationId` on a call only beside `channel`', async () => {
    for (const extra of ['platform', 'integrationId']) {
      expect(await rejection({ action: 'callAgent', toAgent: 'peer-1', [extra]: 'x', message: 'm' })).toContain(
        'action `callAgent` takes `platform` and `integrationId` only with `channel`'
      )
      expect(
        await rejection({ action: 'callAgent', toAgent: 'peer-1', sessionId: 's-1', [extra]: 'x', message: 'm' })
      ).toContain('only with `channel`')
    }
    expect(
      validateSendMessageAction(ctx, {
        action: 'callAgent',
        toAgent: 'peer-1',
        channel: 'C1',
        platform: 'slack',
        integrationId: 'int-1',
        message: 'm'
      }).delivery
    ).toMatchObject({ channel: 'C1', platform: 'slack', integrationId: 'int-1' })
  })

  it('keeps the existing combination rules inside an action', async () => {
    expect(await rejection({ action: 'postMessage', toUser: ['U1', 'U2'], message: 'm' })).toContain(
      'a `toUser` array requires `channel`'
    )
    expect(
      await rejection({ action: 'postMessage', toUser: 'U1', channel: 'C1', thread: '1.1', message: 'm' })
    ).toMatch(/action `postMessage` with `toUser` allows only .*unexpected `thread`/)
  })

  it('names the tool once, ends each sentence once, and points every recognized action at its guide', async () => {
    const stray = await rejection({ action: 'postMessage', toUser: 'U1', thread: 'x', message: 'hi' })
    expect(stray).toMatch(/^sendMessage: invalid arguments — action `postMessage`/)
    expect(stray).not.toContain('..')
    const pointer = (action: string) => `getToolGuide {"tool":"sendMessage","action":"${action}"}`
    const array = await rejection({ action: 'postMessage', toUser: ['U1', 'U2'], message: 'hi' })
    expect(array).toContain('Nothing was sent')
    expect(array).toContain(pointer('postMessage'))
    for (const [args, action] of [
      [{ action: 'callAgent', toAgent: 'peer-1', sessionId: 's-1', channel: 'C1', message: 'm' }, 'callAgent'],
      [{ action: 'callAgent', toAgent: 'peer-1', sessionId: '', message: 'm' }, 'callAgent'],
      [{ action: 'delegateTask', taskId: 't-1', message: 'm' }, 'delegateTask'],
      [{ action: 'messageTask', taskId: 't-1', sessionId: 's-1', message: 'm' }, 'messageTask']
    ] as const) {
      const text = await rejection(args)
      expect(text).toContain(pointer(action))
      expect(text).not.toContain('..')
    }
  })
})

describe('delegateTask', () => {
  it('starts the trusted self-delegation from its title and message, postless, and names its handle taskId', async () => {
    const { deps, calls, gatewayFor } = wakeDeps()
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'delegateTask', title: 'fix it', message: 'fix it' },
      deps
    )) as Record<string, unknown>
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      callerAgentId: 'agent-self',
      toAgentId: 'agent-self',
      text: 'fix it',
      channel: 'C_HERE',
      postless: true,
      title: 'fix it'
    })
    expect(calls[0]).not.toHaveProperty('needsReply')
    expect(res.taskId).toBe('slack:C_HERE:subsession:1:agent-self')
    expect(res).not.toHaveProperty('childSessionId')
    expect(res.nextAction).toBe('finish-turn-and-wait')
    expect(res.message).toContain('Task started in the background')
    expect(gatewayFor).not.toHaveBeenCalled()
  })

  it('masks the agent’s secret values out of a task’s title and message', async () => {
    const { deps, calls } = wakeDeps()
    deps.maskSecrets = (agentId, text) =>
      agentId === 'agent-self' ? text.replaceAll('s3cret-value', '[secret:API_KEY]') : text
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'delegateTask', title: 'rotate s3cret-value', message: 'the key is s3cret-value' },
      deps
    )
    expect(calls[0]).toMatchObject({ title: 'rotate [secret:API_KEY]', text: 'the key is [secret:API_KEY]' })
  })

  it('rejects every target field and a task id without effects', async () => {
    for (const extra of [
      'toAgent',
      'channel',
      'thread',
      'platform',
      'integrationId',
      'attachment',
      'needsReply',
      'sessionId'
    ]) {
      expect(await rejection({ action: 'delegateTask', title: 't', [extra]: 'x', message: 'm' })).toContain(
        `action \`delegateTask\` does not accept \`${extra}\``
      )
    }
    expect(await rejection({ action: 'delegateTask', title: 't', taskId: 't-1', message: 'm' })).toContain(
      'sends more to an existing task only as action `messageTask` with its `taskId`'
    )
  })

  it('requires a one-line title of at most 80 characters, normalized before it is used', async () => {
    expect(await rejection({ action: 'delegateTask', message: 'm' })).toContain(
      'action `delegateTask` requires `title`'
    )
    expect(await rejection({ action: 'delegateTask', title: '   ', message: 'm' })).toContain(
      'argument title must name the task'
    )
    expect(await rejection({ action: 'delegateTask', title: 'x'.repeat(81), message: 'm' })).toContain(
      'argument title must be at most 80 characters'
    )
    expect(await rejection({ action: 'delegateTask', title: 7, message: 'm' })).toContain(
      'argument title must be a string'
    )
    const { deps, calls } = wakeDeps()
    await executeTool(ctx, 'sendMessage', { action: 'delegateTask', title: '  Fix\n the  parser ', message: 'm' }, deps)
    expect(calls[0]).toMatchObject({ title: 'Fix the parser' })
  })

  it('refuses a platform message id outside a coordinator session, without effects', async () => {
    for (const args of [
      { action: 'delegateTask', title: 't', messageId: 'msg-1700000900.000100', message: 'm' },
      { action: 'delegateTask', messageId: 'msg-1700000900.000100' },
      { action: 'messageTask', taskId: 't-1', messageId: 'msg-1700000900.000100', message: 'm' },
      { action: 'messageTask', messageId: 'msg-1700000900.000100' }
    ]) {
      const text = await rejection(args)
      expect(text).toContain(`action \`${args.action}\` takes \`messageId\` only in a coordinator session`)
      expect(text).toContain('Omit `messageId` and pass what the task needs in `message`')
    }
  })
})

describe('startTask, the release-candidate name', () => {
  it('is an argument error that names the exact delegateTask call, without effects or the body', async () => {
    for (const args of [
      { action: 'startTask', message: 'the private body' },
      { action: 'startTask', taskId: 't-1', message: 'the private body' }
    ]) {
      const text = await rejection(args)
      expect(text).toContain('action `startTask` is now `delegateTask`, which also takes a `title`')
      expect(text).toContain('Nothing was sent and no task was started')
      expect(text).toContain(
        'Retry as:\n  sendMessage {"action":"delegateTask","title":"<a short name for the work>","message":"<the same message>"}'
      )
      expect(text).toContain('delegateTask guide:')
      expect(text).not.toContain('the private body')
    }
    expect(SEND_MESSAGE_ACTIONS).not.toContain('startTask')
    expect(sendMessageGuide(ctx).actions).not.toContainEqual(expect.objectContaining({ action: 'startTask' }))
  })
})

describe('messageTask', () => {
  it('rejects a missing, null, empty or mistyped taskId with the exact delegateTask call and its guide', async () => {
    for (const taskId of [undefined, '', '  ', null, 7, {}]) {
      const args = { action: 'messageTask', message: 'the secret body', ...(taskId !== undefined ? { taskId } : {}) }
      const text = await rejection(args)
      expect(text).toContain('action `messageTask` requires `taskId`')
      expect(text).toContain('never starts a task')
      expect(text).toContain(
        'sendMessage {"action":"delegateTask","title":"<a short name for the work>","message":"<the same message>"}'
      )
      expect(text).toContain('delegateTask guide:')
      expect(text).toContain(
        'A task may delegate tasks of its own, which report back to it; a task that another task started cannot'
      )
      // The supplied body is never echoed.
      expect(text).not.toContain('the secret body')
    }
    const legacy = await rejection({ action: 'messageTask', sessionId: 'slack:C:subsession:1:a', message: 'm' })
    expect(legacy).toContain('requires `taskId`, the nonempty `taskId` a delegateTask call in this session returned')
    expect(legacy).toContain('and does not accept `sessionId`')
  })

  it('rejects every target field beside a taskId without effects', async () => {
    for (const extra of [
      'toAgent',
      'channel',
      'thread',
      'platform',
      'integrationId',
      'attachment',
      'needsReply',
      'sessionId',
      'title'
    ]) {
      expect(await rejection({ action: 'messageTask', taskId: 't-1', [extra]: 'x', message: 'm' })).toContain(
        `action \`messageTask\` does not accept \`${extra}\``
      )
    }
  })

  it('sends into an existing task by its id, never through the start path', async () => {
    const { deps, calls } = wakeDeps()
    const continued: unknown[] = []
    const task = 'slack:C_HERE:subsession:1:agent-self'
    const withTask = {
      ...deps,
      callId: 'call-1',
      continueSubsession: async (req: unknown) => {
        continued.push(req)
        return { delivered: true, targetSession: task, subsession: true as const }
      }
    } as OpsDeps
    const res = (await executeTool(
      ctx,
      'sendMessage',
      { action: 'messageTask', taskId: task, message: 'also Windows' },
      withTask
    )) as Record<string, unknown>
    expect(calls).toHaveLength(0)
    expect(continued).toEqual([
      {
        callerAgentId: 'agent-self',
        platform: 'slack',
        callerChannel: 'C_HERE',
        callerThread: '100.1',
        sessionId: task,
        text: 'also Windows',
        submissionId: 'call-1'
      }
    ])
    expect(res).toMatchObject({
      ok: true,
      wake: { delivered: true, targetSession: task, subsession: true },
      taskId: task,
      reply: { requested: true, state: 'awaiting' },
      nextAction: 'finish-turn-and-wait'
    })
    expect(res).not.toHaveProperty('childSessionId')
    expect(res.message).toContain('existing task, which keeps its earlier context')
    const refusal = { delivered: false, targetSession: task, reason: 'task_not_found', message: 'no' }
    const refused = await executeTool(ctx, 'sendMessage', { action: 'messageTask', taskId: task, message: 'm' }, {
      ...withTask,
      continueSubsession: async () => refusal
    } as OpsDeps)
    // A refusal keeps the start family's shape and promises nothing.
    expect(refused).toEqual({ ok: true, wake: refusal })
  })
})

describe('where only the coordinator delegates (auto-session-mode.md §5.1)', () => {
  it('refuses delegateTask in every other session, without effects, and says to do the work here', async () => {
    for (const reach of ['assistant', 'none'] as const) {
      const message = await rejection({ action: 'delegateTask', title: 'Release notes', message: 'm' }, ctx, reach)
      expect(message).toContain('action `delegateTask` is not available in this session')
      expect(message).toContain('Only an Auto conversation’s coordinator delegates tasks')
      expect(message).toContain('do it here')
      expect(message).not.toContain('"action":"delegateTask"')
    }
  })

  it('leaves an approved proposal its own refusal, whatever the switch', () => {
    const proposal = { ...ctx, thread: 'subsession:task-1' }
    expect(() =>
      validateSendMessageAction(proposal, { action: 'delegateTask', title: 'Release notes', message: 'm' }, 'none')
    ).not.toThrow()
  })

  it('refuses messageTask where the session has no task it can message', async () => {
    const message = await rejection(
      { action: 'messageTask', taskId: 'slack:C_HERE:subsession:1:x', message: 'm' },
      ctx,
      'none'
    )
    expect(message).toContain('action `messageTask` is not available in this session')
    expect(message).not.toContain('"action":"delegateTask"')
  })

  it('words startTask, a missing taskId and a self call without pointing at delegateTask', async () => {
    const renamed = await rejection({ action: 'startTask', message: 'secret body' }, ctx, 'none')
    expect(renamed).toContain('action `startTask` no longer exists')
    expect(renamed).not.toContain('secret body')
    const missing = await rejection({ action: 'messageTask', message: 'm' }, ctx, 'assistant')
    expect(missing).toContain('the nonempty `taskId` listTasks shows for a follow-up or your organization research')
    const self = await rejection({ action: 'callAgent', toAgent: 'agent-self', message: 'm' }, ctx, 'none')
    expect(self).toContain('action `callAgent` with your own agent id needs `channel`')
    expect(self).toContain('Only an Auto conversation’s coordinator delegates tasks')
    for (const text of [renamed, missing, self]) expect(text).not.toContain('"action":"delegateTask"')
  })

  it('hands a place session’s messageTask on only for assistant mode’s own tasks', async () => {
    const { deps } = wakeDeps()
    const continued: Record<string, unknown>[] = []
    const task = 'slack:C_HERE:subsession:research-1:agent-self'
    const withTask = {
      ...deps,
      taskReach: async () => 'assistant' as const,
      continueSubsession: async (req: Record<string, unknown>) => {
        continued.push(req)
        return { delivered: true, targetSession: task, subsession: true as const }
      }
    } as unknown as OpsDeps
    await executeTool(ctx, 'sendMessage', { action: 'messageTask', taskId: task, message: 'again' }, withTask)
    expect(continued).toEqual([expect.objectContaining({ sessionId: task, assistantTasksOnly: true })])
  })
})

describe('callAgent', () => {
  it('refuses a postless self-target with the exact delegateTask call and the delegateTask guide inline', async () => {
    for (const toAgent of ['agent-self', { agentId: 'agent-self', needsReply: true }, '{"agentId":"agent-self"}']) {
      const text = await rejection({ action: 'callAgent', toAgent, message: 'the private body' })
      expect(text).toContain('action `callAgent` with your own agent id needs `channel`')
      expect(text).toContain('Work of your own that needs no conversation is a delegated task. Nothing was sent')
      expect(text).toContain(
        'Retry as:\n  sendMessage {"action":"delegateTask","title":"<a short name for the work>","message":"<the same message>"}'
      )
      expect(text).toContain('delegateTask guide:\nDelegate long work of your own to a task of this session')
      expect(text).toContain('goes to your runtime’s own subagent or Task tool instead')
      expect(text).toContain('Order tasks by what they need')
      expect(text).toContain('To work visibly in a channel instead, keep callAgent and add `channel`')
      expect(text).not.toContain('the private body')
    }
  })

  it('passes a peer call through unchanged', async () => {
    const { deps, calls } = wakeDeps()
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'peer-1', needsReply: 'TRUE' }, message: 'm' },
      deps
    )
    expect(calls[0]).toMatchObject({ toAgentId: 'peer-1', needsReply: true, postless: true })
  })
})

describe('callAgent with an agent name in toAgent', () => {
  const resolveAgentRef = (_caller: string, ref: string) =>
    ref === 'release-helper'
      ? { agentId: 'peer-1' }
      : ref === 'me'
        ? { agentId: 'agent-self' }
        : ref === 'twin'
          ? {
              ambiguous: [
                { agentId: 'twin-1', name: 'twin-one' },
                { agentId: 'twin-2', name: 'twin-two' }
              ]
            }
          : ref === 'peer-1'
            ? { agentId: 'peer-1' }
            : { unknown: true as const }

  it('wakes the named agent by its id, keeping needsReply', async () => {
    const { deps, calls } = wakeDeps()
    const named = { ...deps, resolveAgentRef } as OpsDeps
    await executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'release-helper', message: 'm' }, named)
    await executeTool(
      ctx,
      'sendMessage',
      { action: 'callAgent', toAgent: { agentId: 'release-helper', needsReply: true }, message: 'm' },
      named
    )
    await executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'peer-1', message: 'm' }, named)
    expect(calls.map((c) => [c.toAgentId, c.needsReply])).toEqual([
      ['peer-1', undefined],
      ['peer-1', true],
      ['peer-1', undefined]
    ])
  })

  it('applies the self-call rule to the caller’s own name', async () => {
    const { deps, calls } = wakeDeps()
    const text = await executeTool(ctx, 'sendMessage', { action: 'callAgent', toAgent: 'me', message: 'm' }, {
      ...deps,
      resolveAgentRef
    } as OpsDeps).then(
      () => '',
      (err: Error) => err.message
    )
    expect(text).toContain('action `callAgent` with your own agent id needs `channel`')
    expect(calls).toEqual([])
  })

  it('refuses an unknown or ambiguous name before any effect, never as a policy refusal', async () => {
    for (const [toAgent, problem] of [
      ['release-bot', '"release-bot" is neither the id nor the name of an agent you can call'],
      ['twin', '"twin" names more than one agent you can call: twin-one (twin-1), twin-two (twin-2)']
    ] as const) {
      const { deps, calls } = wakeDeps()
      const preflightWake = vi.fn(() => 'not_allowed')
      const error = (await executeTool(
        ctx,
        'sendMessage',
        { action: 'callAgent', toAgent, channel: 'C_OTHER', message: 'the private body' },
        { ...deps, resolveAgentRef, preflightWake } as OpsDeps
      ).then(
        () => undefined,
        (err: Error) => err
      )) as Error | undefined
      expect(error?.message).toContain(`action \`callAgent\` takes \`toAgent\` as an agent id, and ${problem}.`)
      expect(error?.message).toContain('Nothing was sent and no agent was woken')
      expect(error?.message).toContain('Call listAgents for the agents you can call and their ids')
      expect(error?.message).not.toContain('not_allowed')
      expect(error?.message).not.toContain('the private body')
      expect(calls).toEqual([])
      expect(preflightWake).not.toHaveBeenCalled()
    }
  })
})

describe('write and join classification', () => {
  it('treats only postMessage as an ordinary platform post', () => {
    expect(isPlatformPost({ action: 'postMessage', channel: 'C1' })).toBe(true)
    expect(isPlatformPost({ action: 'postMessage', toUser: 'U1' })).toBe(true)
    expect(isPlatformPost({ action: 'callAgent', toAgent: 'peer-1', channel: 'C1' })).toBe(false)
    expect(isPlatformPost({ action: 'delegateTask' })).toBe(false)
    expect(isPlatformPost({ action: 'messageTask', taskId: 't' })).toBe(false)
    expect(isPlatformPost({ action: 'replyToSession', messageId: 'msg-1' })).toBe(false)
    expect(isPlatformPost({ channel: 'C1' })).toBe(false)
  })
})

describe('getToolGuide', () => {
  const examples = (guide: Record<string, unknown>): GuideExample[] =>
    (guide.examples as GuideExample[] | undefined) ??
    (guide.actions as { action: string; example: Record<string, unknown> }[]).map((entry) => ({
      use: entry.action,
      arguments: entry.example
    }))

  it('covers every action in the overview, with one runnable example each', () => {
    const overview = sendMessageGuide(ctx)
    const actions = overview.actions as { action: string; required: string[]; example: Record<string, unknown> }[]
    expect(actions.map((entry) => entry.action)).toEqual([...SEND_MESSAGE_ACTIONS])
    for (const entry of actions) expect(entry.example.action).toBe(entry.action)
    expect(overview.next).toContain('getToolGuide {"tool":"sendMessage","action":"<action>"}')
  })

  it('gives examples that every action validator accepts', () => {
    const all = [sendMessageGuide(ctx), ...SEND_MESSAGE_ACTIONS.map((action) => sendMessageGuide(ctx, action))]
    for (const guide of all) {
      for (const example of examples(guide)) {
        expect(() => validateSendMessageAction(ctx, example.arguments), example.use).not.toThrow()
      }
    }
    const callAgent = examples(sendMessageGuide(ctx, 'callAgent')).map((example) => example.arguments)
    expect(callAgent).toContainEqual(
      expect.objectContaining({ toAgent: 'agent-self', channel: '<project-channel-id>' })
    )
    expect(callAgent[0]).toMatchObject({ toAgent: { needsReply: true } })
  })

  it('advertises task start, task messages, and explicit peer sessions', () => {
    expect(examples(sendMessageGuide(ctx, 'delegateTask')).map((example) => example.arguments)).toEqual([
      { action: 'delegateTask', title: expect.any(String), message: expect.any(String) }
    ])
    expect(examples(sendMessageGuide(ctx, 'messageTask')).map((example) => example.arguments)).toContainEqual(
      expect.objectContaining({ taskId: '<taskId returned by delegateTask>' })
    )
    expect(JSON.stringify(sendMessageGuide(ctx, 'messageTask'))).toContain('stopTask {\\"taskId\\":\\"<taskId>\\"}')
    expect(JSON.stringify(sendMessageGuide(ctx, 'replyToSession'))).toContain('a reply does not end its work')
    // An approved proposal is settled by its one reply, so its guide says so.
    for (const thread of ['subsession:task-d-1'])
      expect(sendMessageGuide({ ...ctx, thread }, 'replyToSession')).toMatchObject({
        availability: expect.stringContaining('answer the message that started it once, at the end')
      })
    expect(sendMessageGuide({ ...ctx, thread: 'subsession:d-1' }, 'replyToSession')).not.toHaveProperty('availability')
    const send = toolsForIntegrations([slack as Integration]).find((tool) => tool.name === 'sendMessage')!
    expect(send.description).toContain('messageTask sends a task more (taskId)')
    expect(send.description).toContain('listTasks lists them, stopTask stops one')
    expect(send.description).toContain('sessionId continues an existing peer session')
    expect(send.description).toContain('replies are not broadcast')
    expect(send.description).toContain('by its messageId;')
    // §3.4: the reply guide teaches finding the id in the input, answering more than once, and needing no session id.
    const reply = JSON.stringify(sendMessageGuide(ctx, 'replyToSession'))
    expect(reply).toContain('[Message <id>] From …')
    expect(reply).toContain('You may answer one message more than once')
    expect(reply).toContain('A reply needs no session id')
    expect(examples(sendMessageGuide(ctx, 'replyToSession')).every((example) => 'messageId' in example.arguments)).toBe(
      true
    )
    expect(send.description).not.toMatch(/sub-session|childSessionId/)
    const calls = examples(sendMessageGuide(ctx, 'callAgent')).map((example) => example.arguments)
    expect(calls[0]).not.toHaveProperty('sessionId')
    expect(calls).toContainEqual(expect.objectContaining({ sessionId: expect.any(String) }))
    for (const call of calls) expect('sessionId' in call && 'channel' in call).toBe(false)
  })

  it('tailors availability notes from trusted session context', () => {
    expect(sendMessageGuide(ctx, 'postMessage').availability).toBe(
      'Platforms: Slack. Direct messages: Slack. Thread updates: Slack.'
    )
    const bare = { ...ctx, integrations: [] }
    expect(sendMessageGuide(bare, 'postMessage').availability).toMatch(/^Unavailable here: .*no platform integration/)
    expect(sendMessageGuide(bare, 'callAgent').availability).toMatch(/^Postless calls only/)
    expect(sendMessageGuide(ctx, 'callAgent').availability).toBe('Channel platforms: Slack.')
    expect(sendMessageGuide({ ...ctx, platform: 'webchat' }, 'callAgent').availability).toBe(
      'Channel platforms: Slack. This conversation’s platform has none of your bots, so a call with `channel` must ' +
        'name `platform`.'
    )
    // A follow-up's check and an approved proposal open no tasks; a task may, one level down (auto-session-mode.md §6.3).
    for (const thread of ['subsession:check-1', 'subsession:task-1'])
      for (const action of ['delegateTask', 'messageTask'] as const) {
        expect(sendMessageGuide({ ...ctx, thread }, action).availability).toMatch(
          /^Unavailable here: .*cannot delegate or message tasks/
        )
        expect(sendMessageGuide(ctx, action)).not.toHaveProperty('availability')
      }
    const inside = { ...ctx, thread: subsessionCoordinate('1') }
    expect(sendMessageGuide(inside, 'delegateTask').availability).toMatch(
      /^This session is a task: it may delegate tasks of its own, .*`task_nesting`/
    )
    expect(sendMessageGuide(inside, 'messageTask')).not.toHaveProperty('availability')
  })

  it('is served through executeTool without a platform connection', async () => {
    const { deps, touched } = effectBoundary()
    const guide = (await executeTool(ctx, 'getToolGuide', { tool: 'sendMessage', action: 'replyToSession' }, deps)) as {
      action: string
    }
    expect(guide.action).toBe('replyToSession')
    expect(touched).not.toContain('gatewayFor')
    await expect(executeTool(ctx, 'getToolGuide', { tool: 'listAgents' }, deps)).rejects.toThrow(
      /getToolGuide: invalid arguments — argument tool must be one of: sendMessage/
    )
  })
})
