// An API turn never lands inside another run on its session, so the relay's 409 holds whichever relay instance sent it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Daemon } from '../src/daemon.js'
import { EvaluationEventCollector } from '../src/evaluation/index.js'
import { fakeSlackAppFactory } from './fakes/slack-app.js'

const agentId = 'example-agent'
const chatId = '55555555-5555-4555-8555-555555555555'
const FIRST = '11111111-1111-4111-8111-111111111111'
const SECOND = '22222222-2222-4222-8222-222222222222'
const roots: string[] = []
const daemons: Daemon[] = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function scaffold(): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-api-admission-'))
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

async function start(steering: boolean, opts: { holdFirst?: boolean } = {}) {
  let releaseFirst!: () => void
  const firstHeld = opts.holdFirst === false ? Promise.resolve() : new Promise<void>((r) => (releaseFirst = r))
  const prompts: string[] = []
  let prompting = false
  // A runtime declines a steer once its prompt has ended, as `promptRequired` asks.
  const steer = vi.fn(async () => (prompting ? 'injected' : 'failed'))
  const daemon = new Daemon({
    root: scaffold(),
    slackAppFactory: fakeSlackAppFactory(),
    evaluation: { observer: new EvaluationEventCollector(), runId: 'api-turn-admission' },
    hostFactory: (_agent, onUpdate) =>
      ({
        start: async () => {},
        stop: async () => {},
        cancel: async () => {},
        newSession: async () => 'acp-1',
        loadSession: async () => true,
        hasSession: () => true,
        steeringSupported: () => steering,
        steer,
        prompt: async (id: string) => {
          prompting = true
          prompts.push(id)
          if (prompts.length === 1) await firstHeld
          onUpdate(id, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Reply ${prompts.length}` }
          })
          prompting = false
          return { stopReason: 'end_turn' }
        }
      }) as any
  })
  daemons.push(daemon)
  await daemon.start()
  const gate = vi.spyOn(daemon as any, 'admitApiTurn')
  const chat = vi.fn()
  let seq = 0
  const turn = (turnId: string, text: string) =>
    (daemon as any).dispatchRelayOp(
      {
        source: 'webchat',
        agentId,
        sessionKey: chatId,
        msgId: `msg-${++seq}`,
        chatId,
        payload: { op: 'turn', text, user: 'Example user', origin: 'ag-ui', turnId }
      },
      chat
    )
  const events = (): any[] => chat.mock.calls.map(([e]) => e)
  const done = (turnId: string) => events().find((e) => e.kind === 'done' && e.done.turnId === turnId)?.done
  const text = (turnId: string) =>
    events()
      .filter((e) => e.kind === 'output' && e.output.turnId === turnId && e.output.event?.kind === 'message')
      .map((e) => e.output.event.text)
      .join('')
  return { turn, chat, events, done, text, prompts, steer, gate, releaseFirst }
}

describe('an API turn while another runs on its session', () => {
  for (const steering of [true, false]) {
    it(`is refused busy rather than ${steering ? 'steered into the live turn' : 'queued behind it'}`, async () => {
      const { turn, events, done, prompts, steer, gate, releaseFirst } = await start(steering)
      expect(await turn(FIRST, 'First question')).toMatchObject({ accepted: true, turnId: FIRST })
      await vi.waitFor(() => expect(prompts).toHaveLength(1))

      expect(await turn(SECOND, 'Second question')).toMatchObject({ accepted: false, reason: 'busy' })
      // Refused before its Decision gate, which spends no evaluation on it.
      expect(gate).toHaveBeenCalledTimes(1)
      expect(steer).not.toHaveBeenCalled()
      expect(events().some((e) => (e.kind === 'output' ? e.output.turnId : e.done.turnId) === SECOND)).toBe(false)

      releaseFirst()
      await vi.waitFor(() => expect(done(FIRST)).toMatchObject({ stopReason: 'end_turn' }))
      expect(prompts).toHaveLength(1)
    })
  }

  it('runs the next turn sent the moment the previous one reports done', async () => {
    const { turn, chat, done, text, prompts } = await start(true, { holdFirst: false })
    // The caller reads `done` while the daemon still finalizes that turn under its session gate.
    let next: Promise<any> | undefined
    chat.mockImplementation((e: any) => {
      if (e.kind === 'done' && e.done.turnId === FIRST && !next) next = turn(SECOND, 'Second question')
    })
    expect(await turn(FIRST, 'First question')).toMatchObject({ accepted: true })
    await vi.waitFor(() => expect(next).toBeDefined())
    expect(await next).toMatchObject({ accepted: true, turnId: SECOND })
    await vi.waitFor(() => expect(done(SECOND)).toMatchObject({ stopReason: 'end_turn' }))
    expect(text(SECOND)).toBe('Reply 2')
    expect(prompts).toHaveLength(2)
  })
})
