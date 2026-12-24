// A card event the daemon answers on an op's own connection must decode at the relay as the rd/chat frame it is sent in.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildRelayDaemonFrame, decodeRelayDaemonFrame, type RdChatEvent } from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const agentId = 'example-agent'
const chatId = '44444444-4444-4444-8444-444444444444'
const appId = '55555555-5555-4555-8555-555555555555'
const requestId = '66666666-6666-4666-8666-666666666666'
const roots: string[] = []
const daemons: Daemon[] = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-relay-card-stream-'))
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
  return { internal, op, relayed }
}

describe('a card event answered on the op’s own connection', () => {
  it('reaches the relay as a decodable frame for a view RPC', async () => {
    const { op, relayed } = await start()
    // No card is live or recorded under this id, so the daemon answers with a refusal on this connection.
    expect(
      await op({ op: 'app_rpc', appId, callId: 'call-1', rpc: { method: 'resources/read', uri: 'ui://example/view' } })
    ).toMatchObject({ accepted: true })
    const frames = relayed()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      ok: true,
      frame: { payload: { event: { output: { event: { kind: 'app_rpc_result', appId, callId: 'call-1' } } } } }
    })
  })

  it('reaches the relay as a decodable frame for a Fill card opened in the console', async () => {
    const { internal, op, relayed } = await start()
    const card = {
      requestId,
      computerName: 'Desk',
      website: { origin: 'https://login.example.test' },
      kind: 'login',
      fields: [
        { id: 'f1', control: 'password', purpose: 'current-password', required: true, secret: true, empty: true }
      ],
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }
    const who = { requestId, userId: 'user-1', user: 'Example user' }
    // A chat-asked card waits on its session; the console reaches it through this conversation.
    const answer = internal.fillCardWaits.wait(
      card,
      { agentId, conversationId: chatId, sessionId: 'session-1', requester: { userId: 'user-1' } },
      () => true
    )
    expect(await op({ op: 'fill_open', ...who })).toMatchObject({ accepted: true })
    const frames = relayed()
    expect(frames).toHaveLength(1)
    expect(frames[0]).toMatchObject({
      ok: true,
      frame: { payload: { event: { output: { event: { kind: 'fill_request', card: { requestId } } } } } }
    })
    expect(await op({ op: 'fill_submit', ...who, cancel: true })).toMatchObject({ accepted: true })
    expect(await answer).toEqual({ kind: 'cancel' })
  })
})
