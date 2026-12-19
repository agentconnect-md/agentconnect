import { describe, expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebClient } from '@slack/web-api'
import {
  ELICIT_ACTION_PREFIX,
  ELICIT_CONFIRM_ACTION,
  ELICIT_DISMISS_ACTION,
  ELICIT_FORM_INPUT_ACTION,
  PERMISSION_ACTION_PREFIX,
  SHARED_AGENT_SELECT_ACTION_ID,
  SHARED_CONFIG_ACTION_ID,
  SLACK_MANAGE_SESSION_SHORTCUT_CALLBACK_ID,
  SLACK_STATUS_ACTION,
  elicitFormBlockId,
  encodeSlackStatusOverflowValue,
  encodeSharedSlackStatusTarget
} from '@agentconnect.md/protocol'
import {
  normalizeSlackMessage,
  parseHttpSlackAgentSelection,
  parseHttpSlackAgentSwitch,
  parseHttpSlackSessionAction,
  httpSlackAgentOptions,
  SlackHttpIngest,
  type SlackHttpIngestDeps,
  type SlackInteractiveBody
} from './http-ingest.js'
import { httpSlackActionMsgId } from './ingress-plugin.js'
import { verifySlackSignature } from '../../hooks/signature.js'

const AGENT_ID = '11111111-1111-4111-8111-111111111111'
const INTEGRATION_ID = '22222222-2222-4222-8222-222222222222'
const SESSION_KEY = 'slack:C123:1720000000.000100:agent'
const TARGET = { v: 1 as const, agentId: AGENT_ID, integrationId: INTEGRATION_ID, sessionKey: SESSION_KEY }
const ENCODED_TARGET = encodeSharedSlackStatusTarget(TARGET)

function body(actionId: string, over: Partial<SlackInteractiveBody> = {}): SlackInteractiveBody {
  return {
    type: 'block_actions',
    trigger_id: 'trigger-1',
    actions: [{ action_id: actionId, action_ts: '1720000000.000200' }],
    view: { private_metadata: ENCODED_TARGET },
    ...over
  }
}

describe('parseHttpSlackSessionAction', () => {
  it('parses the status gear from action.value and keeps a stable interaction receipt', () => {
    const parsed = parseHttpSlackSessionAction(
      body(SLACK_STATUS_ACTION.manage, {
        actions: [
          {
            action_id: SLACK_STATUS_ACTION.manage,
            action_ts: '1720000000.000200',
            value: ENCODED_TARGET
          }
        ]
      })
    )
    expect(parsed).toEqual({
      target: TARGET,
      interactionId: JSON.stringify([SLACK_STATUS_ACTION.manage, '1720000000.000200']),
      kind: 'open-config',
      triggerId: 'trigger-1'
    })
  })

  it('carries the tapping user through, and leaves it absent when the payload has none', () => {
    const withUser = parseHttpSlackSessionAction(
      body(SLACK_STATUS_ACTION.setModel, {
        user: { id: 'U-ALICE' },
        actions: [
          {
            action_id: SLACK_STATUS_ACTION.setModel,
            action_ts: '1720000000.000200',
            selected_option: { value: 'opus' }
          }
        ]
      })
    )
    expect(withUser).toMatchObject({ kind: 'set-model', model: 'opus', userId: 'U-ALICE' })

    // A payload without `user` yields no key at all — never an empty or invented id.
    const withoutUser = parseHttpSlackSessionAction(
      body(SLACK_STATUS_ACTION.setModel, {
        actions: [
          {
            action_id: SLACK_STATUS_ACTION.setModel,
            action_ts: '1720000000.000200',
            selected_option: { value: 'opus' }
          }
        ]
      })
    )
    expect(withoutUser).toMatchObject({ kind: 'set-model', model: 'opus' })
    expect(withoutUser).not.toHaveProperty('userId')
  })

  it('parses Session options and Cancel from the compact overflow', () => {
    const manage = parseHttpSlackSessionAction(
      body(SLACK_STATUS_ACTION.more, {
        actions: [
          {
            action_id: SLACK_STATUS_ACTION.more,
            action_ts: '1720000000.000250',
            block_id: ENCODED_TARGET,
            selected_option: { value: encodeSlackStatusOverflowValue('manage') }
          }
        ]
      })
    )
    expect(manage).toMatchObject({ target: TARGET, kind: 'open-config', triggerId: 'trigger-1' })

    const cancel = parseHttpSlackSessionAction(
      body(SLACK_STATUS_ACTION.more, {
        actions: [
          {
            action_id: SLACK_STATUS_ACTION.more,
            action_ts: '1720000000.000251',
            block_id: ENCODED_TARGET,
            selected_option: { value: encodeSlackStatusOverflowValue('cancel') }
          }
        ]
      })
    )
    expect(cancel).toMatchObject({ target: TARGET, kind: 'cancel' })

    const legacyCancel = parseHttpSlackSessionAction(
      body(SLACK_STATUS_ACTION.more, {
        actions: [
          {
            action_id: SLACK_STATUS_ACTION.more,
            action_ts: '1720000000.000252',
            selected_option: {
              value: JSON.stringify({ v: 1, action: 'cancel', target: ENCODED_TARGET })
            }
          }
        ]
      })
    )
    expect(legacyCancel).toMatchObject({ target: TARGET, kind: 'cancel' })
  })

  it.each([
    [SLACK_STATUS_ACTION.setModel, 'opus-4.8', { kind: 'set-model', model: 'opus-4.8' }],
    [SLACK_STATUS_ACTION.setEffort, 'high', { kind: 'set-effort', effort: 'high' }],
    [SLACK_STATUS_ACTION.setPermissionMode, 'plan', { kind: 'set-permission-mode', permissionMode: 'plan' }],
    [SLACK_STATUS_ACTION.setFast, 'on', { kind: 'set-fast', fastMode: true }],
    [SLACK_STATUS_ACTION.setOutput, 'medium', { kind: 'set-output', outputMode: 'medium' }]
  ])('parses modal action %s from private_metadata', (actionId, selected, expected) => {
    const parsed = parseHttpSlackSessionAction(
      body(actionId, {
        actions: [{ action_id: actionId, action_ts: '1720000000.000300', selected_option: { value: selected } }]
      })
    )
    expect(parsed).toMatchObject({
      target: TARGET,
      interactionId: JSON.stringify([actionId, '1720000000.000300']),
      ...expected
    })
  })

  it('parses cancel and falls back to trigger_id when action_ts is absent', () => {
    expect(
      parseHttpSlackSessionAction(
        body(SLACK_STATUS_ACTION.cancel, { actions: [{ action_id: SLACK_STATUS_ACTION.cancel }] })
      )
    ).toEqual({
      target: TARGET,
      interactionId: JSON.stringify([SLACK_STATUS_ACTION.cancel, 'trigger-1']),
      kind: 'cancel'
    })
  })

  it('routes permission and elicitation message buttons from their relay block target', () => {
    const parseCard = (action_id: string, value: string) =>
      parseHttpSlackSessionAction(
        body(action_id, {
          actions: [{ action_id, action_ts: '1720000000.000500', block_id: ENCODED_TARGET, value }],
          view: undefined
        })
      )

    expect(parseCard(`${PERMISSION_ACTION_PREFIX}:0`, 'perm-1|allow_once')).toMatchObject({
      target: TARGET,
      kind: 'permission-choice',
      requestId: 'perm-1',
      optionId: 'allow_once'
    })
    expect(parseCard(`${ELICIT_ACTION_PREFIX}:1`, 'elicit-1|TypeScript')).toMatchObject({
      target: TARGET,
      kind: 'elicitation-choice',
      requestId: 'elicit-1',
      value: 'TypeScript'
    })
    expect(parseCard(ELICIT_DISMISS_ACTION, 'elicit-2')).toMatchObject({
      target: TARGET,
      kind: 'elicitation-choice',
      requestId: 'elicit-2',
      value: null
    })
    expect(
      parseHttpSlackSessionAction(
        body(`${PERMISSION_ACTION_PREFIX}:0`, {
          actions: [{ action_id: `${PERMISSION_ACTION_PREFIX}:0`, action_ts: '1', value: 'perm-1|allow_once' }]
        })
      )
    ).toBeNull()
  })

  // A form card's Confirm carries every field out of its OWN payload's message state, so what the
  // relay forwards is what the tapping reader had filled in. An `input` block raises no
  // interaction of its own, so there is no field CHANGE to forward and nothing is tracked.
  it('routes a form card’s Confirm with the fields its own payload carried', () => {
    const parseConfirm = (state?: unknown, value = 'elicit-3') =>
      parseHttpSlackSessionAction(
        body(ELICIT_CONFIRM_ACTION, {
          actions: [
            {
              action_id: ELICIT_CONFIRM_ACTION,
              action_ts: '1720000000.000700',
              block_id: ENCODED_TARGET,
              value
            }
          ],
          view: undefined,
          ...(state !== undefined ? { state } : {})
        } as Partial<SlackInteractiveBody>)
      )
    const stateWith = (selected_options: { value?: unknown }[], block = elicitFormBlockId(0)) => ({
      values: { [block]: { [ELICIT_FORM_INPUT_ACTION]: { selected_options } } }
    })

    expect(parseConfirm(stateWith([{ value: 'lint' }, { value: 'test' }]))).toMatchObject({
      target: TARGET,
      kind: 'elicitation-confirm',
      requestId: 'elicit-3',
      fields: { [elicitFormBlockId(0)]: ['lint', 'test'] }
    })
    // Only OUR blocks are read: a block the card did not render is not one of its fields.
    expect(parseConfirm(stateWith([{ value: 'lint' }], 'some-other-block'))).toMatchObject({
      kind: 'elicitation-confirm',
      fields: {}
    })
    // An emptied select is a real answer; a Confirm with no state at all forwards an empty
    // record, which the daemon refuses against the card's own `required` set.
    expect(parseConfirm(stateWith([]))).toMatchObject({
      kind: 'elicitation-confirm',
      fields: { [elicitFormBlockId(0)]: [] }
    })
    expect(parseConfirm({ values: {} })).toMatchObject({ kind: 'elicitation-confirm', fields: {} })
    expect(parseConfirm()).toMatchObject({ kind: 'elicitation-confirm', fields: {} })
    expect(parseConfirm(stateWith([{}]))).toMatchObject({ kind: 'elicitation-confirm', fields: {} })
  })

  // The reviewer's scenario, in order: A fills the card in, B changes it, then A taps Confirm.
  // With a per-card record of the last state seen, A's Confirm submitted B's entries — every value
  // in it a valid option, so no whitelist could catch it. Nothing is tracked between interactions
  // now, and A's Confirm carries the state A tapped it on, so processing order decides nothing.
  it('answers A’s Confirm with A’s own entries after B changed the card', () => {
    const confirmBody = (user: string, values: string[]) =>
      ({
        ...body(ELICIT_CONFIRM_ACTION, {
          user: { id: user },
          actions: [
            {
              action_id: ELICIT_CONFIRM_ACTION,
              action_ts: '1720000000.000800',
              block_id: ENCODED_TARGET,
              value: 'elicit-3'
            }
          ],
          view: undefined
        }),
        state: {
          values: {
            [elicitFormBlockId(0)]: {
              [ELICIT_FORM_INPUT_ACTION]: { selected_options: values.map((value) => ({ value })) }
            }
          }
        }
      }) as SlackInteractiveBody

    expect(parseHttpSlackSessionAction(confirmBody('U-A', ['lint']))).toMatchObject({
      kind: 'elicitation-confirm',
      requestId: 'elicit-3',
      fields: { [elicitFormBlockId(0)]: ['lint'] },
      userId: 'U-A'
    })
    expect(parseHttpSlackSessionAction(confirmBody('U-B', ['test']))).toMatchObject({
      kind: 'elicitation-confirm',
      fields: { [elicitFormBlockId(0)]: ['test'] },
      userId: 'U-B'
    })
  })

  // Two Confirms on one card are two answers: a redelivery of either must dedup against itself,
  // never against the other, or the second answer would be dropped as a duplicate.
  it('gives each confirmed answer its own msgId', () => {
    const confirm = (values: string[]) => ({
      target: TARGET,
      interactionId: JSON.stringify([ELICIT_CONFIRM_ACTION, '1']),
      kind: 'elicitation-confirm' as const,
      requestId: 'elicit-3',
      fields: { [elicitFormBlockId(0)]: values }
    })
    const one = httpSlackActionMsgId('B1', confirm(['lint']))
    expect(httpSlackActionMsgId('B1', confirm(['lint']))).toBe(one)
    expect(httpSlackActionMsgId('B1', confirm(['lint', 'test']))).not.toBe(one)
    expect(httpSlackActionMsgId('B1', confirm([]))).not.toBe(one)
  })

  it('parses an inline Cancel target from action.value', () => {
    expect(
      parseHttpSlackSessionAction({
        type: 'block_actions',
        actions: [{ action_id: SLACK_STATUS_ACTION.cancel, action_ts: '1', value: ENCODED_TARGET }]
      })
    ).toMatchObject({ target: TARGET, kind: 'cancel' })
  })

  it('never turns the relay-local person/default-agent control into a daemon action', () => {
    expect(
      parseHttpSlackSessionAction(
        body(SHARED_CONFIG_ACTION_ID, {
          actions: [{ action_id: SHARED_CONFIG_ACTION_ID, action_ts: '1720000000.000400', value: ENCODED_TARGET }]
        })
      )
    ).toBeNull()
  })

  it('rejects malformed/tampered targets, unknown values, and receipts with no stable id', () => {
    expect(
      parseHttpSlackSessionAction(
        body(SLACK_STATUS_ACTION.manage, {
          actions: [{ action_id: SLACK_STATUS_ACTION.manage, action_ts: '1', value: '{bad-json' }]
        })
      )
    ).toBeNull()
    const extraField = JSON.stringify({ ...TARGET, daemonId: 'attacker-chosen-daemon' })
    expect(
      parseHttpSlackSessionAction(
        body(SLACK_STATUS_ACTION.manage, {
          actions: [{ action_id: SLACK_STATUS_ACTION.manage, action_ts: '1', value: extraField }]
        })
      )
    ).toBeNull()
    expect(
      parseHttpSlackSessionAction(
        body(SLACK_STATUS_ACTION.setFast, {
          actions: [{ action_id: SLACK_STATUS_ACTION.setFast, action_ts: '1', selected_option: { value: 'maybe' } }]
        })
      )
    ).toBeNull()
    expect(
      parseHttpSlackSessionAction({
        type: 'block_actions',
        actions: [{ action_id: SLACK_STATUS_ACTION.cancel }],
        view: { private_metadata: ENCODED_TARGET }
      })
    ).toBeNull()
  })
})

describe('HTTP Slack agent selector', () => {
  const agents = [
    { agentId: AGENT_ID, name: 'Deploy Agent' },
    { agentId: '33333333-3333-4333-8333-333333333333', name: 'Review Agent' }
  ]

  it('serves matching options and accepts only a current HTTP-bot member', () => {
    expect(httpSlackAgentOptions(agents, 'deploy')).toEqual([
      { text: { type: 'plain_text', text: 'Deploy Agent' }, value: AGENT_ID }
    ])
    expect(
      parseHttpSlackAgentSelection(
        {
          type: 'block_actions',
          channel: { id: 'C123' },
          message: { ts: '1720000000.000200', thread_ts: '1720000000.000100' },
          actions: [{ action_id: SHARED_AGENT_SELECT_ACTION_ID, selected_option: { value: AGENT_ID } }]
        },
        agents
      )
    ).toEqual({ channelId: 'C123', threadTs: '1720000000.000100', agentId: AGENT_ID })
  })

  it('opens Switch agent for the current thread without treating it as a daemon action', () => {
    const interaction = body(SLACK_STATUS_ACTION.more, {
      channel: { id: 'C123' },
      message: { ts: '1720000000.000200', thread_ts: '1720000000.000100' },
      actions: [
        {
          action_id: SLACK_STATUS_ACTION.more,
          action_ts: '1720000000.000200',
          block_id: ENCODED_TARGET,
          selected_option: { value: encodeSlackStatusOverflowValue('switch-agent') }
        }
      ]
    })
    expect(parseHttpSlackAgentSwitch(interaction)).toEqual({
      channelId: 'C123',
      threadTs: '1720000000.000100',
      currentAgentId: AGENT_ID
    })
    expect(parseHttpSlackSessionAction(interaction)).toBeNull()

    const legacyInteraction = {
      ...interaction,
      actions: [
        {
          action_id: SLACK_STATUS_ACTION.more,
          action_ts: '1720000000.000201',
          selected_option: {
            value: JSON.stringify({ v: 1, action: 'switch-agent', target: ENCODED_TARGET })
          }
        }
      ]
    }
    expect(parseHttpSlackAgentSwitch(legacyInteraction)).toEqual({
      channelId: 'C123',
      threadTs: '1720000000.000100',
      currentAgentId: AGENT_ID
    })
  })
})

describe('SlackHttpIngest.handleInteraction', () => {
  const silentLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  const ingestDeps = (over: Partial<SlackHttpIngestDeps> = {}): SlackHttpIngestDeps => ({
    onMessage: vi.fn(async () => 'accepted' as const),
    onBotUserId: vi.fn(),
    onChannelsChanged: vi.fn(),
    agents: () => [
      { agentId: AGENT_ID, name: 'Deploy Agent' },
      { agentId: '33333333-3333-4333-8333-333333333333', name: 'Review Agent' }
    ],
    currentOwner: () => undefined,
    onSetChannelAgent: vi.fn(),
    onSelectThreadAgent: vi.fn(),
    onSessionAction: vi.fn(),
    onSessionShortcut: vi.fn(() => false),
    onSessionStopped: vi.fn(),
    log: silentLog,
    ...over
  })

  it('returns the external-select options on the 200 body for a block_suggestion', async () => {
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, ingestDeps())
    const result = await ingest.handleInteraction({
      type: 'block_suggestion',
      action_id: SHARED_AGENT_SELECT_ACTION_ID,
      value: 'deploy'
    })
    expect(result).toEqual({ options: [{ text: { type: 'plain_text', text: 'Deploy Agent' }, value: AGENT_ID }] })
  })

  it('fires the thread-agent selection and returns an empty 200 body', async () => {
    const onSelectThreadAgent = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      ingestDeps({ onSelectThreadAgent })
    )
    const result = await ingest.handleInteraction({
      type: 'block_actions',
      channel: { id: 'C123' },
      message: { ts: '1720000000.000200', thread_ts: '1720000000.000100' },
      actions: [{ action_id: SHARED_AGENT_SELECT_ACTION_ID, selected_option: { value: AGENT_ID } }]
    })
    expect(result).toBe('')
    expect(onSelectThreadAgent).toHaveBeenCalledWith('C123', '1720000000.000100', AGENT_ID)
  })

  it('forwards a message shortcut with the selected conversation coordinates', async () => {
    const onSessionShortcut = vi.fn(() => true)
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      ingestDeps({ onSessionShortcut })
    )
    const result = await ingest.handleInteraction({
      type: 'message_action',
      callback_id: SLACK_MANAGE_SESSION_SHORTCUT_CALLBACK_ID,
      trigger_id: 'trigger-shortcut',
      channel: { id: 'C123' },
      message: { ts: '1720000000.000200', thread_ts: '1720000000.000100' },
      user: { id: 'U-ALICE' }
    })

    expect(result).toBe('')
    expect(onSessionShortcut).toHaveBeenCalledWith({
      triggerId: 'trigger-shortcut',
      channelId: 'C123',
      threadTs: '1720000000.000100',
      interactionId: 'trigger-shortcut',
      userId: 'U-ALICE'
    })
  })

  it.each([true, false])('routes native action forms only for owned code channels (owned=%s)', async (owned) => {
    const open = vi.fn()
    const onSessionShortcut = vi.fn(() => true)
    const d = ingestDeps({
      onSessionShortcut,
      webClientFactory: () =>
        ({
          auth: { test: async () => ({ user_id: 'UBOT' }) },
          conversations: {
            info: async () => ({
              channel: {
                properties: {
                  record_channel: { record_type: 'agent_channel' },
                  agent_session: { encoded_agent_bot_user_ids: [owned ? 'UBOT' : 'UOTHER'] }
                }
              }
            })
          },
          views: { open }
        }) as never
    })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    expect(
      await ingest.handleInteraction({
        command: '/ac_session_model',
        channel_id: 'C1',
        user_id: 'U1',
        trigger_id: 'trigger'
      })
    ).toBe('')
    if (owned)
      await vi.waitFor(() =>
        expect(onSessionShortcut).toHaveBeenCalledWith({
          channelId: 'C1',
          threadTs: 'C1',
          userId: 'U1',
          triggerId: 'trigger',
          interactionId: 'trigger'
        })
      )
    else {
      await vi.waitFor(() => expect(open).toHaveBeenCalled())
      expect(onSessionShortcut).not.toHaveBeenCalled()
    }
    expect(d.onMessage).not.toHaveBeenCalled()
    await ingest.handleInteraction({ command: '/unrelated', channel_id: 'C1', user_id: 'U1', trigger_id: 'other' })
    expect(onSessionShortcut).toHaveBeenCalledTimes(owned ? 1 : 0)
  })
})

describe('SlackHttpIngest events', () => {
  const silentLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  const deps = (web: object, over: Partial<SlackHttpIngestDeps> = {}): SlackHttpIngestDeps => ({
    onMessage: vi.fn(async () => 'accepted' as const),
    onBotUserId: vi.fn(),
    onChannelsChanged: vi.fn(),
    agents: () => [],
    currentOwner: () => undefined,
    onSetChannelAgent: vi.fn(),
    onSelectThreadAgent: vi.fn(),
    onSessionAction: vi.fn(),
    onSessionShortcut: vi.fn(() => false),
    onSessionStopped: vi.fn(),
    webClientFactory: () => web as never,
    log: silentLog,
    ...over
  })

  it('probes credentials without relying on native fetch', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, user_id: 'UBOT' }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const nativeFetch = vi.fn().mockRejectedValue(new Error('native fetch unavailable'))
    vi.stubGlobal('fetch', nativeFetch)
    vi.stubEnv('HTTPS_PROXY', undefined)
    vi.stubEnv('HTTP_PROXY', undefined)
    try {
      const d = deps(
        {},
        {
          webClientFactory: (token, options) =>
            new WebClient(token, {
              ...options,
              slackApiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/`,
              retryConfig: { retries: 0 }
            })
        }
      )
      const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)

      await ingest.start()

      expect(d.onBotUserId).toHaveBeenCalledWith('UBOT')
      expect(nativeFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    }
  })

  it('publishes Home for each visitor without an agent route or a chat message', async () => {
    const publish = vi.fn(async (_body: unknown) => ({}))
    const web = { auth: { test: async () => ({ user_id: 'U-BOT' }) }, views: { publish } }
    let webAppUrl: string | undefined = 'https://console.example.test'
    const d = deps(web, { appHomeContext: () => ({ webAppUrl }), onAppHomeOpened: vi.fn() })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    await ingest.handleEvent({ type: 'app_home_opened', tab: 'home', user: 'U-VISITOR' })
    expect(publish).toHaveBeenCalledWith({ user_id: 'U-VISITOR', view: expect.objectContaining({ type: 'home' }) })
    expect(JSON.stringify(publish.mock.calls[0])).toContain('https://console.example.test')
    expect(d.onMessage).not.toHaveBeenCalled()
    expect(d.onAppHomeOpened).not.toHaveBeenCalled()
    webAppUrl = undefined
    await ingest.handleEvent({ type: 'app_home_opened', tab: 'home', user: 'U-OTHER' })
    expect(publish).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(publish.mock.calls[1])).not.toContain('https://console.example.test')
    await ingest.handleEvent({ type: 'app_home_opened', tab: 'home' })
    expect(publish).toHaveBeenCalledTimes(2)
    await ingest.stop()
  })

  it('publishes the current DM agent configuration link, or the organization agent list without a target', async () => {
    const publish = vi.fn(async (_body: unknown) => ({}))
    const web = { auth: { test: async () => ({ user_id: 'U-BOT' }) }, views: { publish } }
    let agentId: string | undefined = 'agent-1'
    const context = vi.fn(() => ({ webAppUrl: 'https://console.example.test/', orgSlug: 'example-org', agentId }))
    const d = deps(web, { appHomeContext: context })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    await ingest.handleEvent({ type: 'app_home_opened', tab: 'home', user: 'U-VISITOR', channel: 'D1' })
    expect(context).toHaveBeenCalledWith('D1')
    expect(JSON.stringify(publish.mock.calls[0])).toContain('https://console.example.test/example-org/home')
    expect(JSON.stringify(publish.mock.calls[0])).toContain(
      'https://console.example.test/example-org/agents/agent-1?tab=config'
    )
    agentId = undefined
    await ingest.handleEvent({ type: 'app_home_opened', tab: 'home', user: 'U-VISITOR', channel: 'D1' })
    expect(JSON.stringify(publish.mock.calls[1])).toContain('https://console.example.test/example-org/agents')
    expect(JSON.stringify(publish.mock.calls[1])).not.toContain('?tab=config')
    expect(d.onMessage).not.toHaveBeenCalled()
    await ingest.stop()
  })

  it('replaces the agent links with a reconnect flow when the installation has no bindings', async () => {
    const publish = vi.fn(async (_body: unknown) => ({}))
    const web = { auth: { test: async () => ({ user_id: 'U-BOT' }) }, views: { publish } }
    let connected = false
    const d = deps(web, {
      appHomeContext: () => ({
        webAppUrl: 'https://console.example.test',
        orgSlug: 'example-org',
        botId: 'bot-1',
        connected,
        agentId: 'agent-1'
      })
    })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    const event = { type: 'app_home_opened', tab: 'home', user: 'U-VISITOR', channel: 'D1' }
    await ingest.handleEvent(event)
    const disconnected = JSON.stringify(publish.mock.calls[0])
    expect(disconnected).toContain('No agent connected')
    expect(disconnected).toContain('https://console.example.test/example-org/integrations?reconnect=bot-1')
    expect(disconnected).not.toContain('Configure agent')
    connected = true
    await ingest.handleEvent(event)
    const reconnected = JSON.stringify(publish.mock.calls[1])
    expect(reconnected).toContain('Configure agent')
    expect(reconnected).not.toContain('Reconnect')
    expect(d.onMessage).not.toHaveBeenCalled()
    await ingest.stop()
  })

  it('offers workspace setup in Home and DMs before an organization is connected, without forwarding chat', async () => {
    const publish = vi.fn(async (_body: unknown) => ({}))
    const postMessage = vi.fn(async (_body: unknown) => ({}))
    const web = {
      auth: { test: async () => ({ user_id: 'U-BOT', bot_id: 'B-BOT' }) },
      views: { publish },
      chat: { postMessage }
    }
    const connectUrl = 'https://console.example.test/slack/connect?installation=example'
    const d = deps(web, {
      appHomeContext: () => ({ webAppUrl: 'https://console.example.test', connectUrl, installerUserId: 'U-INSTALLER' })
    })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    await ingest.handleEvent({ type: 'app_home_opened', tab: 'home', user: 'U-VISITOR' })
    expect(JSON.stringify(publish.mock.calls[0])).toContain('Connect AgentConnect')
    expect(JSON.stringify(publish.mock.calls[0])).toContain(connectUrl)
    expect(postMessage).not.toHaveBeenCalled()
    await ingest.handleEvent({
      type: 'message',
      user: 'U-VISITOR',
      channel: 'D1',
      channel_type: 'im',
      ts: '1.1',
      text: 'hello'
    })
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'D1',
        text: expect.stringContaining(
          `<@U-INSTALLER>, who installed this app, can connect it from the app’s Home tab or here: <${connectUrl}|Connect AgentConnect>`
        )
      })
    )
    expect(JSON.stringify(publish.mock.calls[0])).toContain('<@U-INSTALLER> can sign in')
    await ingest.handleEvent({
      type: 'app_mention',
      user: 'U-VISITOR',
      channel: 'C1',
      ts: '2.1',
      text: '<@U-BOT> hello'
    })
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'C1', thread_ts: '2.1' }))
    await ingest.handleEvent({ type: 'message', user: 'U-VISITOR', channel: 'C1', ts: '3.1', text: 'chatter' })
    expect(postMessage).toHaveBeenCalledTimes(2)
    expect(d.onMessage).not.toHaveBeenCalled()
    await ingest.stop()
  })

  it('answers every DM and mention of an installation with no agent with how to reconnect, without forwarding chat', async () => {
    const postMessage = vi.fn(async (_body: unknown) => ({}))
    const web = { auth: { test: async () => ({ user_id: 'U-BOT', bot_id: 'B-BOT' }) }, chat: { postMessage } }
    const d = deps(web, {
      appHomeContext: () => ({
        webAppUrl: 'https://console.example.test',
        orgSlug: 'example-org',
        botId: 'bot-1',
        connected: false
      })
    })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    const dm = { type: 'message', user: 'U-VISITOR', channel: 'D1', channel_type: 'im', text: 'hello' }
    await ingest.handleEvent({ ...dm, ts: '1.1' })
    await ingest.handleEvent({ ...dm, ts: '1.2' })
    await ingest.handleEvent({ type: 'app_mention', user: 'U-VISITOR', channel: 'C1', ts: '2.1', text: '<@U-BOT> hi' })
    expect(postMessage).toHaveBeenCalledTimes(3)
    expect(postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel: 'C1',
        thread_ts: '2.1',
        text: expect.stringContaining(
          '<https://console.example.test/example-org/integrations?reconnect=bot-1|Reconnect it in AgentConnect>'
        )
      })
    )
    expect(d.onMessage).not.toHaveBeenCalled()
    await ingest.stop()
  })

  it('refreshes the complete paginated snapshot only when the bot itself joins', async () => {
    const conversations = vi.fn(async ({ cursor }: { cursor?: string }) =>
      cursor
        ? { channels: [{ id: 'C3' }], response_metadata: {} }
        : {
            channels: [
              { id: 'C1', name: 'deploys' },
              { id: 'D1', is_im: true },
              {
                id: 'C2',
                name: 'ops',
                is_private: true,
                properties: { record_channel: { record_type: 'agent_channel' } }
              },
              { id: 'C4', is_archived: true }
            ],
            response_metadata: { next_cursor: 'page-2' }
          }
    )
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) }, users: { conversations } }
    const onChannelsChanged = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onChannelsChanged })
    )
    await ingest.start()

    await ingest.handleEvent({ type: 'member_joined_channel', user: 'UOTHER', channel: 'C1' })
    expect(conversations).not.toHaveBeenCalled()

    await ingest.handleEvent({ type: 'member_joined_channel', user: 'UBOT', channel: 'C1' })
    expect(conversations).toHaveBeenCalledTimes(2)
    expect(onChannelsChanged).toHaveBeenCalledWith([
      { id: 'C1', name: 'deploys', isCodeSession: false, externalReason: null },
      { id: 'C2', name: 'ops', isPrivate: true, isCodeSession: true, externalReason: null },
      { id: 'C3', isCodeSession: false, externalReason: null }
    ])
  })

  // assistant-mode.md §5.3: the same snapshot marks a Slack Connect channel external.
  it('reports a Slack Connect channel external from the listing', async () => {
    const conversations = vi.fn(async () => ({
      channels: [{ id: 'C1', name: 'partners', is_ext_shared: true }, { id: 'C2' }]
    }))
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) }, users: { conversations } }
    const onChannelsChanged = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onChannelsChanged })
    )
    await ingest.start()

    await ingest.handleEvent({ type: 'member_joined_channel', user: 'UBOT', channel: 'C1' })

    expect(onChannelsChanged).toHaveBeenCalledWith([
      { id: 'C1', name: 'partners', isCodeSession: false, externalReason: 'externallyShared' },
      { id: 'C2', isCodeSession: false, externalReason: null }
    ])
  })

  // assistant-mode.md §5.3: another member's join goes to the owning daemon; the relay itself looks nobody up.
  it('forwards another member joining with the envelope share flag, and calls no Slack API for it', async () => {
    const info = vi.fn()
    const conversations = vi.fn()
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) }, users: { info, conversations } }
    const onMemberJoined = vi.fn()
    const d = deps(web, { onMemberJoined })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()

    await ingest.handleEvent({ type: 'member_joined_channel', user: 'UGUEST', channel: 'C1' }, 1000, 'Ev1', true)
    await ingest.handleEvent({ type: 'member_joined_channel', user: 'UOTHER', channel: 'C2' }, 2000, 'Ev2')

    expect(onMemberJoined.mock.calls.map(([joined]) => joined)).toEqual([
      { channelId: 'C1', userId: 'UGUEST', externallyShared: true, interactionId: 'Ev1' },
      { channelId: 'C2', userId: 'UOTHER', externallyShared: false, interactionId: 'Ev2' }
    ])
    expect(info).not.toHaveBeenCalled()
    expect(conversations).not.toHaveBeenCalled()
    expect(d.onMessage).not.toHaveBeenCalled()
  })

  // assistant-mode.md §5.13: the bot's own join also goes to the owning daemon, which may take a getting-to-know task.
  it('forwards the bot joining, with who added it, besides re-listing its channels', async () => {
    const conversations = vi.fn(async () => ({ channels: [{ id: 'C1', name: 'deploys' }] }))
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) }, users: { conversations } }
    const onBotJoined = vi.fn()
    const onMemberJoined = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onBotJoined, onMemberJoined })
    )
    await ingest.start()

    await ingest.handleEvent(
      { type: 'member_joined_channel', user: 'UBOT', channel: 'C1', inviter: 'UALICE' },
      1000,
      'Ev1'
    )
    await ingest.handleEvent({ type: 'member_joined_channel', user: 'UBOT', channel: 'C2' }, 2000, 'Ev2')

    expect(onBotJoined.mock.calls.map(([joined]) => joined)).toEqual([
      { channelId: 'C1', inviter: 'UALICE', interactionId: 'Ev1' },
      { channelId: 'C2', interactionId: 'Ev2' }
    ])
    expect(onMemberJoined).not.toHaveBeenCalled()
    expect(conversations).toHaveBeenCalled()
  })

  it('marks a message from a Slack Connect channel as externally shared', async () => {
    const web = {
      auth: { test: vi.fn(async () => ({ user_id: 'UBOT', bot_id: 'BBOT' })) },
      conversations: { info: async () => ({ channel: {} }) }
    }
    const d = deps(web)
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    const message = (ts: string) => ({ type: 'message', channel: 'C1', user: 'U1', text: 'hi', ts })

    await ingest.handleEvent(message('1730000000.000001'), undefined, undefined, true)
    await ingest.handleEvent(message('1730000000.000002'))

    const forwarded = (d.onMessage as ReturnType<typeof vi.fn>).mock.calls.map(([msg]) => msg.externallyShared)
    expect(forwarded).toEqual([true, undefined])
  })

  it('forwards consecutive code channel messages with one coordinate and the provider-owned recipient', async () => {
    const info = vi.fn(async () => ({
      channel: {
        properties: {
          record_channel: { record_type: 'agent_channel' },
          agent_session: { encoded_agent_bot_user_ids: ['UBOT'] }
        }
      }
    }))
    const d = deps({ auth: { test: async () => ({ user_id: 'UBOT' }) }, conversations: { info } })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    for (const ts of ['1.001', '1.002'])
      await ingest.handleEvent({ type: 'message', channel: 'C1', user: 'U1', text: 'Continue', ts })
    expect(d.onMessage).toHaveBeenCalledTimes(2)
    for (const [msg] of (d.onMessage as ReturnType<typeof vi.fn>).mock.calls)
      expect(msg).toMatchObject({ channel: 'C1', thread: 'C1', conversationBotId: 'UBOT', isDm: false })
    await ingest.handleEvent({
      type: 'message',
      channel: 'C1',
      user: 'U1',
      text: 'Question',
      ts: '1.003',
      thread_ts: '1.001'
    })
    expect(d.onMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ thread: 'C1', replyThread: '1.001' }),
      undefined
    )
    expect(info).toHaveBeenCalledOnce()
    await ingest.stop()
  })

  it('still forwards ordinary channel messages when discovery fails and bounds the API budget', async () => {
    const web = {
      auth: { test: async () => ({ user_id: 'UBOT' }) },
      conversations: {
        info: vi.fn(async () => {
          throw new Error('lookup unavailable')
        })
      }
    }
    const factory = vi.fn(() => web as never)
    const d = deps(web, { webClientFactory: factory })
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, d)
    await ingest.start()
    await ingest.handleEvent({
      type: 'message',
      channel: 'C1',
      thread_ts: '1.001',
      ts: '1.002',
      user: 'U1',
      text: 'Hello'
    })
    expect(factory).toHaveBeenCalledWith(
      'xoxb',
      expect.objectContaining({ timeout: 3000, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true })
    )
    expect(d.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'C1', thread: '1.001', text: 'Hello' }),
      undefined
    )
    await ingest.stop()
  })

  it.each(['channel_left', 'group_left'])('refreshes after the self-scoped %s event', async (type) => {
    const conversations = vi.fn(async () => ({ channels: [{ id: 'C1', name: 'remaining' }] }))
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) }, users: { conversations } }
    const onChannelsChanged = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onChannelsChanged })
    )
    await ingest.start()

    await ingest.handleEvent({ type, channel: 'CLEFT' })

    expect(onChannelsChanged).toHaveBeenCalledWith([
      { id: 'C1', name: 'remaining', isCodeSession: false, externalReason: null }
    ])
  })

  // The native Stop. Also not a chat event, and the event id is the receipt a Slack
  // redelivery reuses, so the daemon-side dedup id it mints is stable.
  it('forwards the agent-session stop with its conversation and the tapping user', async () => {
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) } }
    const onSessionStopped = vi.fn()
    const onMessage = vi.fn(async () => 'accepted' as const)
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onSessionStopped, onMessage })
    )
    await ingest.start()

    await ingest.handleEvent(
      { type: 'agent_session_stopped', channel: 'C1', thread_ts: '200.1', user: 'U-ALICE' },
      1_700_000_000_000,
      'Ev123'
    )

    expect(onSessionStopped).toHaveBeenCalledWith({
      channelId: 'C1',
      threadTs: '200.1',
      interactionId: 'Ev123',
      userId: 'U-ALICE'
    })
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('omits the actor when the stop names none and uses channel coordinates for code channel stops', async () => {
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) } }
    const onSessionStopped = vi.fn()
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, deps(web, { onSessionStopped }))
    await ingest.start()

    await ingest.handleEvent({ type: 'agent_session_stopped', channel: 'C1', thread_ts: '200.1' }, undefined, 'Ev124')
    await ingest.handleEvent({ type: 'agent_session_stopped', channel: 'C1' }, undefined, 'Ev125')

    expect(onSessionStopped).toHaveBeenCalledTimes(2)
    expect(onSessionStopped.mock.calls[0]![0]).not.toHaveProperty('userId')
    expect(onSessionStopped.mock.calls[1]![0]).toEqual({ channelId: 'C1', threadTs: 'C1', interactionId: 'Ev125' })
  })

  it.each(['channel_archive', 'group_archive'] as const)(
    'forwards %s as a stop and refreshes the channel list',
    async (type) => {
      const web = {
        auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) },
        users: { conversations: vi.fn(async () => ({ channels: [{ id: 'C2' }] })) }
      }
      const onSessionStopped = vi.fn()
      const onChannelsChanged = vi.fn()
      const ingest = new SlackHttpIngest(
        'bot',
        { botToken: 'xoxb', signingSecret: 's' },
        deps(web, { onSessionStopped, onChannelsChanged })
      )
      await ingest.start()

      await ingest.handleEvent({ type, channel: 'C1', user: 'U-ALICE' }, undefined, 'Ev126')

      expect(onSessionStopped).toHaveBeenCalledWith({
        channelId: 'C1',
        threadTs: 'C1',
        interactionId: 'Ev126',
        userId: 'U-ALICE',
        archived: true
      })
      expect(onChannelsChanged).toHaveBeenCalledWith([expect.objectContaining({ id: 'C2' })])
    }
  )

  // Subscribed so a future feature needs no manifest-refresh cycle, but nothing acts on them:
  // they fall through to the same drop every unrecognized event takes.
  it.each(['agent_session_title_changed', 'assistant_thread_context_changed'] as const)(
    'drops the inert %s subscription',
    async (type) => {
      const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) } }
      const onSessionStopped = vi.fn()
      const onMessage = vi.fn(async () => 'accepted' as const)
      const ingest = new SlackHttpIngest(
        'bot',
        { botToken: 'xoxb', signingSecret: 's' },
        deps(web, { onSessionStopped, onMessage })
      )
      await ingest.start()

      await ingest.handleEvent({ type, channel: 'C1', thread_ts: '200.1', user: 'U-ALICE' })

      expect(onSessionStopped).not.toHaveBeenCalled()
      expect(onMessage).not.toHaveBeenCalled()
    }
  )

  // Lifecycle events bypass chat filters but must identify a revoked bot grant.
  it.each([
    { type: 'app_uninstalled' },
    { type: 'tokens_revoked', tokens: { bot: ['UBOT'] } },
    { type: 'tokens_revoked', tokens: { bot: ['UOTHER', 'UBOT'], oauth: ['U-ALICE'] } }
  ])('reports $type upstream as a bot revocation', async (event) => {
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) } }
    const onBotRevoked = vi.fn()
    const onMessage = vi.fn(async () => 'accepted' as const)
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onBotRevoked, onMessage })
    )
    await ingest.start()

    // Preserve the envelope time so the CP can fence delayed revocations.
    await ingest.handleEvent(event, 1_700_000_000_000)

    expect(onBotRevoked).toHaveBeenCalledWith(event.type, { evidence: 'event', eventAtMs: 1_700_000_000_000 })
    expect(onMessage).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'personal tokens only', tokens: { oauth: ['U-ALICE'] } },
    { name: 'empty bot list', tokens: { oauth: ['U-ALICE'], bot: [] } },
    { name: 'another bot', tokens: { bot: ['UOTHER'] } },
    { name: 'missing tokens', tokens: undefined },
    { name: 'malformed bot list', tokens: { bot: 'UBOT' } },
    { name: 'unknown bot identity', tokens: { bot: ['UBOT', ''] }, botUserId: '' }
  ])('ignores token revocation for $name', async ({ tokens, botUserId = 'UBOT' }) => {
    const web = { auth: { test: vi.fn(async () => ({ user_id: botUserId })) } }
    const onBotRevoked = vi.fn()
    const onMessage = vi.fn(async () => 'accepted' as const)
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onBotRevoked, onMessage })
    )
    await ingest.start()

    await ingest.handleEvent({ type: 'tokens_revoked', tokens }, 1_700_000_000_000)

    expect(onBotRevoked).not.toHaveBeenCalled()
    expect(onMessage).not.toHaveBeenCalled()
  })

  // The backstop for a lost `app_uninstalled`: every assign, pod restart and periodic probe re-checks the token.
  const platformError = (code: string) => Object.assign(new Error(code), { data: { error: code } })

  it.each(['account_inactive', 'token_revoked'])(
    'reports a probe revocation with its code when auth.test says the credential is dead (%s)',
    async (code) => {
      const web = { auth: { test: vi.fn(async () => Promise.reject(platformError(code))) } }
      const onBotRevoked = vi.fn()
      const onCredentialCheck = vi.fn()
      const ingest = new SlackHttpIngest(
        'bot',
        { botToken: 'xoxb', signingSecret: 's' },
        deps(web, { onBotRevoked, onCredentialCheck })
      )

      await ingest.start()

      // No occurrence time: the CP fences a probe on the revision it probed.
      expect(onBotRevoked).toHaveBeenCalledWith('tokens_revoked', { evidence: 'probe', code })
      expect(onCredentialCheck).not.toHaveBeenCalled()
    }
  )

  // Slack also answers `invalid_auth` to a caller outside the app's IP allowlist, so it only marks the bot.
  it('reports invalid_auth as a rejected check, never a revocation', async () => {
    const web = { auth: { test: vi.fn(async () => Promise.reject(platformError('invalid_auth'))) } }
    const onBotRevoked = vi.fn()
    const onCredentialCheck = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onBotRevoked, onCredentialCheck })
    )

    await ingest.start()

    expect(onCredentialCheck).toHaveBeenCalledWith({ result: 'rejected', code: 'invalid_auth' })
    expect(onBotRevoked).not.toHaveBeenCalled()
  })

  it('reports a successful auth.test as an ok check', async () => {
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT', bot_id: 'BBOT' })) } }
    const onBotUserId = vi.fn()
    const onCredentialCheck = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onBotUserId, onCredentialCheck })
    )

    await ingest.start()

    expect(onBotUserId).toHaveBeenCalledWith('UBOT')
    expect(onCredentialCheck).toHaveBeenCalledWith({ result: 'ok' })
  })

  // A false positive here would revoke or mark a LIVE bot, so the match must stay narrow.
  it.each([
    ['ratelimited', platformError('ratelimited')],
    ['missing_scope', platformError('missing_scope')],
    ['internal_error', platformError('internal_error')],
    [
      'an HTTP 429',
      Object.assign(new Error('A rate limit was exceeded'), { code: 'slack_webapi_rate_limited_error', retryAfter: 30 })
    ],
    ['an HTTP 503', Object.assign(new Error('HTTP 503'), { code: 'slack_webapi_http_error', statusCode: 503 })],
    ['a network error', new Error('ECONNRESET')]
  ])('reports nothing for the auth.test failure %s', async (_label, err) => {
    const web = { auth: { test: vi.fn(async () => Promise.reject(err)) } }
    const onBotRevoked = vi.fn()
    const onCredentialCheck = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onBotRevoked, onCredentialCheck })
    )

    await ingest.start()

    expect(onBotRevoked).not.toHaveBeenCalled()
    expect(onCredentialCheck).not.toHaveBeenCalled()
  })

  it('re-runs the same classification on every probe, one at a time', async () => {
    let answer: () => Promise<unknown> = async () => ({ user_id: 'UBOT' })
    const web = { auth: { test: vi.fn(() => answer()) } }
    const onCredentialCheck = vi.fn()
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      deps(web, { onCredentialCheck })
    )

    await ingest.probeCredential() // before start there is no client to probe with
    expect(web.auth.test).not.toHaveBeenCalled()

    await ingest.start()
    answer = async () => Promise.reject(platformError('invalid_auth'))
    await ingest.probeCredential()
    expect(onCredentialCheck.mock.calls).toEqual([[{ result: 'ok' }], [{ result: 'rejected', code: 'invalid_auth' }]])

    // A probe still in flight absorbs an overlapping one instead of doubling the call.
    let settle!: () => void
    answer = () => new Promise((resolve) => (settle = () => resolve({ user_id: 'UBOT' })))
    const first = ingest.probeCredential()
    await ingest.probeCredential()
    settle()
    await first
    expect(web.auth.test).toHaveBeenCalledTimes(3)
    expect(onCredentialCheck).toHaveBeenLastCalledWith({ result: 'ok' })
  })

  it('reports a revocation with no occurrence time when the envelope omitted event_time', async () => {
    const web = { auth: { test: vi.fn(async () => ({ user_id: 'UBOT' })) } }
    const onBotRevoked = vi.fn()
    const ingest = new SlackHttpIngest('bot', { botToken: 'xoxb', signingSecret: 's' }, deps(web, { onBotRevoked }))
    await ingest.start()

    await ingest.handleEvent({ type: 'app_uninstalled' })

    // Fail-open at the CP (an uninstall must eventually take effect), so the
    // relay reports it rather than withholding an unfenced revocation.
    expect(onBotRevoked).toHaveBeenCalledWith('app_uninstalled', { evidence: 'event' })
  })
})

// Mirrors the daemon's slack/normalize.ts: a group DM is classified but never
// treated as addressed, so it stays mention-gated like a channel.
describe('normalizeSlackMessage conversation kinds', () => {
  const event = (channel: string, channelType?: string) => ({
    type: 'message',
    channel,
    ...(channelType ? { channel_type: channelType } : {}),
    ts: '1.1',
    user: 'U1',
    text: 'hi <@BOTA>'
  })

  it('flags a group DM without marking it a DM', () => {
    const m = normalizeSlackMessage(event('G1', 'mpim'))
    expect(m).toMatchObject({ isDm: false, isGroupDm: true })
  })

  it('marks a DM and leaves the group-DM flag unset', () => {
    expect(normalizeSlackMessage(event('D1', 'im'))).toMatchObject({ isDm: true })
    expect(normalizeSlackMessage(event('D1', 'im'))?.isGroupDm).toBeUndefined()
  })

  it('leaves both unset when the payload omits channel_type (app_mention)', () => {
    const m = normalizeSlackMessage(event('G1'))
    expect(m?.isDm).toBe(false)
    expect(m?.isGroupDm).toBeUndefined()
  })
})

describe('SlackHttpIngest message events', () => {
  it('drops self and Slack system messages while forwarding peer app text', async () => {
    const onMessage = vi.fn<SlackHttpIngestDeps['onMessage']>(async () => 'accepted')
    const botIds = [undefined, 'BSELF']
    const web = {
      auth: { test: vi.fn(async () => ({ user_id: 'UBOT', bot_id: botIds.shift() })) },
      conversations: { info: async () => ({ channel: {} }) }
    }
    const ingest = new SlackHttpIngest(
      'bot',
      { botToken: 'xoxb', signingSecret: 's' },
      {
        onMessage,
        onBotUserId: vi.fn(),
        onChannelsChanged: vi.fn(),
        agents: () => [],
        currentOwner: () => undefined,
        onSetChannelAgent: vi.fn(),
        onSelectThreadAgent: vi.fn(),
        onSessionAction: vi.fn(),
        onSessionShortcut: vi.fn(() => false),
        onSessionStopped: vi.fn(),
        webClientFactory: () => web as never,
        log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
      }
    )
    await ingest.start()

    const botEvent = { type: 'message', subtype: 'bot_message', channel: 'C1' }
    await ingest.handleEvent({
      type: 'message',
      channel: 'D1',
      channel_type: 'im',
      ts: '99.7',
      user: 'USLACK',
      text: '<@U1> added you to <#C1>.'
    })
    await ingest.handleEvent({ ...botEvent, ts: '99.8', bot_id: 'BPEER', text: 'identity unresolved' })
    await ingest.handleEvent({ type: 'app_mention', channel: 'C1', ts: '99.9', user: 'U1', text: '<@UBOT> hi' })
    await ingest.start()
    await ingest.handleEvent({ ...botEvent, ts: '100.0', bot_id: 'BSELF', text: 'self echo' })
    await ingest.handleEvent({
      ...botEvent,
      ts: '100.1',
      bot_id: 'BCHANGELOGUE',
      bot_profile: { app_id: 'ACHANGELOGUE' },
      text: '<@UBOT>',
      attachments: [
        {
          author_name: 'paradigmxyz/reth on GitHub',
          author_link: 'https://example.test/reth',
          title: 'reth v2.4.0',
          title_link: 'https://example.test/reth/releases/v2.4.0',
          text: 'Performance improvements',
          footer: 'Added by changelogue',
          actions: [
            { type: 'button', text: 'Acknowledge' },
            { type: 'button', text: 'Resolve' }
          ]
        }
      ]
    })

    expect(onMessage).toHaveBeenCalledTimes(2)
    const [message] = onMessage.mock.calls[1]!
    expect(message.text).toContain('<@UBOT>')
    expect(message.text).toContain('<https://example.test/reth|paradigmxyz/reth on GitHub>')
    expect(message.text).toContain('Performance improvements')
    expect(message.text).not.toContain('Acknowledge')
    expect(message.sender).toEqual({
      id: 'BCHANGELOGUE',
      isBot: true,
      appId: 'ACHANGELOGUE',
      authoredBy: 'integration'
    })
  })
})

describe('verifySlackSignature', () => {
  const secret = 'slack-signing-secret'
  const now = 1_720_000_000_000
  const ts = String(Math.floor(now / 1000))
  const sign = (rawBody: string, tstamp = ts, sec = secret) =>
    `v0=${createHmac('sha256', sec).update(`v0:${tstamp}:${rawBody}`).digest('hex')}`

  it('accepts a correct v0 signature over `v0:${timestamp}:${rawBody}`', () => {
    const raw = Buffer.from(JSON.stringify({ type: 'event_callback', event_id: 'Ev1' }))
    expect(verifySlackSignature(secret, ts, raw, sign(raw.toString('utf8')), now)).toBe(true)
  })

  it('rejects a wrong secret, a malformed header, a stale timestamp, and a missing timestamp', () => {
    const raw = Buffer.from('payload=x')
    expect(verifySlackSignature(secret, ts, raw, sign(raw.toString('utf8'), ts, 'other'), now)).toBe(false)
    expect(verifySlackSignature(secret, ts, raw, 'nope', now)).toBe(false)
    // 6 minutes of skew is outside the 5-minute replay window.
    expect(verifySlackSignature(secret, ts, raw, sign(raw.toString('utf8')), now + 6 * 60 * 1000)).toBe(false)
    expect(verifySlackSignature(secret, undefined, raw, sign(raw.toString('utf8')), now)).toBe(false)
  })
})
