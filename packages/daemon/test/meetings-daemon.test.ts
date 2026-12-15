// A running daemon's meetings (meeting-notetaker.md §3, §5, §8.1): which sessions list the tools, and the failure notice it sends.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { MEETINGS_FEATURE, type AgentMeetingsSpec } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import type { NormalizedMessage } from '../src/messages/normalized.js'
import { notesCoordinate } from '../src/notes/coordinate.js'
import { checkCoordinate } from '../src/session/subsession-coordinate.js'
import { sessionKey, type SessionRecord } from '../src/store/local-store.js'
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
  it("lists them once the CP serves meetings, the spec has them and the organization's OpenAI key resolves", async () => {
    const { daemon, d, names, requestProviderCredentials } = await boot({
      features: [MEETINGS_FEATURE],
      credential: true,
      spec: SPEC
    })
    try {
      expect(names()).toEqual([])
      await vi.waitFor(() => expect(names()).toEqual(MEETING_NAMES))
      expect(requestProviderCredentials).toHaveBeenCalledWith({ agentId: 'bot-a', provider: 'openai' })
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

  function harness(admission: { accepted: boolean; reason?: string }) {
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
    inner.store = { getSession: vi.fn(async (k: string) => (k === key ? session : undefined)) }
    inner.dispatch = vi.fn(async (...args: unknown[]) => {
      ;(args[5] as { onAdmission: (result: unknown) => void }).onAdmission(admission)
    })
    return inner
  }

  it('as a durable system turn of the starting session that speaks for the requester', async () => {
    const inner = harness({ accepted: true })
    await expect(inner.dispatchMeetingNotice(record, 'the notice')).resolves.toBe(true)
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
    await expect(harness({ accepted: false, reason: 'busy' }).dispatchMeetingNotice(record, 'n')).resolves.toBe(false)
    const gone = harness({ accepted: true })
    await expect(gone.dispatchMeetingNotice({ ...record, sessionKey: 'another-key' }, 'n')).resolves.toBe(true)
    expect(gone.dispatch).not.toHaveBeenCalled()
  })
})
