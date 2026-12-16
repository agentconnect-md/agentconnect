// A restricted agent takes card answers and chat actions only from people with access, whatever the integration's chat authority.
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { CreateElicitationRequest, RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'
import { CHAT_ACTOR_V1_FEATURE } from '@agentconnect.md/protocol'
import { CHAT_LINK_HINT } from '../src/agents/chat-actions.js'
import { FakeClock } from '@agentconnect.md/connection'
import { Daemon } from '../src/daemon.js'
import { WorkBoundary } from '../src/messages/message-boundary.js'
import { TerminalOutputFolder } from '../src/session/terminal-output-folder.js'
import { SlackConnection } from '../src/slack/connection.js'
import { TelegramConnection, type InlineButton } from '../src/telegram/connection.js'
import { elicitOptionToken } from '../src/slack/render.js'
import { telegramElicitData } from '../src/platforms/telegram/elicit-card.js'
import { LocalStore } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const AGENT = 'agent-1'
const EDITOR = 'U-EDITOR'
const MEMBER = 'U-MEMBER'
const NO_ACCESS = 'You don’t have access to this agent.'

const permission = {
  sessionId: 's1',
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
  ],
  toolCall: { toolCallId: 'tc-1', title: 'Write example.txt' }
} as unknown as RequestPermissionRequest

/** Linked to someone the agent's sharing lets only chat. */
const CHATTER = 'U-CHATTER'
/** A chat account linked to no console account. */
const UNLINKED_USER = 'U-UNLINKED'

/** A control plane that knows one editor and one chat-only person; every other member is linked but has no access. */
function controlPlane() {
  const asked: string[] = []
  const approvalRoute = vi.fn(async (payload: { requestId: string; verify?: { userId: string } }) => {
    const userId = payload.verify?.userId
    if (userId) asked.push(userId)
    return userId === EDITOR
      ? { requestId: payload.requestId, allowed: true, displayName: 'Ed', access: true }
      : {
          requestId: payload.requestId,
          allowed: false,
          linked: userId !== UNLINKED_USER,
          access: userId === CHATTER
        }
  })
  return {
    asked,
    client: { supportsServerFeature: (f: string) => f === CHAT_ACTOR_V1_FEATURE, approvalRoute }
  }
}

/** A daemon holding one live Slack turn in C1 of an agent whose integration does not sync permissions. */
async function slackWorld(access: 'conversation' | 'restricted') {
  const clock = new FakeClock(1_000_000)
  const daemon: any = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null, clock })
  daemon.cfg = { ...(daemon.cfg ?? {}), webAppUrl: 'https://console.example.test' }
  const store = await LocalStore.open({ database: SqliteAsyncDatabase.adopt(new DatabaseSync(':memory:')) })
  daemon.store = store
  const integration = {
    id: 'int-1',
    platform: 'slack',
    core: {
      mode: 'direct',
      bindRules: [],
      mutedChannels: [],
      gated: false,
      sessionModes: [],
      externalChannels: [],
      decisions: { bindings: [], definitions: [] },
      chatAuthority: 'participants'
    }
  }
  daemon.agents.set(AGENT, {
    id: AGENT,
    name: 'Butler',
    chatActions: 'approve',
    chatAccess: access,
    integrations: [integration]
  })
  const conn = Object.create(SlackConnection.prototype)
  let ts = 0
  conn.postBlocks = vi.fn(async () => `ts-${++ts}`)
  conn.updateBlocks = vi.fn(async () => true)
  conn.postEphemeral = vi.fn(async () => true)
  conn.memberName = vi.fn(async (user: string) => `Name of ${user}`)
  conn.workspaceId = () => 'T1'
  conn.openDirectMessage = vi.fn(async (user: string) => `D-${user}`)
  conn.isFullMember = vi.fn(async () => true)
  daemon.connByIntegration.set('int-1', conn)
  const cp = controlPlane()
  daemon.cpClient = cp.client
  daemon.enqueueApply = () => {}
  daemon.pending.set(JSON.stringify([AGENT, 's1']), {
    plan: {
      platform: 'slack',
      agentId: AGENT,
      agentName: 'Butler',
      integrationId: 'int-1',
      sessionKey: 'slack:C1:100.1:agent-1',
      requesterId: EDITOR,
      channel: 'C1',
      thread: '100.1',
      transcriptChannel: 'C1',
      statusThread: '100.1',
      sessionThread: '100.1',
      isDm: false,
      approvalSurfaceSuppressed: false
    },
    entry: { msg: { source: 'user', text: 'please write it', sender: { id: EDITOR, isBot: false } } },
    conn,
    hostKey: AGENT,
    outwardSessionId: 'sid-1',
    chrome: {},
    reply: { text: '', attemptText: '', attemptAnswerUpdates: [] },
    signals: { applyChain: Promise.resolve() },
    approval: { waitMs: 0, depth: 0 },
    builtinSystemToolCallIds: new Set<string>(),
    conv: { onUpdate: () => [], hasBuffered: () => false },
    rec: { onUpdate: () => [] },
    termOut: new TerminalOutputFolder(),
    workBoundary: new WorkBoundary()
  })
  const permissions = daemon.permissions
  const told = (user: string): string[] =>
    conn.postEphemeral.mock.calls.filter((c: unknown[]) => c[1] === user).map((c: unknown[]) => c[2] as string)
  const onlyRequest = (): string => [...permissions.pendingApprovals.keys()][0]
  const click = (requestId: string, userId: string) =>
    permissions.handlePermissionChoice({ requestId, optionId: 'allow', actor: { userId } })
  return { daemon, store, conn, cp, permissions, told, onlyRequest, click }
}

describe('a card click on an agent that answers only people with access', () => {
  it('takes an approval only from an editor, though the integration lets everyone answer', async () => {
    const w = await slackWorld('restricted')
    const decided = vi.fn()
    void w.permissions.onAcpPermission(AGENT, 's1', permission).then(decided)
    await vi.waitFor(() => expect(w.conn.postBlocks).toHaveBeenCalled())
    const id = w.onlyRequest()
    await w.click(id, MEMBER)
    expect(w.told(MEMBER)).toEqual(['Only an Agent editor can answer this request.'])
    expect(decided).not.toHaveBeenCalled()
    await w.click(id, EDITOR)
    await vi.waitFor(() =>
      expect(decided).toHaveBeenCalledWith({ outcome: { outcome: 'selected', optionId: 'allow' } })
    )
    await w.store.close()
  })

  it('leaves an agent that answers everyone taking anyone’s click, without asking', async () => {
    const w = await slackWorld('conversation')
    const decided = vi.fn()
    void w.permissions.onAcpPermission(AGENT, 's1', permission).then(decided)
    await vi.waitFor(() => expect(w.conn.postBlocks).toHaveBeenCalled())
    await w.click(w.onlyRequest(), MEMBER)
    await vi.waitFor(() => expect(decided).toHaveBeenCalled())
    expect(w.cp.asked).toEqual([])
    await w.store.close()
  })

  it('refuses a stop from the session’s controls to someone without access', async () => {
    const w = await slackWorld('restricted')
    const key = 'slack:C1:100.1:agent-1'
    await w.store.upsertSession({ key, agentId: AGENT, platform: 'slack', channel: 'C1', thread: '100.1' } as any)
    // A turn owns the key, so a Stop would interrupt it.
    w.daemon.inflight.add(key)
    const cancel = vi.spyOn(w.daemon.commands, 'cancelSessionByKey').mockResolvedValue(true)
    const refused = await w.daemon.commands.handleStatusAction({
      kind: 'cancel',
      sessionKey: key,
      actor: { userId: MEMBER }
    })
    expect(refused).toMatchObject({ text: NO_ACCESS })
    expect(cancel).not.toHaveBeenCalled()
    expect(
      await w.daemon.commands.handleStatusAction({ kind: 'cancel', sessionKey: key, actor: { userId: EDITOR } })
    ).toBeUndefined()
    expect(cancel).toHaveBeenCalledTimes(1)
    // An archived channel is a platform lifecycle event: its sessions are cancelled whoever archived it.
    expect(
      await w.daemon.commands.handleStatusAction({
        kind: 'cancel',
        sessionKey: key,
        actor: { userId: MEMBER },
        lifecycle: true
      })
    ).toBeUndefined()
    expect(cancel).toHaveBeenCalledTimes(2)
    await w.store.close()
  })

  it('judges a Stop while the turn is still starting, before its session row exists', async () => {
    const w = await slackWorld('restricted')
    const key = 'slack:C1:200.1:agent-1'
    // The cold head owns the key from the gate alone: no session row yet.
    w.daemon.inflight.add(key)
    w.daemon.activeGateEntries.set(key, {
      agentId: AGENT,
      integrationId: 'int-1',
      msg: { channel: 'C1', thread: '200.1', platform: 'slack' }
    })
    const interrupt = vi.spyOn(w.daemon, 'interruptTurn').mockResolvedValue(undefined)
    const stop = async (userId: string, lifecycle = false) =>
      await w.daemon.commands.handleStatusAction({
        kind: 'cancel',
        sessionKey: key,
        actor: { userId },
        ...(lifecycle ? { lifecycle: true as const } : {})
      })
    expect(await stop(MEMBER)).toMatchObject({ text: NO_ACCESS, channel: 'C1', thread: '200.1' })
    expect(interrupt).not.toHaveBeenCalled()
    expect(await stop(EDITOR)).toBeUndefined()
    expect(interrupt).toHaveBeenCalledTimes(1)
    // An archive's cancel in the same window still goes through, whoever archived the channel.
    expect(await stop(MEMBER, true)).toBeUndefined()
    expect(interrupt).toHaveBeenCalledTimes(2)
    await w.store.close()
  })

  it('refuses a Stop of a starting turn whose integration cannot be told', async () => {
    const w = await slackWorld('restricted')
    const key = 'slack:C1:300.1:agent-1'
    w.daemon.inflight.add(key)
    w.daemon.activeGateEntries.set(key, { agentId: AGENT, msg: { channel: 'C1', platform: 'slack' } })
    const interrupt = vi.spyOn(w.daemon, 'interruptTurn').mockResolvedValue(undefined)
    expect(
      await w.daemon.commands.handleStatusAction({ kind: 'cancel', sessionKey: key, actor: { userId: EDITOR } })
    ).toMatchObject({ text: expect.stringContaining("can't be checked") })
    expect(interrupt).not.toHaveBeenCalled()
    await w.store.close()
  })
})

const CONV = '-100\u001ftelegram:bot-a'
const QUESTION = {
  sessionId: 's1',
  mode: 'form',
  message: 'Which note?',
  requestedSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }
} as unknown as CreateElicitationRequest
const BRANCH = {
  sessionId: 's1',
  mode: 'form',
  message: 'Which branch?',
  requestedSchema: {
    type: 'object',
    properties: { branch: { type: 'string', enum: ['main', 'develop'] } },
    required: ['branch']
  }
} as unknown as CreateElicitationRequest

/** A Telegram turn of a restricted agent, whose question cards anyone in the group could answer before. */
function telegramWorld(access: 'conversation' | 'restricted') {
  const daemon: any = new Daemon({ slackAppFactory: fakeSlackAppFactory(), sandboxMechanism: null })
  daemon.store = {
    getSessionByAcpIdForAgent: () => ({ triggeredBy: EDITOR }),
    getDisplayNames: () => new Map(),
    upsertElicit: vi.fn(async () => {})
  }
  daemon.agents.set(AGENT, {
    id: AGENT,
    name: 'Butler',
    chatActions: 'talk',
    chatAccess: access,
    integrations: [{ id: 'int-t', platform: 'telegram', core: { bindRules: [], chatAuthority: 'participants' } }]
  })
  const cp = controlPlane()
  daemon.cpClient = cp.client
  const conn = Object.create(TelegramConnection.prototype)
  const prompts: string[] = []
  conn.postCard = async (_c: string, _t: string, _b: InlineButton[][]) => '4242'
  const edits: string[] = []
  conn.editCard = async (_c: string, _id: number, text: string) => void edits.push(text)
  conn.postPrompt = async () => {
    prompts.push('box')
    return String(5150 + prompts.length - 1)
  }
  conn.deleteMessage = async () => true
  conn.answerCallback = async () => {}
  daemon.pending.set(JSON.stringify([AGENT, 's1']), {
    plan: {
      platform: 'telegram',
      agentId: AGENT,
      integrationId: 'int-t',
      sessionKey: 'k1',
      requesterId: EDITOR,
      channel: '-100',
      transcriptChannel: CONV,
      statusThread: 'T1',
      agentName: 'agent',
      isDm: false,
      approvalSurfaceSuppressed: false
    },
    hostKey: AGENT,
    outwardSessionId: 'sess-1',
    conn,
    turnState: {},
    chrome: {},
    reply: { text: '', attemptText: '', attemptAnswerUpdates: [] },
    signals: { applyChain: Promise.resolve() },
    approval: { waitMs: 0, depth: 0 },
    builtinSystemToolCallIds: new Set<string>(),
    conv: { onUpdate: () => [], hasBuffered: () => false },
    rec: { onUpdate: () => [] },
    termOut: new TerminalOutputFolder(),
    workBoundary: new WorkBoundary()
  })
  daemon.enqueueApply = () => {}
  const raise = async (req: CreateElicitationRequest) => {
    const result = daemon.permissions.onAcpElicit(AGENT, 's1', req)
    await vi.waitFor(() => expect(daemon.permissions.pendingApprovals.size).toBe(1))
    const requestId = [...daemon.permissions.pendingApprovals.keys()][0] as string
    await vi.waitFor(() => expect(daemon.permissions.pendingApprovals.get(requestId).card.ts).toBe('4242'))
    return { requestId, result }
  }
  const tap = async (requestId: string, token: string, userId: string) =>
    await daemon.handleTelegramCallback(
      { id: `cb-${token}`, data: telegramElicitData(requestId, token), channel: '-100', messageId: 4242, userId },
      conn
    )
  return { daemon, cp, raise, tap, edits, prompts }
}

describe('a person a restricted agent’s sharing lets only chat', () => {
  it('is refused an approval with the approval’s own wording, which an editor answers', async () => {
    const w = await slackWorld('restricted')
    const decided = vi.fn()
    void w.permissions.onAcpPermission(AGENT, 's1', permission).then(decided)
    await vi.waitFor(() => expect(w.conn.postBlocks).toHaveBeenCalled())
    const id = w.onlyRequest()
    await w.click(id, CHATTER)
    expect(w.told(CHATTER)).toEqual(['Only an Agent editor can answer this request.'])
    // An unlinked person refused an approval keeps the approval's own wording.
    await w.click(id, UNLINKED_USER)
    expect(w.told(UNLINKED_USER)).toEqual([
      'Only an Agent editor can answer this request, from a chat account linked to their console account. If that is you, link this account under Sign-in methods in your console Profile and try again.'
    ])
    expect(decided).not.toHaveBeenCalled()
    await w.click(id, EDITOR)
    await vi.waitFor(() => expect(decided).toHaveBeenCalled())
    await w.store.close()
  })

  it('may use Stop, but not change a runtime setting, which an editor may', async () => {
    const w = await slackWorld('restricted')
    w.daemon.agents.get(AGENT).chatActions = 'settings'
    const key = 'slack:C1:100.1:agent-1'
    await w.store.upsertSession({ key, agentId: AGENT, platform: 'slack', channel: 'C1', thread: '100.1' } as any)
    w.daemon.inflight.add(key)
    const cancel = vi.spyOn(w.daemon.commands, 'cancelSessionByKey').mockResolvedValue(true)
    const setModel = vi.spyOn(w.daemon.commands, 'setModelByKey').mockResolvedValue(true)
    const act = async (kind: 'cancel' | 'set-model', userId: string) =>
      await w.daemon.commands.handleStatusAction({ kind, sessionKey: key, actor: { userId }, model: 'm-2' })
    expect(await act('cancel', CHATTER)).toBeUndefined()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(await act('set-model', CHATTER)).toMatchObject({
      text: expect.stringContaining('Only an Agent editor can change runtime settings')
    })
    expect(setModel).not.toHaveBeenCalled()
    expect(await act('set-model', EDITOR)).toBeUndefined()
    expect(setModel).toHaveBeenCalledTimes(1)
    // An unlinked person is told to link if they have access when refused a Stop, and keeps the editor's hint for a setting.
    expect(await act('cancel', UNLINKED_USER)).toMatchObject({
      text: 'You don’t have access to this agent.\nIf you have been given access, link this account under Sign-in methods in your console Profile and try again. Otherwise, ask an Agent editor.'
    })
    expect(await act('set-model', UNLINKED_USER)).toMatchObject({ text: expect.stringContaining(CHAT_LINK_HINT) })
    await w.store.close()
  })

  it('may decline a capability request and approve a proposal, which share the access check', async () => {
    const w = await slackWorld('restricted')
    expect(await w.daemon.hasChatAccess(AGENT, 'int-1', { userId: CHATTER })).toBe(true)
    expect(await w.daemon.hasChatAccess(AGENT, 'int-1', { userId: MEMBER })).toBe(false)
    expect(await w.daemon.hasChatAccess(AGENT, 'int-1', { userId: EDITOR })).toBe(true)
    await w.store.close()
  })
})

describe('a question card of an agent that answers only people with access', () => {
  it('takes an answer from a person who can only chat', async () => {
    const w = telegramWorld('restricted')
    const { requestId, result } = await w.raise(BRANCH)
    await w.daemon.permissions.handleElicitChoice({
      requestId,
      value: elicitOptionToken(0),
      actor: { userId: CHATTER }
    })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main' } })
  })

  it('settles from a typed answer only when an editor typed it', async () => {
    const w = telegramWorld('restricted')
    const { requestId, result } = await w.raise(QUESTION)
    await w.tap(requestId, 'ed', EDITOR)
    const reply = (userId: string, text: string) =>
      w.daemon.permissions.claimElicitReply({
        conversation: CONV,
        replyTo: '5150',
        text,
        actor: { userId, isBot: false }
      })
    // Not an answer: it goes on to routing, which refuses it, and the box stays open for an editor.
    expect(await reply(MEMBER, 'from a member')).toBe(false)
    expect(w.daemon.permissions.pendingApprovals.size).toBe(1)
    expect(await reply(EDITOR, 'from the editor')).toBe(true)
    await expect(result).resolves.toEqual({ action: 'accept', content: { note: 'from the editor' } })
  })

  it('takes a tapped answer only from an editor, and hands the refusal back to the tap', async () => {
    const w = telegramWorld('restricted')
    const { requestId, result } = await w.raise(BRANCH)
    expect(
      await w.daemon.permissions.handleElicitChoice({
        requestId,
        value: elicitOptionToken(1),
        actor: { userId: MEMBER }
      })
    ).toBe(NO_ACCESS)
    expect(w.daemon.permissions.pendingApprovals.size).toBe(1)
    await w.daemon.permissions.handleElicitChoice({ requestId, value: elicitOptionToken(1), actor: { userId: EDITOR } })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'develop' } })
    expect(w.cp.asked).toEqual([MEMBER, EDITOR])
  })

  it('lets nobody without access fill in a form a tap at a time, or open its answer box', async () => {
    const w = telegramWorld('restricted')
    const checks = {
      ...BRANCH,
      requestedSchema: {
        type: 'object',
        properties: { checks: { type: 'array', items: { type: 'string', enum: ['lint', 'test'] } } },
        required: ['checks']
      }
    } as unknown as CreateElicitationRequest
    const { requestId, result } = await w.raise(checks)
    await w.tap(requestId, elicitOptionToken(0), MEMBER)
    await w.tap(requestId, 'ok', MEMBER)
    expect(w.edits).toEqual([])
    expect(w.daemon.permissions.pendingApprovals.size).toBe(1)
    await w.tap(requestId, elicitOptionToken(1), EDITOR)
    expect(w.edits).toHaveLength(1)
    await w.tap(requestId, 'ok', EDITOR)
    await expect(result).resolves.toEqual({ action: 'accept', content: { checks: ['test'] } })
  })

  it('opens a typed answer box only for someone with access', async () => {
    const w = telegramWorld('restricted')
    const { requestId } = await w.raise(QUESTION)
    await w.tap(requestId, 'ed', MEMBER)
    expect(w.prompts).toEqual([])
    await w.tap(requestId, 'ed', EDITOR)
    expect(w.prompts).toEqual(['box'])
  })

  it('leaves anyone’s answer standing for an agent that answers everyone', async () => {
    const w = telegramWorld('conversation')
    const { requestId, result } = await w.raise(BRANCH)
    await w.daemon.permissions.handleElicitChoice({ requestId, value: elicitOptionToken(0), actor: { userId: MEMBER } })
    await expect(result).resolves.toEqual({ action: 'accept', content: { branch: 'main' } })
    expect(w.cp.asked).toEqual([])
  })
})
