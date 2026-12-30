// A running daemon toward the meeting service (google-meeting-service.md §8.1, §8.3): the feature, the listing, who may send the bot, and what a conversation that asked is told.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  MEETING_DIRECT_JOIN_FEATURE,
  MEETING_AGENT_TOOL_NAMES,
  MEETING_NOTES_PANEL_FEATURE,
  MEETING_SERVICE_FEATURE,
  MEETING_SERVICE_NOTES_FEATURE,
  type AgentMeetingsSpec,
  type SessionMeetingEvent
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { JOIN_MEMBERS_ONLY, JOIN_NEEDS_PERSON } from '../src/meetings/requester.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { sessionKey, type SessionRecord } from '../src/store/local-store.js'
import type { MeetingInviteRow } from '../src/store/meeting-invites.js'

const SPEC: AgentMeetingsSpec = {
  location: { kind: 'computer', computerId: '00000000-0000-4000-8000-000000000001' },
  displayName: 'Notetaker',
  notes: true
}
const LISTED: readonly string[] = [...MEETING_AGENT_TOOL_NAMES, 'saveMeetingNotes']
const MEETING = '00000000-0000-4000-8000-0000000000b1'

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-meeting-svc-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { 'claude-acp': { command: 'node', args: ['unused'] } }
    })
  )
  const adir = join(root, 'agents', 'bot-a')
  mkdirSync(adir, { recursive: true })
  writeFileSync(
    join(adir, 'agent.json'),
    JSON.stringify({
      id: 'bot-a',
      name: 'bot-a',
      status: 'active',
      runtime: 'claude-acp',
      workspace: { mode: 'from-scratch', path: join(adir, 'workspace') },
      integrations: [],
      output: { mode: 'low' }
    })
  )
  return root
}

async function boot(opts: { features: readonly string[]; spec?: AgentMeetingsSpec }) {
  const hostFactory = () =>
    ({
      __started: true,
      start: vi.fn(async () => {}),
      newSession: vi.fn(async () => 'acp-1'),
      prompt: vi.fn(async () => 'end_turn'),
      cancel: vi.fn(),
      stop: vi.fn()
    }) as never
  const daemon = new Daemon({ root: scaffold(), hostFactory })
  await daemon.start()
  const d = daemon as any
  const answers: Record<string | symbol, unknown> = {
    supportsServerFeature: (feature: string) => opts.features.includes(feature),
    requestProviderCredentials: async () => ({ credentials: { apiKey: 'sk-example', endpoint: null, headers: {} } })
  }
  d.cpClient = new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  const agent = d.agents.get('bot-a')
  agent.meetings = opts.spec
  const key = 'webchat:c1:append:1:bot-a'
  const names = async () => {
    await d.sessions.deps.prepareToolContext('bot-a', key)
    const result = d.sessions.deps.toolContextFor({
      agent,
      platform: 'webchat',
      channel: 'c1',
      thread: 'append:1',
      deliveryThread: 'append:1',
      integrationId: undefined,
      isDm: true,
      sessionKey: key
    }) as { tools?: Array<{ name: string }> }
    return (result.tools ?? []).map((tool) => tool.name).filter((name) => LISTED.includes(name))
  }
  return { daemon, d, agent, key, names }
}

describe('the meeting service in a running daemon', () => {
  it('advertises the feature, and lists the join, its state and the way out toward a CP that advertises it', async () => {
    const { daemon, d, names } = await boot({ features: [MEETING_SERVICE_FEATURE], spec: SPEC })
    try {
      expect(d.registrationFeatures()).toContain(MEETING_SERVICE_FEATURE)
      expect(await names()).toEqual(['joinMeeting', 'getMeeting', 'leaveMeeting'])
    } finally {
      await daemon.stop()
    }
  })

  it('lists the meeting’s own tools to its session, the notes only toward a CP that files them (§8.4)', async () => {
    const own = ['getMeeting', 'readTranscript', 'getRecording', 'sendChat']
    const notes = [MEETING_SERVICE_NOTES_FEATURE, MEETING_NOTES_PANEL_FEATURE]
    for (const [more, expected] of [
      [[], own],
      [notes, [...own, 'saveMeetingNotes']]
    ] as const) {
      const { daemon, d, key, names } = await boot({ features: [MEETING_SERVICE_FEATURE, ...more], spec: SPEC })
      try {
        await d.meetingSessions.open({ agentId: 'bot-a', meetingId: MEETING, sessionKey: key, hosted: 'ours' })
        expect((await names()).sort()).toEqual([...expected].sort())
      } finally {
        await daemon.stop()
      }
    }
  })

  it('lists none toward a CP without the service', async () => {
    const { daemon, names } = await boot({ features: [], spec: SPEC })
    try {
      expect(await names()).toEqual([])
    } finally {
      await daemon.stop()
    }
  })

  it('after the switch is off, lists the state and the way out to a session that started a meeting and none to another', async () => {
    const { daemon, d, key, names } = await boot({ features: [MEETING_SERVICE_FEATURE] })
    try {
      expect(await names()).toEqual([])
      await d.store.meetingService.remember('bot-a', key, MEETING, Date.now())
      expect(await names()).toEqual(['getMeeting', 'leaveMeeting'])
    } finally {
      await daemon.stop()
    }
  })
})

describe('the conversation that asked for a meeting is told', () => {
  const AGENT_ID = '11111111-1111-4111-8111-111111111111'
  const key = sessionKey('slack', 'C-GENERAL', '1700000000.000100', AGENT_ID)
  const event: SessionMeetingEvent = {
    eventId: '00000000-0000-4000-8000-0000000000e1',
    ticketId: '00000000-0000-4000-8000-0000000000c1',
    sessionId: 'session-1',
    agentId: AGENT_ID,
    meetingId: MEETING,
    seq: 4,
    kind: 'failed',
    requesterUserId: 'member:slack:int-s:U1',
    at: '2026-12-17T10:00:00.000Z'
  }
  const OWN_KEY = sessionKey('slack', 'C-GENERAL', 'subsession:call-00000000000000000000', AGENT_ID)
  const invite = {
    agentId: AGENT_ID,
    meetingId: MEETING,
    sessionKey: 'email:group:m1@corp.example.test:m1@corp.example.test:' + AGENT_ID,
    conversation: {
      integrationId: 'int-email',
      platform: 'email',
      channel: 'group:m1@corp.example.test',
      thread: 'm1@corp.example.test',
      isDm: false,
      isGroupDm: true
    }
  } as MeetingInviteRow

  function harness(opts: { session?: boolean; askedBy?: string; invite?: MeetingInviteRow } = {}) {
    const daemon = new Daemon({ sandboxMechanism: null } as never)
    const inner = daemon as any
    const session = {
      key,
      agentId: AGENT_ID,
      acpSessionId: 'acp-1',
      sessionId: 'session-1',
      platform: 'slack',
      channel: 'C-GENERAL',
      thread: '1700000000.000100',
      transportScope: null,
      conversationKind: 'channel'
    } as unknown as SessionRecord
    const own = {
      agentId: AGENT_ID,
      meetingId: MEETING,
      sessionKey: OWN_KEY,
      askedBySessionKey: opts.askedBy ?? key,
      hosted: 'ours',
      notesArtifactId: 'notes-1'
    }
    inner.agents.set(AGENT_ID, {
      id: AGENT_ID,
      integrations: [
        { id: 'int-s', platform: 'slack' },
        { id: 'int-email', platform: 'email' }
      ]
    })
    inner.connByIntegration.set('int-s', { postMessage: vi.fn() })
    inner.emailConnByIntegration.set('int-email', { send: vi.fn(), answersOnly: true })
    inner.store = {
      getSession: vi.fn(async (k: string) => (opts.session !== false && k === key ? session : undefined)),
      meetingService: {
        sessionOf: vi.fn(async () => own),
        sessionAt: vi.fn(async (_agentId: string, k: string) => (k === own.sessionKey ? own : undefined))
      },
      meetingInvites: { byMeeting: vi.fn(async () => opts.invite) }
    }
    inner.dispatch = vi.fn(async (...args: unknown[]) => {
      ;(args[5] as { onAdmission: (result: unknown) => void }).onAdmission({ accepted: true })
    })
    return inner
  }

  it('in a durable system turn that the bot could not join, asking the requester first', async () => {
    const inner = harness()
    await expect(inner.tellJoinFailed(event)).resolves.toBe('ok')
    const [, message, integrationId, , callMeta, options] = inner.dispatch.mock.calls[0] as [
      string,
      NormalizedMessage,
      string,
      unknown,
      Record<string, unknown>,
      Record<string, unknown>
    ]
    expect(integrationId).toBe('int-s')
    expect(message).toMatchObject({ source: 'system', trigger: 'auto', channel: 'C-GENERAL' })
    expect(message.text).toContain('could not join')
    expect(callMeta).toMatchObject({ conversationContinuation: true })
    expect(options).toMatchObject({ requireDurable: true, deliveryId: `meeting-event:${event.ticketId}:4` })
    inner.activeGateEntries.set(key, { msg: { msgId: message.msgId } })
    await expect(inner.openerOf(AGENT_ID, '1700000000.000100', key)).resolves.toEqual({
      people: [{ kind: 'member', platform: 'slack', integrationId: 'int-s', userId: 'U1' }],
      nobody: false
    })
  })

  it('of nothing when its session went, and later while its bot is not connected', async () => {
    const gone = harness({ session: false })
    await expect(gone.tellJoinFailed(event)).resolves.toBe('ok')
    expect(gone.dispatch).not.toHaveBeenCalled()
    const away = harness()
    away.connByIntegration.delete('int-s')
    await expect(away.tellJoinFailed(event)).resolves.toBe('unavailable')
  })

  it('in an invite’s mail conversation before any session exists there', async () => {
    const inner = harness({ session: false, askedBy: invite.sessionKey, invite })
    await expect(inner.tellJoinFailed(event)).resolves.toBe('ok')
    const [, message, integrationId] = inner.dispatch.mock.calls[0] as [string, NormalizedMessage, string]
    expect(integrationId).toBe('int-email')
    expect(message).toMatchObject({ platform: 'email', channel: 'group:m1@corp.example.test', source: 'system' })
  })

  it('that an invite’s join was refused, in the conversation the invite arrived in (§13)', async () => {
    const inner = harness({ session: false })
    await expect(inner.dispatchInviteNotice({ ...invite, uid: 'event-1@example.test' }, 'refused')).resolves.toBe(true)
    const [, message] = inner.dispatch.mock.calls[0] as [string, NormalizedMessage]
    expect(message).toMatchObject({ platform: 'email', channel: 'group:m1@corp.example.test', text: 'refused' })
  })

  it('in one mail that the notes are finished, and nowhere else (§8.5)', async () => {
    const finished = { msg: { meetingTurn: 'last' }, agentId: AGENT_ID }
    const mail = harness({ session: false, askedBy: invite.sessionKey, invite })
    mail.meetingNotesLink = async () => 'https://console.example.test/notes/notes-1'
    await mail.meetingFinished({ msg: { meetingTurn: 'round' }, agentId: AGENT_ID }, OWN_KEY)
    expect(mail.dispatch).not.toHaveBeenCalled()
    await mail.meetingFinished(finished, OWN_KEY)
    const [, message, , , , options] = mail.dispatch.mock.calls[0] as [string, NormalizedMessage, ...unknown[]]
    expect(message.text).toContain('https://console.example.test/notes/notes-1')
    // The same id is taken once, so a last turn that runs again sends no second mail.
    expect(options).toMatchObject({ requireDurable: true, deliveryId: `meeting-notes:${MEETING}` })
    const chat = harness()
    chat.meetingNotesLink = mail.meetingNotesLink
    await chat.meetingFinished(finished, OWN_KEY)
    expect(chat.dispatch).not.toHaveBeenCalled()
  })
})

describe('who may send the notetaker (§3.2)', () => {
  const member = (platform: string, userId: string) => ({
    kind: 'member' as const,
    platform,
    integrationId: `int-${platform}`,
    userId
  })
  const PLATFORMS = [
    'slack',
    'msteams',
    'mattermost',
    'telegram',
    'discord',
    'feishu',
    'googlechat',
    'wecom',
    'wechat',
    'dingtalk',
    'qq',
    'linear',
    'email'
  ]

  function harness(opts: { away?: boolean } = {}) {
    const inner = new Daemon({ sandboxMechanism: null } as never) as any
    inner.agents.set('bot-a', {
      id: 'bot-a',
      meetings: SPEC,
      integrations: PLATFORMS.map((platform) => ({ id: `int-${platform}`, platform }))
    })
    // Only these three connections can tell a full member from a guest.
    inner.gatewayForIntegration = (id: string) =>
      ['int-slack', 'int-msteams', 'int-mattermost'].includes(id)
        ? { isFullMember: async (user: string) => user === 'full' }
        : {}
    inner.cpClient = {
      supportsServerFeature: () => true,
      readAccess: async ({
        asker
      }: {
        asker: { consoleUserId?: string; memberId?: string; integrationId?: string }
      }) => {
        if (opts.away) throw new Error('away')
        const linked =
          asker.consoleUserId === 'user-1' || (asker.memberId === 'linked' && asker.integrationId !== 'int-email')
        return linked
          ? { asker: 'linked', consoleUserId: 'user-1', visibleSessionIds: [] }
          : { asker: asker.consoleUserId ? 'unidentifiable' : 'unlinked', visibleSessionIds: [] }
      }
    }
    inner.emailMembers.judge = async (_agentId: string, [address]: string[]) =>
      new Map([[address, address === 'linked' ? { allowed: true, consoleUserId: 'user-1' } : { allowed: false }]])
    inner.sessionKeyOf = () => 'key'
    inner.store = {
      ensureOutwardSessionId: async () => 'session-1',
      meetingService: {
        remember: async () => undefined,
        meetingsOf: async () => [],
        sessionAt: async () => undefined,
        sessionOf: async () => undefined,
        openSession: async () => undefined
      }
    }
    inner.meetingServiceClient.call = vi.fn(async () => ({ ok: true, result: { meetingId: MEETING } }))
    const join = async (people: unknown[], nobody = false) => {
      inner.readAskersFor = async () => ({ people, nobody })
      return await inner.meetingServiceTools
        .call({ agentId: 'bot-a', thread: 't1' }, 'joinMeeting', { url: 'https://meet.google.com/abc-defg-hij' })
        .then(
          () => 'sent',
          (error: Error) => error.message
        )
    }
    return { inner, join, sent: () => inner.meetingServiceClient.call.mock.calls.length as number }
  }

  it('counts a full workspace account where the platform tells, and a matched account everywhere', async () => {
    const { join } = harness()
    const outcome = async (userId: string) => {
      const sent: string[] = []
      for (const platform of PLATFORMS) if ((await join([member(platform, userId)])) === 'sent') sent.push(platform)
      return sent
    }
    expect(await outcome('full')).toEqual(['slack', 'msteams', 'mattermost'])
    expect(await outcome('linked')).toEqual(PLATFORMS)
    expect(await outcome('stranger')).toEqual([])
  })

  it('counts a console user only while they are a member', async () => {
    const { join, sent } = harness()
    expect(await join([{ kind: 'console', userId: 'user-1' }])).toBe('sent')
    expect(await join([{ kind: 'console', userId: 'user-gone' }])).toBe(JOIN_MEMBERS_ONLY)
    expect(sent()).toBe(1)
  })

  it('refuses a turn with one stranger in it, with no person, or while nobody can say', async () => {
    const { join, sent } = harness()
    expect(await join([member('slack', 'full'), member('slack', 'guest')])).toBe(JOIN_MEMBERS_ONLY)
    expect(await join([member('slack', 'full')], true)).toBe(JOIN_MEMBERS_ONLY)
    expect(await join([], true)).toBe(JOIN_NEEDS_PERSON)
    const away = harness({ away: true })
    expect(await away.join([member('telegram', 'linked')])).toBe(JOIN_MEMBERS_ONLY)
    expect(sent() + away.sent()).toBe(0)
  })
})

describe('a console join opens its conversation from the first event (§14)', () => {
  const conversationId = '00000000-0000-4000-8000-0000000000d1'
  const sessionId = '00000000-0000-4000-8000-0000000000f1'
  const event = (seq: number, kind: SessionMeetingEvent['kind']): SessionMeetingEvent => ({
    eventId: `00000000-0000-4000-8000-0000000001${String(seq).padStart(2, '0')}`,
    ticketId: '00000000-0000-4000-8000-0000000000c2',
    sessionId,
    agentId: 'bot-a',
    meetingId: MEETING,
    seq,
    kind,
    requesterUserId: 'user-1',
    at: '2026-12-22T02:00:00.000Z',
    conversationId
  })
  const key = sessionKey('webchat', conversationId, `webchat:${conversationId}`, 'bot-a')

  it('under the id the control plane fixed, owning the meeting, in one session for every later event', async () => {
    const { daemon, d } = await boot({ features: [MEETING_SERVICE_FEATURE] })
    try {
      expect(d.registrationFeatures()).toContain(MEETING_DIRECT_JOIN_FEATURE)
      const handle = (e: SessionMeetingEvent) => d.meetingEvents.handle(e)
      d.draining = true
      expect(await handle(event(1, 'admitted'))).toMatchObject({ ok: false, code: 'unavailable' })
      d.draining = false
      expect(await handle(event(1, 'admitted'))).toMatchObject({ ok: true })
      await vi.waitFor(async () => {
        const session = await d.store.getSessionByOutwardId(sessionId, 'bot-a')
        expect(session).toMatchObject({ key, sessionId, platform: 'webchat', channel: conversationId })
      })
      expect(await d.store.meetingService.sessionOf('bot-a', MEETING)).toMatchObject({ sessionKey: key })
      expect(await handle(event(2, 'ended'))).toMatchObject({ ok: true })
      const sessions = (await d.store.listSessions('bot-a')) as SessionRecord[]
      expect(sessions.map((s) => s.sessionId)).toEqual([sessionId])
    } finally {
      await daemon.stop()
    }
  })

  it('never takes a conversation that already answers to another id', async () => {
    const { daemon, d } = await boot({ features: [MEETING_SERVICE_FEATURE] })
    try {
      const own = await d.store.ensureOutwardSessionId(key, 'bot-a')
      expect(await d.store.adoptOutwardSessionId(key, 'bot-a', sessionId)).toBe(false)
      expect(await d.meetingEvents.handle(event(1, 'admitted'))).toMatchObject({ ok: false, code: 'session_gone' })
      expect(await d.store.outwardSessionIdFor(key, 'bot-a')).toBe(own)
      const free = sessionKey('webchat', 'c2', 'webchat:c2', 'bot-a')
      expect(await d.store.adoptOutwardSessionId(free, 'bot-a', 'fixed')).toBe(true)
      expect(await d.store.adoptOutwardSessionId(free, 'bot-a', 'fixed')).toBe(true)
      expect(await d.store.ensureOutwardSessionId(free, 'bot-a')).toBe('fixed')
    } finally {
      await daemon.stop()
    }
  })
})
