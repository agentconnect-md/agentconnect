// WeCom's approval card: a button card answered by a tap, closed under a tap's req_id, and closed at its next tap once settled elsewhere.
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk/unstable'
import { FakeClock, WireError } from '@agentconnect.md/connection'
import type { ArtifactGeneralAccess, ArtifactShareReq } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { WorkBoundary } from '../src/messages/message-boundary.js'
import { TerminalOutputFolder } from '../src/session/terminal-output-folder.js'
import { shareArtifact } from '../src/mcp/ops/artifacts.js'
import type { SessionContext } from '../src/mcp/ops/context.js'
import { JOIN_ANSWER_REFUSED, JOIN_ASK_TIMEOUT_MS } from '../src/permissions/join-confirmation.js'
import { LocalStore, sessionKey } from '../src/store/local-store.js'
import { SqliteAsyncDatabase } from '../src/store/sqlite-async-database.js'
import { WECOM_CARD_UPDATE_WINDOW_MS, WeComConnection } from '../src/platforms/wecom/connection.js'
import { weComApprovalCard, weComApprovalLabels } from '../src/platforms/wecom/approval-card.js'
import { weComCardTap } from '../src/platforms/wecom/elicit-card.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'
import { FakeWeComServer, quietLog, type SentFrame } from './fakes/wecom-server.js'

const BOT = 'aibot-example'
const AGENT = 'agent-1'
const INT = 'int-wecom'
const CHAT = 'chat-example-group'

const permission = (count = 3): RequestPermissionRequest =>
  ({
    sessionId: 's1',
    options: [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ...Array.from({ length: Math.max(0, count - 3) }, (_, i) => ({
        optionId: `extra-${i}`,
        name: `Extra ${i}`,
        kind: 'allow_once'
      }))
    ].slice(0, count),
    toolCall: { toolCallId: 'tc-1', title: 'Write example.txt' }
  }) as unknown as RequestPermissionRequest

const connections: WeComConnection[] = []
const stores: LocalStore[] = []
afterEach(async () => {
  for (const conn of connections.splice(0)) await conn.stop()
  for (const store of stores.splice(0)) await store.close()
})

async function world(opts: { level?: 'talk' | 'approve'; onTap?: () => void; timers?: FakeClock } = {}) {
  const server = new FakeWeComServer()
  const daemon: any = new Daemon({
    slackAppFactory: fakeSlackAppFactory(),
    sandboxMechanism: null,
    ...(opts.timers ? { clock: opts.timers } : {})
  })
  daemon.cfg = { ...(daemon.cfg ?? {}), webAppUrl: 'https://console.example.test' }
  const store = await LocalStore.open({ database: SqliteAsyncDatabase.adopt(new DatabaseSync(':memory:')) })
  stores.push(store)
  daemon.store = store
  const int = {
    id: INT,
    platform: 'wecom',
    core: {
      mode: 'direct',
      bindRules: [],
      mutedChannels: [] as string[],
      gated: false,
      sessionModes: [],
      externalChannels: [],
      decisions: { bindings: [], definitions: [] }
    },
    config: { botId: BOT, secret: 'secret-placeholder' }
  }
  const agent = { id: AGENT, name: 'Butler', chatActions: opts.level ?? 'approve', integrations: [int] }
  daemon.agents.set(AGENT, agent)
  const clock = { now: 1_700_000_000_000 }
  const picks: unknown[] = []
  const conn = new WeComConnection(
    { botId: BOT, secret: 'secret-placeholder', integrations: [{ agentId: AGENT, integrationId: INT }] },
    {
      onMessage: () => {},
      onElicitChoice: (a) => daemon.permissions.handleElicitCardTap(a),
      onPermissionChoice: async (a) => {
        picks.push(a)
        opts.onTap?.()
        return await daemon.connectionReconcilerHost().handlePermissionPick(a)
      },
      log: quietLog,
      createSocket: server.createSocket,
      now: () => clock.now
    }
  )
  connections.push(conn)
  await conn.start()
  daemon.pending.set(JSON.stringify([AGENT, 's1']), {
    plan: {
      platform: 'wecom',
      agentId: AGENT,
      agentName: 'Butler',
      integrationId: INT,
      sessionKey: `wecom:${CHAT}:group:${AGENT}`,
      requesterId: 'user-alice',
      channel: CHAT,
      thread: 'group',
      transcriptChannel: CHAT,
      statusThread: 'group',
      sessionThread: 'group',
      isDm: false,
      approvalSurfaceSuppressed: false
    },
    entry: { msg: { source: 'user', text: 'please write it', sender: { id: 'user-alice', isBot: false } } },
    conn,
    egress: conn,
    hostKey: AGENT,
    acpSessionId: 's1',
    outwardSessionId: 'sid-1',
    turnState: { conn, channel: CHAT, msgId: 'msg-group-0001' },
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
  const applied: any[] = []
  daemon.enqueueApply = (_p: unknown, action: unknown) => void applied.push(action)
  const sends = (msgtype: string): SentFrame[] =>
    server.last.frames('aibot_send_msg').filter((f) => f.body?.msgtype === msgtype)
  return {
    server,
    daemon,
    int,
    agent,
    clock,
    picks,
    permissions: daemon.permissions,
    cards: () => sends('template_card'),
    markdown: () => sends('markdown').map((f) => (f.body!.markdown as { content: string }).content),
    updates: (): SentFrame[] => server.last.frames('aibot_respond_update_msg'),
    notices: () => applied.filter((a) => a.kind === 'notice').map((a) => a.text as string),
    onlyRequest: (): string => [...daemon.permissions.pendingApprovals.keys()][0]
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve))
}

describe('the WeCom approval card', () => {
  it('reads an approval tap apart from a question tap', () => {
    const body = (taskId: string, key: string) => ({
      from: { userid: 'user-alice' },
      event: { eventtype: 'template_card_event', template_card_event: { task_id: taskId, event_key: key } }
    })
    expect(weComCardTap(body('aca-req-1', 'o2'))).toEqual({
      kind: 'approval',
      taskId: 'aca-req-1',
      requestId: 'req-1',
      option: 2,
      userId: 'user-alice'
    })
    expect(weComCardTap(body('acq-b-req-1', 'o2'))).toMatchObject({ kind: 'question', requestId: 'req-1' })
  })

  it('offers up to six options as buttons, numbering names alike once clipped and naming an empty one by position', () => {
    const ask = (params: RequestPermissionRequest) => weComApprovalCard({ requestId: 'req-1', params })
    expect(ask(permission(6))).not.toBeNull()
    expect(ask(permission(7))).toBeNull()
    expect(weComApprovalLabels(['Allow', ''])).toEqual(['Allow', 'Option 2'])
    expect(weComApprovalLabels(['Always allow', 'Always allow'])).toEqual(['1. Always allow', '2. Always allow'])
  })

  it('sends the card for a pending approval', async () => {
    const w = await world()
    void w.permissions.onAcpPermission(AGENT, 's1', permission())
    await vi.waitFor(() => expect(w.cards()).toHaveLength(1))
    const id = w.onlyRequest()
    expect(w.cards()[0]!.body).toEqual({
      chatid: CHAT,
      chat_type: 2,
      msgtype: 'template_card',
      template_card: {
        card_type: 'button_interaction',
        main_title: { title: '🔒 Permission requested' },
        sub_title_text: 'Write example.txt',
        button_list: [
          { text: 'Always allow', key: 'o0' },
          { text: 'Allow', key: 'o1' },
          { text: 'Deny', key: 'o2' }
        ],
        task_id: `aca-${id}`
      }
    })
    expect(w.notices()).toEqual([])
  })

  it.each([
    [1, 'allow', '✅ Allow'],
    [2, 'deny', '🚫 Deny']
  ])('takes a tap on option %i as the decision and closes the card under the tap', async (option, id, mark) => {
    const w = await world()
    const decided = w.permissions.onAcpPermission(AGENT, 's1', permission())
    await vi.waitFor(() => expect(w.cards()).toHaveLength(1))
    const requestId = w.onlyRequest()
    const taskId = `aca-${requestId}`
    w.server.last.cardTap('tap-req-1', { taskId, key: `o${option}`, chatid: CHAT, userid: 'user-alice' })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: id } })
    expect(w.picks).toEqual([{ requestId, option, ts: taskId, actor: { userId: 'user-alice' } }])
    await vi.waitFor(() => expect(w.updates()).toHaveLength(1))
    const update = w.updates()[0]!
    expect(update.headers.req_id).toBe('tap-req-1')
    expect(update.body).toMatchObject({
      response_type: 'update_template_card',
      template_card: { card_type: 'text_notice', task_id: taskId }
    })
    expect((update.body!.template_card as { main_title: { title: string } }).main_title.title).toContain(mark)
    expect(w.markdown()).toEqual([])
  })

  it('asks with a card, and takes an answer, when option names clash once clipped', async () => {
    const w = await world()
    const clash = permission(2)
    ;(clash.options[0] as { name: string }).name = 'Allow this command for the session'
    ;(clash.options[1] as { name: string }).name = 'Allow this command for the project'
    const decided = w.permissions.onAcpPermission(AGENT, 's1', clash)
    await vi.waitFor(() => expect(w.cards()).toHaveLength(1))
    const card = w.cards()[0]!.body!.template_card as { button_list: { text: string; key: string }[] }
    expect(card.button_list.map((b) => b.key)).toEqual(['o0', 'o1'])
    expect(new Set(card.button_list.map((b) => b.text)).size).toBe(2)
    w.server.last.cardTap('tap-req-1', { taskId: `aca-${w.onlyRequest()}`, key: 'o1', chatid: CHAT })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
  })

  it('changes nothing for a tapper core refuses, and says so in the card’s conversation once per card', async () => {
    const w = await world()
    void w.permissions.onAcpPermission(AGENT, 's1', permission())
    await vi.waitFor(() => expect(w.cards()).toHaveLength(1))
    w.agent.chatActions = 'talk'
    const taskId = `aca-${w.onlyRequest()}`
    w.server.last.cardTap('tap-req-1', { taskId, key: 'o1', chatid: CHAT, userid: 'user-bob' })
    await vi.waitFor(() => expect(w.markdown()).toHaveLength(1))
    expect(w.markdown()[0]).toContain('Only an Agent editor can answer this request')
    expect(w.server.last.frames('aibot_send_msg').at(-1)!.body).toMatchObject({ chatid: CHAT, chat_type: 2 })
    w.server.last.cardTap('tap-req-2', { taskId, key: 'o1', chatid: CHAT, userid: 'user-carol' })
    await vi.waitFor(() => expect(w.picks).toHaveLength(2))
    await flush()
    expect(w.markdown()).toHaveLength(1)
    expect(w.permissions.pendingApprovals.size).toBe(1)
    expect(w.updates()).toEqual([])
  })

  it('closes a card nothing here knows as no longer pending, under the tap', async () => {
    const w = await world()
    w.server.last.cardTap('tap-req-stale', { taskId: 'aca-req-from-before', key: 'o0', chatid: CHAT })
    await vi.waitFor(() => expect(w.updates()).toHaveLength(1))
    expect(w.updates()[0]!.headers.req_id).toBe('tap-req-stale')
    expect(w.updates()[0]!.body!.template_card).toEqual({
      card_type: 'text_notice',
      main_title: { title: '⏳ No longer pending' },
      task_id: 'aca-req-from-before'
    })
  })

  it('leaves a card settled in the Console as it is, then closes it at its next tap without asking core', async () => {
    const w = await world()
    const decided = w.permissions.onAcpPermission(AGENT, 's1', permission())
    await vi.waitFor(() => expect(w.cards()).toHaveLength(1))
    const taskId = `aca-${w.onlyRequest()}`
    await w.permissions.decideEditorPermission({
      agentId: AGENT,
      requestId: w.onlyRequest(),
      decision: 'deny',
      decidedByName: 'Ed'
    })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    await flush()
    expect(w.updates()).toEqual([])
    expect(w.markdown()).toEqual([])
    w.server.last.cardTap('tap-req-late', { taskId, key: 'o1', chatid: CHAT })
    await vi.waitFor(() => expect(w.updates()).toHaveLength(1))
    expect(w.updates()[0]!.headers.req_id).toBe('tap-req-late')
    expect((w.updates()[0]!.body!.template_card as { main_title: { title: string } }).main_title.title).toContain(
      '🚫 Deny'
    )
    expect(w.picks).toEqual([])
  })

  it('leaves a card answered too late to update for its next tap', async () => {
    const w = await world({
      onTap: () => {
        w.clock.now += WECOM_CARD_UPDATE_WINDOW_MS
      }
    })
    const decided = w.permissions.onAcpPermission(AGENT, 's1', permission())
    await vi.waitFor(() => expect(w.cards()).toHaveLength(1))
    const taskId = `aca-${w.onlyRequest()}`
    w.server.last.cardTap('tap-req-1', { taskId, key: 'o1', chatid: CHAT })
    await expect(decided).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    await flush()
    expect(w.updates()).toEqual([])
    w.server.last.cardTap('tap-req-2', { taskId, key: 'o1', chatid: CHAT })
    await vi.waitFor(() => expect(w.updates().map((f) => f.headers.req_id)).toEqual(['tap-req-2']))
    expect(w.picks).toHaveLength(1)
  })

  it('keeps the notice and the Console where people may only talk to the agent', async () => {
    const w = await world({ level: 'talk' })
    void w.permissions.onAcpPermission(AGENT, 's1', permission())
    await vi.waitFor(() =>
      expect([...w.notices(), ...w.markdown()]).toEqual([expect.stringContaining('Ask an Agent editor')])
    )
    expect(w.cards()).toEqual([])
  })
})

const ARTIFACT = '11111111-1111-4111-8111-111111111111'
const BOT_INTEGRATION = '22222222-2222-4222-8222-222222222222'
const RESTRICTED: ArtifactGeneralAccess = { tier: 'restricted', role: 'viewer', listed: false }

/** A live WeCom turn whose artifact port reaches a control plane that wants the owner's approval, as the real one does. */
async function sharing(opts: { asker?: string; timers?: FakeClock } = {}) {
  // People in chat may only talk to the agent: this approval does not depend on that level.
  const w = await world({ level: 'talk', ...(opts.timers ? { timers: opts.timers } : {}) })
  const key = sessionKey('wecom', CHAT, 'group', AGENT)
  const live = [...w.daemon.pending.values()][0]
  live.plan.sessionKey = key
  live.plan.integrationId = BOT_INTEGRATION
  w.int.id = BOT_INTEGRATION
  await w.daemon.store.upsertSession({
    key,
    agentId: AGENT,
    platform: 'wecom',
    channel: CHAT,
    thread: 'group',
    acpSessionId: 's1',
    state: 'idle',
    lastDeliveredTs: null,
    updatedAt: 1
  })
  const dispatch = vi.fn(async (..._args: unknown[]) => {})
  w.daemon.dispatch = dispatch
  const access = { now: RESTRICTED }
  const requests: ArtifactShareReq[] = []
  w.daemon.cpClient = {
    supportsArtifacts: () => true,
    supportsArtifactShares: () => true,
    supportsArtifactSharing: () => true,
    setArtifactGeneralAccess: async (req: ArtifactShareReq) => {
      requests.push(req)
      const refuse = (reason: string, details = {}) =>
        new WireError('SCOPE_DENIED', 'refused', false, { reason, ...details })
      if (req.initiator?.kind !== 'chat' || req.initiator.memberId !== 'user-alice') throw refuse('share-forbidden')
      if (JSON.stringify(req.approvedFrom) !== JSON.stringify(access.now))
        throw refuse('needs-approval', { title: 'Q3 report', from: access.now })
      access.now = req.generalAccess!
      return {
        artifactId: ARTIFACT,
        title: 'Q3 report',
        access: { owner: 'unlinked', generalAccess: access.now, entries: 0, public: false },
        linkPath: `/example-org/artifacts/${ARTIFACT}`
      }
    }
  }
  const memberId = opts.asker ?? 'user-alice'
  const port = {
    ...w.daemon.artifactPort(),
    turn: async () => ({
      sessionId: 'sid-1',
      turn: 'm1',
      initiator: { kind: 'chat' as const, integrationId: BOT_INTEGRATION, memberId }
    })
  }
  const ctx = { agentId: AGENT, platform: 'wecom', channel: CHAT, thread: 'group' } as SessionContext
  const share = async () =>
    await shareArtifact(
      ctx,
      { artifactId: ARTIFACT, generalAccess: { tier: 'organization', role: 'editor', listed: true } },
      { artifacts: port }
    )
  const tap = (n: number, option: number, userid: string) =>
    w.server.last.cardTap(`tap-${n}`, { taskId: `aca-${w.onlyRequest()}`, key: `o${option}`, chatid: CHAT, userid })
  /** What the session was told once the card was answered. */
  const told = async () => {
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(1))
    return (dispatch.mock.calls[0]![1] as { text: string }).text
  }
  return { ...w, access, requests, share, tap, told, dispatch }
}

describe('a WeCom owner approving a change of general access (artifacts.md D62)', () => {
  it('names the artifact and the change on the card, and makes it only once the owner approved', async () => {
    const w = await sharing()
    expect(await w.share()).toMatchObject({
      approvalRequested: true,
      note: expect.stringMatching(/nothing changed yet/)
    })
    expect(w.access.now).toEqual(RESTRICTED)
    expect(w.cards()[0]!.body!.template_card).toMatchObject({
      sub_title_text: 'Change access to “Q3 report”: Restricted → Organization · Editor, listed?',
      button_list: [{ text: 'Approve' }, { text: 'Don’t change' }]
    })
    w.tap(1, 0, 'user-alice')
    expect(await w.told()).toMatch(/was approved and made/)
    expect(w.access.now).toMatchObject({ tier: 'organization', role: 'editor' })
    expect(w.requests.map((r) => r.approvedFrom)).toEqual([undefined, RESTRICTED])
  })

  it('takes no answer from anyone else in the group', async () => {
    const w = await sharing()
    await w.share()
    w.tap(1, 0, 'user-bob')
    await vi.waitFor(() => expect(w.markdown()).toEqual([JOIN_ANSWER_REFUSED]))
    expect(w.requests).toHaveLength(1)
    expect(w.dispatch).not.toHaveBeenCalled()
    // Nor from an Agent editor in the console.
    const decided = await w.permissions.decideEditorPermission({
      agentId: AGENT,
      requestId: w.onlyRequest(),
      decision: 'allow',
      decidedBy: 'user:editor-1'
    })
    expect(decided).toEqual({ ok: false, reason: JOIN_ANSWER_REFUSED })
    expect(w.access.now).toEqual(RESTRICTED)
  })

  it('changes nothing when the owner declines', async () => {
    const w = await sharing()
    await w.share()
    w.tap(1, 1, 'user-alice')
    expect(await w.told()).toMatch(
      /did nothing\. shareArtifact: the person chose not to approve the change, so nothing changed/
    )
    expect(w.requests).toHaveLength(1)
  })

  it('changes nothing when nobody answers in time', async () => {
    const timers = new FakeClock(1_000_000)
    const w = await sharing({ timers })
    await w.share()
    timers.advance(JOIN_ASK_TIMEOUT_MS)
    expect(await w.told()).toMatch(/nobody approved the change within 10 minutes, so nothing changed/)
    expect(w.requests).toHaveLength(1)
  })

  it('refuses someone who does not own it without showing a card', async () => {
    const w = await sharing({ asker: 'user-bob' })
    await expect(w.share()).rejects.toThrow(/may not share this artifact/)
    expect(w.cards()).toEqual([])
    expect(w.permissions.pendingApprovals.size).toBe(0)
  })

  it('changes nothing when the card cannot be shown', async () => {
    const w = await sharing()
    w.daemon.pending.clear()
    await expect(w.share()).rejects.toThrow(/no card could be shown, so nothing changed/)
    expect(w.requests).toHaveLength(1)
  })

  it('changes nothing when general access moved while the card waited', async () => {
    const w = await sharing()
    await w.share()
    w.access.now = { tier: 'organization', role: 'viewer', listed: false }
    w.tap(1, 0, 'user-alice')
    expect(await w.told()).toMatch(/changed while the person was approving, so nothing changed/)
    expect(w.access.now.role).toBe('viewer')
  })

  it('tells the session nothing changed when a restart ended the wait', async () => {
    const w = await sharing()
    await w.share()
    const [row] = await w.daemon.store.listPermissionRequests(AGENT)
    const kept = JSON.parse(row.joinAsk) as { notice: string }
    await w.daemon.joinCardExpired(AGENT, 's1', kept)
    expect(await w.told()).toMatch(/did nothing: nobody approved the change/)
  })
})
