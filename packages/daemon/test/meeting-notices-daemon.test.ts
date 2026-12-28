// What a conversation is told of a meeting it asked for, through real turns (google-meeting-service.md §13): one mail on the invite's thread, on every platform, never twice, and whose session it is.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EMAIL_MEMBERS_V1_FEATURE,
  MEETING_SERVICE_FEATURE,
  READ_ACCESS_V1_FEATURE,
  type SessionMeetingEvent,
  type WireEmailCall
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { sessionKey } from '../src/store/local-store.js'
import type { MeetingInviteRow } from '../src/store/meeting-invites.js'

const AGENT = 'mail-bot'
const ADDRESS = 'helper@mail.example.test'
const ALICE = 'alice@corp.example.test'
const BOB = 'bob@corp.example.test'
const THREAD = 'calendar-1@corp.example.test'
const CHANNEL = `dm:${ALICE}`
const MEETING = '00000000-0000-4000-8000-0000000000b1'
const ROUTING = '00000000-0000-4000-8000-0000000000c1'
const TICKET = 'e1.dGhyZWFk.1700000000000.bWFj'
const LINK = 'https://console.example.test/notes/notes-1'
const START = Date.now() + 60 * 60_000

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-meeting-notice-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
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
      displayName: 'Mail Bot',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [
        {
          id: 'int-email',
          platform: 'email',
          core: { mode: 'shared', bindRules: [{ match: { kind: 'dm' } }, { match: { kind: 'mention' } }] },
          config: { address: ADDRESS, egress: 'relay', botId: '8f0a1c62-9a0f-4c6e-8b2b-7d3f5a1c0003' }
        }
      ],
      output: { mode: 'low' }
    })
  )
  return root
}

const daemons: Daemon[] = []
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
})

/** A daemon whose agent answers every prompt with one line, and whose mail goes to `mails`. */
async function boot(root = scaffold()) {
  const mails: WireEmailCall[] = []
  const prompts: string[] = []
  const daemon = new Daemon({
    root,
    sandboxMechanism: null,
    hostFactory: (_agent: unknown, update: (sid: string, u: unknown) => void) => {
      let opened = 0
      return {
        __started: true,
        start: async () => {},
        newSession: async () => `acp-${++opened}`,
        hasSession: () => true,
        prompt: async (sid: string, blocks: unknown) => {
          prompts.push(JSON.stringify(blocks))
          update(sid, { sessionUpdate: 'session_info_update', title: `Runtime title ${prompts.length}` })
          update(sid, {
            sessionUpdate: 'agent_message_chunk',
            messageId: `m-${prompts.length}`,
            content: { type: 'text', text: `Answer ${prompts.length}.` }
          })
          return 'end_turn'
        },
        cancel: vi.fn(),
        stop: vi.fn()
      } as never
    }
  } as never)
  daemons.push(daemon)
  const d = daemon as any
  // Bound before the start replays what an earlier daemon kept.
  const bind = () => {
    const conn = d.emailConnByIntegration.get('int-email')
    if (conn)
      conn.send = async (call: WireEmailCall) => (
        mails.push(call),
        { outcome: 'sent', messageId: `sent-${mails.length}@mail.example.test` }
      )
    return conn
  }
  const replay = d.replayInbox.bind(d)
  d.replayInbox = async (...args: unknown[]) => {
    if (!bind()) await d.connections.reconcileEmailConnections()
    bind()
    return await replay(...args)
  }
  await daemon.start()
  await d.connections.reconcileEmailConnections()
  bind()
  d.cpClient = new Proxy({} as Record<string, unknown>, {
    get: (_t, prop) => {
      if (prop === 'supportsServerFeature')
        return (feature: string) =>
          [EMAIL_MEMBERS_V1_FEATURE, MEETING_SERVICE_FEATURE, READ_ACCESS_V1_FEATURE].includes(feature)
      if (prop === 'readAccess') return async () => ({ asker: 'linked', visibleSessionIds: [] })
      if (prop === 'emailMembers')
        return async ({ addresses }: { addresses: string[] }) => ({
          members: addresses.map((address) => ({ address, consoleUserId: address === BOB ? 'user-bob' : 'user-alice' }))
        })
      return () => undefined
    }
  })
  const asked: Array<Record<string, unknown>> = []
  const service = { join: undefined as unknown, reason: 'admit_timeout' }
  d.meetingServiceClient.call = async (target: Record<string, unknown>, name: string) => {
    asked.push({ name, ...target })
    if (name === 'joinMeeting')
      return service.join ?? { ok: true, result: { meetingId: MEETING, state: 'joining', created: true } }
    if (name === 'getMeeting')
      return {
        ok: true,
        result: {
          meetingId: MEETING,
          code: 'abc-defg-hij',
          state: 'failed',
          reason: service.reason,
          createdAt: new Date().toISOString(),
          restarts: 0,
          transcript: 'none',
          recording: 'none'
        }
      }
    return { ok: true, result: { version: 'final', segments: [], participants: [] } }
  }
  const lines: string[] = []
  for (const level of ['info', 'warn'] as const) {
    const real = d.log[level].bind(d.log)
    d.log[level] = (line: string) => (lines.push(line), real(line))
  }
  const messages: NormalizedMessage[] = []
  const dispatch = d.dispatch.bind(d)
  d.dispatch = (...args: unknown[]) => (messages.push(args[1] as NormalizedMessage), dispatch(...args))
  return { daemon, d, mails, prompts, asked, service, lines, messages, root }
}
type World = Awaited<ReturnType<typeof boot>>

/** The invite's mail conversation, whose session need not exist. */
const mailKey = (w: World): string =>
  sessionKey('email', CHANNEL, THREAD, AGENT, w.d.transportScopeForIntegrationIds(['int-email']))

/** The invite's mail as it was admitted, and its event's row. */
async function invited(w: World, over: Partial<MeetingInviteRow> = {}): Promise<MeetingInviteRow> {
  const mail = {
    from: { address: ALICE },
    to: [{ address: ADDRESS }],
    cc: [],
    subject: 'Invitation: Release planning',
    messageId: THREAD,
    references: [],
    attachments: [],
    ticket: TICKET,
    participants: [ALICE]
  }
  await w.d.store.emailMessages.record({
    address: ADDRESS,
    messageId: THREAD,
    thread: THREAD,
    conversation: CHANNEL,
    direction: 'received',
    mail: JSON.stringify(mail),
    ts: '1700000000.000100',
    createdAt: 1
  })
  const row: MeetingInviteRow = {
    agentId: AGENT,
    uid: 'event-1@example.test',
    code: 'abc-defg-hij',
    startAt: START,
    endAt: START + 30 * 60_000,
    title: 'Release planning',
    organizer: ALICE,
    attendees: [ALICE],
    sequence: 0,
    requester: { kind: 'console', userId: 'user-alice' },
    requesterName: 'Alice Example',
    conversation: {
      integrationId: 'int-email',
      platform: 'email',
      channel: CHANNEL,
      thread: THREAD,
      transportScope: w.d.transportScopeForIntegrationIds(['int-email']),
      isDm: true
    },
    sessionKey: mailKey(w),
    state: 'scheduled',
    meetingId: null,
    hosted: 'ours',
    createdAt: 1,
    updatedAt: 1,
    ...over
  }
  await w.d.store.meetingInvites.put(row)
  return row
}

/** The invite's join, as the sweep makes it. */
async function joined(w: World): Promise<void> {
  await invited(w)
  w.d.agents.get(AGENT).meetings = { location: { kind: 'service' }, displayName: 'Notetaker', notes: true }
  await w.d.meetingInvites.joinOne(await w.d.store.meetingInvites.get(AGENT, 'event-1@example.test'))
}

let seq = 0
const event = async (w: World, kind: SessionMeetingEvent['kind'], at = ++seq): Promise<SessionMeetingEvent> => {
  const own = await w.d.store.meetingService.sessionOf(AGENT, MEETING)
  return {
    eventId: `00000000-0000-4000-8000-${String(at).padStart(12, '0')}`,
    ticketId: ROUTING,
    sessionId: await w.d.store.outwardSessionIdFor(own.sessionKey, AGENT),
    agentId: AGENT,
    meetingId: MEETING,
    seq: at,
    kind,
    requesterUserId: 'user-alice',
    at: new Date().toISOString()
  }
}
/** Long enough for a second mail, had one been started. */
const settled = async (w: World) => {
  await vi.waitFor(() => expect(w.d.inflight.size).toBe(0))
  await new Promise((resolve) => setTimeout(resolve, 50))
}

describe('the mail an invite’s meeting sends', () => {
  it('is one on the invite’s thread when the join is refused, whose reason the log has without the meeting’s code', async () => {
    const w = await boot()
    w.service.join = { ok: false, code: 'already_joined', message: 'abc-defg-hij has a bot of Alice Example' }
    await joined(w)
    await vi.waitFor(() => expect(w.mails).toHaveLength(1))
    expect(w.mails[0]).toMatchObject({
      op: 'send',
      to: [ALICE],
      inReplyTo: THREAD,
      text: expect.stringContaining('Answer')
    })
    expect(w.prompts.at(-1)).toContain('already in that meeting from another conversation')
    const said = w.lines.filter((line) => line.includes('was refused'))
    expect(said).toEqual([expect.stringContaining('already_joined')])
    expect(said.join()).not.toMatch(/abc-defg-hij|Alice/)
    // The mail session it opened is the inviter's, as one they wrote in.
    expect((await w.d.store.getSession(mailKey(w))).triggeredBy).toBe('user:user-alice')
  })

  it('opens an ordinary mail session, named for the event, else for the mail, and never for the system turn', async () => {
    const cases = [
      { title: 'Release planning', subject: 'Invitation: Release planning', named: 'Release planning' },
      { title: null, subject: 'Invitation: weekly call', named: 'Invitation: weekly call' },
      { title: ' ', subject: undefined, named: 'Google Meeting' }
    ]
    for (const { title, subject, named } of cases) {
      const w = await boot()
      const row = await invited(w)
      await w.d.store.meetingInvites.put({ ...row, title, conversation: { ...row.conversation, subject } })
      w.d.agents.get(AGENT).meetings = { location: { kind: 'service' }, displayName: 'Notetaker', notes: true }
      await w.d.meetingInvites.joinOne(await w.d.store.meetingInvites.get(AGENT, 'event-1@example.test'))
      w.d.meetingNotesLink = async () => LINK
      expect(await w.d.meetingEvents.handle(await event(w, 'ready'))).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(w.mails).toHaveLength(1))
      await settled(w)
      const session = await w.d.store.getSession(mailKey(w))
      expect(session.title).toBe(named)
      expect((await w.d.store.getSessionClassificationByKey(mailKey(w)))?.meeting).toBeFalsy()
      // The runtime named it for the notice during that turn, and may do so after it.
      const late = { sessionUpdate: 'session_info_update', title: `Meeting ${MEETING}` }
      await w.d.onAcpUpdate(AGENT, session.acpSessionId, late)
      expect((await w.d.store.getSession(mailKey(w))).title).toBe(named)
      // Somebody writes there: from then on it is titled as any mail session.
      const mail = {
        msgId: 'reply-1',
        traceId: 'reply-1',
        transcriptTs: '1800000000.000100',
        source: 'user',
        platform: 'email',
        channel: CHANNEL,
        thread: THREAD,
        transportScope: row.conversation.transportScope,
        isDm: true,
        sender: { id: ALICE, isBot: false },
        text: 'Thanks. What was decided?',
        mentionedBots: [],
        trigger: 'mention'
      }
      await w.d.dispatch(AGENT, mail, 'int-email')
      await settled(w)
      expect((await w.d.store.getSession(mailKey(w))).title).toBe(`Runtime title ${w.prompts.length}`)
    }
  })

  it('is one when the bot was not let in, however often the event comes', async () => {
    const w = await boot()
    await joined(w)
    const failed = await event(w, 'failed')
    expect(await w.d.meetingEvents.handle(failed)).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(w.mails).toHaveLength(1))
    await settled(w)
    // The daemon went down before the event was noted, and the control plane sends it again.
    await w.d.store.db.prepare('DELETE FROM meeting_service_ticket').run()
    expect(await w.d.meetingEvents.handle(failed)).toMatchObject({ ok: true })
    await settled(w)
    expect(w.mails).toHaveLength(1)
    expect(w.lines.some((line) => line.includes('could not join') && line.includes('admit_timeout'))).toBe(true)
  })

  it('is none when the event was cancelled while the bot waited', async () => {
    const w = await boot()
    await joined(w)
    const row = await w.d.store.meetingInvites.get(AGENT, 'event-1@example.test')
    await w.d.store.meetingInvites.put({ ...row, state: 'cancelled' })
    expect(await w.d.meetingEvents.handle(await event(w, 'failed'))).toMatchObject({ ok: true })
    await settled(w)
    expect(w.mails).toEqual([])
  })

  it('is one with the notes’ link once they are finished, also when the last turn runs again', async () => {
    const w = await boot()
    await joined(w)
    w.d.meetingNotesLink = async () => LINK
    const own = await w.d.store.meetingService.sessionOf(AGENT, MEETING)
    expect(await w.d.meetingEvents.handle(await event(w, 'ready'))).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(w.mails).toHaveLength(1))
    expect(w.prompts.at(-1)).toContain(LINK)
    await settled(w)
    await w.d.meetingFinished({ msg: { meetingTurn: 'last' }, agentId: AGENT }, own.sessionKey)
    await settled(w)
    expect(w.mails).toHaveLength(1)
  })

  it('is kept while the daemon stops, and sent once by the next one', async () => {
    const w = await boot()
    await joined(w)
    w.d.meetingNotesLink = async () => LINK
    const own = await w.d.store.meetingService.sessionOf(AGENT, MEETING)
    w.d.draining = true
    await w.d.meetingFinished({ msg: { meetingTurn: 'last' }, agentId: AGENT }, own.sessionKey)
    expect(w.mails).toEqual([])
    await daemons.pop()!.stop()
    const next = await boot(w.root)
    await vi.waitFor(() => expect(next.mails).toHaveLength(1))
    expect(next.prompts.at(-1)).toContain(LINK)
    await settled(next)
    expect(next.mails).toHaveLength(1)
  })

  it('is not sent again by a turn that was cut after its mail went', async () => {
    const w = await boot()
    await joined(w)
    w.d.meetingNotesLink = async () => LINK
    const remove = w.d.store.removeInbox.bind(w.d.store)
    // The process dies between the mail and the turn's settlement.
    w.d.store.removeInbox = async (id: string) => (id.startsWith('meeting-notes:') ? undefined : await remove(id))
    const own = await w.d.store.meetingService.sessionOf(AGENT, MEETING)
    await w.d.meetingFinished({ msg: { meetingTurn: 'last' }, agentId: AGENT }, own.sessionKey)
    await vi.waitFor(() => expect(w.mails).toHaveLength(1))
    await settled(w)
    await daemons.pop()!.stop()
    const next = await boot(w.root)
    await vi.waitFor(() => expect(next.prompts).toHaveLength(1))
    await settled(next)
    expect(next.mails).toEqual([])
  })
})

describe('on a group thread where somebody else wrote last', () => {
  const GROUP = `group:${THREAD}`
  const written = async (w: World, from: string, messageId: string) =>
    await w.d.store.emailMessages.record({
      address: ADDRESS,
      messageId,
      thread: THREAD,
      conversation: GROUP,
      direction: 'received',
      mail: JSON.stringify({
        from: { address: from },
        to: [{ address: ADDRESS }],
        cc: [{ address: from === BOB ? ALICE : BOB }],
        subject: 'Release planning',
        messageId,
        references: [],
        attachments: [],
        ticket: TICKET,
        participants: [from, from === BOB ? ALICE : BOB]
      }),
      ts: `17000000${messageId.length}.000100`,
      createdAt: 1
    })
  const scopeOf = (w: World): string => w.d.transportScopeForIntegrationIds(['int-email'])
  const groupKey = (w: World) => sessionKey('email', GROUP, THREAD, AGENT, scopeOf(w))
  /** The thread's session, which Bob's mail opened. */
  const opened = async (w: World) =>
    await w.d.store.upsertSession({
      key: groupKey(w),
      agentId: AGENT,
      platform: 'email',
      channel: GROUP,
      thread: THREAD,
      transportScope: scopeOf(w),
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1,
      triggeredBy: 'user:user-bob'
    })

  it('answers the invitation itself, to its sender alone, with and without a session on the thread', async () => {
    for (const session of [false, true]) {
      const w = await boot()
      await written(w, ALICE, 'invite@corp.example.test')
      await written(w, BOB, 'later-reply@corp.example.test')
      if (session) await opened(w)
      await invited(w, {
        sessionKey: groupKey(w),
        conversation: {
          integrationId: 'int-email',
          platform: 'email',
          channel: GROUP,
          thread: THREAD,
          transportScope: scopeOf(w),
          isDm: false,
          isGroupDm: true,
          messageId: 'invite@corp.example.test'
        }
      })
      w.d.agents.get(AGENT).meetings = { location: { kind: 'service' }, displayName: 'Notetaker', notes: true }
      await w.d.meetingInvites.joinOne(await w.d.store.meetingInvites.get(AGENT, 'event-1@example.test'))
      w.d.meetingNotesLink = async () => LINK
      expect(await w.d.meetingEvents.handle(await event(w, 'ready'))).toMatchObject({ ok: true })
      await vi.waitFor(() => expect(w.mails).toHaveLength(1))
      expect(w.mails[0]).toMatchObject({ to: [ALICE], cc: [], inReplyTo: 'invite@corp.example.test' })
    }
  })

  it('answers the last mail of the member who asked for the meeting there', async () => {
    const w = await boot()
    await written(w, ALICE, 'ask@corp.example.test')
    await written(w, BOB, 'later-reply@corp.example.test')
    await opened(w)
    await w.d.meetingServiceTools.join({
      agentId: AGENT,
      asker: { platform: 'email', channel: GROUP, thread: THREAD, transportScope: scopeOf(w), key: groupKey(w) },
      requesterUserId: 'user-alice',
      hosted: 'ours',
      url: 'https://meet.google.com/abc-defg-hij',
      idempotencyKey: 'key-group'
    })
    expect(await w.d.meetingEvents.handle(await event(w, 'failed'))).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(w.mails).toHaveLength(1))
    expect(w.mails[0]).toMatchObject({ to: [ALICE], cc: [], inReplyTo: 'ask@corp.example.test' })
  })
})

describe('the session of an invite’s meeting', () => {
  it('is the inviter’s, also when somebody else’s mail had opened a session on the thread', async () => {
    for (const other of [false, true]) {
      const w = await boot()
      await joined(w)
      if (other)
        await w.d.store.upsertSession({
          key: mailKey(w),
          agentId: AGENT,
          platform: 'email',
          channel: CHANNEL,
          thread: THREAD,
          transportScope: w.d.transportScopeForIntegrationIds(['int-email']),
          acpSessionId: 'acp-0',
          state: 'idle',
          lastDeliveredTs: null,
          updatedAt: 1,
          triggeredBy: 'user:user-bob'
        })
      expect(await w.d.meetingEvents.handle(await event(w, 'admitted'))).toMatchObject({ ok: true })
      const own = await w.d.store.meetingService.sessionOf(AGENT, MEETING)
      await vi.waitFor(async () => expect(await w.d.store.getSession(own.sessionKey)).toBeDefined())
      const session = await w.d.store.getSession(own.sessionKey)
      expect(session).toMatchObject({ triggeredBy: 'user:user-alice', conversationKind: 'dm' })
      expect(session.originSessionId ?? null).toBeNull()
      expect(w.asked.find((call) => call.name === 'joinMeeting')).toMatchObject({ requesterUserId: 'user-alice' })
    }
  })

  it('stays the inviter’s alone when the event was cancelled in the moment the bot was sent', async () => {
    const w = await boot()
    await joined(w)
    const row = await w.d.store.meetingInvites.get(AGENT, 'event-1@example.test')
    await w.d.store.meetingInvites.put({ ...row, state: 'cancelled', meetingId: null })
    await w.d.meetingEvents.handle(await event(w, 'admitted'))
    const own = await w.d.store.meetingService.sessionOf(AGENT, MEETING)
    await vi.waitFor(async () =>
      expect(await w.d.store.getSession(own.sessionKey)).toMatchObject({
        triggeredBy: 'user:user-alice',
        conversationKind: 'dm'
      })
    )
  })
})

describe('a chat that asked for a meeting is told that the bot could not join', () => {
  const PLATFORMS = [
    ['msteams', 'msTeamsConnByIntegration'],
    ['googlechat', 'gcConnByIntegration'],
    ['wecom', 'weComConnByIntegration'],
    ['dingtalk', 'dingTalkConnByIntegration'],
    ['mattermost', 'mattermostConnByIntegration']
  ] as const

  it.each(PLATFORMS)('on %s, by its own connection', async (platform, map) => {
    const w = await boot()
    const id = `int-${platform}`
    const sent: string[] = []
    const post = async (text: string) => (sent.push(text), [{ text }])
    w.d.agents.get(AGENT).integrations.push({
      id,
      platform,
      core: {
        mode: 'direct',
        bindRules: [],
        mutedChannels: [],
        gated: false,
        sessionModes: [],
        externalChannels: [],
        decisions: { bindings: [], definitions: [] }
      },
      config: {}
    })
    // Each platform's own way to post, as its turn output calls it.
    w.d[map].set(id, {
      maxPostSize: 4000,
      workspaceId: () => 'team-1',
      stop: async () => {},
      targetFor: () => ({ serviceUrl: 'https://chat.example.test', conversationId: 'C1' }),
      post: async (_target: unknown, text: string) => (await post(text), 'activity-1'),
      update: async (_target: unknown, _id: string, text: string) => void (await post(text)),
      remove: async () => {},
      postText: async (_target: unknown, text: string) => void (await post(text)),
      createMessage: async ({ text }: { text: string }) => (await post(text), { name: 'spaces/A/messages/1', text }),
      patchMessage: async (_name: string, text: string) => void (await post(text)),
      claimReply: () => undefined,
      refreshFits: () => false,
      sendMarkdown: async (_channel: string, text: string) => await post(text),
      sendText: async (_channel: string, text: string) => (await post(text), 'sent'),
      createPost: async (_channel: string, text: string) => (await post(text), { id: 'post-1' }),
      patchPost: async (_id: string, text: string) => (await post(text), { id: 'post-1' })
    })
    const transportScope = w.d.transportScopeForIntegrationIds([id]) as string | undefined
    const key = sessionKey(platform, 'C1', 'T1', AGENT, transportScope)
    await w.d.store.upsertSession({
      key,
      agentId: AGENT,
      platform,
      channel: 'C1',
      thread: 'T1',
      transportScope: transportScope ?? null,
      acpSessionId: null,
      state: 'idle',
      lastDeliveredTs: null,
      updatedAt: 1
    })
    await w.d.meetingServiceTools.join({
      agentId: AGENT,
      asker: { platform, channel: 'C1', ...(transportScope ? { transportScope } : {}), key },
      requesterUserId: 'user-alice',
      hosted: 'ours',
      url: 'https://meet.google.com/abc-defg-hij',
      idempotencyKey: `key-${platform}`
    })
    expect(await w.d.meetingEvents.handle(await event(w, 'failed'))).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(sent.join('\n')).toContain('Answer 1.'))
    w.d[map].delete(id)
  })

  it('later while its connection is away, which the log says', async () => {
    const w = await boot()
    await joined(w)
    w.d.emailConnByIntegration.delete('int-email')
    const failed = await event(w, 'failed')
    expect(await w.d.meetingEvents.handle(failed)).toMatchObject({ ok: false, code: 'unavailable' })
    expect(w.lines.filter((line) => line.includes('was not told'))).toHaveLength(1)
    expect(w.lines.join('\n')).not.toContain(ALICE)
    await w.d.connections.reconcileEmailConnections()
  })
})
