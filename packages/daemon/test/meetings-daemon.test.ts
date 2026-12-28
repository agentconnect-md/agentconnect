// A running daemon's meetings (meeting-notetaker.md §3, §5, §8.1): which sessions list the tools, and the failure notice it sends.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { WireError } from '@agentconnect.md/connection'
import {
  MEETINGS_FEATURE,
  MEETING_JOIN_FEATURE,
  MEETING_TRANSCRIPT_READS_FEATURE,
  NOTES_MEETING_RECORDING_FEATURE,
  type AgentMeetingsSpec
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { notesCoordinate } from '../src/notes/coordinate.js'
import { checkCoordinate } from '../src/session/subsession-coordinate.js'
import { sessionKey, type SessionRecord } from '../src/store/local-store.js'
import type { MeetingInviteRow } from '../src/store/meeting-invites.js'
import type { MeetingRecord } from '../src/store/meetings.js'

const SPEC: AgentMeetingsSpec = {
  location: { kind: 'computer', computerId: '00000000-0000-4000-8000-000000000001' },
  displayName: 'Notetaker',
  notes: true
}
const MEETING_NAMES = ['joinMeeting', 'getMeeting', 'leaveMeeting']

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-meetings-d-'))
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

async function boot(opts: { features: readonly string[]; credential: boolean; spec?: AgentMeetingsSpec }) {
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
  const requestProviderCredentials = vi.fn(async () => ({
    credentials: opts.credential ? { apiKey: 'sk-example', endpoint: null, headers: {} } : null
  }))
  const answers: Record<string | symbol, unknown> = {
    supportsServerFeature: (feature: string) => opts.features.includes(feature),
    requestProviderCredentials
  }
  d.cpClient = new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
  const agent = d.agents.get('bot-a')
  if (opts.spec) agent.meetings = opts.spec
  const names = (thread = 'append:1') => {
    const result = d.sessions.deps.toolContextFor({
      agent,
      platform: 'webchat',
      channel: 'c1',
      thread,
      deliveryThread: thread,
      integrationId: undefined,
      isDm: true,
      sessionKey: `webchat:c1:${thread}:bot-a`
    }) as { tools?: Array<{ name: string }> }
    return (result.tools ?? []).map((tool) => tool.name).filter((name) => MEETING_NAMES.includes(name))
  }
  return { daemon, d, names, requestProviderCredentials }
}

describe('meeting tools in a running daemon', () => {
  it('lists them to the first session after a start, before the OpenAI key check answers, and asks for the key', async () => {
    const { daemon, d, names, requestProviderCredentials } = await boot({
      features: [MEETINGS_FEATURE],
      credential: true,
      spec: SPEC
    })
    try {
      expect(names()).toEqual(MEETING_NAMES)
      await vi.waitFor(() =>
        expect(requestProviderCredentials).toHaveBeenCalledWith({ agentId: 'bot-a', provider: 'openai' })
      )
      await d.meetings.credential('bot-a')
      expect(names()).toEqual(MEETING_NAMES)
      expect(names(checkCoordinate('7'))).toEqual([])
      expect(names(notesCoordinate('run-1'))).toEqual([])
    } finally {
      await daemon.stop()
    }
  })

  it('lists none while the switch is off, the spec has no meetings, or no key resolves', async () => {
    for (const opts of [
      { features: [], credential: true, spec: SPEC },
      { features: [MEETINGS_FEATURE], credential: true },
      { features: [MEETINGS_FEATURE], credential: false, spec: SPEC }
    ]) {
      const { daemon, d, names } = await boot(opts)
      try {
        await d.meetings.credential('bot-a')
        expect(names()).toEqual([])
      } finally {
        await daemon.stop()
      }
    }
  })
})

describe('a failed meeting tells its conversation', () => {
  const AGENT_ID = '11111111-1111-4111-8111-111111111111'
  const key = sessionKey('slack', 'C-GENERAL', '1700000000.000100', AGENT_ID)
  const record = {
    meetingId: '44444444-4444-4444-8444-444444444444',
    agentId: AGENT_ID,
    sessionKey: key,
    requester: { kind: 'member', platform: 'slack', integrationId: 'int-s', userId: 'U1' },
    reason: 'admit_timeout'
  } as MeetingRecord

  function harness(admission: { accepted: boolean; reason?: string }, invite?: MeetingInviteRow) {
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
    inner.agents.set(AGENT_ID, { id: AGENT_ID, integrations: [{ id: 'int-s', platform: 'slack' }] })
    inner.connByIntegration.set('int-s', { postMessage: vi.fn() })
    inner.emailConnByIntegration.set('int-email', { send: vi.fn() })
    inner.store = {
      getSession: vi.fn(async (k: string) => (k === key ? session : undefined)),
      meetingInvites: {
        byMeeting: vi.fn(async (_agentId: string, id: string) => (id === invite?.meetingId ? invite : undefined))
      }
    }
    inner.dispatch = vi.fn(async (...args: unknown[]) => {
      ;(args[5] as { onAdmission: (result: unknown) => void }).onAdmission(admission)
    })
    return inner
  }

  it('as a durable system turn of the starting session that speaks for the requester', async () => {
    const inner = harness({ accepted: true })
    await expect(inner.dispatchMeetingNotice(record, 'the notice', 'admit_timeout')).resolves.toBe(true)
    const [agentId, message, integrationId, , callMeta, options] = inner.dispatch.mock.calls[0] as [
      string,
      NormalizedMessage,
      string,
      unknown,
      Record<string, unknown>,
      Record<string, unknown>
    ]
    expect(agentId).toBe(AGENT_ID)
    expect(integrationId).toBe('int-s')
    expect(message).toMatchObject({ source: 'system', trigger: 'auto', text: 'the notice', channel: 'C-GENERAL' })
    expect(message.sender.id).toBe('meeting')
    expect(callMeta).toMatchObject({ conversationContinuation: true })
    expect(options).toMatchObject({ requireDurable: true, deliveryId: `meeting:${record.meetingId}:admit_timeout` })
    inner.activeGateEntries.set(key, { msg: { msgId: message.msgId } })
    await expect(inner.openerOf(AGENT_ID, '1700000000.000100', key)).resolves.toEqual({
      people: [record.requester],
      nobody: false
    })
  })

  it('answers false while the session cannot take it, and true once its session is gone', async () => {
    await expect(
      harness({ accepted: false, reason: 'busy' }).dispatchMeetingNotice(record, 'n', 'failed')
    ).resolves.toBe(false)
    const gone = harness({ accepted: true })
    await expect(gone.dispatchMeetingNotice({ ...record, sessionKey: 'another-key' }, 'n', 'failed')).resolves.toBe(
      true
    )
    expect(gone.dispatch).not.toHaveBeenCalled()
  })

  const invite: MeetingInviteRow = {
    agentId: AGENT_ID,
    uid: 'event-1@example.test',
    code: 'abc-defg-hij',
    startAt: 1,
    endAt: 2,
    title: 'Release planning',
    organizer: 'alice@corp.example.test',
    attendees: ['alice@corp.example.test'],
    sequence: 0,
    requester: null,
    requesterName: null,
    conversation: {
      integrationId: 'int-email',
      platform: 'email',
      channel: 'group:m1@corp.example.test',
      thread: 'm1@corp.example.test',
      isDm: false,
      isGroupDm: true
    },
    sessionKey: 'email:group:m1@corp.example.test:m1@corp.example.test:' + AGENT_ID,
    state: 'joined',
    meetingId: record.meetingId,
    hosted: null,
    createdAt: 1,
    updatedAt: 1
  }

  it('goes to the conversation an invite arrived in before any session exists there (§7)', async () => {
    const inner = harness({ accepted: true }, invite)
    const started = { ...record, sessionKey: invite.sessionKey, requester: null } as MeetingRecord
    await expect(inner.dispatchMeetingNotice(started, 'the link', 'notes')).resolves.toBe(true)
    const [, message, integrationId] = inner.dispatch.mock.calls[0] as [string, NormalizedMessage, string]
    expect(integrationId).toBe('int-email')
    expect(message).toMatchObject({
      platform: 'email',
      channel: 'group:m1@corp.example.test',
      thread: 'm1@corp.example.test',
      isDm: false,
      isGroupDm: true,
      source: 'system',
      text: 'the link'
    })
    inner.activeGateEntries.set(invite.sessionKey, { msg: { msgId: message.msgId } })
    await expect(inner.openerOf(AGENT_ID, 'm1@corp.example.test', invite.sessionKey)).resolves.toEqual({
      people: [],
      nobody: true
    })
    // A refused join from an invite says so in the same conversation.
    const refused = harness({ accepted: true })
    await expect(refused.dispatchInviteNotice(invite, 'refused')).resolves.toBe(true)
    expect((refused.dispatch.mock.calls[0] as [string, NormalizedMessage])[1].channel).toBe(
      'group:m1@corp.example.test'
    )
  })
})

describe("a meeting's transcript and notes in a running daemon", () => {
  it('advertises the transcript read and serves only the meetings it holds', async () => {
    const { daemon, d } = await boot({ features: [MEETINGS_FEATURE], credential: true, spec: SPEC })
    try {
      expect(d.registrationFeatures()).toContain(MEETING_TRANSCRIPT_READS_FEATURE)
      const record = {
        meetingId: '55555555-5555-4555-8555-555555555555',
        agentId: 'bot-a',
        orgId: null,
        code: 'abc-defg-hij',
        requester: { kind: 'console', userId: 'user-1' },
        requesterName: null,
        sessionKey: 'webchat:c1:append:1:bot-a',
        sessionId: 'session-1',
        location: SPEC.location,
        displayName: 'Notetaker',
        instructions: null,
        title: null,
        attendees: null,
        state: 'ended',
        reason: null,
        detail: null,
        attempts: 1,
        knockedAt: null,
        joinedAt: Date.parse('2026-12-15T10:00:00.000Z'),
        endedAt: Date.parse('2026-12-15T11:00:00.000Z'),
        notifiedAt: null,
        ownerId: null,
        createdAt: Date.parse('2026-12-15T09:59:00.000Z'),
        updatedAt: Date.parse('2026-12-15T11:00:00.000Z')
      } satisfies MeetingRecord
      await d.store.meetings.insert(record)
      await d.store.meetings.appendTranscript({
        meetingId: record.meetingId,
        hosted: null,
        seq: 1,
        startedAt: record.joinedAt,
        endedAt: record.joinedAt + 10_000,
        speaker: 'Alice',
        text: 'hello'
      })
      const source = await d.meetingTranscriptSource('bot-a', record.meetingId)
      expect(source).toMatchObject({ state: 'ended', title: 'Meeting abc-defg-hij · 2026-12-15' })
      expect((await source.read(undefined, 10)).map((r: { text: string }) => r.text)).toEqual(['hello'])
      expect(await d.meetingTranscriptSource('bot-b', record.meetingId)).toBeUndefined()
      expect(await d.meetingTranscriptSource('bot-a', '66666666-6666-4666-8666-666666666666')).toBeUndefined()
      // A console-started meeting has no chat platform of its own.
      expect(await d.meetingNotesPlatform(record)).toBe('slack')
      expect(
        await d.meetingNotesPlatform({
          ...record,
          requester: { kind: 'member', platform: 'discord', integrationId: 'int-1', userId: 'U1' }
        })
      ).toBe('discord')
      expect(d.notesLink('art-1')).toMatch(/\/notes\/art-1$/)
    } finally {
      await daemon.stop()
    }
  })
})

describe("a meeting's recording in a running daemon", () => {
  const ID = '77777777-7777-4777-8777-777777777777'
  const meeting = (overrides: Partial<MeetingRecord> = {}): MeetingRecord => ({
    meetingId: ID,
    agentId: 'bot-a',
    orgId: null,
    code: 'abc-defg-hij',
    requester: { kind: 'console', userId: 'user-1' },
    requesterName: null,
    sessionKey: 'webchat:c1:append:1:bot-a',
    sessionId: 'session-1',
    location: { kind: 'daemon' },
    displayName: 'Notetaker',
    instructions: null,
    title: null,
    attendees: null,
    state: 'in_call',
    reason: null,
    detail: null,
    attempts: 1,
    knockedAt: null,
    joinedAt: Date.now() - 60_000,
    endedAt: null,
    notifiedAt: null,
    ownerId: null,
    createdAt: Date.now() - 120_000,
    updatedAt: Date.now(),
    ...overrides
  })

  it('gives a meeting’s notes run its recording only toward a CP that files it', async () => {
    for (const served of [true, false]) {
      const features = served ? [MEETINGS_FEATURE, NOTES_MEETING_RECORDING_FEATURE] : [MEETINGS_FEATURE]
      const { daemon, d } = await boot({ features, credential: true, spec: SPEC })
      try {
        d.meetingRecordings.append(ID, Buffer.from('webm'))
        d.outwardSessionIdOf = async () => 'session-n'
        d.notesRuns.runOf = (sessionId: string) =>
          sessionId === 'session-n' ? { kind: 'meeting', job: { meeting: { meetingId: ID } } } : undefined
        const ctx = (thread: string) => ({ agentId: 'bot-a', platform: 'slack', channel: 'notes:meeting', thread })
        const port = d.artifactPort()
        const found = await port.recording(ctx(notesCoordinate('run-1')))
        expect(found).toEqual(
          served
            ? {
                path: 'recording.webm',
                mediaType: 'audio/webm',
                bytes: Buffer.from('webm'),
                without: {
                  from: 'No transcript: nothing was transcribed. The recording is attached.',
                  to: 'No transcript: nothing was transcribed. The recording could not be attached.'
                }
              }
            : undefined
        )
        expect(await port.recording(ctx('append:1'))).toBeUndefined()
        // Over the deployment's file-transfer limit, the notes go without it.
        d.fileTransfer = { maxBytes: 3 }
        expect(await port.recording(ctx(notesCoordinate('run-1')))).toBeUndefined()
      } finally {
        await daemon.stop()
      }
    }
  })

  it('leaves a refused publish that carried the recording to its retry, so only the notes’ own refusal is final', async () => {
    const { daemon, d } = await boot({ features: [MEETINGS_FEATURE], credential: true, spec: SPEC })
    try {
      d.cpClient.beginArtifactPublish = async () => {
        throw new WireError('BAD_PAYLOAD', 'notes are one Markdown file', false, { reason: 'notes-format' })
      }
      const refused = vi.spyOn(d.notesRuns, 'noteRefused')
      const file = { path: 'notes.md', sha256: 'a'.repeat(64), bytes: 1, mediaType: 'text/markdown' }
      const recording = { ...file, path: 'recording.webm', mediaType: 'audio/webm', role: 'recording' }
      const begin = (files: unknown[]) =>
        d.artifactPort().begin({ agentId: 'bot-a', sessionId: 'session-n', manifest: { entry: 'notes.md', files } })
      await expect(begin([file, recording])).rejects.toThrow('notes are one Markdown file')
      expect(refused).not.toHaveBeenCalled()
      await expect(begin([file])).rejects.toThrow('notes are one Markdown file')
      expect(refused).toHaveBeenCalledWith('session-n')
    } finally {
      await daemon.stop()
    }
  })

  it('counts a notes publish only once its revision is ready, and offers the recording only within the transfer limit', async () => {
    const { daemon, d } = await boot({
      features: [MEETINGS_FEATURE, NOTES_MEETING_RECORDING_FEATURE],
      credential: true,
      spec: SPEC
    })
    try {
      const pending = vi.spyOn(d.notesRuns, 'notePending')
      const published = vi.spyOn(d.notesRuns, 'notePublished')
      const completed = vi.spyOn(d.notesRuns, 'noteCompleted')
      d.cpClient.beginArtifactPublish = async () => ({
        state: 'pending',
        artifactId: 'art-1',
        revision: 4,
        uploads: [],
        expiresAt: 0
      })
      d.cpClient.completeArtifactPublish = async () => ({ artifactId: 'art-1', revision: 4 })
      const port = d.artifactPort()
      await port.begin({ agentId: 'bot-a', sessionId: 'session-n', manifest: { entry: 'n.md', files: [] } })
      expect(pending).toHaveBeenCalledWith('session-n', 'art-1', 4)
      expect(published).not.toHaveBeenCalled()
      await port.complete({ agentId: 'bot-a', artifactId: 'art-1', revision: 4 })
      expect(completed).toHaveBeenCalledWith('art-1', 4)
      d.cpClient.beginArtifactPublish = async () => ({ state: 'ready', artifactId: 'art-2', revision: 1 })
      await port.begin({ agentId: 'bot-a', sessionId: 'session-n', manifest: { entry: 'n.md', files: [] } })
      expect(published).toHaveBeenCalledWith('session-n', 'art-2')
      // The no-transcript run promises the recording only when it can be attached.
      const job = { meeting: { meetingId: ID } }
      expect(d.notesRuns.deps.meetingRecording(job)).toBe(false)
      d.meetingRecordings.append(ID, Buffer.from('webm'))
      expect(d.notesRuns.deps.meetingRecording(job)).toBe(true)
      d.fileTransfer = { maxBytes: 3 }
      expect(d.notesRuns.deps.meetingRecording(job)).toBe(false)
    } finally {
      await daemon.stop()
    }
  })

  it('deletes a recording with its meeting, and sweeps the ones no meeting is owed notes for', async () => {
    const { daemon, d } = await boot({ features: [MEETINGS_FEATURE], credential: true, spec: SPEC })
    try {
      const dir = join(d.root, 'meetings', 'recordings')
      const OLD = '88888888-8888-4888-8888-888888888888'
      d.meetingRecordings.append(ID, Buffer.from('live'))
      d.meetingRecordings.append(OLD, Buffer.from('orphan'))
      await d.store.meetings.insert(meeting())
      d.meetingRecordingsSweptAt = 0
      await d.sweepMeetingRecordings()
      expect([existsSync(join(dir, `${ID}.webm`)), existsSync(join(dir, `${OLD}.webm`))]).toEqual([true, false])
      await d.store.meetings.deleteForAgent('bot-a')
      expect(existsSync(join(dir, `${ID}.webm`))).toBe(false)
    } finally {
      await daemon.stop()
    }
  })
})

describe('joining from the daemon itself', () => {
  it('reports meeting-join-v1 only toward a CP that serves meetings, and probes only then', async () => {
    const off = await boot({ features: [], credential: true })
    try {
      const probe = vi.spyOn(off.d.localMeetings, 'unavailable')
      expect(off.d.registrationFeatures()).not.toContain(MEETING_JOIN_FEATURE)
      expect(probe).not.toHaveBeenCalled()
    } finally {
      await off.daemon.stop()
    }
    const { daemon, d } = await boot({ features: [MEETINGS_FEATURE], credential: true })
    try {
      const support = vi.spyOn(d.localMeetings, 'unavailable')
      support.mockReturnValue('Xvfb is not installed')
      expect(d.registrationFeatures()).not.toContain(MEETING_JOIN_FEATURE)
      support.mockReturnValue(undefined)
      expect(d.registrationFeatures()).toContain(MEETING_JOIN_FEATURE)
      // A pool member never does (§4.2).
      d.k8s = true
      expect(d.registrationFeatures()).not.toContain(MEETING_JOIN_FEATURE)
      d.k8s = false
    } finally {
      await daemon.stop()
    }
  })
})
