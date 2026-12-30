// The daemon's `transcribe` op (webchat-voice-input.md §5): off by default, and its answer decodes at the relay as the rd/chat frame it is sent in.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WireError } from '@agentconnect.md/connection'
import {
  RD_WEBCHAT_VOICE_V1,
  WEBCHAT_VOICE_BUDGET_V1_FEATURE,
  WEBCHAT_VOICE_FEATURE,
  buildRelayDaemonFrame,
  decodeRelayDaemonFrame,
  type RdChatEvent
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { WebchatVoice } from '../src/speech/webchat-voice.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const agentId = 'example-agent'
const chatId = '44444444-4444-4444-8444-444444444444'
const callId = '77777777-7777-4777-8777-777777777777'
const audio = { mimeType: 'audio/webm', data: Buffer.alloc(1_200, 1).toString('base64') }
const roots: string[] = []
const daemons: Daemon[] = []

afterEach(async () => {
  delete process.env.WEBCHAT_VOICE_ENABLED
  vi.unstubAllGlobals()
  for (const daemon of daemons.splice(0)) await daemon.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-voice-'))
  roots.push(root)
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({ version: 1, controlPlane: { enabled: false }, runtimes: { test: { command: 'node', args: [] } } })
  )
  const dir = join(root, 'agents', agentId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'agent.json'),
    JSON.stringify({
      id: agentId,
      name: 'Example agent',
      runtime: 'test',
      workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
      integrations: [],
      memory: { provider: 'none' }
    })
  )
  return root
}

async function start() {
  const daemon = new Daemon({ root: scaffold(), slackAppFactory: fakeSlackAppFactory() })
  daemons.push(daemon)
  await daemon.start()
  const internal = daemon as any
  const chat = vi.fn<(event: RdChatEvent) => void>()
  let seq = 0
  const op = (payload: Record<string, unknown>) =>
    internal.dispatchRelayOp(
      { source: 'webchat', agentId, sessionKey: chatId, msgId: `msg-${++seq}`, chatId, payload },
      chat
    )
  // Each event as the text RelayClient.sendChat writes, read the way the relay's onText reads it.
  const relayed = () =>
    chat.mock.calls.map(([event], i) =>
      decodeRelayDaemonFrame(JSON.stringify(buildRelayDaemonFrame('rd/chat', { chatId, seq: i + 1, event })))
    )
  return { internal, op, chat, relayed }
}

describe('the transcribe op at the daemon', () => {
  it('is refused, and the capability not advertised, while the operator has not turned it on', async () => {
    const { internal, op, chat } = await start()
    expect(internal.webchatVoice).toBeUndefined()
    // Neither half is advertised: the feature the console reads from the Control Plane, nor the capability the relay reads from the hello.
    expect(internal.registrationFeatures()).not.toContain(WEBCHAT_VOICE_FEATURE)
    expect(internal.relayFacetCapabilities()).not.toContain(RD_WEBCHAT_VOICE_V1)
    expect(await op({ op: 'transcribe', callId, audio })).toEqual({
      msgId: 'msg-1',
      accepted: false,
      reason: 'unsupported'
    })
    expect(chat).not.toHaveBeenCalled()
  })

  it('answers on its own connection with a frame the relay decodes, under the id the op came with', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, op, chat, relayed } = await start()
    expect(internal.webchatVoice).toBeInstanceOf(WebchatVoice)
    expect(internal.registrationFeatures()).toContain(WEBCHAT_VOICE_FEATURE)
    expect(internal.relayFacetCapabilities()).toContain(RD_WEBCHAT_VOICE_V1)
    // No control plane is connected here, so the credential cannot be asked for: the call fails after its ack.
    expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toEqual({ msgId: 'msg-1', accepted: true })
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    expect(relayed()[0]).toMatchObject({
      ok: true,
      frame: {
        payload: {
          event: {
            kind: 'output',
            output: {
              conversationId: chatId,
              turnId: callId,
              index: 0,
              event: { kind: 'transcribe_result', callId, outcome: { ok: false, reason: 'failed' } }
            }
          }
        }
      }
    })
  })

  it('acks before the provider answers, and refuses a second call of the same user in its ack', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, op, chat, relayed } = await start()
    let finish!: (text: string) => void
    internal.webchatVoice = new WebchatVoice({
      config: { enabled: true, userSecondsPerHour: 1_800, orgSecondsPerHour: 14_400 },
      credentials: async () => ({ apiKey: 'sk-test', endpoint: null, headers: {} }),
      transcribe: () => new Promise((resolve) => (finish = (text) => resolve({ text, billedSeconds: 2 }))),
      orgOf: () => 'org-a',
      now: () => Date.now(),
      log: { info: () => undefined }
    })
    expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toMatchObject({ accepted: true })
    expect(chat).not.toHaveBeenCalled()
    expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toMatchObject({
      accepted: false,
      reason: 'busy'
    })
    await vi.waitFor(() => expect(finish).toBeDefined())
    finish('hello there')
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    expect(relayed()[0]).toMatchObject({
      ok: true,
      frame: { payload: { event: { output: { event: { outcome: { ok: true, text: 'hello there' } } } } } }
    })
  })

  it('sends the provider the clip and the model and no prompt, as the daemon itself wires it', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, op, chat, relayed } = await start()
    internal.cpClient = {
      requestProviderCredentials: async () => ({ credentials: { apiKey: 'sk-test', endpoint: null, headers: {} } })
    }
    const seen: Request[] = []
    vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(url, init))
      return Response.json({ text: 'hello', usage: { type: 'duration', seconds: 2 } })
    })
    try {
      expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toMatchObject({ accepted: true })
      await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    } finally {
      internal.cpClient = undefined
    }
    const requests = seen.filter((request) => request.url.endsWith('/audio/transcriptions'))
    expect(requests).toHaveLength(1)
    const form = await requests[0]!.formData()
    expect(form.has('prompt')).toBe(false)
    expect([...form.keys()].sort()).toEqual(['file', 'model', 'response_format'])
    expect(form.get('model')).toBe('gpt-transcribe')
    expect((form.get('file') as File).name).toBe('chunk.webm')
    expect(relayed()[0]).toMatchObject({
      frame: { payload: { event: { output: { event: { outcome: { ok: true, text: 'hello' } } } } } }
    })
  })

  it('reports the count of a served call to the Control Plane as it is counted, as an agent, a day and two numbers', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, op, chat } = await start()
    const emitWebchatVoiceUsage = vi.fn(() => 'sent' as const)
    internal.cpClient = {
      requestProviderCredentials: async () => ({ credentials: { apiKey: 'sk-test', endpoint: null, headers: {} } }),
      emitWebchatVoiceUsage,
      stop: async () => undefined
    }
    vi.stubGlobal('fetch', async () => Response.json({ text: 'hello', usage: { type: 'duration', seconds: 2 } }))
    expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toMatchObject({ accepted: true })
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    // It waits for no timer: the Control Plane's budget reads what has arrived before the next clip asks.
    expect(emitWebchatVoiceUsage.mock.calls).toEqual([
      [
        {
          reportId: expect.stringMatching(/^[0-9a-f-]{36}$/),
          agentId,
          day: new Date().toISOString().slice(0, 10),
          calls: 1,
          billedSeconds: 2
        }
      ]
    ])
    await daemons.splice(0)[0]!.stop()
    expect(emitWebchatVoiceUsage).toHaveBeenCalledTimes(1)
  })

  it('names voice input on the credential request only toward a Control Plane that holds the budget, and answers limited where it refuses', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, op, chat, relayed } = await start()
    const key = { credentials: { apiKey: 'sk-test', endpoint: null, headers: {} } }
    const requestProviderCredentials = vi.fn(async (_request: unknown, _signal?: AbortSignal) => key)
    let held = false
    internal.cpClient = {
      requestProviderCredentials,
      supportsServerFeature: (feature: string) => held && feature === WEBCHAT_VOICE_BUDGET_V1_FEATURE,
      stop: async () => undefined
    }
    vi.stubGlobal('fetch', async () => Response.json({ text: 'hello', usage: { type: 'duration', seconds: 2 } }))
    expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toMatchObject({ accepted: true })
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    expect(requestProviderCredentials).toHaveBeenLastCalledWith({ agentId, provider: 'openai' }, expect.anything())

    held = true
    requestProviderCredentials.mockRejectedValueOnce(new WireError('RATE_LIMITED', 'the budget is used', false))
    expect(await op({ op: 'transcribe', callId, audio, userId: 'user-1' })).toMatchObject({ accepted: true })
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2))
    expect(requestProviderCredentials).toHaveBeenLastCalledWith(
      { agentId, provider: 'openai', purpose: 'webchat-voice' },
      expect.anything()
    )
    expect(relayed()[1]).toMatchObject({
      frame: { payload: { event: { output: { event: { outcome: { ok: false, reason: 'limited' } } } } } }
    })
  })

  it('answers a frame sent again from its ack memory: one accepted ack and one provider call', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, chat } = await start()
    const transcribe = vi.fn(() => new Promise<never>(() => undefined))
    internal.webchatVoice = new WebchatVoice({
      config: { enabled: true, userSecondsPerHour: 1_800, orgSecondsPerHour: 14_400 },
      credentials: async () => ({ apiKey: 'sk-test', endpoint: null, headers: {} }),
      transcribe,
      orgOf: () => 'org-a',
      now: () => Date.now(),
      log: { info: () => undefined }
    })
    // The relay's retransmit is the same bytes: the same msgId, so the daemon replays its ack and does not see a second call.
    const msg = {
      source: 'webchat',
      agentId,
      sessionKey: chatId,
      msgId: 'voice-msg-1',
      chatId,
      payload: { op: 'transcribe', callId, audio, userId: 'user-1' }
    }
    const first = await internal.handleRelayMsg(msg, chat)
    const again = await internal.handleRelayMsg(msg, chat)
    expect(first).toMatchObject({ msgId: 'voice-msg-1', accepted: true })
    expect(again).toEqual(first)
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1))
  })

  it('joins a frame sent again while its admission is still in flight: neither copy is refused as a second call', async () => {
    process.env.WEBCHAT_VOICE_ENABLED = '1'
    const { internal, chat } = await start()
    const transcribe = vi.fn(() => new Promise<never>(() => undefined))
    internal.webchatVoice = new WebchatVoice({
      config: { enabled: true, userSecondsPerHour: 1_800, orgSecondsPerHour: 14_400 },
      credentials: async () => ({ apiKey: 'sk-test', endpoint: null, headers: {} }),
      transcribe,
      orgOf: () => 'org-a',
      now: () => Date.now(),
      log: { info: () => undefined }
    })
    const msg = {
      source: 'webchat',
      agentId,
      sessionKey: chatId,
      msgId: 'voice-msg-2',
      chatId,
      payload: { op: 'transcribe', callId, audio, userId: 'user-1' }
    }
    // Both copies are in before either ack is out, which is what a relay's resend during a slow admission looks like.
    const acks = await Promise.all([internal.handleRelayMsg(msg, chat), internal.handleRelayMsg(msg, chat)])
    expect(acks[0]).toMatchObject({ msgId: 'voice-msg-2', accepted: true })
    expect(acks[1]).toEqual(acks[0])
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(1))
  })
})
