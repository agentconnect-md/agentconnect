// A restricted agent answers only its linked editors on every path a person's message takes; anyone else who addresses it is told once.
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHAT_ACCESS_V1_FEATURE, CHAT_ACTOR_V1_FEATURE, type RdMsgIm } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { CHAT_ACTOR_DENY_TTL_MS } from '../src/agents/chat-actor.js'
import { CHAT_LINK_HINT, chatAccessRefusalText } from '../src/agents/chat-actions.js'
import { diffAgents } from '../src/reconciler/reconciler.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { WAIT } from './wait-support.js'

/** Linked to an editor of the agent. */
const EDITOR = 'U-EDITOR'
/** Linked to a console account that cannot edit the agent. */
const MEMBER = 'U-MEMBER'
/** Linked to no console account. */
const STRANGER = 'U-STRANGER'
/** Linked to someone the agent's sharing lets only chat. */
const CHATTER = 'U-CHATTER'

const NO_ACCESS = 'You don’t have access to this agent.'
const UNLINKED = `${NO_ACCESS}\nIf you have been given access, link this account under Sign-in methods in your console Profile and try again. Otherwise, ask an Agent editor.`
const UNAVAILABLE =
  "Who you are can't be checked right now, so this agent can't answer you here. Try again in a moment."

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-access-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } }
    })
  )
  for (const id of ['bot-a', 'bot-b']) {
    const dir = join(root, 'agents', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'agent.json'),
      JSON.stringify({
        id,
        name: id,
        status: 'active',
        runtime: 'claude',
        workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
        integrations: [],
        output: { mode: 'medium' }
      })
    )
  }
  return root
}

/** A fake ACP host recording each prompt by its agent; a prompt waits while `hold` is set. */
function recordingHost() {
  const prompts: { agent: string; text: string }[] = []
  const steered: string[] = []
  let hold: Promise<void> | undefined
  let sessions = 0
  const state = { steering: false }
  const factory = (agent: { id: string }) => ({
    start: vi.fn(async () => {}),
    newSession: vi.fn(async () => `acp-${agent.id}-${++sessions}`),
    prompt: vi.fn(async (_sid: string, blocks: { text?: string }[]) => {
      prompts.push({ agent: agent.id, text: blocks.map((b) => b.text ?? '').join('|') })
      if (hold) await hold
      return 'end_turn'
    }),
    steeringSupported: () => state.steering,
    steer: vi.fn(async (_sid: string, blocks: { text?: string }[]) => {
      steered.push(blocks.map((b) => b.text ?? '').join('|'))
      return 'steered'
    }),
    cancel: vi.fn(async () => {}),
    stop: vi.fn(async () => {})
  })
  return {
    prompts,
    steered,
    get steering() {
      return state.steering
    },
    set steering(on: boolean) {
      state.steering = on
    },
    factory,
    saw: (agent: string, text: string) => prompts.some((p) => p.agent === agent && p.text.includes(text)),
    hold(): () => void {
      let release!: () => void
      hold = new Promise<void>((resolve) => (release = resolve))
      return () => {
        hold = undefined
        release()
      }
    }
  }
}

// 'legacy' is a control plane that predates the `access` reply.
type CpMode = 'up' | 'down' | 'legacy'

/** A started daemon with bot-a (restricted unless told otherwise) and bot-b on one Slack app, and a control plane that knows who edits bot-a. */
async function world(opts: { access?: 'conversation' | 'restricted' } = {}) {
  const host = recordingHost()
  const daemon: any = new Daemon({
    slackAppFactory: fakeSlackAppFactory(),
    root: scaffold(),
    hostFactory: (agent) => host.factory(agent) as any
  })
  await daemon.start()
  const conn = {
    workspaceId: vi.fn(() => 'T1'),
    setStatus: vi.fn(async () => {}),
    postMessage: vi.fn(async () => {}),
    postChrome: vi.fn(async () => {}),
    postEphemeral: vi.fn(async () => true),
    getChannelInfo: vi.fn(async (id: string) => ({ id })),
    getUserProfile: vi.fn(async (id: string) => ({ id }))
  }
  const integration = (id: string, botUserId: string) => ({
    id,
    platform: 'slack',
    core: { bindRules: [{ match: { kind: 'mention' } }, { match: { kind: 'dm' } }] },
    config: { botToken: 'b', appToken: 'p', botUserId }
  })
  const a = daemon.agents.get('bot-a')
  a.integrations = [integration('int-a', 'UBOTA')]
  a.chatAccess = opts.access ?? 'restricted'
  daemon.agents.get('bot-b').integrations = [integration('int-b', 'UBOTB')]
  daemon.connByIntegration.set('int-a', conn)
  daemon.connByIntegration.set('int-b', conn)
  daemon.botUserIds['int-a'] = 'UBOTA'
  daemon.botUserIds['int-b'] = 'UBOTB'
  const editors = new Set([EDITOR])
  let mode: CpMode = 'up'
  const asked: string[] = []
  const approvalRoute = vi.fn(async (payload: { requestId: string; verify?: { userId: string } }) => {
    const userId = payload.verify!.userId
    asked.push(userId)
    if (mode === 'down') throw new Error('control plane unreachable')
    const access = mode === 'legacy' ? {} : { access: editors.has(userId) || userId === CHATTER }
    return editors.has(userId)
      ? { requestId: payload.requestId, allowed: true, ...access }
      : { requestId: payload.requestId, allowed: false, linked: userId !== STRANGER, ...access }
  })
  // Every other control-plane call the ingress makes is a no-op here.
  daemon.cpClient = new Proxy(
    { supportsServerFeature: (f: string) => f === CHAT_ACTOR_V1_FEATURE, approvalRoute },
    {
      get: (target, prop) => (prop in target ? (target as any)[prop] : prop === 'then' ? undefined : () => undefined)
    }
  )
  const told = (user: string): string[] =>
    conn.postEphemeral.mock.calls.filter((c: unknown[]) => c[1] === user).map((c: unknown[]) => c[2] as string)
  const said = (): string[] => conn.postChrome.mock.calls.map((c: unknown[]) => c[1] as string)
  return {
    daemon,
    host,
    conn,
    asked,
    editors,
    told,
    said,
    cpDown: () => (mode = 'down'),
    cpLegacy: () => (mode = 'legacy'),
    stop: async () => await daemon.stop()
  }
}

let seq = 0
/** A person's Slack message in C1; `mention` names the bots it @-mentions, `dm` makes it a direct message. */
function slack(
  sender: string,
  text: string,
  o: { mention?: string[]; dm?: boolean; thread?: string; bot?: boolean; channel?: string } = {}
) {
  const ts = `${100 + ++seq}.000100`
  const channel = o.channel ?? (o.dm ? 'D1' : 'C1')
  return {
    msgId: `slack:${channel}:${ts}`,
    traceId: ts,
    source: 'user' as const,
    platform: 'slack' as const,
    channel,
    thread: o.thread ?? ts,
    sender: { id: sender, isBot: o.bot === true },
    text,
    mentionedBots: o.mention ?? [],
    isDm: o.dm === true,
    ...(o.dm ? { trigger: 'dm' as const } : {})
  }
}

const settle = async () => await new Promise((resolve) => setTimeout(resolve, 50))

describe('an agent that answers only people with access', () => {
  it('advertises its enforcement to the control plane', async () => {
    const w = await world()
    expect(w.daemon.registrationFeatures()).toContain(CHAT_ACCESS_V1_FEATURE)
    await w.stop()
  })

  it('leaves an agent that answers everyone untouched, without asking the control plane', async () => {
    const w = await world({ access: 'conversation' })
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> hello from a member', { mention: ['UBOTA'] }), ['int-a'])
    await w.daemon.onInboundOutcome(slack(STRANGER, 'hi in private', { dm: true }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'hello from a member')).toBe(true), WAIT)
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'hi in private')).toBe(true), WAIT)
    expect(w.asked).toEqual([])
    expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    await w.stop()
  })

  it.each([
    ['a linked editor', EDITOR, undefined],
    ['a member who cannot edit it', MEMBER, NO_ACCESS],
    ['someone with no linked account', STRANGER, UNLINKED]
  ] as const)('judges a mention in a channel from %s', async (_who, sender, refusal) => {
    const w = await world()
    await w.daemon.onInboundOutcome(slack(sender, '<@UBOTA> please look', { mention: ['UBOTA'] }), ['int-a'])
    if (refusal === undefined) {
      await vi.waitFor(() => expect(w.host.saw('bot-a', 'please look')).toBe(true), WAIT)
      expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    } else {
      // Told privately, once, beside the message; no turn starts.
      await vi.waitFor(() => expect(w.told(sender)).toEqual([refusal]), WAIT)
      await settle()
      expect(w.host.prompts).toEqual([])
      expect(w.told(sender)).toHaveLength(1)
    }
    expect(w.asked).toEqual([sender])
    await w.stop()
  })

  it('refuses everyone while the control plane cannot be asked, and asks again next time', async () => {
    const w = await world()
    w.cpDown()
    await w.daemon.onInboundOutcome(slack(EDITOR, '<@UBOTA> first', { mention: ['UBOTA'] }), ['int-a'])
    await w.daemon.onInboundOutcome(slack(EDITOR, '<@UBOTA> second', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.told(EDITOR)).toEqual([UNAVAILABLE, UNAVAILABLE]), WAIT)
    expect(w.host.prompts).toEqual([])
    expect(w.asked.length).toBeGreaterThanOrEqual(2)
    await w.stop()
  })

  it.each([
    ['a member who cannot edit it', MEMBER, NO_ACCESS],
    ['someone with no linked account', STRANGER, UNLINKED]
  ] as const)('answers a direct message from %s in the DM itself', async (_who, sender, refusal) => {
    const w = await world()
    await w.daemon.onInboundOutcome(slack(sender, 'are you there', { dm: true }), ['int-a'])
    await vi.waitFor(() => expect(w.said()).toEqual([refusal]), WAIT)
    expect(w.conn.postChrome).toHaveBeenCalledWith('D1', refusal, { threadTs: undefined })
    expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    await settle()
    expect(w.host.prompts).toEqual([])
    await w.stop()
  })

  it('takes a direct message from an editor', async () => {
    const w = await world()
    await w.daemon.onInboundOutcome(slack(EDITOR, 'a private ask', { dm: true }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'a private ask')).toBe(true), WAIT)
    expect(w.said()).toEqual([])
    await w.stop()
  })

  it('drops a thread follow-up from someone without access silently, and keeps it as context only', async () => {
    const w = await world()
    const opener = slack(EDITOR, '<@UBOTA> start a thread', { mention: ['UBOTA'] })
    await w.daemon.onInboundOutcome(opener, ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'start a thread')).toBe(true), WAIT)
    await vi.waitFor(() => expect(w.daemon.inflight.size).toBe(0), WAIT)
    const outcome = await w.daemon.onInboundOutcome(
      slack(MEMBER, 'a follow-up nobody asked for', { thread: opener.thread }),
      ['int-a']
    )
    expect(outcome).toEqual({ kind: 'rejected', reason: 'gated' })
    await settle()
    expect(w.host.saw('bot-a', 'a follow-up nobody asked for')).toBe(false)
    expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    expect(w.conn.postChrome).not.toHaveBeenCalled()
    await w.stop()
  })

  it('lets a refused message neither discard a running turn’s answer nor reach its replacement prompt', async () => {
    const w = await world()
    const release = w.host.hold()
    const opener = slack(EDITOR, '<@UBOTA> long job', { mention: ['UBOTA'] })
    await w.daemon.onInboundOutcome(opener, ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'long job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(
      slack(MEMBER, '<@UBOTA> do something else', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS]), WAIT)
    release()
    await vi.waitFor(() => expect(w.daemon.inflight.size).toBe(0), WAIT)
    await settle()
    // The answer landed as it was: no regeneration, and the refused words were never prompted.
    expect(w.host.prompts).toHaveLength(1)
    expect(w.host.saw('bot-a', 'do something else')).toBe(false)
    expect(await w.daemon.store.listInboxBySessionKeyFifo()).toEqual([])
    await w.stop()
  })

  it('still lets an editor’s message discard the running answer, and prompts only theirs', async () => {
    const w = await world()
    const release = w.host.hold()
    const opener = slack(EDITOR, '<@UBOTA> long job', { mention: ['UBOTA'] })
    await w.daemon.onInboundOutcome(opener, ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'long job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(
      slack(MEMBER, '<@UBOTA> do something else', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    await w.daemon.onInboundOutcome(
      slack(EDITOR, '<@UBOTA> and then this', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS]), WAIT)
    release()
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'and then this')).toBe(true), WAIT)
    await settle()
    expect(w.host.prompts).toHaveLength(2)
    expect(w.host.prompts[1]!.text).toContain('(new thread messages)')
    expect(w.host.prompts[1]!.text).toContain('and then this')
    expect(w.host.prompts[1]!.text).not.toContain('do something else')
    await w.stop()
  })

  it('judges a refreshed row it has no arrival verdict for by its sender, and fails closed where the row cannot say', async () => {
    const w = await world()
    const plan = { agentId: 'bot-a', platform: 'slack', channel: 'C1', integrationId: 'int-a' }
    const row = (sender: string, ts: string) => ({ channel: 'C1', ts, sender, text: 'hi' })
    const kept = await w.daemon.chatAccessContext(plan, [
      row(MEMBER, '1.1'),
      row(EDITOR, '1.2'),
      row('bot-b', '1.3'),
      row(CHATTER, '1.6')
    ])
    expect(kept.map((r: { sender: string }) => r.sender)).toEqual([EDITOR, 'bot-b', CHATTER])
    // A platform that matches people by a cross-app id holds none on the row.
    const lark = await w.daemon.chatAccessContext({ ...plan, platform: 'feishu' }, [row(EDITOR, '1.4')])
    expect(lark).toEqual([])
    // An agent that answers everyone keeps every row, without asking.
    w.daemon.agents.get('bot-a').chatAccess = 'conversation'
    const rows = [row(STRANGER, '1.5')]
    expect(w.daemon.chatAccessContext(plan, rows)).toBe(rows)
    await w.stop()
  })

  it('steers only an editor’s message into a running turn', async () => {
    const w = await world()
    w.host.steering = true
    const release = w.host.hold()
    const opener = slack(EDITOR, '<@UBOTA> steerable job', { mention: ['UBOTA'] })
    await w.daemon.onInboundOutcome(opener, ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'steerable job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(
      slack(MEMBER, '<@UBOTA> steer it my way', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    await w.daemon.onInboundOutcome(
      slack(EDITOR, '<@UBOTA> steer it this way', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    await vi.waitFor(() => expect(w.host.steered.some((t) => t.includes('steer it this way'))).toBe(true), WAIT)
    expect(w.host.steered.some((t) => t.includes('steer it my way'))).toBe(false)
    expect(w.told(MEMBER)).toEqual([NO_ACCESS])
    release()
    await w.stop()
  })

  it('takes `!stop` from an editor only', async () => {
    const w = await world()
    const release = w.host.hold()
    await w.daemon.onInboundOutcome(slack(EDITOR, 'a long private job', { dm: true, thread: 'T9' }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'a long private job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(slack(MEMBER, '!stop', { dm: true, thread: 'T9' }), ['int-a'])
    await vi.waitFor(() => expect(w.said()).toEqual([NO_ACCESS]), WAIT)
    expect(w.conn.postMessage).not.toHaveBeenCalledWith(
      'D1',
      expect.stringContaining('Stopped'),
      'T9',
      expect.anything()
    )
    await w.daemon.onInboundOutcome(slack(EDITOR, '!stop', { dm: true, thread: 'T9' }), ['int-a'])
    await vi.waitFor(
      () =>
        expect(w.conn.postMessage).toHaveBeenCalledWith(
          'D1',
          expect.stringContaining('Stopped'),
          'T9',
          expect.anything()
        ),
      WAIT
    )
    release()
    await w.stop()
  })

  it('refuses a bot that is no verified agent, telling it nothing and asking no one', async () => {
    const w = await world()
    const outcome = await w.daemon.onInboundOutcome(
      slack('B-OTHER', '<@UBOTA> automated ping', { mention: ['UBOTA'], bot: true }),
      ['int-a']
    )
    expect(outcome.kind).toBe('rejected')
    await settle()
    expect(w.host.prompts).toEqual([])
    expect(w.asked).toEqual([])
    expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    await w.stop()
  })

  it('judges each agent in a multi-agent thread on its own', async () => {
    const w = await world()
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> <@UBOTB> both of you', { mention: ['UBOTA', 'UBOTB'] }), [
      'int-a',
      'int-b'
    ])
    await vi.waitFor(() => expect(w.host.saw('bot-b', 'both of you')).toBe(true), WAIT)
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS]), WAIT)
    await settle()
    expect(w.host.saw('bot-a', 'both of you')).toBe(false)
    await w.stop()
  })

  it('takes a refused person once the refusal lapses and they have access', async () => {
    const w = await world()
    const realNow = w.daemon.clock.now.bind(w.daemon.clock)
    let skew = 0
    vi.spyOn(w.daemon.clock, 'now').mockImplementation(() => realNow() + skew)
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> first try', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS]), WAIT)
    w.editors.add(MEMBER)
    // Still refused while the refusal is remembered.
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> second try', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS, NO_ACCESS]), WAIT)
    skew = CHAT_ACTOR_DENY_TTL_MS
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> third try', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'third try')).toBe(true), WAIT)
    expect(w.asked.filter((u) => u === MEMBER)).toHaveLength(2)
    await w.stop()
  })

  it('asks again as soon as the agent’s access setting changes', async () => {
    const w = await world()
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> before', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS]), WAIT)
    // A flip of the setting alone is a roster change, whose reconcile drops the agent's remembered verdicts.
    const before = w.daemon.agents.get('bot-a')
    const after = { ...before, chatAccess: 'conversation' }
    expect(diffAgents([after], new Map([['bot-a', before]])).toChange.map((c) => c.agent.id)).toEqual(['bot-a'])
    w.daemon.chatActors.forgetAgent('bot-a')
    w.daemon.agents.set('bot-a', after)
    await w.daemon.onInboundOutcome(slack(MEMBER, '<@UBOTA> after', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'after')).toBe(true), WAIT)
    await w.stop()
  })

  it('refuses a relay-forwarded message at the last hop, as an Off conversation is', async () => {
    const w = await world()
    const frame = (sender: string, text: string): RdMsgIm => {
      const payload = slack(sender, text, { mention: ['UBOTA'] })
      return {
        source: 'im',
        agentId: 'bot-a',
        sessionKey: `slack:C1:${payload.thread}`,
        msgId: payload.msgId,
        botId: '11111111-1111-4111-8111-111111111111',
        integrationId: 'int-a',
        chatId: 'C1',
        trustedRouteVia: 'mention',
        payload
      } as RdMsgIm
    }
    const refused = await w.daemon.handleRelayMsg(frame(MEMBER, '<@UBOTA> over the relay'), () => {})
    expect(refused).toEqual({
      msgId: expect.any(String),
      accepted: true,
      reason: 'rejected',
      routeAdmission: 'rejected',
      recoverable: false
    })
    await vi.waitFor(() => expect(w.told(MEMBER)).toEqual([NO_ACCESS]), WAIT)
    const taken = await w.daemon.handleRelayMsg(frame(EDITOR, '<@UBOTA> an editor over the relay'), () => {})
    expect(taken.accepted).toBe(true)
    expect(taken.reason).toBeUndefined()
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'an editor over the relay')).toBe(true), WAIT)
    expect(w.host.saw('bot-a', 'over the relay|')).toBe(false)
    await w.stop()
  })

  it('backs every path up at dispatch, and lets an agent’s own delivery through', async () => {
    const w = await world()
    const msg = slack(MEMBER, 'straight to dispatch', { mention: ['UBOTA'] })
    expect(await w.daemon.dispatch('bot-a', msg, 'int-a')).toBeNull()
    await settle()
    expect(w.host.prompts).toEqual([])
    // A verified agent's delivery carries its call metadata and takes the call policy, not this setting.
    const call = { callFrom: 'bot-b', hopCount: 1, deliveryId: 'd-1', platformOrigin: true }
    void w.daemon.dispatch('bot-a', slack('UBOTB', 'from a peer agent', { bot: true }), 'int-a', undefined, call)
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'from a peer agent')).toBe(true), WAIT)
    await w.stop()
  })
})

describe('a person the agent’s sharing lets only chat', () => {
  it('is answered on a mention and in a direct message', async () => {
    const w = await world()
    await w.daemon.onInboundOutcome(slack(CHATTER, '<@UBOTA> a chat-only ask', { mention: ['UBOTA'] }), ['int-a'])
    await w.daemon.onInboundOutcome(slack(CHATTER, 'a chat-only DM', { dm: true }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'a chat-only ask')).toBe(true), WAIT)
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'a chat-only DM')).toBe(true), WAIT)
    expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    expect(w.said()).toEqual([])
    // One answer serves every check for that person.
    expect(w.asked).toEqual([CHATTER])
    await w.stop()
  })

  it('steers a running turn, and its thread message is kept by the turn’s refresh', async () => {
    const w = await world()
    w.host.steering = true
    const release = w.host.hold()
    const opener = slack(EDITOR, '<@UBOTA> long job', { mention: ['UBOTA'] })
    await w.daemon.onInboundOutcome(opener, ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'long job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(
      slack(CHATTER, '<@UBOTA> chat-only steer', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    await vi.waitFor(() => expect(w.host.steered.some((t) => t.includes('chat-only steer'))).toBe(true), WAIT)
    release()
    await w.stop()
  })

  it('queues behind a running turn and its message reaches the replacement prompt', async () => {
    const w = await world()
    const release = w.host.hold()
    const opener = slack(EDITOR, '<@UBOTA> long job', { mention: ['UBOTA'] })
    await w.daemon.onInboundOutcome(opener, ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'long job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(
      slack(CHATTER, '<@UBOTA> chat-only follow-up', { mention: ['UBOTA'], thread: opener.thread }),
      ['int-a']
    )
    release()
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'chat-only follow-up')).toBe(true), WAIT)
    await settle()
    expect(w.host.prompts[1]!.text).toContain('(new thread messages)')
    expect(w.conn.postEphemeral).not.toHaveBeenCalled()
    await w.stop()
  })

  it('may `!stop` the agent', async () => {
    const w = await world()
    const release = w.host.hold()
    await w.daemon.onInboundOutcome(slack(EDITOR, 'a long private job', { dm: true, thread: 'T8' }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'a long private job')).toBe(true), WAIT)
    await w.daemon.onInboundOutcome(slack(CHATTER, '!stop', { dm: true, thread: 'T8' }), ['int-a'])
    await vi.waitFor(
      () =>
        expect(w.conn.postMessage).toHaveBeenCalledWith(
          'D1',
          expect.stringContaining('Stopped'),
          'T8',
          expect.anything()
        ),
      WAIT
    )
    expect(w.said()).toEqual([])
    release()
    await w.stop()
  })

  it('is refused by a control plane that predates the access reply, which keeps editors only', async () => {
    const w = await world()
    w.cpLegacy()
    await w.daemon.onInboundOutcome(slack(CHATTER, '<@UBOTA> before the roles', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.told(CHATTER)).toEqual([NO_ACCESS]), WAIT)
    await w.daemon.onInboundOutcome(slack(EDITOR, '<@UBOTA> an editor still', { mention: ['UBOTA'] }), ['int-a'])
    await vi.waitFor(() => expect(w.host.saw('bot-a', 'an editor still')).toBe(true), WAIT)
    expect(w.host.saw('bot-a', 'before the roles')).toBe(false)
    await w.stop()
  })
})

describe('the refusal text', () => {
  it('says each verdict, telling an unlinked person with access, not only an editor, to link', () => {
    expect(chatAccessRefusalText('not-editor')).toBe(NO_ACCESS)
    expect(chatAccessRefusalText('unlinked')).toBe(UNLINKED)
    expect(chatAccessRefusalText('unavailable')).toBe(UNAVAILABLE)
    // A chat action, which only an editor takes, keeps its own editor's hint.
    expect(chatAccessRefusalText('unlinked')).not.toContain(CHAT_LINK_HINT)
    expect(CHAT_LINK_HINT).toBe(
      'If you are an Agent editor, link this account under Sign-in methods in your console Profile and try again. Otherwise, ask an Agent editor.'
    )
  })
})
