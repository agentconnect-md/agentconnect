// A fact stated in the console's webchat (organization-handbook.md §6.3): a signed-in member's own share, and nobody else's.
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  HANDBOOK_FEATURE,
  HANDBOOK_WRITE_FEATURE,
  ORGANIZATION_KNOWLEDGE_FEATURE,
  HandbookObserveReq,
  type HandbookObserveOk,
  type RdMsgWebchat,
  type RelayWebchatOp
} from '@agentconnect.md/protocol'
import { Daemon } from '../src/daemon.js'
import { HANDBOOK_STATEMENT_ANSWERS, HANDBOOK_STATEMENT_REFUSALS } from '../src/handbook/statement.js'
import { executeTool, type OpsDeps, type SessionContext } from '../src/mcp/ops.js'
import { sessionKey, transcriptChannelKey } from '../src/store/local-store.js'
import { WAIT } from './wait-support.js'

const AGENT = '00000000-0000-4000-8000-0000000000a1'
const ORG = 'org_test0000000000000000000'
const USER = 'user-1'
const OBSERVATION = '00000000-0000-4000-8000-0000000000c1'
const STATEMENT = { text: 'Production releases are cut on Tuesdays', topic: 'release-train' }

function scaffold(features: Record<string, boolean>): string {
  const root = mkdtempSync(join(tmpdir(), 'ac-handbook-webchat-'))
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify({
      version: 1,
      controlPlane: { enabled: false },
      runtimes: { claude: { command: 'node', args: ['unused'] } },
      features
    })
  )
  const dir = join(root, 'agents', AGENT)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'agent.json'),
    JSON.stringify({
      id: AGENT,
      name: 'bot-a',
      status: 'active',
      runtime: 'claude',
      workspace: { mode: 'from-scratch', path: join(dir, 'workspace') },
      integrations: [],
      output: { mode: 'low' },
      memory: { provider: 'managed', autoDistill: false }
    })
  )
  return root
}

/** A daemon with one webchat turn held live, toward a stand-in Control Plane that takes Handbook writes. */
async function inWebchatTurn(
  op: Partial<Extract<RelayWebchatOp, { op: 'turn' }>>,
  run: (h: {
    d: any
    state: () => Promise<unknown>
    observed: HandbookObserveReq[]
    row: () => Promise<{ ref?: string; authorClass?: string; audience?: string } | undefined>
  }) => Promise<void>,
  features: Record<string, boolean> = { handbook: true, handbookWrite: true }
): Promise<void> {
  const root = scaffold(features)
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  const prompt = vi.fn(async () => {
    await held
    return 'end_turn'
  })
  const daemon = new Daemon({
    root,
    hostFactory: () =>
      ({
        __started: true,
        start: vi.fn(async () => {}),
        newSession: vi.fn(async () => `acp-${randomUUID()}`),
        hasSession: vi.fn(() => true),
        prompt,
        cancel: vi.fn(async () => release()),
        stop: vi.fn(async () => {})
      }) as any
  })
  try {
    await daemon.start()
    const d = daemon as any
    const observed: HandbookObserveReq[] = []
    const served = [HANDBOOK_FEATURE, HANDBOOK_WRITE_FEATURE, ORGANIZATION_KNOWLEDGE_FEATURE]
    const answers: Record<string | symbol, unknown> = {
      supportsServerFeature: (feature: string) => served.includes(feature),
      handbookObserve: async (req: HandbookObserveReq): Promise<HandbookObserveOk> => {
        observed.push(HandbookObserveReq.parse(req))
        return {
          learning: true,
          items: req.items.map((item) => ({
            key: item.key,
            outcome: 'pending',
            reason: 'needs_evidence',
            observationId: OBSERVATION,
            counted: 1
          }))
        }
      }
    }
    d.cpClient = new Proxy(answers, { get: (target, name) => (name in target ? target[name] : () => undefined) })
    const placement = { agentId: AGENT, daemonId: 'local-daemon', name: 'bot-a', orgId: ORG }
    d.cpCollab.replace({ generation: 1, channels: [], agents: [placement] })

    const conversation = randomUUID()
    const thread = `webchat:${conversation}`
    const key = sessionKey('webchat', conversation, thread, AGENT)
    const text = 'We cut production releases on Tuesdays.'
    const message: RdMsgWebchat = {
      source: 'webchat',
      agentId: AGENT,
      sessionKey: conversation,
      msgId: randomUUID(),
      chatId: conversation,
      payload: {
        op: 'turn',
        text,
        user: 'Ada',
        userId: USER,
        callerRole: 'owner',
        post: { postId: randomUUID(), at: Date.now() },
        ...op
      }
    }
    expect(await d.handleRelayMsg(message, () => {})).toMatchObject({ accepted: true })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalled(), WAIT)
    const row = async () =>
      (
        await d.store.dreamTranscriptText(
          {
            transcriptChannel: transcriptChannelKey(conversation),
            coordinate: thread,
            sessionKey: key,
            agentId: AGENT
          },
          50
        )
      ).find((entry: { text: string }) => entry.text === text)
    await vi.waitFor(async () => expect((await row())?.audience).toBe('private'), WAIT)
    const place = { platform: 'webchat', channel: conversation, thread, isDm: true }
    const ctx = {
      agentId: AGENT,
      ...place,
      deliveryThread: thread,
      tools: d.sessionBridgeTools(d.agents.get(AGENT), place)
    } as unknown as SessionContext
    const state = () =>
      executeTool(ctx, 'suggestKnowledge', STATEMENT, { ...(d.mcp.deps as OpsDeps), canRun: () => true })
    await run({ d, state, observed, row })
  } finally {
    release()
    await daemon.stop()
    rmSync(root, { recursive: true, force: true })
  }
}

describe('a fact stated in webchat (§6.3)', () => {
  it('is the private share of a member the Control Plane says signed in, never a witness', async () => {
    await inWebchatTurn({ signedInPerson: true }, async ({ state, observed, row }) => {
      expect(await state()).toEqual(HANDBOOK_STATEMENT_ANSWERS.pending)
      const said = (await row())!
      expect(said).toMatchObject({ authorClass: 'person', audience: 'private' })
      expect(observed).toHaveLength(1)
      expect(observed[0]!.turn).toMatchObject({ starter: 'person', place: 'private', messageRef: said.ref })
    })
  })

  it.each<[string, Partial<Extract<RelayWebchatOp, { op: 'turn' }>>]>([
    // Every refused caller reaches the daemon like this: so do an older Control Plane's and relay's turns.
    ['nothing says who typed it', {}],
    ['it is said not to be known', { signedInPerson: false }],
    ['no principal comes with the claim', { signedInPerson: true, userId: undefined }],
    ['it came through a chat API', { signedInPerson: true, origin: 'ai-sdk-ui' }]
  ])('is refused, with nothing sent, where %s', async (_name, op) => {
    await inWebchatTurn(op, async ({ state, observed, row }) => {
      await expect(state()).rejects.toThrow(HANDBOOK_STATEMENT_REFUSALS.unverified)
      // A row with nothing proven about its author records no class.
      expect(await row()).toMatchObject({ audience: 'private' })
      expect(await row()).not.toHaveProperty('authorClass')
      expect(observed).toEqual([])
    })
  })

  it('writes nothing to the Handbook while its write switch is off', async () => {
    await inWebchatTurn(
      { signedInPerson: true },
      async ({ state, observed }) => {
        await state().catch(() => undefined)
        expect(observed).toEqual([])
      },
      { handbook: true, handbookWrite: false }
    )
  })
})
