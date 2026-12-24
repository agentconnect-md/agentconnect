import { messageOrderingFor } from '../src/platforms/message-ordering.js'
import { describe, it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SLACK_STATUS_ACTION,
  decodeSharedSlackStatusTarget,
  decodeSlackStatusOverflowValue,
  type RdMsgIm,
  type RdMsgPlatformAction
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { CHAT_LINK_HINT } from '../src/agents/chat-actions.js'
import { LocalStore, sessionKey, transcriptChannelKey } from '../src/store/local-store.js'
import { statePath } from '../src/paths.js'
import { elicitOptionToken } from '../src/slack/render.js'
import { slackApprovalCards } from '../src/platforms/slack/approval-card.js'
import { slackElicitCards } from '../src/platforms/slack/elicit-card.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { WAIT } from './wait-support.js'

const AGENT_IDENTITY = {
  displayName: 'Review Bot',
  iconUrl: 'https://console.example.test/icons/bot-a'
}
const STATUS_BAR_POST_OPTIONS = {
  username: AGENT_IDENTITY.displayName,
  icon_url: AGENT_IDENTITY.iconUrl,
  chrome: true,
  chromeOwnerAgentId: 'bot-a'
}
const TRANSPORT_SCOPE = `slack:${createHash('sha256').update('slack\0p').digest('hex').slice(0, 24)}`
const SESSION_KEY = sessionKey('slack', 'C1', 'T1', 'bot-a', TRANSPORT_SCOPE)
const SHARED_TRANSPORT_SCOPE = `slack:${createHash('sha256').update('slack\0b').digest('hex').slice(0, 24)}`
const SHARED_SESSION_KEY = sessionKey('slack', 'C1', 'T1', 'bot-a', SHARED_TRANSPORT_SCOPE)
const LOOP_SCOPE = `slack:C1:dm:${TRANSPORT_SCOPE}`

function hasPending(daemon: Daemon, acpSessionId: string): boolean {
  return [...(daemon as any).pending.values()].some(
    (pending: any) => pending.plan.agentId === 'bot-a' && pending.acpSessionId === acpSessionId
  )
}

function scaffold(identity?: { displayName?: string; iconUrl?: string }): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-cmd-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', 'bot-a')
  mkdirSync(adir, { recursive: true })
  // No integrations at boot → start() opens no real Slack socket; we attach a
  // routable DM rule + a fake connection by hand afterwards.
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: 'bot-a',
      name: 'bot-a',
      ...(identity?.displayName ? { displayName: identity.displayName } : {}),
      ...(identity?.iconUrl ? { iconUrl: identity.iconUrl } : {}),
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [],
      output: { mode: 'medium' }
    })
  )
  return root
}

/** A fake ACP host whose first prompt blocks until release() is called. */
function blockingHost() {
  let release!: () => void
  const firstBlocked = new Promise<void>((r) => {
    release = r
  })
  let calls = 0
  const prompts: string[] = []
  const host = {
    start: vi.fn(async () => {}),
    newSession: vi.fn(async () => 'acp-1'),
    prompt: vi.fn(async (_sid: string, blocks: { text?: string }[]) => {
      prompts.push(blocks.map((b) => b.text).join('|'))
      if (++calls === 1) await firstBlocked
      return 'end_turn'
    }),
    cancel: vi.fn(async () => {}),
    stop: vi.fn(async () => {})
  }
  return { host, prompts, release: () => release() }
}

/** A host whose turns simply finish — for the cases that need a settled session row. */
function idleHost() {
  return {
    start: vi.fn(async () => {}),
    newSession: vi.fn(async () => 'acp-1'),
    prompt: vi.fn(async () => 'end_turn'),
    cancel: vi.fn(async () => {}),
    stop: vi.fn(async () => {})
  }
}

function relayRoutingDaemon(): Daemon {
  const daemon = new Daemon()
  ;(daemon as any).store = { isShared: false }
  ;(daemon as any).recordChannelInbound = vi.fn()
  return daemon
}

/** Make bot-a routable for DMs + explicit @mention and wire a fake reply connection. */
function makeRoutable(daemon: Daemon) {
  const a = (daemon as any).agents.get('bot-a')
  a.integrations = [
    {
      id: 'int-a',
      platform: 'slack',
      core: { bindRules: [{ match: { kind: 'mention' } }, { match: { kind: 'dm' } }] },
      config: { botToken: 'b', appToken: 'p', botUserId: 'UBOTA' }
    }
  ]
  const conn = {
    workspaceId: vi.fn(() => 'T1'),
    setStatus: vi.fn(async () => {}),
    postMessage: vi.fn<(channel: string, text: string, threadTs?: string, options?: unknown) => Promise<void>>(
      async () => {}
    ),
    getChannelInfo: vi.fn(async (id: string) => ({ id })),
    getUserProfile: vi.fn(async (id: string) => ({ id }))
  }
  ;(daemon as any).connByIntegration.set('int-a', conn)
  return conn
}

/** Every command reply is chrome-marked, so thread backfill skips it. */
const CHROME_REPLY = { chrome: true }

const dm = (ts: string, text: string) => ({
  msgId: `slack:C1:${ts}`,
  traceId: ts,
  source: 'user' as const,
  platform: 'slack' as const,
  channel: 'C1',
  thread: 'T1',
  transportScope: TRANSPORT_SCOPE,
  sender: { id: 'U1', isBot: false },
  text,
  mentionedBots: [] as string[],
  isDm: true,
  trigger: 'dm' as const
})

describe('Daemon in-conversation commands', () => {
  it('!resume explicitly resets a durable loop guard; anonymous events cannot reset it', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const scope = LOOP_SCOPE
    await (daemon as any).store.tripLoopGuard(scope, 1, 'test_loop')

    await (daemon as any).onInboundOutcome({ ...dm('100', '!resume'), sender: { id: 'unknown', isBot: false } })
    expect(await (daemon as any).store.isLoopGuardOpen(scope)).toBe(true)
    expect(conn.postMessage).not.toHaveBeenCalled()

    await (daemon as any).onInboundOutcome(dm('200', '!resume'))
    expect(await (daemon as any).store.isLoopGuardOpen(scope)).toBe(false)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Resumed'), 'T1', CHROME_REPLY)
    expect(blocked.prompts).toHaveLength(0) // the control command never becomes a prompt
    await daemon.stop()
  })

  it('lets an authorized human recover a top-level loop latch from its ownerless warning thread', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const integration = (daemon as any).agents.get('bot-a').integrations[0]
    integration.core.bindRules = [{ match: { kind: 'mention' } }]
    const scope = 'slack:C-top:top-level'
    await (daemon as any).store.tripLoopGuard(scope, 1, 'automatic_turn_burst')
    expect(await (daemon as any).store.listSessions()).toHaveLength(0)

    const resume = (senderId: string) => ({
      msgId: `slack:C-top:resume-${senderId}`,
      traceId: `resume-${senderId}`,
      source: 'user' as const,
      platform: 'slack' as const,
      channel: 'C-top',
      // The rejected ninth top-level event posted its warning under this root,
      // but that event never created a session/thread owner.
      thread: '9',
      sender: { id: senderId, isBot: false },
      text: '!resume',
      mentionedBots: [] as string[],
      isDm: false,
      trigger: 'mention' as const
    })

    await (daemon as any).onInboundOutcome(resume('U1'))
    expect(await (daemon as any).store.isLoopGuardOpen(scope)).toBe(false)
    expect(conn.postMessage).toHaveBeenCalledWith('C-top', expect.stringContaining('Resumed'), '9', CHROME_REPLY)
    expect(blocked.prompts).toHaveLength(0)
    await daemon.stop()
  })

  it('shared-bot rd/msg(im) only lets a human reset the loop guard', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const scope = LOOP_SCOPE
    await (daemon as any).store.tripLoopGuard(scope, 1, 'test_loop')

    const relayResume = (msgId: string, sender: { id: string; isBot: boolean }): RdMsgIm => ({
      source: 'im',
      agentId: 'bot-a',
      sessionKey: scope,
      msgId,
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'C1',
      payload: { ...dm(msgId, '!resume'), sender }
    })

    // A bot-authored event cannot issue control commands.
    expect(await (daemon as any).handleRelayMsg(relayResume('relay-bot', { id: 'U1', isBot: true }), () => {})).toEqual(
      {
        msgId: 'relay-bot',
        accepted: false,
        reason: 'unauthorized',
        routeAdmission: 'rejected',
        recoverable: false
      }
    )
    expect(await (daemon as any).store.isLoopGuardOpen(scope)).toBe(true)

    expect(
      await (daemon as any).handleRelayMsg(relayResume('relay-human', { id: 'U1', isBot: false }), () => {})
    ).toEqual({
      msgId: 'relay-human',
      accepted: true,
      routeAdmission: 'admitted'
    })
    expect(await (daemon as any).store.isLoopGuardOpen(scope)).toBe(false)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Resumed'), 'T1', CHROME_REPLY)
    expect(blocked.prompts).toHaveLength(0)
    await daemon.stop()
  })

  it('passes shared-bot rd/msg(im) through Slack name resolution before dispatch', async () => {
    const daemon = relayRoutingDaemon()
    const conn = {}
    const noteMessage = vi.fn()
    const dispatch = vi.fn(async () => {})
    ;(daemon as any).agents.set('bot-a', {})
    ;(daemon as any).connByIntegration.set('int-a', conn)
    ;(daemon as any).nameResolver = { noteMessage }
    ;(daemon as any).commands.isSessionMuted = () => false
    ;(daemon as any).dispatch = dispatch
    const payload = dm('relay-names', 'hello')
    const msg: RdMsgIm = {
      source: 'im',
      agentId: 'bot-a',
      sessionKey: 'slack:C1:dm',
      msgId: 'relay-names',
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'C1',
      payload
    }

    // The shared path acks on dispatch, before durability, so it carries no strict verdict.
    expect(await (daemon as any).handleRelayMsg(msg, () => {})).toEqual({ msgId: 'relay-names', accepted: true })
    expect(noteMessage).toHaveBeenCalledWith(conn, expect.objectContaining(payload))
    expect(dispatch).toHaveBeenCalledWith('bot-a', expect.objectContaining(payload), 'int-a')
  })

  it('stamps trigger=mention on relay im when the message mentions the integration bot', async () => {
    // The daemon reconstructs the activation cause from the integration's bot identity.
    const daemon = relayRoutingDaemon()
    const dispatch = vi.fn(async () => {})
    ;(daemon as any).agents.set('bot-a', {})
    ;(daemon as any).connByIntegration.set('int-a', { botUserId: 'U-SELF' })
    ;(daemon as any).commands.isSessionMuted = () => false
    ;(daemon as any).dispatch = dispatch
    const { trigger: _t, ...bare } = dm('relay-mention', '<@U-SELF> hello')
    const msg: RdMsgIm = {
      source: 'im',
      agentId: 'bot-a',
      sessionKey: 'slack:C1:dm',
      msgId: 'relay-mention',
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'C1',
      payload: { ...bare, mentionedBots: ['U-OTHER', 'U-SELF'] } as any
    }
    expect(await (daemon as any).handleRelayMsg(msg, () => {})).toEqual({ msgId: 'relay-mention', accepted: true })
    expect(dispatch).toHaveBeenCalledWith('bot-a', expect.objectContaining({ trigger: 'mention' }), 'int-a')
  })

  it('leaves trigger unset on relay im when the mention list does not name this bot', async () => {
    const daemon = relayRoutingDaemon()
    const dispatch = vi.fn(async () => {})
    ;(daemon as any).agents.set('bot-a', {})
    ;(daemon as any).connByIntegration.set('int-a', { botUserId: 'U-SELF' })
    ;(daemon as any).commands.isSessionMuted = () => false
    ;(daemon as any).dispatch = dispatch
    const { trigger: _t, ...bare } = dm('relay-no-mention', 'hello')
    const msg: RdMsgIm = {
      source: 'im',
      agentId: 'bot-a',
      sessionKey: 'slack:C1:dm',
      msgId: 'relay-no-mention',
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'C1',
      payload: { ...bare, mentionedBots: ['U-OTHER'] } as any
    }
    await (daemon as any).handleRelayMsg(msg, () => {})
    expect(dispatch).toHaveBeenCalledWith('bot-a', expect.not.objectContaining({ trigger: expect.anything() }), 'int-a')
  })

  it('an explicit mention un-mutes a !stop-muted relay session; anything else stays dropped', async () => {
    // A reconstructed mention must wake a stopped relay session.
    const daemon = relayRoutingDaemon()
    const dispatch = vi.fn(async () => {})
    const setSessionMuted = vi.fn()
    ;(daemon as any).agents.set('bot-a', {})
    ;(daemon as any).connByIntegration.set('int-a', { botUserId: 'U-SELF' })
    ;(daemon as any).commands.isSessionMuted = () => true
    ;(daemon as any).commands.setSessionMuted = setSessionMuted
    ;(daemon as any).dispatch = dispatch
    const frame = (msgId: string, mentionedBots: string[]): RdMsgIm => {
      const { trigger: _t, ...bare } = dm(msgId, 'wake up')
      return {
        source: 'im',
        agentId: 'bot-a',
        sessionKey: 'slack:C1:dm',
        msgId,
        botId: '11111111-1111-4111-8111-111111111111',
        integrationId: 'int-a',
        chatId: 'C1',
        payload: { ...bare, mentionedBots } as any
      }
    }
    await (daemon as any).handleRelayMsg(frame('muted-plain', []), () => {})
    expect(dispatch).not.toHaveBeenCalled()
    await (daemon as any).handleRelayMsg(frame('muted-mention', ['U-SELF']), () => {})
    expect(setSessionMuted).toHaveBeenCalledWith(expect.any(String), false)
    expect(dispatch).toHaveBeenCalledWith('bot-a', expect.objectContaining({ trigger: 'mention' }), 'int-a')
  })

  it('dedups shared-bot retries per bot while dispatching the same Slack message for two bots', async () => {
    const daemon = relayRoutingDaemon()
    const dispatch = vi.fn(async () => {})
    ;(daemon as any).agents.set('bot-a', {})
    ;(daemon as any).agents.set('bot-b', {})
    ;(daemon as any).commands.isSessionMuted = () => false
    ;(daemon as any).dispatch = dispatch
    const frame = (agentId: string, botId: string, integrationId: string): RdMsgIm => ({
      source: 'im',
      agentId,
      sessionKey: 'C1/1700000000.000100',
      msgId: 'slack:C1:1700000000.000100',
      botId,
      integrationId,
      chatId: 'C1',
      payload: dm('1700000000.000100', 'hello both bots')
    })
    const botA = frame('bot-a', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    const botB = frame('bot-b', '22222222-2222-4222-8222-222222222222', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')

    expect(await (daemon as any).handleRelayMsg(botA, () => {})).toEqual({
      msgId: botA.msgId,
      accepted: true
    })
    expect(await (daemon as any).handleRelayMsg(botA, () => {})).toEqual({
      msgId: botA.msgId,
      accepted: true
    })
    expect(await (daemon as any).handleRelayMsg(botB, () => {})).toEqual({
      msgId: botB.msgId,
      accepted: true
    })

    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(dispatch).toHaveBeenNthCalledWith(1, 'bot-a', expect.objectContaining(botA.payload), botA.integrationId)
    expect(dispatch).toHaveBeenNthCalledWith(2, 'bot-b', expect.objectContaining(botB.payload), botB.integrationId)
  })

  it('discovers an unroutable gated Feishu callback before the last-hop gate drops it', async () => {
    const daemon = relayRoutingDaemon()
    const discover = vi.fn()
    const notice = vi.fn()
    const dispatch = vi.fn(async () => {})
    ;(daemon as any).agents.set('bot-a', {})
    ;(daemon as any).discoverConversations = discover
    ;(daemon as any).gatedAdmission = () => false
    ;(daemon as any).maybeGatedNotice = notice
    ;(daemon as any).dispatch = dispatch
    const payload = {
      ...dm('relay-feishu-gated', '@Agent hello'),
      platform: 'feishu' as const,
      channel: 'oc_1',
      thread: 'om_1',
      mentionedBots: ['ou_bot'],
      isDm: false
    }
    const msg: RdMsgIm = {
      source: 'im',
      agentId: 'bot-a',
      sessionKey: 'oc_1/om_1',
      msgId: 'relay-feishu-gated',
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'oc_1',
      payload
    }

    // Consumed as always (`accepted`); the strict verdict names the gate, and a resend cannot change it.
    expect(await (daemon as any).handleRelayMsg(msg, () => {})).toEqual({
      msgId: 'relay-feishu-gated',
      accepted: true,
      reason: 'off',
      routeAdmission: 'rejected',
      recoverable: false
    })
    expect(discover).toHaveBeenCalledWith(expect.objectContaining(payload), ['int-a'])
    expect(notice).toHaveBeenCalledWith(expect.objectContaining(payload), ['int-a'])
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('shared-bot rd/msg(im) honors a !stop thread mute: implicit traffic drops, an @mention un-mutes', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    makeRoutable(daemon)
    // The session the HTTP bot's inbound keys to (sessionKey(platform, channel, thread, agent)).
    const muteKey = SESSION_KEY
    await (daemon as any).store.setSessionMuted(muteKey, true)

    const relayIm = (msgId: string, text: string, trigger: 'dm' | 'mention'): RdMsgIm => ({
      source: 'im',
      agentId: 'bot-a',
      sessionKey: muteKey,
      msgId,
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'C1',
      payload: { ...dm(msgId, text), trigger }
    })

    // Implicit thread traffic while muted: accepted (consumed) but the agent is NOT woken; strictly a `muted` gate.
    expect(await (daemon as any).handleRelayMsg(relayIm('m-implicit', 'still there?', 'dm'), () => {})).toEqual({
      msgId: 'm-implicit',
      accepted: true,
      reason: 'muted',
      routeAdmission: 'rejected',
      recoverable: false
    })
    expect(blocked.prompts).toHaveLength(0)
    expect(await (daemon as any).store.isSessionMuted(muteKey)).toBe(true)

    // An explicit @mention clears the mute and dispatches — on the shared path, so without a strict verdict.
    expect(await (daemon as any).handleRelayMsg(relayIm('m-mention', 'hey again', 'mention'), () => {})).toEqual({
      msgId: 'm-mention',
      accepted: true
    })
    await vi.waitFor(() => expect(blocked.prompts).toHaveLength(1), WAIT)
    expect(await (daemon as any).store.isSessionMuted(muteKey)).toBe(false)
    blocked.release()
    await daemon.stop()
  })

  it('!queue buffers a message and dispatches it once the turn goes idle', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)

    // first message starts a turn whose prompt blocks
    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    // queue a follow-up while the turn is in flight
    await (daemon as any).onInboundOutcome(dm('200', '!queue do it'))
    await vi.waitFor(() => expect((daemon as any).serialQueue.get(SESSION_KEY)).toHaveLength(1), WAIT)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Queued'), 'T1', CHROME_REPLY)
    expect(blocked.prompts).toHaveLength(1) // the 2nd message is queued, not dispatched yet
    expect(blocked.prompts[0]).toContain('hello') // (prefixed by the injected memory block)

    // let the first turn finish → the queued message is released
    blocked.release()
    await turn
    await vi.waitFor(() => expect(blocked.prompts.length).toBe(2), WAIT)
    expect(blocked.prompts[1]).toContain('do it')
    await vi.waitFor(() => expect((daemon as any).serialQueue.has(SESSION_KEY)).toBe(false), WAIT)

    await daemon.stop()
  })

  it('!queue runs immediately when the agent is idle', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    makeRoutable(daemon)

    // no in-flight turn for this thread → dispatch right away
    await (daemon as any).onInboundOutcome(dm('100', '!queue start now'))
    await vi.waitFor(() => expect(blocked.prompts.length).toBe(1), WAIT)
    expect(blocked.prompts[0]).toContain('start now')
    expect((daemon as any).serialQueue.size).toBe(0)

    blocked.release()
    await daemon.stop()
  })

  it('!queue rejects once the per-session cap (10) is reached', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    for (let i = 0; i < 10; i++) await (daemon as any).onInboundOutcome(dm(`${200 + i}`, `!queue m${i}`))
    await vi.waitFor(() => expect((daemon as any).serialQueue.get(SESSION_KEY)).toHaveLength(10), WAIT)
    await (daemon as any).onInboundOutcome(dm('999', '!queue overflow')) // 11th → rejected
    await vi.waitFor(() => expect((daemon as any).serialQueue.get(SESSION_KEY)).toHaveLength(10), WAIT)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('full'), 'T1', CHROME_REPLY)

    blocked.release()
    await turn
    await daemon.stop()
  })

  // channel-session-mode.md §7.2. The failure this pins is subtle and silent: the replay
  // cursor lives in the PLATFORM's id space, so a wall-clock stamp is an id Slack never
  // issued — the replay path discards such a cursor and catches up from scratch, which
  // restores exactly what the clear removed. The command then reports success and does
  // nothing, on the one platform `!` exists for.
  it('!new clears the thread session with a cursor Slack can actually order', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => idleHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store

    await (daemon as any).dispatch('bot-a', dm('100.100', 'the old thing'), 'int-a')
    await vi.waitFor(async () => expect(await store.getSession(SESSION_KEY)).toBeDefined(), WAIT)

    await (daemon as any).onInboundOutcome(dm('100.500', '!new'))
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Cleared'), 'T1', CHROME_REPLY)

    const row = await store.getSession(SESSION_KEY)
    // Identity kept, runtime detached — and the cursor is a Slack ts, not a wall clock.
    expect(row?.acpSessionId).toBeNull()
    expect(row?.lastDeliveredTs).toBe('100.500')
    expect(messageOrderingFor('slack')?.coordinate(row!.lastDeliveredTs!)).not.toBeNull()
    await daemon.stop()
  })

  it('!new after a leading mention of the bot clears the session on relay and direct ingress', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => idleHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store
    const channel = (ts: string, text: string, mentionedBots: string[]) => ({
      ...dm(ts, text),
      isDm: false,
      trigger: undefined,
      mentionedBots
    })
    const relay = (ts: string, text: string, mentionedBots: string[]): RdMsgIm => ({
      source: 'im',
      agentId: 'bot-a',
      sessionKey: 'slack:C1:T1',
      msgId: `slack:C1:${ts}`,
      botId: '11111111-1111-4111-8111-111111111111',
      integrationId: 'int-a',
      chatId: 'C1',
      payload: channel(ts, text, mentionedBots) as any
    })
    const prime = async (ts: string) => {
      await (daemon as any).dispatch('bot-a', dm(ts, 'the old thing'), 'int-a')
      await vi.waitFor(async () => expect((await store.getSession(SESSION_KEY))?.acpSessionId).toBeTruthy(), WAIT)
      conn.postMessage.mockClear()
    }
    const cleared = () => conn.postMessage.mock.calls.some((call) => String(call[1]).includes('Cleared'))

    await prime('100.100')
    await (daemon as any).handleRelayMsg(relay('100.200', '<@UBOTA> !new', ['UBOTA']), () => {})
    expect(cleared()).toBe(true)
    expect((await store.getSession(SESSION_KEY))?.acpSessionId).toBeNull()

    // A person posting through an app carries Slack's attribution after the command.
    await prime('100.300')
    await (daemon as any).handleRelayMsg(
      relay('100.400', '<@UBOTA> !new\n\n*Sent using* <@U0000000009>', ['UBOTA', 'U0000000009']),
      () => {}
    )
    expect(cleared()).toBe(true)

    await prime('100.500')
    await (daemon as any).onInboundOutcome(channel('100.600', '<@UBOTA> !new', ['UBOTA']))
    expect(cleared()).toBe(true)
    await daemon.stop()
  })

  it('a leading mention of someone else does not make !new a command for this bot', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => idleHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store
    await (daemon as any).dispatch('bot-a', dm('100.100', 'the old thing'), 'int-a')
    await vi.waitFor(async () => expect((await store.getSession(SESSION_KEY))?.acpSessionId).toBeTruthy(), WAIT)
    conn.postMessage.mockClear()

    await (daemon as any).onInboundOutcome({
      ...dm('100.200', '<@U0000000002> !new'),
      isDm: false,
      trigger: undefined,
      mentionedBots: ['U0000000002']
    })
    expect(conn.postMessage.mock.calls.some((call) => String(call[1]).includes('Cleared'))).toBe(false)
    expect((await store.getSession(SESSION_KEY))?.acpSessionId).toBeTruthy()
    await daemon.stop()
  })

  it('!stop cancels the in-flight turn', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    await (daemon as any).onInboundOutcome(dm('200', '!stop'))
    expect(blocked.host.cancel).toHaveBeenCalledWith('acp-1')
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Stopped'), 'T1', CHROME_REPLY)

    blocked.release()
    await turn
    await daemon.stop()
  })

  it('!stop only interrupts where the platform keeps no latch, and a leftover latch drops nothing', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    ;(daemon as any).commandChrome.stopLatchesMute = () => false

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)
    await (daemon as any).onInboundOutcome(dm('200', '!stop'))
    expect(blocked.host.cancel).toHaveBeenCalledWith('acp-1')
    expect(await (daemon as any).commands.isSessionMuted(SESSION_KEY)).toBe(false)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('nothing is muted'), 'T1', CHROME_REPLY)
    blocked.release()
    await turn

    // A latch written before the platform stopped latching must not swallow the next message.
    await (daemon as any).store.setSessionMuted(SESSION_KEY, true)
    await (daemon as any).onInboundOutcome(dm('300', 'still there?'))
    await vi.waitFor(() => expect(blocked.prompts.some((p) => p.includes('still there?'))).toBe(true), WAIT)
    await daemon.stop()
  })

  it('!stop latches mute for a cold head before its session row exists', async () => {
    let releaseSession!: () => void
    const sessionBlocked = new Promise<void>((resolve) => (releaseSession = resolve))
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => {
        await sessionBlocked
        return 'acp-cold-stop'
      }),
      hasSession: vi.fn(() => true),
      prompt: vi.fn(async () => 'end_turn'),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const root = scaffold()
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root, hostFactory: () => host as any })
    await daemon.start()
    makeRoutable(daemon)
    const key = SESSION_KEY

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'cold'), 'int-a')
    await vi.waitFor(() => expect(host.newSession).toHaveBeenCalled(), WAIT)
    expect(await (daemon as any).store.getSession(key)).toBeUndefined()
    await (daemon as any).onInboundOutcome(dm('200', '!stop'))
    expect(await (daemon as any).commands.isSessionMuted(key)).toBe(true)
    // The mute already exists outside the sessions table, so a daemon restart at
    // this exact cold point cannot forget the stop.
    const reopened = await LocalStore.open(statePath(root))
    expect(await reopened.getSession(key)).toBeUndefined()
    expect(await reopened.isSessionMuted(key)).toBe(true)
    await reopened.close()

    releaseSession()
    await expect(turn).resolves.toBeNull()
    expect(await (daemon as any).store.isSessionMuted(key)).toBe(true)
    await (daemon as any).onInboundOutcome(dm('300', 'must remain muted'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(host.prompt).not.toHaveBeenCalled()
    await daemon.stop()
  })

  it('!stop targets an exact cold thread instead of the channel latest session', async () => {
    let releaseSession!: () => void
    const sessionBlocked = new Promise<void>((resolve) => (releaseSession = resolve))
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => {
        await sessionBlocked
        return 'acp-cold-t2'
      }),
      hasSession: vi.fn(() => true),
      prompt: vi.fn(async () => 'end_turn'),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const oldKey = SESSION_KEY
    const coldKey = sessionKey('slack', 'C1', 'T2', 'bot-a', TRANSPORT_SCOPE)
    await (daemon as any).store.upsertSession({
      key: oldKey,
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C1',
      thread: 'T1',
      transportScope: TRANSPORT_SCOPE,
      acpSessionId: 'acp-old',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: Date.now()
    })

    const cold = { ...dm('100', 'cold T2'), thread: 'T2' }
    const turn = (daemon as any).dispatch('bot-a', cold, 'int-a')
    await vi.waitFor(() => expect(host.newSession).toHaveBeenCalled(), WAIT)
    expect(await (daemon as any).store.getSession(coldKey)).toBeUndefined()

    await (daemon as any).onInboundOutcome({ ...dm('200', '!stop'), thread: 'T2' })
    expect(await (daemon as any).commands.isSessionMuted(coldKey)).toBe(true)
    expect(await (daemon as any).commands.isSessionMuted(oldKey)).toBe(false)

    releaseSession()
    await expect(turn).resolves.toBeNull()
    expect(host.prompt).not.toHaveBeenCalled()
    await daemon.stop()
  })

  // Slack renders the native Stop from the moment the turn sets `processing`, which is BEFORE
  // session/new answers and the row is written. connection.test.ts covers the event wiring; this
  // is the resolve → cancel half it drives, in that cold window.
  it('the native Slack Stop cancels a cold turn whose session row does not exist yet', async () => {
    let releaseSession!: () => void
    const sessionBlocked = new Promise<void>((resolve) => (releaseSession = resolve))
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => {
        await sessionBlocked
        return 'acp-cold'
      }),
      hasSession: vi.fn(() => true),
      prompt: vi.fn(async () => 'end_turn'),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    makeRoutable(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(host.newSession).toHaveBeenCalled(), WAIT)
    expect(await (daemon as any).store.getSession(SESSION_KEY)).toBeUndefined()

    // The fallback resolve a stop with no displayed owner uses (newest first; cold gate keys included).
    const keys = await (daemon as any).commands.slackThreadSessions({ channel: 'C1', thread: 'T1' }, ['int-a'])
    expect(keys).toEqual([SESSION_KEY])
    for (const key of keys)
      await (daemon as any).commands.handleStatusAction({ kind: 'cancel', sessionKey: key, actor: { userId: 'U1' } })

    releaseSession()
    await expect(turn).resolves.toBeNull()
    expect(host.prompt).not.toHaveBeenCalled()
    await daemon.stop()
  })

  it('!cancel interrupts the in-flight turn WITHOUT muting the thread', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    await (daemon as any).onInboundOutcome(dm('200', '!cancel'))
    expect(blocked.host.cancel).toHaveBeenCalledWith('acp-1')
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Cancelled'), 'T1', CHROME_REPLY)
    // unlike !stop, the session is NOT muted — follow-ups keep dispatching.
    const store = (daemon as any).store
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(false)
    // The interrupt is recorded ONCE, naming who raised it — the chrome-marked reply above
    // never reaches the transcript, so the console's only row is this one.
    const rows = await store.transcriptSince(
      {
        transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
        coordinate: 'T1',
        sessionKey: 'slack:C1:T1:bot-a',
        agentId: 'bot-a'
      },
      null
    )
    expect(rows.filter((row: any) => row.text.includes('Turn cancelled')).map((row: any) => row.text)).toEqual([
      '🛑 Turn cancelled by U1.'
    ])

    blocked.release()
    await turn
    await daemon.stop()
  })

  it('cancels the turn even when the audit row cannot be written', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    makeRoutable(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)
    // The row is presentation: a store that refuses it must not leave the runtime running
    // after someone pressed Stop, with output already suppressed and the drain begun.
    vi.spyOn((daemon as any).store, 'appendTranscript').mockRejectedValue(new Error('disk full'))

    await (daemon as any).onInboundOutcome(dm('200', '!cancel'))
    expect(blocked.host.cancel).toHaveBeenCalledWith('acp-1')

    blocked.release()
    await turn
    await daemon.stop()
  })

  it('!cancel with no in-flight turn just reports (no mute)', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)

    await (daemon as any).onInboundOutcome({ ...dm('400', '!cancel'), thread: 'T9' })
    expect(conn.postMessage).toHaveBeenCalledWith('C1', 'Nothing is running to cancel.', 'T9', CHROME_REPLY)
    expect(await (daemon as any).store.isSessionMuted('slack:C1:T9:bot-a')).toBe(false)
    await daemon.stop()
  })

  it('!cancel and !stop cancel pending By decision verdicts first and report them as stopped work', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const cancelForAgent = vi.fn(async () => 1)
    ;(daemon as any).decisionGate.cancelForAgent = cancelForAgent

    await (daemon as any).onInboundOutcome({ ...dm('400', '!cancel'), thread: 'T9' })
    expect(cancelForAgent).toHaveBeenLastCalledWith('bot-a', expect.stringMatching(/^C1/), 'cancel')
    expect(conn.postMessage).toHaveBeenCalledWith('C1', '🛑 Cancelled.', 'T9', CHROME_REPLY)
    await (daemon as any).onInboundOutcome({ ...dm('500', '!stop'), thread: 'T9' })
    expect(cancelForAgent).toHaveBeenLastCalledWith('bot-a', expect.stringMatching(/^C1/), 'stop')
    expect(conn.postMessage).toHaveBeenLastCalledWith('C1', '🛑 Stopped.', 'T9', CHROME_REPLY)
    await daemon.stop()
  })

  it('!stop drops queued messages so they do not run after cancellation', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    makeRoutable(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    await (daemon as any).onInboundOutcome(dm('200', '!queue later')) // buffered behind the turn
    await vi.waitFor(() => expect((daemon as any).serialQueue.get(SESSION_KEY)).toHaveLength(1), WAIT)
    await (daemon as any).onInboundOutcome(dm('300', '!stop')) // clears the queue + cancels
    await vi.waitFor(() => expect((daemon as any).serialQueue.has(SESSION_KEY)).toBe(false), WAIT)

    blocked.release()
    await turn
    // give any erroneous flush a chance to fire, then assert it did not
    await new Promise((r) => setTimeout(r, 20))
    expect(blocked.prompts).toHaveLength(1) // the follow-up was dropped, not dispatched (memory prefixes the 'hello' turn)
    expect(blocked.prompts[0]).toContain('hello')

    await daemon.stop()
  })

  it('!stop mutes the thread: follow-ups are dropped (but transcribed) until an explicit @mention', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const store = (daemon as any).store

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    await (daemon as any).onInboundOutcome(dm('200', '!stop'))
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(true)
    blocked.release()
    await turn

    // un-mentioned follow-up in the muted thread → not dispatched, but recorded for §8.5 catch-up
    await (daemon as any).onInboundOutcome(dm('300', 'humans talking amongst themselves'))
    await new Promise((r) => setTimeout(r, 20))
    expect(blocked.prompts).toHaveLength(1) // the follow-up was dropped, not dispatched (memory prefixes the 'hello' turn)
    expect(blocked.prompts[0]).toContain('hello')
    expect(
      (
        await store.transcriptSince(
          {
            transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
            coordinate: 'T1',
            sessionKey: 'slack:C1:T1:bot-a',
            agentId: 'bot-a'
          },
          null
        )
      ).some((r: any) => r.text === 'humans talking amongst themselves')
    ).toBe(true)

    // explicit @mention clears the mute and dispatches (with the missed context replayed)
    await (daemon as any).onInboundOutcome({ ...dm('400', '<@UBOTA> resume please'), mentionedBots: ['UBOTA'] })
    await vi.waitFor(() => expect(blocked.prompts.length).toBe(2), WAIT)
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(false)
    expect(blocked.prompts[1]).toContain('humans talking amongst themselves')

    // thread affinity works again after the un-mute
    await (daemon as any).onInboundOutcome(dm('500', 'carry on'))
    await vi.waitFor(() => expect(blocked.prompts.length).toBe(3), WAIT)

    await daemon.stop()
  })

  it('a channel command in a thread it does not own is NOT answered via the channel-latest fallback', async () => {
    // Multi-agent channel leak: agent bot-a owns thread T1. A bare `!stop` (no @mention,
    // not a DM) typed in a DIFFERENT thread must not resolve to bot-a via the channel's
    // latest session — otherwise every idle agent in the channel replies "Nothing is
    // running" to a command meant for whoever owns that thread.
    const host = quietHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store

    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(false)

    // channel message (not a DM, no mention) in a thread bot-a does not own → routeRules
    // misses, and the guarded channel-latest fallback declines to cross into T-other.
    const channelStop = {
      ...dm('200', '!stop'),
      isDm: false,
      mentionedBots: [] as string[],
      thread: 'T-other',
      trigger: undefined
    }
    await (daemon as any).onInboundOutcome(channelStop)
    await new Promise((r) => setTimeout(r, 20))
    expect(conn.postMessage).not.toHaveBeenCalled()
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(false)

    // A top-level channel command (no thread) still reaches the channel's active session.
    await (daemon as any).onInboundOutcome({ ...channelStop, msgId: 'slack:C1:300', thread: undefined })
    expect(conn.postMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('Nothing is running'),
      'slack:C1:300',
      CHROME_REPLY
    )

    await daemon.stop()
  })

  it('!stop with no in-flight turn still mutes an open thread; without a session it just reports', async () => {
    const host = quietHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store

    // open a session in T1, let its turn finish, then stand the agent down
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await (daemon as any).onInboundOutcome(dm('200', '!stop'))
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(true)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Muted'), 'T1', CHROME_REPLY)

    // follow-up in the muted thread does not start a turn
    await (daemon as any).onInboundOutcome(dm('300', 'follow up'))
    await new Promise((r) => setTimeout(r, 20))
    expect(host.prompt).toHaveBeenCalledTimes(1)

    // a bare !stop from a thread with no session of its own now targets the channel's
    // latest session (T1): reports it's idle + (re)mutes T1, but still replies in T9.
    await (daemon as any).onInboundOutcome({ ...dm('400', '!stop'), thread: 'T9' })
    expect(conn.postMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('Nothing is running'),
      'T9',
      CHROME_REPLY
    )
    expect(await store.isSessionMuted(SESSION_KEY)).toBe(true)

    await daemon.stop()
  })

  it('!status replies with the session status line; reports when no session exists', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)

    // open a session in T1, then query it
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await (daemon as any).onInboundOutcome(dm('200', '!status'))
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining(':bar_chart:'), 'T1', CHROME_REPLY)

    await (daemon as any).onInboundOutcome({ ...dm('300', '!status'), replyThread: 'T-reply' })
    expect(conn.postMessage).toHaveBeenLastCalledWith(
      'C1',
      expect.stringContaining(':bar_chart:'),
      'T-reply',
      CHROME_REPLY
    )

    // another thread in the SAME channel with no session of its own → falls back to the
    // channel's latest session (still reports the status line, not "nothing here")
    await (daemon as any).onInboundOutcome({ ...dm('400', '!status'), thread: 'T9' })
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining(':bar_chart:'), 'T9', CHROME_REPLY)

    // a channel with no session at all → a "nothing here" note
    await (daemon as any).onInboundOutcome({
      ...dm('500', '!status'),
      channel: 'C2',
      thread: 'T2',
      msgId: 'slack:C2:500'
    })
    expect(conn.postMessage).toHaveBeenCalledWith(
      'C2',
      expect.stringContaining('No active session'),
      'T2',
      CHROME_REPLY
    )

    await daemon.stop()
  })

  it('!fast on|off records the sticky override; bare /fast prints usage', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    const store = (daemon as any).store
    const key = SESSION_KEY

    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')

    await (daemon as any).onInboundOutcome(dm('200', '!fast on'))
    expect(await store.getFastModeOverride(key)).toBe(true)
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Fast mode on'), 'T1', CHROME_REPLY)

    await (daemon as any).onInboundOutcome(dm('300', '!fast off'))
    expect(await store.getFastModeOverride(key)).toBe(false)

    await (daemon as any).onInboundOutcome(dm('400', '!fast'))
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Usage:'), 'T1', CHROME_REPLY)

    await daemon.stop()
  })

  it('/models · /effort · /permission list the choices and apply a selection', async () => {
    const host = selectHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    const store = (daemon as any).store
    const key = SESSION_KEY

    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')

    // bare /models lists the options, marking the current one
    await (daemon as any).onInboundOutcome(dm('200', '/models'))
    const listed = conn.postMessage.mock.calls.at(-1)![1] as string
    expect(listed).toContain('opus')
    expect(listed).toContain('sonnet')
    expect(listed).toContain('✓ (current)')

    // select by 1-based index → sticky override recorded + applied live
    await (daemon as any).onInboundOutcome(dm('210', '/models 2'))
    expect(await store.getModelOverride(key)).toBe('sonnet')
    expect(host.setSessionModel).toHaveBeenCalledWith('acp-1', 'sonnet')
    expect(conn.postMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('Model set to sonnet'),
      'T1',
      CHROME_REPLY
    )

    // select by name (case-insensitive substring)
    await (daemon as any).onInboundOutcome(dm('220', '/effort HIGH'))
    expect(await store.getEffortOverride(key)).toBe('high')

    await (daemon as any).onInboundOutcome(dm('230', '/permission plan'))
    expect(await store.getPermissionModeOverride(key)).toBe('plan')

    // an unknown value is rejected with the option list, no override written
    await (daemon as any).onInboundOutcome(dm('240', '/models haiku'))
    expect(conn.postMessage).toHaveBeenCalledWith('C1', expect.stringContaining('Unknown model'), 'T1', CHROME_REPLY)
    expect(await store.getModelOverride(key)).toBe('sonnet')

    // a bare command from a DIFFERENT thread still targets the channel's latest session
    // (T1) — the override lands on T1's key, and the reply goes to the sender's thread.
    await (daemon as any).onInboundOutcome({ ...dm('250', '/models 1'), thread: 'T9' })
    expect(await store.getModelOverride(key)).toBe('opus')
    expect(conn.postMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('Model set to opus'),
      'T9',
      CHROME_REPLY
    )

    await daemon.stop()
  })

  it('/permission shows the Codex mode labels and resolves a choice typed as its label', async () => {
    const host = {
      ...selectHost(),
      permissionModeOptions: vi.fn(() => ({
        current: 'agent',
        modes: ['read-only', 'workspace-write', 'agent', 'agent-full-access']
      })),
      setSessionPermissionMode: vi.fn(async () => true)
    }
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store
    const key = SESSION_KEY

    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')

    // Default-off agents expose no runtime controls to conversation users.
    await (daemon as any).onInboundOutcome(dm('160', '/models 2'))
    await (daemon as any).onInboundOutcome(dm('170', '/effort high'))
    await (daemon as any).onInboundOutcome(dm('180', '!fast on'))
    await (daemon as any).onInboundOutcome(dm('190', '/permission'))
    expect(conn.postMessage.mock.calls.at(-1)![1]).toContain('Agent editor')
    expect(await store.getModelOverride(key)).toBeUndefined()
    expect(await store.getEffortOverride(key)).toBeUndefined()
    expect(await store.getFastModeOverride(key)).toBeUndefined()
    expect(await store.getPermissionModeOverride(key)).toBeUndefined()

    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'

    // bare /permission lists Codex's own mode names, not the raw wire ids.
    await (daemon as any).onInboundOutcome(dm('200', '/permission'))
    const listed = conn.postMessage.mock.calls.at(-1)![1] as string
    expect(listed).toContain('Read-only')
    expect(listed).toContain('Workspace access')
    expect(listed).toContain('Auto review')
    expect(listed).toContain('Full access')
    expect(listed).not.toContain('agent-full-access')

    // choose by label ("full access") → resolves to the raw wire id, applied live
    await (daemon as any).onInboundOutcome(dm('210', '/permission full access'))
    expect(await store.getPermissionModeOverride(key)).toBe('agent-full-access')
    await vi.waitFor(() => {
      expect(host.setSessionPermissionMode).toHaveBeenCalledWith('acp-1', 'agent-full-access')
    }, WAIT)
    expect(conn.postMessage).toHaveBeenCalledWith(
      'C1',
      expect.stringContaining('Permission mode set to Full access'),
      'T1',
      CHROME_REPLY
    )

    // The default mode resolves from its Codex label too.
    await (daemon as any).onInboundOutcome(dm('220', '/permission auto review'))
    expect(await store.getPermissionModeOverride(key)).toBe('agent')
    await vi.waitFor(() => {
      expect(host.setSessionPermissionMode).toHaveBeenCalledWith('acp-1', 'agent')
    }, WAIT)

    await daemon.stop()
  })

  it.each([
    { level: 'talk', changes: false },
    { level: 'approve', changes: false },
    { level: 'settings', changes: true }
  ] as const)('changes runtime settings from chat only at the settings level ($level)', async ({ level, changes }) => {
    const host = { ...selectHost(), setSessionFastMode: vi.fn(async () => true) }
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store
    const key = SESSION_KEY
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    ;(daemon as any).agents.get('bot-a').chatActions = level

    // Typed commands.
    await (daemon as any).onInboundOutcome(dm('200', '/models 2'))
    expect(await store.getModelOverride(key)).toBe(changes ? 'sonnet' : undefined)
    if (!changes) expect(conn.postMessage.mock.calls.at(-1)![1]).toContain('Agent editor')
    await (daemon as any).onInboundOutcome(dm('210', '/effort high'))
    expect(await store.getEffortOverride(key)).toBe(changes ? 'high' : undefined)

    // The status-bar selects and the status modal funnel through these.
    const commands = (daemon as any).commands
    expect(await commands.setPermissionModeByKey(key, 'plan')).toBe(changes)
    expect(await commands.setFastByKey(key, true)).toBe(changes)
    expect(await store.getPermissionModeOverride(key)).toBe(changes ? 'plan' : undefined)
    expect(await store.getFastModeOverride(key)).toBe(changes ? true : undefined)

    // The status modal offers its runtime controls only where they can be used.
    const info = await (daemon as any).statusInfoFrom('bot-a', key, 'acp-1', { breakdown: true })
    expect(info.models).toEqual(changes ? ['opus', 'sonnet'] : undefined)
    expect(info.efforts).toEqual(changes ? ['low', 'medium', 'high'] : undefined)
    expect(info.permissionModes).toEqual(changes ? ['default', 'plan', 'acceptEdits'] : [])

    await daemon.stop()
  })

  it('a command from a non-routable thread is ignored (no dispatch, no crash)', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    // no integration attached → routeRules resolves nothing
    await (daemon as any).onInboundOutcome(dm('100', '!stop'))
    await new Promise((r) => setTimeout(r, 20))
    expect(blocked.prompts).toEqual([])
    await daemon.stop()
  })
  it.each([
    [
      'admits each message by a Decision',
      { bindRules: [{ match: { kind: 'dm' } }, { channel: 'C1', match: { kind: 'decision' } }] }
    ],
    ['is shared with another organization', { externalChannels: ['C1'] }]
  ] as const)('changes no runtime setting from a conversation that %s', async (_how, core) => {
    const host = { ...selectHost(), setSessionFastMode: vi.fn(async () => true) }
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store
    const key = SESSION_KEY
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    const agent = (daemon as any).agents.get('bot-a')
    agent.chatActions = 'settings'
    Object.assign(agent.integrations[0].core, core)

    await (daemon as any).onInboundOutcome(dm('200', '/models 2'))
    expect(await store.getModelOverride(key)).toBeUndefined()
    expect(conn.postMessage.mock.calls.at(-1)![1]).toContain('Agent editor')
    await (daemon as any).onInboundOutcome(dm('210', '!fast on'))
    expect(await store.getFastModeOverride(key)).toBeUndefined()

    // The status-bar selects funnel through these, and the modal offers no control.
    const commands = (daemon as any).commands
    expect(await commands.setModelByKey(key, 'sonnet')).toBe(false)
    expect(await commands.setPermissionModeByKey(key, 'plan')).toBe(false)
    expect(await store.getPermissionModeOverride(key)).toBeUndefined()
    const modal = await (daemon as any).statusInfoForKey(key)
    expect(modal.info.models).toBeUndefined()
    expect(modal.info.permissionModes).toEqual([])
    await daemon.stop()
  })

  it('takes no runtime setting from a bot, and still takes one from a person', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => selectHost() as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const store = (daemon as any).store
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    const select = (actor: { userId: string; isBot?: boolean }) =>
      (daemon as any).commands.handleStatusAction({
        kind: 'set-model',
        sessionKey: SESSION_KEY,
        model: 'sonnet',
        actor
      })
    await select({ userId: 'B1', isBot: true })
    expect(await store.getModelOverride(SESSION_KEY)).toBeUndefined()
    await select({ userId: 'U1' })
    expect(await store.getModelOverride(SESSION_KEY)).toBe('sonnet')
    await daemon.stop()
  })

  it('takes runtime settings only from a linked Agent editor where permissions are synced', async () => {
    const host = { ...selectHost(), setSessionFastMode: vi.fn(async () => true) }
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon)
    const store = (daemon as any).store
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    const agent = (daemon as any).agents.get('bot-a')
    agent.chatActions = 'settings'
    agent.integrations[0].core.chatAuthority = 'editors'
    // U-ED is linked to an editor, U1 to a member who cannot edit, and anyone else to nobody.
    const asked: string[] = []
    ;(daemon as any).askChatActor = vi.fn(async (_agentId: string, _integrationId: string, userId: string) => {
      asked.push(userId)
      return userId === 'U-ED' ? { allowed: true } : { allowed: false, linked: userId === 'U1' }
    })
    const from = (sender: string, ts: string, text: string) => ({
      ...dm(ts, text),
      sender: { id: sender, isBot: false }
    })

    await (daemon as any).onInboundOutcome(from('U1', '200', '/models 2'))
    expect(await store.getModelOverride(SESSION_KEY)).toBeUndefined()
    expect(conn.postMessage.mock.calls.at(-1)![1]).toBe(
      'Runtime settings can only be changed by an Agent editor from the Agent page.'
    )
    await (daemon as any).onInboundOutcome(from('U-NEW', '210', '!fast on'))
    expect(await store.getFastModeOverride(SESSION_KEY)).toBeUndefined()
    expect(conn.postMessage.mock.calls.at(-1)![1]).toContain(CHAT_LINK_HINT)
    await (daemon as any).onInboundOutcome(from('U-ED', '220', '!fast on'))
    expect(await store.getFastModeOverride(SESSION_KEY)).toBe(true)

    const select = (userId: string) =>
      (daemon as any).commands.handleStatusAction({
        kind: 'set-model',
        sessionKey: SESSION_KEY,
        model: 'sonnet',
        actor: { userId }
      })
    await expect(select('U-NEW')).resolves.toMatchObject({ text: expect.stringContaining(CHAT_LINK_HINT) })
    await expect(select('U1')).resolves.toMatchObject({
      text: expect.stringContaining('Only an Agent editor can change runtime settings.')
    })
    expect(await store.getModelOverride(SESSION_KEY)).toBeUndefined()
    await expect(select('U-ED')).resolves.toBeUndefined()
    expect(await store.getModelOverride(SESSION_KEY)).toBe('sonnet')

    // Where permissions are not synced, anyone in the conversation changes them, and no one is asked.
    agent.integrations[0].core.chatAuthority = 'participants'
    const before = asked.length
    await expect(
      (daemon as any).commands.handleStatusAction({
        kind: 'set-model',
        sessionKey: SESSION_KEY,
        model: 'opus',
        actor: { userId: 'U-NEW' }
      })
    ).resolves.toBeUndefined()
    expect(await store.getModelOverride(SESSION_KEY)).toBe('opus')
    expect(asked).toHaveLength(before)
    await daemon.stop()
  })
})

/** A fake ACP host whose prompts complete immediately. */
function quietHost() {
  return {
    start: vi.fn(async () => {}),
    newSession: vi.fn(async () => 'acp-1'),
    hasSession: vi.fn(() => false),
    prompt: vi.fn(async () => 'end_turn'),
    cancel: vi.fn(async () => {}),
    stop: vi.fn(async () => {})
  }
}

/** A quiet host that also advertises model / effort / permission selectors (a warm
 *  session), for the /models · /effort · /permission commands. */
function selectHost() {
  return {
    ...quietHost(),
    hasSession: vi.fn(() => true),
    modelOptions: vi.fn(() => ({ current: 'opus', models: ['opus', 'sonnet'] })),
    effortOptions: vi.fn(() => ({ current: 'medium', efforts: ['low', 'medium', 'high'] })),
    permissionModeOptions: vi.fn(() => ({ current: 'default', modes: ['default', 'plan', 'acceptEdits'] })),
    fastModeOption: vi.fn(() => null),
    setSessionModel: vi.fn(async () => true),
    setSessionEffort: vi.fn(async () => true),
    setSessionPermissionMode: vi.fn(async () => true)
  }
}

describe('Daemon managed-agent bot ingress', () => {
  it('ignores managed agent bot messages in mention and every-message paths but admits an external bot mention', async () => {
    const host = quietHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    // This test mutates the in-memory fixture directly; it does not need the agent
    // directory watcher that start() opens for production hot reload.
    await (daemon as any).watcher?.close()
    ;(daemon as any).watcher = undefined
    const conn = makeRoutable(daemon) as any
    conn.postBlocks = vi.fn(async () => 'reply-ts')
    conn.updateBlocks = vi.fn(async () => {})
    conn.getThreadReplies = vi.fn(async () => [])
    const integration = (daemon as any).agents.get('bot-a').integrations[0]
    integration.core.bindRules = [{ match: { kind: 'mention' } }, { channel: 'C1', match: { kind: 'auto' } }]
    ;(daemon as any).cpCollab.replace({
      generation: 1,
      channels: [
        {
          orgId: 'org-1',
          platform: 'slack',
          channelId: 'C1',
          agents: [
            {
              agentId: 'managed-peer',
              daemonId: 'daemon-peer',
              integrationId: 'integration-peer',
              botAppId: 'AMANAGED',
              callPolicy: 'all',
              allowedCallerAgentIds: []
            }
          ]
        }
      ]
    })
    const botMessage = (ts: string, appId: string, mentionedBots: string[]) => ({
      ...dm(ts, mentionedBots.length > 0 ? '<@UBOTA> wake up' : 'every-message traffic'),
      isDm: false,
      sender: { id: `U-${appId}`, isBot: true, appId },
      mentionedBots,
      trigger: mentionedBots.length > 0 ? ('mention' as const) : ('auto' as const)
    })

    await (daemon as any).onInboundOutcome(botMessage('managed-mention', 'AMANAGED', ['UBOTA']))
    await (daemon as any).onInboundOutcome(botMessage('managed-auto', 'AMANAGED', []))
    await (daemon as any).onInboundOutcome(botMessage('external-auto', 'AEXTERNAL', []))
    expect(host.prompt).not.toHaveBeenCalled()

    const relayManaged = {
      ...botMessage('relay-managed', 'AMANAGED', ['UBOTA']),
      sender: { id: 'U-AMANAGED', isBot: true, appId: 'AMANAGED', avatarUrl: 'https://avatars.example.test/peer.png' }
    }
    const relayAck = await (daemon as any).handleRelayMsg(
      {
        source: 'im',
        agentId: 'bot-a',
        sessionKey: SESSION_KEY,
        msgId: relayManaged.msgId,
        botId: 'shared-bot',
        integrationId: 'int-a',
        chatId: 'C1',
        payload: relayManaged
      } satisfies RdMsgIm,
      () => {}
    )
    // Consumed without waking anyone: the strict verdict is the routed path's `rejected` for agent-authored traffic.
    expect(relayAck).toEqual({
      msgId: relayManaged.msgId,
      accepted: true,
      reason: 'rejected',
      routeAdmission: 'rejected',
      recoverable: false
    })
    expect(host.prompt).not.toHaveBeenCalled()
    // Recorded but never dispatched, so its avatar is stored at ingress.
    const scope = (daemon as any).transportScopeForIntegrationIds(['int-a'])
    expect((await (daemon as any).store.getProfileAvatars(scope, ['U-AMANAGED'])).get('U-AMANAGED')).toBe(
      'https://avatars.example.test/peer.png'
    )

    await (daemon as any).onInboundOutcome(botMessage('external-mention', 'AEXTERNAL', ['UBOTA']))
    await vi.waitFor(() => expect(host.prompt).toHaveBeenCalledTimes(1), WAIT)

    await daemon.stop()
  })
})

describe('Daemon transcript recording (§8.5 unrouted)', () => {
  it('records an unrouted mention into a live thread', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const store = (daemon as any).store

    // open a session in thread T1 via a routable DM
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    expect(await store.openSessionAgents('C1', 'T1', TRANSPORT_SCOPE)).toContain('bot-a')

    // A mention of an unknown bot must not fall back to this thread owner.
    await (daemon as any).onInboundOutcome({
      msgId: 'slack:C1:200',
      traceId: '200',
      source: 'user',
      platform: 'slack',
      channel: 'C1',
      thread: 'T1',
      transportScope: TRANSPORT_SCOPE,
      sender: { id: 'B999', isBot: true },
      text: 'beep from another bot',
      mentionedBots: ['UOTHER'],
      isDm: false
    })
    const rows = await store.transcriptSince(
      {
        transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
        coordinate: 'T1',
        sessionKey: 'slack:C1:T1:bot-a',
        agentId: 'bot-a'
      },
      null
    )
    expect(rows.some((r: any) => r.text === 'beep from another bot' && r.sender === 'B999')).toBe(true)

    await daemon.stop()
  })

  it('marks a live post from another AgentConnect bot as trusted, and a third-party bot as not', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const store = (daemon as any).store
    ;(daemon as any).cpCollab.replace({
      generation: 1,
      channels: [
        {
          orgId: 'org-1',
          platform: 'slack',
          channelId: 'C1',
          agents: [
            {
              agentId: 'managed-peer',
              daemonId: 'daemon-peer',
              integrationId: 'integration-peer',
              botAppId: 'AMANAGED',
              callPolicy: 'all',
              allowedCallerAgentIds: []
            }
          ]
        }
      ]
    })
    await (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    const botPost = (ts: string, sender: string, appId: string, text: string) => ({
      msgId: `slack:C1:${ts}`,
      traceId: ts,
      source: 'user',
      platform: 'slack',
      channel: 'C1',
      thread: 'T1',
      transportScope: TRANSPORT_SCOPE,
      sender: { id: sender, isBot: true, appId },
      text,
      mentionedBots: [],
      isDm: false
    })

    await (daemon as any).onInboundOutcome(botPost('200', 'BPEER', 'AMANAGED', 'peer agent answer'))
    await (daemon as any).onInboundOutcome(botPost('201', 'BOTHER', 'AEXTERNAL', 'third-party bot post'))
    const rows = await store.transcriptSince(
      {
        transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
        coordinate: 'T1',
        sessionKey: 'slack:C1:T1:bot-a',
        agentId: 'bot-a'
      },
      null
    )
    expect(rows.find((r: any) => r.sender === 'BPEER')?.trustedAgentBot).toBeTruthy()
    expect(rows.find((r: any) => r.sender === 'BOTHER')?.trustedAgentBot).toBeFalsy()

    await daemon.stop()
  })

  it('backfill relabels the agent’s own bot frames to agentId and folds in attachment mentions', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon) as any
    conn.botUserId = 'UBOT'
    conn.botId = 'BBOT'
    conn.getThreadReplies = vi.fn(async () => [
      { sender: 'U2', ts: '100.1', text: 'human asks', isBot: false, attachments: [] },
      // the agent's own prior reply, tagged with the bot's Slack user id
      { sender: 'UBOT', ts: '100.2', text: 'bot replied', isBot: true, attachments: [] },
      // A foreign bot's file share retains its provider profile without gaining Agent authorship.
      {
        sender: 'BOTHER',
        senderName: 'example-bot',
        senderAvatarUrl: 'https://avatars.example.test/bot.png',
        ts: '100.3',
        text: '',
        isBot: true,
        attachments: [{ id: 'F1', name: 'shot.png', mimeType: 'image/png', sourceUrl: 'u' }]
      }
    ])

    const out = await (daemon as any).fetchThreadHistory('bot-a', 'C1', 'T1')
    expect(out).toEqual([
      { sender: 'U2', ts: '100.1', text: 'human asks' },
      { sender: 'bot-a', ts: '100.2', text: 'bot replied', trustedAgentBot: true }, // own bot frame → agentId
      { sender: 'BOTHER', ts: '100.3', text: '[attached: shot.png (image/png)]' } // mention synthesized
    ])
    const store = (daemon as any).store as LocalStore
    expect((await store.getDisplayNames(['BOTHER'])).get('BOTHER')).toBe('example-bot')
    expect((await store.getProfileAvatars(TRANSPORT_SCOPE, ['BOTHER'])).get('BOTHER')).toBe(
      'https://avatars.example.test/bot.png'
    )

    await daemon.stop()
  })

  it('backfill relabels a notice Slack posts under the agent’s own bot user to agentId (#3613)', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon) as any
    conn.botUserId = 'UBOT'
    conn.botId = 'BBOT'
    conn.getThreadReplies = vi.fn(async () => [
      { sender: 'U2', ts: '100.1', text: 'human asks', isBot: false, attachments: [] },
      // Slack's own notice that the daemon added Code channel views: the bot's user, but no bot_id, so no bot post
      { sender: 'UBOT', ts: '100.2', text: 'added view: Tasks, Code', isBot: false, attachments: [] }
    ])

    const out = await (daemon as any).fetchThreadHistory('bot-a', 'C1', 'T1')
    // The agent's own, so a turn's final refresh never reads it as the conversation changing.
    expect(out).toEqual([
      { sender: 'U2', ts: '100.1', text: 'human asks' },
      { sender: 'bot-a', ts: '100.2', text: 'added view: Tasks, Code' }
    ])

    await daemon.stop()
  })

  it('keeps a shared Slack image on its transcript row so the console can replay it', async () => {
    // Slack hands out an auth-gated file URL, so the row can only carry the image if the
    // daemon fetches it — without that the console showed just `[attached: …]`. The fetch
    // is independent of the agent's image capability (quietHost advertises none).
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon) as any
    const bytes = Buffer.from('PNGBYTES')
    conn.downloadFile = vi.fn(async () => bytes)

    await (daemon as any).dispatch(
      'bot-a',
      {
        ...dm('100', 'look at this'),
        attachments: [{ id: 'F1', name: 'shot.png', mimeType: 'image/png', size: bytes.length, sourceUrl: 'u' }]
      },
      'int-a'
    )

    const rows = await (daemon as any).store.transcriptSince(
      {
        transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
        coordinate: 'T1',
        sessionKey: 'slack:C1:T1:bot-a',
        agentId: 'bot-a'
      },
      null
    )
    const row = rows.find((r: any) => r.sender === 'U1')
    expect(row.text).toBe('look at this\n[attached: shot.png (image/png)]')
    expect(JSON.parse(row.attachmentsJson)).toEqual([
      { name: 'shot.png', mimeType: 'image/png', data: bytes.toString('base64') }
    ])
    expect(conn.downloadFile).toHaveBeenCalledOnce() // one fetch serves transcript + prompt

    await daemon.stop()
  })

  it('backfill preserves a remote agent author carried by an HTTP Slack bot', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon) as any
    conn.botUserId = 'USHARED'
    conn.botId = 'BSHARED'
    conn.getThreadReplies = vi.fn(async () => [
      {
        sender: 'BSHARED',
        agentAuthorId: 'remote-agent-a',
        ts: '100.2',
        text: '@remote-agent-a → @bot-a: review this',
        isBot: true,
        attachments: []
      }
    ])

    await expect((daemon as any).fetchThreadHistory('bot-a', 'C1', 'T1')).resolves.toEqual([
      {
        sender: 'remote-agent-a',
        ts: '100.2',
        text: '@remote-agent-a → @bot-a: review this',
        trustedAgentBot: true
      }
    ])

    await daemon.stop()
  })

  it('backfill ignores AgentConnect metadata from an unrelated Slack app', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    const conn = makeRoutable(daemon) as any
    conn.botUserId = 'UOWN'
    conn.botId = 'BOWN'
    conn.getThreadReplies = vi.fn(async () => [
      {
        sender: 'BOTHER',
        agentAuthorId: 'bot-a',
        appId: 'AOTHER',
        ts: '100.2',
        text: 'unrelated app payload',
        isBot: true,
        chrome: false,
        attachments: []
      },
      {
        sender: 'BOTHER',
        appId: 'AOTHER',
        ts: '100.3',
        text: 'unrelated chrome marker',
        isBot: true,
        chrome: true,
        attachments: []
      }
    ])

    await expect((daemon as any).fetchThreadHistory('bot-a', 'C1', 'T1')).resolves.toEqual([
      { sender: 'BOTHER', ts: '100.2', text: 'unrelated app payload' },
      { sender: 'BOTHER', ts: '100.3', text: 'unrelated chrome marker' }
    ])

    await daemon.stop()
  })

  it('records an unrouted message while a long turn is in flight even if the session looks idle-stale', async () => {
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const store = (daemon as any).store

    // start a turn that blocks (simulating a long-running turn)
    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hello'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    // age the session record so a recency window alone would have excluded it
    const rec = await store.getSession(SESSION_KEY)
    await store.upsertSession({ ...rec, updatedAt: rec.updatedAt - 60 * 60 * 1000 })

    // An unrouted peer mention arrives mid-turn → recorded by step 1, whatever the session looks like.
    await (daemon as any).onInboundOutcome({
      msgId: 'slack:C1:200',
      traceId: '200',
      source: 'user',
      platform: 'slack',
      channel: 'C1',
      thread: 'T1',
      transportScope: TRANSPORT_SCOPE,
      sender: { id: 'B999', isBot: true },
      text: 'mid-turn peer message',
      mentionedBots: ['UOTHER'],
      isDm: false
    })
    expect(
      (
        await store.transcriptSince(
          {
            transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
            coordinate: 'T1',
            sessionKey: 'slack:C1:T1:bot-a',
            agentId: 'bot-a'
          },
          null
        )
      ).some((r: any) => r.text === 'mid-turn peer message')
    ).toBe(true)

    blocked.release()
    await turn
    await daemon.stop()
  })

  it('records an unrouted message in a conversation with no open session (step 1 has no recency gate)', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => quietHost() as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const store = (daemon as any).store

    await (daemon as any).onInboundOutcome({
      msgId: 'slack:C9:500',
      traceId: '500',
      source: 'user',
      platform: 'slack',
      channel: 'C9',
      thread: 'T9',
      sender: { id: 'B777', isBot: true },
      text: 'orphan chatter',
      mentionedBots: [],
      isDm: false
    })
    expect(
      (
        await store.transcriptSince(
          { transcriptChannel: 'C9', coordinate: 'T9', sessionKey: 'k', agentId: 'bot-a' },
          null
        )
      ).map((r: any) => r.text)
    ).toEqual(['orphan chatter'])

    await daemon.stop()
  })
})

describe('Slack interactive status bar', () => {
  const statusActions = (blocks?: any[]) =>
    blocks
      ?.find((block) => block.type === 'section')
      ?.accessory?.options.map((option: any) => decodeSlackStatusOverflowValue(option.value)?.action)

  /** A blocking host that also advertises a model selector (drives the status bar). */
  function modelHost() {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let calls = 0
    const host = {
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'acp-1'),
      modelOptions: vi.fn(() => ({ current: 'opus-4.8', models: ['opus-4.8', 'sonnet-5'] })),
      hasSession: vi.fn(() => true),
      setSessionModel: vi.fn(async () => true),
      prompt: vi.fn(async () => {
        if (++calls === 1) await gate
        return { stopReason: 'end_turn' }
      }),
      cancel: vi.fn(async () => {}),
      stop: vi.fn(async () => {})
    }
    return { host, release: () => release() }
  }

  /** Routable bot-a with its status bar enabled and a fake connection that captures Block Kit posts/edits. */
  function routableWithBlocks(daemon: Daemon) {
    ;(daemon as any).agents.get('bot-a').output.showStatusBar = true
    makeRoutable(daemon)
    let n = 0
    const conn = {
      workspaceId: vi.fn(() => 'T1'),
      setStatus: vi.fn(async () => {}),
      postMessage: vi.fn<(channel: string, text: string, threadTs?: string, options?: unknown) => Promise<string>>(
        async () => `m${++n}`
      ),
      updateMessage: vi.fn<(channel: string, ts: string, text: string, chrome?: boolean) => Promise<void>>(
        async () => {}
      ),
      postBlocks: vi.fn<
        (channel: string, blocks: unknown[], text: string, threadTs?: string, options?: unknown) => Promise<string>
      >(async () => `sb${++n}`),
      updateBlocks: vi.fn<
        (channel: string, ts: string, blocks: unknown[], text?: string, chrome?: boolean) => Promise<void>
      >(async () => {}),
      deleteMessage: vi.fn(async () => true),
      postContext: vi.fn(async () => {})
    }
    ;(daemon as any).connByIntegration.set('int-a', conn)
    return conn
  }

  it('posts one session status line and updates it on later turns', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(AGENT_IDENTITY),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)

    // Turn 1: the status bar posts up front (before the blocked prompt returns).
    const t1 = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(1), WAIT)
    expect(host.prompt).toHaveBeenCalledTimes(1) // posted before the reply completes
    // The status line uses the selected agent identity even in DMs, and remains marked as
    // chrome so a peer daemon's thread backfill skips it.
    expect(conn.postBlocks.mock.calls[0]?.[4]).toEqual(STATUS_BAR_POST_OPTIONS)
    expect(statusActions(conn.postBlocks.mock.calls[0]![1] as any[])).toEqual(['manage'])
    release()
    await t1
    // The turn's closing write still lands, and no emission ever offers a cancel item —
    // interrupting is Slack's own Stop control, or Cancel turn inside Session options.
    const settledStatus = [...conn.updateBlocks.mock.calls]
      .reverse()
      .find((call) => statusActions(call[2] as any[]) !== undefined)
    expect(statusActions(settledStatus?.[2] as any[])).toEqual(['manage'])

    // Turn 2: update the existing status line instead of posting another one.
    await (daemon as any).dispatch('bot-a', dm('200', 'again'), 'int-a')
    expect(conn.postBlocks).toHaveBeenCalledTimes(1)
    expect(conn.updateBlocks).toHaveBeenCalledWith(
      'C1',
      'sb1',
      expect.any(Array),
      expect.stringContaining('opus-4.8'),
      true,
      undefined,
      'bot-a'
    )
    // The in-thread message is one section row: status + View Session + overflow.
    const blocks = conn.postBlocks.mock.calls[0]![1] as { type: string; text?: { text: string }; accessory?: any }[]
    const section = blocks.find((b) => b.type === 'section')!
    expect(blocks).toHaveLength(1)
    expect(section.text!.text).toContain('opus-4.8')
    // The deep link names the session outwardly (session-concept.md §1.1), not the runtime's id.
    const outward = (await (daemon as any).store.getSessionByAcpId('acp-1'))!.sessionId
    expect(outward).not.toBe('acp-1')
    expect(section.text!.text).toContain(`<http://localhost:3000/sessions/${outward}?source=slack|View Session>`)
    expect(section.accessory.action_id).toBe('ac_more')
    await daemon.stop()
  })

  it('refreshes idle code-channel controls without enabling the message header', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
    await daemon.start()
    try {
      const conn = makeRoutable(daemon)
      const updateCodeContext = vi.fn(async () => true)
      Object.assign(conn, { updateCodeContext })
      const agent = (daemon as any).agents.get('bot-a')
      agent.chatActions = 'settings'
      agent.output.showStatusBar = false
      const key = sessionKey('slack', 'C1', 'C1', 'bot-a', TRANSPORT_SCOPE)
      const store = (daemon as any).store
      await store.upsertSession({
        key,
        agentId: 'bot-a',
        platform: 'slack',
        channel: 'C1',
        thread: 'C1',
        transportScope: TRANSPORT_SCOPE,
        acpSessionId: null,
        state: 'idle',
        lastDeliveredTs: null,
        updatedAt: Date.now()
      })
      const commands = (daemon as any).commands
      expect(await commands.setModelByKey(key, 'sonnet')).toBe(true)
      expect(await commands.setEffortByKey(key, 'high')).toBe(true)
      expect(updateCodeContext).toHaveBeenLastCalledWith('C1', {
        info: expect.objectContaining({ model: 'sonnet', effort: 'high' })
      })
      expect(conn.postMessage).not.toHaveBeenCalled()
      updateCodeContext.mockRejectedValueOnce(new Error('temporary Slack failure'))
      expect(await commands.setOutputModeByKey(key, 'high')).toBe(true)
      expect(await store.getOutputModeOverride(key)).toBe('high')
    } finally {
      await daemon.stop()
    }
  })

  it('removes the persisted session status line after the Agent disables it', async () => {
    // Verify hidden-header cleanup without starting unrelated file watchers.
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
    vi.spyOn(daemon as any, 'buildStatusInfo').mockResolvedValue({})
    const conn = {
      deleteMessage: vi.fn(async () => true),
      getThreadReplies: vi.fn(async () => [{ ts: 'legacy', text: ':bar_chart: legacy', isBot: true }])
    }
    const getStatusBarTs = vi.fn()
    const clearStatusBarTs = vi.fn()
    ;(daemon as any).store = { getStatusBarTs, clearStatusBarTs }
    const pending: any = {
      plan: { platform: 'slack', showStatusBar: false, sessionKey: SESSION_KEY, channel: 'C1' },
      entry: {},
      chrome: { statusBarTs: 'sb1' },
      conn,
      signals: { applyChain: Promise.resolve() }
    }

    await (daemon as any).emitStatusBar(pending)
    await pending.signals.applyChain
    expect(conn.deleteMessage).toHaveBeenCalledWith('C1', 'sb1')
    expect(pending.chrome.statusBarTs).toBeUndefined()
    expect(clearStatusBarTs).toHaveBeenCalledWith(SESSION_KEY)

    await (daemon as any).emitStatusBar(pending)
    await pending.signals.applyChain
    expect(conn.deleteMessage).toHaveBeenCalledTimes(1)

    // Never delete an unowned legacy row from a shared thread.
    const unowned = { ...pending, chrome: {}, signals: { applyChain: Promise.resolve() } }
    await (daemon as any).emitStatusBar(unowned)
    await unowned.signals.applyChain
    expect(conn.getThreadReplies).not.toHaveBeenCalled()
    expect(conn.deleteMessage).toHaveBeenCalledTimes(1)
  })

  it('keeps the session status bar pinned above cards that need human input', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(AGENT_IDENTITY),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)

    // Turn is blocked mid-prompt: the session status bar (sb1) posts up front.
    const t1 = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(1), WAIT)
    const p = [...(daemon as any).pending.values()][0]
    expect(p.chrome.statusBarTs).toBe('sb1')

    // A permission / elicitation card is posted mid-turn (its handler calls this). Other
    // live output re-anchors below the card, but the session header must remain at sb1.
    ;(daemon as any).reanchorInPlaceChrome(p)
    await p.signals.applyChain
    p.chrome.lastStatusBar = undefined // mimic a usage update that changes the visible header
    ;(daemon as any).emitStatusBar(p)
    await vi.waitFor(
      () =>
        expect(conn.updateBlocks).toHaveBeenCalledWith(
          'C1',
          'sb1',
          expect.any(Array),
          expect.any(String),
          true,
          undefined,
          'bot-a'
        ),
      WAIT
    )
    expect(p.chrome.statusBarTs).toBe('sb1')
    expect(await (daemon as any).store.getStatusBarTs(p.plan.sessionKey)).toBe('sb1')
    expect(conn.postBlocks).toHaveBeenCalledTimes(1)
    expect(conn.deleteMessage).not.toHaveBeenCalled()

    release()
    await t1
    await daemon.stop()
  })

  it('posts shareable channel status with agent identity and one compact overflow', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(AGENT_IDENTITY),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)
    const integration = (daemon as any).agents.get('bot-a').integrations[0]
    integration.core.mode = 'shared'
    integration.config.shareable = true // multi-agent ⇒ the overflow offers Switch agent
    delete integration.config.appToken

    // Use a real shared channel shape to prove status chrome uses the selected agent
    // identity just like native loading states and ordinary replies.
    const channelMessage = {
      ...dm('100', 'hi'),
      transportScope: SHARED_TRANSPORT_SCOPE,
      isDm: false,
      trigger: 'mention' as const,
      mentionedBots: ['UBOTA']
    }
    const turn = (daemon as any).dispatch('bot-a', channelMessage, 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(1), WAIT)
    const call = conn.postBlocks.mock.calls[0]!
    const blocks = call[1] as {
      type: string
      block_id?: string
      text?: { text: string }
      accessory?: any
      elements?: any[]
    }[]
    const [section] = blocks

    expect(blocks.map((b) => b.type)).toEqual(['section'])
    expect(section!.text!.text).toContain('View Session')
    expect(section!.text!.text).not.toContain('Agent:')
    expect(section!.accessory).toMatchObject({
      type: 'overflow',
      action_id: SLACK_STATUS_ACTION.more
    })
    const choices = section!.accessory.options.map((o: any) => decodeSlackStatusOverflowValue(o.value)?.action)
    expect(choices).toEqual(['switch-agent', 'manage'])
    expect(decodeSharedSlackStatusTarget(section!.block_id!)).toEqual({
      v: 1,
      agentId: 'bot-a',
      integrationId: 'int-a',
      sessionKey: SHARED_SESSION_KEY
    })
    expect(call[4]).toEqual(STATUS_BAR_POST_OPTIONS)

    release()
    await turn
    await daemon.stop()
  })

  it('drops Switch agent for a non-shareable HTTP bot while keeping agent identity + relay routing', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(AGENT_IDENTITY),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)
    const integration = (daemon as any).agents.get('bot-a').integrations[0]
    // A single-agent http bot: relay-routed (mode 'shared') but NOT shareable, so the
    // in-thread overflow must omit Switch agent (nothing to switch to).
    integration.core.mode = 'shared'
    integration.config.shareable = false
    delete integration.config.appToken

    const channelMessage = {
      ...dm('100', 'hi'),
      transportScope: SHARED_TRANSPORT_SCOPE,
      isDm: false,
      trigger: 'mention' as const,
      mentionedBots: ['UBOTA']
    }
    const turn = (daemon as any).dispatch('bot-a', channelMessage, 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(1), WAIT)
    const call = conn.postBlocks.mock.calls[0]!
    const blocks = call[1] as { type: string; block_id?: string; accessory?: any }[]
    const [section] = blocks

    const choices = section!.accessory.options.map((o: any) => decodeSlackStatusOverflowValue(o.value)?.action)
    expect(choices).toEqual(['manage']) // no 'switch-agent'
    // Overflow still routes through the relay (the block_id is the encoded session target),
    // so Session options keeps working for a single-agent http bot.
    expect(decodeSharedSlackStatusTarget(section!.block_id!)).toEqual({
      v: 1,
      agentId: 'bot-a',
      integrationId: 'int-a',
      sessionKey: SHARED_SESSION_KEY
    })
    // Agent identity is preserved in HTTP mode, and the message remains marked as chrome.
    expect(call[4]).toEqual(STATUS_BAR_POST_OPTIONS)

    release()
    await turn
    await daemon.stop()
  })

  it('§6.6: a platform_action envelope decodes per-platform and NAKs unsupported items', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blockingHost().host as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const integration = (daemon as any).agents.get('bot-a').integrations[0]
    integration.core.mode = 'shared'
    delete integration.config.appToken
    const sharedTransportScope = `slack:${createHash('sha256').update('slack\0b').digest('hex').slice(0, 24)}`
    const KEY = sessionKey('slack', 'C1', 'T1', 'bot-a', sharedTransportScope)
    const openStatusModal = vi.fn<(triggerId: string, sessionKey?: string, privateMetadata?: string) => Promise<void>>(
      async () => {}
    )
    ;(daemon as any).connByIntegration.set('int-a', { openStatusModal })
    await (daemon as any).store.upsertSession({
      key: KEY,
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C1',
      thread: 'T1',
      transportScope: sharedTransportScope,
      acpSessionId: 'acp-1',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: Date.now()
    })
    const envelope = (over: Record<string, unknown> = {}) => ({
      source: 'platform_action' as const,
      platformId: 'slack',
      agentId: 'bot-a',
      sessionKey: KEY,
      msgId: 'pa-1',
      botId: 'shared-bot',
      integrationId: 'int-a',
      payload: { kind: 'open-config', triggerId: 'trig-1' },
      ...over
    })
    // The envelope routes into the SAME per-platform decode path as the legacy member.
    expect(await (daemon as any).handleRelayMsg(envelope(), () => {})).toEqual({ msgId: 'pa-1', accepted: true })
    expect(openStatusModal).toHaveBeenCalledTimes(1)
    // An undecodable payload NAKs the ITEM, never the socket.
    expect(
      await (daemon as any).handleRelayMsg(envelope({ msgId: 'pa-2', payload: { kind: 'not-a-thing' } }), () => {})
    ).toEqual({ msgId: 'pa-2', accepted: false, reason: 'unsupported_action' })
    // A platform id this build has no decoder for NAKs the same way.
    expect(
      await (daemon as any).handleRelayMsg(envelope({ msgId: 'pa-3', platformId: 'teams-x', payload: {} }), () => {})
    ).toEqual({ msgId: 'pa-3', accepted: false, reason: 'unsupported_action' })
    await daemon.stop()
  })

  it('handles shared session interactions only for the exact local integration and session owner', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blockingHost().host as any
    })
    await daemon.start()
    makeRoutable(daemon)
    const integration = (daemon as any).agents.get('bot-a').integrations[0]
    integration.core.mode = 'shared'
    delete integration.config.appToken

    const sharedTransportScope = `slack:${createHash('sha256').update('slack\0b').digest('hex').slice(0, 24)}`
    const KEY = sessionKey('slack', 'C1', 'T1', 'bot-a', sharedTransportScope)
    const FOREIGN_KEY = sessionKey('slack', 'C1', 'T2', 'bot-a', sharedTransportScope)
    const openStatusModal = vi.fn<(triggerId: string, sessionKey?: string, privateMetadata?: string) => Promise<void>>(
      async () => {}
    )
    const updateBlocks = vi.fn(async () => true)
    const agentSessionStopped = vi.fn(async () => {})
    ;(daemon as any).connByIntegration.set('int-a', { openStatusModal, updateBlocks, agentSessionStopped })
    await (daemon as any).store.upsertSession({
      key: KEY,
      agentId: 'bot-a',
      platform: 'slack',
      channel: 'C1',
      thread: 'T1',
      transportScope: sharedTransportScope,
      acpSessionId: 'acp-1',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: Date.now()
    })
    await (daemon as any).store.upsertSession({
      key: FOREIGN_KEY,
      agentId: 'someone-else',
      platform: 'slack',
      channel: 'C1',
      thread: 'T2',
      transportScope: sharedTransportScope,
      acpSessionId: 'acp-2',
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: Date.now()
    })

    const action = (over: Partial<RdMsgPlatformAction> = {}): RdMsgPlatformAction => ({
      source: 'platform_action',
      platformId: 'slack',
      agentId: 'bot-a',
      sessionKey: KEY,
      msgId: 'action-ok',
      botId: 'shared-bot',
      integrationId: 'int-a',
      payload: { kind: 'open-config', triggerId: 'trig-1' },
      ...over
    })

    expect(await (daemon as any).handleRelayMsg(action(), () => {})).toEqual({ msgId: 'action-ok', accepted: true })
    expect(openStatusModal).toHaveBeenCalledTimes(1)
    expect(
      await (daemon as any).handleRelayMsg(
        action({
          sessionKey: 'C1/T1',
          msgId: 'action-shortcut',
          userId: 'U1',
          payload: {
            kind: 'open-config-for-thread',
            triggerId: 'trig-shortcut',
            channelId: 'C1',
            threadTs: 'T1'
          }
        }),
        () => {}
      )
    ).toEqual({ msgId: 'action-shortcut', accepted: true })
    expect(openStatusModal).toHaveBeenCalledTimes(2)
    const [, shortcutSessionKey, shortcutMetadata] = openStatusModal.mock.calls[1]!
    expect(shortcutSessionKey).toBe(KEY)
    expect(decodeSharedSlackStatusTarget(shortcutMetadata!)).toEqual({
      v: 1,
      agentId: 'bot-a',
      integrationId: 'int-a',
      sessionKey: KEY
    })

    // The relay-forwarded native Stop is conversation-addressed like the shortcut above: the
    // connection resolves the session itself, so the frame's sessionKey is not the target.
    expect(
      await (daemon as any).handleRelayMsg(
        action({
          sessionKey: 'C1/T1',
          msgId: 'action-stop',
          userId: 'U1',
          payload: { kind: 'agent-session-stopped', channelId: 'C1', threadTs: 'T1' }
        }),
        () => {}
      )
    ).toEqual({ msgId: 'action-stop', accepted: true })
    expect(agentSessionStopped).toHaveBeenCalledWith('C1', 'T1', 'U1', false)
    // A forwarded archive says so, which closes the task the channel holds (auto-session-mode.md §6.8).
    await (daemon as any).handleRelayMsg(
      action({
        sessionKey: 'C1/C1',
        msgId: 'action-archive',
        userId: 'U1',
        payload: { kind: 'agent-session-stopped', channelId: 'C1', threadTs: 'C1', archived: true }
      }),
      () => {}
    )
    expect(agentSessionStopped).toHaveBeenLastCalledWith('C1', 'C1', 'U1', true)

    const permissionResolved = vi.fn()
    const permissionRequestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    await (daemon as any).store.createPermissionRequest({
      id: permissionRequestId,
      agentId: 'bot-a',
      sessionId: 'acp-1',
      createdAt: Date.now(),
      requesterId: 'U1',
      requesterName: 'Test User',
      command: 'Bash: pnpm test',
      status: 'pending',
      resolvedAt: null
    })
    ;(daemon as any).permissions.pendingApprovals.set(permissionRequestId, {
      kind: 'permission',
      agentId: 'bot-a',
      sessionId: 'acp-1',
      params: { options: [{ optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' }] },
      evaluationParams: {},
      chat: {
        facet: slackApprovalCards,
        conn: { updateBlocks, workspaceId: () => 'T1' },
        channel: 'C1',
        place: { integrationId: 'int-a', channel: 'C1' },
        ts: 'card-1'
      },
      resolve: permissionResolved
    })
    expect(
      await (daemon as any).handleRelayMsg(
        action({
          msgId: 'action-permission',
          payload: { kind: 'permission-choice', requestId: permissionRequestId, optionId: 'allow_once' }
        }),
        () => {}
      )
    ).toEqual({ msgId: 'action-permission', accepted: true })
    expect(permissionResolved).toHaveBeenCalledWith({ outcome: { outcome: 'selected', optionId: 'allow_once' } })

    const elicitationResolved = vi.fn()
    ;(daemon as any).permissions.pendingApprovals.set('elicit-1', {
      kind: 'question',
      agentId: 'bot-a',
      sessionId: 'acp-1',
      // The params a real entry carries: onAcpElicit only stores what built the card, and the
      // answer is now re-derived against it, so a schema-less stand-in is not a card at all.
      params: {
        mode: 'form',
        message: 'Pick one',
        requestedSchema: { type: 'object', properties: { language: { type: 'string', enum: ['TypeScript', 'Go'] } } }
      },
      card: {
        propName: 'language',
        kind: 'enum',
        // #1794 gap 6: the record names no platform — the Layer-2 facet that posted the card does.
        surface: 'chat',
        facet: slackElicitCards,
        conn: { updateBlocks, workspaceId: () => 'T1' },
        channel: 'C1',
        ts: 'card-2'
      },
      resolve: elicitationResolved
    })
    expect(
      await (daemon as any).handleRelayMsg(
        action({
          msgId: 'action-elicit',
          // A Slack card carries the option's POSITION, never its value (#1794).
          payload: { kind: 'elicitation-choice', requestId: 'elicit-1', value: elicitOptionToken(0) }
        }),
        () => {}
      )
    ).toEqual({ msgId: 'action-elicit', accepted: true })
    expect(elicitationResolved).toHaveBeenCalledWith({
      action: 'accept',
      content: { language: 'TypeScript' }
    })

    // An input-block card's one relayed verb: Confirm, carrying the fields the tapping reader's
    // own payload held, submitted through the re-derivation a button click takes.
    const multiResolved = vi.fn()
    ;(daemon as any).permissions.pendingApprovals.set('elicit-2', {
      kind: 'question',
      agentId: 'bot-a',
      sessionId: 'acp-1',
      params: {
        mode: 'form',
        message: 'Which checks?',
        requestedSchema: {
          type: 'object',
          properties: { checks: { type: 'array', items: { type: 'string', enum: ['lint', 'test'] }, minItems: 1 } }
        }
      },
      card: {
        propName: 'checks',
        kind: 'multi-enum',
        form: [
          {
            propName: 'checks',
            kind: 'multi-enum',
            options: [
              { value: 'lint', label: 'lint' },
              { value: 'test', label: 'test' }
            ],
            minItems: 1
          }
        ],
        // #1794 gap 6: the record names no platform — the Layer-2 facet that posted the card does.
        surface: 'chat',
        facet: slackElicitCards,
        conn: { updateBlocks, workspaceId: () => 'T1' },
        channel: 'C1',
        ts: 'card-3'
      },
      resolve: multiResolved
    })
    expect(
      await (daemon as any).handleRelayMsg(
        action({
          msgId: 'action-elicit-confirm',
          payload: {
            kind: 'elicitation-confirm',
            requestId: 'elicit-2',
            fields: { ac_elicit_f0: [elicitOptionToken(0), elicitOptionToken(1)] }
          }
        }),
        () => {}
      )
    ).toEqual({ msgId: 'action-elicit-confirm', accepted: true })
    expect(multiResolved).toHaveBeenCalledWith({ action: 'accept', content: { checks: ['lint', 'test'] } })

    // A DM approval card's click (slack-approval-dm.md §5.3) bypasses the in-conversation
    // session gate — its origin session may be webchat — and authorizes in the coordinator.
    // With no CP verify available in this harness it fails closed: admitted, not decided.
    const dmResolved = vi.fn()
    const dmRequestId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    ;(daemon as any).permissions.pendingApprovals.set(dmRequestId, {
      kind: 'permission',
      agentId: 'bot-a',
      sessionId: 'acp-2',
      params: { options: [{ optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' }] },
      evaluationParams: {},
      resolve: dmResolved,
      notify: {
        target: { integrationId: 'int-a', teamId: 'T1', userId: 'U1', consoleUserId: 'cu-1' },
        conn: { updateBlocks, workspaceId: () => 'T1' },
        channel: 'D1',
        ts: 'dm-card-1'
      }
    })
    expect(
      await (daemon as any).handleRelayMsg(
        action({
          sessionKey: 'webchat:conv-1',
          msgId: 'action-dm-permission',
          userId: 'U1',
          payload: { kind: 'permission-choice', requestId: dmRequestId, optionId: 'allow_once' }
        }),
        () => {}
      )
    ).toEqual({ msgId: 'action-dm-permission', accepted: true })
    expect(dmResolved).not.toHaveBeenCalled()

    const [triggerId, openedSessionKey, privateMetadata] = openStatusModal.mock.calls[0]!
    expect(triggerId).toBe('trig-1')
    expect(openedSessionKey).toBe(KEY)
    expect(decodeSharedSlackStatusTarget(privateMetadata!)).toEqual({
      v: 1,
      agentId: 'bot-a',
      integrationId: 'int-a',
      sessionKey: KEY
    })

    // HTTP interactions may be redelivered. A replayed receipt must
    // not consume the same trigger_id by opening a second modal.
    expect(await (daemon as any).handleRelayMsg(action(), () => {})).toEqual({ msgId: 'action-ok', accepted: true })
    expect(openStatusModal).toHaveBeenCalledTimes(2)

    const rejected = [
      action({ sessionKey: 'slack:C1:missing:bot-a', msgId: 'action-missing' }),
      action({ sessionKey: FOREIGN_KEY, msgId: 'action-foreign' }),
      action({ integrationId: 'int-other', msgId: 'action-integration-mismatch' })
    ]
    for (const msg of rejected) {
      expect(await (daemon as any).handleRelayMsg(msg, () => {})).toMatchObject({
        msgId: msg.msgId,
        accepted: false,
        reason: 'not_found'
      })
    }
    expect(openStatusModal).toHaveBeenCalledTimes(2)

    await daemon.stop()
  })

  it('handles shared Feishu card actions only through the exact local integration', async () => {
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blockingHost().host as any
    })
    await daemon.start()
    const agent = (daemon as any).agents.get('bot-a')
    agent.integrations = [
      {
        id: 'int-a',
        platform: 'feishu',
        core: { mode: 'shared', bindRules: [] },
        config: { appId: 'cli_http_app', appSecret: 'secret', region: 'lark' }
      }
    ]
    const response = { toast: { type: 'info' as const, content: 'Cancellation requested.' } }
    const handleCardAction = vi.fn(() => response)
    ;(daemon as any).fsConnByIntegration.set('int-a', { handleCardAction })

    const action: RdMsgPlatformAction = {
      source: 'platform_action',
      platformId: 'feishu',
      agentId: 'bot-a',
      sessionKey: 'feishu-action:om_card',
      msgId: 'feishu-action:one',
      botId: 'shared-bot',
      integrationId: 'int-a',
      payload: {
        context: { open_message_id: 'om_card', open_chat_id: 'oc_chat' },
        operator: { open_id: 'ou_human' },
        action: { tag: 'overflow', option: 'cancel', value: { action: 'agentconnect_reply' } }
      }
    }

    expect(await (daemon as any).handleRelayMsg(action, () => {})).toEqual({
      msgId: action.msgId,
      accepted: true,
      // §6.6: the generic opaque slot is the one answer (named slot retired).
      response
    })
    expect(handleCardAction).toHaveBeenCalledWith(action.payload)
    expect(
      await (daemon as any).handleRelayMsg(
        { ...action, msgId: 'feishu-action:wrong', integrationId: 'int-other' },
        () => {}
      )
    ).toMatchObject({ accepted: false, reason: 'not_found' })

    await daemon.stop()
  })

  it('adopts the first existing status line in a Slack thread', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)
    ;(conn as any).botId = 'B1'
    ;(conn as any).getThreadReplies = vi.fn(async () => [
      { sender: 'U1', ts: 'T1', text: 'hi', isBot: false, attachments: [] },
      {
        sender: 'B1',
        ts: '111.1',
        text: ':bar_chart: *old* - ctx 1.0k',
        isBot: true,
        chrome: true,
        chromeOwnerAgentId: 'bot-a',
        attachments: []
      },
      {
        sender: 'B1',
        ts: '222.2',
        text: ':bar_chart: *newer*',
        isBot: true,
        chrome: true,
        chromeOwnerAgentId: 'bot-a',
        attachments: []
      }
    ])

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(
      () =>
        expect(conn.updateBlocks).toHaveBeenCalledWith(
          'C1',
          '111.1',
          expect.any(Array),
          expect.stringContaining('opus-4.8'),
          true,
          undefined,
          'bot-a'
        ),
      WAIT
    )
    expect(conn.postBlocks).not.toHaveBeenCalled()
    expect(await (daemon as any).store.getStatusBarTs(SESSION_KEY)).toBe('111.1')

    release()
    await turn
    await daemon.stop()
  })

  it('never adopts a status line another Slack app authored — posts its own instead', async () => {
    // A shared multi-agent thread: each agent runs its own Slack app, and Slack only
    // lets a bot chat.update its own messages. Adopting the sibling's bar would fail
    // with cant_update_message on every usage tick (and show the wrong session's data).
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)
    ;(conn as any).botId = 'B-MINE'
    ;(conn as any).getThreadReplies = vi.fn(async () => [
      { sender: 'U1', ts: 'T1', text: 'hi', isBot: false, attachments: [] },
      {
        sender: 'B-OTHER',
        ts: '111.1',
        text: ':bar_chart: *sibling* - ctx 9k',
        isBot: true,
        chrome: true,
        chromeOwnerAgentId: 'bot-a',
        attachments: []
      }
    ])

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalled(), WAIT)
    expect(conn.updateBlocks.mock.calls.some((call) => call[1] === '111.1')).toBe(false)
    expect(await (daemon as any).store.getStatusBarTs(SESSION_KEY)).not.toBe('111.1')

    release()
    await turn
    await daemon.stop()
  })

  it('never adopts a sibling Agent status line when both share one Slack app', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)
    ;(conn as any).botId = 'B-SHARED'
    ;(conn as any).getThreadReplies = vi.fn(async () => [
      {
        sender: 'B-SHARED',
        ts: '111.1',
        text: ':bar_chart: *sibling* - ctx 9k',
        isBot: true,
        chrome: true,
        chromeOwnerAgentId: 'bot-b',
        attachments: []
      }
    ])

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalled(), WAIT)
    expect(conn.updateBlocks.mock.calls.some((call) => call[1] === '111.1')).toBe(false)
    expect(conn.postBlocks.mock.calls[0]?.[4]).toMatchObject({
      chrome: true,
      chromeOwnerAgentId: 'bot-a'
    })
    expect(await (daemon as any).store.getStatusBarTs(SESSION_KEY)).not.toBe('111.1')

    release()
    await turn
    await daemon.stop()
  })

  it('drops a persisted status-bar ts when Slack rejects the update, and reposts', async () => {
    // Heals rows poisoned by the pre-provenance adoption path: a foreign ts persisted
    // on the session keeps failing chat.update forever — after an explicit false the
    // ts must be discarded so a later status emit posts a fresh, editable bar.
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)

    // Turn 1: bar posted normally and its ts persisted.
    const turn1 = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(1), WAIT)
    release()
    await turn1
    const posted = await (daemon as any).store.getStatusBarTs(SESSION_KEY)
    expect(posted).toBeTruthy()

    // Turn 2: Slack rejects every edit of that ts (cant_update_message).
    ;(conn.updateBlocks as any).mockResolvedValue(false)
    const second = modelHost()
    ;(daemon as any).opts.hostFactory = () => second.host as any
    const turn2 = (daemon as any).dispatch('bot-a', dm('101', 'hi again'), 'int-a')
    await vi.waitFor(
      () =>
        expect(conn.updateBlocks).toHaveBeenCalledWith(
          'C1',
          posted,
          expect.anything(),
          expect.anything(),
          true,
          undefined,
          'bot-a'
        ),
      WAIT
    )
    // The dead ts is dropped and a later emit in the same turn posts a fresh bar.
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(2), WAIT)
    await vi.waitFor(async () => expect(await (daemon as any).store.getStatusBarTs(SESSION_KEY)).not.toBe(posted), WAIT)

    second.release()
    await turn2
    await daemon.stop()
  })

  it('fetchThreadHistory skips daemon chrome (metadata-marked + status-bar text) but keeps conversation', async () => {
    const { host } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)
    ;(conn as any).botId = 'B-X'
    ;(conn as any).getThreadReplies = vi.fn(async () => [
      { sender: 'U1', ts: '1.1', text: 'human msg', isBot: false, chrome: false, attachments: [] },
      {
        sender: 'B-X',
        ts: '2.2',
        text: 'a peer reply',
        isBot: true,
        agentAuthorId: 'bot-x',
        chrome: false,
        attachments: []
      },
      { sender: 'B-X', ts: '3.3', text: 'tool progress', isBot: true, chrome: true, attachments: [] },
      { sender: 'B-X', ts: '4.4', text: ':bar_chart: *opus* - ctx 1.0k', isBot: true, chrome: false, attachments: [] }
    ])

    const history = await (daemon as any).fetchThreadHistory('bot-a', 'C1', 'T1')

    // The metadata-marked chrome ('tool progress') and the status-bar-shaped text are dropped;
    // the human message and the peer's real reply survive.
    expect(history.map((h: any) => h.text)).toEqual(['human msg', 'a peer reply'])
    await daemon.stop()
  })

  it('posts the status bar at turn START even before the model is known (no modelOptions)', async () => {
    // blockingHost advertises no modelOptions → the model/usage is unknown at turn start.
    // The bar must still appear as soon as the turn begins (overflow + View), filling in
    // the model later via chat.update — regression for "no status bar until first message".
    const blocked = blockingHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => blocked.host as any
    })
    await daemon.start()
    const conn = routableWithBlocks(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    // Posted while the first prompt is STILL blocked — i.e. before any reply arrives.
    await vi.waitFor(() => expect(conn.postBlocks).toHaveBeenCalledTimes(1), WAIT)
    const blocks = conn.postBlocks.mock.calls[0]![1] as { type: string; accessory?: any }[]
    expect(blocks.find((b) => b.type === 'section')!.accessory.action_id).toBe('ac_more')

    blocked.release()
    await turn
    await daemon.stop()
  })

  it('the Configure modal (statusInfoForKey) carries the CP-provided View-session link', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(AGENT_IDENTITY),
      hostFactory: () => host as any
    })
    await daemon.start()
    routableWithBlocks(daemon)
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    // Simulate the CP sending its console origin on auth/ok (no local webAppUrl config).
    ;(daemon as any).cpWebAppUrl = 'https://console.example.com'

    const t1 = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)
    // The connection queries statusInfoForKey to build the modal; it resolves the deep link.
    const data = await (daemon as any).statusInfoForKey(SESSION_KEY)
    const outward = (await (daemon as any).store.getSessionByAcpId('acp-1'))!.sessionId
    expect(data.link).toBe(`https://console.example.com/sessions/${outward}?source=slack`)
    expect(data.info.models).toEqual(['opus-4.8', 'sonnet-5'])
    expect(data.identity).toMatchObject({
      name: AGENT_IDENTITY.displayName,
      agentUrl: 'https://console.example.com/agents/bot-a',
      iconUrl: AGENT_IDENTITY.iconUrl
    })
    // Born with the first-message fallback; a runtime title then replaces it.
    expect(data.identity.sessionTitle).toBe('hi')
    await (daemon as any).store.setSessionTitle(SESSION_KEY, 'Fix login flow')
    expect((await (daemon as any).statusInfoForKey(SESSION_KEY)).identity.sessionTitle).toBe('Fix login flow')
    // A stored title can carry raw `<@U…>` mentions (the first-message fallback does whenever
    // the message opens with a mention) — the DISPLAYED title rewrites them to `@name`.
    await (daemon as any).store.setDisplayName('U7', 'Fuyao', Date.now())
    await (daemon as any).store.setSessionTitle(SESSION_KEY, '<@U7> please review the auth change')
    expect((await (daemon as any).statusInfoForKey(SESSION_KEY)).identity.sessionTitle).toBe(
      '@Fuyao please review the auth change'
    )
    release()
    await t1
    await daemon.stop()
  })

  it('uses the local Web App default when neither local nor CP configuration provides an origin', async () => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
    ;(daemon as any).cfg = {}
    expect((daemon as any).sessionLink('acp-1')).toBe('http://localhost:3000/sessions/acp-1')
    expect((daemon as any).sessionLink('acp-1', 'slack')).toBe('http://localhost:3000/sessions/acp-1?source=slack')
    expect((daemon as any).sessionLink('acp-1', 'github')).toBe('http://localhost:3000/sessions/acp-1?source=github')
    expect((daemon as any).sessionLink('acp-1', 'lark')).toBe('http://localhost:3000/sessions/acp-1?source=lark')
    expect((daemon as any).sessionLink('acp-1', 'feishu')).toBe('http://localhost:3000/sessions/acp-1?source=feishu')
    expect((daemon as any).agentLink('bot-a')).toBe('http://localhost:3000/agents/bot-a')
  })

  it('uses the Feishu integration region as the session-link source hint', async () => {
    const daemon = new Daemon()
    ;(daemon as any).cfg = {}
    ;(daemon as any).agents.set('bot-a', {
      integrations: [
        {
          id: 'int-lark',
          platform: 'feishu',
          core: { mode: 'shared', bindRules: [] },
          config: { appId: 'cli_lark', appSecret: 'secret', region: 'lark' }
        }
      ]
    })

    const source = (daemon as any).sessionLinkSource('feishu', 'int-lark')
    expect(source).toBe('lark')
    expect((daemon as any).sessionLink('acp-1', source)).toBe('http://localhost:3000/sessions/acp-1?source=lark')
  })

  it('falls back to the probed runtime models when the persisted session is cold', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    routableWithBlocks(daemon)

    const key = SESSION_KEY
    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)
    release()
    await turn

    // An idle-reaped adapter no longer owns the persisted ACP id, while the
    // daemon-wide probe result still carries the runtime's model choices.
    host.hasSession.mockReturnValue(false)
    ;(host.modelOptions as any).mockReturnValue(null)
    ;(daemon as any).runtimeFacts.models.set('claude', ['default', 'opus[1m]', 'sonnet', 'haiku'])

    const fallback = (await (daemon as any).statusInfoForKey(key)).info
    expect(fallback.model).toBe('default')
    expect(fallback.models).toEqual(['default', 'opus[1m]', 'sonnet', 'haiku'])

    await (daemon as any).store.setModelOverride(key, 'opus[1m]')
    const info = (await (daemon as any).statusInfoForKey(key)).info
    expect(info.model).toBe('opus[1m]')
    expect(info.models).toEqual(['default', 'opus[1m]', 'sonnet', 'haiku'])
    await daemon.stop()
  })

  it('leaves no transcript row for an unattributed stop (host respawn / agent removal)', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    routableWithBlocks(daemon)

    const turn = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)
    // `stop` is also the lifecycle reason for a respawn or a removal — no person raised it,
    // so it must not narrate itself into the conversation.
    await (daemon as any).interruptTurn('bot-a', SESSION_KEY, 'stop', 'acp-1')

    const store = (daemon as any).store
    const rows = await store.transcriptSince(
      {
        transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
        coordinate: 'T1',
        sessionKey: 'slack:C1:T1:bot-a',
        agentId: 'bot-a'
      },
      null
    )
    expect(rows.filter((row: any) => row.text.includes('Turn stopped'))).toEqual([])

    release()
    await turn
    await daemon.stop()
  })

  it('handleStatusAction routes set-model / cancel by session key', async () => {
    const { host, release } = modelHost()
    const daemon = new Daemon({
      slackAppFactory: fakeSlackAppFactory(),
      root: scaffold(),
      hostFactory: () => host as any
    })
    await daemon.start()
    ;(daemon as any).agents.get('bot-a').chatActions = 'settings'
    routableWithBlocks(daemon)
    const store = (daemon as any).store
    const key = SESSION_KEY

    const t1 = (daemon as any).dispatch('bot-a', dm('100', 'hi'), 'int-a')
    await vi.waitFor(() => expect(hasPending(daemon, 'acp-1')).toBe(true), WAIT)

    // set-model: sticky override persisted + applied live to the running session.
    await (daemon as any).commands.handleStatusAction({ kind: 'set-model', sessionKey: key, model: 'sonnet-5' })
    expect(await store.getModelOverride(key)).toBe('sonnet-5')
    expect(host.setSessionModel).toHaveBeenCalledWith('acp-1', 'sonnet-5')

    // cancel: interrupts the in-flight turn WITHOUT muting, and records WHO — this is the
    // native Stop's path (agentSessionStopped raises the same action with the clicker).
    await (daemon as any).commands.handleStatusAction({
      kind: 'cancel',
      sessionKey: key,
      actor: { userId: 'U7', name: 'Ada' }
    })
    expect(host.cancel).toHaveBeenCalledWith('acp-1')
    expect(await store.isSessionMuted(key)).toBe(false)
    const rows = await store.transcriptSince(
      {
        transcriptChannel: transcriptChannelKey('C1', TRANSPORT_SCOPE),
        coordinate: 'T1',
        sessionKey: 'slack:C1:T1:bot-a',
        agentId: 'bot-a'
      },
      null
    )
    expect(rows.filter((row: any) => row.text.includes('Turn cancelled')).map((row: any) => row.text)).toEqual([
      '🛑 Turn cancelled by Ada.'
    ])

    release()
    await t1
    await daemon.stop()
  })
})

describe('Slack shared-bot thread displacement', () => {
  // A shared bot's thread runs ONE agent at a time: admitting a turn for a NEW message routed
  // to another session cancels the sibling's in-flight turn. Same-message siblings (one
  // fan-out, several recipients) coexist untouched. The displaced turn is marked so its
  // teardown leaves the status slot to its successor, whose admission-time `processing`
  // is then the slot's last write — no detached re-assert exists to race it.
  const conn = () => ({ setStatus: vi.fn() })
  const sibling = (over: Record<string, unknown> = {}) => ({
    conn: over.conn,
    entry: { msg: { msgId: (over.msgId as string) ?? 'm1' } } as Record<string, unknown>,
    plan: {
      platform: 'slack',
      sessionKey: 'slack:C1:T1:bot-b',
      channel: 'C1',
      statusThread: 'T1',
      ...(over.plan as Record<string, unknown>)
    }
  })
  const incoming = (c: unknown, over: Record<string, unknown> = {}) => ({
    conn: c,
    platform: 'slack',
    sessionKey: 'slack:C1:T1:bot-a',
    channel: 'C1',
    statusThread: 'T1',
    msgId: 'm2',
    ...over
  })

  const displaced = async (admitted: any, siblings: any[]) => {
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
    const cancel = vi.fn(async () => true)
    ;(daemon as any).commands.cancelSessionByKey = cancel
    for (const [i, entry] of siblings.entries()) (daemon as any).pending.set(`sibling-${i}`, entry)
    await (daemon as any).cancelDisplacedSlackTurns(admitted)
    return cancel
  }

  it('cancels the sibling a NEW message displaces and hands it the status slot', async () => {
    const c = conn()
    const previous = sibling({ conn: c })
    const cancel = await displaced(incoming(c), [previous])
    expect(cancel).toHaveBeenCalledExactlyOnceWith('slack:C1:T1:bot-b')
    // Marked: the displaced turn's teardown must not settle the slot — the successor's
    // admission `processing` is already the last write, so nothing re-asserts here.
    expect(previous.entry.displacedByNewerTurn).toBe(true)
    expect(c.setStatus).not.toHaveBeenCalled()
  })

  it('marks every displaced sibling before the first cancellation await', async () => {
    const c = conn()
    const first = sibling({ conn: c })
    const second = sibling({ conn: c, plan: { sessionKey: 'slack:C1:T1:bot-c' } })
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
    const marksAtFirstCancel: unknown[] = []
    ;(daemon as any).commands.cancelSessionByKey = vi.fn(async () => {
      // A sibling finishing inside this await must already see its mark, or its own
      // settlement would write over the successor's admission-time processing.
      if (marksAtFirstCancel.length === 0)
        marksAtFirstCancel.push(first.entry.displacedByNewerTurn, second.entry.displacedByNewerTurn)
      return true
    })
    ;(daemon as any).pending.set('s-1', first)
    ;(daemon as any).pending.set('s-2', second)
    await (daemon as any).cancelDisplacedSlackTurns(incoming(c))
    expect(marksAtFirstCancel).toEqual([true, true])
  })

  it('leaves same-message fan-out siblings alone (one delivery, several recipients)', async () => {
    const c = conn()
    const peer = sibling({ conn: c })
    const cancel = await displaced(incoming(c, { msgId: 'm1' }), [peer])
    expect(cancel).not.toHaveBeenCalled()
    expect(peer.entry.displacedByNewerTurn).toBeUndefined()
    expect(c.setStatus).not.toHaveBeenCalled()
  })

  it('touches nothing across connections, conversations, platforms, or its own session', async () => {
    const c = conn()
    const siblings = [
      sibling({ conn: c, msgId: 'm3', plan: { sessionKey: 'slack:C1:T1:bot-a' } }), // its own session
      sibling({ conn: conn() }), // another bot
      sibling({ conn: c, plan: { sessionKey: 'slack:C1:T9:bot-b', statusThread: 'T9' } }), // another thread
      sibling({ conn: c, plan: { sessionKey: 'webchat:C1:T1:bot-b', platform: 'webchat' } }) // another platform
    ]
    const cancel = await displaced(incoming(c), siblings)
    expect(cancel).not.toHaveBeenCalled()
    expect(siblings.some((sib) => sib.entry.displacedByNewerTurn)).toBe(false)
    expect(c.setStatus).not.toHaveBeenCalled()
  })
})

describe('Slack status-slot settlement', () => {
  // Slack keeps ONE agent-session status slot per (app, channel, thread) while fan-out runs
  // several sibling turns against it. When a turn leaves the slot, settlement re-asserts the
  // newest surviving sibling's `processing` (the row keeps naming who is still working, and a
  // pending "Stopping…" resolves into it); only an empty thread transitions to `active`.
  const settle = (pendings: any[], exclude?: string) => {
    const c = { setStatus: vi.fn() }
    const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
    for (const [i, over] of pendings.entries())
      (daemon as any).pending.set(`p-${i}`, {
        conn: c,
        outputSuppressed: over.outputSuppressed,
        plan: {
          platform: 'slack',
          channel: 'C1',
          statusThread: 'T1',
          sessionKey: over.key,
          statusOptions: { username: over.name, sessionKey: over.key },
          ...(over.plan as Record<string, unknown>)
        }
      })
    ;(daemon as any).settleSlackSlot(c, 'C1', 'T1', exclude)
    return c.setStatus
  }

  it("re-asserts the newest surviving sibling's processing under its own identity", () => {
    const setStatus = settle(
      [
        { key: 'k-a', name: 'Agent A' },
        { key: 'k-b', name: 'Agent B' }
      ],
      'k-b'
    )
    expect(setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', 'is thinking…', {
      username: 'Agent A',
      sessionKey: 'k-a'
    })
  })

  it('clears only when no live sibling remains — suppressed and excluded turns do not count', () => {
    const setStatus = settle(
      [
        { key: 'k-a', outputSuppressed: 'cancel' },
        { key: 'k-b' },
        { key: 'k-c', plan: { statusThread: 'T9' } } // another thread
      ],
      'k-b'
    )
    expect(setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '', undefined)
  })

  describe('a running delegated task', () => {
    const turn = (c: unknown, key: string, thread = 'T1') => ({
      conn: c,
      plan: {
        platform: 'slack',
        agentId: 'a1',
        integrationId: 'i1',
        channel: 'C1',
        thread,
        statusThread: thread,
        sessionKey: key,
        statusOptions: { username: 'Agent A', sessionKey: key }
      }
    })
    const withTask = (state: string | undefined | Error, statusThread = 'T1') => {
      const c = { setStatus: vi.fn(async () => true) }
      const daemon = new Daemon({ slackAppFactory: fakeSlackAppFactory(), root: scaffold() })
      const get = vi.fn(async () => {
        if (state instanceof Error) throw state
        return state === undefined ? undefined : { state }
      })
      ;(daemon as any).store = { assistantSubsessions: { get } }
      const parent = turn(c, 'parent')
      parent.plan.statusThread = statusThread
      ;(daemon as any).pending.set('p-0', parent)
      ;(daemon as any).holdSlackForTask('child', 'parent')
      ;(daemon as any).pending.clear()
      return { c, daemon, get }
    }
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

    it.each(['T1', 'C1'])('keeps lifecycle slot %s working after the delegating turn ends', async (statusThread) => {
      const { c, daemon } = withTask('open', statusThread)
      ;(daemon as any).settleSlackSlot(c, 'C1', statusThread, 'parent')
      await flush()
      expect(c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', statusThread, 'is thinking…', {
        username: 'Agent A',
        sessionKey: 'child'
      })
    })

    it('clears once the task has left open, and a stopped task does not hold its own thread', async () => {
      const ended = withTask('done')
      ;(ended.daemon as any).settleSlackSlot(ended.c, 'C1', 'T1', 'parent')
      await flush()
      expect(ended.c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '', undefined)
      const stopped = withTask('open')
      ;(stopped.daemon as any).settleSlackSlot(stopped.c, 'C1', 'T1', 'child')
      await flush()
      expect(stopped.c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '', undefined)
    })

    it('treats a missing row as ended, and keeps the hold when the row cannot be read', async () => {
      const gone = withTask(undefined)
      ;(gone.daemon as any).settleSlackSlot(gone.c, 'C1', 'T1', 'parent')
      await flush()
      expect(gone.c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '', undefined)
      expect((gone.daemon as any).taskSlackHolds.size).toBe(0)
      const unreadable = withTask(new Error('store down'))
      await (unreadable.daemon as any).releaseEndedTaskSlackHolds()
      expect(unreadable.c.setStatus).not.toHaveBeenCalled()
      expect((unreadable.daemon as any).taskSlackHolds.size).toBe(1)
    })

    it('settles the thread a task leaves when a round is asked for from another thread', async () => {
      const { c, daemon } = withTask('open')
      ;(daemon as any).pending.set('p-2', turn(c, 'parent', 'T2'))
      ;(daemon as any).holdSlackForTask('child', 'parent')
      await flush()
      expect(c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '', undefined)
      expect((daemon as any).taskSlackHolds.get('child').thread).toBe('T2')
    })

    it("releases the thread's held tasks to a Stop, for its own integrations only", () => {
      const { daemon } = withTask('open')
      expect((daemon as any).stopTaskSlackHolds({ channel: 'C1', thread: 'T9' }, ['i1'])).toEqual([])
      expect((daemon as any).stopTaskSlackHolds({ channel: 'C1', thread: 'T1' }, ['i2'])).toEqual([])
      expect((daemon as any).stopTaskSlackHolds({ channel: 'C1', thread: 'T1' }, ['i1'])).toEqual(['child'])
      expect((daemon as any).taskSlackHolds.size).toBe(0)
    })

    it('leaves the slot to a turn admitted while the task row was read', async () => {
      const { c, daemon } = withTask('done')
      ;(daemon as any).settleSlackSlot(c, 'C1', 'T1', 'parent')
      ;(daemon as any).pending.set('p-1', turn(c, 'next'))
      await flush()
      expect(c.setStatus).not.toHaveBeenCalled()
    })

    it('releases an ended task on the sweep and every hold on shutdown', async () => {
      const { c, daemon } = withTask('failed')
      await (daemon as any).releaseEndedTaskSlackHolds()
      expect(c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '', undefined)
      const live = withTask('open')
      await (live.daemon as any).clearTaskSlackHolds()
      expect(live.c.setStatus).toHaveBeenCalledExactlyOnceWith('C1', 'T1', '')
      expect((live.daemon as any).taskSlackHolds.size).toBe(0)
      const busy = withTask('open')
      ;(busy.daemon as any).pending.set('p-1', turn(busy.c, 'next'))
      await (busy.daemon as any).clearTaskSlackHolds()
      expect(busy.c.setStatus).not.toHaveBeenCalled()
    })
  })
})
